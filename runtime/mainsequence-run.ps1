# Gets a MainSequence plugin's entry point ready on Windows, so nobody has to install Node.js first.
#   powershell -NoProfile -ExecutionPolicy Bypass -File mainsequence-run.ps1 --prepare <entry.js>
# prints "node <path>" or "program <path>". runtime\mainsequence-run.cmd runs the entry point on it:
# Windows PowerShell re-encodes what a program it starts writes, cmd.exe passes it through.
# The plugin is the folder above this script's. What runs, in order, as in mainsequence-run.sh:
# 1. MAINSEQUENCE_NODE: a Node.js 22 or newer to run the entry point on ("program" skips to 3).
# 2. A Node.js 22 or newer already on this machine (PATH, Program Files, Volta, fnm, Scoop): it runs
#    the entry point and nothing is downloaded.
# 3. MainSequence's program for this plugin version and machine, named with its SHA-256 in
#    runtime\program.txt, downloaded once from the plugin's GitHub release (or
#    MAINSEQUENCE_PROGRAM_MIRROR) and kept only if the hash matches and it runs.
# Messages go to stderr; the choice is the only line on stdout. Standard input is never read.
$ErrorActionPreference = 'Stop'
# Windows PowerShell's modules, imported by path: finding a command's module instead takes 10 to 25 seconds
# in the few variables some hosts give a plugin (Codex's MCP servers have no PSModulePath).
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1"
# Invoke-WebRequest's progress display slows a download many times over.
$ProgressPreference = 'SilentlyContinue'
$MinMajor = 22

function Say([string]$Text) { [Console]::Error.WriteLine("MainSequence: $Text") }
function Fail([string]$Text) { Say $Text; exit 127 }

if (-not $env:APPDATA) { Fail 'MainSequence needs APPDATA.' }
$state = Join-Path $env:APPDATA 'MainSequenceCLI'
$here = $PSScriptRoot
$manifest = Join-Path $here 'program.txt'
$install = "Install Node.js $MinMajor or newer"

# Runs a program with no window and no standard input, and returns its exit code, output and first error line.
function Invoke-Quietly([string]$File, [string]$Arguments) {
  $start = New-Object System.Diagnostics.ProcessStartInfo
  $start.FileName = $File; $start.Arguments = $Arguments; $start.UseShellExecute = $false; $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true; $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
  $process = [System.Diagnostics.Process]::Start($start)
  $process.StandardInput.Close()
  $errors = $process.StandardError.ReadToEndAsync()
  $output = $process.StandardOutput.ReadToEnd()
  $process.WaitForExit()
  $first = ($errors.Result -split "`r?`n" | Where-Object { $_ } | Select-Object -First 1)
  $code = $process.ExitCode
  $process.Dispose()
  return @{ Code = $code; Output = $output.Trim(); Error = $first }
}

