// Builds a MainSequence program for this machine: a plugin's code bundled into one file (esbuild) and
// injected into the official Node.js build as a single executable application (postject). Each plugin's
// release workflow runs it on every platform's own runner, then pins the archives' SHA-256 in the plugin
// (programManifest), which runtime/mainsequence-run.sh checks before it runs a downloaded program.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const NODE_VERSION = 'v24.24.0';
// SHA-256 of each official archive, from https://nodejs.org/dist/v24.24.0/SHASUMS256.txt.
const NODE_SHA256 = {
  'darwin-arm64': 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
  'darwin-x64': '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
  'linux-x64': 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937',
  'linux-arm64': 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8',
};
const PLATFORMS = Object.keys(NODE_SHA256);
const ARCHIVES = ['tar.xz', 'tar.gz'];
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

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
 * runProgramRole() first. `esbuild` is the esbuild module and `postject` the path to postject's CLI,
 * both the plugin's build dependencies. The program is run once with no Node.js on PATH before it is packed.
 */
async function buildProgram({ name, version, entry, outDir, esbuild, postject, cache = path.join(os.tmpdir(), 'mainsequence-program-node') }) {
  if (!/^[a-z0-9-]+$/.test(name) || !/^[0-9a-z.-]+$/.test(version)) throw new Error('A program needs a lowercase name and a version.');
  const platform = currentPlatform(), darwin = platform.startsWith('darwin');
  const node = await officialNode(platform, cache);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  try {
    const bundle = path.join(work, 'program.cjs'), blob = path.join(work, 'program.blob');
    await esbuild.build({ entryPoints: [entry], bundle: true, platform: 'node', target: 'node24', format: 'cjs', outfile: bundle, logLevel: 'warning',
      banner: { js: `globalThis.__MAINSEQUENCE_PROGRAM__ = ${JSON.stringify({ name, version })};` } });
    fs.writeFileSync(path.join(work, 'sea.json'), JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false }));
    run(node, ['--experimental-sea-config', path.join(work, 'sea.json')], { cwd: work });
    const folder = `${name}-v${version}-${platform}`, exe = path.join(work, folder, name);
    fs.mkdirSync(path.dirname(exe)); fs.copyFileSync(node, exe); fs.chmodSync(exe, 0o755);
    if (darwin) run('codesign', ['--remove-signature', exe]);
    run(process.execPath, [postject, exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', FUSE, ...(darwin ? ['--macho-segment-name', 'NODE_SEA'] : [])]);
    // macOS runs only signed code on Apple silicon: an ad hoc signature, as downloads by curl carry no quarantine.
    if (darwin) run('codesign', ['--sign', '-', exe]);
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
