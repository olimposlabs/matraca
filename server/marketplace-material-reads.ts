import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { reportContentSchema } from './evaluation/provider.js';
import type { MarketplaceServiceAvailability } from './marketplace-access.js';
import { materialGrantPath, MarketplaceMaterialError } from './marketplace-material-contract.js';
import { withMarketplaceMaterialAccess } from './marketplace-material-access.js';
import { closeMarketplaceMaterialReaders, openMarketplaceMaterialReader, type OpenMaterialSource } from './marketplace-material-leases.js';
import type { MarketSharedReportResponse } from './marketplace-material-report-contract.js';

function params(request: FastifyRequest) {
  const result = materialGrantPath.safeParse(request.params);
  if (!result.success) throw new MarketplaceMaterialError(400, 'Material inválido.');
  return { orderId: result.data.id, grantId: result.data.grantId };
}
export function materialByteRange(size: number, header?: string): { start: number; end: number; partial: boolean } | null {
  let start = 0, end = size - 1;
  if (!Number.isSafeInteger(size) || size < 1) return null;
  if (header) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!match || !match[1] && !match[2]) return null;
    if (!match[1]) {
      const suffix = Number(match[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
      start = Math.max(0, size - suffix);
    } else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1; }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return null;
  }
  return { start, end, partial: !!header };
}
const sharedReport = reportContentSchema.extend({
  provider: z.enum(['mock', 'openai']), simulated: z.boolean(), overallLevel: z.number().min(1).max(4).nullable(),
  rubricVersion: z.string().min(1).max(100), limitations: z.array(z.string().max(1000)).max(8),
});
const criteriaSchema = z.array(z.object({ id: z.string().min(1).max(100), title: z.string().min(1).max(500),
  weight: z.number().nonnegative(), modality: z.enum(['audio', 'visual', 'both']), descriptors: z.array(z.string().max(1000)).length(4) })).max(40);

export async function readMarketplaceMaterialReport(request: FastifyRequest, target: { orderId: string; grantId: string },
  services: MarketplaceServiceAvailability, action: 'report' | 'export' = 'report'): Promise<MarketSharedReportResponse> {
  return withMarketplaceMaterialAccess(request, { ...target, action }, async (client, access) => {
    const row = (await client.query<{ report: Record<string, unknown>; criteria: unknown }>(`SELECT er.report,r.context->'criteria' AS criteria
      FROM evaluation_results er JOIN evaluation_requests r ON(r.id,r.org_id,r.student_id)=(er.request_id,er.org_id,er.student_id)
      WHERE er.request_id=$1 AND er.org_id=$2 AND er.student_id=$3 AND r.recording_id=$4 AND er.report_removed_at IS NULL`,
    [access.grant.evaluation_id, access.scope.orgId, access.scope.clientId, access.resource.recordingId])).rows[0];
    if (!row) throw new MarketplaceMaterialError(404, 'O relatório não está disponível.');
    const body = row.report;
    const parsed = sharedReport.safeParse({ summary: body.summary, strengths: body.strengths, practicePlan: body.practicePlan,
      observations: body.observations, provider: body.provider, simulated: body.simulated,
      overallLevel: body.overallLevel, rubricVersion: body.rubricVersion, limitations: body.limitations ?? [] });
    const criteria = criteriaSchema.safeParse(row.criteria);
    if (!parsed.success || !criteria.success || parsed.data.simulated !== (parsed.data.provider === 'mock')
      || parsed.data.observations.some(item => !criteria.data.some(criterion => criterion.id === item.criterionId))) {
      throw new MarketplaceMaterialError(404, 'O relatório não está disponível.');
    }
    return { grantId: access.grant.id, report: parsed.data, criteria: criteria.data };
  }, services);
}

export async function registerMarketplaceMaterialReads(app: FastifyInstance, services: MarketplaceServiceAvailability, openSource?: OpenMaterialSource) {
  const base = '/api/marketplace/orders/:id/materials/:grantId';
  app.route({ method: ['GET', 'HEAD'], url: `${base}/media`, handler: async (request, reply) => {
    const reader = await openMarketplaceMaterialReader(request, params(request), services, openSource);
    const range = materialByteRange(reader.size, request.headers.range);
    const mime = reader.access.resource.recording.mime_type;
    reply.type(mime).header('Accept-Ranges', 'bytes').header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox")
      .header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(reader.access.resource.recording.has_video ? 'gravacao.webm' : 'gravacao.audio')}`);
    if (!range) { await reader.close(); return reply.code(416).header('Content-Range', `bytes */${reader.size}`).send(); }
    reply.header('Content-Length', range.end - range.start + 1);
    if (range.partial) reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${reader.size}`);
    if (request.method === 'HEAD') { await reader.close(); return reply.send(); }
    request.raw.once('aborted', () => { void reader.close(); });
    reply.raw.once('close', () => { void reader.close(); });
    try { return reply.send(reader.stream(range)); }
    catch (error) { await reader.close(); throw error; }
  } });
  app.get(`${base}/report`, request => readMarketplaceMaterialReport(request, params(request), services));
  app.get(`${base}/export`, async (request, reply) => {
    const result = await readMarketplaceMaterialReport(request, params(request), services, 'export');
    return reply.type('application/json').header('Content-Disposition', 'attachment; filename="relatorio-ia.json"').send(result);
  });
  app.addHook('preClose', async () => { await closeMarketplaceMaterialReaders(app.db); });
}
