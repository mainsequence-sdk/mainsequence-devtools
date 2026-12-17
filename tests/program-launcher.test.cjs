const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

// Windows has its own launcher, tested in program-launcher-windows.test.cjs.
if (process.platform === 'win32') return;

const launcher = path.resolve(__dirname, '..', 'runtime', 'mainsequence-run.sh');
const platform = `${process.platform}-${process.arch}`;
const BASE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const NAME = 'mainsequence-test', VERSION = '1.2.3', FOLDER = `${NAME}-v${VERSION}-${platform}`;
const stateDir = home => process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'MainSequenceCLI') : path.join(home, '.config', 'mainsequence');
const installedProgram = home => path.join(stateDir(home), 'programs', FOLDER, NAME);
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms launcher '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A plugin as hosts install it: the launcher in runtime/, an entry point in dist/. */
function plugin(dir) {
  const root = path.join(dir, 'plugin');
  fs.mkdirSync(path.join(root, 'runtime'), { recursive: true }); fs.mkdirSync(path.join(root, 'dist'));
  fs.copyFileSync(launcher, path.join(root, 'runtime', 'mainsequence-run.sh'));
  fs.writeFileSync(path.join(root, 'dist', 'entry.js'), 'let input="";process.stdin.on("data",d=>input+=d).on("end",()=>{process.stdout.write(JSON.stringify({args:process.argv.slice(2),root:process.env.MAINSEQUENCE_PLUGIN_ROOT,input}));process.exitCode=3;});\n');
  return root;
}

