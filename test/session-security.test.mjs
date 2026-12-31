// v2.26.0 — signed sessions: forged / altered / expired tokens are refused on
// every protected route, valid ones work, scheduler and service endpoints are
// unaffected. Xero is faked; nothing leaves this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import app from '../src/entry.tsx';
import { signSession, verifySession, SESSION_KEY_KV, SESSION_MAX_AGE_MS } from '../src/services/session.ts';

const OWNER = 'owner-tenant';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

function makeKv(seed = {}) {
  const m = new Map(Object.entries(seed));
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
}
const serviceToken = (o = {}) => JSON.stringify({ accessToken: 'REAL-ACCESS', refreshToken: 'REAL-REFRESH', tenantId: OWNER, expiresAt: Date.now() + 25 * 60e3, updatedAt: new Date().toISOString(), source: 'sign-in', ...o });
const makeEnv = (extra = {}, seed = {}) => ({ XERO_CLIENT_ID: 'id', XERO_CLIENT_SECRET: 'sec', GOALS_KV: makeKv({ xero_service_token: serviceToken(), goals: '{"revenue":111}', ...seed }), ...extra });
const session = (o = {}) => ({ accessToken: 'at', refreshToken: 'rt', tenantId: OWNER, expiresAt: Date.now() + 25 * 60e3, ...o });
const call = (env, method, path, token, body, headers = {}) => app.request('http://finance.test' + path, {
  method, headers: { ...(token ? { 'X-Session-Token': token } : {}), 'Content-Type': 'application/json', ...headers },
  body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body ?? {}),
}, env);

const realFetch = globalThis.fetch;
const fakeXero = (connections, log = []) => {
  globalThis.fetch = async (input) => {
    const url = String(input?.url || input); log.push(url);
    if (url.includes('/connect/token')) return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 1800 });
    if (url.includes('/connections')) return Response.json(connections);
    return Response.json({});
  };
  return log;
};
test.afterEach(() => { globalThis.fetch = realFetch; });
test.beforeEach(() => { fakeXero([]); });

const PUBLIC = new Set(['/api/health', '/api/auth/status', '/api/auto-connect', '/api/cron/run', '/api/machine/clients', '/api/weekly']);
// Read from the router itself, so a route added later is covered without editing this file.
const PROTECTED = [...new Map(app.routes
  .filter((r) => r.path.startsWith('/api/') && !r.path.includes('*') && !PUBLIC.has(r.path) && r.method !== 'ALL')
  .map((r) => [r.method + r.path, [r.method, r.path.replace(':period', '2026-11').replace(':id', '1').replace(':role', 'ceo')]])).values()];

async function badTokens(env) {
  const good = await signSession(env, session());
  const [v, p, s] = good.split('.');
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  const other = await signSession({ SESSION_SECRET: 'x'.repeat(40) }, session());
  return {
    none: null,
    'unsigned base64': b64({ accessToken: 'x', tenantId: 'x' }),
    'unsigned, right tenant': b64(session()),
    'no signature': `${v}.${p}`, 'empty signature': `${v}.${p}.`,
    'made-up signature': `${v}.${p}.${Buffer.alloc(32).toString('base64url')}`,
    'altered payload': `${v}.${b64url({ ...claims, tenantId: 'x' })}.${s}`,
    'expiry pushed out': `${v}.${b64url({ ...claims, sessionExpiresAt: claims.sessionExpiresAt + 1e9 })}.${s}`,
    'other key': other,
    expired: await signSession(env, session({ sessionExpiresAt: Date.now() - 1 })),
    'signed without access token': await signSession(env, { tenantId: OWNER }),
    garbage: '....', 
  };
}

for (const [label, extra] of [['key in KV', {}], ['SESSION_SECRET', { SESSION_SECRET: 's'.repeat(48) }]]) {
  test(`every protected route refuses bad tokens and touches nothing (${label})`, async () => {
    const env = makeEnv(extra);
    const bad = await badTokens(env);
    const before = JSON.stringify([...env.GOALS_KV.m]);
    const log = fakeXero([]);
    assert.ok(PROTECTED.length >= 50, `only ${PROTECTED.length} protected routes found`);
    for (const m of ['GET', 'POST', 'DELETE', 'PATCH']) assert.ok(PROTECTED.some(([x]) => x === m), m);
    for (const [method, path] of PROTECTED) for (const [name, token] of Object.entries(bad)) {
      const r = await call(env, method, path, token);
      assert.equal(r.status, 401, `${method} ${path} with ${name}`);
      assert.equal(r.headers.get('X-Session-Refresh'), null);
      if (token) assert.equal((await call(env, method, path, null, {}, { Authorization: 'Bearer ' + token })).status, 401, `${method} ${path} bearer ${name}`);
    }
    assert.equal(JSON.stringify([...env.GOALS_KV.m]), before);
    assert.deepEqual(log, []);
  });
}

