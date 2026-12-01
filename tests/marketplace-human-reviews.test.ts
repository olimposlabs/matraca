import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it,vi } from 'vitest';
import { createMarketplaceMaterialFixture } from './marketplace-material-fixture.js';
import { newHumanReviewDraft,type HumanReviewView } from '../server/marketplace-human-review-contract.js';
import { offerProfessional } from './mentor-offer-fixture.js';

describe('human review versions and workflow',()=>{
 let f:Awaited<ReturnType<typeof createMarketplaceMaterialFixture>>;
 beforeAll(async()=>{f=await createMarketplaceMaterialFixture();});afterAll(async()=>{await f.close();});
 async function setup(prepare?:(s:Awaited<ReturnType<typeof f.setup>>)=>Promise<void>){const s=await f.setup();await prepare?.(s);
   const g=await f.grant(s.customer,s.base,{kind:'recording',recordingId:s.media.id});
   const path=`/api/marketplace/orders/${s.order.id}/human-review`,input={grantId:g.materials.grants[0].id,expectedRevision:0,clientKey:randomUUID()};
   const response=await f.call(s.mentor,`${path}/start`,'POST',input);expect(response.statusCode,response.body).toBe(201);
   return {...s,path,startInput:input,review:response.json().review as HumanReviewView};}
 function complete(review:HumanReviewView){const d=newHumanReviewDraft(review.context!);d.summary='Avaliação humana sintética.';d.strengths=['Mensagem clara.'];d.practicePlan=['Repetir a introdução.'];
   for(const item of d.observations){item.level=review.context!.criteria.find(c=>c.id===item.criterionId)!.observable?3:null;item.rationale='Evidência observada nesta modalidade.';item.recommendation='Praticar com pausa.';}return d;}
 async function deliver(s:Awaited<ReturnType<typeof setup>>,review=s.review){
   const saved=await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:review.revision,clientKey:randomUUID(),document:complete(review)});expect(saved.statusCode,saved.body).toBe(200);
   const input={expectedRevision:saved.json().review.revision,clientKey:randomUUID()},response=await f.call(s.mentor,`${s.path}/submit`,'POST',input);expect(response.statusCode,response.body).toBe(201);return {review:response.json().review as HumanReviewView,input};}
 it('starts once and freezes SLA to accepted input without moving money',async()=>{
   const s=await setup(),before=(await f.db.query('SELECT * FROM marketplace_money_entries WHERE order_id=$1',[s.order.id])).rows;
   const retry=await f.call(s.mentor,`${s.path}/start`,'POST',s.startInput);expect(retry.statusCode).toBe(200);expect(retry.json().replay).toBe(true);
   expect(retry.json().review.workStartedAt).toBe(s.review.workStartedAt);
   const dates=(await f.db.query('SELECT inputs_accepted_at,delivery_due_at FROM marketplace_human_reviews WHERE order_id=$1',[s.order.id])).rows[0];
   expect(dates.delivery_due_at.getTime()-dates.inputs_accepted_at.getTime()).toBe(72*3600000);
   const sent=await deliver(s);expect(sent.review.latest?.authorLabel).toBeTruthy();expect(sent.review.latest?.authorLabel).not.toBe('Mentor contratado');
   expect((await f.db.query('SELECT * FROM marketplace_money_entries WHERE order_id=$1',[s.order.id])).rows).toEqual(before);
   expect((await f.db.query('SELECT 1 FROM evaluation_requests WHERE recording_id=$1',[s.media.id])).rowCount).toBe(0);
 });
 it('does not start or change refund eligibility when only the initial delivery window is exhausted',async()=>{
   const s=await f.setup();
   const grant=await f.grant(s.customer,s.base,{kind:'recording',recordingId:s.media.id});
   const path=`/api/marketplace/orders/${s.order.id}/human-review`,grantId=grant.materials.grants[0].id;
   await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-interval '27 days' WHERE id=$1",[s.media.id]);
   expect((await f.call(s.mentor,path)).json()).toMatchObject({
     state:'awaiting_inputs',availableGrantId:grantId,canStart:false,attentionReason:'insufficient_material_window',
   });
   const start=await f.call(s.mentor,`${path}/start`,'POST',{grantId,expectedRevision:0,clientKey:randomUUID()});
   expect(start.statusCode,start.body).toBe(409);
   expect((await f.db.query('SELECT human_review_work_started_at FROM marketplace_orders WHERE id=$1',[s.order.id])).rows[0]).toEqual({human_review_work_started_at:null});
   expect((await f.db.query('SELECT 1 FROM marketplace_human_reviews WHERE order_id=$1',[s.order.id])).rowCount).toBe(0);
   const cancellation=await f.call(s.customer,`/api/marketplace/orders/${s.order.id}/cancel`,'POST',{expectedRevision:s.order.revision+1,clientKey:randomUUID()});
   expect(cancellation.statusCode,cancellation.body).toBe(200);
   expect(cancellation.json().order).toMatchObject({paymentStatus:'refunded',cancellationPending:false});
 });
 it('normalizes blank optional and priority lines before saving and publishing',async()=>{
   const s=await setup(),document=complete(s.review);
   document.strengths=['','    '];
   document.practicePlan=['','  Repetir a abertura.  ',...Array<string>(8).fill('')];
   const saved=await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:1,clientKey:randomUUID(),document});
   expect(saved.statusCode,saved.body).toBe(200);
   expect(saved.json().review.draft).toMatchObject({strengths:[],practicePlan:['Repetir a abertura.']});
   await f.db.query('UPDATE marketplace_human_reviews SET draft=$2,revision=revision+1 WHERE order_id=$1',[s.order.id,document]);
   const sent=await f.call(s.mentor,`${s.path}/submit`,'POST',{expectedRevision:3,clientKey:randomUUID()});
   expect(sent.statusCode,sent.body).toBe(201);
   expect(sent.json().review.latest.document).toMatchObject({strengths:[],practicePlan:['Repetir a abertura.']});
 });
 it('keeps mentor drafts private and refuses wrong modality and out-of-range evidence',async()=>{
   const s=await setup(),d=complete(s.review);d.observations.find(o=>o.criterionId==='presence')!.level=4;
   const saved=await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:1,clientKey:randomUUID(),document:d});expect(saved.statusCode).toBe(200);
   expect((await f.call(s.customer,s.path)).json().draft).toBeNull();
   expect((await f.call(s.mentor,`${s.path}/submit`,'POST',{expectedRevision:2,clientKey:randomUUID()})).statusCode).toBe(400);
   d.observations.find(o=>o.criterionId==='presence')!.level=null;d.observations[0].evidence=[{startUs:0,endUs:2000000,label:'Fora da duração.'}];
   expect((await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:2,clientKey:randomUUID(),document:d})).statusCode).toBe(200);
   expect((await f.call(s.mentor,`${s.path}/submit`,'POST',{expectedRevision:3,clientKey:randomUUID()})).statusCode).toBe(400);
 });
 it('preserves first delivery, allows one clarification and publishes a second immutable version',async()=>{
   const s=await setup(),first=await deliver(s),original=first.review.latest;
   expect((await f.call(s.mentor,`${s.path}/submit`,'POST',first.input)).json().replay).toBe(true);
   const clarify=await f.call(s.customer,`${s.path}/clarification`,'POST',{expectedRevision:first.review.revision,clientKey:randomUUID(),message:'Explique o critério de clareza.'});expect(clarify.statusCode,clarify.body).toBe(200);
   const second=await deliver(s,clarify.json().review);expect(second.review.latest?.version).toBe(2);
   expect((await f.call(s.customer,`${s.path}/versions/1`)).json()).toEqual(original);
   expect((await f.call(s.customer,`${s.path}/clarification`,'POST',{expectedRevision:second.review.revision,clientKey:randomUUID(),message:'Outra rodada'})).statusCode).toBe(409);
   await expect(f.db.query("UPDATE marketplace_human_review_deliveries SET document='{}' WHERE order_id=$1",[s.order.id])).rejects.toMatchObject({code:'23514'});
   expect((await f.db.query('SELECT 1 FROM marketplace_human_review_outbox WHERE order_id=$1',[s.order.id])).rowCount).toBe(3);
 });
 it('keeps the original grant through clarification while still allowing explicit revocation',async()=>{
   const s=await setup(),sent=await deliver(s),alternate=await f.recording(s.customer);
   const replacement=await f.materialPreview(s.customer,s.base,{kind:'recording',recordingId:alternate.id},1);
   expect(replacement).toMatchObject({available:false,reason:'order_unavailable'});
   expect((await f.call(s.customer,s.path)).json()).toMatchObject({sourceGrantId:s.startInput.grantId,canClarify:true});
   const revoked=await f.call(s.customer,`${s.base}/${s.startInput.grantId}/revoke`,'POST',{expectedMaterialsRevision:1,clientKey:randomUUID()});
   expect(revoked.statusCode,revoked.body).toBe(200);
   expect((await f.call(s.customer,s.path)).json()).toMatchObject({latest:sent.review.latest,canClarify:false,canAccept:true});
   expect(await f.materialPreview(s.customer,s.base,{kind:'recording',recordingId:alternate.id},2)).toMatchObject({available:false});
 });
 it('keeps the delivered review on the customer agenda after the mentor is blocked',async()=>{
   const s=await setup(),sent=await deliver(s);
   const block=await f.call(s.customer,`/api/marketplace/orders/${s.order.id}/conversation/block`,'PUT',{
     active:true,expectedBlockRevision:0,
   });
   expect(block.statusCode,block.body).toBe(200);
   expect((await f.call(s.customer,s.path)).json()).toMatchObject({latest:sent.review.latest,canAccept:true});
   expect((await f.call(s.customer,'/api/marketplace/me/orders/attention')).json()).toMatchObject({
     service:{orderId:s.order.id,attention:{action:'open_review',state:'action'}},
   });
 });
 it('accepts once and leaves a usable new-practice link to the original recording',async()=>{
   const s=await setup(),sent=await deliver(s),input={expectedRevision:sent.review.revision,clientKey:randomUUID()};
   const response=await f.call(s.customer,`${s.path}/accept`,'POST',input);expect(response.statusCode,response.body).toBe(200);
   expect(response.json().review).toMatchObject({state:'completed',canAccept:false,nextPracticePath:`/app/recordings?previousRecordingId=${s.media.id}`});
   expect((await f.call(s.customer,`${s.path}/accept`,'POST',input)).json().replay).toBe(true);
   expect((await f.db.query(`SELECT a.kind,j.state FROM marketplace_payout_authorizations a
     JOIN marketplace_payout_jobs j USING(org_id,order_id) WHERE a.order_id=$1`,[s.order.id])).rows)
     .toEqual([{kind:'acceptance',state:'queued'}]);
   expect((await f.db.query("SELECT recipient_id FROM marketplace_human_review_outbox WHERE order_id=$1 AND kind='accepted'",[s.order.id])).rows).toEqual([{recipient_id:s.mentor.userId}]);
   expect((await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:response.json().review.revision,clientKey:randomUUID(),document:complete(s.review)})).statusCode).toBe(409);
 });
 it('rejects stale commands, false authorship and null characters before persistence',async()=>{
   const s=await setup(),d=complete(s.review);
   expect((await f.call(s.customer,`${s.path}/draft`,'PUT',{expectedRevision:1,clientKey:randomUUID(),document:d})).statusCode).toBe(403);
   expect((await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:0,clientKey:randomUUID(),document:d})).statusCode).toBe(409);
   d.summary='\0';expect((await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:1,clientKey:randomUUID(),document:d})).statusCode).toBe(400);
 });
 it('binds immutable authorship to the contracted mentor in SQL and snapshots the public name',async()=>{
   const s=await setup();
   for(const author of [s.customer,s.stranger]) await expect(f.db.query(`INSERT INTO marketplace_human_review_deliveries(org_id,order_id,version,author_id,document)
     VALUES($1,$2,1,$3,'{}')`,[s.customer.orgId,s.order.id,author.userId])).rejects.toMatchObject({code:'23503'});
   const sent=await deliver(s),original=sent.review.latest!;
   const profile=await f.read(s.mentor);
   expect((await f.save(s.mentor,profile.profile.revision,{...offerProfessional,displayName:'Novo nome público sintético'})).statusCode).toBe(200);
   expect((await f.submit(s.mentor)).statusCode).toBe(200);expect((await f.decide(s.operator,s.mentor,'approve')).statusCode).toBe(200);
   expect((await f.call(s.customer,`${s.path}/versions/1`)).json()).toEqual(original);
   expect((await f.db.query('SELECT author_id FROM marketplace_human_review_deliveries WHERE order_id=$1',[s.order.id])).rows[0].author_id).toBe(s.mentor.userId);
 });
 it('accepts the exact last microsecond and retains the scoped goal on a new practice',async()=>{
   let goalId='';
   const s=await setup(async item=>{
     const {goal}=await f.goal(item.customer,'Preparar uma apresentação sintética.');goalId=goal.id;
     await f.db.query('UPDATE recordings SET duration_us=1000001,goal_id=$2,goal_revision=$3 WHERE id=$1',[item.media.id,goal.id,goal.revision]);
   });
   const d=complete(s.review);d.observations[0].evidence=[{startUs:1,endUs:1000001,label:'Último microssegundo.'}];
   expect((await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:1,clientKey:randomUUID(),document:d})).statusCode).toBe(200);
   expect((await f.call(s.mentor,`${s.path}/submit`,'POST',{expectedRevision:2,clientKey:randomUUID()})).statusCode).toBe(201);
   const options=await f.call(s.customer,`/api/recordings/options?purpose=free&previousRecordingId=${s.media.id}`);
   expect(options.statusCode,options.body).toBe(200);expect(options.json()).toMatchObject({goal:{id:goalId},practice:{previousRecordingId:s.media.id},suggestedObjective:s.review.context!.objective});
   expect((await f.call(s.stranger,`/api/recordings/options?purpose=free&previousRecordingId=${s.media.id}`)).statusCode).toBe(404);
 });
 it('does not score voice in silent video or attach visual evidence to audio-only material',async()=>{
   const silent=await setup(async s=>{await f.db.query("UPDATE recordings SET has_audio=false,has_video=true,mime_type='video/mp4' WHERE id=$1",[s.media.id]);});
   expect(silent.review.context!.criteria.find(c=>c.id==='voice')).toMatchObject({modality:'audio',observable:false});
   expect(silent.review.context!.criteria.find(c=>c.id==='presence')?.observable).toBe(true);
   expect((await deliver(silent)).review.latest?.document.observations.find(c=>c.criterionId==='voice')?.level).toBeNull();
   const audio=await setup(),d=complete(audio.review);d.observations.find(c=>c.criterionId==='presence')!.evidence=[{startUs:0,endUs:1,label:'Imagem inexistente.'}];
   expect((await f.call(audio.mentor,`${audio.path}/draft`,'PUT',{expectedRevision:1,clientKey:randomUUID(),document:d})).statusCode).toBe(200);
   expect((await f.call(audio.mentor,`${audio.path}/submit`,'POST',{expectedRevision:2,clientKey:randomUUID()})).statusCode).toBe(400);
 });
 it('serializes duplicate delivery commands and rejects a competing stale command',async()=>{
   const s=await setup(),document=complete(s.review);
   expect((await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:1,clientKey:randomUUID(),document})).statusCode).toBe(200);
   const input={expectedRevision:2,clientKey:randomUUID()};
   const replies=await Promise.all([f.call(s.mentor,`${s.path}/submit`,'POST',input),f.call(s.mentor,`${s.path}/submit`,'POST',input)]);
   expect(replies.map(r=>r.statusCode).sort()).toEqual([200,201]);
   expect((await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:2,clientKey:randomUUID(),document})).statusCode).toBe(409);
   const count=(await f.db.query('SELECT count(*)::int AS count FROM marketplace_human_review_deliveries WHERE order_id=$1',[s.order.id])).rows[0].count;
   expect(count).toBe(1);
 });
 it('matches command coverage in canDeliver and canClarify without denying historical acceptance',async()=>{
   const s=await setup(),d=complete(s.review);
   expect((await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:1,clientKey:randomUUID(),document:d})).statusCode).toBe(200);
   await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-interval '27 days' WHERE id=$1",[s.media.id]);
   expect((await f.call(s.mentor,s.path)).json()).toMatchObject({canDraft:true,canDeliver:false,attentionReason:'insufficient_material_window'});
   expect((await f.call(s.mentor,`${s.path}/submit`,'POST',{expectedRevision:2,clientKey:randomUUID()})).statusCode).toBe(409);
   const delivered=await setup(),sent=await deliver(delivered);
   await f.db.query("UPDATE recordings SET created_at=clock_timestamp()-interval '29 days' WHERE id=$1",[delivered.media.id]);
   expect((await f.call(delivered.customer,delivered.path)).json()).toMatchObject({canClarify:false,canAccept:true});
   expect((await f.call(delivered.customer,`${delivered.path}/clarification`,'POST',{expectedRevision:sent.review.revision,clientKey:randomUUID(),message:'Esclareça a introdução.'})).statusCode).toBe(409);
   expect((await f.call(delivered.customer,`${delivered.path}/accept`,'POST',{expectedRevision:sent.review.revision,clientKey:randomUUID()})).statusCode).toBe(200);
 });
 it('rechecks the clarification deadline after waiting for the review lock',async()=>{
   const s=await setup();await deliver(s);
   const fixture=(await f.db.query(`UPDATE marketplace_human_reviews SET clarification_until=clock_timestamp()+interval '1 second',revision=revision+1
     WHERE order_id=$1 RETURNING revision,clarification_until`,[s.order.id])).rows[0];
   const gate=await f.db.pool.connect();await gate.query('BEGIN');await gate.query('SELECT 1 FROM marketplace_human_reviews WHERE order_id=$1 FOR UPDATE',[s.order.id]);
   const pid=(await gate.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const pending=f.call(s.customer,`${s.path}/clarification`,'POST',{expectedRevision:fixture.revision,clientKey:randomUUID(),message:'Esclarecimento após espera.'});
   try{
     await expect.poll(async()=>(await f.db.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).rowCount,{interval:10,timeout:3000}).toBeGreaterThan(0);
     await expect.poll(async()=>(await f.db.query('SELECT clock_timestamp()>=$1::timestamptz AS expired',[fixture.clarification_until])).rows[0].expired,{interval:20,timeout:3000}).toBe(true);
   }finally{await gate.query('COMMIT');gate.release();}
   expect((await pending).statusCode).toBe(409);
   expect((await f.db.query('SELECT revision,clarification FROM marketplace_human_reviews WHERE order_id=$1',[s.order.id])).rows[0]).toMatchObject({revision:fixture.revision,clarification:null});
 });
 it('does not expose an unpublished draft when the content horizon passes during stat',async()=>{
   const s=await setup(),d=complete(s.review);d.summary='PRIVATE_DRAFT_AFTER_HORIZON';
   expect((await f.call(s.mentor,`${s.path}/draft`,'PUT',{expectedRevision:1,clientKey:randomUUID(),document:d})).statusCode).toBe(200);
   // Owner-only synthetic time fixture: preserve CHECK/FK constraints, shorten only the immutable horizon for this test.
   const fixture=await f.db.pool.connect();await fixture.query('BEGIN');
   try{
     await fixture.query('ALTER TABLE marketplace_orders DISABLE TRIGGER marketplace_order_guard');
     await fixture.query("UPDATE marketplace_orders SET content_expires_at=clock_timestamp()+interval '1 second' WHERE id=$1",[s.order.id]);
     await fixture.query('ALTER TABLE marketplace_orders ENABLE TRIGGER marketplace_order_guard');await fixture.query('COMMIT');
   }catch(error){await fixture.query('ROLLBACK');throw error;}finally{fixture.release();}
   let release!:()=>void,observed=false;const gate=new Promise<void>(resolve=>{release=resolve;}),original=f.storage.info.bind(f.storage);
   const spy=vi.spyOn(f.storage,'info').mockImplementation(async key=>{if(key===s.media.key){observed=true;await gate;}return original(key);});
   const pending=f.call(s.mentor,s.path);
   try{
     await expect.poll(()=>observed,{interval:10,timeout:3000}).toBe(true);
     await expect.poll(async()=>(await f.db.query('SELECT clock_timestamp()>=content_expires_at AS expired FROM marketplace_orders WHERE id=$1',[s.order.id])).rows[0].expired,{interval:20,timeout:3000}).toBe(true);
   }finally{release();}
   try{const response=await pending;expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({context:null,draft:null,latest:null,canDraft:false,attentionReason:'content_unavailable'});expect(response.body).not.toContain(d.summary);}
   finally{spy.mockRestore();}
 });
});
