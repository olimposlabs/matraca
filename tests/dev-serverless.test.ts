import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabase, type Database } from '../server/db.js';
import { createDevApi } from '../server/dev/api.js';
import { devGateway, devHostname, devHosts } from '../server/dev/http.js';
import { createDevPortal, parseTemporaryDevHosts } from '../server/dev/portal.js';
import { devJobCommand } from '../server/dev/jobs.js';
import { purgeDevFixture } from '../server/dev/purge.js';
import { DevStorage, compositeChecksum, type DevCommand } from '../server/dev/storage.js';
import { S3Client } from '@aws-sdk/client-s3';
import { testDatabaseUrl } from '../server/local-database-config.js';
import { probeMedia } from '../server/media/probe.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { grantCredits, getWallet } from '../server/wallet.js';
import { noLiveLimits } from '../server/evaluation/live-policy.js';

const temporaryHosts = parseTemporaryDevHosts(['standalone', 'partnerdev', 'backoffice'].map(
  api => api + '.execute-api.us-east-1.amazonaws.com',
).join(','));
const devBucket = 'matraca-dev-media-767479119152';

function awsPortalEvent(host: string, rawPath: string, method = 'GET') {
  return {
    version: '2.0', rawPath, headers: { host },
    requestContext: { accountId: '767479119152', apiId: host.split('.')[0], domainName: host, stage: '$default',
      http: { method, sourceIp: '192.0.2.10' } },
  };
}

