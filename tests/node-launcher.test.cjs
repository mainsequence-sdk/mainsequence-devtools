const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const launcher = path.resolve(__dirname, '..', 'runtime', 'mainsequence-node.sh');
const source = fs.readFileSync(launcher, 'utf8');
const NODE_VERSION = source.match(/^NODE_VERSION=(v\d+\.\d+\.\d+)$/m)[1];
const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'];
const platform = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
const BASE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-node-home-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const stateDir = dir => process.platform === 'darwin' ? path.join(dir, 'Library', 'Application Support', 'MainSequenceCLI') : path.join(dir, '.config', 'mainsequence');
const ownNode = dir => path.join(stateDir(dir), 'runtime', `node-${NODE_VERSION}-${platform}`, 'node');

function run(args, { env = {}, input = '' } = {}) {
  return new Promise(resolve => {
    const child = spawn('/bin/sh', [launcher, ...args], { env: { PATH: BASE_PATH, ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

function script(dir, body) {
  const file = path.join(dir, 'entry.js');
  fs.writeFileSync(file, body);
  return file;
}

function binWithNode(dir, name = 'bin') {
  const bin = path.join(dir, name);
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  return bin;
}

test('pins a SHA-256 for every platform and archive it downloads', () => {
  assert.match(source, new RegExp(`nodejs\\.org/dist/${NODE_VERSION.replace(/\./g, '\\.')}/SHASUMS256\\.txt`));
  for (const plat of PLATFORMS) for (const ext of ['tar.xz', 'tar.gz']) {
    assert.match(source, new RegExp(`^\\s+${plat}\\.${ext.replace('.', '\\.')}\\) echo [0-9a-f]{64} ;;$`, 'm'), `${plat}.${ext}`);
  }
});

test('runs the script on MAINSEQUENCE_NODE and leaves stdin, stdout, arguments and the exit code to it', async t => {
  const dir = home(t);
  const entry = script(dir, `let input = ''; process.stdin.on('data', c => input += c).on('end', () => {
    process.stdout.write(JSON.stringify({ input, args: process.argv.slice(2), node: process.version })); process.exit(3); });`);
  const result = await run([entry, 'one', 'two words'], { env: { HOME: dir, MAINSEQUENCE_NODE: process.execPath }, input: '{"id":1}\n' });
  assert.equal(result.status, 3);
  assert.equal(result.stderr, '', 'nothing extra when the Node is ready');
  assert.deepEqual(JSON.parse(result.stdout), { input: '{"id":1}\n', args: ['one', 'two words'], node: process.version });
});

test('refuses a MAINSEQUENCE_NODE older than Node.js 22', async t => {
  const dir = home(t);
  const old = path.join(dir, 'old-node');
  fs.writeFileSync(old, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const result = await run([script(dir, 'console.log("ran")')], { env: { HOME: dir, MAINSEQUENCE_NODE: old } });
  assert.equal(result.status, 127);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /MAINSEQUENCE_NODE is .*old-node, which is not Node\.js 22 or newer/);
});

test('uses a Node 22+ the person already has, without downloading', async t => {
  const dir = home(t);
  const bin = binWithNode(dir);
  const result = await run(['--prepare'], { env: { HOME: dir, PATH: `${bin}:${BASE_PATH}` } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${bin}/node\n`);
  assert.equal(result.stderr, '');
  assert.equal(fs.existsSync(path.join(stateDir(dir), 'runtime')), false, 'nothing downloaded');
});

test('prefers MainSequence\'s own Node once it was downloaded', async t => {
  const dir = home(t);
  const bin = binWithNode(dir);
  fs.mkdirSync(path.dirname(ownNode(dir)), { recursive: true });
  fs.symlinkSync(process.execPath, ownNode(dir));
  const result = await run(['--prepare'], { env: { HOME: dir, PATH: `${bin}:${BASE_PATH}` } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${ownNode(dir)}\n`);
});

test('keeps a download only when it matches the pinned SHA-256', async t => {
  const dir = home(t);
  const requests = [];
  const server = http.createServer((req, res) => { requests.push(req.url); res.end('not the official Node.js archive'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const mirror = `http://127.0.0.1:${server.address().port}/dist`;
  const result = await run([script(dir, 'console.log("ran")')], { env: { HOME: dir, MAINSEQUENCE_NODE: 'private', MAINSEQUENCE_NODE_MIRROR: mirror } });
  assert.equal(result.status, 127);
  assert.equal(result.stdout, '', 'the script never ran');
  assert.match(result.stderr, /downloading Node\.js .* \(once, about 30 MB\)/);
  assert.match(result.stderr, /did not match its pinned SHA-256 and was discarded/);
  assert.deepEqual(requests.map(url => url.replace(/\.tar\.(xz|gz)$/, '')), [`/dist/${NODE_VERSION}/node-${NODE_VERSION}-${platform}`]);
  assert.equal(fs.existsSync(ownNode(dir)), false, 'nothing installed');
  assert.deepEqual(fs.readdirSync(path.join(stateDir(dir), 'runtime')), [], 'the partial download is removed');
});

test('a download stopped part way leaves nothing behind, and one stopped earlier is cleared later', async t => {
  const dir = home(t);
  const runtime = path.join(stateDir(dir), 'runtime');
  // A folder a download killed outright (SIGKILL) left more than an hour ago.
  const stale = path.join(runtime, '.download.stale1'); fs.mkdirSync(stale, { recursive: true });
  const hoursAgo = new Date(Date.now() - 2 * 3600_000); fs.utimesSync(stale, hoursAgo, hoursAgo);
  let requested; const request = new Promise(resolve => { requested = resolve; });
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-length': 1_000_000 }); res.write('part'); requested(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  // Its own process group, as a host's child: the host stops the launcher and everything it started.
  const child = spawn('/bin/sh', [launcher, '--prepare'], { detached: true, stdio: 'ignore',
    env: { PATH: BASE_PATH, HOME: dir, MAINSEQUENCE_NODE: 'private', MAINSEQUENCE_NODE_MIRROR: `http://127.0.0.1:${server.address().port}/dist` } });
  await request;
  assert.equal(fs.existsSync(stale), false, 'a folder left over an hour ago is cleared');
  assert.equal(fs.readdirSync(runtime).filter(name => name.startsWith('.download.')).length, 1, 'this download is in progress');
  process.kill(-child.pid, 'SIGTERM');
  for (let i = 0; i < 50 && fs.readdirSync(runtime).length; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(fs.readdirSync(runtime), [], 'the stopped download is removed');
});

test('asks for a script unless it only prepares', async t => {
  const dir = home(t);
  const result = await run([], { env: { HOME: dir, MAINSEQUENCE_NODE: process.execPath } });
  assert.equal(result.status, 127);
  assert.match(result.stderr, /usage: mainsequence-node\.sh <script\.js>/);
});

test('downloads the official Node.js and runs on it', { skip: process.env.MAINSEQUENCE_TEST_NODE_DOWNLOAD !== '1' && 'set MAINSEQUENCE_TEST_NODE_DOWNLOAD=1 to download from nodejs.org' }, async t => {
  const dir = home(t);
  const env = { HOME: dir, MAINSEQUENCE_NODE: 'private' };
  const result = await run([script(dir, 'process.stdout.write(process.version)')], { env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, NODE_VERSION);
  assert.match(result.stderr, /downloading Node\.js/);
  const again = await run([script(dir, 'process.stdout.write(process.version)')], { env });
  assert.equal(again.stderr, '', 'the second run downloads nothing');
  assert.equal(again.stdout, NODE_VERSION);
});
