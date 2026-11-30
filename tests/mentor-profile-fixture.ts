import { randomUUID } from 'node:crypto';
import type { MentorProfileView,ProfessionalProfile } from '../server/mentor-profiles.js';
import { createClientJourneyFixture,type JourneyActor } from './client-journey-fixture.js';

export const professional:ProfessionalProfile={displayName:'Pessoa profissional',bio:'Ajudo pessoas a preparar apresentações claras e praticar sua comunicação.',
  specialties:['Apresentações'],languages:['Português'],declaredExperience:'Experiência declarada pela pessoa.',formats:['online'],serviceCapabilities:['human_review']};
export async function createMentorProfileFixture(options?: Parameters<typeof createClientJourneyFixture>[0]) {
  const f=await createClientJourneyFixture(options);
  async function mentor(roles=['mentor']) {
    const actor=await f.actor('matraca',roles);
    await f.db.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)',[actor.orgId,actor.userId]);
    return actor;
  }
  const read=async(user:JourneyActor)=>(await f.call(user,'/api/marketplace/me/mentor-profile')).json<MentorProfileView>();
  const save=(user:JourneyActor,expectedRevision=0,draft=professional,avatarAssetId:string|null=null,proofAssetIds:string[]=[])=>
    f.call(user,'/api/marketplace/me/mentor-profile','PUT',{expectedRevision,draft,avatarAssetId,proofAssetIds});
  async function submit(user:JourneyActor) {
    const view=await read(user);
    return f.call(user,'/api/marketplace/me/mentor-profile/submit','POST',{
      expectedRevision:view.profile.revision,expectedApplicationRevision:view.application.revision});
  }
  async function decide(operator:JourneyActor,user:JourneyActor,action:'approve'|'reject'|'suspend'|'reopen',reason='Motivo privado da operação.') {
    const view=await read(user);
    return f.call(operator,`/api/backoffice/marketplace/mentor-profiles/${user.userId}/decisions`,'POST',{
      expectedRevision:view.profile.revision,expectedApplicationRevision:view.application.revision,action,reason});
  }
  async function asset(user:JourneyActor,kind:'avatar'|'proof',expired=false) {
    const id=randomUUID();
    await f.db.query(`INSERT INTO mentor_assets(id,org_id,user_id,kind,object_key,content_type,width,height,byte_length,created_at,expires_at)
      VALUES($1,$2,$3,$4,$5,'image/webp',128,128,100,
        clock_timestamp()-CASE WHEN $6 THEN interval '31 days' ELSE interval '0' END,
        CASE WHEN $4='proof' THEN clock_timestamp()+CASE WHEN $6 THEN interval '-1 day' ELSE interval '30 days' END ELSE NULL END)`,
    [id,user.orgId,user.userId,kind,`mentors/${user.orgId}/${user.userId}/${id}`,expired]);
    return id;
  }
  async function publicRead(user:JourneyActor,id=user.userId) {
    return f.app.inject({method:'GET',url:`/api/marketplace/mentors/${id}`,headers:{host:user.host}});
  }
  return {...f,mentor,read,save,submit,decide,asset,publicRead};
}
