// The Windows launcher: runtime\mainsequence-run.ps1 gets Node.js or the program ready, and
// runtime\mainsequence-run.cmd runs the entry point on it. Windows only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

if (process.platform !== 'win32') { test('the Windows launcher', { skip: 'Windows only' }, () => {}); return; }

const runtime = path.resolve(__dirname, '..', 'runtime');
const platform = `${process.platform}-${process.arch}`;
const NAME = 'mainsequence-test', VERSION = '1.2.3', FOLDER = `${NAME}-v${VERSION}-${platform}`;
const system32 = path.join(process.env.SystemRoot, 'System32');
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Clean-ups run newest first, and all of them even when one fails (t.after runs oldest first and stops at a failure). */
const cleanups = new WeakMap();
function defer(t, cleanup) {
  if (!cleanups.has(t)) {
    const stack = [];
    cleanups.set(t, stack);
    t.after(async () => {
      let failure;
      for (const step of stack.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
      if (failure) throw failure;
    });
  }
  cleanups.get(t).push(cleanup);
}

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms launcher '));
  // Windows can hold a folder a moment after the processes in it end (antivirus scans of new programs, for one).
  defer(t, () => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch (error) { if (!['EBUSY', 'EPERM'].includes(error.code)) throw error; t.diagnostic(`left ${dir}: ${error.code}`); } });
  return dir;
}

/** A plugin as hosts install it: the launchers in runtime\, an entry point in dist\. */
function plugin(dir) {
  const root = path.join(dir, 'plugin');
  fs.mkdirSync(path.join(root, 'runtime'), { recursive: true }); fs.mkdirSync(path.join(root, 'dist'));
  for (const file of ['mainsequence-run.ps1', 'mainsequence-run.cmd']) fs.copyFileSync(path.join(runtime, file), path.join(root, 'runtime', file));
  fs.writeFileSync(path.join(root, 'dist', 'entry.js'), 'let input="";process.stdin.on("data",d=>input+=d).on("end",()=>{process.stdout.write(JSON.stringify({args:process.argv.slice(2),root:process.env.MAINSEQUENCE_PLUGIN_ROOT,input}));process.exitCode=3;});\n');
  return root;
}

/** A Windows environment with no Node.js on PATH, its profile folders in `home`. */
function environment(home, extra = {}) {
  const appData = path.join(home, 'AppData', 'Roaming'), local = path.join(home, 'AppData', 'Local'), temp = path.join(local, 'Temp');
  for (const folder of [appData, temp]) fs.mkdirSync(folder, { recursive: true });
  return { SystemRoot: process.env.SystemRoot, PATH: system32, PATHEXT: process.env.PATHEXT, ComSpec: process.env.ComSpec, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: local, TEMP: temp, TMP: temp, PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE, ...extra };
}

