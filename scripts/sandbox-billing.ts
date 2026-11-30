import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { SandboxCloseGuard } from '../server/billing.js';
import { localPartnerDomainSuffix } from '../server/config.js';
import { localDatabaseNames, localPostgresPort } from '../server/local-database-config.js';
import { sandboxPaths } from './sandbox-paths.js';

export const sandboxBillingError = 'O fechamento antecipado de exemplo exige um sandbox local isolado.';

async function isRealDirectory(path: string, allowMissing = false) {
  const entry = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  return entry ? entry.isDirectory() && await realpath(path) === path : allowMissing;
}

export function sandboxCloseGuard(name: string, config: { databaseUrl: string; storageRoot: string }): SandboxCloseGuard {
  if (!/^[a-z][a-z0-9_]{0,24}$/.test(name)) throw new Error(sandboxBillingError);
  const sandbox = sandboxPaths(name);
  const directory = resolve(sandbox.storage, 'objects');
  const expected = localDatabaseNames(sandbox.storage);
  let url: URL;
  try { url = new URL(config.databaseUrl); } catch { throw new Error(sandboxBillingError); }
  if (config.storageRoot !== directory || localPartnerDomainSuffix() !== sandbox.domainSuffix
    || url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.port !== String(localPostgresPort)
    || url.pathname !== `/${expected.name}` || url.username !== expected.runtime || url.search || url.hash) {
    throw new Error(sandboxBillingError);
  }

  return async client => {
    if (!await isRealDirectory(sandbox.storage) || !await isRealDirectory(directory, true)) return false;
    const { rows: [result] } = await client.query<{ isolated: boolean }>(`
      SELECT current_database()=$1 AND session_user=$2 AND current_user=$2 AND current_schema()='public' AS isolated
    `, [expected.name, expected.runtime]);
    return result?.isolated === true;
  };
}
