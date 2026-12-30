import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HostServices, SessionService, SetupPlan, ToolingError } from './models';
import { OrganizationProjectClient, projectUid } from './organizationProjects';
import { canonicalRepositoryDir, findLocalRepository, projectContext, repositoriesFolder, repositorySetupInfo, safeSlug } from './repositories';
import { ExecutionState, setupRepository, withProjectLock, projectEnvironment } from './projects';
import { repositorySshKeyIdentity } from './repositoryIdentity';
import { requireBackend } from './session';

type Input = { backend: string; environmentUid: string; projectUid: string; baseDir: string; instructionsFile?: 'AGENTS.md' | 'CLAUDE.md' };
type Options = { host: HostServices; session: SessionService; env: NodeJS.ProcessEnv; signal?: AbortSignal; state: ExecutionState };
type Checkout = { repositoryUid: string; branchUid: string; name: string; branch: string; path: string; sourcePath: string };
export type OrganizationProjectWorkspace = { root: string; name: string; projectUid: string; environmentUid: string; repositories: Checkout[]; claudeUrl: string };

function workspaceName(name: string): string {
  // Claude displays the folder basename. Keep the actual name, including case and spaces.
  if (!name || name.trim() !== name || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)
    || name === '.' || name === '..' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
    || Buffer.byteLength(name) > 200 || ['repositories', '.mainsequence-project.json'].includes(name.toLowerCase())) {
    throw new ToolingError('INVALID_REQUEST', 'The project name must be usable as a local folder name. Rename the project before setting it up.');
  }
  return name;
}

async function readManifest(file: string): Promise<any> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new ToolingError('INVALID_REQUEST', 'The project workspace manifest must be an ordinary file.');
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { throw new ToolingError('INVALID_REQUEST', 'The project workspace manifest is unreadable.'); }
}

/** Read prepared membership, not a claim that any running Claude session has attached it. */
export async function readOrganizationProjectWorkspace(root: string): Promise<OrganizationProjectWorkspace & { backend: string }> {
  if (!path.isAbsolute(root)) throw new ToolingError('INVALID_REQUEST', 'Choose an absolute project workspace folder.');
  root = path.resolve(root);
  await ordinaryDirectory(root);
  const manifest = await readManifest(path.join(root, '.mainsequence-project.json'));
  const container = path.dirname(root);
  const canonical = await readManifest(path.join(container, '.mainsequence-project.json'));
  if (manifest.schemaVersion !== 2 || manifest.status !== 'ready' || manifest.root !== root
    || path.basename(root) !== workspaceName(manifest.name) || JSON.stringify(manifest) !== JSON.stringify(canonical)
    || !Array.isArray(manifest.repositories) || !manifest.repositories.length) {
    throw new ToolingError('INVALID_REQUEST', 'Set up this project again before opening its workspace.');
  }
  projectUid(manifest.projectUid); projectUid(manifest.environmentUid); requireBackend(manifest.backend);
  const paths = new Set<string>(), branches = new Set<string>();
  for (const row of manifest.repositories) {
    projectUid(row.repositoryUid); projectUid(row.branchUid);
    const relative = typeof row.path === 'string' ? path.relative(path.join(container, 'repositories'), row.path) : '';
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || !path.isAbsolute(row.path) || paths.has(row.path) || branches.has(row.branchUid)
      || typeof row.branch !== 'string' || !row.branch || /[\r\n\0]/.test(row.branch)) {
      throw new ToolingError('INVALID_REQUEST', 'The project repository membership is invalid. Set up this project again.');
    }
    paths.add(row.path); branches.add(row.branchUid);
    await ordinaryDirectory(row.path);
    await ordinaryDirectory(path.join(row.path, '.git'));
    if (!await exists(path.join(row.path, '.git'))) throw new ToolingError('INVALID_REQUEST', 'A project checkout is missing. Set up this project again.');
  }
  const url = new URL('claude://code/new'); url.searchParams.set('folder', root);
  return { root, name: manifest.name, backend: manifest.backend, projectUid: manifest.projectUid,
    environmentUid: manifest.environmentUid, repositories: manifest.repositories, claudeUrl: url.href };
}

