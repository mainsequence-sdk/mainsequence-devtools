const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createDevTools, createNodeHost, sessionAccount } = require('../dist/index.js');
const { MachineSessionService } = require('../dist/shared/session.js');
const { saveSession, readSession, SESSION_SERVICE, clearSession } = require('../dist/shared/machineSession.js');
const { memoryStore, fixtureBackend, browserHost } = require('./helpers.cjs');

test('standalone browser login uses the existing PKCE contract, verifies persistence and hides secrets', async t => {
  const { backend, calls } = await fixtureBackend(t);
  const store = memoryStore();
  let authorization;
  const tooling = createDevTools({ host: browserHost(async authorize => {
    authorization = authorize;
    assert.equal(authorize.pathname, '/auth/cli/authorize/');
    assert.equal(authorize.searchParams.get('client_id'), 'mainsequence-cli');
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    const wrong = new URL(authorize.searchParams.get('redirect_uri'));
    wrong.searchParams.set('state', 'wrong'); wrong.searchParams.set('code', 'bad');
    assert.equal((await fetch(wrong)).status, 400, 'wrong state does not consume the valid callback');
  }), env: {}, store });
  const login = await tooling.dispatch({ action: 'login', backend });
  assert.equal(login.status, 'success');
  assert.equal(login.data.username, 'Zoë');
  const exchange = calls.find(call => call.path === '/auth/cli/token/');
  assert.equal(crypto.createHash('sha256').update(exchange.body.code_verifier).digest('base64url'), authorization.searchParams.get('code_challenge'));
  const record = store.records.get(SESSION_SERVICE + '\n' + sessionAccount(backend));
  assert.match(record, /^[\x20-\x7e]+$/);
  assert.equal(JSON.parse(record).v, 1);
  assert.equal(JSON.parse(record).backend, backend);
  assert.equal((await tooling.dispatch({ action: 'auth-status', backend, check: true })).data.checked, true);
  const refresh = await tooling.dispatch({ action: 'refresh-token', backend });
  assert.equal(refresh.status, 'success');
  assert.equal(readSession(store, backend).refresh, 'fixture-refresh-2');
  assert.equal((await tooling.dispatch({ action: 'repositories', backend })).data[0].uid, 'repo-1');
  const logout = await tooling.dispatch({ action: 'logout', backend });
  assert.deepEqual(logout.data, { revoked: true });
  assert.equal(store.records.size, 0);
  for (const result of [login, refresh, logout]) assert.doesNotMatch(JSON.stringify(result), /fixture-access|fixture-refresh|code_verifier|authorization-code/);
});

test('store unavailable and failed persistence never report a successful browser login', async t => {
  const { backend } = await fixtureBackend(t);
  let opened = 0;
  const host = { ...browserHost(), openBrowser: async () => { opened++; return true; } };
  const unavailable = await createDevTools({ host, env: {}, store: null }).dispatch({ action: 'login', backend });
  assert.equal(unavailable.error.code, 'STORE_UNAVAILABLE'); assert.equal(opened, 0);
  const store = memoryStore(); store.write = () => { throw new Error('fixture-secret'); };
  const failure = await createDevTools({ host: browserHost(), env: {}, store }).dispatch({ action: 'login', backend });
  assert.equal(failure.error.code, 'PERSISTENCE_FAILED'); assert.doesNotMatch(JSON.stringify(failure), /fixture-secret|fixture-refresh|fixture-access/);
});

test('renewal rereads a session written by another SDK and deduplicates concurrent renewal', async t => {
  const { backend, calls } = await fixtureBackend(t);
  const store = memoryStore(); saveSession(store, backend, { username: 'shared', access: 'stale', refresh: 'initial' });
  const service = new MachineSessionService(createNodeHost(), { env: {}, store });
  await service.status(backend);
  saveSession(store, backend, { username: 'shared', access: 'newer', refresh: 'externally-rotated' });
  await Promise.all([service.refresh(backend), service.refresh(backend), service.refresh(backend)]);
  const renewals = calls.filter(call => call.path.includes('/refresh/'));
  assert.equal(renewals.length, 1); assert.equal(renewals[0].body.refresh, 'externally-rotated');
  assert.equal(readSession(store, backend).username, 'shared');
});

