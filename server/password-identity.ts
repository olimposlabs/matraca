import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { getIdentity, hashIdentitySecret as hash, identityContext, realmAllows, SESSION_COOKIE,
  type IdentityRole } from './auth.js';
import { loginRateOrigin } from './request-origin.js';
import { readOperationPolicy } from './operation-policy.js';
import { grantInitialCreditInTransaction } from './wallet.js';
import { writeIdentityMail, type PasswordIdentityMail } from './identity-mail.js';
import { normalizePassword, validatePassword, type PasswordProvider } from './passwords.js';

type Scope = ReturnType<typeof identityContext>;
type Purpose = 'registration' | 'invitation' | 'password_reset';
type Subject = { id: string; email: string; roles: IdentityRole[]; status: string;
  archived_at: Date | null; privacy_erasure_started_at: Date | null };
type Credential = { password_hash: string; revision: number };
type Challenge = {
  id: string; org_id: string; hostname: string; user_id: string | null; purpose: Purpose;
  recipient: string; secret_hash: string; intent_hash: string | null; credential_revision: number | null;
  attempts: number; expires_at: Date; created_at: Date; consumed_at: Date | null; revoked_at: Date | null;
  registration_name: string | null; registration_role: 'student' | 'mentor' | null;
  pending_password_hash: string | null; valid: boolean;
};
type ChallengeInput = { purpose: Purpose; recipient: string; userId?: string; revision?: number;
  name?: string; role?: 'student' | 'mentor'; pendingHash?: string; attempts?: number };
type CodeProof = { challengeId: string; intent?: string };
export const verificationCookie = (id: string) => `matraca_verification_intent_${id}`;
export const PASSWORD_ACCEPTED = 'Se a solicitação puder ser atendida, enviaremos as instruções para o e-mail informado.';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;

export class PasswordIdentityError extends Error {
  constructor(public readonly statusCode: 400 | 401 | 403 | 409 | 429, message: string) {
    super(message); this.name = 'PasswordIdentityError';
  }
}
const invalidChallenge = () => new PasswordIdentityError(400, 'Solicitação inválida ou expirada. Solicite novas instruções.');
const invalidLogin = () => new PasswordIdentityError(401, 'E-mail ou senha inválidos.');