async function exists(file: string): Promise<boolean> { return fs.lstat(file).then(() => true).catch((error: any) => { if (error.code === 'ENOENT') return false; throw error; }); }
async function ordinaryDirectory(directory: string, create = false): Promise<void> {
  const resolved = path.resolve(directory), parent = path.dirname(resolved);
  if (parent !== resolved) await ordinaryDirectory(parent, create);
  const stat = await fs.lstat(resolved).catch((error: any) => { if (error.code === 'ENOENT') return undefined; throw error; });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new ToolingError('INVALID_REQUEST', `Use ordinary directories for the project workspace: ${resolved}`);
  if (!stat && create) {
    await fs.mkdir(resolved).catch((error: any) => { if (error.code !== 'EEXIST') throw error; });
    await ordinaryDirectory(resolved);
  }
}
async function atomicJson(file: string, value: unknown) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); await fs.rename(temp, file); }
  finally { await fs.rm(temp, { force: true }); }
}
async function namedDirectory(parent: string, name: string, uid: string): Promise<string> {
  await ordinaryDirectory(parent);
  const names = await exists(parent) ? (await fs.readdir(parent)).filter(value => value === uid || value.endsWith(`-${uid}`)) : [];
  if (names.length > 1) throw new ToolingError('INVALID_REQUEST', `Multiple workspace folders match ${uid}. Resolve the duplicate folders first.`);
  return path.join(parent, names[0] || `${safeSlug(name)}-${uid}`);
}

