import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { devRouteAllowed } from '../server/dev/api.js';
import type { LoginTip } from '../server/login-tip-content.js';
import { createPasswordFixture, passwordHeaders } from './password-identity-fixture.js';

const publicRoute = '/api/login-tips';
const adminRoute = '/api/backoffice/login-tips';

describe('catálogo público de dicas do login', () => {
  let fixture: Awaited<ReturnType<typeof createPasswordFixture>>;

  beforeEach(async () => { fixture = await createPasswordFixture(); });
  afterEach(async () => { await fixture?.close(); });

  it('entrega dez dicas em ordem e restringe a edição ao operador no próprio host', async () => {
    const { app, org } = fixture;
    const school = await fixture.tenant('partner');
    const schoolAdmin = await fixture.seedUser({ org: school, roles: ['org_admin'] });
    const operator = await fixture.seedUser({ org: await fixture.tenant('backoffice'), roles: ['operator'] });
    const operatorCookie = await fixture.seedSession(operator);

    const publicRead = await app.inject({ url: publicRoute, headers: { host: school.host } });
    expect(publicRead.statusCode).toBe(200);
    expect(publicRead.headers['cache-control']).toBe('no-store');
    const { tips } = publicRead.json<{ tips: LoginTip[] }>();
    expect(tips).toHaveLength(10);
    expect(tips.map(tip => tip.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(tips[0].title).toBe('Abra com a ideia principal');
    expect(tips.every(tip => tip.active)).toBe(true);
    expect((await app.inject({ url: publicRoute, headers: { host: 'inexistente.localhost' } })).statusCode).toBe(404);

    const headers = passwordHeaders(operator, operatorCookie);
    const adminRead = await app.inject({ url: adminRoute, headers });
    expect(adminRead.statusCode).toBe(200);
    expect(adminRead.headers['cache-control']).toBe('no-store');
    expect(adminRead.json()).toEqual({ tips, revision: 0 });
    expect((await app.inject({ url: adminRoute, headers: passwordHeaders(operator) })).statusCode).toBe(401);
    expect((await app.inject({ url: adminRoute, headers: passwordHeaders(org, operatorCookie) })).statusCode).toBe(401);
    const schoolHeaders = passwordHeaders(schoolAdmin, await fixture.seedSession(schoolAdmin));
    expect((await app.inject({ url: adminRoute, headers: schoolHeaders })).statusCode).toBe(403);

    const payload = { tips: [], expectedRevision: 0 };
    expect((await app.inject({ method: 'PUT', url: adminRoute, headers: schoolHeaders, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: adminRoute, headers: { ...headers, origin: schoolHeaders.origin }, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: adminRoute, headers: { ...headers, 'x-matraca-request': '0' }, payload })).statusCode).toBe(403);
  });

  it('publica uma única revisão concorrente e filtra dicas pausadas sem restaurar a lista vazia', async () => {
    const { app, db, org } = fixture;
    const operator = await fixture.seedUser({ org: await fixture.tenant('backoffice'), roles: ['operator'] });
    const headers = passwordHeaders(operator, await fixture.seedSession(operator));
    const visible = { id: 'pratica', title: 'Pratique hoje', text: 'Escolha um trecho da sua fala.', position: 2, active: true };
    const hidden = { id: 'pausada', title: 'Outro tema', text: 'Uma dica fora do carrossel.', position: 1, active: false };
    const publish = (tips: LoginTip[], expectedRevision = 0) => app.inject({
      method: 'PUT', url: adminRoute, headers, payload: { tips, expectedRevision },
    });
    expect((await publish([{ ...visible, position: 1 }, { ...visible, position: 2 }])).statusCode).toBe(400);
    expect((await publish([{ ...visible, position: 1, title: '   ' }])).statusCode).toBe(400);
    expect((await publish([visible, hidden])).statusCode).toBe(400);
    const results = await Promise.all([publish([hidden, visible]), publish([hidden, { ...visible, title: 'Pratique com intenção' }])]);
    expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
    const { tips, revision } = results.find(result => result.statusCode === 200)!.json<{ tips: LoginTip[]; revision: number }>();
    expect(revision).toBe(1);
    expect((await app.inject({ url: adminRoute, headers })).json()).toEqual({ tips, revision });
    expect((await app.inject({ url: publicRoute, headers: { host: org.host } })).json()).toEqual({ tips: [tips[1]] });
    expect((await db.query('SELECT metadata FROM audit_events WHERE event_type=$1 AND actor_user_id=$2',
      ['login_tips_published', operator.userId])).rows).toEqual([{ metadata: { revision: 1, tipCount: 2 } }]);

    expect((await publish([], 1)).statusCode).toBe(200);
    expect((await app.inject({ url: publicRoute, headers: { host: org.host } })).json()).toEqual({ tips: [] });
  });

  it('habilita em DEV somente as rotas de consulta e edição previstas', () => {
    expect(devRouteAllowed('GET', publicRoute)).toBe(true);
    expect(devRouteAllowed('GET', adminRoute)).toBe(true);
    expect(devRouteAllowed('PUT', adminRoute)).toBe(true);
    expect(devRouteAllowed('PUT', publicRoute)).toBe(false);
    expect(devRouteAllowed('POST', adminRoute)).toBe(false);
    expect(devRouteAllowed('DELETE', adminRoute)).toBe(false);
  });
});
