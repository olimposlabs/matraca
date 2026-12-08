import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertMutation, IdentityError, requireIdentity } from './auth.js';
import type { Database } from './db.js';
import { defaultLoginTips, loginTipLimits, type LoginTip } from './login-tip-content.js';

const plainText = (maximum: number) => z.string().trim().min(1).max(maximum)
  .refine(value => !/\p{Cc}/u.test(value));
const tipSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
  title: plainText(loginTipLimits.title),
  text: plainText(loginTipLimits.text),
  active: z.boolean(),
  position: z.number().int().min(1).max(loginTipLimits.count),
}).strict();
const publishSchema = z.object({
  tips: z.array(tipSchema).max(loginTipLimits.count).refine(tips =>
    tips.every((tip, index) => tip.position === index + 1) && new Set(tips.map(tip => tip.id)).size === tips.length),
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
}).strict();

type CatalogRow = { revision: number; tips: LoginTip[] | null };

async function readCatalog(db: Database): Promise<{ revision: number; tips: LoginTip[] }> {
  const { rows: [catalog] } = await db.query<CatalogRow>('SELECT revision,tips FROM login_tip_catalog WHERE singleton');
  if (!catalog) throw new Error('Catálogo de dicas sem configuração.');
  return { revision: catalog.revision, tips: catalog.tips ?? defaultLoginTips };
}

async function requireOperator(request: FastifyRequest, client?: PoolClient) {
  const actor = await requireIdentity(request, ['operator'], client);
  if (actor.org.kind !== 'backoffice') throw new IdentityError(403, 'Acesso exclusivo do backoffice.');
  return actor;
}

export async function registerLoginTips(app: FastifyInstance) {
  app.get('/api/login-tips', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { tips } = await readCatalog(app.db);
    return { tips: tips.filter(tip => tip.active) };
  });

  app.get('/api/backoffice/login-tips', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    await requireOperator(request);
    return readCatalog(app.db);
  });

  app.put('/api/backoffice/login-tips', { bodyLimit: 96 * 1024 }, async (request, reply) => {
    assertMutation(request);
    const result = await app.db.transaction(async client => {
      const actor = await requireOperator(request, client);
      const input = publishSchema.safeParse(request.body);
      if (!input.success) throw new IdentityError(400, 'Revise os textos, as posições e o limite de dicas.');
      const { tips, expectedRevision } = input.data;
      const { rows: [published] } = await client.query<{ revision: number }>(
        `UPDATE login_tip_catalog SET tips=$1::jsonb,revision=revision+1
         WHERE singleton AND revision=$2 RETURNING revision`,
        [JSON.stringify(tips), expectedRevision],
      );
      if (!published) return null;
      await client.query(
        'INSERT INTO audit_events (org_id,actor_user_id,event_type,metadata) VALUES ($1,$2,$3,$4)',
        [actor.org.id, actor.user.id, 'login_tips_published', { revision: published.revision, tipCount: tips.length }],
      );
      return { revision: published.revision, tips };
    });
    if (!result) return reply.code(409).send({ error: 'As dicas foram alteradas. Recarregue a lista antes de publicar.' });
    return result;
  });
}
