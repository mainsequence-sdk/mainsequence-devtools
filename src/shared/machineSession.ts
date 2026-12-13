/**
 * The developer's Main Sequence session on this machine.
 *
 * One session per backend lives in the operating system credential store. The Main Sequence Python
 * CLI and the Command Center SDK CLI read and write the same record, so a login made here, or with
 * either CLI, serves all three. The record and the way each store is reached must stay equal to
 * theirs.
 */

import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { normalizeBackendUrl } from './config';
import { CREDENTIAL_STORE_FAILURES, type CredentialStoreFailureReason } from './credentialStoreFailure';

export const SESSION_SERVICE = 'MainSequenceCLI.auth';
const SESSION_RECORD_VERSION = 1;
// Old versions of the Python CLI wrote one account for every backend.
const UNSCOPED_ACCOUNT = 'default';

const SECURITY_PROGRAM = '/usr/bin/security';
const SECURITY_ITEM_NOT_FOUND = 44;
const STORE_TIMEOUT_MS = 10_000;
// Windows PowerShell's first start on a cold machine can take more than 10 seconds, and Credential
// Manager never waits for the user, so it gets longer.
const WINDOWS_STORE_TIMEOUT_MS = 60_000;
// `security -i` reads one command per line into a 4,096-character buffer and cuts a longer line:
// the first part runs with a truncated secret and the rest runs as another command.
const SECURITY_STDIN_LINE_LIMIT = 4000;
const SAFE_ENTRY_NAME = /^[A-Za-z0-9._@-]+$/;
// The comment attribute of every Keychain entry the Main Sequence tools write. Attributes are
// readable without consent, the secret is not: the mark tells, before the secret is asked for, that
// `security` wrote the entry and may read it without a dialog.
const SECURITY_ENTRY_MARK = 'MainSequenceCLI.session.v1';
const SECURITY_COMMENT_ATTRIBUTE = /^\s*"icmt"<blob>="([^"]*)"\s*$/m;
// The Python CLI keeps its Secret Service item under this attribute and replaces only an item
// that carries it. Writing the same attributes makes every tool replace one item in place.
const SECRET_SERVICE_APPLICATION = 'Python keyring library';

/** The credential store exists and could not be read or written. */
export class CredentialStoreError extends Error {
  constructor(message: string, readonly reason?: CredentialStoreFailureReason) {
    super(message);
    this.name = 'CredentialStoreError';
  }
}

/** The entry was written by a program this one may not ask for it without a consent dialog. */
export class ForeignEntryError extends CredentialStoreError {
  constructor() {
    super(
      'The Keychain entry was written by another version of the Main Sequence tools. Asking for it would show a consent dialog in every process, so it is not read.', 'FOREIGN_ENTRY'
    );
    this.name = 'ForeignEntryError';
  }
}

/** One named credential store of the operating system. */
export interface CredentialStore {
  readonly name: string;
  read(service: string, account: string): string | null;
  write(service: string, account: string, secret: string): void;
  remove(service: string, account: string): boolean;
}

export type MachineSession = {
  username: string;
  access: string;
  refresh: string;
};

type ProgramResult = { status: number | null; stdout: string; stderr: string; error?: Error & { code?: string } };
export type ProgramRunner = (
  program: string,
  args: string[],
  options: { input?: string; encoding: 'utf8'; timeout: number; windowsHide: boolean }
) => ProgramResult;

function runProgram(
  run: ProgramRunner,
  program: string,
  args: string[],
  input?: string,
  timeout = STORE_TIMEOUT_MS,
  slow = `The credential store did not answer within ${timeout / 1000} seconds. It was waiting for the user: the entry belongs to another program, or the store is locked.`
): ProgramResult {
  const result = run(program, args, {
    input: input ?? '',
    encoding: 'utf8',
    timeout,
    windowsHide: true
  });
  if (result.error) {
    throw new CredentialStoreError(
      result.error.code === 'ETIMEDOUT'
        ? slow
        : 'The credential store program could not be run.',
      result.error.code === 'ETIMEDOUT' ? 'HELPER_TIMEOUT'
        : result.error.code === 'ENOENT' ? 'HELPER_UNAVAILABLE'
        : result.error.code === 'EACCES' || result.error.code === 'EPERM' ? 'ACCESS_DENIED' : 'HELPER_FAILED'
    );
  }
  return result;
}

function decodeSecuritySecret(output: string): string {
  // `security -w` prints printable ASCII as it is and anything else as hexadecimal. The record is
  // JSON, so a value made only of hexadecimal digits is the second form.
  const value = output.endsWith('\n') ? output.slice(0, -1) : output;
  if (value && value.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(value)) {
    const decoded = Buffer.from(value, 'hex').toString('utf8');
    if (!decoded.includes('�')) return decoded;
  }
  return value;
}

