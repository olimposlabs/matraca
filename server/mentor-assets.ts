import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import sharp from 'sharp';
import { z } from 'zod';
import { removeRetiredMentorAsset, unreferencedMentorAsset } from './mentor-asset-retention.js';
import { withMentorOperator, withMentorOwner, withPublicMentor, type MentorTarget } from './mentor-profiles.js';
import { uploadDeadline } from './upload-capacity.js';

const limitBytes = 2 * 1024 * 1024;
const contentType = 'image/webp';
const formats = new Set(['jpeg', 'png', 'webp']);
const ownerPath = '/api/marketplace/me/mentor-assets';
const uploadQuery = z.object({ kind: z.enum(['avatar', 'proof']) }).strict();
const assetParams = z.object({ assetId: z.uuid() });
const publicParams = z.object({ id: z.uuid() });
const reviewParams = z.object({ userId: z.uuid(), assetId: z.uuid() });
type AssetKind = z.infer<typeof uploadQuery>['kind'];
type AssetFile = { id: string; object_key: string };
type AssetRow = {
  id: string; kind: AssetKind; width: number; height: number; byte_length: string;
  created_at: Date; expires_at: Date | null;
};
type ProtectedAsset = AssetFile & { expires_at: Date | null; retired_at: Date | null; removed_at: Date | null };

class MentorAssetError extends Error {
  constructor(public readonly statusCode: number, message: string) { super(message); }
}

function missingAsset(): never {
  throw new MentorAssetError(404, 'Imagem não encontrada ou indisponível.');
}

async function checkUploadState(client: PoolClient, target: MentorTarget) {
  if (target.application.status === 'suspended') throw new MentorAssetError(403, 'A candidatura está suspensa.');
  const profile = (await client.query<{ review_status: string }>(`
    SELECT review_status FROM mentor_profiles WHERE org_id=$1 AND user_id=$2`, [target.orgId, target.userId])).rows[0];
  if (profile?.review_status === 'pending' || !profile && target.application.status === 'pending') {
    throw new MentorAssetError(409, 'Aguarde a revisão ou retire a candidatura antes de enviar outra imagem.');
  }
}

async function imageToWebp(request: FastifyRequest, kind: AssetKind, upload: ReturnType<typeof uploadDeadline>) {
  let original: Buffer | undefined;
  let declaredType: string | undefined;
  for await (const part of request.parts({ limits: { fileSize: limitBytes + 1, files: 1, fields: 0, parts: 2 } })) {
    if (part.type !== 'file' || part.fieldname !== 'file') {
      throw new MentorAssetError(400, 'Envie somente o campo de arquivo file.');
    }
    original = await part.toBuffer();
    declaredType = part.mimetype;
    if (part.file.truncated || original.length > limitBytes) throw new MentorAssetError(413, 'A imagem excede 2 MiB.');
  }
  upload.received();
  if (!original?.length) throw new MentorAssetError(400, 'Selecione uma imagem.');
  if (!declaredType?.startsWith('image/') || !formats.has(declaredType.slice('image/'.length))) {
    throw new MentorAssetError(415, 'Use uma imagem PNG, JPEG ou WebP.');
  }

  try {
    const image = sharp(original, { limitInputPixels: 16_000_000, failOn: 'warning' });
    const metadata = await image.metadata();
    if (!metadata.format || declaredType !== `image/${metadata.format}`) {
      throw new MentorAssetError(415, 'O conteúdo não corresponde ao tipo de imagem enviado.');
    }
    if (!metadata.width || !metadata.height || metadata.width > 4096 || metadata.height > 4096 || (metadata.pages ?? 1) !== 1) {
      throw new MentorAssetError(400, 'Use uma única imagem estática de até 4096 pixels por dimensão.');
    }
    const size = kind === 'avatar' ? 1024 : 2048;
    const encoded = await image.rotate().resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 85 }).toBuffer({ resolveWithObject: true });
    if (encoded.data.length > limitBytes) throw new MentorAssetError(413, 'A imagem normalizada excede 2 MiB.');
    return encoded;
  } catch (error) {
    if (error instanceof MentorAssetError) throw error;
    throw new MentorAssetError(400, 'Não foi possível validar a imagem.');
  }
}

