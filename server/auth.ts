import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient, QueryResultRow } from 'pg';
import { localHostname } from './config.js';

export type IdentityRole = 'student' | 'mentor' | 'teacher' | 'school' | 'org_admin' | 'operator';
export type OrganizationKind = 'matraca' | 'partner' | 'backoffice';
export interface IdentityOrg {
  id: string;
  slug: string;
  name: string;
  kind: OrganizationKind;
  settings: Record<string, unknown>;
  branding: Record<string, unknown>;
}
export interface AuthIdentity {
  user: { id: string; name: string; email: string; roles: IdentityRole[]; orgId: string };
  org: IdentityOrg;
}
interface IdentityContext {
  org: IdentityOrg;
  hostname: string;
  status: 'active' | 'suspended';
}
interface OrgRow extends IdentityOrg { status: IdentityContext['status']; hostname: string }
declare module 'fastify' {
  interface FastifyRequest { identityContext: IdentityContext | null }
}

export class IdentityError extends Error {
  constructor(public readonly statusCode: 400 | 401 | 403 | 404, message: string) {
    super(message);
    this.name = 'IdentityError';
  }
}

const COOKIE = 'matraca_session';
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export function mailboxRoot(storageRoot: string): string {
  return join(dirname(storageRoot), 'mailbox');
}

export function identityHostname(request: FastifyRequest): string | null {
  return (request.server.identityHostname ?? localHostname)(request.headers.host);
}

declare module 'fastify' {
  interface FastifyInstance {
    identityHostname?: (host: string | undefined) => string | null;
  }
}

export async function registerIdentity(app: FastifyInstance, cleanup = true): Promise<void> {
  app.decorateRequest('identityContext', null);
  app.addHook('onRequest', async (request) => {
    if (request.url.split('?')[0] === '/api/health') return;
    request.identityContext = await resolveContext(request);
    if (!request.identityContext) throw new IdentityError(404, 'Organização não encontrada.');
  });

  app.get('/api/context', async (request) => ({ org: context(request).org }));
  if (cleanup) {
    const cleanRates = setInterval(() => {
      void app.db.query("DELETE FROM auth_rate_limits WHERE window_started_at<=clock_timestamp()-interval '15 minutes'").catch(() => {});
    }, 60_000);
    cleanRates.unref();
    app.addHook('onClose', async () => { clearInterval(cleanRates); });
  }

  // Retired URLs only show recovery guidance; their secrets are discarded.
  app.get('/api/auth/consume', async (_request, reply) => {
    reply.header('Referrer-Policy', 'no-referrer');
    return reply.redirect('/login/confirm', 303);
  });

  app.get('/api/auth/session', async (request) => requireIdentity(request));

  app.post('/api/auth/logout', async (request, reply) => {
    assertMutation(request);
    const current = context(request);
    const token = request.cookies[COOKIE];
    if (token && TOKEN_PATTERN.test(token)) {
      await app.db.transaction(async (client) => {
        await client.query('SELECT id FROM orgs WHERE id=$1 FOR SHARE',[current.org.id]);
        const owner = (await client.query<{user_id:string}>(`SELECT user_id FROM sessions
          WHERE token_hash=$1 AND org_id=$2 AND hostname=$3`, [hash(token),current.org.id,current.hostname])).rows[0];
        if (owner) await client.query('SELECT id FROM users WHERE id=$1 AND org_id=$2 FOR SHARE',
          [owner.user_id,current.org.id]);
        const revoked = await client.query<{ user_id: string }>(
          `UPDATE sessions SET revoked_at=now()
           WHERE token_hash=$1 AND org_id=$2 AND hostname=$3 AND revoked_at IS NULL RETURNING user_id`,
          [hash(token), current.org.id, current.hostname],
        );
        if (revoked.rows[0]) await audit(client, current.org.id, revoked.rows[0].user_id, 'session_ended', current.hostname);
      });
    }
    reply.clearCookie(COOKIE, { path: '/', httpOnly: true, sameSite: 'lax', secure: request.protocol === 'https' });
    return reply.code(204).send();
  });
}

