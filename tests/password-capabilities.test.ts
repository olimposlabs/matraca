import { createHash,randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createPasswordProvider,PasswordError } from '../server/passwords.js';
import { createPasswordFixture,passwordHeaders,responseCookies,testPassword,registrationConfirmations,type PasswordTenant,type PasswordUser } from './password-identity-fixture.js';

describe('AV06 capacidade complementar com senha atual',()=>{
  let f:Awaited<ReturnType<typeof createPasswordFixture>>;
  beforeAll(async()=>{f=await createPasswordFixture();});
  afterAll(async()=>{await f?.close();});
  const post=(user:PasswordTenant,path:string,payload:object,cookie?:string,remoteAddress?:string)=>f.app.inject({
    method:'POST',url:`/api/auth/${path}`,headers:passwordHeaders(user,cookie),payload,remoteAddress,
  });
  const current=(user:PasswordTenant,cookie:string)=>f.app.inject({method:'GET',url:'/api/auth/session',headers:passwordHeaders(user,cookie)});
  async function identity(roles=['student']) {
    return f.seedUser({org:await f.tenant(),roles,password:testPassword});
  }
  async function application(user:PasswordUser,status:string) {
    await f.db.query('INSERT INTO mentor_applications(org_id,user_id,status,revision) VALUES($1,$2,$3,7)',[user.orgId,user.userId,status]);
  }

  it('cliente adiciona somente mentor, conserva identidade/credencial/carteira e recebe candidatura privada',async()=>{
    const user=await identity(),login=await post(user,'login',{email:user.email,password:testPassword}),cookie=responseCookies(login);
    await f.db.query('UPDATE users SET profile=$2 WHERE id=$1',[user.userId,{goals:['Histórico próprio']}]);
    const before=(await f.db.query<{password_hash:string;revision:number}>('SELECT password_hash,revision FROM password_credentials WHERE user_id=$1',[user.userId])).rows[0];
    const response=await post(user,'enable-mentor',{currentPassword:testPassword},cookie);
    expect(response.statusCode,response.body).toBe(200);expect(response.json()).toEqual({destination:'/mentor'});
    const next=responseCookies(response);expect(next).toMatch(/^matraca_session=/u);expect(next===cookie).toBe(false);
    const attributes=String(response.headers['set-cookie']);
    expect(attributes).toContain('HttpOnly');expect(attributes).toContain('SameSite=Lax');expect(attributes).toContain('Max-Age=604800');
    expect(attributes).not.toMatch(/Domain=/iu);
    expect((await current(user,cookie)).statusCode).toBe(401);
    expect((await current(user,next)).json().user).toMatchObject({id:user.userId,email:user.email,roles:['student','mentor']});
    expect((await f.db.query('SELECT profile FROM users WHERE id=$1',[user.userId])).rows[0].profile).toEqual({goals:['Histórico próprio']});
    const after=(await f.db.query<{password_hash:string;revision:number}>('SELECT password_hash,revision FROM password_credentials WHERE user_id=$1',[user.userId])).rows[0];
    expect(after.password_hash===before.password_hash).toBe(true);expect(after.revision).toBe(before.revision);
    expect((await f.db.query('SELECT status,revision FROM mentor_applications WHERE user_id=$1',[user.userId])).rows[0]).toEqual({status:'draft',revision:1});
    expect((await f.db.query('SELECT balance,reserved FROM wallets WHERE user_id=$1',[user.userId])).rows[0]).toEqual({balance:1,reserved:0});
    expect((await f.db.query('SELECT id FROM wallet_entries WHERE user_id=$1',[user.userId])).rowCount).toBe(1);
    for(const table of ['teacher_profiles','school_staff','classes']) expect((await f.db.query(`SELECT 1 FROM ${table} WHERE org_id=$1`,[user.orgId])).rowCount).toBe(0);
    const capabilities=await f.app.inject({method:'GET',url:'/api/marketplace/capabilities',headers:passwordHeaders(user,next)});
    expect(capabilities.json().capabilities).toMatchObject({client:true,mentor:true,mentorApproved:false,publishOffers:false,submitProposals:false,contractServices:true,accessClientMaterials:false});
    expect(capabilities.json().services).toEqual({ private_lesson: true, human_review: true, development_mentoring: true });
    const audit=await f.db.query('SELECT metadata FROM audit_events WHERE org_id=$1',[user.orgId]);
    expect(JSON.stringify(audit.rows)).not.toContain(testPassword);expect(response.body).not.toMatch(/password|sessionToken|token_hash|roles/u);
  });

  it.each(['draft','pending','approved','rejected','suspended'])('mentor %s pode adicionar cliente sem alterar curadoria e concede apenas crédito inicial não real',async status=>{
    const user=await identity(['mentor']);await application(user,status);const cookie=await f.seedSession(user);
    expect((await f.db.query('SELECT user_id FROM wallets WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    const response=await post(user,'enable-client',{currentPassword:testPassword},cookie),next=responseCookies(response);
    expect(response.statusCode,response.body).toBe(200);expect(response.json()).toEqual({destination:'/app/today'});
    expect((await current(user,next)).json().user.roles).toEqual(['mentor','student']);
    expect((await f.db.query('SELECT status,revision FROM mentor_applications WHERE user_id=$1',[user.userId])).rows[0]).toEqual({status,revision:7});
    expect((await f.db.query('SELECT balance,reserved FROM wallets WHERE user_id=$1',[user.userId])).rows[0]).toEqual({balance:1,reserved:0});
    expect((await f.db.query('SELECT delta,source FROM wallet_entries WHERE user_id=$1',[user.userId])).rows).toEqual([{delta:1,source:'initial'}]);
    expect((await f.db.query('SELECT quantity,remaining,live_eligible FROM credit_lots WHERE user_id=$1',[user.userId])).rows)
      .toEqual([{quantity:1,remaining:1,live_eligible:false}]);
    const noop=await post(user,'enable-client',{currentPassword:testPassword},next);
    expect(noop.statusCode).toBe(200);expect(noop.headers['set-cookie']).toBeUndefined();
    expect((await post(user,'login',{email:user.email,password:testPassword},next)).statusCode).toBe(200);
    expect((await f.db.query('SELECT id FROM wallet_entries WHERE user_id=$1',[user.userId])).rowCount).toBe(1);
  });

  it.each(['draft','pending','approved','rejected','suspended'])('conta dupla com candidatura %s trata ativação repetida como noop sem sessão/grant novos',async status=>{
    const user=await identity(['student','mentor']);await application(user,status);const cookie=await f.seedSession(user);
    const before=(await f.db.query('SELECT updated_at FROM users WHERE id=$1',[user.userId])).rows[0].updated_at;
    for(const path of ['enable-client','enable-mentor']) {
      const response=await post(user,path,{currentPassword:testPassword},cookie);
      expect(response.statusCode,response.body).toBe(200);expect(response.headers['set-cookie']).toBeUndefined();
    }
    expect((await current(user,cookie)).statusCode).toBe(200);
    expect((await f.db.query('SELECT updated_at FROM users WHERE id=$1',[user.userId])).rows[0].updated_at).toEqual(before);
    expect((await f.db.query('SELECT status,revision FROM mentor_applications WHERE user_id=$1',[user.userId])).rows[0]).toEqual({status,revision:7});
    expect((await f.db.query('SELECT user_id FROM wallets WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    expect((await f.db.query('SELECT id FROM sessions WHERE user_id=$1',[user.userId])).rowCount).toBe(1);
  });

  it.each(['draft','pending','approved','rejected','suspended'])('papel mentor removido não recupera candidatura histórica %s por self-service',async status=>{
    const user=await identity(['student','mentor']);await application(user,status);
    await f.db.query("UPDATE users SET roles=ARRAY['student'] WHERE id=$1",[user.userId]);
    const cookie=await f.seedSession(user),response=await post(user,'enable-mentor',{currentPassword:testPassword},cookie);
    expect(response.statusCode).toBe(403);expect(response.headers['set-cookie']).toBeUndefined();
    expect((await current(user,cookie)).json().user.roles).toEqual(['student']);
    expect((await f.db.query('SELECT status,revision FROM mentor_applications WHERE user_id=$1',[user.userId])).rows[0]).toEqual({status,revision:7});
    expect((await f.db.query('SELECT user_id FROM wallets WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
  });

  it('primeira ativação mentor não concede crédito; capacidade cliente não remove papéis adicionais existentes',async()=>{
    const user=await identity(['student','teacher']);const response=await post(user,'enable-mentor',{currentPassword:testPassword},await f.seedSession(user));
    expect(response.statusCode).toBe(200);
    expect((await current(user,responseCookies(response))).json().user.roles).toEqual(['student','teacher','mentor']);
    expect((await f.db.query('SELECT user_id FROM wallets WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
  });

  it.each([['matraca',['teacher']],['matraca',['school']],['matraca',['org_admin']],['partner',['student']],['backoffice',['operator']]] as const)('não converte identidade institucional ou realm %s/%s',async(kind,roles)=>{
    const user=await f.seedUser({org:await f.tenant(kind),roles:[...roles],password:testPassword}),cookie=await f.seedSession(user);
    for(const path of ['enable-mentor','enable-client']) expect((await post(user,path,{currentPassword:testPassword},cookie)).statusCode).toBe(403);
    expect((await f.db.query('SELECT user_id FROM mentor_applications WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
    expect((await f.db.query('SELECT user_id FROM wallets WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
  });

  it('senha inválida, ausência de credencial, payload extra e origem indevida falham sem ampliar acesso',async()=>{
    const user=await identity(),cookie=await f.seedSession(user);
    for(const currentPassword of ['senha incorreta','x'.repeat(513)])
      expect((await post(user,'enable-mentor',{currentPassword},cookie)).statusCode).toBe(401);
    for(const extra of [{roles:['operator']},{userId:user.userId},{orgId:user.orgId},{amount:99},{liveEligible:true},{status:'approved'}])
      expect((await post(user,'enable-mentor',{currentPassword:testPassword,...extra},cookie)).statusCode).toBe(400);
    expect((await post(user,'enable-mentor',{},cookie)).statusCode).toBe(400);
    expect((await post(user,'enable-mentor',{currentPassword:testPassword})).statusCode).toBe(401);
    const invalid=await f.app.inject({method:'POST',url:'/api/auth/enable-mentor',headers:{host:user.host,cookie,origin:'http://other.localhost','x-matraca-request':'1'},payload:{currentPassword:testPassword}});
    expect(invalid.statusCode).toBe(403);
    const missing=await f.seedUser({org:await f.tenant()});
    expect((await post(missing,'enable-mentor',{currentPassword:testPassword},await f.seedSession(missing))).statusCode).toBe(401);
    expect((await current(user,cookie)).json().user.roles).toEqual(['student']);
    expect((await f.db.query('SELECT user_id FROM mentor_applications WHERE user_id=$1',[user.userId])).rowCount).toBe(0);
  });

  it('reauth conta compartilha quota entre comandos, origens e aliases; mudança de senha conserva regras próprias',async()=>{
    const user=await identity(),cookie=await f.seedSession(user),alias={...user,host:`capability-${randomUUID()}.localhost`};
    await f.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)',[alias.host,user.orgId]);
    const aliasCookie=await f.seedSession(alias);
    for(let i=0;i<10;i++) expect((await post(i%2?alias:user,i%2?'enable-client':'enable-mentor',
      {currentPassword:'Uma senha errada de propósito'},i%2?aliasCookie:cookie,`198.51.100.${50+i}`)).statusCode).toBe(401);
    expect((await post(alias,'enable-mentor',{currentPassword:testPassword},aliasCookie,'198.51.100.99')).statusCode).toBe(429);
    const key=createHash('sha256').update(`password:enable-account:${user.orgId}:${user.userId}`).digest('hex');
    expect((await f.db.query('SELECT attempts FROM auth_rate_limits WHERE key_hash=$1',[key])).rows[0].attempts).toBe(10);
    expect((await post(user,'change-password',{currentPassword:'Errada',newPassword:'Outra senha sintética longa 41!'},cookie,'198.51.100.100')).statusCode).toBe(401);
    expect((await current(user,cookie)).json().user.roles).toEqual(['student']);
  });

  it('elevação revoga sessões de aliases e desafios; mesmo e-mail em outro tenant permanece independente',async()=>{
    const user=await identity(['mentor']),cookie=await f.seedSession(user),alias={...user,host:`alias-${randomUUID()}.localhost`};
    await f.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)',[alias.host,user.orgId]);
    const aliasCookie=await f.seedSession(alias),other=await f.seedUser({org:await f.tenant(),email:user.email,roles:['mentor'],password:testPassword});
    const otherCookie=await f.seedSession(other);
    await post(user,'forgot-password',{email:user.email});
    const response=await post(user,'enable-client',{currentPassword:testPassword},cookie),next=responseCookies(response);
    expect(response.statusCode).toBe(200);expect((await current(alias,aliasCookie)).statusCode).toBe(401);
    expect((await current(alias,next)).statusCode).toBe(401);expect((await current(user,next)).statusCode).toBe(200);
    expect((await current(other,otherCookie)).json().user.roles).toEqual(['mentor']);
    expect((await f.db.query('SELECT user_id FROM wallets WHERE user_id=$1',[other.userId])).rowCount).toBe(0);
    expect((await f.db.query('SELECT id FROM identity_challenges WHERE user_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL',[user.userId])).rowCount).toBe(0);
    const registered=await post(other,'register/client',{name:'Não converter',email:other.email,password:testPassword,...registrationConfirmations});
    expect(registered.statusCode).toBe(202);expect((await current(other,otherCookie)).json().user.roles).toEqual(['mentor']);
  });

  it('recusa do provedor de senha por capacidade preserva429 sem ampliar papel ou criar sessão',async()=>{
    const provider=createPasswordProvider(),limited=await createPasswordFixture({passwordProvider:{...provider,
      verify:async()=>{throw new PasswordError(429,'Tente novamente em instantes.');},
    }});
    try {
      const user=await limited.seedUser({password:testPassword}),cookie=await limited.seedSession(user);
      const result=await limited.app.inject({method:'POST',url:'/api/auth/enable-mentor',headers:passwordHeaders(user,cookie),payload:{currentPassword:testPassword}});
      expect(result.statusCode).toBe(429);expect(result.headers['set-cookie']).toBeUndefined();
      expect((await limited.db.query('SELECT roles FROM users WHERE id=$1',[user.userId])).rows[0].roles).toEqual(['student']);
      expect((await limited.db.query('SELECT id FROM sessions WHERE user_id=$1',[user.userId])).rowCount).toBe(1);
    } finally {await limited.close();}
  });
});
