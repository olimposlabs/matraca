import { randomUUID } from 'node:crypto';
import { createMentorOfferFixture,completeOffer,offerProfessional } from './mentor-offer-fixture.js';
import type { JourneyActor } from './client-journey-fixture.js';
import { buildPublishedOfferDocument,OFFER_POLICY_VERSION } from '../server/mentor-offer-policy.js';
import { newRequestDraft,publicRequestSummary } from '../server/marketplace-request-schema.js';

export async function createConversationFixture(options?: Parameters<typeof createMentorOfferFixture>[0]) {
  const f=await createMentorOfferFixture(options),mentor=await f.approved();
  async function participant(roles=['student']):Promise<JourneyActor> {
    const user=await f.seedUser({org:mentor,roles});
    return {...user,cookie:await f.seedSession(user)};
  }
  const customer=await participant();
  async function anotherMentor() {
    const user=await participant(['mentor']);
    await f.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)',[user.orgId,user.userId]);
    await f.save(user,0,offerProfessional);await f.submit(user);await f.decide(f.operator,user,'approve');return user;
  }
  async function negotiation(client=customer,professional=mentor,ageDays=0,validSeconds=86400) {
    const requestId=randomUUID(),proposalId=randomUUID();
    const draft={...newRequestDraft('human_review'),title:'Pedido sintético',objective:'Preparar uma apresentação para uma reunião.',language:'Português',privateNotes:'PRIVATE_REQUEST_SENTINEL'};
    const document=buildPublishedOfferDocument(completeOffer(),OFFER_POLICY_VERSION);
    await f.db.transaction(async db=>{
      await db.query(`INSERT INTO marketplace_requests(id,org_id,client_id,service_type,status,draft,published_version,expires_at,client_key,fingerprint,created_at)
        VALUES($1,$2,$3,'human_review','open',$4,1,clock_timestamp()+interval '7 days'-make_interval(secs=>$7::double precision*86400),$5,$6,clock_timestamp()-make_interval(secs=>$7::double precision*86400))`,
      [requestId,client.orgId,client.userId,draft,randomUUID(),'a'.repeat(64),ageDays]);
      await db.query(`INSERT INTO marketplace_request_versions(org_id,request_id,client_id,version,source_draft_revision,summary,publication_days)
        VALUES($1,$2,$3,1,1,$4,7)`,[client.orgId,requestId,client.userId,publicRequestSummary(draft)]);
      await db.query(`INSERT INTO marketplace_proposals(id,org_id,request_id,client_id,mentor_id,current_version,client_key,fingerprint)
        VALUES($1,$2,$3,$4,$5,1,$6,$7)`,[proposalId,client.orgId,requestId,client.userId,professional.userId,randomUUID(),'b'.repeat(64)]);
      await db.query(`INSERT INTO marketplace_proposal_versions(org_id,proposal_id,request_id,client_id,mentor_id,version,request_version,document,valid_until)
        VALUES($1,$2,$3,$4,$5,1,1,$6,clock_timestamp()+make_interval(secs=>$7))`,
      [client.orgId,proposalId,requestId,client.userId,professional.userId,document,validSeconds]);
    });
    return {requestId,proposalId,client,mentor:professional,path:`/api/marketplace/proposals/${proposalId}`};
  }
  async function reserve(n:Awaited<ReturnType<typeof negotiation>>) {
    const id=randomUUID();
    await f.db.transaction(async db=>{
      await db.query(`UPDATE marketplace_requests SET status='selection_reserved',revision=revision+1 WHERE id=$1`,[n.requestId]);
      await db.query(`INSERT INTO marketplace_selections(id,org_id,request_id,client_id,mentor_id,proposal_id,proposal_version,request_version,client_key,fingerprint,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,1,1,$7,$8,clock_timestamp()+interval '10 minutes')`,
      [id,n.client.orgId,n.requestId,n.client.userId,n.mentor.userId,n.proposalId,randomUUID(),'c'.repeat(64)]);
    });return id;
  }
  const send=(user:JourneyActor,path:string,body='Texto sintético da conversa.',clientKey=randomUUID(),version=1)=>
    f.call(user,`${path}/messages`,'POST',{clientKey,expectedProposalVersion:version,body});
  const report=(user:JourneyActor,path:string,messageId:string|null,clientKey=randomUUID(),version=1)=>
    f.call(user,`${path}/reports`,'POST',{clientKey,expectedProposalVersion:version,messageId,category:'privacy',description:'Motivo privado da denúncia.'});
  return {...f,mentor,customer,participant,anotherMentor,negotiation,reserve,send,report};
}