/** Rechecks the live domain mapping, organization, user status and roles. No cache. */
export async function getIdentity(request: FastifyRequest, client?: PoolClient): Promise<AuthIdentity | null> {
  const token = request.cookies[COOKIE];
  const hostname = identityHostname(request);
  if (!token || !TOKEN_PATTERN.test(token) || !hostname) return null;
  const query = <Row extends QueryResultRow>(sql: string, parameters: unknown[]) =>
    client ? client.query<Row>(sql, parameters) : request.server.db.query<Row>(sql, parameters);
  const found = await query<OrgRow & {
    user_id: string; user_name: string; email: string; roles: IdentityRole[];
  }>(
    `SELECT o.id,o.slug,o.name,o.kind,o.settings,o.branding,o.status,d.hostname,
            u.id AS user_id,u.name AS user_name,u.email,u.roles
     FROM sessions s JOIN users u ON u.id=s.user_id AND u.org_id=s.org_id
     JOIN orgs o ON o.id=s.org_id JOIN domains d ON d.hostname=s.hostname AND d.org_id=s.org_id
     WHERE s.token_hash=$1 AND s.hostname=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
       AND u.status='active' AND u.archived_at IS NULL AND o.status='active'
       AND u.privacy_erasure_started_at IS NULL AND o.privacy_erasure_started_at IS NULL
       ${client ? 'FOR SHARE OF u,o' : ''}`,
    [hash(token), hostname],
  );
  const row = found.rows[0];
  if (!row || !realmAllows(row.kind, row.roles)) return null;
  if (client && !(await client.query(`SELECT id FROM sessions WHERE token_hash=$1 AND hostname=$2
    AND org_id=$3 AND user_id=$4 AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE`,
  [hash(token), hostname, row.id, row.user_id])).rowCount) return null;
  return {
    user: { id: row.user_id, name: row.user_name, email: row.email, roles: row.roles, orgId: row.id },
    org: publicOrg(row),
  };
}

export async function requireIdentity(
  request: FastifyRequest,
  allowedRoles?: readonly IdentityRole[],
  client?: PoolClient,
): Promise<AuthIdentity> {
  const identity = await getIdentity(request, client);
  if (!identity) throw new IdentityError(401, 'Entre na sua conta para continuar.');
  if (allowedRoles && !identity.user.roles.some((role) => allowedRoles.includes(role))) {
    throw new IdentityError(403, 'Você não tem permissão para esta ação.');
  }
  return identity;
}

async function resolveContext(request: FastifyRequest): Promise<IdentityContext | null> {
  const hostname = identityHostname(request);
  if (!hostname) return null;
  const found = await request.server.db.query<OrgRow>(
    `SELECT o.id,o.slug,o.name,o.kind,o.status,o.settings,o.branding,d.hostname
     FROM domains d JOIN orgs o ON o.id=d.org_id WHERE d.hostname=$1`, [hostname],
  );
  const row = found.rows[0];
  return row ? { org: publicOrg(row), hostname: row.hostname, status: row.status } : null;
}

function context(request: FastifyRequest): IdentityContext {
  if (!request.identityContext) throw new IdentityError(404, 'Organização não encontrada.');
  return request.identityContext;
}

function publicOrg(row: IdentityOrg): IdentityOrg {
  return { id: row.id, slug: row.slug, name: row.name, kind: row.kind, settings: row.settings, branding: row.branding };
}

function assertMutation(request: FastifyRequest): void {
  if (request.headers['x-matraca-request'] !== '1') {
    throw new IdentityError(403, 'Origem da solicitação não confirmada.');
  }
  if (request.headers.origin) {
    const expected = `${request.protocol}://${request.headers.host}`;
    if (request.headers.origin !== expected) throw new IdentityError(403, 'Origem não permitida.');
  }
}

function realmAllows(kind: OrganizationKind, roles: IdentityRole[]): boolean {
  return kind === 'backoffice'
    ? roles.length === 1 && roles[0] === 'operator'
    : !roles.includes('operator') && (kind === 'matraca' || !roles.includes('mentor'));
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}


function browserCookie(request: FastifyRequest) {
  return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: request.protocol === 'https' };
}

async function audit(client: PoolClient, orgId: string, userId: string, event: string, hostname: string): Promise<void> {
  await client.query('INSERT INTO audit_events (org_id,actor_user_id,event_type,metadata) VALUES ($1,$2,$3,$4)',
    [orgId, userId, event, JSON.stringify({ hostname })]);
}

export { COOKIE as SESSION_COOKIE, SESSION_SECONDS, context as identityContext, assertMutation, realmAllows,
  browserCookie, hash as hashIdentitySecret };
