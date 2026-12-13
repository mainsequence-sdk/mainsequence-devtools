const assert = require('node:assert/strict');
const test = require('node:test');

const {
  clearSession,
  CredentialStoreError,
  ForeignEntryError,
  openCredentialStore,
  readSession,
  saveSession,
  SESSION_SERVICE,
  sessionAccount
} = require('../dist/shared/machineSession.js');

const BACKEND = 'https://platform.example';
const MARK = 'MainSequenceCLI.session.v1';

/** Apple's `security` program, as far as the extension uses it. `ours` entries carry the mark. */
function fakeSecurity() {
  const entries = new Map();
  const commands = [];
  const key = (service, account) => `${service}\n${account}`;
  const option = (args, name) => args[args.indexOf(name) + 1];
  const notFound = { status: 44, stdout: '', stderr: 'security: The specified item could not be found in the keychain.\n' };

  function run(program, args, options) {
    assert.equal(program, '/usr/bin/security');
    if (args[0] === '-i') {
      const match = /^add-generic-password -U -s (\S+) -a (\S+) -j (\S+) -X ([0-9a-f]+)\n$/.exec(options.input);
      assert.ok(match, 'the secret goes to security on standard input, as one line');
      commands.push(`write ${match[2]}`);
      entries.set(key(match[1], match[2]), { secret: Buffer.from(match[4], 'hex').toString('utf8'), comment: match[3] });
      return { status: 0, stdout: '', stderr: '' };
    }
    const entry = entries.get(key(option(args, '-s'), option(args, '-a')));
    if (args[0] === 'delete-generic-password') {
      commands.push(`delete ${option(args, '-a')}`);
      if (!entry) return notFound;
      entries.delete(key(option(args, '-s'), option(args, '-a')));
      return { status: 0, stdout: '', stderr: '' };
    }
    assert.equal(args[0], 'find-generic-password');
    if (args.includes('-w')) {
      commands.push(`read-secret ${option(args, '-a')}`);
      return entry ? { status: 0, stdout: `${entry.secret}\n`, stderr: '' } : notFound;
    }
    commands.push(`inspect ${option(args, '-a')}`);
    if (!entry) return notFound;
    const comment = entry.comment ? `"${entry.comment}"` : '<NULL>';
    return {
      status: 0,
      stdout: `class: "genp"\nattributes:\n    "acct"<blob>="${option(args, '-a')}"\n    "icmt"<blob>=${comment}\n`,
      stderr: ''
    };
  }

  return {
    entries,
    commands,
    put(account, secret, { ours = true } = {}) {
      entries.set(key(SESSION_SERVICE, account), { secret, comment: ours ? MARK : null });
    },
    store: openCredentialStore({ platform: 'darwin', run, isExecutable: () => true })
  };
}

/** `secret-tool`, as far as the extension uses it. */
function fakeSecretTool({ unavailable = false } = {}) {
  const items = [];
  const calls = [];
  const attributesOf = (args) => {
    const attributes = {};
    for (let index = 0; index < args.length; index += 2) attributes[args[index]] = args[index + 1];
    return attributes;
  };
  const matches = (item, wanted) => Object.entries(wanted).every(([name, value]) => item.attributes[name] === value);

  function run(program, args, options) {
    assert.equal(program, '/usr/bin/secret-tool');
    calls.push({ args, input: options.input });
    if (unavailable) return { status: 1, stdout: '', stderr: 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY\n' };
    if (args[0] === 'lookup') {
      const item = items.find(candidate => matches(candidate, attributesOf(args.slice(1))));
      return item ? { status: 0, stdout: item.secret, stderr: '' } : { status: 1, stdout: '', stderr: '' };
    }
    if (args[0] === 'store') {
      const attributes = attributesOf(args.slice(2));
      const existing = items.find(candidate => JSON.stringify(candidate.attributes) === JSON.stringify(attributes));
      if (existing) existing.secret = options.input;
      else items.push({ label: args[1], attributes, secret: options.input });
      return { status: 0, stdout: '', stderr: '' };
    }
    const before = items.length;
    const wanted = attributesOf(args.slice(1));
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (matches(items[index], wanted)) items.splice(index, 1);
    }
    return { status: before === items.length ? 1 : 0, stdout: '', stderr: '' };
  }

  return {
    items,
    calls,
    store: openCredentialStore({
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/usr/bin' },
      run,
      isExecutable: candidate => candidate === '/usr/bin/secret-tool'
    })
  };
}