/** The project's container in the older layout described below, when it is still there. */
async function hashedContainer(projectsRoot: string, container: string, uid: string): Promise<string | undefined> {
  if (await exists(container) || !await exists(projectsRoot)) return undefined;
  const found: string[] = [];
  for (const entry of await fs.readdir(projectsRoot)) {
    if (!/^[0-9a-f]{16}$/.test(entry)) continue;
    const parent = path.join(projectsRoot, entry), stat = await fs.lstat(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    for (const name of await fs.readdir(parent)) if (name === uid || name.endsWith(`-${uid}`)) found.push(path.join(parent, name));
  }
  if (!found.length) return undefined;
  if (found.length > 1) throw new ToolingError('INVALID_REQUEST', `Multiple workspace folders match ${uid}. Resolve the duplicate folders first.`);
  const from = found[0];
  await ordinaryDirectory(from);
  if (!await exists(path.join(from, '.mainsequence-project.json'))) throw new ToolingError('INVALID_REQUEST', `${from} has no project manifest. Move or remove it before setting up this project.`);
  return from;
}
/**
 * Earlier versions kept each project one level deeper, in a folder named after a hash of the backend address:
 * `organization-projects/<16 hex>/<project>-<uid>`. The UID in the name already keeps projects of different
 * backends apart, so this moves the project's container up beside the others and rewrites the paths its
 * manifests record. Its checkouts are standalone clones (`--dissociate`), so moving them keeps Git intact.
 * The emptied hash folder is removed; anything else in it stays.
 */
async function adoptHashedContainer(projectsRoot: string, container: string, uid: string, backend: string, state: ExecutionState, progress?: (message: string) => void) {
  const from = await hashedContainer(projectsRoot, container, uid);
  if (!from) return;
  const manifest = await readManifest(path.join(from, '.mainsequence-project.json'));
  if (manifest.backend !== backend || manifest.projectUid !== uid) throw new ToolingError('INVALID_REQUEST', 'This workspace belongs to another project or backend.');
  const moved = (value: unknown) => typeof value === 'string' && (value === from || value.startsWith(from + path.sep)) ? path.join(container, path.relative(from, value)) : value;
  const updated = { ...manifest, ...(typeof manifest.root === 'string' ? { root: moved(manifest.root) } : {}),
    ...(Array.isArray(manifest.repositories) ? { repositories: manifest.repositories.map((row: any) => ({ ...row, path: moved(row?.path) })) } : {}) };
  progress?.(`Moving the project workspace to ${container}.`);
  state.mutationStarted = true;
  await fs.rename(from, container);
  await atomicJson(path.join(container, '.mainsequence-project.json'), updated);
  if (typeof updated.root === 'string' && await exists(path.join(updated.root, '.mainsequence-project.json'))) {
    const rootManifest = await readManifest(path.join(updated.root, '.mainsequence-project.json'));
    if (JSON.stringify(rootManifest) === JSON.stringify(manifest)) await atomicJson(path.join(updated.root, '.mainsequence-project.json'), updated);
  }
  await fs.rmdir(path.dirname(from)).catch(() => {});
}

/**
 * The folders a project's setup uses and what is in them, with every check that can refuse it. The plan shows this and
 * setup carries it out. Only `adopt` writes: it moves a container from the older layout, which the plan reads in place.
 */
async function inspectProject(input: Input, options: Options, adopt: boolean) {
  const { session, signal, state } = options;
  const backend = requireBackend(input.backend), environmentUid = projectUid(input.environmentUid), uid = projectUid(input.projectUid);
  const env = projectEnvironment({ backend }, options.env);
  // Apply the same environment to nested Git helpers, including context and .env setup.
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') && key !== 'GIT_SSH_COMMAND') delete env[key];
  const host: HostServices = { ...options.host, runProcess: spec => options.host.runProcess({ ...spec, env: spec.env ?? env }) };
  if (typeof input.baseDir !== 'string' || !input.baseDir.trim() || /[\r\n\0]/.test(input.baseDir)) throw new ToolingError('INVALID_REQUEST', 'Choose a repositories base folder in General.');
  // Resolve the base once (macOS /tmp and home aliases are legitimate). Children must be ordinary directories.
  let base = repositoriesFolder(input.baseDir);
  if (await exists(base)) base = await fs.realpath(base);
  const client = new OrganizationProjectClient(session, backend, signal);
  const { project, branches } = await client.getProject(environmentUid, uid);
  const displayName = workspaceName(project.name);
  if (!branches.length) throw new ToolingError('INVALID_REQUEST', 'This project has no accessible branches to set up.');
  if (branches.length !== project.code_repository_branch_uids.length) throw new ToolingError('API_ERROR', 'Project membership changed. Refresh it before setting up locally.');
  const infos = [];
  for (const branch of branches) {
    signal?.throwIfAborted();
    const info = await repositorySetupInfo(session, backend, branch.code_repository_uid, branch.repository_branch);
    if (info.branch.uid !== branch.uid) throw new ToolingError('API_ERROR', 'The selected project branch identity changed.');
    infos.push(info);
  }
  const org = infos[0].orgSlug;
  if (infos.some(info => info.orgSlug !== org)) throw new ToolingError('API_ERROR', 'The project repositories belong to different organizations.');
  // The UID identifies the storage container, never the folder opened/displayed by Claude.
  // Repositories are siblings of the named workspace: /add-dir must register each one,
  // instead of treating nested checkouts as already covered by the working directory.
  const projectsRoot = path.join(base, org, 'organization-projects');
  const container = await namedDirectory(projectsRoot, project.name, uid);
  if (adopt) await adoptHashedContainer(projectsRoot, container, uid, backend, state, host.progress);
  // Where the container is now: the plan of a project in the older layout reads it there, before setup moves it.
  const here = await hashedContainer(projectsRoot, container, uid) ?? container;
  const root = path.join(here, displayName);
  const manifestPath = path.join(here, '.mainsequence-project.json');
  await ordinaryDirectory(here);
  let prior: any;
  if (await exists(manifestPath)) {
    prior = await readManifest(manifestPath);
    if (![1, 2].includes(prior.schemaVersion) || prior.backend !== backend || prior.projectUid !== uid || prior.environmentUid !== environmentUid) throw new ToolingError('INVALID_REQUEST', 'This workspace belongs to another project or backend.');
  } else if (await exists(here) && (await fs.readdir(here)).length) throw new ToolingError('INVALID_REQUEST', 'The workspace folder already contains unmanaged files. Choose another base folder.');
  await ordinaryDirectory(root);
  if (await exists(root) && (await fs.readdir(root)).length && prior?.root !== root) throw new ToolingError('INVALID_REQUEST', 'The named workspace folder already contains files. Resolve the folder collision before retrying.');

  const run = async (cwd: string, args: string[], mutation = false) => {
    signal?.throwIfAborted(); if (mutation) state.mutationStarted = true;
    const result = await host.runProcess({ executable: 'git', args, cwd, env, signal, timeoutMs: 120_000 });
    if (result.cancelled) throw new ToolingError('CANCELLED', 'Project setup was cancelled. Completed checkouts are retained.');
    if (result.exitCode !== 0) throw new ToolingError('PROCESS_FAILED', `Git could not ${args[0]} in ${cwd}. Existing files were preserved; inspect the checkout before retrying.`);
    return result.stdout.trim();
  };
  const repositories: Checkout[] = [];
  for (const info of infos) {
    const branch = info.branch;
    const canonical = canonicalRepositoryDir(base, org, info.repository.uid, info.repository.code_repository_name);
    await ordinaryDirectory(path.dirname(canonical));
    const sourcePath = await findLocalRepository(base, org, info.repository.uid, info.repository.code_repository_name) ?? canonical;
    const repositoryFolder = await namedDirectory(path.join(here, 'repositories'), info.repository.code_repository_name, info.repository.uid);
    const target = await namedDirectory(repositoryFolder, branch.repository_branch, branch.uid);
    for (const candidate of [sourcePath, target]) {
      await ordinaryDirectory(candidate);
      if (!await exists(candidate)) continue;
      const gitDir = path.join(candidate, '.git');
      if (!await exists(gitDir) || (await fs.lstat(gitDir)).isSymbolicLink() || !(await fs.lstat(gitDir)).isDirectory()) throw new ToolingError('INVALID_REQUEST', 'Project setup requires standalone repository checkouts.');
      const origin = await run(candidate, ['remote', 'get-url', 'origin']);
      if (repositorySshKeyIdentity(origin).identity !== repositorySshKeyIdentity(info.binding.git_ssh_url || '').identity) throw new ToolingError('INVALID_GIT_CONTEXT', `The checkout origin does not match ${info.repository.code_repository_name}.`);
      if (candidate === target && await run(candidate, ['symbolic-ref', '--short', 'HEAD']) !== branch.repository_branch && await run(candidate, ['status', '--porcelain'])) throw new ToolingError('INVALID_REQUEST', `Commit or stash changes in ${candidate} before switching its branch.`);
    }
    repositories.push({ repositoryUid: info.repository.uid, branchUid: branch.uid, name: info.repository.code_repository_name, branch: branch.repository_branch, path: target, sourcePath });
  }
  return { backend, environmentUid, uid, env, host, base, project, container, here, root, manifestPath, prior, repositories, run };
}

/**
 * `organization-project-setup-plan`: where setup puts the project, by its full path, and what goes there. Reads only.
 * It names the project's one folder rather than every checkout inside it, and the only folder outside it that setup fills.
 */
export async function organizationProjectSetupPlan(input: Input, options: Options): Promise<SetupPlan> {
  const { project, container, here, prior, repositories, run } = await inspectProject(input, options, false);
  const lines: string[] = [];
  for (const row of repositories) {
    const there = await exists(row.path);
    const switches = there && await run(row.path, ['symbolic-ref', '--short', 'HEAD']) !== row.branch;
    lines.push(`${row.name} · ${row.branch}${switches ? ' (switches to this branch)' : prior && !there ? ' (new)' : ''}`);
  }
  const facts: SetupPlan['facts'] = [{ label: 'Folder', value: container }, { label: 'Repositories', value: lines.join('\n') }];
  // Setup also keeps one ordinary copy of each repository, which the project's own clones start from.
  const missing = new Map<string, string>();
  for (const row of repositories) if (!await exists(row.sourcePath)) missing.set(row.sourcePath, row.name);
  if (missing.size) {
    const all = missing.size === new Set(repositories.map(row => row.sourcePath)).size;
    facts.push({ label: `A shared copy of ${all ? 'each repository' : [...missing.values()].join(', ')} goes in`, value: path.dirname([...missing.keys()][0]) });
  }
  const notes = [prior && 'Your changes in existing folders are kept.', here !== container && `This project moves here from ${here}.`].filter(Boolean);
  return { title: `Set up ${project.name} locally`, folder: container, facts, ...(notes.length ? { note: notes.join(' ') } : {}) };
}

/** Stable, independent branch checkouts. No reset, stash, force checkout, deletion or automatic pull. */
export async function setupOrganizationProject(input: Input, options: Options): Promise<OrganizationProjectWorkspace> {
  const { session, signal, state } = options;
  if (input.instructionsFile !== undefined && !['AGENTS.md','CLAUDE.md'].includes(input.instructionsFile)) throw new ToolingError('INVALID_REQUEST','Choose AGENTS.md or CLAUDE.md instructions.');
  const { backend, environmentUid, uid, env, host, base, project, container, root, manifestPath, prior, repositories, run } = await inspectProject(input, options, true);
  // Phase 1: ensure the ordinary repository exists, without switching existing source checkouts.
  for (const row of repositories) {
    if (!await exists(row.sourcePath)) {
      host.progress?.(`Preparing repository ${row.name}.`);
      await setupRepository(host, session, { backend, repositoryUid: row.repositoryUid, branch: row.branch, baseDir: base }, { env, signal, state });
    }
  }
  signal?.throwIfAborted(); state.mutationStarted = true;
  await ordinaryDirectory(container, true);
  return withProjectLock(container, async () => {
    if (prior?.schemaVersion === 2 && prior.root !== root) {
      const previousRoot = path.join(container, workspaceName(prior.name));
      if (prior.root !== previousRoot) throw new ToolingError('INVALID_REQUEST', 'The previous workspace location is invalid.');
      await ordinaryDirectory(previousRoot);
      if (await exists(previousRoot)) {
        if (await exists(root)) throw new ToolingError('INVALID_REQUEST', 'The renamed workspace folder already exists.');
        await fs.rename(previousRoot, root);
      }
    }
    await ordinaryDirectory(root, true);
    const manifest = { schemaVersion: 2, backend, environmentUid, projectUid: uid, name: project.name, root, repositories, status: 'preparing' };
    // Phase 2: persist the stable Claude workspace before preparing its individual checkouts.
    await atomicJson(manifestPath, manifest);
    await atomicJson(path.join(root, '.mainsequence-project.json'), manifest);
    // Phase 3: each membership gets its own attached branch, including several branches of one repository.
    for (const row of repositories) {
      signal?.throwIfAborted();
      host.progress?.(`Preparing ${row.name} on ${row.branch}.`);
      if (!await exists(row.path)) {
        await setupRepository(host, session, { backend, repositoryUid: row.repositoryUid, branch: row.branch, baseDir: container }, { env, signal, state, destination: row.path, reference: row.sourcePath });
      } else {
        const context = await projectContext(host, row.path, backend, undefined, env, signal);
        await withProjectLock(context.gitCommonDir, async () => {
          if (context.branch === row.branch) return;
          if (await run(row.path, ['status', '--porcelain'])) throw new ToolingError('INVALID_REQUEST', `Commit or stash changes in ${row.path} before switching its branch.`);
          await run(row.path, ['check-ref-format', '--branch', row.branch]);
          await run(row.path, ['fetch', '--', 'origin', `refs/heads/${row.branch}:refs/remotes/origin/${row.branch}`], true);
          const local = await host.runProcess({ executable: 'git', args: ['show-ref', '--verify', '--quiet', `refs/heads/${row.branch}`], cwd: row.path, env, signal });
          if (local.cancelled) throw new ToolingError('CANCELLED', 'Project setup was cancelled.');
          if (![0, 1].includes(local.exitCode ?? -1)) throw new ToolingError('INVALID_GIT_CONTEXT', 'Could not inspect the local branch.');
          await run(row.path, local.exitCode === 0 ? ['switch', '--no-guess', '--', row.branch] : ['switch', '--create', row.branch, '--track', `origin/${row.branch}`], true);
        });
      }
      if (await run(row.path, ['symbolic-ref', '--short', 'HEAD']) !== row.branch) throw new ToolingError('INVALID_GIT_CONTEXT', 'The checkout did not select the project branch.');
    }
    const instructionsFile = input.instructionsFile ?? 'CLAUDE.md';
    if (!['AGENTS.md', 'CLAUDE.md'].includes(instructionsFile)) throw new ToolingError('INVALID_REQUEST', 'Choose AGENTS.md or CLAUDE.md instructions.');
    const instructions = path.join(root, instructionsFile);
    if (!await exists(instructions)) {
      const legacyInstructions = path.join(container, 'CLAUDE.md');
      const content = instructionsFile === 'CLAUDE.md' && prior?.schemaVersion === 1 && await exists(legacyInstructions)
        ? await fs.readFile(legacyInstructions, 'utf8')
        : '# MainSequence workspace\n\nThe project repositories and their assigned branches are listed in `.mainsequence-project.json`.\nThe MainSequence plugin adds each repository to this Claude session with `/add-dir`.\nWork inside the appropriate repository directory; each checkout has its own Git history and instructions.\n';
      await fs.writeFile(instructions, instructionsFile === 'AGENTS.md' ? content.replace('The MainSequence plugin adds each repository to this Claude session with `/add-dir`.','Open the repository paths listed in the manifest in your editor. Grant access to each checkout before working in it.') : content, { flag: 'wx' });
    }
    await atomicJson(manifestPath, { ...manifest, status: 'ready' });
    await atomicJson(path.join(root, '.mainsequence-project.json'), { ...manifest, status: 'ready' });
    const claudeUrl = new URL('claude://code/new'); claudeUrl.searchParams.set('folder', root);
    return { root, name: project.name, projectUid: uid, environmentUid, repositories, claudeUrl: claudeUrl.href };
  });
}
