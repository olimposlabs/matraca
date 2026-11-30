import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { createDatabase, type Database } from '../server/db.js';
import { testDatabaseUrl } from '../server/local-database-config.js';
import { applyPrivacy, privacyPlan } from '../server/privacy-retention.js';

type Person = { orgId: string; userId: string; host: string; cookie: string };
type Kind = 'avatar' | 'proof';
const ownerPath = '/api/marketplace/me/mentor-assets';
const directoryPath = '/api/marketplace/mentors';
const reviewPath = '/api/backoffice/marketplace/mentor-profiles';
const snapshot = { displayName: 'Nome profissional sintético', bio: 'Perfil sintético de revisão.',
  declaredExperience: '', specialties: ['Apresentações'], languages: ['Português'],
  formats: ['online'], serviceCapabilities: ['human_review'] };

describe('AV06: fotos e comprovações privadas de mentores', () => {
  const schema = `mentor_media_${randomUUID().replaceAll('-', '')}`;
  let admin: Database, db: Database, app: FastifyInstance, root: string, databaseUrl: string, jpeg: Buffer;

  beforeAll(async () => {
    const base = testDatabaseUrl();
    admin = createDatabase(base);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const isolated = new URL(base);
    isolated.searchParams.set('options', `-c search_path=${schema}`);
    databaseUrl = isolated.href;
    db = createDatabase(databaseUrl);
    const migrations = new URL('../server/migrations/', import.meta.url);
    for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(name, migrations), 'utf8'));
    }
    root = await mkdtemp(join(tmpdir(), 'matraca-mentor-media-'));
    app = await createApp({ databaseUrl, storageRoot: root });
    jpeg = await sharp({ create: { width: 1190, height: 48, channels: 3, background: '#aa4030' } })
      .withMetadata({ orientation: 1 }).jpeg().toBuffer();
  });

  afterAll(async () => {
    await app?.close();
    await db?.close();
    if (admin) {
      try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
      finally { await admin.close(); }
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function person(role = 'mentor', kind = 'matraca', tenant?: Person): Promise<Person> {
    const orgId = tenant?.orgId ?? randomUUID(), userId = randomUUID();
    const slug = `mentor-media-${orgId}`, host = `${slug}.localhost`;
    if (!tenant) {
      await db.query("INSERT INTO orgs(id,slug,name,kind) VALUES($1,$2,'Organização sintética',$3)", [orgId, slug, kind]);
      await db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [host, orgId]);
    }
    await db.query(`INSERT INTO users(id,org_id,email,name,roles,status)
      VALUES($1,$2,$3,'Pessoa sintética',ARRAY[$4]::text[],'active')`, [userId, orgId, `${userId}@example.test`, role]);
    if (role === 'mentor') await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)', [orgId, userId]);
    const token = randomBytes(32).toString('base64url');
    await db.query(`INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at)
      VALUES($1,$2,$3,$4,clock_timestamp()+interval '1 hour')`,
    [orgId, userId, host, createHash('sha256').update(token).digest('hex')]);
    return { orgId, userId, host, cookie: `matraca_session=${token}` };
  }

  function headers(actor: Person, anonymous = false) {
    return { host: actor.host, 'x-matraca-request': '1', ...(anonymous ? {} : { cookie: actor.cookie }) };
  }

  function upload(actor: Person, kind: Kind = 'avatar', body = jpeg, mime = 'image/jpeg', runtime = app) {
    const boundary = `mentor-image-${randomUUID()}`;
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="imagem.jpeg"\r\nContent-Type: ${mime}\r\n\r\n`),
      body,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return runtime.inject({ method: 'POST', url: `${ownerPath}?kind=${kind}`,
      headers: { ...headers(actor), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  }

  async function asset(actor: Person, kind: Kind = 'avatar') {
    const response = await upload(actor, kind);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ asset: { id: string; width: number; expiresAt: string | null; bytes: number } }>().asset;
  }

  async function agedProof(actor: Person, days: number) {
    const id = randomUUID(), key = `mentor-assets/${actor.orgId}/${id}`;
    const bytes = await sharp(jpeg).webp().toBuffer();
    await app.storage.put(key, Readable.from(bytes));
    await db.query(`WITH time AS (SELECT clock_timestamp()-make_interval(days=>$5) AS created)
      INSERT INTO mentor_assets(id,org_id,user_id,kind,object_key,byte_length,width,height,content_type,created_at,expires_at)
      SELECT $1,$2,$3,'proof',$4,$6,1190,48,'image/webp',created,created+interval '30 days' FROM time`,
    [id, actor.orgId, actor.userId, key, days, bytes.length]);
    return { id, key };
  }

  const get = (actor: Person, url: string, anonymous = false) => app.inject({ method: 'GET', url, headers: headers(actor, anonymous) });
  const remove = (actor: Person, id: string) => app.inject({ method: 'DELETE', url: `${ownerPath}/${id}`, headers: headers(actor) });

  it('normaliza a foto, retira metadados e contabiliza os bytes reais sem expor a chave', async () => {
    const mentor = await person();
    const photo = await asset(mentor);
    expect(Object.keys(photo).sort()).toEqual(['available', 'bytes', 'contentType', 'createdAt', 'expiresAt', 'height', 'id', 'kind', 'width']);
    expect(photo).toMatchObject({ kind: 'avatar', contentType: 'image/webp', width: 1024, expiresAt: null, available: true });
    const proof = await asset(mentor, 'proof');
    expect(proof).toMatchObject({ kind: 'proof', width: 1190, available: true });
    expect(Date.parse(proof.expiresAt ?? '')).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
    const response = await get(mentor, `${ownerPath}/${photo.id}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({ 'cache-control': 'no-store', 'content-type': 'image/webp', 'x-content-type-options': 'nosniff' });
    const meta = await sharp(response.rawPayload).metadata();
    expect(meta).toMatchObject({ format: 'webp', width: 1024 });
    expect(meta.exif).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(response.rawPayload.length).toBe(photo.bytes);
    const inventory = await db.query('SELECT sum(bytes)::int AS bytes,count(*)::int AS count FROM stored_uploads WHERE actor_id=$1',
      [mentor.userId]);
    expect(inventory.rows[0]).toEqual({ bytes: photo.bytes + proof.bytes, count: 2 });
    expect((await db.query('SELECT 1 FROM upload_reservations WHERE actor_id=$1', [mentor.userId])).rowCount).toBe(0);
  });

  it('rejeita formatos e limites sem deixar um objeto ou uma reserva', async () => {
    const mentor = await person();
    expect((await upload(mentor, 'proof', jpeg, 'image/png')).statusCode).toBe(415);
    expect((await upload(mentor, 'proof', jpeg, 'application/pdf')).statusCode).toBe(415);
    expect((await upload(mentor, 'proof', Buffer.from('imagem inválida'))).statusCode).toBe(400);
    expect((await upload(mentor, 'proof', Buffer.alloc(2 * 1024 * 1024 + 10))).statusCode).toBe(413);
    expect((await db.query('SELECT 1 FROM upload_reservations WHERE actor_id=$1', [mentor.userId])).rowCount).toBe(0);
    expect((await db.query('SELECT 1 FROM stored_uploads WHERE actor_id=$1', [mentor.userId])).rowCount).toBe(0);
    await expect(readdir(join(root, 'mentor-assets', mentor.orgId))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cobra admissões e aplica o mesmo teto de armazenamento no inventário', async () => {
    const mentor = await person();
    const limited = await createApp({ databaseUrl, storageRoot: root, uploadLimits: { actorBytes: 2 * 1024 * 1024 + 1 } });
    try {
      expect((await upload(mentor, 'avatar', jpeg, 'image/jpeg', limited)).statusCode).toBe(201);
      expect((await upload(mentor, 'proof', jpeg, 'image/jpeg', limited)).statusCode).toBe(429);
      expect((await db.query('SELECT sum(quantity)::int AS total FROM upload_admissions WHERE actor_id=$1', [mentor.userId])).rows[0].total).toBe(1);
    } finally { await limited.close(); }
  });

  it('somente o dono vê sua imagem; visitante recebe a foto publicada e somente no tenant original', async () => {
    const mentor = await person(), guest = await person('student', 'matraca', mentor);
    const other = await person('mentor', 'matraca', mentor), foreign = await person('student');
    const photo = await asset(mentor), newer = await asset(mentor), proof = await asset(mentor, 'proof');
    const view = `${directoryPath}/${mentor.userId}/avatar`;
    expect((await get(mentor, `${ownerPath}/${proof.id}`, true)).statusCode).toBe(401);
    expect((await get(other, `${ownerPath}/${proof.id}`)).statusCode).toBe(404);
    expect((await get(guest, `${ownerPath}/${proof.id}`)).statusCode).toBe(403);
    expect((await upload(guest)).statusCode).toBe(403);
    expect((await get(guest, view, true)).statusCode).toBe(404);
    await db.query(`INSERT INTO mentor_profiles(org_id,user_id,avatar_asset_id,published_avatar_asset_id,published,published_revision,published_at)
      VALUES($1,$2,$3,$4,$5,1,now())`, [mentor.orgId, mentor.userId, newer.id, photo.id, snapshot]);
    await db.query("UPDATE mentor_applications SET status='approved' WHERE user_id=$1", [mentor.userId]);
    const publicPhoto = await get(guest, view, true);
    expect(publicPhoto.statusCode, publicPhoto.body).toBe(200);
    expect(publicPhoto.rawPayload).toEqual((await get(mentor, `${ownerPath}/${photo.id}`)).rawPayload);
    expect((await get(foreign, view, true)).statusCode).toBe(404);
    expect((await remove(mentor, photo.id)).statusCode).toBe(409);
    await db.query("UPDATE mentor_applications SET status='suspended' WHERE user_id=$1", [mentor.userId]);
    expect((await get(guest, view, true)).statusCode).toBe(404);
    expect((await upload(mentor)).statusCode).toBe(403);
    expect((await get(mentor, `${ownerPath}/${proof.id}`)).statusCode).toBe(200);
  });

  it('a operação só lê fotos e provas da revisão em análise e a trilha distingue ator do alvo', async () => {
    const mentor = await person(), operator = await person('operator', 'backoffice'), other = await person();
    const proof = await asset(mentor, 'proof'), unrelated = await asset(other, 'proof'), avatar = await asset(mentor);
    const url = `${reviewPath}/${mentor.userId}/assets/${proof.id}`;
    const avatarUrl = `${reviewPath}/${mentor.userId}/assets/${avatar.id}`;
    await db.query('INSERT INTO mentor_profiles(org_id,user_id,avatar_asset_id) VALUES($1,$2,$3)', [mentor.orgId, mentor.userId, avatar.id]);
    await db.query('INSERT INTO mentor_profile_proofs(org_id,user_id,asset_id,position) VALUES($1,$2,$3,0)',
      [mentor.orgId, mentor.userId, proof.id]);
    expect((await get(operator, url)).statusCode).toBe(404);
    expect((await get(operator, avatarUrl)).statusCode).toBe(404);
    await db.query("UPDATE mentor_profiles SET review_status='pending',submitted_revision=revision WHERE user_id=$1", [mentor.userId]);
    expect((await upload(mentor, 'proof')).statusCode).toBe(409);
    expect((await get(mentor, url)).statusCode).toBe(403);
    expect((await get(operator, avatarUrl)).statusCode).toBe(200);
    expect((await get(operator, `${reviewPath}/${mentor.userId}/assets/${unrelated.id}`)).statusCode).toBe(404);
    for (let i = 0; i < 2; i++) expect((await get(operator, url)).statusCode).toBe(200);
    expect((await db.query(`SELECT target_org_id,target_user_id,actor_org_id,actor_user_id,outcome,reason
      FROM mentor_asset_access_events WHERE asset_id=$1`, [proof.id])).rows).toEqual([{
      target_org_id: mentor.orgId, target_user_id: mentor.userId, actor_org_id: operator.orgId,
      actor_user_id: operator.userId, outcome: 'allowed', reason: null,
    }]);
    await db.query("UPDATE mentor_profiles SET review_status='approved',submitted_revision=NULL WHERE user_id=$1", [mentor.userId]);
    expect((await get(operator, url)).statusCode).toBe(404);
    expect((await get(operator, avatarUrl)).statusCode).toBe(404);
  });

  it.each(['suspension', 'logout'])('revalida uma alteração concorrente durante o envio (%s)', async reason => {
    const mentor = await person();
    const priorReserve = app.uploads.reserve.bind(app.uploads);
    let reached!: () => void, release!: () => void;
    const reserved = new Promise<void>(resolve => { reached = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const pause = vi.spyOn(app.uploads, 'reserve').mockImplementationOnce(async (target, objects) => {
      await priorReserve(target, objects);
      reached();
      await resume;
    });
    const response = upload(mentor);
    void response.then(() => release());
    try {
      await Promise.race([reserved, response.then(result => { throw new Error(`Reserva não alcançada: ${result.statusCode}`); })]);
      if (reason === 'suspension') {
        await db.query("UPDATE mentor_applications SET status='suspended' WHERE user_id=$1", [mentor.userId]);
      } else {
        await db.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1', [mentor.userId]);
      }
      release();
      expect((await response).statusCode).toBe(reason === 'suspension' ? 403 : 401);
      expect((await db.query('SELECT 1 FROM stored_uploads WHERE actor_id=$1', [mentor.userId])).rowCount).toBe(0);
      expect((await db.query('SELECT 1 FROM upload_reservations WHERE actor_id=$1', [mentor.userId])).rowCount).toBe(0);
    } finally { release(); pause.mockRestore(); }
  });

  it('revoga o arquivo antes de tentar remover bytes e permite repetir após falha parcial', async () => {
    const mentor = await person(), photo = await asset(mentor);
    const failure = vi.spyOn(app.storage, 'removeUploadObject').mockRejectedValueOnce(new Error('falha sintética durante remoção'));
    try {
      expect((await remove(mentor, photo.id)).statusCode).toBe(500);
      expect((await get(mentor, `${ownerPath}/${photo.id}`)).statusCode).toBe(404);
      expect((await db.query('SELECT 1 FROM stored_uploads WHERE actor_id=$1', [mentor.userId])).rowCount).toBe(1);
      expect((await remove(mentor, photo.id)).statusCode).toBe(204);
      expect((await remove(mentor, photo.id)).statusCode).toBe(204);
      expect((await db.query('SELECT 1 FROM stored_uploads WHERE actor_id=$1', [mentor.userId])).rowCount).toBe(0);
    } finally { failure.mockRestore(); }
  });

  it('expira provas em 30 dias mesmo vinculadas e aposenta uploads antigos sem vínculo', async () => {
    const mentor = await person(), operator = await person('operator', 'backoffice');
    const expired = await agedProof(mentor, 31), unattached = await agedProof(mentor, 2);
    const keep = await asset(mentor, 'avatar');
    await db.query("INSERT INTO mentor_profiles(org_id,user_id,review_status,submitted_revision,avatar_asset_id) VALUES($1,$2,'pending',1,$3)",
      [mentor.orgId, mentor.userId, keep.id]);
    await db.query('INSERT INTO mentor_profile_proofs(org_id,user_id,asset_id,position) VALUES($1,$2,$3,0)',
      [mentor.orgId, mentor.userId, expired.id]);
    expect((await get(mentor, `${ownerPath}/${expired.id}`)).statusCode).toBe(404);
    expect((await get(operator, `${reviewPath}/${mentor.userId}/assets/${expired.id}`)).statusCode).toBe(404);
    expect((await db.query('SELECT outcome,reason FROM mentor_asset_access_events WHERE asset_id=$1', [expired.id])).rows)
      .toEqual([{ outcome: 'unavailable', reason: 'retention' }]);
    const preview = await privacyPlan(db, app.storage, {});
    expect(preview.mentorAssets).toBe(2);
    expect(await applyPrivacy(db, app.storage, {}, preview.fingerprint)).toEqual({ recordingsRemoved: 0, mentorAssetsRemoved: 2 });
    for (const item of [expired, unattached]) {
      await expect(app.storage.info(item.key)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect((await get(mentor, `${ownerPath}/${keep.id}`)).statusCode).toBe(200);
    expect((await privacyPlan(db, app.storage, {})).mentorAssets).toBe(0);
  });

  it('expurga mentor sem papel aluno, foto pública, perfil, motivos, prova e acessos do alvo', async () => {
    const mentor = await person(), other = await person('mentor', 'matraca', mentor), operator = await person('operator', 'backoffice');
    const photo = await asset(mentor), proof = await asset(mentor, 'proof'), othersAsset = await asset(other);
    await db.query("UPDATE mentor_applications SET status='approved' WHERE user_id=$1", [mentor.userId]);
    await db.query(`INSERT INTO mentor_profiles(org_id,user_id,avatar_asset_id,published_avatar_asset_id,published,published_revision,published_at,
      review_status,submitted_revision) VALUES($1,$2,$3,$3,$4,1,now(),'pending',1)`, [mentor.orgId, mentor.userId, photo.id, snapshot]);
    await db.query('INSERT INTO mentor_profile_proofs(org_id,user_id,asset_id,position) VALUES($1,$2,$3,0)',
      [mentor.orgId, mentor.userId, proof.id]);
    await db.query(`INSERT INTO mentor_profile_events(org_id,user_id,profile_revision,application_revision,action,reason,actor_org_id,actor_user_id)
      VALUES($1,$2,1,1,'approve','Motivo sintético privado',$3,$4)`, [mentor.orgId, mentor.userId, operator.orgId, operator.userId]);
    expect((await get(operator, `${reviewPath}/${mentor.userId}/assets/${proof.id}`)).statusCode).toBe(200);
    expect((await get(mentor, `${directoryPath}/${mentor.userId}/avatar`, true)).statusCode).toBe(200);
    const keys = await db.query<{ object_key: string }>('SELECT object_key FROM mentor_assets WHERE user_id=$1', [mentor.userId]);
    const scope = { orgId: mentor.orgId, userId: mentor.userId };
    const preview = await privacyPlan(db, app.storage, scope);
    expect(preview).toMatchObject({ accounts: 1, mentorProfiles: 1, mentorProfileEvents: 1, mentorAssetAccessEvents: 1, mentorAssets: 2 });
    expect(await applyPrivacy(db, app.storage, scope, preview.fingerprint)).toEqual({ recordingsRemoved: 0, mentorAssetsRemoved: 2 });
    for (const row of keys.rows) await expect(app.storage.info(row.object_key)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await get(mentor, `${directoryPath}/${mentor.userId}/avatar`, true)).statusCode).toBe(404);
    expect((await get(other, `${ownerPath}/${othersAsset.id}`)).statusCode).toBe(200);
    expect((await privacyPlan(db, app.storage, scope)).mentorProfileEvents).toBe(0);
    expect((await db.query('SELECT 1 FROM mentor_assets WHERE user_id=$1', [mentor.userId])).rowCount).toBe(0);
    expect((await db.query('SELECT 1 FROM mentor_asset_access_events WHERE target_user_id=$1', [mentor.userId])).rowCount).toBe(0);
  });
});
