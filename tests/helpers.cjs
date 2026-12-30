const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { createNodeHost } = require('../dist/index.js');

function memoryStore() {
  const records = new Map();
  return { name: 'fixture memory store', records,
    read(service, account) { return records.get(service + '\n' + account) || null; },
    write(service, account, value) { records.set(service + '\n' + account, value); },
    remove(service, account) { return records.delete(service + '\n' + account); }
  };
}
async function fixtureBackend(t) {
  const calls = [];
  let generation = 1, accepted = 'fixture-access-1';
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ path: req.url, method: req.method, authorization: req.headers.authorization, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/auth/cli/token/') return res.end(JSON.stringify({ access: accepted, refresh: 'fixture-refresh-1', username: 'Zoë' }));
    if (req.url === '/auth/jwt-token/token/refresh/') {
      generation++; accepted = `fixture-access-${generation}`;
      return res.end(JSON.stringify({ access: accepted, refresh: `fixture-refresh-${generation}` }));
    }
    if (req.url === '/auth/cli/revoke/') { res.writeHead(204).end(); return; }
    if (req.headers.authorization !== `Bearer ${accepted}`) { res.writeHead(401).end(JSON.stringify({ detail: 'denied' })); return; }
    if (req.url === '/api/v1/users/me/') return res.end(JSON.stringify({ username: 'Zoë', organization: { name: 'Fixture Org' } }));
    if (req.url === '/api/v1/code-repositories/') return res.end(JSON.stringify({ results: [{ uid: 'repo-1', code_repository_name: 'Shared', code_repository_type: 'python', primary_language: 'python', framework: 'none', branches: [] }] }));
    if (req.url === '/api/v1/code-repository-branches/resolve-git-context/') return res.end(JSON.stringify({ canonical_repository_identity: body.repository_identity, repository_branch: body.repository_branch, repository_ref: `refs/heads/${body.repository_branch}`, commit_sha: body.commit_sha, code_repository_branch: { uid: 'branch-1', code_repository_uid: 'repo-1', code_repository_name: 'Shared', repository_branch: body.repository_branch, is_initialized: true } }));
    res.writeHead(404).end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { backend: `http://127.0.0.1:${server.address().port}`, calls, accept(value) { accepted = value; } };
}
function browserHost(onAuthorize) {
  return { ...createNodeHost(), async openBrowser(url) {
    const authorize = new URL(url);
    if (onAuthorize) await onAuthorize(authorize);
    const redirect = new URL(authorize.searchParams.get('redirect_uri'));
    redirect.searchParams.set('state', authorize.searchParams.get('state'));
    redirect.searchParams.set('code', 'fixture-authorization-code');
    const response = await fetch(redirect); return response.ok;
  } };
}
function git(root, args) { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
// cli: true installs a project-local SDK CLI with the dependency-only sync; 'release-sync' installs one
// released before that change, which still advertises the commit/tag sync; false installs none.
async function project(t, type = 'python', cli = true, syncDelayMs = 0) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ms tooling test '));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project with spaces');
  await fs.mkdir(root);
  git(root, ['init', '-b', 'main']); git(root, ['config', 'user.email', 'fixture@example.test']); git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['remote', 'add', 'origin', 'https://github.com/Example/Shared.git']);
  await fs.writeFile(path.join(root, '.git', 'info', 'exclude'), '.env\n.venv/\nnode_modules/\nfixture-invocation.json\n');
  await fs.writeFile(path.join(root, type === 'python' ? 'pyproject.toml' : 'package.json'), type === 'python' ? '[project]\nname="fixture"\nversion="0.1.0"\n' : JSON.stringify({ name: 'fixture', version: '0.1.0', dependencies: { '@dev-mainsequence/command-center-sdk': '^0.5.11' } }));
  await fs.writeFile(path.join(root, 'change.txt'), 'initial\n');
  git(root, ['add', '.']); git(root, ['commit', '-m', 'initial']);
  if (cli) {
    const entry = type === 'python' ? path.join(root, '.venv', 'bin', 'mainsequence') : path.join(root, 'node_modules', '@dev-mainsequence', 'command-center-sdk', 'cli', 'command-center-sdk.mjs');
    await fs.mkdir(path.dirname(entry), { recursive: true });
    const source = `const python = ${type === 'python'}, releaseSync = ${cli === 'release-sync'};
const args = process.argv.slice(2);
const fs = require('node:fs');
if (args.includes('--help')) {
  const usage = [
    releaseSync ? 'code-repository sync [message] [--path <root>] [-m <message>] [--dry-run]' : 'code-repository sync [--path <root>]',
    'application sdk-status [--path <root>] [--json]', 'application update-sdk [--path <root>] [--dry-run]',
    'code-repository update-sdk [--path <root>] [--dry-run]', 'code-repository update [--path <root>]', 'skills install [--path <root>] [--dry-run]',
    // Only the Python SDK has them. FIXTURE_NO_LIST stands for an SDK from before run-locally --list.
    ...(python ? ['code-repository build-docker-env [--path <root>]', process.env.FIXTURE_NO_LIST ? 'code-repository run-locally KEY [--path <root>]' : 'code-repository run-locally [KEY] [--list] [--path <root>]'] : [])];
  // Python prints the selected command's help; the Node CLI prints one usage text for every command.
  const command = args.slice(0, 2).join(' ') + ' ';
  console.log((python ? usage.filter(line => line.startsWith(command)) : usage).join('\\n'));
  process.exit(0);
}
fs.writeFileSync('fixture-invocation.json', JSON.stringify({args, endpoint: process.env.MAINSEQUENCE_ENDPOINT}));
if (args[0] === 'application' && args[1] === 'sdk-status') { console.log(JSON.stringify({package:'sdk', installed:'0.5.11', status:'current', updateAvailable:false, updateSupported:true, declared:'git+https://user:fixture-password@example.test/repo?token=fixture-url-token', refresh_token:'fixture-leak'})); process.exit(0); }
if (args[0] === 'code-repository' && args[1] === 'sync' && !releaseSync) {
  // Like the released SDKs: anything but --path is refused, and only dependency files change.
  if (args.length !== 4 || args[2] !== '--path') { console.error('sync no longer takes that argument'); process.exit(2); }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${syncDelayMs});
  for (const file of python ? ['uv.lock', 'requirements.txt'] : ['package-lock.json']) fs.writeFileSync(file, 'refreshed by the fixture sync\\n');
}
if (args[0] === 'code-repository' && args[1] === 'run-locally' && args.includes('--list')) {
  // Like the SDK: nothing but key<TAB>kind lines on the output.
  process.stdout.write(process.env.FIXTURE_LIST ?? 'daily-prices\\tjob\\nprices-api\\tfastapi\\ndesk agent\\tharness_agent\\ndocs-site\\tstatic_site\\n');
  process.exit(0);
}
if (args[0] === 'code-repository' && args[1] === 'build-docker-env') fs.mkdirSync('.devcontainer', { recursive: true }), fs.writeFileSync('.devcontainer/devcontainer.json', '{"image":"written by the fixture SDK"}\\n');
console.log('fixture-access-1 fixture-refresh-1 fixture-leak');
if (process.env.FIXTURE_FAIL) process.exit(7);
if (process.env.FIXTURE_SLOW) setTimeout(()=>{}, 10000);
`;
    // CommonJS body in an .mjs wrapper, to emulate the installed Node CLI entry point.
    await fs.writeFile(entry, type === 'python' ? `#!${process.execPath}\n${source}` : "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);\n" + source, { mode: 0o755 });
  }
  return { root, base, git: args => git(root, args) };
}
module.exports = { memoryStore, fixtureBackend, browserHost, project, git };