test('401 rereads a newer machine access token and does not unnecessarily renew', async t => {
  const fixture = await fixtureBackend(t);
  const store = memoryStore(); saveSession(store, fixture.backend, { username: '', access: 'stale', refresh: 'r' });
  let first = true;
  const fetchImpl = async (url, init) => {
    const response = await fetch(url, init);
    if (first && response.status === 401) { first = false; saveSession(store, fixture.backend, { username: '', access: 'fixture-access-1', refresh: 'new-r' }); }
    return response;
  };
  const result = await createDevTools({ host: createNodeHost(), env: {}, store, fetch: fetchImpl }).dispatch({ action: 'repositories', backend: fixture.backend });
  assert.equal(result.status, 'success'); assert.equal(fixture.calls.filter(call => call.path.includes('/refresh/')).length, 0);
});

test('explicit environment rejection stays on that identity and mismatched backends fail', async t => {
  const { backend, calls } = await fixtureBackend(t);
  const store = memoryStore(); saveSession(store, backend, { username: 'machine-user', access: 'fixture-access-1', refresh: 'saved-refresh' });
  const env = { MAINSEQUENCE_ENDPOINT: backend, MAINSEQUENCE_ACCESS_TOKEN: 'rejected-process-token' };
  const tooling = createDevTools({ host: createNodeHost(), env, store });
  const failure = await tooling.dispatch({ action: 'repositories', backend });
  assert.equal(failure.error.code, 'AUTH_REJECTED'); assert.equal(calls.length, 1);
  assert.match(failure.error.message, /credentials set in this process's environment \(MAINSEQUENCE_ACCESS_TOKEN \/ MAINSEQUENCE_REFRESH_TOKEN\)/);
  assert.match(failure.error.message, /Start the process without them to use the saved session/);
  assert.doesNotMatch(failure.error.message, /rejected-process-token/);
  const mismatch = await tooling.dispatch({ action: 'auth-status', backend: 'https://another.example' });
  assert.equal(mismatch.error.code, 'BACKEND_MISMATCH');
  assert.equal(readSession(store, backend).refresh, 'saved-refresh');
});

test('an unreachable backend preserves the session and is distinct from rejected auth', async () => {
  const backend = 'https://fixture.example', store = memoryStore();
  saveSession(store, backend, { username: 'saved', access: 'a', refresh: 'r' });
  const tooling = createDevTools({ host: createNodeHost(), env: {}, store, fetch: async () => { throw new Error('secret network error'); } });
  const result = await tooling.dispatch({ action: 'auth-status', backend, check: true });
  assert.equal(result.error.code, 'BACKEND_UNREACHABLE'); assert.equal(readSession(store, backend).access, 'a');
  assert.doesNotMatch(JSON.stringify(result), /secret network/);
});

test('login cancellation and timeout close the callback server without persisting a session', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController(), store = memoryStore();
    let redirect;
    const tooling = createDevTools({ host: { ...createNodeHost(), async openBrowser(url) { redirect = new URL(url).searchParams.get('redirect_uri'); if (cancel) controller.abort(); return true; } }, env: {}, store, signal: controller.signal, loginTimeoutMs: 30 });
    const result = await tooling.dispatch({ action: 'login', backend: 'https://fixture.example' });
    assert.equal(result.error.code, cancel ? 'CANCELLED' : 'LOGIN_TIMEOUT'); assert.equal(store.records.size, 0);
    await assert.rejects(fetch(redirect));
  }
});

test('backend record identity is exact; refresh-only records work and logout removes the legacy unscoped entry like the CLIs', async t => {
  const { backend } = await fixtureBackend(t), store = memoryStore();
  saveSession(store, backend, { username: 'refresh-only', access: '', refresh: 'fixture-refresh-1' });
  const result = await createDevTools({ host: createNodeHost(), store, env: {} }).dispatch({ action: 'auth-status', backend, check: true });
  assert.equal(result.status, 'success'); assert.equal(readSession(store, backend).access, 'fixture-access-2');
  store.write(SESSION_SERVICE, 'default', JSON.stringify({ v: 1, backend: 'https://other.example', access: 'other', refresh: 'other-r' }));
  clearSession(store, backend);
  // The Python and Command Center CLIs remove the unscoped entry of old versions unread; so does this.
  assert.equal(readSession(store, 'https://other.example'), null);
  assert.notEqual(sessionAccount('https://HOST.example:443/path'), sessionAccount('https://host.example/path'));
});

