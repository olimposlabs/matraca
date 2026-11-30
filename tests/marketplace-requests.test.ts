import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createMarketplaceRequestFixture,completeRequest,ownRequests } from './marketplace-request-fixture.js';
import { allServices } from './mentor-offer-fixture.js';
import { newRequestDraft } from '../server/marketplace-request-schema.js';
import type { OwnRequest } from '../server/marketplace-requests.js';

describe('AV08 pedidos próprios e mural restrito',()=>{
 let f:Awaited<ReturnType<typeof createMarketplaceRequestFixture>>;
 beforeAll(async()=>{f=await createMarketplaceRequestFixture();});afterAll(async()=>{await f?.close();});
 it('rascunho parcial não publica e prévia nunca substitui campos por notas privadas',async()=>{
   const user=await f.client(),response=await f.createRequest(user,{...newRequestDraft('human_review'),privateNotes:'PRIVATE_ONLY'});
   expect(response.statusCode,response.body).toBe(201);const own=response.json<OwnRequest>();
   const pre=(await f.call(user,`${ownRequests}/${own.id}/preview`)).json();expect(pre).toMatchObject({publishable:false,summary:null});
   expect(JSON.stringify(pre)).not.toContain('PRIVATE_ONLY');expect((await f.publishRequest(user,own)).statusCode).toBe(400);
 });
 it.each(allServices)('publica %s com resumo allowlist sem expor o cliente',async service=>{
   const mentor=await f.approved(),user=await f.client(mentor),draft=(await f.createRequest(user,completeRequest(service))).json<OwnRequest>();
   const response=await f.publishRequest(user,draft);expect(response.statusCode,response.body).toBe(200);const own=response.json<OwnRequest>();
   expect(own).toMatchObject({status:'open',effectiveStatus:'open',revision:2,pendingChanges:false});
   const board=await f.call(mentor,`/api/marketplace/requests/${own.id}`);expect(board.statusCode,board.body).toBe(200);
   const payload=board.json().request;expect(payload.summary).not.toHaveProperty('privateNotes');expect(payload.summary).not.toHaveProperty('publicationDays');
   for(const secret of ['PRIVATE_REQUEST_SENTINEL',user.userId,user.email]) expect(board.body).not.toContain(secret);
   expect(payload).not.toHaveProperty('clientId');expect(payload).not.toHaveProperty('proposalCount');
   expect((await f.db.query('SELECT 1 FROM marketplace_proposals WHERE request_id=$1',[own.id])).rowCount).toBe(0);
 });
 it('notas privadas e publicação repetida preservam prazo e versão; resumo novo cria versão explícita',async()=>{
   const user=await f.client();let own=(await f.publishRequest(user,(await f.createRequest(user)).json())).json<OwnRequest>();
   const first=own.published,deadline=own.expiresAt;
   own=(await f.saveRequest(user,own,{...own.draft,privateNotes:'OTHER_PRIVATE_NOTE'})).json<OwnRequest>();
   expect(own.pendingChanges).toBe(false);const revision=own.revision;
   expect((await f.call(user,`${ownRequests}/${own.id}/preview`)).json().proposedExpiresAt).toBe(deadline);
   own=(await f.publishRequest(user,own)).json<OwnRequest>();expect(own.revision).toBe(revision);expect(own.published).toEqual(first);expect(own.expiresAt).toBe(deadline);
   own=(await f.saveRequest(user,own,{...own.draft,title:'Título revisado'})).json<OwnRequest>();expect(own.pendingChanges).toBe(true);expect(own.published).toEqual(first);
   own=(await f.publishRequest(user,own)).json<OwnRequest>();expect(own.published?.version).toBe(2);
   const versions=(await f.call(user,`${ownRequests}/${own.id}/versions?pageSize=1`)).json();expect(versions.hasMore).toBe(true);expect(versions.versions[0].summary.title).toBe('Título revisado');
   expect(JSON.stringify(versions)).not.toContain('OTHER_PRIVATE_NOTE');
 });
 it('replay normalizado, CAS e serviço imutável resistem a payload adulterado',async()=>{
   const user=await f.client(),key=randomUUID(),draft=completeRequest(),first=(await f.createRequest(user,draft,key)).json<OwnRequest>();
   const replay=await f.createRequest(user,{...draft,title:` ${draft.title} `},key);expect(replay.statusCode).toBe(200);expect(replay.json().id).toBe(first.id);
   expect((await f.createRequest(user,{...draft,title:'Outro'},key)).statusCode).toBe(409);
   const saved=await f.saveRequest(user,first,{...draft,title:'Novo título'});expect(saved.statusCode).toBe(200);
   expect((await f.saveRequest(user,first,draft)).statusCode).toBe(409);
   expect((await f.saveRequest(user,saved.json(),completeRequest('private_lesson'))).statusCode).toBe(400);
   for(const extra of [{clientId:user.userId},{recordingId:randomUUID()},{expiresAt:'2099-01-01'},{status:'open'}])
     expect((await f.call(user,ownRequests,'POST',{clientKey:randomUUID(),draft:{...draft,...extra}})).statusCode).toBe(400);
   expect((await f.call(user,`${ownRequests}/${first.id}/publish`,'POST',{expectedRevision:2})).statusCode).toBe(400);
 });
 it('saneamento rejeita contatos reconhecíveis na publicação e permite notas privadas',async()=>{
   const user=await f.client();
   for(const objective of ['Entre em https://example.test para discutir a apresentação.','Envie o briefing a pessoa@example.test para uma apresentação.','Meu telefone é +55 (11) 99999-9999 para explicar a apresentação.']) {
     const own=(await f.createRequest(user,{...completeRequest(),objective})).json<OwnRequest>();expect((await f.publishRequest(user,own)).statusCode).toBe(400);
   }
   for(const draft of [{...completeRequest(),title:'Nulo\u0000'},{...completeRequest(),timezone:'Mars/Nope'},
     {...completeRequest(),desiredBy:'2026-02-30'},{...completeRequest(),publicationDays:31}]) expect((await f.createRequest(user,draft)).statusCode).toBe(400);
   const safe=(await f.createRequest(user,{...completeRequest(),privateNotes:'pessoa@example.test'})).json<OwnRequest>();expect((await f.publishRequest(user,safe)).statusCode).toBe(200);
 });
 it('pausa, retomada e cancelamento preservam prazo; cancelamento é terminal',async()=>{
   const mentor=await f.approved(),user=await f.client(mentor);let own=(await f.publishRequest(user,(await f.createRequest(user)).json())).json<OwnRequest>();
   const expiresAt=own.expiresAt;
   own=(await f.call(user,`${ownRequests}/${own.id}/pause`,'POST',{expectedRevision:own.revision})).json();expect(own.effectiveStatus).toBe('paused');
   expect((await f.call(mentor,`/api/marketplace/requests/${own.id}`)).statusCode).toBe(404);
   own=(await f.call(user,`${ownRequests}/${own.id}/resume`,'POST',{expectedRevision:own.revision})).json();expect(own.expiresAt).toBe(expiresAt);
   own=(await f.call(user,`${ownRequests}/${own.id}/cancel`,'POST',{expectedRevision:own.revision})).json();expect(own.effectiveStatus).toBe('cancelled');
   expect((await f.publishRequest(user,own)).statusCode).toBe(409);expect((await f.saveRequest(user,own,own.draft)).statusCode).toBe(409);
 });
 it('escopo isola titular, organização e papéis; aprovação atual restringe mural',async()=>{
   const mentor=await f.approved(),user=await f.client(mentor),other=await f.client(mentor),outside=await f.client();
   const own=(await f.publishRequest(user,(await f.createRequest(user)).json())).json<OwnRequest>();
   for(const actor of [other,outside]) {expect((await f.call(actor,`${ownRequests}/${own.id}`)).statusCode).toBe(404);expect((await f.saveRequest(actor,own,own.draft)).statusCode).toBe(404);}
   expect((await f.call(user,'/api/marketplace/requests')).statusCode).toBe(403);expect((await f.createRequest(mentor)).statusCode).toBe(403);
   for(const roles of [['teacher'],['org_admin']]) expect((await f.createRequest(await f.actor('matraca',roles))).statusCode).toBe(403);
   for(const status of ['draft','pending','rejected','suspended']) {
     await f.db.query('UPDATE mentor_applications SET status=$2,revision=revision+1 WHERE user_id=$1',[mentor.userId,status]);
     expect((await f.call(mentor,'/api/marketplace/requests')).statusCode).toBe(403);
   }
 });
 it('dual não vê próprio pedido no mural e bloqueio bilateral retira o resumo',async()=>{
   const mentor=await f.approved(['mentor','student']),user=await f.client(mentor);
   const own=(await f.publishRequest(mentor,(await f.createRequest(mentor)).json())).json<OwnRequest>();
   expect((await f.call(mentor,`/api/marketplace/requests/${own.id}`)).statusCode).toBe(404);
   const target=(await f.publishRequest(user,(await f.createRequest(user)).json())).json<OwnRequest>();
   for(const pair of [[user.userId,mentor.userId],[mentor.userId,user.userId]]) {
     await f.db.query('INSERT INTO marketplace_blocks(org_id,blocker_id,blocked_id,active) VALUES($1,$2,$3,true)',[user.orgId,...pair]);
     expect((await f.call(mentor,`/api/marketplace/requests/${target.id}`)).statusCode).toBe(404);
     await f.db.query('DELETE FROM marketplace_blocks WHERE org_id=$1',[user.orgId]);
   }
 });
 it('deadline efetivo impede mural/retomada sem job e republicação é explícita',async()=>{
   const mentor=await f.approved(),user=await f.client(mentor);let own=(await f.publishRequest(user,(await f.createRequest(user)).json())).json<OwnRequest>();
   await f.db.query("UPDATE marketplace_requests SET expires_at=clock_timestamp()-interval '1 second',revision=revision+1 WHERE id=$1",[own.id]);
   own=await f.readRequest(user,own.id);expect(own.status).toBe('open');expect(own.effectiveStatus).toBe('expired');
   expect((await f.call(mentor,`/api/marketplace/requests/${own.id}`)).statusCode).toBe(404);
   expect((await f.call(user,`${ownRequests}/${own.id}/resume`,'POST',{expectedRevision:own.revision})).statusCode).toBe(409);
   own=(await f.publishRequest(user,own)).json();expect(own.published?.version).toBe(2);expect(own.effectiveStatus).toBe('open');
 });
 it('listagem limita payload e pesquisa trata curingas literalmente',async()=>{
   const mentor=await f.approved(),user=await f.client(mentor);
   for(const title of ['Percentual 10%','Outro pedido']) await f.publishRequest(user,(await f.createRequest(user,{...completeRequest(),title})).json());
   const list=(await f.call(user,`${ownRequests}?pageSize=1`)).json();expect(list.hasMore).toBe(true);expect(list.requests[0]).not.toHaveProperty('draft');
   expect((await f.call(mentor,'/api/marketplace/requests?q=%25')).json().requests).toHaveLength(1);
   expect((await f.call(mentor,'/api/marketplace/requests?q=_')).json().requests).toHaveLength(0);
   expect((await f.call(mentor,'/api/marketplace/requests?q=%00')).statusCode).toBe(400);
   expect((await f.call(user,`${ownRequests}?pageSize=51`)).statusCode).toBe(400);
 });
});
