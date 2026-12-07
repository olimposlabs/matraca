import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

export async function applyDatabaseMigrations(client: PoolClient, directory: URL, onApplied?: (name: string) => void) {
  await client.query('SELECT pg_advisory_xact_lock(64281291)');
  await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
  const { rows } = await client.query<{ name: string; checksum: string }>(
    'SELECT name,checksum FROM schema_migrations ORDER BY name',
  );
  const inventory = new Set(names);
  const applied = new Map(rows.map(row => [row.name, row.checksum]));
  for (const name of applied.keys()) {
    if (!inventory.has(name)) throw new Error(`Arquivo ausente para a migração já aplicada ${name}.`);
  }
  const pending: { name: string; sql: string; checksum: string }[] = [];
  for (const name of names) {
    const sql = await readFile(new URL(name, directory), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const previous = applied.get(name);
    if (previous === undefined) pending.push({ name, sql, checksum });
    else if (previous !== checksum) throw new Error(`Migração já aplicada foi alterada: ${name}`);
  }
  for (const { name, sql, checksum } of pending) {
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (name,checksum) VALUES ($1,$2)', [name, checksum]);
    onApplied?.(name);
  }
}
