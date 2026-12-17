// Builds a MainSequence program for this machine: a plugin's code bundled into one file (esbuild) and
// built into the official Node.js as a single executable application by Node.js itself (--build-sea). Each plugin's
// release workflow runs it on every platform's own runner, then pins the archives' SHA-256 in the plugin
// (programManifest), which runtime/mainsequence-run.sh checks before it runs a downloaded program.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

// An LTS line whose Node.js builds the program itself. Injecting with postject instead breaks the
// thread-local storage of Intel Mac builds, which then fail to start.
const NODE_VERSION = 'v26.15.0';
// SHA-256 of each official archive, from https://nodejs.org/dist/v26.15.0/SHASUMS256.txt.
const NODE_SHA256 = {
  'darwin-arm64': '6de622de10ad1bd66a25d6d5d9cef09aafc9b9985a79e83dfa0d52f0c93be406',
  'darwin-x64': '4cb7bb2d4757f21159359588d340a77df31c6055af4948e0891de910474f7f06',
  'linux-x64': 'a531f5c08156828506cb0db029ef0ed4c4411482a2961763bcb1408ff2dbc0c0',
  'linux-arm64': '7fee839b2ac4e5f1ed4cf56c2e484b317e9ca8e06b7829fa10ba465a98251e67',
};
const PLATFORMS = Object.keys(NODE_SHA256);
const ARCHIVES = ['tar.xz', 'tar.gz'];

function currentPlatform() {
  const platform = `${process.platform}-${process.arch}`;
  if (!NODE_SHA256[platform]) throw new Error(`MainSequence builds no program for ${platform}.`);
  return platform;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${args.join(' ')} failed: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim()}`);
  return result.stdout;
}

function download(url, file) {
  return new Promise((resolve, reject) => {
    https.get(url, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume(); download(new URL(response.headers.location, url).href, file).then(resolve, reject); return;
      }
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`${url}: HTTP ${response.statusCode}`)); return; }
      const out = fs.createWriteStream(file);
      response.pipe(out); out.on('finish', () => out.close(resolve)); out.on('error', reject);
    }).on('error', reject);
  });
}

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The official Node.js for this platform, kept in `cache` only if its archive matches the pinned hash. */
async function officialNode(platform, cache) {
  const name = `node-${NODE_VERSION}-${platform}`, archive = path.join(cache, `${name}.tar.gz`), binary = path.join(cache, name, 'bin', 'node');
  if (fs.existsSync(binary) && fs.existsSync(archive) && sha256(archive) === NODE_SHA256[platform]) return binary;
  fs.mkdirSync(cache, { recursive: true });
  await download(`https://nodejs.org/dist/${NODE_VERSION}/${name}.tar.gz`, archive);
  if (sha256(archive) !== NODE_SHA256[platform]) { fs.rmSync(archive, { force: true }); throw new Error(`${name}.tar.gz did not match its pinned SHA-256.`); }
  run('tar', ['-xzf', archive, '-C', cache, `${name}/bin/node`]);
  return binary;
}

/**
 * Builds `<name>-v<version>-<platform>.tar.xz` and `.tar.gz` in `outDir`, each holding
 * `<name>-v<version>-<platform>/<name>`. `entry` is the plugin's compiled program entry, which calls
 * runProgramRole() first. `esbuild` is the esbuild module, the plugin's build dependency. The program is
 * run once with no Node.js on PATH before it is packed.
 */
async function buildProgram({ name, version, entry, outDir, esbuild, cache = path.join(os.tmpdir(), 'mainsequence-program-node') }) {
  if (!/^[a-z0-9-]+$/.test(name) || !/^[0-9a-z.-]+$/.test(version)) throw new Error('A program needs a lowercase name and a version.');
  const platform = currentPlatform(), darwin = platform.startsWith('darwin');
  const node = await officialNode(platform, cache);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  try {
    const bundle = path.join(work, 'program.cjs');
    await esbuild.build({ entryPoints: [entry], bundle: true, platform: 'node', target: 'node26', format: 'cjs', outfile: bundle, logLevel: 'warning',
      banner: { js: `globalThis.__MAINSEQUENCE_PROGRAM__ = ${JSON.stringify({ name, version })};` } });
    const folder = `${name}-v${version}-${platform}`, exe = path.join(work, folder, name);
    fs.mkdirSync(path.dirname(exe));
    fs.writeFileSync(path.join(work, 'sea.json'), JSON.stringify({ main: bundle, output: exe, executable: node, disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false }));
    run(node, ['--build-sea', path.join(work, 'sea.json')], { cwd: work });
    fs.chmodSync(exe, 0o755);
    // macOS runs only signed code on Apple silicon: an ad hoc signature, as downloads by curl carry no quarantine.
    if (darwin) run('codesign', ['--sign', '-', '--force', exe]);
    const home = path.join(work, 'home'); fs.mkdirSync(home);
    const printed = run(exe, ['--mainsequence-version'], { env: { PATH: '/usr/bin:/bin', HOME: home } }).trim();
    if (printed !== version) throw new Error(`The ${platform} program printed "${printed}" as its version, not ${version}.`);
    fs.mkdirSync(outDir, { recursive: true });
    const archives = {};
    for (const [ext, flag] of [['tar.xz', '-cJf'], ['tar.gz', '-czf']]) {
      const file = path.join(outDir, `${folder}.${ext}`);
      run('tar', [flag, file, '-C', work, `${folder}/${name}`], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
      archives[`${platform}.${ext}`] = sha256(file);
    }
    return { name, version, platform, archives };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

/** runtime/program.txt for the launcher: the program, where its release is, and every archive's SHA-256. */
function programManifest({ name, version, url, dir }) {
  const lines = ['# MainSequence program for this plugin version, read by runtime/mainsequence-run.sh.', `name ${name}`, `version ${version}`, `url ${url}`];
  for (const platform of PLATFORMS) for (const ext of ARCHIVES) {
    const file = path.join(dir, `${name}-v${version}-${platform}.${ext}`);
    if (!fs.existsSync(file)) throw new Error(`${path.basename(file)} is missing: a release publishes every platform's program.`);
    lines.push(`sha256 ${platform}.${ext} ${sha256(file)}`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { NODE_VERSION, PLATFORMS, ARCHIVES, currentPlatform, buildProgram, programManifest };
