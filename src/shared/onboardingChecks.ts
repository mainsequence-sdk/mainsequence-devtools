import * as fs from 'fs/promises';
import { HostServices, SessionService, ToolingError } from './models';
import { canonicalRepositoryDir, findLocalRepository, listRepositories, projectContext, readProjectEnv, repositoriesFolder, repositorySetupInfo } from './repositories';
import type { CodeRepository } from './repositoryModels';
import { repositorySshKeyIdentity } from './repositoryIdentity';
import { requireBackend } from './session';
import type { OnboardingChecklist, OnboardingClient, OnboardingStep } from './onboarding';

/**
 * What devtools can see of a step the platform cannot: the person's computer. The platform records a
 * repository's runs and deployments, but not whether the repository is set up here, so that step is
 * checked here and marked done once every check passes.
 */

export type OnboardingCheckItem = {
  key: 'repository' | 'copy' | 'connection';
  label: string;
  done: boolean;
  /** Why it is not done yet, or what to do; null once it is. */
  detail: string | null;
};
export type OnboardingCheck = {
  stepKey: string;
  items: OnboardingCheckItem[];
  /** True when every check passes. */
  passed: boolean;
  /** True when this read marked the step done. */
  marked: boolean;
  repositoryUid: string | null;
  repositoryName: string | null;
  /** The copy on this computer; null without one. */
  root: string | null;
  /** The branch and folder `setup` takes when there is no copy yet; null when it cannot run. */
  setup: { branch: string; destination: string } | null;
  /** True when the copy only needs the Main Sequence address in its `.env`, which `env-cleanup` writes. */
  connect: boolean;
};

const settled = (step: OnboardingStep) => step.turnedOff || step.status === 'done';

/** The repository of the step: the one the platform names by UID, else the only one with exactly its name. */
async function findRepository(session: SessionService, backend: string, step: OnboardingStep): Promise<CodeRepository | null> {
  const matches = (await listRepositories(session, backend)).filter(repository =>
    step.repositoryUid ? repository.uid === step.repositoryUid : repository.code_repository_name === step.repositoryName);
  return matches.length === 1 ? matches[0] : null;
}

/** Whether the folder is a copy of the repository: its Git origin, not its name, says so. */
async function copyAt(host: HostServices, root: string, identity: string, backend: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  try {
    const context = await projectContext(host, root, backend, undefined, env, signal);
    return context.repositoryIdentity === identity ? context : null;
  } catch (error) {
    if (error instanceof ToolingError && ['PROJECT_NOT_FOUND', 'INVALID_GIT_CONTEXT'].includes(error.code)) return null;
    throw error;
  }
}

export async function checkRepositorySetup(step: OnboardingStep, input: { backend: string; baseDir: string; copy?: string }, options: { host: HostServices; session: SessionService; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<OnboardingCheck> {
  const { host, session, env, signal } = options, name = step.repositoryName;
  const items: OnboardingCheckItem[] = [
    { key: 'repository', label: 'Repository on Main Sequence', done: false, detail: null },
    { key: 'copy', label: 'Copy on this computer', done: false, detail: null },
    { key: 'connection', label: 'Copy connected to Main Sequence', done: false, detail: null },
  ];
  const [repositoryItem, copyItem, connectionItem] = items;
  const answer = (extra: Partial<OnboardingCheck> = {}): OnboardingCheck => ({ stepKey: step.key, items, passed: items.every(item => item.done), marked: false,
    repositoryUid: null, repositoryName: name, root: null, setup: null, connect: false, ...extra });
  if (!name && !step.repositoryUid) { repositoryItem.detail = 'The platform names no repository for this step yet.'; return answer(); }
  const repository = await findRepository(session, input.backend, step);
  if (!repository) { repositoryItem.detail = `${name || 'The repository'} is not in your organization yet. Create it in Command Center${name ? ' with exactly this name' : ''}.`; return answer(); }
  const found = { repositoryUid: repository.uid, repositoryName: repository.code_repository_name };
  const names = repository.branches.map(branch => branch.repository_branch), branch = names.includes('main') ? 'main' : names[0];
  if (!branch) { repositoryItem.detail = 'It has no branch on Main Sequence yet.'; return answer(found); }
  let info: Awaited<ReturnType<typeof repositorySetupInfo>>;
  try { info = await repositorySetupInfo(session, input.backend, repository.uid, branch); }
  catch (error) {
    // Still being created: the person waits, and nothing failed.
    if (!(error instanceof ToolingError) || error.code !== 'INVALID_REQUEST') throw error;
    repositoryItem.detail = error.message; return answer(found);
  }
  if (!info.binding.git_ssh_url) { repositoryItem.detail = 'It is not linked to GitHub yet.'; return answer(found); }
  repositoryItem.done = true;
  const identity = repositorySshKeyIdentity(info.binding.git_ssh_url).identity;
  // Where setup looks too: a checkout already in either repositories folder is used, never cloned again.
  const base = repositoriesFolder(input.baseDir), place = [base, info.orgSlug, repository.uid, repository.code_repository_name] as const;
  const destination = await findLocalRepository(...place) ?? canonicalRepositoryDir(...place);
  // The folder the host knows comes first: a copy anywhere on this computer counts.
  let copy: Awaited<ReturnType<typeof copyAt>> = null;
  for (const root of [input.copy, destination]) if (root && !copy) copy = await copyAt(host, root, identity, input.backend, env, signal);
  if (!copy) {
    const taken = await fs.lstat(destination).then(() => true).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error; });
    if (taken) copyItem.detail = `${destination} exists and is not a working copy of this repository. Move it away, then set the repository up.`;
    return answer({ ...found, setup: taken ? null : { branch, destination } });
  }
  copyItem.done = true;
  const endpoint = (await readProjectEnv(copy.root)).MAINSEQUENCE_ENDPOINT;
  const connected = (() => { try { return !!endpoint && requireBackend(endpoint) === input.backend; } catch { return false; } })();
  if (!connected) connectionItem.detail = 'This copy does not name your Main Sequence address yet.';
  else if (!names.includes(copy.branch)) connectionItem.detail = `Its branch ${copy.branch} is not on Main Sequence.`;
  else connectionItem.done = true;
  return answer({ ...found, root: copy.root, connect: !connected });
}

/**
 * `onboarding-check`: reads the checklist and checks the step here. Once every check passes the step is
 * marked done, unless `mark` is false, as after the person chose to do it again.
 */
export async function runOnboardingCheck(request: { stepKey: string; baseDir: string; copy?: string; mark?: boolean }, client: OnboardingClient, options: { host: HostServices; session: SessionService; env: NodeJS.ProcessEnv; signal?: AbortSignal }): Promise<{ checklist: OnboardingChecklist; check: OnboardingCheck | null; stale: boolean }> {
  const checklist = await client.read();
  const step = checklist.steps.find(item => item.key === request.stepKey);
  // Settled meanwhile, or not one devtools can see: there is nothing to check.
  if (!step?.localCheck || settled(step)) return { checklist, check: null, stale: !step };
  const check = await checkRepositorySetup(step, { backend: client.backend, baseDir: request.baseDir, copy: request.copy }, options);
  if (!check.passed || request.mark === false || !step.actions.some(item => item.action === 'mark_done')) return { checklist, check, stale: false };
  const marked = await client.act(step.key, 'mark_done');
  return { checklist: marked.checklist, check: { ...check, marked: !marked.stale }, stale: marked.stale };
}