test('the session entry of a backend has the name the CLIs give it', () => {
  // The first 16 hexadecimal digits of SHA-256 of the backend URL, as the Python CLI computes them.
  assert.equal(SESSION_SERVICE, 'MainSequenceCLI.auth');
  assert.equal(sessionAccount('https://api.main-sequence.app/'), 'default.7f0feafc6447d21a');
  assert.equal(sessionAccount('http://127.0.0.1:8000'), 'default.63767aa5615dabad');
  assert.equal(sessionAccount('127.0.0.1:8000'), 'default.63767aa5615dabad');
});

test('no store is opened where the extension can reach none', () => {
  assert.equal(openCredentialStore({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, isExecutable: () => false }), null);
  assert.equal(openCredentialStore({ platform: 'freebsd', env: { PATH: '/usr/bin' }, isExecutable: () => true }), null);
  assert.equal(openCredentialStore({ platform: 'linux', env: { PATH: '/usr/bin' }, isExecutable: () => false }), null);
  assert.equal(openCredentialStore({ platform: 'darwin', isExecutable: () => false }), null);
});

test('macOS: a session is saved as the record the CLIs read, and read after its attributes alone', () => {
  const security = fakeSecurity();
  const account = sessionAccount(BACKEND);

  saveSession(security.store, `${BACKEND}/`, { username: 'Zoë', access: 'access-1', refresh: 'refresh-1' });
  const entry = security.entries.get(`${SESSION_SERVICE}\n${account}`);
  assert.equal(entry.comment, MARK);
  assert.match(entry.secret, /^[\x20-\x7e]+$/);
  assert.deepEqual(JSON.parse(entry.secret), {
    v: 1,
    backend: BACKEND,
    username: 'Zoë',
    access: 'access-1',
    refresh: 'refresh-1'
  });

  security.commands.length = 0;
  assert.deepEqual(readSession(security.store, BACKEND), { username: 'Zoë', access: 'access-1', refresh: 'refresh-1' });
  assert.deepEqual(security.commands, [`inspect ${account}`, `read-secret ${account}`]);
});

test('macOS: the secret of an entry another program wrote is never asked for', () => {
  const security = fakeSecurity();
  const account = sessionAccount(BACKEND);
  security.put(account, JSON.stringify({ v: 1, backend: BACKEND, access: 'a', refresh: 'r' }), { ours: false });

  // Asking would show the consent dialog, in every process that starts.
  assert.throws(() => readSession(security.store, BACKEND), ForeignEntryError);
  assert.deepEqual(security.commands, [`inspect ${account}`]);

  // A login replaces it: deleting needs no consent.
  security.commands.length = 0;
  saveSession(security.store, BACKEND, { username: 'ada', access: 'b', refresh: 'r' });
  assert.deepEqual(security.commands, [`delete ${account}`, `write ${account}`]);
  assert.equal(readSession(security.store, BACKEND).access, 'b');
});

test('macOS: an entry this process read is updated in place', () => {
  const security = fakeSecurity();
  const account = sessionAccount(BACKEND);
  security.put(account, JSON.stringify({ v: 1, backend: BACKEND, username: 'ada', access: 'a', refresh: 'r' }));

  readSession(security.store, BACKEND);
  security.commands.length = 0;
  saveSession(security.store, BACKEND, { username: 'ada', access: 'b', refresh: 'r' });

  // No delete: another process never finds the session missing while it is renewed.
  assert.deepEqual(security.commands, [`write ${account}`]);
});

test('macOS: logout removes both account names without reading them, and a record too long is refused', () => {
  const security = fakeSecurity();
  const account = sessionAccount(BACKEND);
  security.put(account, '{}');
  security.put('default', JSON.stringify({ access: 'legacy', refresh: 'r' }));
  assert.equal(clearSession(security.store, BACKEND), true);
  assert.deepEqual(security.commands, [`delete ${account}`, 'delete default']);
  assert.equal(clearSession(security.store, BACKEND), false);

  assert.throws(
    () => saveSession(security.store, BACKEND, { username: '', access: 'a'.repeat(2000), refresh: 'r' }),
    error => error instanceof CredentialStoreError && /too long/.test(error.message)
  );
});