async function uploadAsset(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply, kind: AssetKind) {
  const owner = await withMentorOwner(request, false, async (client, _actor, target) => {
    await checkUploadState(client, target);
    return target;
  });
  if (!request.isMultipart()) throw new MentorAssetError(415, 'Envie uma imagem PNG, JPEG ou WebP.');

  const id = randomUUID();
  const key = `mentor-assets/${owner.orgId}/${id}`;
  const upload = uploadDeadline(request, reply);
  try {
    await app.uploads.reserve({ orgId: owner.orgId, actorId: owner.userId }, [{ key, bytes: limitBytes }]);
    const encoded = await imageToWebp(request, kind, upload);
    const asset = await withMentorOwner(request, true, async (client, _actor, target) => {
      if (target.orgId !== owner.orgId || target.userId !== owner.userId) {
        throw new MentorAssetError(403, 'A autorização de envio mudou. Entre novamente.');
      }
      await checkUploadState(client, target);
      if (upload.signal.aborted) throw new MentorAssetError(400, 'O envio foi interrompido.');
      await app.uploads.lock(client, [key]);
      await app.storage.put(key, Readable.from(encoded.data), { bytes: limitBytes, signal: upload.signal });
      const result = await client.query<AssetRow>(`
        INSERT INTO mentor_assets(id,org_id,user_id,kind,object_key,content_type,width,height,byte_length,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $4='proof' THEN clock_timestamp()+interval '30 days' END)
        RETURNING id,kind,width,height,byte_length,created_at,expires_at`,
      [id, target.orgId, target.userId, kind, key, contentType, encoded.info.width, encoded.info.height, encoded.data.length]);
      await app.uploads.commit(client, [key]);
      return result.rows[0];
    });
    return reply.code(201).send({ asset: {
      id: asset.id, kind: asset.kind, contentType, width: asset.width, height: asset.height, bytes: Number(asset.byte_length),
      createdAt: asset.created_at.toISOString(), expiresAt: asset.expires_at?.toISOString() ?? null, available: true,
    } });
  } catch (error) {
    if (upload.signal.aborted) throw new MentorAssetError(400, 'O envio foi interrompido.');
    throw error;
  } finally {
    upload.close();
    await app.uploads.reconcile([key]).catch(() => {});
  }
}