test('checked status without a session fails; unchecked status reports safe storage capability', async () => {
  const tooling = createDevTools({ host: createNodeHost(), env: {}, store: null });
  const status = await tooling.dispatch({ action: 'auth-status', backend: 'https://fixture.example' });
  assert.equal(status.data.persistence, 'unavailable'); assert.equal(status.data.authenticated, false);
  assert.equal((await tooling.dispatch({ action: 'auth-status', backend: 'https://fixture.example', check: true })).error.code, 'NOT_AUTHENTICATED');
});

test('login obtains a missing username from the existing profile endpoint', async t => {
  const { backend } = await fixtureBackend(t), store = memoryStore();
  const fetchImpl = async (url, init) => {
    const response = await fetch(url, init);
    if (new URL(url).pathname === '/auth/cli/token/') {
      const pair = await response.json(); delete pair.username; return new Response(JSON.stringify(pair));
    }
    return response;
  };
  const result = await createDevTools({ host: browserHost(), env: {}, store, fetch: fetchImpl }).dispatch({ action: 'login', backend });
  assert.equal(result.status, 'success'); assert.equal(result.data.username, 'Zoë'); assert.equal(readSession(store, backend).username, 'Zoë');
});

const jwtPart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
/** An unsigned token carrying only `exp`, seconds from now; the client reads the claim, never the signature. */
const tokenEnding = seconds => `${jwtPart({ alg: 'none' })}.${jwtPart({ exp: Math.floor(Date.now() / 1000) + seconds })}.signature`;

test('an ended saved session is signed out without contacting the backend, and is kept for the sign-in', async t => {
  const { backend, calls } = await fixtureBackend(t);
  const endedRefresh = tokenEnding(-3600);
  const store = memoryStore(); saveSession(store, backend, { username: 'shared', access: tokenEnding(-3000), refresh: endedRefresh });
  const tooling = createDevTools({ host: createNodeHost(), env: {}, store });
  const status = await tooling.dispatch({ action: 'auth-status', backend });
  assert.equal(status.status, 'success'); assert.equal(status.data.authenticated, false); assert.equal(status.data.username, 'shared');
  assert.equal(Date.parse(status.data.sessionEndsAt), (Math.floor(Date.now() / 1000) - 3600) * 1000);
  assert.match(status.summary, /^The saved session ended on \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\. Sign in again\.$/);
  const ended = new RegExp(`^The saved session for ${backend.replace(/[.]/g, '\\.')} ended on \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC\\. Sign in again\\.$`);
  const checked = await tooling.dispatch({ action: 'auth-status', backend, check: true });
  assert.equal(checked.error.code, 'NOT_AUTHENTICATED'); assert.match(checked.error.message, ended);
  for (const action of ['repositories', 'refresh-token']) {
    const result = await tooling.dispatch({ action, backend });
    assert.equal(result.error.code, 'AUTH_REJECTED'); assert.match(result.error.message, ended);
  }
  // An access token still inside its five minutes does not outlive the login it belongs to.
  saveSession(store, backend, { username: 'shared', access: tokenEnding(240), refresh: endedRefresh });
  assert.equal((await tooling.dispatch({ action: 'auth-status', backend })).data.authenticated, false);
  assert.equal((await tooling.dispatch({ action: 'repositories', backend })).error.code, 'AUTH_REJECTED');
  assert.equal(calls.length, 0);
  assert.equal(readSession(store, backend).refresh, endedRefresh);
});

test('a live session names when it ends; a revoked one is refused by the backend and says so', async t => {
  const { backend, calls } = await fixtureBackend(t);
  const refresh = tokenEnding(4 * 86400), store = memoryStore();
  saveSession(store, backend, { username: 'shared', access: 'stale-access', refresh });
  const status = await createDevTools({ host: createNodeHost(), env: {}, store }).dispatch({ action: 'auth-status', backend });
  assert.equal(status.data.authenticated, true);
  assert.equal(Date.parse(status.data.sessionEndsAt), (Math.floor(Date.now() / 1000) + 4 * 86400) * 1000);
  assert.match(status.summary, /^The selected session is usable until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.$/);
  const fetchImpl = async (url, init) => String(url).endsWith('/auth/jwt-token/token/refresh/')
    ? new Response(JSON.stringify({ detail: 'Token is blacklisted' }), { status: 401 })
    : fetch(url, init);
  const result = await createDevTools({ host: createNodeHost(), env: {}, store, fetch: fetchImpl }).dispatch({ action: 'repositories', backend });
  assert.equal(result.error.code, 'AUTH_REJECTED');
  assert.match(result.error.message, /^The backend refused the saved session for http:\/\/127\.0\.0\.1:\d+: it was revoked or belongs to another backend\. Sign in again\.$/);
  assert.equal(readSession(store, backend).refresh, refresh); assert.equal(calls.length, 1);
});

