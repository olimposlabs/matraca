import { execFileSync, spawn } from 'node:child_process';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { localDatabaseConnection, localDatabaseNames } from '../server/local-database-config.js';
import { provisionLocalDatabase } from './provision-local-db.js';
import { createDatabase } from '../server/db.js';
import { mailboxRoot } from '../server/auth.js';
import { marketplaceExamplesKey } from './marketplace-example-data.js';
import { startPostgresCluster } from './db-start.js';
import { sandboxPaths } from './sandbox-paths.js';

const { values, positionals } = parseArgs({
  options: { name: { type: 'string' }, port: { type: 'string', default: '5174' }, confirm: { type: 'string' }, examples: { type: 'boolean', default: false }, marketplace: { type: 'boolean', default: false } },
  allowPositionals: true,
});
const [action] = positionals;
const name = values.name ?? '';
const port = Number(values.port);
if (!['start', 'reset'].includes(action) || positionals.length !== 1 || !/^[a-z][a-z0-9_]{0,24}$/.test(name)) {
  throw new Error('Use pilot:sandbox -- start|reset --name nome_local. O nome aceita letras minúsculas, números e _.');
}
if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 5173 || port === 3001) {
  throw new Error('Informe uma porta livre entre 1024 e 65535, fora das portas do ambiente principal.');
}
if (action === 'reset' && values.confirm !== name) throw new Error('Para apagar o sandbox, confirme o nome exato com --confirm.');

const { storage, schema, domainSuffix } = sandboxPaths(name);
const objects = resolve(storage, 'objects');
const clientRoot = resolve(storage, 'client');
startPostgresCluster();
const control = createDatabase(localDatabaseConnection('bootstrap'));
const database = localDatabaseNames(storage);
const guard = await control.pool.connect();
try {
  const lock = await guard.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1,14)) AS locked', [schema]);
  if (!lock.rows[0].locked) throw new Error('Este sandbox está em execução. Encerre o processo antes de iniciar ou resetar.');
  if (action === 'reset') {
    const canonical = await realpath(storage).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return storage;
      throw error;
    });
    if (canonical !== storage) throw new Error('O caminho do sandbox contém um link simbólico. Reset recusado.');
    await guard.query(`DROP DATABASE IF EXISTS ${database.name}`);
    await guard.query(`DROP ROLE IF EXISTS ${database.runtime},${database.migration}`);
    await rm(storage, { recursive: true, force: true });
    process.stdout.write(`Sandbox ${name} removido.\n`);
  } else {
    await mkdir(storage, { recursive: true, mode: 0o700 });
    if (await realpath(storage) !== storage) throw new Error('O caminho do sandbox contém um link simbólico.');
    const { runtimeUrl, migrationUrl } = await provisionLocalDatabase(storage);
    const env: NodeJS.ProcessEnv = {
      ...process.env, APP_MODE: 'local', DATABASE_URL: runtimeUrl, STORAGE_ROOT: objects,
      PORT: String(port), APP_PUBLIC_PORT: String(port), APP_CLIENT_ROOT: clientRoot,
      APP_PARTNER_DOMAIN_SUFFIX: domainSuffix,
    };
    delete env.MATRACA_MIGRATION_DATABASE_URL;
    delete env.TEST_DATABASE_URL;
    for (const task of ['db:migrate', 'db:seed']) execFileSync('npm', ['run', task], {
      env: { ...env, MATRACA_MIGRATION_DATABASE_URL: migrationUrl }, stdio: 'inherit',
    });
    if (values.marketplace) {
      env.EVALUATION_PROVIDER = 'mock';
    } else if (env.EVALUATION_PROVIDER === 'openai') {
      const runtime = createDatabase(runtimeUrl);
      try {
        if ((await runtime.query('SELECT 1 FROM app_metadata WHERE key=$1', [marketplaceExamplesKey])).rowCount) {
          env.EVALUATION_PROVIDER = 'mock';
        }
      } finally {
        await runtime.close();
      }
    }
    if (values.examples) execFileSync('npm', ['run', 'db:seed:examples', '--', '--invoice'], { env, stdio: 'inherit' });
    if (values.marketplace) {
      execFileSync(process.execPath, ['--import', 'tsx', 'scripts/seed-marketplace-examples.ts', '--name', name], { env, stdio: 'inherit' });
    }
    const domains = [domainSuffix, `parceiro.${domainSuffix}`, `backoffice.${domainSuffix}`];
    execFileSync('npm', ['run', 'build', '--', '--outDir', clientRoot], { env, stdio: 'inherit' });
    for (const hostname of domains) process.stdout.write(`http://${hostname}:${port}\n`);
    process.stdout.write(`Caixa de e-mail local: ${mailboxRoot(objects)}\n`);
    const child = spawn('npm', ['start', '--', '--sandbox', name], { env, stdio: 'inherit', detached: true });
    const stop = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* Already stopped. */ }
      }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      const code = await new Promise<number>((resolveExit, reject) => {
        child.once('error', reject);
        child.once('exit', exit => resolveExit(exit ?? 0));
      });
      process.exitCode = code;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
} finally {
  guard.release();
  await control.close();
}
