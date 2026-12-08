import { applyDatabaseMigrations } from '../server/database-migrations.js';
import { createDatabase } from '../server/db.js';
import { migrationDatabaseUrl } from '../server/local-database-config.js';
const db = createDatabase(migrationDatabaseUrl());
try {
  await db.transaction(async client => {
    await applyDatabaseMigrations(client, new URL('../server/migrations/', import.meta.url),
      name => process.stdout.write(`Migração aplicada ${name}\n`));
    const owner = (await client.query<{ name: string }>('SELECT current_user AS name')).rows[0].name;
    if (/^matraca_migrate_[a-f0-9]{20}$/u.test(owner)) {
      const runtime = owner.replace(/^matraca_migrate_/u, 'matraca_app_');
      await client.query(`REVOKE ALL ON schema_migrations FROM ${runtime}`);
      await client.query(`REVOKE INSERT, DELETE ON login_tip_catalog FROM ${runtime}`);
    }
  });
} finally { await db.close(); }