test('403 is a missing permission: no renewal, no retry and no sign-in prompt', async t => {
  const { backend, calls } = await fixtureBackend(t);
  const store = memoryStore(); saveSession(store, backend, { username: 'shared', access: 'fixture-access-1', refresh: 'fixture-refresh-1' });
  const fetchImpl = async (url, init) => new URL(url).pathname === '/api/v1/code-repositories/'
    ? (calls.push({ path: '/api/v1/code-repositories/' }), new Response(JSON.stringify({ detail: 'You do not have permission to perform this action.' }), { status: 403 }))
    : fetch(url, init);
  const result = await createDevTools({ host: createNodeHost(), env: {}, store, fetch: fetchImpl }).dispatch({ action: 'repositories', backend });
  assert.equal(result.error.code, 'FORBIDDEN');
  assert.match(result.error.message, /^You do not have permission to perform this action\. The backend http:\/\/127\.0\.0\.1:\d+ answered HTTP 403 for GET \/api\/v1\/code-repositories\/\.$/, 'the backend\'s own reason');
  assert.deepEqual(calls.map(call => call.path), ['/api/v1/code-repositories/']);
  assert.equal(readSession(store, backend).access, 'fixture-access-1');
  const { readMcpResponse } = require('../dist/shared/mcpTransport.js');
  for (const [status, code] of [[401, 'AUTH_REJECTED'], [403, 'FORBIDDEN'], [500, 'API_ERROR']]) {
    await assert.rejects(readMcpResponse(new Response('{}', { status }), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'project MCP https://crm.example'), error => error.code === code);
  }
});

test('backend errors show the backend\'s own title, detail and code, not only the status', async t => {
  const { backend } = await fixtureBackend(t);
  const store = memoryStore(); saveSession(store, backend, { username: 'shared', access: 'fixture-access-1', refresh: 'fixture-refresh-1' });
  const problem = { code: 'cloud_tenancy_required', title: 'Cloud tenancy required', detail: 'No cloud tenancy is assigned to this organization.' };
  const answer = (status, body, type = 'application/json') => async (url, init) => new URL(url).pathname.startsWith('/api/v1/organization-environments/')
    ? new Response(body, { status, headers: { 'content-type': type } }) : fetch(url, init);
  const environments = async fetchImpl => (await createDevTools({ host: createNodeHost(), env: {}, store, fetch: fetchImpl }).dispatch({ action: 'organization-environments', backend })).error;
  const refused = await environments(answer(409, JSON.stringify(problem), 'application/problem+json'));
  assert.equal(refused.code, 'API_ERROR');
  assert.equal(refused.message, `Cloud tenancy required: No cloud tenancy is assigned to this organization. The backend ${backend} returned HTTP 409 (cloud_tenancy_required) for GET /api/v1/organization-environments/?limit=100&offset=0.`);
  // A lone detail, field errors, and a body with no reason in it.
  assert.equal((await environments(answer(400, JSON.stringify({ detail: 'Bad page' })))).message, `Bad page. The backend ${backend} returned HTTP 400 for GET /api/v1/organization-environments/?limit=100&offset=0.`);
  assert.equal((await environments(answer(400, JSON.stringify({ limit: ['Ensure this value is less than or equal to 50.'], non_field_errors: ['Pick one.'] })))).message,
    `limit: Ensure this value is less than or equal to 50. Pick one. The backend ${backend} returned HTTP 400 for GET /api/v1/organization-environments/?limit=100&offset=0.`);
  for (const [body, type] of [['<html><body>Bad gateway</body></html>', 'text/html'], ['{not json', 'application/json'], ['', 'application/json'], [JSON.stringify({ status: 502 }), 'application/json']]) {
    assert.equal((await environments(answer(502, body, type))).message, `The backend ${backend} returned HTTP 502 for GET /api/v1/organization-environments/?limit=100&offset=0.`, body);
  }
  // Control characters are dropped and long reasons are bounded.
  const long = (await environments(answer(409, JSON.stringify({ title: 'Held\u0007', detail: 'x'.repeat(5000) })))).message;
  assert.ok(long.startsWith('Held: ' + 'x'.repeat(1000) + '. The backend '), long.slice(0, 40));
  // A project or platform MCP endpoint's error response says why too.
  const { readMcpResponse } = require('../dist/shared/mcpTransport.js');
  await assert.rejects(readMcpResponse(new Response(JSON.stringify(problem), { status: 409, headers: { 'content-type': 'application/json' } }), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'platform MCP https://api.example'),
    error => error.code === 'API_ERROR' && error.message === 'Cloud tenancy required: No cloud tenancy is assigned to this organization. The platform MCP https://api.example returned HTTP 409 (cloud_tenancy_required) for tools/list.');
});

