import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createMentorProfileFixture,professional } from './mentor-profile-fixture.js';

describe('AV06 perfil privado, publicação e curadoria',()=>{
  let f:Awaited<ReturnType<typeof createMentorProfileFixture>>;
  beforeAll(async()=>{f=await createMentorProfileFixture();});
  afterAll(async()=>{await f?.close();});

  it('leitura de candidatura não cria perfil e rascunho parcial permanece privado',async()=>{
    const user=await f.mentor();
    expect(await f.read(user)).toMatchObject({application:{status:'draft',revision:1},profile:{revision:0,reviewStatus:'draft',submittedRevision:null},published:null,assets:[]});
    expect((await f.db.query('SELECT 1 FROM mentor_profiles WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    const response=await f.save(user,0,{...professional,displayName:'',bio:'',specialties:[],languages:[],formats:[],serviceCapabilities:[]});
    expect(response.statusCode,response.body).toBe(200);
    expect((await f.submit(user)).statusCode).toBe(400);
    expect((await f.publicRead(user)).statusCode).toBe(404);
    expect((await f.app.inject({method:'GET',url:'/api/marketplace/mentors',headers:{host:user.host}})).json().mentors).toEqual([]);
    expect((await f.db.query('SELECT 1 FROM wallets WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
  });

  it('submissão congela edição, operador decide revisão exata e público recebe só allowlist',async()=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']);
    const avatar=await f.asset(user,'avatar'),proof=await f.asset(user,'proof');
    await f.save(user,0,professional,avatar,[proof]);
    const sent=await f.submit(user);expect(sent.statusCode,sent.body).toBe(200);
    expect(sent.json()).toMatchObject({application:{status:'pending',revision:2},profile:{reviewStatus:'pending',submittedRevision:1}});
    expect((await f.save(user,1,{...professional,bio:'Ainda não aprovada, PRIVATE_DRAFT.'},avatar,[proof])).statusCode).toBe(409);
    expect((await f.publicRead(user)).statusCode).toBe(404);
    const body={expectedRevision:1,expectedApplicationRevision:2,action:'approve',reason:'PRIVATE_REASON'};
    const responses=await Promise.all([0,1].map(()=>f.call(operator,`/api/backoffice/marketplace/mentor-profiles/${user.userId}/decisions`,'POST',body)));
    expect(responses.map(item=>item.statusCode).sort()).toEqual([200,409]);
    const response=await f.publicRead(user);expect(response.statusCode,response.body).toBe(200);
    expect(response.json()).toEqual({mentor:{...professional,mentorId:user.userId,avatarUrl:`/api/marketplace/mentors/${user.userId}/avatar`}});
    expect(response.body).not.toMatch(/PRIVATE_|proof|email|reason|object_key|submitted|published_revision/u);
    expect(response.body).not.toContain(user.email);expect(response.body).not.toContain(proof);
    const events=(await f.call(user,'/api/marketplace/me/mentor-profile/history')).json().events;
    expect(events.map((event:{action:string})=>event.action)).toEqual(['approve','submit']);
    expect((await f.db.query('SELECT actor_org_id,actor_user_id,org_id,user_id FROM mentor_profile_events WHERE user_id=$1 AND action=\'approve\'',[user.userId])).rows[0])
      .toEqual({actor_org_id:operator.orgId,actor_user_id:operator.userId,org_id:user.orgId,user_id:user.userId});
    expect((await f.call(user,'/api/marketplace/capabilities')).json().capabilities).toMatchObject({mentorApproved:true,publishOffers:false,contractServices:false,accessClientMaterials:false});
  });

  it('edição, retirada e rejeição posteriores preservam snapshot anterior até nova aprovação',async()=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']);
    await f.save(user);await f.submit(user);await f.decide(operator,user,'approve');
    const changed={...professional,displayName:'Novo nome profissional',bio:'PRIVATE_NEW_DRAFT ainda não foi aprovado pela curadoria.'};
    expect((await f.save(user,1,changed)).statusCode).toBe(200);
    expect((await f.publicRead(user)).json().mentor.displayName).toBe(professional.displayName);
    await f.submit(user);let current=await f.read(user);
    expect(current).toMatchObject({application:{status:'approved'},profile:{reviewStatus:'pending',submittedRevision:2}});
    const queue=(await f.call(operator,'/api/backoffice/marketplace/mentor-profiles?status=pending&pageSize=50')).json();
    expect(queue.applications).toEqual(expect.arrayContaining([expect.objectContaining({mentorId:user.userId,applicationStatus:'approved',reviewStatus:'pending'})]));
    expect((await f.call(user,'/api/marketplace/me/mentor-profile/withdraw','POST',{expectedRevision:2,expectedApplicationRevision:current.application.revision})).statusCode).toBe(200);
    await f.submit(user);await f.decide(operator,user,'reject','Ajuste a apresentação.');
    current=await f.read(user);expect(current).toMatchObject({application:{status:'approved'},profile:{reviewStatus:'rejected',publishedRevision:1,submittedRevision:null}});
    expect((await f.publicRead(user)).body).not.toContain('PRIVATE_NEW_DRAFT');
    await f.submit(user);await f.decide(operator,user,'approve');
    expect((await f.publicRead(user)).json().mentor.displayName).toBe(changed.displayName);
  });

  it('suspensão profissional mantém cliente, encerra revisão e reabertura exige novo aceite',async()=>{
    const user=await f.mentor(['mentor','student']),operator=await f.actor('backoffice',['operator']);
    await f.save(user);await f.submit(user);await f.decide(operator,user,'approve');
    await f.save(user,1,{...professional,displayName:'Nova revisão'});await f.submit(user);
    expect((await f.decide(operator,user,'suspend')).statusCode).toBe(200);
    expect((await f.publicRead(user)).statusCode).toBe(404);
    expect(await f.read(user)).toMatchObject({application:{status:'suspended'},profile:{submittedRevision:null,publishedRevision:1}});
    expect((await f.save(user,2)).statusCode).toBe(403);expect((await f.submit(user)).statusCode).toBe(403);
    expect((await f.call(user,'/api/me/today')).statusCode).toBe(200);
    expect((await f.decide(operator,user,'approve')).statusCode).toBe(409);
    expect((await f.decide(operator,user,'reopen')).statusCode).toBe(200);
    expect((await f.publicRead(user)).statusCode).toBe(404);
    await f.submit(user);await f.decide(operator,user,'approve');expect((await f.publicRead(user)).statusCode).toBe(200);
  });

  it('primeira rejeição admite correção e reapresentação sem autoaprovação nem campos de autoridade',async()=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']);
    await f.save(user);await f.submit(user);await f.decide(operator,user,'reject');
    expect(await f.read(user)).toMatchObject({application:{status:'rejected'},profile:{reviewStatus:'rejected'},published:null});
    expect((await f.save(user,1,{...professional,bio:'Uma apresentação corrigida com contexto profissional claro.'})).statusCode).toBe(200);
    await f.submit(user);expect((await f.publicRead(user)).statusCode).toBe(404);
    for(const extra of [{status:'approved'},{published:professional},{roles:['operator']},{userId:randomUUID()}])
      expect((await f.call(user,'/api/marketplace/me/mentor-profile','PUT',{expectedRevision:2,draft:professional,avatarAssetId:null,proofAssetIds:[],...extra})).statusCode).toBe(400);
    expect((await f.decide(user,user,'approve')).statusCode).toBe(403);
    expect((await f.decide(operator,user,'approve')).statusCode).toBe(200);
  });

  it('assets precisam pertencer ao mesmo mentor, ter tipo correto e continuar disponíveis',async()=>{
    const user=await f.mentor(),foreign=await f.mentor(),operator=await f.actor('backoffice',['operator']);
    const proof=await f.asset(user,'proof'),expired=await f.asset(user,'proof',true),foreignAsset=await f.asset(foreign,'avatar');
    expect((await f.save(user,0,professional,foreignAsset)).statusCode).toBe(404);
    expect((await f.save(user,0,professional,proof)).statusCode).toBe(400);
    expect((await f.save(user,0,professional,null,[expired])).statusCode).toBe(409);
    expect((await f.save(user,0,professional,null,[proof,proof])).statusCode).toBe(400);
    expect((await f.save(user,0,professional,null,[proof])).statusCode).toBe(200);await f.submit(user);
    await f.db.query('UPDATE mentor_assets SET retired_at=clock_timestamp() WHERE id=$1',[proof]);
    expect((await f.decide(operator,user,'approve')).statusCode).toBe(409);
    expect((await f.publicRead(user)).statusCode).toBe(404);
    expect((await f.decide(operator,user,'reject')).statusCode).toBe(200);
    expect((await f.save(user,1,professional)).statusCode).toBe(200);
    await f.submit(user);expect((await f.decide(operator,user,'approve')).statusCode).toBe(200);
  });

  it('nega papéis/realms não profissionais e isola o catálogo do host Matraca',async()=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']);await f.save(user);await f.submit(user);await f.decide(operator,user,'approve');
    for(const [kind,roles] of [['matraca',['student']],['matraca',['teacher']],['partner',['student']],['backoffice',['operator']]] as const) {
      const outsider=await f.actor(kind,[...roles]);
      expect((await f.call(outsider,'/api/marketplace/me/mentor-profile')).statusCode).toBe(403);
      expect((await f.publicRead(outsider,user.userId)).statusCode).toBe(404);
    }
    const peer=await f.mentor();expect((await f.publicRead(peer,user.userId)).statusCode).toBe(404);
    expect((await f.call(peer,`/api/backoffice/marketplace/mentor-profiles/${user.userId}`)).statusCode).toBe(403);
    for(const query of ['pageSize=51','userId='+user.userId,'service=human_review'])
      expect((await f.app.inject({method:'GET',url:`/api/marketplace/mentors?${query}`,headers:{host:user.host}})).statusCode).toBe(400);
  });

  it('lista operacional é paginada, filtra candidaturas e revisões pendentes sem expor contatos',async()=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']);await f.save(user);await f.submit(user);
    const response=await f.call(operator,'/api/backoffice/marketplace/mentor-profiles?status=pending&pageSize=1');
    expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({page:1,pageSize:1,total:expect.any(Number)});
    expect(response.json().applications).toHaveLength(1);expect(response.body).not.toMatch(/email|object_key|proofAssetIds/u);
    const detail=await f.call(operator,`/api/backoffice/marketplace/mentor-profiles/${user.userId}`);
    expect(detail.statusCode,detail.body).toBe(200);expect(detail.json()).toMatchObject({mentorId:user.userId,orgId:user.orgId,profile:{reviewStatus:'pending'}});
  });

  it.each(['role','user','organization','privacy'] as const)('catálogo e detalhe respeitam revogação por %s',async change=>{
    const user=await f.mentor(),operator=await f.actor('backoffice',['operator']);await f.save(user);await f.submit(user);await f.decide(operator,user,'approve');
    if(change==='role') await f.db.query("UPDATE users SET roles=ARRAY['student'] WHERE id=$1",[user.userId]);
    if(change==='user') await f.db.query("UPDATE users SET status='suspended' WHERE id=$1",[user.userId]);
    if(change==='organization') await f.db.query("UPDATE orgs SET status='suspended' WHERE id=$1",[user.orgId]);
    if(change==='privacy') await f.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[user.userId]);
    expect((await f.publicRead(user)).statusCode).toBe(404);
    const list=await f.app.inject({method:'GET',url:'/api/marketplace/mentors',headers:{host:user.host}});
    if(change==='organization') expect(list.statusCode).toBe(404);else expect(list.json().mentors).toEqual([]);
  });
});