function equalHash(a: string, b: string): boolean {
  return /^[a-f0-9]{64}$/u.test(a) && /^[a-f0-9]{64}$/u.test(b)
    && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
function codeHash(id: string, purpose: Purpose, code: string, intent: string) {
  return hash(`${id}\0${purpose}\0${code}\0${intent}`);
}
function eligible(scope: Scope, user: Subject | undefined): user is Subject {
  return Boolean(user && ['active','invited'].includes(user.status) && !user.archived_at
    && !user.privacy_erasure_started_at && realmAllows(scope.org.kind, user.roles));
}

export async function createPasswordIdentity(app: FastifyInstance, provider: PasswordProvider) {
  const dummyHash = await provider.hash(randomBytes(32).toString('hex'));
  const publicPort = Number(process.env.APP_PUBLIC_PORT ?? 5173);
  if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535) throw new Error('Porta pública inválida.');

  async function takeBudget(client: PoolClient, key: string, max: number) {
    return (await client.query(`INSERT INTO auth_rate_limits(key_hash,attempts) VALUES($1,1)
      ON CONFLICT(key_hash) DO UPDATE SET
      attempts=CASE WHEN auth_rate_limits.window_started_at<=clock_timestamp()-interval '15 minutes'
        THEN 1 ELSE auth_rate_limits.attempts+1 END,
      window_started_at=CASE WHEN auth_rate_limits.window_started_at<=clock_timestamp()-interval '15 minutes'
        THEN clock_timestamp() ELSE auth_rate_limits.window_started_at END
      WHERE auth_rate_limits.window_started_at<=clock_timestamp()-interval '15 minutes' OR auth_rate_limits.attempts<$2
      RETURNING attempts`, [hash(key), max])).rowCount === 1;
  }
  // This transaction commits independently of subsequent validation/mail failures.
  async function budget(request: FastifyRequest, action: string, recipient: string) {
    const scope = identityContext(request), origin = loginRateOrigin(request);
    return app.db.transaction(async client =>
      await takeBudget(client, `password:origin:${origin}`, 96)
      && await takeBudget(client, `password:host-origin:${scope.hostname}:${origin}`, 48)
      && (action!=='register' || await takeBudget(client, `password:signup-origin:${scope.hostname}:${origin}`, 12))
      && (action!=='login' || await takeBudget(client, `password:login-recipient:${scope.org.id}:${recipient}`, 10))
      && (action!=='enable-capability' || await takeBudget(client, `password:enable-account:${scope.org.id}:${recipient}`, 10))
      && await takeBudget(client, `password:${action}:${scope.hostname}:${origin}:${recipient}`, action === 'register' ? 12 : 10));
  }
  async function deliveryBudget(request: FastifyRequest, recipient: string) {
    const scope = identityContext(request);
    return app.db.transaction(client => takeBudget(client, `password:delivery:${scope.hostname}:${recipient}`, 5));
  }
  async function lockScope(client: PoolClient, scope: Scope) {
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,4))', [scope.org.id]);
    return (await client.query(`SELECT o.id FROM orgs o JOIN domains d ON d.org_id=o.id
      WHERE o.id=$1 AND d.hostname=$2 AND o.status='active' AND o.privacy_erasure_started_at IS NULL
        AND o.kind=$3 FOR SHARE OF o`, [scope.org.id, scope.hostname, scope.org.kind])).rowCount === 1;
  }
  async function lockEmail(client: PoolClient, scope: Scope, recipient: string) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,31))', [`${scope.org.id}:${recipient}`]);
  }
  async function subject(client: PoolClient, scope: Scope, identifier: string, byEmail = false) {
    return (await client.query<Subject>(`SELECT id,email,roles,status,archived_at,privacy_erasure_started_at
      FROM users WHERE org_id=$1 AND ${byEmail ? 'email' : 'id'}=$2 FOR UPDATE`, [scope.org.id, identifier])).rows[0];
  }
  async function credential(client: PoolClient, orgId: string, userId: string) {
    return (await client.query<Credential>(`SELECT password_hash,revision FROM password_credentials
      WHERE org_id=$1 AND user_id=$2 FOR UPDATE`, [orgId,userId])).rows[0];
  }
  async function snapshot(scope: Scope, email: string) {
    return (await app.db.query<Subject & { password_hash: string | null; revision: number | null }>(
      `SELECT u.id,u.email,u.roles,u.status,u.archived_at,u.privacy_erasure_started_at,c.password_hash,c.revision
       FROM users u LEFT JOIN password_credentials c ON c.org_id=u.org_id AND c.user_id=u.id
       WHERE u.org_id=$1 AND u.email=$2`, [scope.org.id,email])).rows[0];
  }
  async function challenge(scope: Scope, value: string, byToken = false, client?: PoolClient) {
    const sql = `SELECT *,expires_at>clock_timestamp() AND consumed_at IS NULL AND revoked_at IS NULL
      AND attempts<5 AS valid FROM identity_challenges WHERE org_id=$1 AND hostname=$2
      AND ${byToken ? 'secret_hash' : 'id'}=$3 ${client ? 'FOR UPDATE' : ''}`;
    const values = [scope.org.id,scope.hostname,byToken ? hash(value) : value];
    const item=(await (client ? client.query<Challenge>(sql,values) : app.db.query<Challenge>(sql,values))).rows[0];
    if (client && item) {
      // Expiry can pass while waiting for a row lock even when no row was updated.
      item.valid=(await client.query<{valid:boolean}>(`SELECT expires_at>clock_timestamp()
        AND consumed_at IS NULL AND revoked_at IS NULL AND attempts<5 AS valid
        FROM identity_challenges WHERE id=$1`,[item.id])).rows[0]?.valid ?? false;
    }
    return item;
  }
  async function canMail(client: PoolClient, scope: Scope) {
    if (scope.org.kind === 'backoffice') return true;
    const mode = (await readOperationPolicy(client,scope.org.id)).config.mailMode;
    if (mode === 'failure') throw new Error('Falha simulada de e-mail.');
    return mode !== 'suppressed';
  }
  async function audit(client: PoolClient, scope: Scope, userId: string | null, event: string) {
    await client.query('INSERT INTO audit_events(org_id,actor_user_id,event_type,metadata) VALUES($1,$2,$3,$4)',
      [scope.org.id,userId,event,JSON.stringify({ hostname: scope.hostname })]);
  }
  async function issue(client: PoolClient, scope: Scope, input: ChallengeInput, id: string, intent: string) {
    if (!await canMail(client,scope)) return null;
    const raw = input.purpose === 'password_reset' ? randomBytes(32).toString('base64url')
      : randomInt(100_000_000).toString().padStart(8,'0');
    const secret = input.purpose === 'password_reset' ? hash(raw) : codeHash(id,input.purpose,raw,intent);
    await client.query(`UPDATE identity_challenges SET revoked_at=clock_timestamp(),pending_password_hash=NULL
      WHERE org_id=$1 AND hostname=$2 AND recipient=$3 AND purpose=$4 AND consumed_at IS NULL AND revoked_at IS NULL`,
    [scope.org.id,scope.hostname,input.recipient,input.purpose]);
    const dates = (await client.query<{ created_at: Date; expires_at: Date }>(`INSERT INTO identity_challenges
      (id,org_id,hostname,user_id,purpose,recipient,secret_hash,intent_hash,credential_revision,expires_at,
       registration_name,registration_role,pending_password_hash,attempts)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()+$10::integer*interval '1 minute',$11,$12,$13,$14)
      RETURNING created_at,expires_at`, [id,scope.org.id,scope.hostname,input.userId ?? null,input.purpose,
      input.recipient,secret,input.purpose === 'password_reset' ? null : hash(intent),input.revision ?? null,
      input.purpose === 'password_reset' ? 15 : 10,input.name ?? null,input.role ?? null,input.pendingHash ?? null,input.attempts ?? 0])).rows[0];
    const base = { id,challengeId:id,orgId:scope.org.id,userId:input.userId,hostname:scope.hostname,to:input.recipient,
      subject: input.purpose === 'password_reset' ? 'Redefina sua senha' : 'Confirme seu e-mail',
      createdAt:dates.created_at.toISOString(),expiresAt:dates.expires_at.toISOString() };
    const mail: PasswordIdentityMail = input.purpose === 'password_reset'
      ? { ...base,purpose:'password_reset',link:`http://${scope.hostname}:${publicPort}/reset-password#${raw}` }
      : { ...base,purpose:input.purpose,code:raw };
    const path = await writeIdentityMail(app.storage.root,mail);
    try { await audit(client,scope,input.userId ?? null,'identity_challenge_issued'); }
    catch (error) { await unlink(path).catch(() => {}); throw error; }
    return path;
  }
  async function mailTransaction(action: (client: PoolClient, setWritten: (path: string | null) => void) => Promise<void>) {
    let written: string | null = null;
    try { await app.db.transaction(client => action(client,path => { written=path; })); }
    catch (error) { if (written) await unlink(written).catch(() => {}); throw error; }
  }
  async function revoke(client: PoolClient, scope: Scope, user: Subject) {
    await client.query(`UPDATE sessions SET revoked_at=clock_timestamp()
      WHERE org_id=$1 AND user_id=$2 AND revoked_at IS NULL`, [scope.org.id,user.id]);
    await client.query(`UPDATE auth_tokens SET used_at=clock_timestamp()
      WHERE org_id=$1 AND user_id=$2 AND used_at IS NULL`, [scope.org.id,user.id]);
    await client.query(`UPDATE identity_challenges SET revoked_at=clock_timestamp(),pending_password_hash=NULL
      WHERE org_id=$1 AND (user_id=$2 OR recipient=$3) AND consumed_at IS NULL AND revoked_at IS NULL`,
    [scope.org.id,user.id,user.email]);
  }
  async function putCredential(client: PoolClient, scope: Scope, userId: string, encoded: string) {
    await client.query(`INSERT INTO password_credentials(org_id,user_id,password_hash,email_verified_at)
      VALUES($1,$2,$3,clock_timestamp()) ON CONFLICT(org_id,user_id) DO UPDATE
      SET password_hash=EXCLUDED.password_hash,revision=password_credentials.revision+1,changed_at=clock_timestamp()`,
    [scope.org.id,userId,encoded]);
  }
  function intentFor(request: FastifyRequest, id: string) {
    const intent = request.cookies[verificationCookie(id)];
    return intent && tokenPattern.test(intent) ? intent : null;
  }
  async function checkCode(client: PoolClient, item: Challenge | undefined, purpose: Purpose, code: string, intent: string | null) {
    if (!item?.valid || item.purpose !== purpose || !intent || !item.intent_hash
        || !equalHash(item.intent_hash,hash(intent))) return false;
    if (equalHash(item.secret_hash,codeHash(item.id,purpose,code,intent))) return true;
    await client.query(`UPDATE identity_challenges SET attempts=attempts+1,
      revoked_at=CASE WHEN attempts=4 THEN clock_timestamp() ELSE revoked_at END,
      pending_password_hash=CASE WHEN attempts=4 THEN NULL ELSE pending_password_hash END WHERE id=$1`, [item.id]);
    return false;
  }

  return {
    async register(request: FastifyRequest, input: { name: string; email: string; password: string }, role: 'student' | 'mentor') {
      const scope=identityContext(request), id=randomUUID(), intent=randomBytes(32).toString('base64url');
      if (scope.org.kind!=='matraca') throw new PasswordIdentityError(403,'O cadastro desta organização é feito por convite.');
      const password=validatePassword(input.password);
      if (!await budget(request,'register',input.email)) return {challengeId:id} as CodeProof;
      const existingBeforeHash=await snapshot(scope,input.email);
      const encoded=await provider.hash(password);
      if (!await deliveryBudget(request,input.email)) return {challengeId:id} as CodeProof;
      await mailTransaction(async(client,written)=>{
        if (!await lockScope(client,scope)) return;
        if (!await canMail(client,scope) || existingBeforeHash) return;
        await lockEmail(client,scope,input.email);
        if (await subject(client,scope,input.email,true)) return;
        written(await issue(client,scope,{purpose:'registration',recipient:input.email,name:input.name,role,pendingHash:encoded},id,intent));
      });
      return {challengeId:id,intent};
    },
    async requestKnown(request: FastifyRequest, email: string, purpose: 'invitation' | 'password_reset') {
      const scope=identityContext(request), id=randomUUID(), intent=randomBytes(32).toString('base64url');
      if (!await budget(request,purpose,email) || !await deliveryBudget(request,email)) return {challengeId:id} as CodeProof;
      await mailTransaction(async(client,written)=>{
        if (!await lockScope(client,scope)) return;
        if (!await canMail(client,scope)) return;
        const user=await subject(client,scope,email,true);
        if (!eligible(scope,user)) return;
        const current=await credential(client,scope.org.id,user.id);
        if (purpose==='invitation' && (user.status!=='invited' || current)) return;
        written(await issue(client,scope,{purpose,recipient:email,userId:user.id,revision:current?.revision},id,intent));
      });
      return {challengeId:id,intent};
    },
    async resend(request: FastifyRequest, challengeId: string) {
      const scope=identityContext(request);
      let proof: CodeProof={challengeId};
      if (!await budget(request,'resend',challengeId)) return proof;
      const prior=await challenge(scope,challengeId), oldIntent=intentFor(request,challengeId);
      if (!prior || prior.purpose==='password_reset' || !oldIntent || !prior.intent_hash
          || !equalHash(prior.intent_hash,hash(oldIntent))) return proof;
      await mailTransaction(async(client,written)=>{
        if (!await lockScope(client,scope)) return;
        await lockEmail(client,scope,prior.recipient);
        const user=prior.user_id ? await subject(client,scope,prior.user_id) : await subject(client,scope,prior.recipient,true);
        if (prior.user_id ? !eligible(scope,user) || user.email!==prior.recipient : Boolean(user)) return;
        const current=user ? await credential(client,scope.org.id,user.id) : undefined;
        const item=await challenge(scope,challengeId,false,client);
        if (!item?.valid || (current?.revision ?? null)!==item.credential_revision) return;
        proof={challengeId,intent:oldIntent};
        const ready=(await client.query<{ready:boolean}>(`SELECT created_at<=clock_timestamp()-interval '60 seconds' AS ready
          FROM identity_challenges WHERE id=$1`,[item.id])).rows[0].ready;
        if (!ready || !await takeBudget(client,`password:delivery:${scope.hostname}:${item.recipient}`,5)) return;
        const id=randomUUID(), intent=randomBytes(32).toString('base64url');
        const path=await issue(client,scope,{purpose:item.purpose,recipient:item.recipient,userId:item.user_id ?? undefined,
          revision:item.credential_revision ?? undefined,name:item.registration_name ?? undefined,
          role:item.registration_role ?? undefined,pendingHash:item.pending_password_hash ?? undefined,attempts:item.attempts},id,intent);
        written(path);
        if (path) proof={challengeId:id,intent};
      });
      return proof;
    },
    async verify(request: FastifyRequest, input: { challengeId: string; code: string; password?: string }, purpose: 'registration' | 'invitation') {
      const scope=identityContext(request);
      if (!await budget(request,'code',input.challengeId)) throw new PasswordIdentityError(429,'Tente novamente em instantes.');
      const prior=await challenge(scope,input.challengeId);
      const encoded=purpose==='invitation' ? await provider.hash(validatePassword(input.password!)) : null;
      const result=await app.db.transaction(async client=>{
        if (!prior || !await lockScope(client,scope)) return false;
        await lockEmail(client,scope,prior.recipient);
        const user=prior.user_id ? await subject(client,scope,prior.user_id) : await subject(client,scope,prior.recipient,true);
        const current=user ? await credential(client,scope.org.id,user.id) : undefined;
        const item=await challenge(scope,input.challengeId,false,client);
        if (!await checkCode(client,item,purpose,input.code,intentFor(request,input.challengeId))) return false;
        if (!item) return false;
        let userId: string;
        if (purpose==='registration') {
          if (user || scope.org.kind!=='matraca' || !item.pending_password_hash || !item.registration_role || !item.registration_name) return false;
          userId=(await client.query<{id:string}>(`INSERT INTO users(org_id,email,name,roles,status)
            VALUES($1,$2,$3,$4,'invited') ON CONFLICT(org_id,email) DO NOTHING RETURNING id`,
          [scope.org.id,item.recipient,item.registration_name,[item.registration_role]])).rows[0]?.id;
          if (!userId) return false;
          await putCredential(client,scope,userId,item.pending_password_hash);
          if (item.registration_role==='mentor') await client.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)',[scope.org.id,userId]);
        } else {
          if (!eligible(scope,user) || user.status!=='invited' || user.email!==item.recipient || current || item.credential_revision!==null) return false;
          userId=user.id;
          await putCredential(client,scope,userId,encoded!);
        }
        await client.query(`UPDATE identity_challenges SET consumed_at=clock_timestamp(),user_id=$2,pending_password_hash=NULL WHERE id=$1`,[item.id,userId]);
        await audit(client,scope,userId,'identity_email_verified');
        return true;
      });
      if (!result) throw invalidChallenge();
    },
    async login(request: FastifyRequest, email: string, passwordInput: string) {
      const scope=identityContext(request);
      if (!await budget(request,'login',email)) throw new PasswordIdentityError(429,'Tente novamente em instantes.');
      let password: string;
      try { password=normalizePassword(passwordInput); } catch { throw invalidLogin(); }
      const prior=await snapshot(scope,email), usable=eligible(scope,prior) && Boolean(prior.password_hash);
      const verified=await provider.verify(usable ? prior!.password_hash! : dummyHash,password);
      if (!usable || !verified) throw invalidLogin();
      const upgraded=provider.needsRehash(prior!.password_hash!) ? await provider.hash(password) : null;
      const sessionToken=randomBytes(32).toString('base64url');
      const accepted=await app.db.transaction(async client=>{
        if (!await lockScope(client,scope)) return false;
        const user=await subject(client,scope,prior!.id);
        if (!eligible(scope,user) || user.email!==email) return false;
        const current=await credential(client,scope.org.id,user.id);
        if (!current || current.revision!==prior!.revision || current.password_hash!==prior!.password_hash) return false;
        if (upgraded) await client.query(`UPDATE password_credentials SET password_hash=$3,revision=revision+1
          WHERE org_id=$1 AND user_id=$2`,[scope.org.id,user.id,upgraded]);
        if (user.status==='invited') await client.query("UPDATE users SET status='active',updated_at=clock_timestamp() WHERE id=$1",[user.id]);
        if (user.roles.includes('student')) await grantInitialCreditInTransaction(client,{orgId:scope.org.id,userId:user.id});
        await client.query(`INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at)
          VALUES($1,$2,$3,$4,clock_timestamp()+interval '7 days')`,[scope.org.id,user.id,scope.hostname,hash(sessionToken)]);
        const old=request.cookies[SESSION_COOKIE];
        if (old && tokenPattern.test(old)) await client.query(`UPDATE sessions SET revoked_at=clock_timestamp()
          WHERE org_id=$1 AND hostname=$2 AND token_hash=$3 AND revoked_at IS NULL`,[scope.org.id,scope.hostname,hash(old)]);
        await audit(client,scope,user.id,'session_started');
        return true;
      });
      if (!accepted) throw invalidLogin();
      return {sessionToken,destination:scope.org.kind==='backoffice' ? '/backoffice' as const : '/app' as const};
    },
    async enableCapability(request: FastifyRequest, currentPassword: string, target: 'student' | 'mentor') {
      const scope=identityContext(request), actor=await getIdentity(request);
      if (!actor) throw invalidLogin();
      const avulso=(roles:IdentityRole[])=>roles.includes('student')||roles.includes('mentor');
      if (scope.org.kind!=='matraca' || actor.org.id!==scope.org.id || !avulso(actor.user.roles)) {
        throw new PasswordIdentityError(403,'Esta ativação está disponível para contas de cliente ou mentor no Matraca.');
      }
      if (!await budget(request,'enable-capability',actor.user.id)) throw new PasswordIdentityError(429,'Tente novamente em instantes.');
      let password:string;
      try { password=normalizePassword(currentPassword); } catch { throw invalidLogin(); }
      const prior=await snapshot(scope,actor.user.email);
      const usable=eligible(scope,prior)&&prior.id===actor.user.id&&prior.status==='active'&&Boolean(prior.password_hash);
      const verified=await provider.verify(usable?prior!.password_hash!:dummyHash,password);
      if (!usable || !verified) throw invalidLogin();
      const sessionToken=randomBytes(32).toString('base64url');
      const destination=target==='mentor'?'/mentor' as const:'/app/today' as const;
      const result=await app.db.transaction(async client=>{
        if (!await lockScope(client,scope)) return null;
        // Lock the writer identity before getIdentity's SHARE locks; hash work stays outside.
        const user=await subject(client,scope,actor.user.id);
        if (!eligible(scope,user) || user.status!=='active' || user.email!==actor.user.email || !avulso(user.roles)) return null;
        const current=await credential(client,scope.org.id,user.id);
        if (!current || current.revision!==prior!.revision || current.password_hash!==prior!.password_hash) return null;
        const active=await getIdentity(request,client);
        if (!active || active.user.id!==user.id || active.org.id!==scope.org.id) return null;
        if (user.roles.includes(target)) return {destination,sessionToken:null};
        if (target==='mentor') {
          const historical=await client.query('SELECT status FROM mentor_applications WHERE org_id=$1 AND user_id=$2 FOR UPDATE',
            [scope.org.id,user.id]);
          if (historical.rowCount) {
            throw new PasswordIdentityError(403,'A capacidade de mentor foi alterada pela operação. Solicite a revisão do seu acesso.');
          }
        }
        await client.query('UPDATE users SET roles=$3,updated_at=clock_timestamp() WHERE org_id=$1 AND id=$2',
          [scope.org.id,user.id,[...user.roles,target]]);
        if (target==='mentor') await client.query('INSERT INTO mentor_applications(org_id,user_id) VALUES($1,$2)',[scope.org.id,user.id]);
        else await grantInitialCreditInTransaction(client,{orgId:scope.org.id,userId:user.id});
        await revoke(client,scope,user);
        await client.query(`INSERT INTO sessions(org_id,user_id,hostname,token_hash,expires_at)
          VALUES($1,$2,$3,$4,clock_timestamp()+interval '7 days')`,[scope.org.id,user.id,scope.hostname,hash(sessionToken)]);
        await audit(client,scope,user.id,target==='mentor'?'mentor_capability_enabled':'client_capability_enabled');
        return {destination,sessionToken};
      });
      if (!result) throw invalidLogin();
      return result;
    },
    async reset(request: FastifyRequest, token: string, passwordInput: string) {
      const scope=identityContext(request), password=validatePassword(passwordInput);
      if (!await budget(request,'reset',hash(token))) throw new PasswordIdentityError(429,'Tente novamente em instantes.');
      const prior=await challenge(scope,token,true), encoded=await provider.hash(password);
      const accepted=await app.db.transaction(async client=>{
        if (!prior?.user_id || !await lockScope(client,scope)) return false;
        const user=await subject(client,scope,prior.user_id);
        if (!eligible(scope,user) || user.email!==prior.recipient) return false;
        const current=await credential(client,scope.org.id,user.id);
        const item=await challenge(scope,token,true,client);
        if (!item?.valid || item.purpose!=='password_reset' || item.user_id!==user.id
            || item.recipient!==user.email || (current?.revision ?? null)!==item.credential_revision) return false;
        await putCredential(client,scope,user.id,encoded);
        await client.query('UPDATE identity_challenges SET consumed_at=clock_timestamp() WHERE id=$1',[item.id]);
        await revoke(client,scope,user);
        await audit(client,scope,user.id,'password_reset');
        return true;
      });
      if (!accepted) throw invalidChallenge();
    },
    async change(request: FastifyRequest, currentPassword: string, newPassword: string) {
      const scope=identityContext(request), actor=await getIdentity(request);
      if (!actor) throw invalidLogin();
      if (!await budget(request,'change',actor.user.id)) throw new PasswordIdentityError(429,'Tente novamente em instantes.');
      const prior=await snapshot(scope,actor.user.email), next=validatePassword(newPassword);
      if (!prior?.password_hash || !await provider.verify(prior.password_hash,normalizePassword(currentPassword))) throw invalidLogin();
      const encoded=await provider.hash(next);
      const accepted=await app.db.transaction(async client=>{
        if (!await lockScope(client,scope)) return false;
        const user=await subject(client,scope,actor.user.id);
        if (!eligible(scope,user) || user.email!==actor.user.email) return false;
        const current=await credential(client,scope.org.id,user.id);
        if (!current || current.revision!==prior.revision || current.password_hash!==prior.password_hash
            || !(await getIdentity(request,client))) return false;
        await putCredential(client,scope,user.id,encoded);
        await revoke(client,scope,user);
        await audit(client,scope,user.id,'password_changed');
        return true;
      });
      if (!accepted) throw invalidLogin();
    },
  };
}
