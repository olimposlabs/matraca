import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { applyDatabaseMigrations } from '../database-migrations.js';
import { createDatabase, type Database } from '../db.js';
import { createPasswordProvider, validatePassword } from '../passwords.js';
import { grantCredits } from '../wallet.js';
import { devHosts } from './http.js';
import { makeDevStorage } from './runtime.js';
import { purgeDevFixture } from './purge.js';

const input = z.object({
  masterPassword: z.string().min(20).max(8192),
  fixturePassword: z.string().min(20).max(128).optional(),
  purge: z.object({ orgId: z.uuid(), studentId: z.uuid() }).strict().optional(),
}).strict();
const roles = ['matraca_dev_migrate', 'matraca_dev_api', 'matraca_dev_jobs'] as const;

async function prepareRoles(client: PoolClient) {
  await client.query('SELECT pg_advisory_xact_lock(64281291)');
  for (const role of roles) {
    const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role]);
    if (!exists.rowCount) await client.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);
  }
  await client.query('GRANT rds_iam TO matraca_dev_api, matraca_dev_jobs');
  await client.query('REVOKE rds_iam FROM matraca_dev_migrate');
  await client.query('GRANT matraca_dev_migrate TO matraca_admin');
  await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await client.query('GRANT USAGE, CREATE ON SCHEMA public TO matraca_dev_migrate');
  await client.query('GRANT USAGE ON SCHEMA public TO matraca_dev_api,matraca_dev_jobs');
  await client.query('SET LOCAL ROLE matraca_dev_migrate');
  await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO matraca_dev_api,matraca_dev_jobs');
  await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO matraca_dev_api,matraca_dev_jobs');
}

async function seedDevFixtures(db: Database, password: string) {
  const hash = await createPasswordProvider().hash(validatePassword(password));
  return db.transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(64281291)');
    const students: { orgId: string; userId: string }[] = [];
    for (const [slug, name, kind, host] of [
      ['matraca-dev', 'Matraca DEV', 'matraca', devHosts[0]],
      ['parceiro-dev', 'Horizonte Oratória DEV', 'partner', devHosts[1]],
      ['backoffice-dev', 'Operações Matraca DEV', 'backoffice', devHosts[2]],
    ] as const) {
      await client.query('INSERT INTO orgs(slug,name,kind) VALUES($1,$2,$3) ON CONFLICT(slug) DO NOTHING', [slug, name, kind]);
      const org = (await client.query<{ id: string; kind: string }>('SELECT id,kind FROM orgs WHERE slug=$1', [slug])).rows[0];
      if (org.kind !== kind) throw new Error('A organização sintética mudou de tipo.');
      await client.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2) ON CONFLICT(hostname) DO NOTHING', [host, org.id]);
      if (!(await client.query('SELECT 1 FROM domains WHERE hostname=$1 AND org_id=$2', [host, org.id])).rowCount) {
        throw new Error('O domínio DEV já tem outra organização.');
      }
      const profiles = kind === 'backoffice' ? [['operador@example.test', 'Operador DEV', 'operator']]
        : kind === 'partner' ? [['aluno@example.test', 'Aluno DEV', 'student'], ['escola@example.test', 'Escola DEV', 'org_admin']]
          : [['aluno@example.test', 'Aluno DEV', 'student']];
      for (const [email, display, role] of profiles) {
        await client.query(`INSERT INTO users(org_id,email,name,roles,status) VALUES($1,$2,$3,$4,'active')
          ON CONFLICT(org_id,email) DO NOTHING`, [org.id, email, display, [role]]);
        const user = (await client.query<{ id: string }>('SELECT id FROM users WHERE org_id=$1 AND email=$2', [org.id, email])).rows[0];
        await client.query(`INSERT INTO password_credentials(org_id,user_id,password_hash,email_verified_at)
          VALUES($1,$2,$3,clock_timestamp()) ON CONFLICT(org_id,user_id) DO NOTHING`, [org.id, user.id, hash]);
        if (role === 'student') students.push({ orgId: org.id, userId: user.id });
      }
    }
    return students;
  });
}

/** Only the temporary bootstrap function exposes this handler. */
export async function bootstrapDev(event: unknown, env: NodeJS.ProcessEnv = process.env) {
  const hostname = env.MATRACA_DB_HOST;
  if (env.APP_MODE !== 'aws-dev-bootstrap' || env.AWS_REGION !== 'us-east-1'
    || !hostname || !/^[a-z0-9.-]+\.us-east-1\.rds\.amazonaws\.com$/u.test(hostname)
    || !env.MATRACA_RDS_CA_FILE) throw new Error('Bootstrap permitido apenas no Aurora DEV.');
  const data = input.safeParse(event);
  if (!data.success) throw new Error('Parâmetros de bootstrap inválidos.');
  const db = createDatabase({
    host: hostname, port: 5432, database: 'matraca', user: 'matraca_admin', password: data.data.masterPassword,
    ssl: { ca: await readFile(env.MATRACA_RDS_CA_FILE, 'utf8'), rejectUnauthorized: true },
    max: 1, connectionTimeoutMillis: 40_000, statement_timeout: 90_000,
  });
  let applied = 0;
  let stage = 'migrações';
  try {
    if (data.data.purge) {
      stage = 'expurgo da fixture sintética';
      const storage = makeDevStorage({ ...env, APP_MODE: 'aws-dev' });
      return await purgeDevFixture(db, storage, data.data.purge);
    }
    await db.transaction(async client => {
      await prepareRoles(client);
      await applyDatabaseMigrations(client, new URL('../../migrations/', import.meta.url), () => { applied++; });
      await client.query('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO matraca_dev_api,matraca_dev_jobs');
      await client.query('GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO matraca_dev_api,matraca_dev_jobs');
      await client.query('REVOKE ALL ON schema_migrations FROM matraca_dev_api,matraca_dev_jobs');
    });
    stage = 'fixtures sintéticas';
    const students = data.data.fixturePassword ? await seedDevFixtures(db, data.data.fixturePassword) : [];
    for (const student of students) {
      await grantCredits(db, { ...student, amount: 8, source: 'manual', sourceRef: 'dev-synthetic',
        eventKey: 'dev-synthetic-initial', reason: 'Aceite sintético DEV', actorUserId: student.userId });
    }
    return { migrationCount: applied, syntheticStudents: students.length };
  } catch {
    throw new Error(`Falha no bootstrap DEV durante ${stage}.`);
  } finally {
    await db.close();
  }
}