/**
 * The login Keychain through Apple's `security` program, which is one program for every runtime.
 *
 * Asking `security` for the secret of an entry that another program wrote shows a consent dialog,
 * in every process that starts. The secret is therefore asked for only when the entry carries the
 * tools' mark. Any other entry is left alone until a login replaces it.
 */
function createMacOsKeychain(run: ProgramRunner): CredentialStore {
  const readable = new Set<string>();
  const key = (service: string, account: string) => `${service}\n${account}`;

  function remove(service: string, account: string): boolean {
    const result = runProgram(run, SECURITY_PROGRAM, ['delete-generic-password', '-s', service, '-a', account]);
    readable.delete(key(service, account));
    if (result.status === SECURITY_ITEM_NOT_FOUND) return false;
    if (result.status !== 0) {
      throw new CredentialStoreError(`The Keychain entry could not be deleted (security exit ${result.status}).`);
    }
    return true;
  }

  return {
    name: 'macOS Keychain',
    read(service, account) {
      readable.delete(key(service, account));
      // Attributes only: this shows no dialog, whoever wrote the entry.
      const inspected = runProgram(run, SECURITY_PROGRAM, ['find-generic-password', '-s', service, '-a', account]);
      if (inspected.status === SECURITY_ITEM_NOT_FOUND) return null;
      if (inspected.status !== 0) {
        throw new CredentialStoreError(`The Keychain entry could not be inspected (security exit ${inspected.status}).`);
      }
      if (SECURITY_COMMENT_ATTRIBUTE.exec(inspected.stdout)?.[1] !== SECURITY_ENTRY_MARK) {
        throw new ForeignEntryError();
      }
      const result = runProgram(run, SECURITY_PROGRAM, ['find-generic-password', '-s', service, '-a', account, '-w']);
      if (result.status === SECURITY_ITEM_NOT_FOUND) return null;
      if (result.status !== 0) {
        throw new CredentialStoreError(`The Keychain entry could not be read (security exit ${result.status}).`);
      }
      readable.add(key(service, account));
      return decodeSecuritySecret(result.stdout);
    },
    write(service, account, secret) {
      if (!SAFE_ENTRY_NAME.test(service) || !SAFE_ENTRY_NAME.test(account)) {
        throw new CredentialStoreError('Unsupported Keychain entry name.');
      }
      const line = `add-generic-password -U -s ${service} -a ${account} -j ${SECURITY_ENTRY_MARK} -X ${Buffer.from(secret, 'utf8').toString('hex')}\n`;
      if (line.length > SECURITY_STDIN_LINE_LIMIT) {
        throw new CredentialStoreError('The session record is too long to store through the Keychain helper.');
      }
      // An entry this process read is updated in place, so another process never finds it
      // missing. Any other entry is removed first: updating one that another program created
      // would wait for the user's consent, and removing it does not.
      if (readable.has(key(service, account))) {
        try {
          if (runProgram(run, SECURITY_PROGRAM, ['-i'], line).status === 0) return;
        } catch {
          // Fall through to remove and add.
        }
      }
      remove(service, account);
      // Never report this call's output: on a parse error it echoes the line.
      const result = runProgram(run, SECURITY_PROGRAM, ['-i'], line);
      if (result.status !== 0) {
        throw new CredentialStoreError(`The Keychain entry could not be written (security exit ${result.status}).`);
      }
      readable.add(key(service, account));
    },
    remove
  };
}

// SearchItems returns object paths, never passwords. Only diagnose the account being
// read. An unrelated locked collection is normal, as are duplicate unlocked items.
function lockedKeyring(run: ProgramRunner, service: string, account: string): CredentialStoreError | null {
  try {
    const result = run('/usr/bin/busctl', [
      '--user', '--json=short', 'call', 'org.freedesktop.secrets', '/org/freedesktop/secrets',
      'org.freedesktop.Secret.Service', 'SearchItems', 'a{ss}', '2', 'service', service, 'username', account
    ], { encoding: 'utf8', timeout: 1000, windowsHide: true });
    if (result.error || result.status !== 0) return null;
    const { type, data } = JSON.parse(result.stdout);
    if (type !== 'aoao' || !Array.isArray(data) || data.length !== 2) return null;
    const [available, locked] = data;
    if (!Array.isArray(available) || available.length || !Array.isArray(locked) || !locked.length ||
        !locked.every(item => typeof item === 'string' && item.startsWith('/'))) return null;
    const login = locked.every(item => item.startsWith('/org/freedesktop/secrets/collection/login/'));
    return new CredentialStoreError(login
      ? 'The Linux Login keyring is locked. Open Passwords and Keys, select Login and choose Unlock. If no prompt appears, save your work, sign out of Linux and log back in with your password. Then retry the connection.'
      : 'The Linux keyring holding your MainSequence session is locked. Unlock it in your desktop password manager, then retry the connection.', 'LOCKED');
  } catch {
    // Older busctl versions and other Secret Service implementations still support lookup.
    return null;
  }
}

