import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ToolingError } from './models';
import { mainSequenceStateDirectory } from './stateDirectory';
import { INSIGHTS_SKILL_NAME } from './insightsSkill';

/**
 * Main Sequence insights: a mode a person turns on so that their code assistant says, at the end
 * of an answer, which installed skills it read, which Main Sequence pieces it used and why.
 *
 * Devtools owns the three things every host shares: the person's choice (one file in the shared
 * state directory, so turning the mode on in one host turns it on in the others), the detection
 * of a Main Sequence project (the skills its libraries copied under `.agents/skills/`), and the
 * words a host gives the model while the mode is on. A host only decides how those words reach
 * its model. Nothing here reads a session or makes a network request.
 */

export const INSIGHTS_ACTIONS = ['insights'] as const;
export type InsightsRequest = {
  action: 'insights';
  /** Accepted like every action's, and unused: the mode has no backend. */
  backend?: string;
  /** Turns the mode on or off; left out, the action only reports. */
  mode?: 'on' | 'off';
  /** The folder the conversation works in, to report what the mode would add there. */
  root?: string;
};
export function isInsightsAction(action: unknown): action is InsightsRequest['action'] {
  return typeof action === 'string' && (INSIGHTS_ACTIONS as readonly string[]).includes(action);
}

/** One folder of skills under `.agents/skills/`, as its `PINNED_FROM.txt` describes it. */
export type InsightsSkillSource = {
  /** The folder's name under `.agents/skills/`. */
  namespace: string;
  /** The library that copied the skills, or null for guidance the project wrote itself. */
  library: string | null;
  /** The library version the skills were copied from. */
  version: string | null;
  /** The library's own command that copies its skills again. */
  refreshCommand: string | null;
};
/** A library installed in the project's environment whose skills are not under `.agents/skills/`. */
export type InsightsMissingSkills = { namespace: string; library: string; refreshCommand: string };
export type InsightsProject = {
  /** The folder that holds `.agents/skills/` or the project's environment. */
  root: string;
  sources: InsightsSkillSource[];
  missing: InsightsMissingSkills[];
};
export type InsightsStatus = {
  enabled: boolean;
  /** Where the choice is kept. */
  file: string;
  /** What was found for the request's `root`; null without one, or when it is no Main Sequence project. */
  project: InsightsProject | null;
  /** The words a host gives its model now: null while the mode is off or outside a Main Sequence project. */
  instruction: string | null;
};
export type InsightsOptions = { file?: string; env?: NodeJS.ProcessEnv; homeDir?: string };

/** The section's title, so that a host can recognise or style it. */
export const INSIGHTS_SECTION_TITLE = 'Main Sequence insights';

const MAX_SOURCES = 12;
const NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// A pin file is project content that ends up in the model's instructions: only plain names,
// versions and command lines pass, and anything else is left out.
const LIBRARY = /^@?[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+!_-]{0,39}$/;
const COMMAND = /^[A-Za-z0-9][A-Za-z0-9 ._/=:@-]{0,119}$/;
/** Libraries whose installed package devtools can recognise when their skills were never copied. */
const LIBRARIES: readonly (InsightsMissingSkills & { python?: string; node?: string })[] = [
  { namespace: 'mainsequence', library: 'mainsequence', python: 'mainsequence', refreshCommand: 'mainsequence code-repository update-agent-skills' },
  { namespace: 'metatables', library: 'mainsequence-metatable', python: 'metatables', refreshCommand: 'metatables copy-metatables-skills' },
  { namespace: 'ms_tau_sdk', library: 'ms-tau-sdk', python: 'ms_tau_sdk', refreshCommand: 'ms-tau skills sync --path .' },
  { namespace: 'ms_markets', library: 'ms-markets', python: 'msm', refreshCommand: 'msm copy-msm-skills --path .' },
  { namespace: 'command-center', library: '@dev-mainsequence/command-center-sdk', node: '@dev-mainsequence/command-center-sdk', refreshCommand: 'command-center-sdk skills install' },
];
/** The skills the platform publishes carry their own kind of pin: an owner and no library. */
const PLATFORM = { library: 'the Main Sequence platform', refreshCommand: 'mainsequence code-repository update-platform-skills --path .' };

export function insightsPreferencePath(options: InsightsOptions = {}): string {
  return options.file ?? path.join(mainSequenceStateDirectory(options.env, options.homeDir), 'insights.json');
}

/** The person's choice; off until they turn it on. A file that cannot be read safely is reported, not guessed. */
export async function readInsightsPreference(options: InsightsOptions = {}): Promise<{ enabled: boolean }> {
  const file = insightsPreferencePath(options);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 10_000) throw new Error();
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.enabled !== 'boolean') throw new Error();
    return { enabled: value.enabled };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { enabled: false };
    throw new ToolingError('STORE_ERROR', 'The Main Sequence insights setting could not be read. Turn the mode on or off again to replace it.');
  }
}

