/**
 * Which tools have signed in with the shared machine session, per backend and person.
 *
 * Every tool shares one machine session per backend (`machineSession.ts`). A tool with its own
 * client id signs in once under that id, so the platform records that the person connected it.
 * After that it uses the shared session like every other tool. This file remembers those sign-ins.
 * It holds no secret: backend URLs, a username and client ids.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { mainSequenceStateDirectory } from './stateDirectory';

/** The client id of the terminal command lines, and of any host that names none. */
export const DEFAULT_CLIENT_ID = 'mainsequence-cli';
const CLIENT_ID = /^[a-z][a-z0-9-]{2,63}$/;
const FILE_VERSION = 1;
const MAX_BACKENDS = 64;
const MAX_CLIENTS = 16;

type Entry = { username: string; clients: string[] };

export function validClientId(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_ID.test(value);
}

export function clientSignInsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(mainSequenceStateDirectory(env), 'client-sign-ins.json');
}

async function readEntries(file: string): Promise<Record<string, Entry>> {
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); } catch { return {}; }
  try {
    const value = JSON.parse(raw);
    const backends = value && typeof value === 'object' && value.backends && typeof value.backends === 'object' && !Array.isArray(value.backends) ? value.backends : {};
    const entries: Record<string, Entry> = {};
    for (const [backend, entry] of Object.entries<any>(backends)) {
      if (!entry || typeof entry.username !== 'string' || !Array.isArray(entry.clients)) continue;
      entries[backend] = { username: entry.username, clients: entry.clients.filter(validClientId).slice(0, MAX_CLIENTS) };
    }
    return entries;
  } catch { return {}; }
}

/** The client ids that signed in with the saved session of `backend` while `username` was signed in. */
export async function signedInClients(file: string, backend: string, username: string): Promise<string[]> {
  const entry = (await readEntries(file))[backend];
  return entry && entry.username === username ? entry.clients : [];
}

/**
 * Remember that `clientId` signed in to `backend` as `username`. A sign-in by another person starts
 * the list again. Two tools that record at the same moment can lose one entry; that tool then asks
 * for one more sign-in, which is the only cost.
 */
export async function recordClientSignIn(file: string, backend: string, username: string, clientId: string): Promise<void> {
  const entries = await readEntries(file);
  const previous = entries[backend];
  const clients = previous && previous.username === username ? previous.clients.filter(id => id !== clientId) : [];
  delete entries[backend];
  // Newest backend last, so the oldest is dropped first when the file is full.
  entries[backend] = { username, clients: [...clients, clientId].slice(-MAX_CLIENTS) };
  const kept = Object.fromEntries(Object.entries(entries).slice(-MAX_BACKENDS));
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ v: FILE_VERSION, backends: kept }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
