import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { HTTPMethods } from 'fastify';
import { createPasswordFixture, passwordHeaders, type PasswordUser } from './password-identity-fixture.js';

export type JourneyActor=PasswordUser&{cookie:string};
export async function createClientJourneyFixture(options?: Parameters<typeof createPasswordFixture>[0]) {
  const fixture=await createPasswordFixture(options);
  async function actor(kind:'matraca'|'partner'|'backoffice'='matraca',roles=['student']):Promise<JourneyActor> {
    const org=await fixture.tenant(kind),user=await fixture.seedUser({org,roles});
    return {...user,cookie:await fixture.seedSession(user)};
  }
  const call=(user:JourneyActor,path:string,method:HTTPMethods='GET',payload?:object)=>fixture.app.inject({
    method,url:path,headers:passwordHeaders(user,user.cookie),payload,
  });
  async function goal(user:JourneyActor,objective:string|null='Preparar uma fala importante.') {
    const response=await call(user,'/api/me/goals','POST',{clientKey:randomUUID(),objective});
    if(response.statusCode!==201) throw new Error(`Synthetic goal creation failed: ${response.statusCode}`);
    return response.json<{goal:{id:string;revision:number;objective:string|null};onboarding:{revision:number;currentGoalId:string|null}}>();
  }
  async function recording(user:JourneyActor,goal?:{id:string;revision:number}) {
    const id=randomUUID(),key=`recordings/${id}`;
    await fixture.storage.put(key,Readable.from(Buffer.from('synthetic media')));
    await fixture.db.query(`INSERT INTO recordings(id,org_id,student_id,object_key,filename,mime_type,byte_length,duration_us,
      has_audio,has_video,container,probe,objective,purpose,scenario,maximum_seconds,source,goal_id,goal_revision)
      VALUES($1,$2,$3,$4,'synthetic.wav','audio/wav',15,1000000,true,false,'wav','{}','Objetivo privado','free','one_on_one',300,'upload',$5,$6)`,
    [id,user.orgId,user.userId,key,goal?.id??null,goal?.revision??null]);
    return {id,key};
  }
  async function evaluation(user:JourneyActor,recordingId:string,completed=false,provider='mock') {
    const id=randomUUID();
    await fixture.db.query(`INSERT INTO evaluation_requests(id,org_id,student_id,recording_id,client_key,status,scenario,context,credits,completed_at,provider)
      VALUES($1,$2,$3,$4,$5,$6,'success',$7,1,CASE WHEN $8::boolean THEN clock_timestamp() ELSE NULL END,$9)`,
    [id,user.orgId,user.userId,recordingId,randomUUID(),completed?'completed':'queued',{privateContext:'PRIVATE_CONTEXT_SENTINEL'},completed,provider]);
    if(completed) {
      const entry=randomUUID();
      await fixture.db.query('INSERT INTO wallets(org_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[user.orgId,user.userId]);
      await fixture.db.query(`INSERT INTO wallet_entries(id,org_id,user_id,delta,kind,source,source_ref,event_key,fingerprint,reason)
        VALUES($1,$2,$3,-1,'consumption','evaluation',$4,$4,'synthetic','Synthetic evaluation')`,[entry,user.orgId,user.userId,id]);
      await fixture.db.query('INSERT INTO evaluation_results(request_id,org_id,student_id,report,consumption_entry_id) VALUES($1,$2,$3,$4,$5)',
        [id,user.orgId,user.userId,{secret:'PRIVATE_REPORT_SENTINEL',overallLevel:3},entry]);
    }
    return id;
  }
  return {...fixture,actor,call,goal,recording,evaluation};
}
