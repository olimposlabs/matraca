import { randomUUID } from 'node:crypto';
import { readFile,readdir } from 'node:fs/promises';
import { expect,it } from 'vitest';
import { createDatabase } from '../server/db.js';
import { testDatabaseUrl } from '../server/local-database-config.js';
import { offerProfessional } from './mentor-offer-fixture.js';

it('AV08 upgrade 026→028 preserva identidade, sessão, carteira, oferta e bloqueio preexistente',async()=>{
  const schema=`request_upgrade_${randomUUID().replaceAll('-','')}`,base=testDatabaseUrl(),control=createDatabase(base),url=new URL(base);
  url.searchParams.set('options',`-c search_path=${schema}`);const db=createDatabase(url.href);
  const migrations=new URL('../server/migrations/',import.meta.url),orgId=randomUUID(),userId=randomUUID();
  try {
    await control.query(`CREATE SCHEMA ${schema}`);
    for(const name of (await readdir(migrations)).filter(name=>name.endsWith('.sql')&&name<'027_marketplace_requests.sql').sort())
      await db.query(await readFile(new URL(name,migrations),'utf8'));
    await db.query("INSERT INTO orgs(id,slug,name,kind) VALUES($1,$2,'Upgrade sintético','matraca')",[orgId,`upgrade-${orgId}`]);
    await db.query("INSERT INTO domains(hostname,org_id) VALUES('upgrade.localhost',$1)",[orgId]);
    await db.query("INSERT INTO users(id,org_id,email,name,roles,status) VALUES($1,$2,'upgrade@example.test','Pessoa sintética',ARRAY['student','mentor'],'active')",[userId,orgId]);
    await db.query("INSERT INTO mentor_applications(org_id,user_id,status,revision) VALUES($1,$2,'approved',3)",[orgId,userId]);
    await db.query(`INSERT INTO mentor_profiles(org_id,user_id,revision,review_status,draft,published,published_revision,published_at)
      VALUES($1,$2,1,'approved',$3,$3,1,clock_timestamp())`,[orgId,userId,offerProfessional]);
    await db.query('INSERT INTO wallets(org_id,user_id) VALUES($1,$2)',[orgId,userId]);
    await db.query(`INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at)
      VALUES($1,$2,'upgrade.localhost',repeat('a',64),clock_timestamp()+interval '1 hour')`,[orgId,userId]);
    const snapshot=async()=> (await db.query(`SELECT
      (SELECT to_jsonb(u) FROM users u WHERE id=$1) AS identity,
      (SELECT jsonb_agg(to_jsonb(s)) FROM sessions s WHERE user_id=$1) AS sessions,
      (SELECT to_jsonb(w) FROM wallets w WHERE user_id=$1) AS wallet,
      (SELECT to_jsonb(a) FROM mentor_applications a WHERE user_id=$1) AS application,
      (SELECT to_jsonb(p) FROM mentor_profiles p WHERE user_id=$1) AS profile`,[userId])).rows[0];
    await db.query(`INSERT INTO mentor_offers(org_id,mentor_id,service_type,draft,client_key,fingerprint) VALUES($1,$2,'human_review','{"serviceType":"human_review"}',gen_random_uuid(),repeat('b',64))`,[orgId,userId]);
    const offers=(await db.query('SELECT * FROM mentor_offers')).rows;
    const before=await snapshot();await db.query(await readFile(new URL('027_marketplace_requests.sql',migrations),'utf8'));
    expect((await db.query('SELECT * FROM mentor_offers')).rows).toEqual(offers);
    expect(await snapshot()).toEqual(before);
    expect((await db.query('SELECT 1 FROM marketplace_requests')).rowCount).toBe(0);
    expect((await db.query('SELECT 1 FROM marketplace_proposals')).rowCount).toBe(0);
    const peerId=randomUUID();
    await db.query(`INSERT INTO users(id,org_id,email,name,roles,status)
      VALUES($1,$2,'peer-upgrade@example.test','Contraparte sintética',ARRAY['student'],'active')`,[peerId,orgId]);
    await db.query(`INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active,revision)
      VALUES($1,$2,$3,true,3)`,[orgId,userId,peerId]);
    const previousBlock=(await db.query('SELECT to_jsonb(b) AS block FROM marketplace_blocks b')).rows[0].block;
    await db.query(await readFile(new URL('028_marketplace_block_handles.sql',migrations),'utf8'));
    const {id,...rest}=(await db.query('SELECT to_jsonb(b) AS block FROM marketplace_blocks b')).rows[0].block;
    expect(rest).toEqual(previousBlock);
    expect(id).toMatch(/^[0-9a-f-]{36}$/u);
    expect([userId,peerId,orgId]).not.toContain(id);
    await expect(db.query('UPDATE marketplace_blocks SET id=gen_random_uuid(),revision=revision+1 WHERE id=$1',[id]))
      .rejects.toMatchObject({code:'23514'});
  } finally {await db.close();await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await control.close();}
});
