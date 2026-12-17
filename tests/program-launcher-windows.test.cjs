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

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms launcher '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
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

function run(file, args, { env, input = '' }) {
  return new Promise(resolve => {
    const child = file.endsWith('.cmd')
      ? spawn(path.join(system32, 'cmd.exe'), ['/d', '/s', '/c', `"${[file, ...args].map(arg => `"${arg}"`).join(' ')}"`], { env, windowsVerbatimArguments: true })
      : spawn(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function serve(t, dir) {
  const server = http.createServer((request, response) => {
    const file = path.join(dir, path.basename(request.url));
    if (fs.existsSync(file)) response.end(fs.readFileSync(file)); else { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('Windows: runs the entry point on MAINSEQUENCE_NODE and leaves stdin, stdout, arguments and the exit code to it', async t => {
  const dir = temporary(t), root = plugin(dir);
  const result = await run(path.join(root, 'runtime', 'mainsequence-run.cmd'), ['dist/entry.js', 'one', 'two words'], { env: environment(dir, { MAINSEQUENCE_NODE: process.execPath }), input: 'line one\nline two {"json":true}\n' });
  assert.equal(result.status, 3, result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.deepEqual({ ...answer, root: answer.root.toLowerCase() }, { args: ['one', 'two words'], root: root.toLowerCase(), input: 'line one\nline two {"json":true}\n' });
});

test('Windows: --prepare names the Node.js it chose and reads no input', async t => {
  const dir = temporary(t), root = plugin(dir);
  const result = await run(path.join(root, 'runtime', 'mainsequence-run.ps1'), ['--prepare', 'dist/entry.js'], { env: environment(dir, { MAINSEQUENCE_NODE: process.execPath }), input: 'not for the launcher' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `node ${process.execPath}`);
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
  timeout: 300_000,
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
  // The folder as the host named it: Windows may give the temporary folder in its short form.
  assert.deepEqual({ ...answer, root: answer.root.toLowerCase(), worker: undefined, self: undefined },
    { name: 'entry', rest: ['extra'], input: 'stdin {"json":true}\n', program: true, info: { name: NAME, version: VERSION }, root: root.toLowerCase(), node: nodeVersion(platform), worker: undefined, self: undefined });
  assert.notEqual(answer.worker, answer.self, 'the HTTP worker is its own process');
  t.after(() => { try { process.kill(answer.worker); } catch { /* idle already */ } });
  const installed = path.join(env.APPDATA, 'MainSequenceCLI', 'programs', FOLDER, `${NAME}.exe`);
  assert.equal(fs.existsSync(installed), true);
  // A second start finds the program and downloads nothing.
  const prepared = await run(path.join(root, 'runtime', 'mainsequence-run.ps1'), ['--prepare', 'dist/entry.js'], { env });
  assert.equal(prepared.stdout.trim(), `program ${installed}`);
  assert.doesNotMatch(prepared.stderr, /downloading/);
});
