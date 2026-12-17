// Temporary: how long Windows PowerShell and the launcher take to start under different environments.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const system32 = path.join(process.env.SystemRoot, 'System32');
const powershell = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms timing '));
fs.mkdirSync(path.join(dir, 'runtime')); fs.mkdirSync(path.join(dir, 'dist'));
for (const f of ['mainsequence-run.ps1', 'mainsequence-run.cmd']) fs.copyFileSync(path.join('runtime', f), path.join(dir, 'runtime', f));
fs.writeFileSync(path.join(dir, 'dist', 'entry.js'), '');
const pick = keys => Object.fromEntries(Object.entries(process.env).filter(([k]) => keys.includes(k.toUpperCase())));
const codexKeys = ['PATH', 'PATHEXT', 'SHELL', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'USERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'POWERSHELL', 'PWSH'];
const minimal = { ...pick(['SYSTEMROOT', 'PATHEXT', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PROCESSOR_ARCHITECTURE']), PATH: system32 };
const envs = { full: process.env, codex: pick(codexKeys), minimal };
for (const extra of ['PSMODULEPATH', 'WINDIR', 'SYSTEMDRIVE', 'PROGRAMDATA', 'PROGRAMFILES', 'USERNAME', 'ALLUSERSPROFILE', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'OS']) envs[`minimal+${extra}`] = { ...minimal, ...pick([extra]) };
const time = (argv, env) => { const start = Date.now(); const r = spawnSync(argv[0], argv.slice(1), { env, cwd: dir, encoding: 'utf8', input: '' }); return `${Date.now() - start}ms exit ${r.status}${r.status ? ' ' + (r.stderr || '').split('\n')[0] : ''}`; };
const commands = {
  'node -e': [process.execPath, '-e', ''],
  'cmd exit': [path.join(system32, 'cmd.exe'), '/d', '/c', 'exit 0'],
  'powershell exit': [powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'exit 0'],
  'ps1 --prepare': [powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'runtime', 'mainsequence-run.ps1'), '--prepare', 'dist/entry.js'],
};
for (const [name, env] of Object.entries(envs)) {
  const withNode = { ...env, MAINSEQUENCE_NODE: process.execPath };
  for (const [label, argv] of Object.entries(commands)) console.log(`${name.padEnd(30)} ${label.padEnd(16)} ${time(argv, withNode)} | again ${time(argv, withNode)}`);
}