it('entrega o portal pelo API Gateway autorizado sem abrir conexão no banco', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'matraca-dev-portal-'));
  try {
    const html = '<html lang="pt-BR"><title>Matraca</title></html>';
    await writeFile(join(directory, 'index.html'), html);
    const portal = createDevPortal(temporaryHosts, devBucket, pathToFileURL(directory + '/'));
    const openApi = vi.fn(async () => { throw new Error('O portal estático não consulta o banco.'); });
    const gateway = devGateway(randomBytes(32).toString('base64url'), openApi, portal);
    const event = awsPortalEvent(temporaryHosts[0], '/app/evaluations');
    const page = await gateway(event);
    expect(page.statusCode).toBe(200);
    expect(Buffer.from(page.body, 'base64').toString()).toBe(html);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['content-security-policy']).toContain('https://' + devBucket + '.s3.us-east-1.amazonaws.com');
    expect((await gateway(awsPortalEvent(temporaryHosts[0], '/', 'HEAD'))).body).toBe('');
    expect((await gateway(awsPortalEvent(temporaryHosts[0], '/assets/inexistente.js'))).statusCode).toBe(404);
    expect((await gateway({ ...event, requestContext: undefined })).statusCode).toBe(403);
    expect((await gateway({ ...event, headers: { host: temporaryHosts[1] } })).statusCode).toBe(403);
    expect((await gateway(awsPortalEvent(temporaryHosts[0], '/api/auth/logout', 'POST'))).statusCode).toBe(403);
    expect(() => parseTemporaryDevHosts(temporaryHosts[0])).toThrow();
    expect(openApi).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('usa a configuração do processo ao receber o contexto de invocação do Lambda no bootstrap', async () => {
  vi.stubEnv('APP_MODE', 'aws-dev-bootstrap');
  vi.stubEnv('AWS_REGION', 'us-east-1');
  vi.stubEnv('MATRACA_DB_HOST', 'matraca-dev.cluster-synthetic.us-east-1.rds.amazonaws.com');
  vi.stubEnv('MATRACA_RDS_CA_FILE', '/synthetic/rds-ca.pem');
  try {
    const { bootstrap } = await import('../server/dev/entrypoints.js');
    const lambdaContext = { awsRequestId: randomUUID(), functionName: 'matraca-dev-bootstrap' };
    await expect(Reflect.apply(bootstrap, undefined, [{}, lambdaContext]))
      .rejects.toThrow('Parâmetros de bootstrap inválidos.');
    const syntheticIamToken = 'synthetic-iam-token-'.repeat(150);
    await expect(Reflect.apply(bootstrap, undefined, [{ masterPassword: syntheticIamToken }, lambdaContext]))
      .rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('gera uma definição distinta do Step Functions para cada release', async () => {
  const template = await readFile(new URL('../infra/aws/services.yaml', import.meta.url), 'utf8');
  const definition = /DefinitionString: !Sub \|\n([\s\S]+?)\n {2}WorkflowVersion:/u.exec(template)?.[1];
  if (!definition) throw new Error('Definição do Step Functions DEV ausente.');
  const render = (releaseId: string) => JSON.parse(definition.replaceAll('${ReleaseId}', releaseId));
  expect(render('first-release')).not.toEqual(render('second-release'));
});

describe('contrato DEV sem serviços externos', () => {
  const namespace = `dev_contract_${randomUUID().replaceAll('-', '')}`;
  const token = randomBytes(32).toString('base64url');
  const origin = randomBytes(32).toString('base64url');
  const firstOrg = randomUUID(), secondOrg = randomUUID(), student = randomUUID();
  const records = new Map<string, { number: number; checksum: string }[]>();
  const signals: DevCommand[] = [];
  let connection: string, control: Database, db: Database;
  const storage = {
    async begin() {
      const uploadId = randomUUID();
      records.set(uploadId, []);
      return uploadId;
    },
    async parts(_manifest: object, upload: string) {
      return (records.get(upload) ?? []).map(part => ({ PartNumber: part.number, ChecksumSHA256: part.checksum }));
    },
    async signPart(manifest: { hashes: string[] }, upload: string, part: number) {
      const checksumSha256 = Buffer.from(manifest.hashes[part - 1], 'hex').toString('base64');
      return { url: `https://matraca-dev-fixture.s3.us-east-1.amazonaws.com/${upload}/${part}`, checksumSha256 };
    },
    async finish(manifest: { key: string; bytes: number; hashes: string[] }, upload: string) {
      if (records.get(upload)?.[0]?.checksum !== Buffer.from(manifest.hashes[0], 'hex').toString('base64')) {
        throw Object.assign(new Error('Partes pendentes.'), { statusCode: 409 });
      }
      return { version: 'fixture-version-1', key: manifest.key, bytes: manifest.bytes, checksum: compositeChecksum(manifest.hashes) };
    },
    async abort(_key: string, upload: string) { records.delete(upload); },
    remove: vi.fn(async () => {}),
    purgeRecording: vi.fn(async (_key: string) => {}),
    purgeCommand: vi.fn(async (_command: DevCommand) => {}),
    purgeArtifacts: vi.fn(async (_id: string) => {}),
    async dispatch(command: DevCommand) { signals.push(command); },
    async signRead(key: string, version: string) {
      return `https://matraca-dev-fixture.s3.us-east-1.amazonaws.com/${key}?versionId=${version}`;
    },
  };

  beforeAll(async () => {
    const base = new URL(testDatabaseUrl());
    control = createDatabase(base.toString());
    await control.query(`CREATE SCHEMA ${namespace}`);
    base.searchParams.set('options', `-c search_path=${namespace}`);
    connection = base.toString();
    db = createDatabase(connection);
    const migrations = new URL('../server/migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, migrations), 'utf8'));
    }
    for (const [id, slug, kind, host] of [
      [firstOrg, 'matraca-dev', 'matraca', devHosts[0]],
      [secondOrg, 'parceiro-dev', 'partner', devHosts[1]],
    ]) {
      await db.query("INSERT INTO orgs(id,slug,name,kind) VALUES($1,$2,'Oratória sintética',$3)", [id, slug, kind]);
      await db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)', [host, id]);
    }
    await db.query("INSERT INTO users(id,org_id,email,name,roles,status) VALUES($1,$2,'pessoa@example.test','Pessoa sintética',ARRAY['student'],'active')", [student, firstOrg]);
    await db.query("INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')",
      [firstOrg, student, devHosts[0], createHash('sha256').update(token).digest('hex')]);
    await grantCredits(db, { orgId: firstOrg, userId: student, actorUserId: student, amount: 4, reason: 'Fixture DEV',
      eventKey: 'dev-test-grant', source: 'manual', sourceRef: 'synthetic' });
  });
  afterAll(async () => {
    await db?.close();
    if (control) {
      await control.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
      await control.close();
    }
  });

  function http(path: string, { body, host = devHosts[0], method = 'GET', key = origin }: {
    body?: object; host?: string; method?: string; key?: string;
  } = {}) {
    const gateway = devGateway(origin, () => createDevApi(createDatabase(connection), storage, 'mock', noLiveLimits));
    return gateway({
      version: '2.0', rawPath: path, requestContext: { http: { method } },
      headers: { 'x-matraca-origin': key, 'x-matraca-viewer-host': host, 'x-matraca-viewer-ip': '192.0.2.10',
        origin: `https://${host}`, 'x-matraca-request': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      cookies: [`matraca_session=${token}`], body: body ? JSON.stringify(body) : undefined,
    });
  }

  it('separa sessões por domínio e mantém operações externas fora da entrada DEV', async () => {
    expect((await http('/api/auth/session')).statusCode).toBe(200);
    expect((await http('/api/auth/session', { host: devHosts[1] })).statusCode).toBe(401);
    expect((await http('/api/health', { key: randomBytes(32).toString('base64url') })).statusCode).toBe(403);
    expect((await http('/api/auth/register/client', { method: 'POST', body: {} })).statusCode).toBe(404);
  });

  it('mantém as organizações e sessões separadas nos endereços AWS', async () => {
    await db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2),($3,$4)',
      [temporaryHosts[0], firstOrg, temporaryHosts[1], secondOrg]);
    const directToken = randomBytes(32).toString('base64url');
    await db.query("INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')",
      [firstOrg, student, temporaryHosts[0], createHash('sha256').update(directToken).digest('hex')]);
    const portal = createDevPortal(temporaryHosts, devBucket);
    const gateway = devGateway(origin, () => createDevApi(createDatabase(connection), storage, 'mock', noLiveLimits,
      host => devHostname(host, portal.hosts)), portal);
    for (const [hostname, expected] of [[temporaryHosts[0], 200], [temporaryHosts[1], 401]] as const) {
      const event = awsPortalEvent(hostname, '/api/auth/session');
      expect((await gateway({ ...event, cookies: ['matraca_session=' + directToken] })).statusCode).toBe(expected);
    }
    const write = awsPortalEvent(temporaryHosts[0], '/api/auth/logout', 'POST');
    expect((await gateway({ ...write, headers: { ...write.headers, origin: 'https://' + temporaryHosts[1],
      'x-matraca-request': '1' }, cookies: ['matraca_session=' + directToken] })).statusCode).toBe(403);
  });

  it('consulta a carteira somente no domínio da sessão DEV', async () => {
    const own = await http('/api/wallet');
    expect(own.statusCode, own.body).toBe(200);
    expect(JSON.parse(own.body).wallet).toMatchObject({ balance: 4, reserved: 0 });
    expect((await http('/api/wallet', { host: devHosts[1] })).statusCode).toBe(401);
  });

  it('assina a parte S3 com tamanho e SHA-256 usando credenciais sintéticas offline', async () => {
    const client = new S3Client({ region: 'us-east-1', requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: 'SYNTHETIC', secretAccessKey: randomBytes(32).toString('base64url') } });
    const store = new DevStorage(client, 'matraca-dev-media-fixture', 'matraca-dev-work-fixture');
    const hash = createHash('sha256').update('mídia sintética').digest('hex');
    const key = `recordings/${firstOrg}/${student}/${randomUUID()}`;
    const signed = await store.signPart({ key, bytes: 14, hashes: [hash] }, 'multipart-fixture', 1);
    const url = new URL(signed.url);
    expect(url.host).toBe('matraca-dev-media-fixture.s3.us-east-1.amazonaws.com');
    expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual(['content-length', 'host', 'x-amz-checksum-sha256']);
    expect(url.searchParams.get('uploadId')).toBe('multipart-fixture');
    expect(signed.checksumSha256).toBe(Buffer.from(hash, 'hex').toString('base64'));
    client.destroy();
  });

  it('aceita mídia versionada e liquida avaliação mock uma vez por pedido', async () => {
    const file = new URL('./fixtures/media/media-recorder.webm', import.meta.url);
    const bytes = await readFile(file);
    const partHashes = [createHash('sha256').update(bytes).digest('hex')];
    const metadata = { purpose: 'free', source: 'upload', objective: 'Praticar uma abertura.' };
    const manifest = { clientKey: randomUUID(), metadata, filename: 'fixture.webm', bytes: bytes.length, partHashes };
    const base = '/api/recordings/uploads';
    const begin = await http(base, { method: 'POST', body: manifest });
    expect(begin.statusCode, begin.body).toBe(201);
    const { id } = JSON.parse(begin.body) as { id: string };
    const part = await http(`${base}/${id}/parts/1`, { method: 'POST' });
    expect(part.statusCode, part.body).toBe(200);
    const instruction = JSON.parse(part.body) as { url: string; checksumSha256: string };
    const uploadId = new URL(instruction.url).pathname.split('/')[1];
    records.get(uploadId)?.push({ number: 1, checksum: instruction.checksumSha256 });
    const complete = await http(`${base}/${id}/complete`, { method: 'POST', body: manifest });
    expect(complete.statusCode, complete.body).toBe(202);
    expect(signals).toContainEqual({ kind: 'recording', id });
    expect((await http(`/api/recordings/${id}/media`)).statusCode).toBe(404);
    const media = await probeMedia(fileURLToPath(file), {
      maxBytes: 100 * 1024 ** 2, maxDurationSeconds: 300, maxPackets: 1_000_000, signal: AbortSignal.timeout(10_000),
    });
    expect(await devJobCommand(db, storage, noLiveLimits, { operation: 'prepare-recording', id })).toMatchObject({ status: 'ready' });
    const final = { operation: 'finish-recording', id, media };
    await devJobCommand(db, storage, noLiveLimits, final);
    await devJobCommand(db, storage, noLiveLimits, final);
    const player = await http(`/api/recordings/${id}/media`);
    expect(player.statusCode, player.body).toBe(302);
    expect(player.headers.location).toContain('versionId=fixture-version-1');
    expect((await http(`/api/recordings/${id}/media`, { host: devHosts[1] })).statusCode).toBe(401);
    const request = { recordingId: id, clientKey: randomUUID() };
    const evaluation = await http('/api/evaluations', { method: 'POST', body: request });
    expect(evaluation.statusCode, evaluation.body).toBe(202);
    const operation = { operation: 'mock-evaluate', id: JSON.parse(evaluation.body).evaluation.id as string };
    expect(signals).toContainEqual({ kind: 'mock-evaluation', id: operation.id });
    await devJobCommand(db, storage, noLiveLimits, operation);
    await devJobCommand(db, storage, noLiveLimits, operation);
    const report = await http(`/api/evaluations/${operation.id}`);
    expect(report.statusCode, report.body).toBe(200);
    expect(JSON.parse(report.body).evaluation).toMatchObject({ status: 'completed', provider: 'mock' });
    expect(await getWallet(db, { orgId: firstOrg, userId: student })).toEqual({ available: 3, balance: 3, reserved: 0 });
    await expect(purgeDevFixture(db, storage, { orgId: secondOrg, studentId: student })).rejects.toThrow('aluno sintético');
    expect(await purgeDevFixture(db, storage, { orgId: firstOrg, studentId: student })).toEqual({ recordings: 1, evaluations: 1, uploads: 1 });
    expect(storage.purgeRecording).toHaveBeenCalledWith(`recordings/${firstOrg}/${student}/${id}`);
    expect(storage.purgeArtifacts).toHaveBeenCalledWith(operation.id);
    expect((await db.query('SELECT report FROM evaluation_results WHERE request_id=$1', [operation.id])).rows[0].report).toEqual({});
    expect((await http(`/api/recordings/${id}/media`)).statusCode).toBe(401);
  });

  it('libera a reserva de um envio vencido antes de uma nova admissão', async () => {
    const org = randomUUID(), user = randomUUID();
    await db.query("INSERT INTO orgs(id,slug,name,kind) VALUES($1,$2,'Expiração sintética','matraca')", [org, `expiry-${org}`]);
    await db.query("INSERT INTO users(id,org_id,email,name,roles,status) VALUES($1,$2,'expira@example.test','Pessoa sintética',ARRAY['student'],'active')", [user, org]);
    const actor = { org: { id: org, slug: `expiry-${org}`, name: 'Expiração sintética', kind: 'matraca' as const, settings: {}, branding: {} },
      user: { id: user, orgId: org, name: 'Pessoa sintética', email: 'expira@example.test', roles: ['student' as const] } };
    const id = randomUUID(), key = `recordings/${org}/${user}/${id}`;
    const checksum = createHash('sha256').update('fixture').digest('hex');
    await db.query(`INSERT INTO recording_uploads
      (id,org_id,student_id,client_key,object_key,byte_length,part_hashes,fingerprint,multipart_id,expires_at)
      VALUES($1,$2,$3,$4,$5,7,ARRAY[$6],$6,'fixture-multipart',clock_timestamp()-interval '1 second')`, [id, org, user, randomUUID(), key, checksum]);
    await db.query('INSERT INTO upload_reservations(object_key,org_id,actor_id,bytes,expires_at) VALUES($1,$2,$3,7,now())', [key, org, user]);
    const { reconcileDevUploads } = await import('../server/dev/uploads.js');
    await reconcileDevUploads(db, storage, actor);
    expect(storage.purgeRecording).toHaveBeenCalledWith(key);
    expect((await db.query('SELECT 1 FROM upload_reservations WHERE object_key=$1', [key])).rowCount).toBe(0);
  });
});
