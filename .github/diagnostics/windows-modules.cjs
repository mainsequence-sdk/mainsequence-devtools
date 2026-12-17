// Temporary: which module path or import makes Windows PowerShell run a script quickly in Codex's MCP environment.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const system32 = path.join(process.env.SystemRoot, 'System32'), home = path.join(system32, 'WindowsPowerShell', 'v1.0');
const powershell = path.join(home, 'powershell.exe');
console.log('runner PSModulePath:', process.env.PSModulePath);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms modules '));
const imports = `Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1"; Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Management\\Microsoft.PowerShell.Management.psd1"\r\n`;
const scripts = {
  exit: 'exit 0',
  join: "$x = Join-Path 'a' 'b'; exit 0",
  json: "$x = '{}' | ConvertFrom-Json; exit 0",
  addtype: "Add-Type -TypeDefinition 'public static class MsProbe { public static int One() { return 1; } }'; exit 0",
  'import+json+join': imports + "$x = '{}' | ConvertFrom-Json; $y = Join-Path 'a' 'b'; exit 0",
  'import+addtype': imports + "Add-Type -TypeDefinition 'public static class MsProbe2 { public static int One() { return 1; } }'; exit 0",
};
for (const [name, text] of Object.entries(scripts)) fs.writeFileSync(path.join(dir, `${name}.ps1`), text);
const keep = ['PATH', 'PATHEXT', 'SHELL', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'USERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'POWERSHELL', 'PWSH'];
const codex = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.includes(key.toUpperCase())));
const envs = {
  'codex': codex,
  'codex+v1.0': { ...codex, PSModulePath: path.join(home, 'Modules') },
  'codex+programfiles+v1.0': { ...codex, PSModulePath: `${path.join(process.env.ProgramFiles, 'WindowsPowerShell', 'Modules')};${path.join(home, 'Modules')}` },
  'codex+runner': { ...codex, PSModulePath: process.env.PSModulePath },
  'full': process.env,
};
for (const [label, env] of Object.entries(envs)) for (const name of Object.keys(scripts)) {
  const start = Date.now();
  const r = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, `${name}.ps1`)], { env, encoding: 'utf8', input: '' });
  console.log(`${label.padEnd(26)} ${name.padEnd(18)} ${Date.now() - start}ms exit ${r.status}${r.status ? ' ' + (r.stderr || r.stdout).split('\n')[0] : ''}`);
}