test('odd path spellings do not slip past the gate', async () => {
  const env = makeEnv();
  for (const p of ['/%61pi/goals', '/api/%67oals', '/api/goals/', '//api/goals', '/api/snapshots/%0A', '/api/snapshots/2026-11%0A', '/api/reports/role/ceo%0A', '/api/health/../goals', '/api/health%2F..%2Fgoals']) {
    const r = await call(env, 'GET', p);
    assert.ok([401, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.doesNotMatch(await r.text(), /111/);
  }
  for (const p of ['/api/snapshots/%0A', '/api/reports/role/ceo%0A']) assert.equal((await call(env, 'GET', p)).status, 401, p);
});

test('a valid session reads and writes', async () => {
  const env = makeEnv();
  const t = await signSession(env, session());
  assert.deepEqual(await (await call(env, 'GET', '/api/goals', t)).json(), { revenue: 111 });
  assert.equal((await call(env, 'GET', '/api/goals', null, null, { Authorization: 'Bearer ' + t })).status, 200);
  assert.equal((await call(env, 'POST', '/api/goals', t, { revenue: 5 })).status, 200);
  assert.equal(JSON.parse(env.GOALS_KV.m.get('goals')).revenue, 5);
  const made = await call(env, 'POST', '/api/swot', t, { period: 'ongoing', category: 'S', body: 'x' });
  assert.equal(made.status, 201);
  assert.equal((await call(env, 'DELETE', '/api/swot/1', t)).status, 204);
  assert.deepEqual(await (await call(env, 'GET', '/api/auth/status', t)).json(), { authenticated: true, tenantId: OWNER });
});

test('auth/status and auto-connect tell a forged token nothing', async () => {
  const env = makeEnv();
  const forged = b64(session());
  assert.deepEqual(await (await call(env, 'GET', '/api/auth/status', forged)).json(), { authenticated: false, tenantId: null });
  const j = await (await call(env, 'GET', '/api/auto-connect', forged)).json();
  assert.deepEqual(Object.keys(j).sort(), ['authUrl', 'message', 'success']);
});

test('refresh: signed token out for a signed token in, original end date kept', async () => {
  const env = makeEnv();
  const end = Date.now() + 3 * 86400e3;
  const r = await call(env, 'POST', '/api/goals', await signSession(env, session({ expiresAt: Date.now() - 1, sessionExpiresAt: end })), { revenue: 1 });
  assert.equal(r.status, 200);
  const s = await verifySession(env, r.headers.get('X-Session-Refresh'));
  assert.equal(s.accessToken, 'REAL-ACCESS');
  assert.equal(s.sessionExpiresAt, end);
});

test('refresh: a forged token with the right tenant never receives the stored Xero credential', async () => {
  const env = makeEnv();
  const r = await call(env, 'POST', '/api/goals', b64(session({ expiresAt: 1 })), { revenue: 1 });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('X-Session-Refresh'), null);
  assert.doesNotMatch(await r.text(), /REAL/);
});

test('refresh: a session for another organisation is refused and cannot replace the credential', async () => {
  const env = makeEnv();
  const before = env.GOALS_KV.m.get('xero_service_token');
  const r = await call(env, 'POST', '/api/goals', await signSession(env, session({ tenantId: 'other', expiresAt: 1 })), { revenue: 1 });
  assert.equal(r.status, 401);
  assert.equal(env.GOALS_KV.m.get('xero_service_token'), before);
});

const callback = (env) => app.request('http://finance.gershon.ai/auth/callback?code=c&state=s', { headers: { host: 'finance.gershon.ai' } }, env);
const issued = async (r) => (await r.text()).match(/const sessionToken = '([^']*)'/)?.[1];

test('callback: the owner organisation gets a working signed session', async () => {
  fakeXero([{ tenantId: 'x', tenantName: 'Gershon Consulting LLC' }, { tenantId: OWNER, tenantName: 'Renamed Co' }]);
  const env = makeEnv();
  const t = await issued(await callback(env));
  const s = await verifySession(env, t);
  assert.equal(s.tenantId, OWNER);
  assert.ok(Math.abs(s.sessionExpiresAt - Date.now() - SESSION_MAX_AGE_MS) < 5000);
  assert.equal((await call(env, 'GET', '/api/goals', t)).status, 200);
  assert.equal(JSON.parse(env.GOALS_KV.m.get('xero_service_token')).accessToken, 'new-access');
});

test('callback: another organisation is refused even with the same name; nothing is stored', async () => {
  fakeXero([{ tenantId: 'attacker', tenantName: 'Gershon Consulting LLC' }]);
  const pinned = makeEnv({ XERO_TENANT_ID: OWNER }); pinned.GOALS_KV.m.delete('xero_service_token');
  for (const env of [makeEnv(), pinned]) {
    const before = JSON.stringify([...env.GOALS_KV.m]);
    assert.equal(await issued(await callback(env)), undefined);
    assert.equal(JSON.stringify([...env.GOALS_KV.m]), before);
  }
});

