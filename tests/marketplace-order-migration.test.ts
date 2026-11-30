import { randomUUID } from 'node:crypto';
import { readFile,readdir } from 'node:fs/promises';
import { expect,it } from 'vitest';
import { createDatabase } from '../server/db.js';
import { testDatabaseUrl } from '../server/local-database-config.js';

it('upgrade028→029 preserves active negotiation, account and block while adding terminal contracts',async()=>{
 const schema=`order_upgrade_${randomUUID().replaceAll('-','')}`,base=testDatabaseUrl(),control=createDatabase(base),url=new URL(base);
 url.searchParams.set('options',`-c search_path=${schema}`);const db=createDatabase(url.href);
 const migrations=new URL('../server/migrations/',import.meta.url),org=randomUUID(),customer=randomUUID(),mentor=randomUUID(),request=randomUUID(),proposal=randomUUID(),selection=randomUUID();
 try {
   await control.query(`CREATE SCHEMA ${schema}`);
   for(const name of(await readdir(migrations)).filter(name=>name.endsWith('.sql')&&name<'029_marketplace_orders.sql').sort())
     await db.query(await readFile(new URL(name,migrations),'utf8'));
   await db.query("INSERT INTO orgs(id,slug,name,kind) VALUES($1,$2,'Upgrade de pedidos','matraca')",[org,`upgrade-${org}`]);
   await db.query("INSERT INTO domains(hostname,org_id) VALUES('upgrade-orders.localhost',$1)",[org]);
   for(const [id,role] of [[customer,'student'],[mentor,'mentor']]) await db.query(`INSERT INTO users(id,org_id,email,name,roles,status)
     VALUES($1,$2,$3,'Pessoa sintética',ARRAY[$4],'active')`,[id,org,`${id}@example.test`,role]);
   await db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)',[org,mentor]);
   await db.query('INSERT INTO wallets(org_id,user_id) VALUES($1,$2)',[org,customer]);
   await db.query("INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at) VALUES($1,$2,'upgrade-orders.localhost',repeat('a',64),clock_timestamp()+interval '1 hour')",[org,customer]);
   await db.transaction(async sql=>{
     await sql.query(`INSERT INTO marketplace_requests(id,org_id,client_id,service_type,status,draft,published_version,expires_at,client_key,fingerprint)
       VALUES($1,$2,$3,'human_review','selection_reserved','{"serviceType":"human_review"}',1,clock_timestamp()+interval '1 day',gen_random_uuid(),repeat('b',64))`,[request,org,customer]);
     await sql.query("INSERT INTO marketplace_request_versions(org_id,request_id,client_id,version,source_draft_revision,summary,publication_days) VALUES($1,$2,$3,1,1,'{}',1)",[org,request,customer]);
     await sql.query(`INSERT INTO marketplace_proposals(id,org_id,request_id,client_id,mentor_id,current_version,client_key,fingerprint)
       VALUES($1,$2,$3,$4,$5,1,gen_random_uuid(),repeat('c',64))`,[proposal,org,request,customer,mentor]);
     await sql.query(`INSERT INTO marketplace_proposal_versions(org_id,proposal_id,request_id,client_id,mentor_id,version,request_version,document,valid_until)
       VALUES($1,$2,$3,$4,$5,1,1,'{}',clock_timestamp()+interval '1 hour')`,[org,proposal,request,customer,mentor]);
     await sql.query(`INSERT INTO marketplace_selections(id,org_id,request_id,client_id,mentor_id,proposal_id,proposal_version,request_version,client_key,fingerprint,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,1,1,gen_random_uuid(),repeat('d',64),clock_timestamp()+interval '10 minutes')`,[selection,org,request,customer,mentor,proposal]);
   });
   await db.query('INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,false)',[org,customer,mentor]);
   const tables=['users','sessions','wallets','mentor_applications','marketplace_requests','marketplace_request_versions','marketplace_proposals','marketplace_proposal_versions','marketplace_selections','marketplace_blocks'];
   const snapshot=async()=>Promise.all(tables.map(table=>db.query(`SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM ${table} t`).then(r=>r.rows[0].rows)));
   const constraints=async()=>(await db.query("SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='marketplace_requests'::regclass AND contype='c' AND conname NOT IN('marketplace_requests_status_check','marketplace_requests_check2','marketplace_request_publication_state') ORDER BY conname")).rows;
   const priorConstraints=await constraints();
   const before=await snapshot();await db.query(await readFile(new URL('029_marketplace_orders.sql',migrations),'utf8'));expect(await snapshot()).toEqual(before);expect(await constraints()).toEqual(priorConstraints);
   expect((await db.query('SELECT 1 FROM marketplace_orders')).rowCount).toBe(0);
   expect((await db.query('SELECT 1 FROM marketplace_money_entries')).rowCount).toBe(0);
   await db.transaction(async sql=>{
     await sql.query("UPDATE marketplace_requests SET status='contracted',revision=revision+1 WHERE id=$1",[request]);
     await sql.query("UPDATE marketplace_selections SET status='converted',ended_at=clock_timestamp(),ended_reason='contracted' WHERE id=$1",[selection]);
   });
   await expect(db.query("UPDATE marketplace_requests SET status='expired',revision=revision+1 WHERE id=$1",[request])).rejects.toMatchObject({code:'23514'});
   await expect(db.query("UPDATE marketplace_selections SET status='released',ended_reason='manual' WHERE id=$1",[selection])).rejects.toMatchObject({code:'23514'});
   await expect(db.query(`INSERT INTO marketplace_orders(org_id,client_id,mentor_id,service_type,source_kind,offer_id,currency,gross_cents,commission_bps,commission_cents,mentor_cents,policy_version,client_key,fingerprint,checkout_expires_at,content_expires_at)
     VALUES($1,$2,$3,'human_review','offer',gen_random_uuid(),'BRL',100,1000,10,90,'demo',gen_random_uuid(),repeat('e',64),clock_timestamp()+interval '10 minutes',clock_timestamp()+interval '1 day')`,
   [org,customer,mentor])).rejects.toMatchObject({code:'23514'});
 }finally{await db.close();await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await control.close();}
});