/** Secret Service through `secret-tool`, the program the desktop's libsecret ships. */
function createSecretService(run: ProgramRunner, program: string, canInspect: boolean): CredentialStore {
  function call(args: string[], input?: string): ProgramResult {
    const result = runProgram(run, program, args, input);
    // `secret-tool` exits 1 both for "no such item" and for an unreachable service. Only the
    // second one says something on standard error.
    const complaint = (result.stderr || '').slice(0, 8192).trim();
    if (result.status !== 0 && (complaint || result.status !== 1)) {
      // Recognize established diagnostics; never forward stderr, addresses or secrets.
      // A missing environment variable alone does not prove failure: libsecret may
      // discover a valid bus through the desktop. Classify only after helper failure.
      const reason: CredentialStoreFailureReason = /org\.freedesktop\.Secret\.Error\.IsLocked|collection is locked|cannot unlock/i.test(complaint) ? 'LOCKED'
        : /org\.freedesktop\.DBus\.Error\.AccessDenied|permission denied|access denied/i.test(complaint) ? 'ACCESS_DENIED'
        : /org\.freedesktop\.DBus\.Error\.(?:ServiceUnknown|NameHasNoOwner)|name org\.freedesktop\.secrets was not provided/i.test(complaint) ? 'SERVICE_UNAVAILABLE'
        : /(?:cannot|unable to) autolaunch.*(?:D-Bus|dbus)|failed to connect to (?:the )?(?:session|D-Bus|dbus) bus|could not connect: (?:no such file or directory|connection refused)/i.test(complaint) ? 'SESSION_UNAVAILABLE'
        : 'HELPER_FAILED';
      throw new CredentialStoreError(CREDENTIAL_STORE_FAILURES[reason], reason);
    }
    return result;
  }

  return {
    name: 'Secret Service',
    read(service, account) {
      // Avoid waiting on an invisible desktop unlock dialog. Retry always checks again.
      const locked = canInspect && lockedKeyring(run, service, account);
      if (locked) throw locked;
      // The exact item the tools write, and then any item another program stored for the entry.
      for (const extra of [['application', SECRET_SERVICE_APPLICATION], []]) {
        const result = call(['lookup', 'service', service, 'username', account, ...extra]);
        if (result.status === 0 && result.stdout) return result.stdout;
      }
      return null;
    },
    write(service, account, secret) {
      const result = call(
        [
          'store',
          `--label=Password for '${account}' on '${service}'`,
          'service',
          service,
          'username',
          account,
          'application',
          SECRET_SERVICE_APPLICATION
        ],
        secret
      );
      if (result.status !== 0) {
        throw new CredentialStoreError(`The Secret Service entry could not be written (secret-tool exit ${result.status}).`);
      }
    },
    remove(service, account) {
      return call(['clear', 'service', service, 'username', account]).status === 0;
    }
  };
}