/** Saves the choice for every host on this machine, replacing the file whole. */
export async function writeInsightsPreference(enabled: boolean, options: InsightsOptions = {}): Promise<{ enabled: boolean }> {
  if (typeof enabled !== 'boolean') throw new ToolingError('INVALID_REQUEST', 'Insights are turned on or off.');
  const file = insightsPreferencePath(options), temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(temporary, JSON.stringify({ schema: 1, enabled }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, file);
  } catch {
    throw new ToolingError('PERSISTENCE_FAILED', 'The Main Sequence insights setting could not be saved.');
  } finally { await fs.rm(temporary, { force: true }).catch(() => undefined); }
  return { enabled };
}

async function isDirectory(target: string): Promise<boolean> {
  return fs.stat(target).then(stat => stat.isDirectory(), () => false);
}
async function exists(target: string): Promise<boolean> {
  return fs.lstat(target).then(() => true, () => false);
}

/** `key=value` lines, as the libraries write them. Unknown keys and unsafe values are ignored. */
async function readPin(directory: string): Promise<Pick<InsightsSkillSource, 'library' | 'version' | 'refreshCommand'>> {
  const pin = { library: null as string | null, version: null as string | null, refreshCommand: null as string | null };
  try {
    const file = path.join(directory, 'PINNED_FROM.txt'), stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 100_000) return pin;
    for (const line of (await fs.readFile(file, 'utf8')).split(/\r?\n/)) {
      const at = line.indexOf('=');
      if (at < 1) continue;
      const key = line.slice(0, at), value = line.slice(at + 1).trim();
      if (key === 'library_name' && LIBRARY.test(value)) pin.library = value;
      else if (key === 'owner' && value === 'platform') { pin.library ??= PLATFORM.library; pin.refreshCommand ??= PLATFORM.refreshCommand; }
      else if (key === 'pinned_version' && VERSION.test(value)) pin.version = value;
      else if (key === 'command' && COMMAND.test(value)) pin.refreshCommand = value;
    }
  } catch { /* a folder without a readable pin is the project's own guidance */ }
  return pin;
}

async function installedLibraries(root: string): Promise<Set<string>> {
  const found = new Set<string>(), packages: string[] = [path.join(root, '.venv', 'Lib', 'site-packages')];
  for (const name of await fs.readdir(path.join(root, '.venv', 'lib')).catch(() => [] as string[])) {
    if (/^python\d/.test(name)) packages.push(path.join(root, '.venv', 'lib', name, 'site-packages'));
  }
  for (const library of LIBRARIES) {
    if (library.node && await isDirectory(path.join(root, 'node_modules', ...library.node.split('/')))) found.add(library.namespace);
    for (const directory of library.python ? packages : []) if (await isDirectory(path.join(directory, library.python!))) found.add(library.namespace);
  }
  return found;
}

/**
 * What makes a folder a Main Sequence project for this mode: skills a library copied under
 * `.agents/skills/` (each with its `PINNED_FROM.txt`), or a known library installed in the
 * project's `.venv` whose skills were never copied. The search starts at `root` and goes up to
 * the checkout's own folder, never above it. Null when neither is found.
 */
export async function findInsightsProject(root: string): Promise<InsightsProject | null> {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) return null;
  let base = path.resolve(root), found = '';
  for (let level = 0, current = base; level < 24; level++) {
    if (await isDirectory(path.join(current, '.agents', 'skills'))) { found = current; break; }
    const parent = path.dirname(current);
    // A checkout (a `.git` folder, or a worktree's `.git` file) is the project: its parents are other people's folders.
    if (await exists(path.join(current, '.git'))) { found = current; break; }
    if (parent === current) break;
    current = parent;
  }
  if (found) base = found;
  const skills = path.join(base, '.agents', 'skills'), sources: InsightsSkillSource[] = [];
  const names = (await fs.readdir(skills, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isDirectory() && NAMESPACE.test(entry.name)).map(entry => entry.name).sort();
  for (const namespace of names.slice(0, MAX_SOURCES)) sources.push({ namespace, ...await readPin(path.join(skills, namespace)) });
  const installed = await installedLibraries(base);
  const missing = LIBRARIES.filter(library => installed.has(library.namespace) && !names.includes(library.namespace))
    .map(({ namespace, library, refreshCommand }) => ({ namespace, library, refreshCommand }));
  // The project's own guidance alone says nothing about Main Sequence.
  if (!sources.some(source => source.library) && !missing.length) return null;
  return { root: base, sources, missing };
}

/**
 * The words a host gives its model for one turn while the mode is on. They are short on purpose:
 * a host repeats them with every prompt, and the `mainsequence-insights` skill holds the rest.
 * They bind only the reply to a prompt that carries them, so a host that stops sending them has
 * turned the mode off without another message. `brief` is the reminder for a conversation that
 * already carries the full words: a host that knows it sent them once can repeat only that.
 */
