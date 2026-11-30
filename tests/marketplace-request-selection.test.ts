import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createConversationFixture } from './marketplace-conversation-fixture.js';
import type { OwnRequest } from '../server/marketplace-requests.js';
const base='/api/marketplace/me/requests';
describe('AV08 pedidos durante seleção e reconciliação',()=>{
 let f:Awaited<ReturnType<typeof createConversationFixture>>;
 beforeAll(async()=>{f=await createConversationFixture();});afterAll(async()=>{await f?.close();});
 it('mural filtra reservas antes de paginar e não cria páginas vazias',async()=>{
   const first=await f.negotiation(),second=await f.negotiation();await f.reserve(second);
   const response=await f.call(first.mentor,'/api/marketplace/requests?pageSize=1');
   expect(response.statusCode,response.body).toBe(200);
   expect(response.json()).toMatchObject({requests:[{id:first.requestId}],page:1,pageSize:1,hasMore:false});
 });
 it('seleção vigente impede edição e mural; liberação não exige editar briefing',async()=>{
   const n=await f.negotiation();await f.reserve(n);const path=`${base}/${n.requestId}`;
   const own=(await f.call(n.client,path)).json<OwnRequest>();expect(own.effectiveStatus).toBe('selection_reserved');
   for(const [action,payload] of [['publish',{previewConfirmed:true}],['pause',{}],['cancel',{}]] as const)
     expect((await f.call(n.client,`${path}/${action}`,'POST',{expectedRevision:own.revision,...payload})).statusCode).toBe(409);
   expect((await f.call(n.client,path,'PUT',{expectedRevision:own.revision,draft:own.draft})).statusCode).toBe(409);
   expect((await f.call(n.mentor,`/api/marketplace/requests/${n.requestId}`)).statusCode).toBe(404);
 });
 it('seleção inelegível projeta aberto e comando reconcilia sem conflito CAS artificial',async()=>{
   const n=await f.negotiation();await f.reserve(n);
   await f.db.query("UPDATE marketplace_proposals SET status='withdrawn',revision=revision+1 WHERE id=$1",[n.proposalId]);
   const path=`${base}/${n.requestId}`,own=(await f.call(n.client,path)).json<OwnRequest>();
   expect(own).toMatchObject({status:'selection_reserved',effectiveStatus:'open',revision:2,selection:{status:'released'}});
   expect((await f.call(n.mentor,`/api/marketplace/requests/${n.requestId}`)).statusCode).toBe(200);
   const response=await f.call(n.client,path,'PUT',{expectedRevision:own.revision,draft:{...own.draft,privateNotes:'Alteração legítima'}});
   expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({status:'open',revision:4,pendingChanges:false});
   expect((await f.db.query('SELECT status,ended_reason FROM marketplace_selections WHERE request_id=$1',[n.requestId])).rows[0]).toEqual({status:'released',ended_reason:'ineligible'});
 });
 it('expurgo de uma contraparte fecha conteúdo do par antes da remoção física',async()=>{
   const n=await f.negotiation();await f.reserve(n);
   await f.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[n.mentor.userId]);
   const own=(await f.call(n.client,`${base}/${n.requestId}`)).json<OwnRequest>();
   expect(own.effectiveStatus).toBe('open');expect(own.selection?.status).toBe('released');
   expect((await f.call(n.client,`${n.path}/messages`)).json().messages).toEqual([]);
   expect((await f.call(n.mentor,`/api/marketplace/requests/${n.requestId}`)).statusCode).toBe(401);
 });
});
