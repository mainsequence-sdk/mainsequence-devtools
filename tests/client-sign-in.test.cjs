const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDevTools, createNodeHost } = require('../dist/index.js');
const { saveSession, readSession } = require('../dist/shared/machineSession.js');
const { recordClientSignIn, signedInClients } = require('../dist/shared/clientSignIns.js');
const { memoryStore, fixtureBackend, browserHost } = require('./helpers.cjs');

const PLUGIN = 'mainsequence-claude-desktop-plugin';
async function signInsFile(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ms client sign-ins '));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'client-sign-ins.json');
}

test('a host client id is sent in the authorize URL and in the token exchange', async t => {
  const { backend, calls } = await fixtureBackend(t);
  let authorize;
  const tooling = createDevTools({ host: browserHost(async url => { authorize = url; }), env: {}, store: memoryStore(),
    clientId: 'mainsequence-codex-plugin', clientSignInsPath: await signInsFile(t) });
  assert.equal((await tooling.dispatch({ action: 'login', backend })).status, 'success');
  assert.equal(authorize.searchParams.get('client_id'), 'mainsequence-codex-plugin');
  assert.equal(calls.find(call => call.path === '/auth/cli/token/').body.client_id, 'mainsequence-codex-plugin');
});

test('an invalid client id is refused before the browser opens', async t => {
  const { backend, calls } = await fixtureBackend(t);
  let opened = 0;
  const host = { ...createNodeHost(), openBrowser: async () => { opened++; return true; } };
  const result = await createDevTools({ host, env: {}, store: memoryStore(), clientId: 'Not A Client' }).dispatch({ action: 'login', backend });
  assert.equal(result.error.code, 'INVALID_REQUEST');
  assert.equal(opened, 0); assert.equal(calls.length, 0);
});

test('a tool with its own client id signs in once on a machine another tool signed in, and not again', async t => {
  const { backend, calls, accept } = await fixtureBackend(t);
  const store = memoryStore(), file = await signInsFile(t);
  accept('other-tool-access');
  saveSession(store, backend, { username: 'Zoë', access: 'other-tool-access', refresh: 'other-tool-refresh' });
  const locked = [];
  const options = { env: {}, store, clientId: PLUGIN, clientSignInsPath: file, sessionLock: async (key, run) => { locked.push(key); return run(); } };
  const plugin = createDevTools({ host: browserHost(), ...options });
  const cli = createDevTools({ host: createNodeHost(), env: {}, store });

  const status = await plugin.dispatch({ action: 'auth-status', backend });
  assert.equal(status.data.authenticated, false); assert.equal(status.data.clientSignInRequired, true); assert.equal(status.data.username, 'Zoë');
  assert.match(status.summary, /^This tool has not signed in yet\. Sign in once from it;/);
  const pending = new RegExp(`^This tool has not signed in to ${backend.replace(/[.]/g, '\\.')} yet\\. Sign in once from it;`);
  for (const request of [{ action: 'auth-status', backend, check: true }, { action: 'repositories', backend }, { action: 'refresh-token', backend }]) {
    const refused = await plugin.dispatch(request);
    assert.equal(refused.error.code, 'NOT_AUTHENTICATED', request.action); assert.match(refused.error.message, pending);
  }
  assert.equal(calls.length, 0, 'nothing is sent with a session the tool has not signed in with');
  // The tool that signed in keeps working, and running tools keep working once the session is replaced.
  assert.equal((await cli.dispatch({ action: 'repositories', backend })).status, 'success');

  accept('fixture-access-1');
  const login = await plugin.dispatch({ action: 'login', backend });
  assert.equal(login.status, 'success');
  assert.equal(calls.find(call => call.path === '/auth/cli/token/').body.client_id, PLUGIN);
  assert.deepEqual(calls.filter(call => call.path === '/auth/cli/revoke/').map(call => call.body), [{ refresh: 'other-tool-refresh' }], 'the replaced session is signed out');
  assert.deepEqual(locked, [backend], 'the replacement is saved under the session lease');
  assert.equal(readSession(store, backend).refresh, 'fixture-refresh-1');
  assert.equal((await cli.dispatch({ action: 'repositories', backend })).status, 'success');
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { v: 1, backends: { [backend]: { username: 'Zoë', clients: [PLUGIN] } } });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  // A later run of the same tool uses the shared session without asking.
  const later = createDevTools({ host: createNodeHost(), ...options });
  const signedIn = await later.dispatch({ action: 'auth-status', backend });
  assert.equal(signedIn.data.authenticated, true); assert.equal(signedIn.data.clientSignInRequired, undefined);
  assert.equal((await later.dispatch({ action: 'repositories', backend })).status, 'success');
  // A renewal by any tool keeps the record: it belongs to the person, not to one token pair.
  assert.equal((await cli.dispatch({ action: 'refresh-token', backend })).status, 'success');
  assert.equal((await later.dispatch({ action: 'auth-status', backend })).data.authenticated, true);
  // Another tool with its own client id still signs in once itself.
  const codex = createDevTools({ host: createNodeHost(), env: {}, store, clientId: 'mainsequence-codex-plugin', clientSignInsPath: file });
  assert.equal((await codex.dispatch({ action: 'auth-status', backend })).data.clientSignInRequired, true);
});