async function readAsset(app: FastifyInstance, asset: AssetFile) {
  try { return await readFile(app.storage.path(asset.object_key)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function assetUnavailable(client: PoolClient, asset: ProtectedAsset) {
  if (asset.retired_at || asset.removed_at) return true;
  if (!asset.expires_at) return false;
  // Use the database clock after locking the candidate row, including after a lock wait.
  return !!(await client.query('SELECT 1 FROM mentor_assets WHERE id=$1 AND expires_at<=clock_timestamp()', [asset.id])).rowCount;
}

function sendImage(reply: FastifyReply, image: Buffer | null) {
  if (!image) return missingAsset();
  return reply.type(contentType).header('Content-Length', image.length)
    .header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox")
    .send(image);
}

async function retireOwnAsset(app: FastifyInstance, request: FastifyRequest, assetId: string) {
  const retired = await withMentorOwner(request, true, async (client, _actor, target) => {
    const current = (await client.query<AssetFile & { removed_at: Date | null }>(`
      SELECT id,object_key,removed_at FROM mentor_assets WHERE org_id=$1 AND user_id=$2 AND id=$3 FOR UPDATE`,
    [target.orgId, target.userId, assetId])).rows[0];
    if (!current) return missingAsset();
    if (current.removed_at) return null;
    const found = await client.query<AssetFile>(`UPDATE mentor_assets a SET retired_at=COALESCE(retired_at,clock_timestamp())
      WHERE a.id=$1 AND ${unreferencedMentorAsset} RETURNING id,object_key`, [assetId]);
    if (!found.rowCount) throw new MentorAssetError(409, 'Retire a imagem do perfil e salve antes de removê-la.');
    return found.rows[0];
  });
  if (retired) await removeRetiredMentorAsset(app.db, app.storage, retired);
}

export async function registerMentorAssets(app: FastifyInstance) {
  app.post(ownerPath, async (request, reply) => {
    const query = uploadQuery.safeParse(request.query);
    if (!query.success) throw new MentorAssetError(400, 'Informe o tipo de imagem para enviar.');
    return uploadAsset(app, request, reply, query.data.kind);
  });

  app.get(`${ownerPath}/:assetId`, async (request, reply) => {
    const params = assetParams.safeParse(request.params);
    if (!params.success) return missingAsset();
    const image = await withMentorOwner(request, false, async (client, _actor, target) => {
      const asset = (await client.query<ProtectedAsset>(`SELECT id,object_key,expires_at,retired_at,removed_at
        FROM mentor_assets WHERE id=$1 AND org_id=$2 AND user_id=$3 FOR SHARE`,
      [params.data.assetId, target.orgId, target.userId])).rows[0];
      return asset && !(await assetUnavailable(client, asset)) ? readAsset(app, asset) : null;
    });
    return sendImage(reply, image);
  });

  app.delete(`${ownerPath}/:assetId`, async (request, reply) => {
    const params = assetParams.safeParse(request.params);
    if (!params.success) return missingAsset();
    await retireOwnAsset(app, request, params.data.assetId);
    return reply.code(204).send();
  });

  app.get('/api/marketplace/mentors/:id/avatar', async (request, reply) => {
    const params = publicParams.safeParse(request.params);
    if (!params.success) return missingAsset();
    const image = await withPublicMentor(request, params.data.id, async (client, target, profile, mentor) => {
      if (!mentor.avatarUrl) return null;
      const asset = (await client.query<AssetFile>(`SELECT id,object_key FROM mentor_assets
        WHERE id=$1 AND org_id=$2 AND user_id=$3 AND kind='avatar' AND retired_at IS NULL AND removed_at IS NULL FOR SHARE`,
      [profile.published_avatar_asset_id, target.orgId, target.userId])).rows[0];
      return asset ? readAsset(app, asset) : null;
    });
    return sendImage(reply, image);
  });

  app.get('/api/backoffice/marketplace/mentor-profiles/:userId/assets/:assetId', async (request, reply) => {
    const params = reviewParams.safeParse(request.params);
    if (!params.success) return missingAsset();
    const image = await withMentorOperator(request, params.data.userId, false, async (client, actor, target) => {
      if (target.application.status === 'suspended') return null;
      const asset = (await client.query<ProtectedAsset>(`
        SELECT a.id,a.object_key,a.expires_at,a.retired_at,a.removed_at FROM mentor_profiles p
        JOIN mentor_assets a ON (a.org_id,a.user_id)=(p.org_id,p.user_id)
        WHERE p.org_id=$1 AND p.user_id=$2 AND a.id=$3
          AND p.review_status='pending' AND p.submitted_revision=p.revision
          AND ((a.kind='avatar' AND a.id=p.avatar_asset_id) OR (a.kind='proof' AND EXISTS (
            SELECT 1 FROM mentor_profile_proofs f WHERE (f.org_id,f.user_id,f.asset_id)=(a.org_id,a.user_id,a.id)
          ))) FOR SHARE OF a`,
      [target.orgId, target.userId, params.data.assetId])).rows[0];
      if (!asset) return null;
      const retired = await assetUnavailable(client, asset);
      const bytes = retired ? null : await readAsset(app, asset);
      await client.query(`INSERT INTO mentor_asset_access_events(
        asset_id,target_org_id,target_user_id,actor_org_id,actor_user_id,outcome,reason,bucket)
        VALUES($1,$2,$3,$4,$5,$6,$7,date_bin('10 minutes',clock_timestamp(),'2000-01-01T00:00:00Z'))
        ON CONFLICT DO NOTHING`, [asset.id, target.orgId, target.userId, actor.org.id, actor.user.id,
        bytes ? 'allowed' : 'unavailable', bytes ? null : retired ? 'retention' : 'not_found']);
      return bytes;
    });
    return sendImage(reply, image);
  });
}