export function insightsInstruction(project: InsightsProject, options: { brief?: boolean } = {}): string {
  if (options.brief) {
    return `${INSIGHTS_SECTION_TITLE} mode is on: end a reply that used Main Sequence or followed an installed skill with the "${INSIGHTS_SECTION_TITLE}" section `
      + `(the skills you really read, what you used, why it is built this way, good to know), as the ${INSIGHTS_SKILL_NAME} skill describes. `
      + 'A later message without this line means the mode is off.';
  }
  const sources = project.sources.map(source => `- ${source.namespace}: ${source.library
    ? `copied from ${source.library}${source.version ? ' ' + source.version : ''}` : "this project's own guidance"}`);
  const missing = project.missing.map(item => `- ${item.library} is installed, but its skills are not in .agents/skills/${item.namespace}/. `
    + `Say so when the work needs them. Its own command copies them: ${item.refreshCommand}. Run it only when the person asks.`);
  return [
    `${INSIGHTS_SECTION_TITLE} mode is on: the person wants to see what happens behind the scenes, and may be new to Main Sequence and not a software engineer.`,
    `When your reply chooses, creates, changes, runs or recommends something of Main Sequence (a Job, schedule, API, Agent, table, migration, release, secret, access rule and the like), or follows a rule from an installed skill, end it with a section titled "${INSIGHTS_SECTION_TITLE}", six lines at most, in plain language:`,
    '- Skills I read: only the skills you really opened for this reply, each with the library it came from; "none" when you opened none.',
    '- What I used: each piece by its product name, with one sentence saying what it is the first time it appears.',
    "- Why it is built this way: the need it answers, the alternative you did not choose, and whether the platform requires it or it is this project's convention.",
    '- Good to know: what the person will see, or has to do, because of it.',
    'Leave the section out when the reply touched nothing of Main Sequence, and never invent a reason.',
    `The ${INSIGHTS_SKILL_NAME} skill has the wording: read it before the first such section.`,
    'These lines apply to the reply to the message that carries them. A later message without them means the mode is off.',
    ...(sources.length ? ['Skills in this project, under .agents/skills/:', ...sources] : []),
    ...missing,
  ].join('\n');
}

/**
 * The fast path for a host's prompt hook: the instruction when the mode is on and `root` is a
 * Main Sequence project, else null. It never throws; a setting that cannot be read adds nothing.
 */
export async function insightsContext(root: string, options: InsightsOptions & { brief?: boolean } = {}): Promise<string | null> {
  try {
    if (!(await readInsightsPreference(options)).enabled) return null;
    const project = await findInsightsProject(root);
    return project ? insightsInstruction(project, { brief: options.brief }) : null;
  } catch { return null; }
}

export function validateInsightsRequest(request: InsightsRequest): void {
  if (request.backend !== undefined && typeof request.backend !== 'string') throw new ToolingError('INVALID_REQUEST', 'Backend must be a URL string.');
  if (request.mode !== undefined && request.mode !== 'on' && request.mode !== 'off') throw new ToolingError('INVALID_REQUEST', 'Insights are turned on or off.');
  if (request.root !== undefined && (typeof request.root !== 'string' || !request.root.trim() || request.root.includes('\0'))) throw new ToolingError('INVALID_REQUEST', 'The project folder must be a path.');
}

function projectSummary(project: InsightsProject | null, enabled: boolean, asked: boolean): string {
  if (!asked) return '';
  if (!project) return ' This folder is not a Main Sequence project, so nothing is added here.';
  const libraries = project.sources.filter(source => source.library).map(source => `${source.library}${source.version ? ' ' + source.version : ''}`);
  const missing = project.missing.length ? ` Installed without their skills: ${project.missing.map(item => item.library).join(', ')}.` : '';
  return ` ${libraries.length ? `This folder has skills from ${libraries.join(', ')}.` : 'This folder has no library skills yet.'}${missing}${enabled ? '' : ' Turn insights on to see them explained.'}`;
}

/** Turns the mode on or off when asked, then reports it and what it adds in the request's folder. */
export async function runInsightsAction(request: InsightsRequest, options: InsightsOptions = {}): Promise<{ status: 'success'; summary: string; data: InsightsStatus }> {
  const { enabled } = request.mode ? await writeInsightsPreference(request.mode === 'on', options) : await readInsightsPreference(options);
  const project = request.root ? await findInsightsProject(request.root) : null;
  const state = enabled
    ? `${INSIGHTS_SECTION_TITLE} are on: in a Main Sequence project, answers end with a short section naming the skills and platform pieces used and why.`
    : `${INSIGHTS_SECTION_TITLE} are off.`;
  return { status: 'success', summary: state + projectSummary(project, enabled, request.root !== undefined),
    data: { enabled, file: insightsPreferencePath(options), project, instruction: enabled && project ? insightsInstruction(project) : null } };
}
