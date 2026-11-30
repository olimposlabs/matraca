import { randomUUID } from 'node:crypto';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { createConversationFixture } from './marketplace-conversation-fixture.js';
import type { OperatorReportDetail,OperatorReportsPage } from '../server/marketplace-conversation-contract.js';

let f:Awaited<ReturnType<typeof createConversationFixture>>;
beforeEach(async()=>{f=await createConversationFixture();});
afterEach(async()=>{await f?.close();});
const operation='/api/backoffice/marketplace/reports';
describe('scoped marketplace reports and moderation',()=>{
  it('accepts only counterpart messages in the authorized proposal and keeps reporter summaries private',async()=>{
    const n=await f.negotiation(),other=await f.negotiation();
    const own=(await f.send(f.customer,n.path)).json().message.id,foreign=(await f.send(f.mentor,other.path)).json().message.id;
    expect((await f.report(f.customer,n.path,own)).statusCode).toBe(404);
    expect((await f.report(f.customer,n.path,foreign)).statusCode).toBe(404);
    const target=(await f.send(f.mentor,n.path)).json().message.id;
    const response=await f.report(f.customer,n.path,target);
    expect(response.statusCode).toBe(201);
    expect(response.json().report).toMatchObject({status:'open',messageId:target,category:'privacy'});
    expect(response.body).not.toContain('Motivo privado');
    expect((await f.call(f.mentor,`${n.path}/reports`)).json().reports).toEqual([]);
    expect((await f.call(f.customer,`${n.path}/reports`)).json().reports).toHaveLength(1);
  });
  it('replays identical reports and rejects duplicate open cases or a changed client key payload',async()=>{
    const n=await f.negotiation(),key=randomUUID();
    const first=await f.report(f.customer,n.path,null,key),again=await f.report(f.customer,n.path,null,key);
    expect(first.statusCode).toBe(201);expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect((await f.report(f.customer,n.path,null)).statusCode).toBe(409);
    expect((await f.call(f.customer,`${n.path}/reports`,'POST',{clientKey:key,expectedProposalVersion:1,messageId:null,category:'other',description:'Outra denúncia'})).statusCode).toBe(409);
    expect((await f.db.query("SELECT quantity FROM marketplace_action_limits WHERE action='report_submit'")).rows).toEqual([{quantity:1}]);
  });
  it('limits daily accepted reports across proposals and sessions without counting replays',async()=>{
    for(let index=0;index<3;index++) {
      const n=await f.negotiation();expect((await f.report(f.customer,n.path,null)).statusCode).toBe(201);
    }
    const n=await f.negotiation(),otherSession={...f.customer,cookie:await f.seedSession(f.customer)};
    expect((await f.report(otherSession,n.path,null)).statusCode).toBe(429);
    expect((await f.db.query("SELECT quantity,window_seconds FROM marketplace_action_limits WHERE action='report_submit'")).rows).toEqual([{quantity:3,window_seconds:86400}]);
    expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_reports')).rows[0].n).toBe(3);
  });
  it('only exposes open case description, reported version and bounded same-proposal context to backoffice',async()=>{
    const n=await f.negotiation(),ids:string[]=[];
    for(let index=0;index<5;index++) ids.push((await f.send(f.mentor,n.path,`Mensagem ${index}`)).json().message.id);
    const foreign=await f.negotiation();await f.send(f.mentor,foreign.path,'FOREIGN_CONVERSATION_SENTINEL');
    const report=(await f.report(f.customer,n.path,ids[2])).json().report;
    expect((await f.call(f.customer,`${operation}/${report.id}`)).statusCode).toBe(403);
    const list=await f.call(f.operator,operation);expect(list.statusCode).toBe(200);
    const queue=list.json<OperatorReportsPage>();expect(queue.reports).toHaveLength(1);
    for(const text of ['Motivo privado','Mensagem','PRIVATE_REQUEST_SENTINEL',f.customer.email]) expect(list.body).not.toContain(text);
    const response=await f.call(f.operator,`${operation}/${report.id}`);expect(response.statusCode).toBe(200);
    const detail=response.json<OperatorReportDetail>();
    expect(detail.context?.messages.map(row=>row.id)).toEqual(ids.slice(1,4));
    expect(detail.context?.description).toBe('Motivo privado da denúncia.');
    expect(detail.context?.messages.filter(row=>row.reported).map(row=>row.id)).toEqual([ids[2]]);
    expect(detail.canDecide).toBe(true);
    for(const text of ['FOREIGN_CONVERSATION_SENTINEL','PRIVATE_REQUEST_SENTINEL',f.customer.email]) expect(response.body).not.toContain(text);
    await f.call(f.operator,`${operation}/${report.id}`);
    const audits=(await f.db.query('SELECT actor_org_id,actor_user_id,target_org_id,reason_code FROM marketplace_moderation_access_events')).rows;
    expect(audits).toEqual([{actor_org_id:f.operator.orgId,actor_user_id:f.operator.userId,target_org_id:f.customer.orgId,reason_code:'reported_context'}]);
  });
  it('hides only the reported literal message, closes access to bodies and leaves commercial state unchanged',async()=>{
    const n=await f.negotiation();
    const first=(await f.send(f.mentor,n.path,'Primeiro texto')).json().message.id;
    const target=(await f.send(f.mentor,n.path,'Texto denunciado')).json().message.id;
    const report=(await f.report(f.customer,n.path,target)).json().report;
    const response=await f.call(f.operator,`${operation}/${report.id}/decisions`,'POST',{
      expectedRevision:1,action:'resolve',hideMessage:true,reason:'Motivo privado operacional'});
    expect(response.statusCode).toBe(200);
    const detail=response.json<OperatorReportDetail>();expect(detail.context).toBeNull();expect(detail.canDecide).toBe(false);
    expect(detail.report).toMatchObject({status:'resolved',reportRevision:2});
    for(const user of [f.customer,f.mentor]) {
      const messages=(await f.call(user,`${n.path}/messages`)).json().messages;
      expect(messages.find((row:{id:string})=>row.id===first)).toMatchObject({body:'Primeiro texto',contentState:'visible'});
      expect(messages.find((row:{id:string})=>row.id===target)).toMatchObject({body:null,contentState:'hidden'});
    }
    expect((await f.call(f.operator,`${operation}/${report.id}`)).json().context).toBeNull();
    expect((await f.db.query('SELECT body FROM marketplace_messages WHERE id=$1',[target])).rows[0].body).toBe('Texto denunciado');
    expect((await f.db.query('SELECT status,revision FROM marketplace_proposals WHERE id=$1',[n.proposalId])).rows[0]).toEqual({status:'submitted',revision:1});
    expect((await f.call(f.customer,`${n.path}/reports`)).body).not.toContain('operacional');
  });
  it('handles a second case on an already hidden message without unhide or duplicate content',async()=>{
    const n=await f.negotiation(),target=(await f.send(f.mentor,n.path)).json().message.id;
    for(let index=0;index<2;index++) {
      const report=(await f.report(f.customer,n.path,target)).json().report;
      const response=await f.call(f.operator,`${operation}/${report.id}/decisions`,'POST',{
        expectedRevision:1,action:'resolve',hideMessage:true,reason:'Encerrar caso sintético'});
      expect(response.statusCode).toBe(200);
    }
    expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_messages')).rows[0].n).toBe(1);
  });
  it('serializes competing decisions into one result and keeps the other conflict free of side effects',async()=>{
    const n=await f.negotiation(),target=(await f.send(f.mentor,n.path)).json().message.id;
    const report=(await f.report(f.customer,n.path,target)).json().report,other=await f.actor('backoffice',['operator']);
    const input={expectedRevision:1,action:'resolve',hideMessage:true,reason:'Decisão concorrente'};
    const results=await Promise.all([f.call(f.operator,`${operation}/${report.id}/decisions`,'POST',input),f.call(other,`${operation}/${report.id}/decisions`,'POST',input)]);
    expect(results.map(row=>row.statusCode).sort()).toEqual([200,409]);
    expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_report_decisions')).rows[0].n).toBe(1);
  });
  it('does not permit hiding a proposal-level report or arbitrary message fields',async()=>{
    const n=await f.negotiation(),report=(await f.report(f.customer,n.path,null)).json().report;
    expect((await f.call(f.operator,`${operation}/${report.id}/decisions`,'POST',{
      expectedRevision:1,action:'resolve',hideMessage:true,reason:'Não há mensagem'})).statusCode).toBe(400);
    expect((await f.call(f.operator,`${operation}/${report.id}/decisions`,'POST',{
      expectedRevision:1,action:'resolve',hideMessage:false,reason:'Sem alvo',messageId:randomUUID()})).statusCode).toBe(400);
    expect((await f.call(f.operator,`${operation}/${report.id}`)).json().report.status).toBe('open');
  });
  it('supports dismissal without hiding and with no retained read grant',async()=>{
    const n=await f.negotiation(),target=(await f.send(f.mentor,n.path)).json().message.id;
    const report=(await f.report(f.customer,n.path,target)).json().report;
    const response=await f.call(f.operator,`${operation}/${report.id}/decisions`,'POST',{
      expectedRevision:1,action:'dismiss',hideMessage:false,reason:'Caso descartado após análise'});
    expect(response.statusCode).toBe(200);expect(response.json().context).toBeNull();
    expect((await f.db.query('SELECT hidden_at FROM marketplace_messages WHERE id=$1',[target])).rows[0].hidden_at).toBeNull();
  });
  it('does not emit new access audits or body data after any participant privacy freeze',async()=>{
    const n=await f.negotiation(),target=(await f.send(f.mentor,n.path,'PRIVATE_MESSAGE_SENTINEL')).json().message.id;
    const report=(await f.report(f.customer,n.path,target)).json().report;
    await f.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[f.customer.userId]);
    const response=await f.call(f.operator,`${operation}/${report.id}`);
    expect(response.statusCode).toBe(200);expect(response.json().context).toBeNull();expect(response.json().canDecide).toBe(false);
    for(const secret of ['PRIVATE_MESSAGE_SENTINEL','Motivo privado']) expect(response.body).not.toContain(secret);
    expect((await f.call(f.operator,operation)).json().reports).toEqual([]);
    expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_moderation_access_events')).rows[0].n).toBe(0);
    expect((await f.call(f.operator,`${operation}/${report.id}/decisions`,'POST',{
      expectedRevision:1,action:'resolve',hideMessage:true,reason:'Sem acesso'})).statusCode).toBe(403);
  });
});