test('callback: fails closed when the stored organisation cannot be read', async () => {
  fakeXero([{ tenantId: OWNER, tenantName: 'Gershon Consulting LLC' }]);
  const corrupt = makeEnv({}, { xero_service_token: '{oops' });
  assert.equal(await issued(await callback(corrupt)), undefined);
  const down = makeEnv(); down.GOALS_KV.get = async () => { throw new Error('KV down'); };
  assert.equal(await issued(await callback(down)), undefined);
});

test('callback: first ever sign-in still needs the organisation name', async () => {
  const first = () => { const e = makeEnv(); e.GOALS_KV.m.delete('xero_service_token'); return e; };
  fakeXero([{ tenantId: 'z', tenantName: 'Someone Else' }]);
  assert.equal(await issued(await callback(first())), undefined);
  fakeXero([{ tenantId: OWNER, tenantName: 'Gershon Consulting LLC' }]);
  const env = first();
  assert.ok(await issued(await callback(env)));
  assert.equal(JSON.parse(env.GOALS_KV.m.get('xero_service_token')).tenantId, OWNER);
});

test('signing key: made once, never served, race and replacement settle', async () => {
  const env = makeEnv();
  await signSession(env, session());
  const key = env.GOALS_KV.m.get(SESSION_KEY_KV);
  assert.equal(Buffer.from(key, 'base64url').length, 32);
  const t = await signSession(env, session());
  assert.equal(env.GOALS_KV.m.get(SESSION_KEY_KV), key);
  for (const [method, path] of PROTECTED.filter(([m]) => m === 'GET')) {
    const body = await (await call(env, method, path, t)).text();
    assert.ok(!body.includes(key), path);
  }
  // Another isolate's key overwrites ours between our write and our read-back: adopt it.
  const kv = makeKv(); const put = kv.put;
  kv.put = async (k) => put(k, 'w'.repeat(43));
  assert.ok(await verifySession({ GOALS_KV: { ...kv } }, await signSession({ GOALS_KV: kv }, session())));
  // KV outage is an error (503), not "signed out", and never "let in".
  const down = makeEnv(); down.GOALS_KV.get = async () => { throw new Error('KV down'); };
  assert.equal((await call(down, 'GET', '/api/goals', t)).status, 503);
  // No key anywhere: nothing can be valid.
  assert.equal((await call({ }, 'GET', '/api/goals', t)).status, 401);
});

test('SESSION_SECRET: the placeholder from the old docs or a short value is not used as a key', async () => {
  for (const weak of ['your-random-secret-key-at-least-32-chars-long', 'short']) {
    const forged = await signSession({ SESSION_SECRET: 'k'.repeat(40) }, session());
    const env = makeEnv({ SESSION_SECRET: weak });
    await signSession(env, session());
    assert.ok(env.GOALS_KV.m.get(SESSION_KEY_KV));
    assert.equal(await verifySession(env, forged), null);
  }
});

test('scheduler and service endpoints still work without a session', async () => {
  const env = makeEnv({ CRON_SECRET: 'cron' });
  // Already sent for whatever period is due today, so no e-mail path is entered.
  const get = env.GOALS_KV.get;
  env.GOALS_KV.get = async (k) => (k.startsWith('report_sent:') ? '{}' : get(k));
  const auto = await call(env, 'POST', '/api/cron/run?job=auto');
  assert.equal(auto.status, 200);
  assert.equal((await auto.json()).ok, true);
  assert.equal((await call(env, 'POST', '/api/cron/run?job=weekly')).status, 401);
  assert.equal((await call(env, 'POST', '/api/cron/run?job=weekly', null, {}, { 'X-Cron-Key': 'cron' })).status, 200);
  assert.equal((await call(env, 'POST', '/api/machine/clients', null, { secret: 'wrong' })).status, 401);
  assert.equal((await call(env, 'POST', '/api/machine/clients', b64(session()), {})).status, 401);
  assert.equal((await call(env, 'GET', '/api/health')).status, 200);
});

test('scheduled report runs headless from the stored credential, with a renewed token', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T13:50:00Z') }); // a Monday, 08:50 New York
  const env = makeEnv({ RESEND_API_KEY: 'k' }, { xero_service_token: serviceToken({ expiresAt: 1 }) });
  const sent = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url || input);
    if (url.includes('api.resend.com')) { sent.push(JSON.parse(init.body)); return Response.json({ id: 'e1' }); }
    if (url.includes('/connect/token')) return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 1800 });
    return Response.json({ Invoices: [], Payments: [] });
  };
  const r = await (await call(env, 'POST', '/api/cron/run?job=auto')).json();
  assert.equal(r.results.find((x) => x.job === 'weekly').status, 'sent', JSON.stringify(r));
  assert.equal(sent.length, 1);
  const stored = JSON.parse(env.GOALS_KV.m.get('xero_service_token'));
  assert.equal(stored.refreshToken, 'new-refresh');
  assert.equal(stored.tenantId, OWNER);
});