/** Runs a launcher from the plugin's folder, as Codex starts a plugin's MCP server (cwd "."). */
function run(file, args, { env, input = '' }) {
  const cwd = path.dirname(path.dirname(file));
  return new Promise(resolve => {
    const child = file.endsWith('.cmd')
      ? spawn(path.join(system32, 'cmd.exe'), ['/d', '/s', '/c', `"${[file, ...args].map(arg => `"${arg}"`).join(' ')}"`], { cwd, env, windowsVerbatimArguments: true })
      : spawn(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { cwd, env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** Stops a process and waits until Windows has let go of its files. */
async function stop(pid) {
  try { process.kill(pid); } catch { return; }
  for (let i = 0; i < 50; i++) { try { process.kill(pid, 0); } catch { return; } await new Promise(resolve => setTimeout(resolve, 100)); }
}

/** Serves the files in `dir`; `before` runs as each request comes in, before the answer. */
async function serve(t, dir, before = () => {}) {
  const server = http.createServer((request, response) => {
    before(request);
    const file = path.join(dir, path.basename(request.url));
    if (fs.existsSync(file)) response.end(fs.readFileSync(file)); else { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  defer(t, () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

/** Takes mainsequence-run.ps1 away: what runs then never started Windows PowerShell, which takes seconds. */
const withoutPowerShell = root => fs.rmSync(path.join(root, 'runtime', 'mainsequence-run.ps1'));

test('Windows: runs the entry point on MAINSEQUENCE_NODE, without PowerShell, and leaves stdin, stdout, arguments and the exit code to it', async t => {
  const dir = temporary(t), root = plugin(dir);
  withoutPowerShell(root);
  const result = await run(path.join(root, 'runtime', 'mainsequence-run.cmd'), ['dist/entry.js', 'one', 'two words'], { env: environment(dir, { MAINSEQUENCE_NODE: process.execPath }), input: 'line one\nline two {"json":true}\n' });
  assert.equal(result.status, 3, result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.deepEqual({ ...answer, root: answer.root.toLowerCase() }, { args: ['one', 'two words'], root: root.toLowerCase(), input: 'line one\nline two {"json":true}\n' });
});

test('Windows: runs the entry point on a Node.js 22 or newer on PATH, without PowerShell', async t => {
  const dir = temporary(t), root = plugin(dir);
  withoutPowerShell(root);
  const env = environment(dir); env.PATH = `${path.dirname(process.execPath)};${system32}`;
  const result = await run(path.join(root, 'runtime', 'mainsequence-run.cmd'), ['dist/entry.js'], { env });
  assert.equal(result.status, 3, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).args, []);
});

test('Windows: --prepare names the Node.js it chose and reads no input', async t => {
  const dir = temporary(t), root = plugin(dir);
  const result = await run(path.join(root, 'runtime', 'mainsequence-run.ps1'), ['--prepare', 'dist/entry.js'], { env: environment(dir, { MAINSEQUENCE_NODE: process.execPath }), input: 'not for the launcher' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `node ${process.execPath}`);
});

test('Windows: launchers started at the same moment all get ready, though cmd.exe draws them the same random names', async t => {
  const dir = temporary(t), root = plugin(dir), env = environment(dir);
  // A Node.js only mainsequence-run.ps1 finds (fnm's), so every launcher gets ready through it, as on a first start
  // without Node.js, when Codex starts the MCP server and a prompt hook together.
  const fnm = path.join(env.APPDATA, 'fnm', 'node-versions', `v${process.versions.node}`, 'installation');
  fs.mkdirSync(fnm, { recursive: true });
  try { fs.linkSync(process.execPath, path.join(fnm, 'node.exe')); } catch { fs.copyFileSync(process.execPath, path.join(fnm, 'node.exe')); }
  const launcher = path.join(root, 'runtime', 'mainsequence-run.cmd');
  const results = await Promise.all([0, 1, 2, 3].map(i => run(launcher, ['dist/entry.js', `launcher ${i}`], { env })));
  for (const [i, result] of results.entries()) {
    assert.doesNotMatch(result.stderr, /being used by another process/, `launcher ${i}`);
    assert.equal(result.status, 3, `launcher ${i}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout).args, [`launcher ${i}`]);
  }
  assert.deepEqual(fs.readdirSync(env.TEMP).filter(name => name.startsWith('mainsequence-run-')), [], 'each launcher removes its folder');
});

test('Windows: what needs PowerShell is quick in the few variables Codex gives an MCP server', async t => {
  const dir = temporary(t), root = plugin(dir);
  // Codex's list for MCP servers has no PSModulePath: Windows PowerShell then took 10 to 25 seconds to find a command's module.
  const keep = ['PATH', 'PATHEXT', 'SHELL', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'USERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'POWERSHELL', 'PWSH'];
  // A Node.js that is refused: mainsequence-run.ps1 explains it.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.includes(key.toUpperCase()))), MAINSEQUENCE_NODE: path.join(system32, 'whoami.exe') };
  const launcher = path.join(root, 'runtime', 'mainsequence-run.cmd');
  await run(launcher, ['dist/entry.js'], { env });
  const start = Date.now();
  const result = await run(launcher, ['dist/entry.js'], { env });
  const took = Date.now() - start;
  assert.match(result.stderr, /which is not Node\.js 22 or newer/);
  assert.ok(took < 5000, `the launcher took ${took} ms`);
});

test('Windows: refuses a MAINSEQUENCE_NODE that is not Node.js 22 or newer', async t => {
  const dir = temporary(t), root = plugin(dir);
  const result = await run(path.join(root, 'runtime', 'mainsequence-run.cmd'), ['dist/entry.js'], { env: environment(dir, { MAINSEQUENCE_NODE: path.join(system32, 'whoami.exe') }) });
  assert.equal(result.status, 127);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /MAINSEQUENCE_NODE is .*whoami\.exe, which is not Node\.js 22 or newer/);
});

test('Windows: without Node.js and without a pinned program it says to install Node.js', async t => {
  const dir = temporary(t), root = plugin(dir);
  const result = await run(path.join(root, 'runtime', 'mainsequence-run.cmd'), ['dist/entry.js'], { env: environment(dir, { MAINSEQUENCE_NODE: 'program' }) });
  assert.equal(result.status, 127);
  assert.match(result.stderr, /comes without MainSequence's program\. Install Node\.js 22 or newer\./);
});

test('Windows: keeps a downloaded program only when it matches the pinned SHA-256', async t => {
  const dir = temporary(t), root = plugin(dir), release = path.join(dir, 'release');
  fs.mkdirSync(release); fs.writeFileSync(path.join(release, `${FOLDER}.zip`), 'not the pinned archive');
  const url = await serve(t, release);
  fs.writeFileSync(path.join(root, 'runtime', 'program.txt'), ['# test', `name ${NAME}`, `version ${VERSION}`, `url ${url}`, `sha256 ${platform}.zip ${'0'.repeat(64)}`].join('\n') + '\n');
  const env = environment(dir, { MAINSEQUENCE_NODE: 'program' });
  const result = await run(path.join(root, 'runtime', 'mainsequence-run.cmd'), ['dist/entry.js'], { env });
  assert.equal(result.status, 127);
  assert.equal(result.stdout, '', 'nothing ran');
  assert.match(result.stderr, /did not match its pinned SHA-256 and was discarded/);
  assert.deepEqual(fs.readdirSync(path.join(env.APPDATA, 'MainSequenceCLI', 'programs')), []);
});

test('Windows: builds a real program, downloads it through the launcher, runs it and starts the shared HTTP worker over a named pipe', {
  skip: process.env.MAINSEQUENCE_TEST_PROGRAM_BUILD !== '1' && 'set MAINSEQUENCE_TEST_PROGRAM_BUILD=1 to download Node.js and build a program',
  timeout: 600_000,
}, async t => {
  const { buildProgram, programManifest, nodeVersion, PLATFORMS, archivesFor } = require('../program/build.cjs');
  const dir = temporary(t), root = plugin(dir), out = path.join(dir, 'release');
  const entry = path.join(dir, 'program-entry.js');
  fs.writeFileSync(entry, `const devtools = require(${JSON.stringify(path.resolve(__dirname, '..', 'dist', 'index.js'))});
if (!devtools.runProgramRole()) (async () => {
  const [, , name, ...rest] = process.argv;
  const transport = devtools.createSharedTransport();
  const status = await transport.status(); transport.close();
  let input = ''; for await (const chunk of process.stdin) input += chunk;
  process.stdout.write(JSON.stringify({ name, rest, input, program: devtools.isProgram(), info: devtools.programInfo(), root: devtools.pluginRoot('none'), node: process.version, worker: status.pid, self: process.pid }));
})();
`);
  const built = await buildProgram({ name: NAME, version: VERSION, entry, outDir: out, esbuild: require('esbuild') });
  assert.deepEqual(Object.keys(built.archives), [`${platform}.zip`]);
  for (const other of PLATFORMS.filter(p => p !== platform)) for (const ext of archivesFor(other)) fs.copyFileSync(path.join(out, `${FOLDER}.zip`), path.join(out, `${NAME}-v${VERSION}-${other}.${ext}`));
  const url = await serve(t, out);
  fs.writeFileSync(path.join(root, 'runtime', 'program.txt'), programManifest({ name: NAME, version: VERSION, url, dir: out }));
  const env = environment(dir, { MAINSEQUENCE_NODE: 'program' });
  const result = await run(path.join(root, 'runtime', 'mainsequence-run.cmd'), ['dist/entry.js', 'extra'], { env, input: 'stdin {"json":true}\n' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`downloading MainSequence ${VERSION} for ${platform}`));
  const answer = JSON.parse(result.stdout);
  // The worker runs from the downloaded program inside the test's folder: stop it before the folder goes.
  defer(t, () => stop(answer.worker));
  // The folder as the host named it: Windows may give the temporary folder in its short form.
  assert.deepEqual({ ...answer, root: answer.root.toLowerCase(), worker: undefined, self: undefined },
    { name: 'entry', rest: ['extra'], input: 'stdin {"json":true}\n', program: true, info: { name: NAME, version: VERSION }, root: root.toLowerCase(), node: nodeVersion(platform), worker: undefined, self: undefined });
  assert.notEqual(answer.worker, answer.self, 'the HTTP worker is its own process');
  const installed = path.join(env.APPDATA, 'MainSequenceCLI', 'programs', FOLDER, `${NAME}.exe`);
  assert.equal(fs.existsSync(installed), true);

  /** A first start in a fresh profile and a plugin folder of its own, downloading from `mirror`. */
  const firstStart = (name, mirror) => {
    const folder = path.join(dir, name);
    fs.mkdirSync(folder);
    const other = plugin(folder);
    fs.copyFileSync(path.join(root, 'runtime', 'program.txt'), path.join(other, 'runtime', 'program.txt'));
    const home = environment(path.join(dir, name, 'home'), { MAINSEQUENCE_NODE: 'program', MAINSEQUENCE_PROGRAM_MIRROR: mirror });
    return { launcher: path.join(other, 'runtime', 'mainsequence-run.cmd'), env: home, programs: path.join(home.APPDATA, 'MainSequenceCLI', 'programs') };
  };
  const answered = async result => {
    assert.equal(result.status, 0, result.stderr);
    const answer = JSON.parse(result.stdout);
    defer(t, () => stop(answer.worker));
    assert.deepEqual(answer.info, { name: NAME, version: VERSION });
    return answer;
  };

  await t.test('a launcher that finishes its download second keeps the program another one put there first', async () => {
    // Another session's launcher puts the program in place while this one downloads, and may be about to start it.
    // Replacing it (Move-Item -Force deletes it first) left a moment with no program: that session failed.
    let placed, identity;
    const mirror = await serve(t, out, () => {
      if (identity) return;
      fs.mkdirSync(path.dirname(placed), { recursive: true });
      fs.copyFileSync(installed, placed);
      identity = fs.statSync(placed, { bigint: true }).ino;
    });
    const start = firstStart('second', mirror);
    placed = path.join(start.programs, FOLDER, `${NAME}.exe`);
    const result = await run(start.launcher, ['dist/entry.js'], { env: start.env });
    assert.match(result.stderr, /downloading MainSequence/);
    await answered(result);
    assert.equal(fs.statSync(placed, { bigint: true }).ino, identity, 'the program already in place is the same file');
    assert.deepEqual(fs.readdirSync(start.programs), [FOLDER], 'the launcher removed its download');
  });

  await t.test('launchers started at the same moment on a first start all run the program', async () => {
    // As when Codex starts its MCP server and the hooks of a first chat together: each downloads, and they finish close together.
    const start = firstStart('together', url);
    const results = await Promise.all([0, 1, 2, 3].map(() => run(start.launcher, ['dist/entry.js'], { env: start.env })));
    for (const [i, result] of results.entries()) await answered(result).catch(error => { throw new Error(`launcher ${i}: ${error.message}`, { cause: error }); });
    assert.deepEqual(fs.readdirSync(start.programs), [FOLDER]);
    assert.deepEqual(fs.readdirSync(path.join(start.programs, FOLDER)).filter(name => name !== '.used'), [`${NAME}.exe`]);
  });

  // Later starts find the program and download nothing; cmd.exe finds it without PowerShell.
  const again = await run(path.join(root, 'runtime', 'mainsequence-run.ps1'), ['--prepare', 'dist/entry.js'], { env });
  assert.equal(again.stdout.trim(), `program ${installed}`);
  assert.doesNotMatch(again.stderr, /downloading/);
  withoutPowerShell(root);
  const fast = await run(path.join(root, 'runtime', 'mainsequence-run.cmd'), ['dist/entry.js'], { env });
  assert.equal(fast.status, 0, fast.stderr);
  const fastAnswer = JSON.parse(fast.stdout);
  defer(t, () => stop(fastAnswer.worker));
  assert.deepEqual({ ...fastAnswer, worker: undefined, self: undefined, root: undefined },
    { name: 'entry', rest: [], input: '', program: true, info: { name: NAME, version: VERSION }, root: undefined, node: nodeVersion(platform), worker: undefined, self: undefined });
});