// Windows Credential Manager limits a generic credential's secret to 5 × 512 bytes.
const WINDOWS_SECRET_LIMIT = 2560;
// Reads, writes and deletes generic credentials as the keyring library's WinVaultKeyring does, which
// the Python CLI uses on Windows: the newest account under the service's own target, any earlier
// account moved to "<account>@<service>", secrets as UTF-16. One request on stdin, one answer on
// stdout, both JSON with secrets in base64, so no console code page touches them.
const WINDOWS_CREDENTIAL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
# Imported by path: finding a command's module instead takes 10 to 25 seconds in the few variables some
# hosts give a plugin (Codex's MCP servers have no PSModulePath), past this store's time limit.
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1"
Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MainSequenceCredential {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWriteW(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr buffer);
  const int GENERIC = 1, NOT_FOUND = 1168;
  public static object[] Read(string target) {
    IntPtr pointer;
    if (!CredReadW(target, GENERIC, 0, out pointer)) {
      int error = Marshal.GetLastWin32Error();
      if (error == NOT_FOUND) return null;
      throw new System.ComponentModel.Win32Exception(error);
    }
    try {
      CREDENTIAL credential = (CREDENTIAL)Marshal.PtrToStructure(pointer, typeof(CREDENTIAL));
      byte[] blob = new byte[credential.CredentialBlobSize];
      if (blob.Length > 0) Marshal.Copy(credential.CredentialBlob, blob, 0, blob.Length);
      return new object[] { credential.UserName ?? "", blob };
    } finally { CredFree(pointer); }
  }
  public static void Write(string target, string user, byte[] blob) {
    CREDENTIAL credential = new CREDENTIAL();
    credential.Type = GENERIC; credential.TargetName = target; credential.UserName = user;
    credential.Comment = "Stored using python-keyring"; credential.Persist = 3;
    credential.CredentialBlobSize = blob.Length;
    credential.CredentialBlob = Marshal.AllocHGlobal(Math.Max(blob.Length, 1));
    try {
      Marshal.Copy(blob, 0, credential.CredentialBlob, blob.Length);
      if (!CredWriteW(ref credential, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(credential.CredentialBlob); }
  }
  public static void Delete(string target) {
    if (!CredDeleteW(target, GENERIC, 0)) {
      int error = Marshal.GetLastWin32Error();
      if (error != NOT_FOUND) throw new System.ComponentModel.Win32Exception(error);
    }
  }
}
'@
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$service = [string]$request.service; $account = [string]$request.account; $compound = "$account@$service"
function Decode([byte[]]$blob) {
  # UTF-16 as keyring writes it; UTF-8 when the bytes are not UTF-16, as keyring reads them.
  try { return (New-Object System.Text.UnicodeEncoding($false, $false, $true)).GetString($blob) }
  catch { return [System.Text.Encoding]::UTF8.GetString($blob) }
}
$answer = @{}
try {
  switch ($request.op) {
    'read' {
      $found = [MainSequenceCredential]::Read($service)
      if (-not $found -or $found[0] -ne $account) { $found = [MainSequenceCredential]::Read($compound) }
      if ($found) { $answer.secret = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes((Decode $found[1]))) }
    }
    'write' {
      $existing = [MainSequenceCredential]::Read($service)
      if ($existing) { [MainSequenceCredential]::Write("$($existing[0])@$service", $existing[0], $existing[1]) }
      $secret = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$request.secret))
      [MainSequenceCredential]::Write($service, $account, [System.Text.Encoding]::Unicode.GetBytes($secret))
    }
    'remove' {
      $answer.removed = $false
      foreach ($target in @($service, $compound)) {
        $existing = [MainSequenceCredential]::Read($target)
        if ($existing -and $existing[0] -eq $account) { [MainSequenceCredential]::Delete($target); $answer.removed = $true }
      }
    }
  }
} catch { $answer.error = $_.Exception.Message }
[Console]::Out.Write(($answer | ConvertTo-Json -Compress))
`;

/** The PowerShell every supported Windows has, by its full path so that PATH cannot replace it. */
export function windowsPowerShell(env: Record<string, string | undefined>): string {
  const root = env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * Windows Credential Manager, reached through Windows PowerShell, with the entries the Python CLI's
 * keyring library writes there.
 */
function createWindowsCredentialManager(run: ProgramRunner, powershell: string): CredentialStore {
  function call(request: Record<string, string>): { secret?: string; removed?: boolean } {
    const result = runProgram(
      run,
      powershell,
      // Encoded, as Windows PowerShell rewrites the quotes of a script given in -Command.
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WINDOWS_CREDENTIAL_SCRIPT, 'utf16le').toString('base64')],
      JSON.stringify(request),
      WINDOWS_STORE_TIMEOUT_MS,
      `Windows Credential Manager did not answer within ${WINDOWS_STORE_TIMEOUT_MS / 1000} seconds: Windows PowerShell did not finish.`
    );
    let answer: { secret?: string; removed?: boolean; error?: string } | undefined;
    try {
      answer = JSON.parse(result.stdout || '');
    } catch {
      answer = undefined;
    }
    if (result.status !== 0 || !answer || typeof answer !== 'object') {
      const complaint = (result.stderr || '').trim().split('\n')[0] || `exit ${result.status}`;
      throw new CredentialStoreError(`Windows Credential Manager could not be reached: ${complaint}`);
    }
    if (answer.error) throw new CredentialStoreError(`Windows Credential Manager: ${answer.error}`);
    return answer;
  }

  return {
    name: 'Windows Credential Manager',
    read(service, account) {
      const { secret } = call({ op: 'read', service, account });
      return typeof secret === 'string' ? Buffer.from(secret, 'base64').toString('utf8') : null;
    },
    write(service, account, secret) {
      const size = Buffer.byteLength(secret, 'utf16le');
      if (size > WINDOWS_SECRET_LIMIT) {
        throw new CredentialStoreError(`The session is ${size} bytes, more than the ${WINDOWS_SECRET_LIMIT} bytes Windows Credential Manager keeps.`);
      }
      call({ op: 'write', service, account, secret: Buffer.from(secret, 'utf8').toString('base64') });
    },
    remove(service, account) {
      return call({ op: 'remove', service, account }).removed === true;
    }
  };
}

function isExecutableFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * This system's credential store, or null when the extension can reach none. macOS, Linux and
 * Windows each use one named store, reached through a program of the system, so every runtime on
 * the machine sees the same entry.
 */
export function openCredentialStore(options: {
  platform?: string;
  env?: Record<string, string | undefined>;
  run?: ProgramRunner;
  isExecutable?: (candidate: string) => boolean;
} = {}): CredentialStore | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? (spawnSync as unknown as ProgramRunner);
  const isExecutable = options.isExecutable ?? isExecutableFile;

  if (platform === 'darwin') {
    return isExecutable(SECURITY_PROGRAM) ? createMacOsKeychain(run) : null;
  }
  if (platform === 'linux') {
    for (const directory of (env.PATH || '').split(':')) {
      if (!directory) continue;
      const candidate = path.posix.join(directory, 'secret-tool');
      if (isExecutable(candidate)) return createSecretService(run, candidate, isExecutable('/usr/bin/busctl'));
    }
  }
  if (platform === 'win32') {
    // On Windows an executable check is an existence check.
    const powershell = windowsPowerShell(env);
    return isExecutable(powershell) ? createWindowsCredentialManager(run, powershell) : null;
  }
  return null;
}

function requireBackend(backend: string): string {
  const normalized = normalizeBackendUrl(backend);
  if (!normalized) throw new Error('MainSequence backend URL is required.');
  return normalized;
}

/** The account that holds the session of one backend. Every tool computes it the same way. */
export function sessionAccount(backend: string): string {
  const digest = crypto.createHash('sha256').update(requireBackend(backend), 'utf8').digest('hex');
  return `${UNSCOPED_ACCOUNT}.${digest.slice(0, 16)}`;
}

function parseRecord(raw: string, backend: string): MachineSession | null {
  let record: any;
  try {
    record = JSON.parse(raw);
  } catch {
    throw new CredentialStoreError('The saved session record is not valid.', 'INVALID_RECORD');
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new CredentialStoreError('The saved session record is not valid.', 'INVALID_RECORD');
  }
  // `v` is written, not checked: the Python and Command Center CLIs read a record by its fields,
  // and the three readers must accept the same records.
  // A record written before the backend was part of it carries none.
  const recordedBackend = typeof record.backend === 'string' ? record.backend.trim() : '';
  if (recordedBackend && normalizeBackendUrl(recordedBackend) !== requireBackend(backend)) return null;
  const session = {
    username: typeof record.username === 'string' ? record.username : '',
    access: typeof record.access === 'string' ? record.access : '',
    refresh: typeof record.refresh === 'string' ? record.refresh : ''
  };
  return session.access || session.refresh ? session : null;
}

/** Read the saved session of one backend, or null. */
export function readSession(store: CredentialStore, backend: string): MachineSession | null {
  for (const account of [sessionAccount(backend), UNSCOPED_ACCOUNT]) {
    const raw = store.read(SESSION_SERVICE, account);
    if (!raw) continue;
    const session = parseRecord(raw, backend);
    if (session) return session;
  }
  return null;
}

/** Save the session of one backend. */
export function saveSession(store: CredentialStore, backend: string, session: MachineSession): void {
  const json = JSON.stringify({
    v: SESSION_RECORD_VERSION,
    backend: requireBackend(backend),
    username: session.username || '',
    access: session.access || '',
    refresh: session.refresh || ''
  });
  // ASCII only, as the Python CLI writes it, so every store returns the same bytes.
  const ascii = json.replace(/[\u007f-￿]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  store.write(SESSION_SERVICE, sessionAccount(backend), ascii);
}

/**
 * Remove the saved session of one backend. Missing state is success.
 *
 * The legacy unscoped entry goes too, unread, as the Python and Command Center CLIs remove it:
 * deleting needs no consent, while reading an entry another program wrote is refused on macOS
 * and would make the logout fail.
 */
export function clearSession(store: CredentialStore, backend: string): boolean {
  let removed = false;
  for (const account of [sessionAccount(backend), UNSCOPED_ACCOUNT]) {
    removed = store.remove(SESSION_SERVICE, account) || removed;
  }
  return removed;
}