test('a sign-in by another person starts the list again', async t => {
  const file = await signInsFile(t), backend = 'https://fixture.example';
  await recordClientSignIn(file, backend, 'Zoë', 'mainsequence-codex-plugin');
  await recordClientSignIn(file, backend, 'Zoë', PLUGIN);
  await recordClientSignIn(file, 'https://other.example', 'Zoë', PLUGIN);
  assert.deepEqual(await signedInClients(file, backend, 'Zoë'), ['mainsequence-codex-plugin', PLUGIN]);
  assert.deepEqual(await signedInClients(file, backend, 'Ana'), []);
  await recordClientSignIn(file, backend, 'Ana', PLUGIN);
  assert.deepEqual(await signedInClients(file, backend, 'Ana'), [PLUGIN]);
  assert.deepEqual(await signedInClients(file, backend, 'Zoë'), []);
  assert.deepEqual(await signedInClients(file, 'https://other.example', 'Zoë'), [PLUGIN], 'other backends keep their list');

  const store = memoryStore();
  saveSession(store, backend, { username: 'Zoë', access: 'fixture-access', refresh: 'fixture-refresh' });
  const status = await createDevTools({ host: createNodeHost(), env: {}, store, clientId: PLUGIN, clientSignInsPath: file }).dispatch({ action: 'auth-status', backend });
  assert.equal(status.data.clientSignInRequired, true, 'Zoë signed in again after Ana, from another tool');
});

test('an unreadable record asks again, and one that cannot be saved does not fail the sign-in', async t => {
  const { backend } = await fixtureBackend(t);
  const directory = path.dirname(await signInsFile(t));
  const corrupt = path.join(directory, 'corrupt.json');
  await fs.writeFile(corrupt, '{not json');
  const store = memoryStore();
  saveSession(store, backend, { username: 'Zoë', access: 'fixture-access-1', refresh: 'other-tool-refresh' });
  assert.equal((await createDevTools({ host: createNodeHost(), env: {}, store, clientId: PLUGIN, clientSignInsPath: corrupt }).dispatch({ action: 'auth-status', backend })).data.clientSignInRequired, true);

  const blocked = path.join(directory, 'a-file', 'client-sign-ins.json');
  await fs.writeFile(path.dirname(blocked), '');
  const options = { env: {}, store, clientId: PLUGIN, clientSignInsPath: blocked };
  const plugin = createDevTools({ host: browserHost(), ...options });
  assert.equal((await plugin.dispatch({ action: 'login', backend })).status, 'success');
  assert.equal((await plugin.dispatch({ action: 'auth-status', backend })).data.authenticated, true, 'this process remembers its sign-in');
  assert.equal((await createDevTools({ host: createNodeHost(), ...options }).dispatch({ action: 'auth-status', backend })).data.clientSignInRequired, true, 'a later run asks once more');
});

test('process credentials and the default client id are never held back', async t => {
  const { backend } = await fixtureBackend(t);
  const file = await signInsFile(t), store = memoryStore();
  saveSession(store, backend, { username: 'Zoë', access: 'fixture-access-1', refresh: 'other-tool-refresh' });
  assert.equal((await createDevTools({ host: createNodeHost(), env: {}, store, clientSignInsPath: file }).dispatch({ action: 'repositories', backend })).status, 'success');
  const env = { MAINSEQUENCE_ENDPOINT: backend, MAINSEQUENCE_ACCESS_TOKEN: 'fixture-access-1' };
  const explicit = createDevTools({ host: createNodeHost(), env, store, clientId: PLUGIN, clientSignInsPath: file });
  assert.equal((await explicit.dispatch({ action: 'auth-status', backend })).data.authenticated, true);
  assert.equal((await explicit.dispatch({ action: 'repositories', backend })).status, 'success');
  await assert.rejects(fs.access(file), 'nothing was recorded');
});