test('macOS: logout succeeds when the legacy entry was written by another program', () => {
  const security = fakeSecurity();
  const account = sessionAccount(BACKEND);
  security.put(account, JSON.stringify({ v: 1, backend: BACKEND, access: 'a', refresh: 'r' }));
  security.put('default', JSON.stringify({ access: 'foreign', refresh: 'r' }), { ours: false });
  assert.equal(clearSession(security.store, BACKEND), true);
  assert.equal(security.entries.size, 0);
  assert.ok(!security.commands.some(command => command.startsWith('read-secret')), 'no secret is asked for');
});

test('a record is read by its fields whatever its version, like the other readers', () => {
  const security = fakeSecurity();
  security.put(sessionAccount(BACKEND), JSON.stringify({ v: 2, backend: BACKEND, username: 'ada', access: 'a', refresh: 'r' }));
  assert.deepEqual(readSession(security.store, BACKEND), { username: 'ada', access: 'a', refresh: 'r' });
});

test('a record of another backend is not this backend\'s session, and the old unscoped entry is read', () => {
  const security = fakeSecurity();
  const account = sessionAccount(BACKEND);
  security.put(account, JSON.stringify({ v: 1, backend: 'https://other.example', access: 'a', refresh: 'r' }));
  assert.equal(readSession(security.store, BACKEND), null);

  const legacy = fakeSecurity();
  legacy.put('default', JSON.stringify({ username: 'ada', access: 'legacy-access', refresh: 'legacy-refresh' }));
  assert.equal(readSession(legacy.store, BACKEND).refresh, 'legacy-refresh');
});

test('Linux: the session is the one Secret Service item every tool replaces in place', () => {
  const secretTool = fakeSecretTool();
  const account = sessionAccount(BACKEND);

  saveSession(secretTool.store, BACKEND, { username: 'ada', access: 'a', refresh: 'r' });
  saveSession(secretTool.store, BACKEND, { username: 'ada', access: 'b', refresh: 'r' });

  assert.equal(secretTool.items.length, 1);
  assert.deepEqual(secretTool.items[0].attributes, {
    service: SESSION_SERVICE,
    username: account,
    application: 'Python keyring library'
  });
  assert.equal(secretTool.items[0].label, `--label=Password for '${account}' on '${SESSION_SERVICE}'`);
  const stored = secretTool.calls.filter(call => call.args[0] === 'store');
  assert.equal(stored.every(call => !call.args.join(' ').includes('"access"')), true);
  assert.equal(stored[1].input.endsWith('\n'), false);
  assert.equal(readSession(secretTool.store, BACKEND).access, 'b');

  assert.equal(clearSession(secretTool.store, BACKEND), true);
  assert.equal(readSession(secretTool.store, BACKEND), null);
});

test('Linux: a Secret Service that cannot be reached is an error, not a missing session', () => {
  const secretTool = fakeSecretTool({ unavailable: true });
  assert.throws(
    () => readSession(secretTool.store, BACKEND),
    error => error instanceof CredentialStoreError && !(error instanceof ForeignEntryError)
  );
});

/**
 * Windows PowerShell running the store's script against Credential Manager, with the behaviour of
 * the keyring library's WinVaultKeyring that the script copies. Credentials hold UTF-16 secrets.
 */
