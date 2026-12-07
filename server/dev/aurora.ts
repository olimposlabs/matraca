import { readFile } from 'node:fs/promises';
import { Signer } from '@aws-sdk/rds-signer';
import { createDatabase } from '../db.js';

export async function connectDevAurora(env: NodeJS.ProcessEnv = process.env) {
  const { MATRACA_DB_HOST: hostname, MATRACA_DB_USER: username, MATRACA_RDS_CA_FILE: caFile } = env;
  if (env.APP_MODE !== 'aws-dev' || env.AWS_REGION !== 'us-east-1' || !hostname
    || !/^[a-z0-9.-]+\.us-east-1\.rds\.amazonaws\.com$/u.test(hostname)
    || !username || !/^matraca_dev_(api|jobs|migrate)$/u.test(username) || !caFile) {
    throw new Error('Configuração do Aurora DEV inválida.');
  }
  const ca = await readFile(caFile, 'utf8');
  const signer = new Signer({ hostname, port: 5432, region: 'us-east-1', username });
  return createDatabase({
    host: hostname, database: 'matraca', port: 5432, user: username, password: () => signer.getAuthToken(),
    ssl: { ca, rejectUnauthorized: true }, max: 3, connectionTimeoutMillis: 24_000,
  });
}