test('a failed platform tool result shows the backend\'s reason from its body or text', () => {
  const { toolProblem } = require('../dist/shared/mcpTransport.js');
  const problem = { code: 'cloud_tenancy_required', title: 'Cloud tenancy required', detail: 'No cloud tenancy is assigned to this organization.' };
  const text = 'Cloud tenancy required: No cloud tenancy is assigned to this organization.';
  assert.deepEqual(toolProblem({ isError: true, content: [], structuredContent: { status: 409, body: problem } }), { text, code: 'cloud_tenancy_required' });
  assert.deepEqual(toolProblem({ isError: true, content: [{ type: 'text', text: JSON.stringify(problem) }] }), { text, code: 'cloud_tenancy_required' });
  assert.deepEqual(toolProblem({ isError: true, content: [{ type: 'text', text: 'Agent is paused' }] }), { text: 'Agent is paused.', code: '' });
  assert.deepEqual(toolProblem({ isError: true, content: [], structuredContent: { body: { code: 'agent_paused' } } }), { text: '', code: 'agent_paused' });
  assert.deepEqual(toolProblem({ isError: true, content: [{ type: 'text', text: '{"status":500}' }] }), { text: '', code: '' });
});

test('per-request timeout accommodates the advertised agent deadline and rejects values beyond the cap before HTTP', async t => {
  const { backend, calls } = await fixtureBackend(t);
  const store = memoryStore(); saveSession(store, backend, {username:'fixture',access:'fixture-access-1',refresh:'fixture-refresh-1'});
  const service = new MachineSessionService(createNodeHost(), {env:{},store});
  await service.request(backend, 'GET', '/api/v1/code-repositories/', undefined, true, {timeoutMs:145000});
  const count = calls.length;
  for (const timeoutMs of [0,-1,NaN,Infinity,300001]) {
    await assert.rejects(service.request(backend, 'GET', '/api/v1/code-repositories/', undefined, true, {timeoutMs}), error => error.code === 'INVALID_REQUEST');
  }
  assert.equal(calls.length, count);
});

test('a write that succeeds with an empty body is a success, and an unreadable reply is still an error', async () => {
  const backend = 'https://fixture.example';
  const reply = (body, status = 200) => new MachineSessionService(createNodeHost(), {
    env: { MAINSEQUENCE_ENDPOINT: backend, MAINSEQUENCE_ACCESS_TOKEN: 'fixture-process-access' }, store: null,
    fetch: async () => new Response(body, { status }),
  });
  for (const [body, status] of [[null, 200], ['', 201], ['\n', 200], [null, 204]]) {
    assert.equal(await reply(body, status).request(backend, 'POST', '/api/v1/fixture/', {}), undefined);
  }
  assert.deepEqual(await reply('{"uid":"one"}').request(backend, 'POST', '/api/v1/fixture/', {}), { uid: 'one' });
  const unreadable = { code: 'API_ERROR', message: 'The backend returned an invalid JSON response.' };
  await assert.rejects(reply('<html></html>').request(backend, 'POST', '/api/v1/fixture/', {}), unreadable);
  await assert.rejects(reply(null).request(backend, 'GET', '/api/v1/fixture/'), unreadable);
});