function fakeCredentialManager({ answer } = {}) {
  const credentials = new Map();
  const calls = [];
  function run(program, args, options) {
    assert.equal(program, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
    assert.match(script, /CredReadW/);
    assert.equal(args.includes('-NoProfile'), true);
    assert.match(script, /Import-Module "\$PSHOME\\Modules\\Microsoft\.PowerShell\.Utility\\/, 'imported by path: finding it takes PowerShell seconds');
    assert.equal(options.timeout, 60_000, 'Windows PowerShell can take more than 10 seconds to start on a cold machine');
    const request = JSON.parse(options.input);
    calls.push(request);
    if (answer) return answer;
    const read = target => credentials.get(target);
    const compound = `${request.account}@${request.service}`;
    const out = {};
    if (request.op === 'read') {
      let found = read(request.service);
      if (!found || found.user !== request.account) found = read(compound);
      if (found) out.secret = Buffer.from(found.blob.toString('utf16le'), 'utf8').toString('base64');
    } else if (request.op === 'write') {
      const existing = read(request.service);
      if (existing) credentials.set(`${existing.user}@${request.service}`, existing);
      credentials.set(request.service, { user: request.account, blob: Buffer.from(Buffer.from(request.secret, 'base64').toString('utf8'), 'utf16le') });
    } else if (request.op === 'remove') {
      out.removed = false;
      for (const target of [request.service, compound]) {
        if (read(target)?.user === request.account) { credentials.delete(target); out.removed = true; }
      }
    }
    return { status: 0, stdout: JSON.stringify(out), stderr: '' };
  }
  return {
    credentials,
    calls,
    store: openCredentialStore({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, run, isExecutable: () => true })
  };
}

test('Windows: sessions are the Credential Manager entries the Python CLI\'s keyring writes', () => {
  const manager = fakeCredentialManager();
  assert.equal(manager.store.name, 'Windows Credential Manager');
  const other = 'https://other.example';
  saveSession(manager.store, BACKEND, { username: 'person@example.com', access: 'a', refresh: 'r' });
  assert.deepEqual([...manager.credentials.keys()], [SESSION_SERVICE]);
  assert.equal(manager.credentials.get(SESSION_SERVICE).user, sessionAccount(BACKEND));
  assert.equal(JSON.parse(manager.credentials.get(SESSION_SERVICE).blob.toString('utf16le')).backend, BACKEND);
  // A second account takes the service's own entry; the first moves to "<account>@<service>".
  saveSession(manager.store, other, { username: 'person@example.com', access: 'b', refresh: 's' });
  assert.equal(manager.credentials.get(SESSION_SERVICE).user, sessionAccount(other));
  assert.equal(manager.credentials.get(`${sessionAccount(BACKEND)}@${SESSION_SERVICE}`).user, sessionAccount(BACKEND));
  assert.equal(readSession(manager.store, BACKEND).access, 'a');
  assert.equal(readSession(manager.store, other).access, 'b');
  assert.equal(clearSession(manager.store, BACKEND), true);
  assert.equal(readSession(manager.store, BACKEND), null);
  assert.equal(readSession(manager.store, other).access, 'b', 'the other backend stays signed in');
  assert.equal(manager.calls.every(call => !('secret' in call) || !Buffer.from(call.secret, 'base64').toString('utf8').includes('\n')), true);
});

test('Windows: an unreachable Credential Manager is an error, and a session too large for it is refused', () => {
  const failing = fakeCredentialManager({ answer: { status: 0, stdout: JSON.stringify({ error: 'Access is denied' }), stderr: '' } });
  assert.throws(() => readSession(failing.store, BACKEND), error => error instanceof CredentialStoreError && /Access is denied/.test(error.message));
  const broken = fakeCredentialManager({ answer: { status: 1, stdout: '', stderr: 'Add-Type : compilation failed\n' } });
  assert.throws(() => readSession(broken.store, BACKEND), /could not be reached: Add-Type : compilation failed/);
  const slow = fakeCredentialManager({ answer: { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }) } });
  assert.throws(() => readSession(slow.store, BACKEND), /^CredentialStoreError: Windows Credential Manager did not answer within 60 seconds: Windows PowerShell did not finish\.$/);
  const manager = fakeCredentialManager();
  assert.throws(() => saveSession(manager.store, BACKEND, { username: 'u', access: 'x'.repeat(2000), refresh: 'r' }), /more than the 2560 bytes/);
  assert.equal(manager.calls.length, 0);
});

