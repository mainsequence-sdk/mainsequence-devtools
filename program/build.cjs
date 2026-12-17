// Builds a MainSequence program for this machine: a plugin's code bundled into one file (esbuild) and
// built into the official Node.js as a single executable application. Each plugin's
// release workflow runs it on every platform's own runner, then pins the archives' SHA-256 in the plugin
// (programManifest), which runtime/mainsequence-run.sh checks before it runs a downloaded program.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pipeline } = require('node:stream');

// The official Node.js each platform's program is built on, with the SHA-256 of its archive from
// https://nodejs.org/dist/<version>/SHASUMS256.txt. Both are LTS lines.
// - macOS: Node.js 26, which builds the program itself (--build-sea). Injecting it with postject breaks the
//   thread-local storage of Intel Mac builds, which then fail to start.
// - Linux: Node.js 24, injected with postject. Node.js 26's Linux builds need libatomic.so.1, which
//   minimal systems and containers do not have.
// - Windows: Node.js 26, which builds the program itself. Programs are packed as .zip, unsigned.
const NODE = Object.freeze({
  'darwin-arm64': { version: 'v26.15.0', sha256: '6de622de10ad1bd66a25d6d5d9cef09aafc9b9985a79e83dfa0d52f0c93be406', buildSea: true },
  'darwin-x64': { version: 'v26.15.0', sha256: '4cb7bb2d4757f21159359588d340a77df31c6055af4948e0891de910474f7f06', buildSea: true },
  'linux-x64': { version: 'v24.24.0', sha256: 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937', buildSea: false },
  'linux-arm64': { version: 'v24.24.0', sha256: 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8', buildSea: false },
  'win32-x64': { version: 'v26.15.0', sha256: '879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53', buildSea: true },
  'win32-arm64': { version: 'v26.15.0', sha256: 'bc314197252db356d936f0e3d9c5e6f7fe3440769d1e34360994dae99cbdf32b', buildSea: true },
});
const PLATFORMS = Object.keys(NODE);
// The archives of a macOS or Linux program; archivesFor() gives each platform's.
const ARCHIVES = ['tar.xz', 'tar.gz'];
const windowsPlatform = platform => platform.startsWith('win32-');
/** The archives a platform's program is packed in: .zip on Windows, which unpacks it without other tools. */
const archivesFor = platform => windowsPlatform(platform) ? ['zip'] : ARCHIVES;
/** The program's file inside its archive folder. */
const programFile = (name, platform) => windowsPlatform(platform) ? `${name}.exe` : name;
// Windows' own tar (libarchive) reads and writes .zip; a tar earlier on PATH may not.
const windowsTar = () => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
// The libraries every glibc system has. A Linux program that needs any other would not start on a
// minimal system or in a container, so the build stops.
const BASE_LIBRARIES = new Set(['linux-vdso.so.1', 'libc.so.6', 'libm.so.6', 'libdl.so.2', 'libpthread.so.0', 'librt.so.1',
  'libstdc++.so.6', 'libgcc_s.so.1', 'ld-linux-x86-64.so.2', 'ld-linux-aarch64.so.1']);

function currentPlatform() {
  const platform = `${process.platform}-${process.arch}`;
  if (!NODE[platform]) throw new Error(`MainSequence builds no program for ${platform}.`);
  return platform;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${args.join(' ')} failed: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim()}`);
  return result.stdout;
}

// A server can keep a connection open and stop sending. A download silent this long is dropped and tried
// again, so a build fails with a reason instead of waiting forever.
const STALL_MS = 60_000, DOWNLOAD_ATTEMPTS = 3;

function downloadOnce(url, file, { get, stallMs }) {
  return new Promise((resolve, reject) => {
    const request = get(url, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume(); downloadOnce(new URL(response.headers.location, url).href, file, { get, stallMs }).then(resolve, reject); return;
      }
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`${url}: HTTP ${response.statusCode}`)); return; }
      pipeline(response, fs.createWriteStream(file), error => error ? reject(error) : resolve());
    });
    // Rejected first, so the reason is the silence and not the aborted response it leads to.
    request.setTimeout(stallMs, () => { reject(new Error(`${url} sent nothing for ${stallMs / 1000} s`)); request.destroy(); });
    request.on('error', reject);
  });
}

/** Downloads `url` to `file`. `get` and `stallMs` are for tests. */
async function download(url, file, { get = https.get, stallMs = STALL_MS } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await downloadOnce(url, file, { get, stallMs }); }
    catch (error) { if (attempt >= DOWNLOAD_ATTEMPTS) throw new Error(`${error.message}; tried ${attempt} times.`, { cause: error }); }
  }
}

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The official Node.js for this platform, kept in `cache` only if its archive matches the pinned hash. */
async function officialNode(platform, cache) {
  const { version, sha256: pinned } = NODE[platform], windows = windowsPlatform(platform);
  // Node.js names its Windows builds win-<arch>, as .zip with node.exe at the top.
  const name = `node-${version}-${windows ? platform.replace('win32', 'win') : platform}`, ext = windows ? 'zip' : 'tar.gz';
  const archive = path.join(cache, `${name}.${ext}`), member = windows ? `${name}/node.exe` : `${name}/bin/node`, binary = path.join(cache, member);
  if (fs.existsSync(binary) && fs.existsSync(archive) && sha256(archive) === pinned) return binary;
  fs.mkdirSync(cache, { recursive: true });
  await download(`https://nodejs.org/dist/${version}/${name}.${ext}`, archive);
  if (sha256(archive) !== pinned) { fs.rmSync(archive, { force: true }); throw new Error(`${name}.${ext} did not match its pinned SHA-256.`); }
  run(windows ? windowsTar() : 'tar', [windows ? '-xf' : '-xzf', archive, '-C', cache, member]);
  return binary;
}

/** The shared libraries in `ldd`'s output that not every glibc system has. */
function unexpectedLibraries(lddOutput) {
  return lddOutput.split('\n').map(line => line.trim().split(/\s+/)[0]).filter(Boolean)
    .map(library => path.basename(library)).filter(library => !BASE_LIBRARIES.has(library));
}

/**
 * Builds `<name>-v<version>-<platform>.tar.xz` and `.tar.gz` in `outDir`, each holding
 * `<name>-v<version>-<platform>/<name>`. `entry` is the plugin's compiled program entry, which calls
 * runProgramRole() first. `esbuild` is the esbuild module and `postject` the path to postject's CLI, both
 * the plugin's build dependencies; Linux programs are injected with postject. The program is run once with
 * no Node.js on PATH before it is packed.
 */
async function buildProgram({ name, version, entry, outDir, esbuild, postject, cache = path.join(os.tmpdir(), 'mainsequence-program-node') }) {
  if (!/^[a-z0-9-]+$/.test(name) || !/^[0-9a-z.-]+$/.test(version)) throw new Error('A program needs a lowercase name and a version.');
  const platform = currentPlatform(), darwin = platform.startsWith('darwin'), linux = platform.startsWith('linux'), windows = windowsPlatform(platform);
  const { buildSea } = NODE[platform];
  if (!buildSea && !postject) throw new Error(`A ${platform} program is injected with postject: pass the path to its CLI.`);
  const node = await officialNode(platform, cache);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  try {
    const bundle = path.join(work, 'program.cjs');
    await esbuild.build({ entryPoints: [entry], bundle: true, platform: 'node', target: 'node24', format: 'cjs', outfile: bundle, logLevel: 'warning',
      banner: { js: `globalThis.__MAINSEQUENCE_PROGRAM__ = ${JSON.stringify({ name, version })};` } });
    const folder = `${name}-v${version}-${platform}`, file = programFile(name, platform), exe = path.join(work, folder, file);
    fs.mkdirSync(path.dirname(exe));
    const sea = { main: bundle, disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false };
    if (buildSea) {
      fs.writeFileSync(path.join(work, 'sea.json'), JSON.stringify({ ...sea, output: exe, executable: node }));
      run(node, ['--build-sea', path.join(work, 'sea.json')], { cwd: work });
    } else {
      const blob = path.join(work, 'program.blob');
      fs.writeFileSync(path.join(work, 'sea.json'), JSON.stringify({ ...sea, output: blob }));
      run(node, ['--experimental-sea-config', path.join(work, 'sea.json')], { cwd: work });
      fs.copyFileSync(node, exe);
      run(process.execPath, [postject, exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', FUSE]);
    }
    fs.chmodSync(exe, 0o755);
    if (linux) {
      const extra = unexpectedLibraries(run('ldd', [exe]));
      if (extra.length) throw new Error(`The ${platform} program needs ${extra.join(', ')}, which minimal systems do not have.`);
    }
    // macOS runs only signed code on Apple silicon: an ad hoc signature, as downloads by curl carry no quarantine.
    if (darwin) run('codesign', ['--sign', '-', '--force', exe]);
    const home = path.join(work, 'home'); fs.mkdirSync(home);
    // No Node.js on PATH; Windows keeps the system folders a process needs.
    const env = windows ? { PATH: path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), SystemRoot: process.env.SystemRoot, USERPROFILE: home, APPDATA: home, TEMP: home, TMP: home }
      : { PATH: '/usr/bin:/bin', HOME: home };
    const printed = run(exe, ['--mainsequence-version'], { env }).trim();
    if (printed !== version) throw new Error(`The ${platform} program printed "${printed}" as its version, not ${version}.`);
    fs.mkdirSync(outDir, { recursive: true });
    const archives = {};
    for (const ext of archivesFor(platform)) {
      const archive = path.join(outDir, `${folder}.${ext}`);
      if (ext === 'zip') run(windowsTar(), ['-a', '-cf', archive, '-C', work, `${folder}/${file}`]);
      else run('tar', [ext === 'tar.xz' ? '-cJf' : '-czf', archive, '-C', work, `${folder}/${file}`], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
      archives[`${platform}.${ext}`] = sha256(archive);
    }
    return { name, version, platform, archives };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

/** runtime/program.txt for the launcher: the program, where its release is, and every archive's SHA-256. */
function programManifest({ name, version, url, dir }) {
  const lines = ['# MainSequence program for this plugin version, read by runtime/mainsequence-run.sh and .ps1.', `name ${name}`, `version ${version}`, `url ${url}`];
  for (const platform of PLATFORMS) for (const ext of archivesFor(platform)) {
    const file = path.join(dir, `${name}-v${version}-${platform}.${ext}`);
    if (!fs.existsSync(file)) throw new Error(`${path.basename(file)} is missing: a release publishes every platform's program.`);
    lines.push(`sha256 ${platform}.${ext} ${sha256(file)}`);
  }
  return lines.join('\n') + '\n';
}

/** The Node.js version a platform's program runs on. */
const nodeVersion = platform => NODE[platform].version;

module.exports = { PLATFORMS, ARCHIVES, archivesFor, programFile, currentPlatform, nodeVersion, unexpectedLibraries, download, buildProgram, programManifest };