/** A stand-in program, packed as a release packs one. */
function release(dir, { version = VERSION, startError } = {}) {
  const out = path.join(dir, 'release'), folder = path.join(out, FOLDER);
  fs.mkdirSync(folder, { recursive: true });
  // startError stands in for a program the machine cannot start, as the system's loader reports it.
  const start = startError ? `echo '${startError}' >&2; exit 127\n` : '';
  fs.writeFileSync(path.join(folder, NAME), `#!/bin/sh\n${start}if [ "$1" = --mainsequence-version ]; then echo ${version}; exit 0; fi\nprintf 'program %s root=%s input=%s' "$*" "$MAINSEQUENCE_PLUGIN_ROOT" "$(cat)"; exit 4\n`, { mode: 0o755 });
  for (const [ext, flag] of [['tar.xz', '-cJf'], ['tar.gz', '-czf']]) spawnSync('tar', [flag, path.join(out, `${FOLDER}.${ext}`), '-C', out, `${FOLDER}/${NAME}`], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  fs.rmSync(folder, { recursive: true });
  return out;
}

function pin(root, releaseDir, url, hashes = {}) {
  const lines = ['# test', `name ${NAME}`, `version ${VERSION}`, `url ${url}`];
  for (const ext of ['tar.xz', 'tar.gz']) lines.push(`sha256 ${platform}.${ext} ${hashes[ext] || sha256(path.join(releaseDir, `${FOLDER}.${ext}`))}`);
  fs.writeFileSync(path.join(root, 'runtime', 'program.txt'), lines.join('\n') + '\n');
}

async function serve(t, dir, { hold } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (hold) { res.writeHead(200, { 'content-length': 1_000_000 }); res.write('part'); hold(); return; }
    const file = path.join(dir, path.basename(req.url));
    if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.end(fs.readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/download/v${VERSION}`, requests };
}

/** `signal` stops the launcher, and what it runs, when a test ends early. */
function run(root, args, { env = {}, input = '', signal } = {}) {
  return new Promise(resolve => {
    const child = spawn('/bin/sh', [path.join(root, 'runtime', 'mainsequence-run.sh'), ...args], { env: { PATH: BASE_PATH, ...env }, signal });
    let stdout = '', stderr = '';
    child.on('error', error => { stderr += error.message; });
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

function binWithNode(dir) {
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  return bin;
}

test('runs the entry point on MAINSEQUENCE_NODE and leaves stdin, stdout, arguments and the exit code to it', async t => {
  const dir = temporary(t), root = plugin(dir);
  const result = await run(root, [path.join(root, 'dist', 'entry.js'), 'a b', '--flag'], { env: { HOME: dir, MAINSEQUENCE_NODE: process.execPath }, input: 'hello' });
  assert.equal(result.status, 3);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { args: ['a b', '--flag'], root, input: 'hello' });
});

test('refuses a MAINSEQUENCE_NODE older than Node.js 22', async t => {
  const dir = temporary(t), root = plugin(dir), old = path.join(dir, 'old-node');
  fs.writeFileSync(old, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const result = await run(root, ['dist/entry.js'], { env: { HOME: dir, MAINSEQUENCE_NODE: old } });
  assert.equal(result.status, 127);
  assert.match(result.stderr, /MAINSEQUENCE_NODE is .*old-node, which is not Node\.js 22 or newer/);
});

test('uses a Node.js 22+ the person already has and downloads nothing', async t => {
  const dir = temporary(t), root = plugin(dir), bin = binWithNode(dir);
  pin(root, release(dir), 'http://127.0.0.1:9/unreachable');
  const result = await run(root, ['--prepare', 'dist/entry.js'], { env: { HOME: dir, PATH: `${bin}:${BASE_PATH}` } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `node ${bin}/node\n`);
  assert.equal(fs.existsSync(path.join(stateDir(dir), 'programs')), false, 'nothing downloaded');
});

test('without Node.js, downloads the program for this plugin version once, checks its hash and runs the entry point in it', async t => {
  const dir = temporary(t), root = plugin(dir), releaseDir = release(dir), server = await serve(t, releaseDir);
  pin(root, releaseDir, server.url);
  const env = { HOME: dir, MAINSEQUENCE_NODE: 'program' };
  const first = await run(root, [path.join(root, 'dist', 'entry.js'), 'a b'], { env, input: 'hi' });
  assert.equal(first.status, 4, first.stderr);
  assert.equal(first.stdout, `program entry a b root=${root} input=hi`, 'the program gets the entry point by name, the arguments, stdin and the plugin folder');
  assert.match(first.stderr, new RegExp(`downloading MainSequence ${VERSION.replace(/\./g, '\\.')} for ${platform} .* \\(once for this version, about \\d+ MB\\)`));
  assert.deepEqual(server.requests.map(url => url.replace(/\.tar\.(xz|gz)$/, '')), [`/download/v${VERSION}/${FOLDER}`]);
  const second = await run(root, ['--prepare', 'dist/entry.js'], { env });
  assert.equal(second.stdout, `program ${installedProgram(dir)}\n`);
  assert.equal(second.stderr, '', 'the second start downloads nothing');
  assert.equal(server.requests.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(stateDir(dir), 'programs')), [FOLDER], 'no download folder is left');
});

test('keeps a downloaded program only when it matches the pinned SHA-256', async t => {
  const dir = temporary(t), root = plugin(dir), releaseDir = release(dir), server = await serve(t, releaseDir);
  pin(root, releaseDir, server.url, { 'tar.xz': '0'.repeat(64), 'tar.gz': '0'.repeat(64) });
  const result = await run(root, ['dist/entry.js'], { env: { HOME: dir, MAINSEQUENCE_NODE: 'program' } });
  assert.equal(result.status, 127);
  assert.equal(result.stdout, '', 'nothing ran');
  assert.match(result.stderr, /did not match its pinned SHA-256 and was discarded/);
  assert.equal(fs.existsSync(installedProgram(dir)), false);
  assert.deepEqual(fs.readdirSync(path.join(stateDir(dir), 'programs')), []);
});

test('discards a downloaded program that does not run on this machine', async t => {
  const dir = temporary(t), root = plugin(dir), releaseDir = release(dir, { version: '0.0.0' }), server = await serve(t, releaseDir);
  pin(root, releaseDir, server.url);
  const result = await run(root, ['dist/entry.js'], { env: { HOME: dir, MAINSEQUENCE_NODE: 'program' } });
  assert.equal(result.status, 127);
  assert.match(result.stderr, /does not run on this machine\. Install Node\.js 22 or newer/);
  assert.equal(fs.existsSync(installedProgram(dir)), false);
});

test('says why a downloaded program could not start', async t => {
  const missing = 'error while loading shared libraries: libexample.so.1: cannot open shared object file: No such file or directory';
  const dir = temporary(t), root = plugin(dir), releaseDir = release(dir, { startError: missing }), server = await serve(t, releaseDir);
  pin(root, releaseDir, server.url);
  const result = await run(root, ['dist/entry.js'], { env: { HOME: dir, MAINSEQUENCE_NODE: 'program' } });
  assert.equal(result.status, 127);
  assert.equal(result.stdout, '', 'nothing ran');
  assert.ok(result.stderr.includes(`does not run on this machine (${missing}). Install Node.js 22 or newer.`), result.stderr);
  assert.equal(fs.existsSync(installedProgram(dir)), false);
  assert.deepEqual(fs.readdirSync(path.join(stateDir(dir), 'programs')), [], 'the download is discarded');
});

test('a download stopped part way leaves nothing behind; leftovers and programs of other versions unused for two weeks are cleared', async t => {
  const dir = temporary(t), root = plugin(dir), programs = path.join(stateDir(dir), 'programs');
  const aged = (name, days) => { const folder = path.join(programs, name); fs.mkdirSync(folder, { recursive: true }); const when = new Date(Date.now() - days * 86400_000); fs.utimesSync(folder, when, when); return folder; };
  const stale = aged('.download.stale1', 1), unused = aged(`${NAME}-v1.0.0-${platform}`, 20), recent = aged(`${NAME}-v1.1.0-${platform}`, 3), other = aged(`another-v1.0.0-${platform}`, 20);
  let requested; const request = new Promise(resolve => { requested = resolve; });
  const server = await serve(t, dir, { hold: () => requested() });
  pin(root, release(dir), server.url);
  // Its own process group, as a host's child: the host stops the launcher and what it started.
  const child = spawn('/bin/sh', [path.join(root, 'runtime', 'mainsequence-run.sh'), '--prepare', 'dist/entry.js'], { detached: true, stdio: 'ignore', env: { PATH: BASE_PATH, HOME: dir, MAINSEQUENCE_NODE: 'program' } });
  await request;
  assert.equal(fs.existsSync(stale), false, 'a download folder over an hour old is cleared');
  assert.equal(fs.existsSync(unused), false, 'this program\'s other versions unused for two weeks are cleared');
  assert.equal(fs.existsSync(recent), true, 'a version used recently stays');
  assert.equal(fs.existsSync(other), true, 'other programs are not this launcher\'s to clear');
  process.kill(-child.pid, 'SIGTERM');
  const downloads = () => fs.readdirSync(programs).filter(name => name.startsWith('.download.'));
  for (let i = 0; i < 50 && downloads().length; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(downloads(), [], 'the stopped download is removed');
});

test('without Node.js and without a pinned program it says to install Node.js', async t => {
  const dir = temporary(t), root = plugin(dir);
  const result = await run(root, ['dist/entry.js'], { env: { HOME: dir, MAINSEQUENCE_NODE: 'program' } });
  assert.equal(result.status, 127);
  assert.match(result.stderr, /comes without MainSequence's program\. Install Node\.js 22 or newer/);
  assert.doesNotMatch(result.stderr, /not found|denied/, 'the launcher stops with its own message, before running anything');
  const prepared = await run(root, ['--prepare', 'dist/entry.js'], { env: { HOME: dir, MAINSEQUENCE_NODE: 'program' } });
  assert.equal(prepared.status, 127, 'getting ready fails too');
  assert.equal(prepared.stdout, '', 'and names nothing to run');
});

test('asks for an entry point', async t => {
  const dir = temporary(t), root = plugin(dir);
  const result = await run(root, ['--prepare'], { env: { HOME: dir, MAINSEQUENCE_NODE: process.execPath } });
  assert.equal(result.status, 127);
  assert.match(result.stderr, /usage: mainsequence-run\.sh \[--prepare\] <entry\.js>/);
});

test('a Linux program may need only the libraries every glibc system has', () => {
  const { unexpectedLibraries } = require('../program/build.cjs');
  const ldd = (...lines) => lines.map(line => `\t${line}`).join('\n') + '\n';
  const base = ['linux-vdso.so.1 (0x0000ffff9e6c5000)', 'libdl.so.2 => /lib/aarch64-linux-gnu/libdl.so.2 (0x1)', 'libstdc++.so.6 => /lib/aarch64-linux-gnu/libstdc++.so.6 (0x2)',
    'libm.so.6 => /lib/aarch64-linux-gnu/libm.so.6 (0x3)', 'libgcc_s.so.1 => /lib/aarch64-linux-gnu/libgcc_s.so.1 (0x4)', 'libpthread.so.0 => /lib/aarch64-linux-gnu/libpthread.so.0 (0x5)',
    'libc.so.6 => /lib/aarch64-linux-gnu/libc.so.6 (0x6)', '/lib/ld-linux-aarch64.so.1 (0x7)'];
  assert.deepEqual(unexpectedLibraries(ldd(...base)), []);
  assert.deepEqual(unexpectedLibraries(ldd(...base, 'libatomic.so.1 => not found')), ['libatomic.so.1']);
  assert.deepEqual(unexpectedLibraries(ldd(...base, 'libatomic.so.1 => /lib/aarch64-linux-gnu/libatomic.so.1 (0x8)')), ['libatomic.so.1'], 'present on the build machine is not enough');
});

test('builds a real program that runs with no Node.js, starts the shared HTTP worker as itself and finds the plugin folder', {
  skip: process.env.MAINSEQUENCE_TEST_PROGRAM_BUILD !== '1' && 'set MAINSEQUENCE_TEST_PROGRAM_BUILD=1 to download Node.js and build a program',
  // Intel macOS runners take up to 4 minutes; the rest leaves room for a stalled Node.js download to be tried again.
  timeout: 600_000,
}, async t => {
  const { buildProgram, programManifest, nodeVersion } = require('../program/build.cjs');
  const dir = temporary(t), root = plugin(dir);
  const entry = path.join(dir, 'program-entry.js');
  fs.writeFileSync(entry, `const devtools = require(${JSON.stringify(path.resolve(__dirname, '..', 'dist', 'index.js'))});
if (!devtools.runProgramRole()) (async () => {
  const [, , name, directory] = process.argv;
  const transport = devtools.createSharedTransport({ directory });
  const status = await transport.status(); transport.close();
  process.stdout.write(JSON.stringify({ name, program: devtools.isProgram(), info: devtools.programInfo(), root: devtools.pluginRoot('none'), node: process.version, worker: status.pid, self: process.pid }));
})();
`);
  const out = path.join(dir, 'release');
  const built = await buildProgram({ name: NAME, version: VERSION, entry, outDir: out, esbuild: require('esbuild'), postject: require.resolve('postject/dist/cli.js') });
  assert.deepEqual(Object.keys(built.archives).sort(), [`${platform}.tar.gz`, `${platform}.tar.xz`]);
  // Every platform's archive is pinned by the release; this machine's stands in for the others here.
  const { PLATFORMS, archivesFor } = require('../program/build.cjs');
  for (const other of PLATFORMS.filter(p => p !== platform)) for (const ext of archivesFor(other)) fs.copyFileSync(path.join(out, `${FOLDER}.tar.gz`), path.join(out, `${NAME}-v${VERSION}-${other}.${ext}`));
  const server = await serve(t, out);
  fs.writeFileSync(path.join(root, 'runtime', 'program.txt'), programManifest({ name: NAME, version: VERSION, url: server.url, dir: out }));
  const socketDir = fs.mkdtempSync(path.join('/tmp', 'ms-sea-'));
  t.after(() => fs.rmSync(socketDir, { recursive: true, force: true }));
  const result = await run(root, ['dist/entry.js', socketDir], { env: { HOME: dir, MAINSEQUENCE_NODE: 'program' }, signal: t.signal });
  assert.equal(result.status, 0, result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.deepEqual({ ...answer, worker: undefined, self: undefined }, { name: 'entry', program: true, info: { name: NAME, version: VERSION }, root, node: nodeVersion(platform), worker: undefined, self: undefined });
  assert.notEqual(answer.worker, answer.self, 'the HTTP worker is its own process');
  // Its command line, not its name: Linux names a Node.js process after its main thread.
  const command = spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(answer.worker)], { encoding: 'utf8' }).stdout.trim();
  assert.equal(command, `${fs.realpathSync(installedProgram(dir))} --shared-http-worker ${socketDir}`, 'the program started the worker as itself');
  try { process.kill(answer.worker, 'SIGTERM'); } catch { /* already idle */ }
});
