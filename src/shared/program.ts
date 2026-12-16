/** MainSequence programs: a plugin's code and Node.js in one executable (a Node.js single executable
 * application), built for each platform and downloaded by the plugin where the machine has no
 * Node.js 22 or newer. The same code runs either way; this module covers what differs. */
import { isProgram, runSharedTransportWorker } from './sharedTransport';

export { isProgram };

/** Written into each program by its build (program/build.cjs): which program and plugin version it is. */
export function programInfo(): { name: string; version: string } | undefined {
  const info = (globalThis as { __MAINSEQUENCE_PROGRAM__?: { name: string; version: string } }).__MAINSEQUENCE_PROGRAM__;
  return info && typeof info.name === 'string' && typeof info.version === 'string' ? info : undefined;
}

/** What a program does besides its plugin's entry points: the per-user HTTP worker it starts as
 * itself, and the version check the launcher runs after a download. Call it first in a program's
 * entry; when it returns true the role ran and the entry points must not. */
export function runProgramRole(argv: string[] = process.argv): boolean {
  if (argv[2] === '--shared-http-worker' && argv[3]) { runSharedTransportWorker(argv[3]); return true; }
  if (argv[2] === '--mainsequence-version') { process.stdout.write(`${programInfo()?.version ?? ''}\n`); return true; }
  return false;
}

/** The installed plugin's folder. A program does not live there, so the launcher names it in
 * MAINSEQUENCE_PLUGIN_ROOT; code run by Node.js from the plugin falls back to its own location. */
export function pluginRoot(fallback: string): string {
  return process.env.MAINSEQUENCE_PLUGIN_ROOT || fallback;
}