# A Node executable that runs here and is new enough.
function Test-Usable([string]$Candidate) {
  if (-not $Candidate -or -not (Test-Path -LiteralPath $Candidate -PathType Leaf)) { return $false }
  try { return (Invoke-Quietly $Candidate "-e `"process.exit(Number(process.versions.node.split('.')[0]) >= $MinMajor ? 0 : 1)`"").Code -eq 0 }
  catch { return $false }
}

# A Node 22+ the person already has. Apps started from the Start menu may lack the shell's PATH,
# so the usual install locations are checked too.
function Find-Installed {
  $candidates = @()
  $onPath = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($onPath) { $candidates += $onPath.Source }
  foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) { if ($base) { $candidates += Join-Path $base 'nodejs\node.exe' } }
  if ($env:NVM_SYMLINK) { $candidates += Join-Path $env:NVM_SYMLINK 'node.exe' }
  if ($env:LOCALAPPDATA) { $candidates += Join-Path $env:LOCALAPPDATA 'Volta\bin\node.exe' }
  $fnm = if ($env:FNM_DIR) { $env:FNM_DIR } elseif ($env:APPDATA) { Join-Path $env:APPDATA 'fnm' } else { $null }
  if ($fnm) { $fnm = Join-Path $fnm 'node-versions' }
  if ($fnm -and (Test-Path -LiteralPath $fnm)) {
    $candidates += Get-ChildItem -LiteralPath $fnm -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'installation\node.exe' }
  }
  if ($env:USERPROFILE) { foreach ($app in @('nodejs', 'nodejs-lts')) { $candidates += Join-Path $env:USERPROFILE "scoop\apps\$app\current\node.exe" } }
  foreach ($candidate in $candidates) { if (Test-Usable $candidate) { return $candidate } }
  return $null
}

function Get-Platform {
  # A 32-bit PowerShell on 64-bit Windows names the machine in PROCESSOR_ARCHITEW6432.
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  switch ($arch) { 'AMD64' { return 'win32-x64' } 'ARM64' { return 'win32-arm64' } default { return $null } }
}

# program.txt, written by the plugin's release: "name <name>", "version <x.y.z>", "url <release>",
# and "sha256 <platform>.<archive> <hex>" for each archive.
function Get-Field([string]$Field) {
  foreach ($line in Get-Content -LiteralPath $manifest) { if ($line.StartsWith("$Field ")) { return $line.Substring($Field.Length + 1).Trim() } }
  return ''
}
function Get-Pinned([string]$Archive) {
  foreach ($line in Get-Content -LiteralPath $manifest) {
    $parts = $line -split '\s+'
    if ($parts.Count -eq 3 -and $parts[0] -eq 'sha256' -and $parts[1] -eq $Archive) { return $parts[2].ToLowerInvariant() }
  }
  return ''
}

# The program's path, downloading it once for this version and machine.
function Get-Program {
  if (-not (Test-Path -LiteralPath $manifest)) { Fail "this machine has no Node.js $MinMajor or newer, and this build of the plugin comes without MainSequence's program. $install." }
  $platform = Get-Platform
  if (-not $platform) { Fail "this machine (Windows $env:PROCESSOR_ARCHITECTURE) has no Node.js $MinMajor or newer, and MainSequence has no program for it. $install." }
  $name = Get-Field 'name'; $version = Get-Field 'version'; $base = Get-Field 'url'
  if ($name -notmatch '^[a-z0-9-]+$') { Fail 'program.txt names no valid program.' }
  if ($version -notmatch '^[0-9a-z.-]+$') { Fail 'program.txt names no valid version.' }
  $folder = "$name-v$version-$platform"
  $programs = Join-Path $state 'programs'
  $dir = Join-Path $programs $folder
  $exe = Join-Path $dir "$name.exe"
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { Get-Download $name $version $base $platform $folder $programs $dir $exe }
  try { (Get-Item -LiteralPath $dir).LastWriteTime = Get-Date } catch { }
  return $exe
}

function Get-Download($name, $version, $base, $platform, $folder, $programs, $dir, $exe) {
  $expected = Get-Pinned "$platform.zip"
  if (-not $expected) { Fail "program.txt pins no MainSequence program for $platform." }
  $mirror = if ($env:MAINSEQUENCE_PROGRAM_MIRROR) { $env:MAINSEQUENCE_PROGRAM_MIRROR } else { $base }
  $url = "$($mirror.TrimEnd('/'))/$folder.zip"
  New-Item -ItemType Directory -Force -Path $programs | Out-Null
  # A download stopped by a kill leaves its folder: clear those over an hour old. Programs of other
  # versions go once unused for two weeks; a chat still running one keeps it, as Windows will not delete it.
  Get-ChildItem -LiteralPath $programs -Directory -Force -Filter '.download.*' -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddMinutes(-60) } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  Get-ChildItem -LiteralPath $programs -Directory -Filter "$name-v*" -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -ne $folder -and $_.LastWriteTime -lt (Get-Date).AddDays(-14) } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  $work = Join-Path $programs (".download." + [Guid]::NewGuid().ToString('N').Substring(0, 12))
  New-Item -ItemType Directory -Path $work | Out-Null
  try {
    $archive = Join-Path $work "$folder.zip"
    Say "downloading MainSequence $version for $platform from $url (once for this version, about 30 MB)..."
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive
    } catch { Fail "could not download MainSequence from $url. Check the connection, or install Node.js $MinMajor or newer." }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) {
      Fail 'the downloaded MainSequence program did not match its pinned SHA-256 and was discarded.'
    }
    try {
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [System.IO.Compression.ZipFile]::ExtractToDirectory($archive, $work)
    } catch { Fail 'could not unpack the downloaded MainSequence program.' }
    $unpacked = Join-Path $work "$folder\$name.exe"
    $check = $null
    try { $check = Invoke-Quietly $unpacked '--mainsequence-version' } catch { $check = @{ Code = -1; Output = ''; Error = $_.Exception.Message } }
    if ($check.Output -ne $version) {
      $reason = if ($check.Error) { " ($($check.Error))" } else { '' }
      Fail "the downloaded MainSequence program does not run on this machine$reason. $install."
    }
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    # A session downloading at the same time may have put the program there first, and may be about to run it: keep
    # that one. File.Move renames in one step and fails when the program is there; Move-Item -Force would delete it
    # first, and a session starting it in that moment found no program. Right after the check above ran the new
    # program, an antivirus scanner can still hold it for a moment: try again for 10 seconds.
    for ($try = 1; ; $try++) {
      if (Test-Path -LiteralPath $exe -PathType Leaf) { break }
      try { [System.IO.File]::Move($unpacked, $exe); break }
      catch {
        if (Test-Path -LiteralPath $exe -PathType Leaf) { break }
        if ($try -ge 40) { throw }
        Start-Sleep -Milliseconds 250
      }
    }
  } finally {
    # The program checked above can still be held here too, when another session's is kept: try again for 5 seconds.
    for ($try = 1; $try -le 20; $try++) {
      Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
      if (-not (Test-Path -LiteralPath $work)) { break }
      Start-Sleep -Milliseconds 250
    }
  }
}

function Get-Choice {
  if ($env:MAINSEQUENCE_NODE -and $env:MAINSEQUENCE_NODE -ne 'program') {
    if (-not (Test-Usable $env:MAINSEQUENCE_NODE)) { Fail "MAINSEQUENCE_NODE is $env:MAINSEQUENCE_NODE, which is not Node.js $MinMajor or newer." }
    return "node $env:MAINSEQUENCE_NODE"
  }
  if ($env:MAINSEQUENCE_NODE -ne 'program') { $found = Find-Installed; if ($found) { return "node $found" } }
  return "program $(Get-Program)"
}

if ($args.Count -ne 2 -or $args[0] -ne '--prepare') { Fail 'usage: mainsequence-run.ps1 --prepare <entry.js>; runtime\mainsequence-run.cmd runs the entry point.' }
try { $choice = Get-Choice } catch { Fail "could not get MainSequence ready: $($_.Exception.Message)" }
[Console]::Out.WriteLine($choice)
exit 0
