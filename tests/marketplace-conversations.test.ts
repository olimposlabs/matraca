import { randomUUID } from 'node:crypto';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { createConversationFixture } from './marketplace-conversation-fixture.js';
import type { MessagesPage } from '../server/marketplace-conversation-contract.js';

let f:Awaited<ReturnType<typeof createConversationFixture>>;
beforeEach(async()=>{f=await createConversationFixture();});
afterEach(async()=>{await f?.close();});
describe('private marketplace conversations',()=>{
  it('returns explicit labels and plain text, no private request or identity fields',async()=>{
    const n=await f.negotiation();
    const response=await f.send(f.mentor,n.path,'  Cafe\u0301\n<script>texto</script>  ');
    expect(response.statusCode).toBe(201);
    const page=(await f.call(f.customer,`${n.path}/messages`)).json<MessagesPage>();
    expect(page.messages[0]).toMatchObject({sender:'mentor',body:'Café\n<script>texto</script>',contentState:'visible',proposalVersion:1});
    expect(page.access).toMatchObject({canRead:true,canSend:true,canReport:true,ownBlockRevision:0});
    for(const secret of [f.customer.email,f.mentor.email,'PRIVATE_REQUEST_SENTINEL','fingerprint','clientKey','sender_id']) expect(JSON.stringify(page)).not.toContain(secret);
    await f.send(f.customer,n.path,'Resposta própria');
    expect((await f.call(f.mentor,`${n.path}/messages`)).json().messages[1].senderLabel).toBe('Cliente deste pedido');
  });
  it('denies unrelated participants, other tenants and institutional-only roles',async()=>{
    const n=await f.negotiation();const other=await f.participant(),partner=await f.actor('partner',['student']);
    for(const actor of [other,partner]) {
      expect((await f.call(actor,`${n.path}/messages`)).statusCode).toBe(actor===partner?403:404);
      expect((await f.send(actor,n.path)).statusCode).toBe(actor===partner?403:404);
    }
    const teacher=await f.participant(['teacher']);
    expect((await f.call(teacher,`${n.path}/messages`)).statusCode).toBe(403);
  });
  it('replays a message without spending quota and rejects divergent payload',async()=>{
    const n=await f.negotiation(),key=randomUUID();
    const first=await f.send(f.customer,n.path,'Uma mensagem',key),again=await f.send(f.customer,n.path,'Uma mensagem',key);
    expect(first.statusCode).toBe(201);expect(again.statusCode).toBe(200);expect(again.json().message.id).toBe(first.json().message.id);
    expect((await f.send(f.customer,n.path,'Outro conteúdo',key)).statusCode).toBe(409);
    expect((await f.db.query('SELECT quantity FROM marketplace_action_limits WHERE actor_id=$1',[f.customer.userId])).rows.map(row=>row.quantity)).toEqual([1,1]);
  });
  it('serializes duplicate sends and enforces observed commercial version before insertion',async()=>{
    const n=await f.negotiation(),key=randomUUID();
    const result=await Promise.all([f.send(f.customer,n.path,'Mesmo envio',key),f.send(f.customer,n.path,'Mesmo envio',key)]);
    expect(result.map(row=>row.statusCode).sort()).toEqual([200,201]);
    expect((await f.send(f.customer,n.path,'Versão desatualizada',randomUUID(),2)).statusCode).toBe(409);
    expect((await f.db.query('SELECT count(*)::int AS n FROM marketplace_messages')).rows[0].n).toBe(1);
  });
  it('keeps client history during mentor suspension but withholds all bodies from the mentor',async()=>{
    const n=await f.negotiation();await f.send(f.customer,n.path,'Informação do cliente');
    expect((await f.decide(f.operator,f.mentor,'suspend')).statusCode).toBe(200);
    const client=(await f.call(f.customer,`${n.path}/messages`)).json<MessagesPage>();
    const mentor=(await f.call(f.mentor,`${n.path}/messages`)).json<MessagesPage>();
    expect(client.messages).toHaveLength(1);expect(client.access.canSend).toBe(false);
    expect(mentor.messages).toEqual([]);expect(mentor.access).toMatchObject({canRead:false,canReport:true,canBlock:true});
    expect((await f.report(f.mentor,n.path,client.messages[0].id)).statusCode).toBe(201);
    expect((await f.send(f.customer,n.path)).statusCode).toBe(403);
  });
  it('withholds bodies and rejects mutations immediately at counterpart privacy freeze',async()=>{
    const n=await f.negotiation();await f.send(f.mentor,n.path);
    await f.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[f.mentor.userId]);
    const page=(await f.call(f.customer,`${n.path}/messages`)).json<MessagesPage>();
    expect(page.messages).toEqual([]);expect(page.access.canRead).toBe(false);
    expect((await f.send(f.customer,n.path)).statusCode).toBe(403);
    expect((await f.report(f.customer,n.path,null)).statusCode).toBe(403);
  });
  it('treats aged aggregate content as removed even before maintenance',async()=>{
    const n=await f.negotiation(f.customer,f.mentor,366);
    const page=(await f.call(f.customer,`${n.path}/messages`)).json<MessagesPage>();
    expect(page.messages).toEqual([]);expect(page.access.canRead).toBe(false);
    expect((await f.send(f.customer,n.path)).statusCode).toBe(403);
  });
  it('enforces durable recipient budgets shared by sessions and does not consume on failed sends',async()=>{
    const n=await f.negotiation();
    for(let index=0;index<10;index++) expect((await f.send(f.customer,n.path,`Mensagem ${index}`)).statusCode).toBe(201);
    const second={...f.customer,cookie:await f.seedSession(f.customer)};
    expect((await f.send(second,n.path)).statusCode).toBe(429);
    const counts=(await f.db.query('SELECT quantity FROM marketplace_action_limits WHERE actor_id=$1 ORDER BY scope_key',[f.customer.userId])).rows;
    expect(counts.map(row=>row.quantity)).toEqual([10,10]);
  });
  it('blocks both directions, preserves history and only exposes the actor own block',async()=>{
    const n=await f.negotiation();await f.send(f.customer,n.path);
    const blocked=await f.call(f.customer,`${n.path}/block`,'POST',{expectedBlockRevision:0});
    expect(blocked.statusCode).toBe(200);expect(blocked.json().access).toMatchObject({ownBlockActive:true,ownBlockRevision:1,canSend:false});
    for(const user of [f.customer,f.mentor]) expect((await f.send(user,n.path)).statusCode).toBe(403);
    const other=(await f.call(f.mentor,`${n.path}/messages`)).json<MessagesPage>();
    expect(other.messages).toHaveLength(1);expect(other.access).toMatchObject({ownBlockActive:false,ownBlockRevision:0,reason:'interaction_unavailable'});
    expect((await f.call(f.customer,`${n.path}/block`,'POST',{expectedBlockRevision:0})).statusCode).toBe(200);
    expect((await f.call(f.customer,`${n.path}/unblock`,'POST',{expectedBlockRevision:0})).statusCode).toBe(409);
    expect((await f.call(f.customer,`${n.path}/unblock`,'POST',{expectedBlockRevision:1})).statusCode).toBe(200);
    expect((await f.call(f.customer,`${n.path}/block`,'POST',{expectedBlockRevision:0})).statusCode).toBe(409);
    expect((await f.send(f.customer,n.path)).statusCode).toBe(201);
  });
  it('releases all pair reservations while preserving unrelated pair reservations',async()=>{
    const first=await f.negotiation(),second=await f.negotiation(),other=await f.negotiation(f.customer,await f.anotherMentor());
    await f.reserve(first);await f.reserve(second);await f.reserve(other);
    expect((await f.call(f.customer,`${first.path}/block`,'POST',{expectedBlockRevision:0})).json().selectionReleased).toBe(true);
    const rows=(await f.db.query('SELECT proposal_id,status FROM marketplace_selections')).rows;
    expect(rows.filter(row=>row.status==='released')).toHaveLength(2);
    expect(rows.find(row=>row.proposal_id===other.proposalId)?.status).toBe('reserved');
  });
});
