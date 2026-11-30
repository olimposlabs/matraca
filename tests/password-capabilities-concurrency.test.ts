import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { createPasswordFixture,passwordBarrier,passwordHeaders,passwordResetToken,responseCookies,testPassword,replacementPassword,
  type PasswordTenant } from './password-identity-fixture.js';

describe('AV06 reautenticação e ampliação concorrente de capacidade',()=>{
  const barrier=passwordBarrier();let f:Awaited<ReturnType<typeof createPasswordFixture>>;
  beforeAll(async()=>{f=await createPasswordFixture({passwordProvider:barrier.provider});});
  afterAll(async()=>{await f?.close();});
  const post=(user:PasswordTenant,path:string,payload:object,cookie?:string)=>f.app.inject({
    method:'POST',url:`/api/auth/${path}`,headers:passwordHeaders(user,cookie),payload,
  });
  const current=(user:PasswordTenant,cookie:string)=>f.app.inject({method:'GET',url:'/api/auth/session',headers:passwordHeaders(user,cookie)});
  async function user(roles=['student']) {return f.seedUser({org:await f.tenant(),roles,password:testPassword});}

  it.each(['logout','reset','change','suspended','org_suspended','erasure','org_erasure','archived','realm','domain','email','roles'] as const)('revalida %s alterado durante verificação antes de adicionar mentor',async mutation=>{
    const target=await user(),cookie=await f.seedSession(target),gate=barrier.hold('verify');
    const pending=post(target,'enable-mentor',{currentPassword:testPassword},cookie).then(result=>result);
    try {
      await gate.reached;
      if(mutation==='logout') expect((await post(target,'logout',{},cookie)).statusCode).toBe(204);
      else if(mutation==='reset') {
        await post(target,'forgot-password',{email:target.email});
        const mail=(await f.mail(target.orgId))[0];
        expect((await post(target,'reset-password',{token:passwordResetToken(mail),password:replacementPassword})).statusCode).toBe(204);
      } else if(mutation==='change') {
        expect((await post(target,'change-password',{currentPassword:testPassword,newPassword:replacementPassword},cookie)).statusCode).toBe(204);
      } else if(mutation==='suspended') await f.db.query("UPDATE users SET status='suspended' WHERE id=$1",[target.userId]);
      else if(mutation==='org_suspended') await f.db.query("UPDATE orgs SET status='suspended' WHERE id=$1",[target.orgId]);
      else if(mutation==='erasure') await f.db.query('UPDATE users SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[target.userId]);
      else if(mutation==='org_erasure') await f.db.query('UPDATE orgs SET privacy_erasure_started_at=clock_timestamp() WHERE id=$1',[target.orgId]);
      else if(mutation==='archived') await f.db.query('UPDATE users SET archived_at=clock_timestamp() WHERE id=$1',[target.userId]);
      else if(mutation==='realm') await f.db.query("UPDATE orgs SET kind='partner' WHERE id=$1",[target.orgId]);
      else if(mutation==='domain') await f.db.transaction(async client=>{
        await client.query('DELETE FROM sessions WHERE user_id=$1',[target.userId]);
        await client.query('DELETE FROM domains WHERE hostname=$1',[target.host]);
      });
      else if(mutation==='email') await f.db.query('UPDATE users SET email=$2 WHERE id=$1',[target.userId,`${randomUUID()}@example.test`]);
      else await f.db.query("UPDATE users SET roles=ARRAY['teacher'] WHERE id=$1",[target.userId]);
      gate.release();const response=await pending;
      expect(response.statusCode,response.body).toBe(401);expect(response.headers['set-cookie']).toBeUndefined();
      expect((await f.db.query("SELECT 'mentor'=ANY(roles) AS mentor FROM users WHERE id=$1",[target.userId])).rows[0].mentor).toBe(false);
      expect((await f.db.query('SELECT user_id FROM mentor_applications WHERE user_id=$1',[target.userId])).rowCount).toBe(0);
      expect((await f.db.query('SELECT user_id FROM wallets WHERE user_id=$1',[target.userId])).rowCount).toBe(0);
    } finally {gate.release();await pending.catch(()=>{});}
  });

  it('candidatura histórica criada durante verify não é restaurada pela confirmação atrasada',async()=>{
    const target=await user(),cookie=await f.seedSession(target),gate=barrier.hold('verify');
    const pending=post(target,'enable-mentor',{currentPassword:testPassword},cookie).then(result=>result);
    try {
      await gate.reached;
      await f.db.transaction(async client=>{
        await client.query("UPDATE users SET roles=ARRAY['student','mentor'] WHERE id=$1",[target.userId]);
        await client.query("INSERT INTO mentor_applications(org_id,user_id,status,revision) VALUES($1,$2,'approved',5)",[target.orgId,target.userId]);
        await client.query("UPDATE users SET roles=ARRAY['student'] WHERE id=$1",[target.userId]);
      });
      gate.release();expect((await pending).statusCode).toBe(403);
      expect((await f.db.query('SELECT status,revision FROM mentor_applications WHERE user_id=$1',[target.userId])).rows[0]).toEqual({status:'approved',revision:5});
      expect((await current(target,cookie)).json().user.roles).toEqual(['student']);
    } finally {gate.release();await pending.catch(()=>{});}
  });

  it('duas abas elevam uma vez e a perdedora não ressuscita sessão anterior',async()=>{
    const target=await user(['mentor']),cookie=await f.seedSession(target);
    const responses=await Promise.all([post(target,'enable-client',{currentPassword:testPassword},cookie),post(target,'enable-client',{currentPassword:testPassword},cookie)]);
    expect(responses.map(item=>item.statusCode).sort()).toEqual([200,401]);
    const winner=responses.find(item=>item.statusCode===200)!;
    expect((await current(target,cookie)).statusCode).toBe(401);
    expect((await current(target,responseCookies(winner))).json().user.roles).toEqual(['mentor','student']);
    expect((await f.db.query('SELECT delta FROM wallet_entries WHERE user_id=$1',[target.userId])).rows).toEqual([{delta:1}]);
    expect((await f.db.query('SELECT id FROM sessions WHERE user_id=$1 AND revoked_at IS NULL',[target.userId])).rowCount).toBe(1);
  });

  it('aliases em disputa compartilham uma identidade, carteira e concessão',async()=>{
    const target=await user(['mentor']),cookie=await f.seedSession(target),alias={...target,host:`parallel-${randomUUID()}.localhost`};
    await f.db.query('INSERT INTO domains(hostname,org_id) VALUES($1,$2)',[alias.host,target.orgId]);
    const aliasCookie=await f.seedSession(alias);
    const responses=await Promise.all([post(target,'enable-client',{currentPassword:testPassword},cookie),post(alias,'enable-client',{currentPassword:testPassword},aliasCookie)]);
    expect(responses.map(item=>item.statusCode).sort()).toEqual([200,401]);
    expect((await f.db.query('SELECT balance,reserved FROM wallets WHERE user_id=$1',[target.userId])).rows).toEqual([{balance:1,reserved:0}]);
    expect((await f.db.query('SELECT quantity,live_eligible FROM credit_lots WHERE user_id=$1',[target.userId])).rows).toEqual([{quantity:1,live_eligible:false}]);
  });

  it.each(['login','enable'] as const)('login e enable-client com %s atrasado mantêm a chave inicial única',async delayed=>{
    const target=await user(['mentor']),cookie=await f.seedSession(target),gate=barrier.hold('verify');
    const pending=(delayed==='login'?post(target,'login',{email:target.email,password:testPassword})
      :post(target,'enable-client',{currentPassword:testPassword},cookie)).then(result=>result);
    try {
      await gate.reached;
      const other=delayed==='login'?await post(target,'enable-client',{currentPassword:testPassword},cookie)
        :await post(target,'login',{email:target.email,password:testPassword});
      expect(other.statusCode,other.body).toBe(200);
      gate.release();expect((await pending).statusCode).toBe(200);
      expect((await f.db.query('SELECT delta,source FROM wallet_entries WHERE user_id=$1',[target.userId])).rows).toEqual([{delta:1,source:'initial'}]);
      expect((await f.db.query('SELECT quantity,remaining,live_eligible FROM credit_lots WHERE user_id=$1',[target.userId])).rows)
        .toEqual([{quantity:1,remaining:1,live_eligible:false}]);
    } finally {gate.release();await pending.catch(()=>{});}
  });

  it('falha de concessão desfaz role e revogação, sem deixar elevação parcial',async()=>{
    const target=await user(['mentor']),cookie=await f.seedSession(target);
    await f.db.query('INSERT INTO wallets(org_id,user_id,balance) VALUES($1,$2,1000000000)',[target.orgId,target.userId]);
    const result=await post(target,'enable-client',{currentPassword:testPassword},cookie);
    expect(result.statusCode).toBe(400);expect(result.headers['set-cookie']).toBeUndefined();
    expect((await current(target,cookie)).json().user.roles).toEqual(['mentor']);
    expect((await f.db.query('SELECT id FROM wallet_entries WHERE user_id=$1',[target.userId])).rowCount).toBe(0);
  });
});