test('Windows: the real Credential Manager round-trips with the Python keyring library', {
  skip: (process.platform !== 'win32' || process.env.MAINSEQUENCE_TEST_WINDOWS_CREDENTIALS !== '1') && 'Windows only; set MAINSEQUENCE_TEST_WINDOWS_CREDENTIALS=1 (needs Python with keyring)'
}, () => {
  const { spawnSync } = require('node:child_process');
  const store = openCredentialStore();
  const service = `MainSequenceDevtoolsTest.${process.pid}`;
  const python = code => {
    const result = spawnSync(process.env.PYTHON || 'python', ['-c', `import sys, keyring.backends.Windows as w\nk = w.WinVaultKeyring()\n${code}`], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  try {
    store.write(service, 'first', '{"access":"one"}');
    assert.equal(python(`sys.stdout.write(k.get_password(${JSON.stringify(service)}, 'first'))`), '{"access":"one"}');
    python(`k.set_password(${JSON.stringify(service)}, 'second', '{"access":"two"}')`);
    assert.equal(store.read(service, 'second'), '{"access":"two"}');
    assert.equal(store.read(service, 'first'), '{"access":"one"}', 'keyring moved the first account to its compound name');
    store.write(service, 'third', '{"access":"three"}');
    assert.equal(python(`sys.stdout.write(k.get_password(${JSON.stringify(service)}, 'second'))`), '{"access":"two"}');
    assert.equal(python(`sys.stdout.write(k.get_password(${JSON.stringify(service)}, 'third'))`), '{"access":"three"}');
    assert.equal(store.read(service, 'missing'), null);
    // In the few variables Codex gives an MCP server (no PSModulePath) a read stays well inside the store's time limit.
    const keep = ['PATH', 'PATHEXT', 'SHELL', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'USERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'POWERSHELL', 'PWSH'];
    const codexEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.includes(key.toUpperCase())));
    const codexStore = openCredentialStore({ run: (program, args, options) => spawnSync(program, args, { ...options, env: codexEnv }) });
    codexStore.read(service, 'third');
    const start = Date.now();
    assert.equal(codexStore.read(service, 'third'), '{"access":"three"}');
    assert.ok(Date.now() - start < 5000, `a read took ${Date.now() - start} ms`);
    assert.equal(store.remove(service, 'third'), true);
    assert.equal(python(`sys.stdout.write(str(k.get_password(${JSON.stringify(service)}, 'third')))`), 'None');
  } finally {
    for (const account of ['first', 'second', 'third']) try { store.remove(service, account); } catch { /* cleanup */ }
  }
});

test('Linux: a locked session stops before secret lookup or browser login and retry checks again', async () => {
  const { MachineSessionService } = require('../dist/shared/session.js');
  const item = '/org/freedesktop/secrets/collection/login/123';
  let locked = true, lookups = 0, probes = 0;
  const store = openCredentialStore({ platform: 'linux', env: { PATH: '/usr/bin' }, isExecutable: () => true,
    run(program, args, options) {
      if (program === '/usr/bin/busctl') {
        probes++;
        assert.deepEqual(args.slice(-7), ['SearchItems', 'a{ss}', '2', 'service', SESSION_SERVICE, 'username', sessionAccount(BACKEND)]);
        assert.ok(options.timeout <= 1000);
        return { status: 0, stdout: JSON.stringify({ type: 'aoao', data: locked ? [[], [item]] : [[item], []] }), stderr: 'private' };
      }
      lookups++;
      return { status: 0, stdout: JSON.stringify({ version: 1, username: 'test', access: 'token', refresh: 'refresh' }), stderr: '' };
    } });
  const session = new MachineSessionService({}, { store, env: {} });
  for (const action of ['status', 'login']) {
    await assert.rejects(session[action](BACKEND), error => {
      assert.equal(error.code, 'KEYRING_LOCKED');
      assert.match(error.message, /Login keyring is locked.*no prompt/);
      assert.doesNotMatch(error.message, /123|private|org.freedesktop/);
      return true;
    });
  }
  assert.equal(lookups, 0);
  locked = false;
  assert.equal((await session.status(BACKEND)).authenticated, true);
  assert.equal(probes, 3);
  assert.equal(lookups, 1);
});

test('Linux: unavailable metadata, no matching entry or an unlocked duplicate still uses secret-tool', () => {
  for (const stdout of ['invalid', '{"type":"aoao","data":[[],[]]}', '{"type":"aoao","data":[["/available"],["/locked"]]}', null]) {
    const store = openCredentialStore({ platform: 'linux', env: { PATH: '/usr/bin' }, isExecutable: () => true,
      run(program) {
        if (program === '/usr/bin/busctl') return { status: stdout ? 0 : null, stdout, error: stdout ? undefined : new Error('timeout') };
        return { status: 0, stdout: 'existing', stderr: '' };
      } });
    assert.equal(store.read(SESSION_SERVICE, sessionAccount(BACKEND)), 'existing');
  }
});
