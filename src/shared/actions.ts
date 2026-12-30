import { McpConnections, McpRequest, createMcpConnectionCache, type McpConnectionCache } from './mcp';
import { AgentClient, AgentRequest, isAgentAction } from './agents';
import { ActionRequest, ActionResult, HostServices, ProjectAction, SessionService, SessionStatus, ToolingError } from './models';
import { MachineSessionService } from './session';
import { listRepositories, projectContext, resolveBackend, resolveRepository } from './repositories';
import { DRY_RUN_ACTIONS, projectCapabilities, repositorySetupPlan, runProjectAction, setupRepository, validateLocalRunKey, withProjectLock } from './projects';
import { OrganizationProjectClient, OrganizationProjectRequest } from './organizationProjects';
import { organizationProjectSetupPlan, setupOrganizationProject } from './organizationProjectWorkspace';
import { bindSessionAccount } from './accountScope';
import type { ActionData } from './discoveryTypes';
import { currentDirectory } from './workingDirectory';
import { createProjectToolCatalog, projectToolResult, type ProjectToolCatalogView, type ProjectToolScope } from './projectTools';
import { isInsightsAction, runInsightsAction, validateInsightsRequest, type InsightsRequest } from './insights';
import { OnboardingClient, isOnboardingAction, openCommandCenter, runOnboardingAction, validateOnboardingRequest, type OnboardingRequest } from './onboarding';
import { runOnboardingCheck } from './onboardingChecks';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
/** Names when the saved login ends, or ended, so a person reading the summary knows to sign in. */
function authSummary(status: SessionStatus): string {
  const at = status.sessionEndsAt ? status.sessionEndsAt.slice(0, 16).replace('T', ' ') + ' UTC' : '';
  if (status.clientSignInRequired) return 'This tool has not signed in yet. Sign in once from it; the tools already signed in stay signed in.';
  if (status.authenticated) return at ? `The selected session is usable until ${at}.` : 'The selected session is usable.';
  return at && Date.parse(status.sessionEndsAt!) <= Date.now() ? `The saved session ended on ${at}. Sign in again.` : 'No usable session is selected.';
}
export function createDevTools(options: ConstructorParameters<typeof MachineSessionService>[1] & {
  host: HostServices; session?: SessionService & { sanitize?(text: string): string }; allowMcpSkills?: boolean; allowLegacyProjectCredentials?: boolean;
  mcpConnectionsPath?: string; mcpCache?:McpConnectionCache;
  /** The HTTP budget of one project MCP request (default 120 s). Backend requests keep `requestTimeoutMs` (default 30 s). */
  projectRequestTimeoutMs?: number;
  /** Where `mcp-catalog` keeps the shared project-tool catalog; default beside `mcp-connections.json`. */
  projectToolCatalogPath?: string;
  /** Where `insights` keeps the person's choice; default `insights.json` in the shared state directory. */
  insightsPath?: string;
}) {
  const { host, session: suppliedSession, allowMcpSkills, allowLegacyProjectCredentials, mcpConnectionsPath, mcpCache=createMcpConnectionCache(), projectRequestTimeoutMs, projectToolCatalogPath, insightsPath, ...sessionOptions } = options;
  const session = suppliedSession ?? new MachineSessionService(host, sessionOptions);
  const env = { ...(options.env ?? process.env) };
  function dispatch<R extends ActionRequest>(request: R): Promise<ActionResult<ActionData<R>>>;
  async function dispatch(request: ActionRequest): Promise<ActionResult> {
    const state = { mutationStarted: false };
    const action = request?.action || 'unknown';
    try {
      validateRequest(request);
      options.signal?.throwIfAborted();
      if (action.startsWith('organization-')) {
        const input = request as OrganizationProjectRequest;
        const backend = await resolveBackend(request.backend, undefined, env);
        const scoped = await bindSessionAccount(session, backend, input.expectedAccount);
        const client = new OrganizationProjectClient(scoped, backend, options.signal);
        let data: unknown;
        if (input.action === 'organization-environments') data = await client.environments();
        else if (input.action === 'organization-projects') data = await client.list(input.environmentUid, input);
        else if (input.action === 'organization-project') data = await client.getProject(input.environmentUid, input.projectUid);
        else if (input.action === 'organization-project-link') {
          const url = await client.link(input);
          if (input.expectedAccount !== undefined) await scoped.status(backend, true);
          if (!await host.openBrowser(url)) throw new ToolingError('BROWSER_FAILED', 'The resource link could not open.');
          data = { url };
        } else if (input.action === 'organization-project-setup') data = await setupOrganizationProject({ ...input, backend }, { host, session: scoped, env, signal: options.signal, state });
        else if (input.action === 'organization-project-setup-plan') data = await organizationProjectSetupPlan({ ...input, backend }, { host, session: scoped, env, signal: options.signal, state });
        else throw new ToolingError('INVALID_REQUEST', 'Unknown organization project action.');
        if (input.expectedAccount !== undefined) await scoped.status(backend, true);
        return safeResult({ schemaVersion: 1, action, status: 'success', summary: input.action === 'organization-project-setup' ? 'Project checkouts are prepared on their assigned branches. Open the workspace in your editor and grant access to its repositories.' : input.action === 'organization-project-setup-plan' ? 'Nothing was changed. Review the folders before setting the project up.' : 'Projects loaded.', data });
      }
      if (isOnboardingAction(action)) {
        // The person's checklist is not scoped to an environment: it shows before one is chosen.
        const input = request as OnboardingRequest;
        if (input.action === 'onboarding-link') return safeResult({ schemaVersion: 1, action, ...await openCommandCenter(input.commandCenterUrl, host) });
        const backend = await resolveBackend(request.backend, undefined, env);
        const scoped = await bindSessionAccount(session, backend, input.expectedAccount);
        const client = new OnboardingClient(scoped, backend, options.signal);
        if (input.action === 'onboarding-check') {
          const { checklist, check, stale } = await runOnboardingCheck(input, client, { host, session: scoped, env, signal: options.signal });
          if (input.expectedAccount !== undefined) await scoped.status(backend, true);
          const waiting = check?.items.find(item => !item.done);
          const summary = stale ? 'That step is not on your checklist any more; the checklist was read again.' : !check ? 'There is nothing to check on this computer for that step.'
            : check.marked ? 'Everything is set up on this computer. The step is done.' : waiting ? `${waiting.label}: not done yet.${waiting.detail ? ` ${waiting.detail}` : ''}` : 'Everything is set up on this computer.';
          return safeResult({ schemaVersion: 1, action, status: 'success', summary, data: { checklist, check } });
        }
        const result = await runOnboardingAction(input, client);
        if (input.expectedAccount !== undefined) await scoped.status(backend, true);
        return safeResult({ schemaVersion: 1, action, ...result });
      }
      // The person's own setting and their folder's skills: no backend, session or network.
      if (isInsightsAction(action)) return safeResult({ schemaVersion: 1, action, ...await runInsightsAction(request as InsightsRequest, { file: insightsPath, env }) });
      if (isAgentAction(action)) {
        const backend = await resolveBackend(request.backend, undefined, env);
        return safeResult(await new AgentClient(session, { signal: options.signal, progress: host.progress?.bind(host) }).dispatch(request as AgentRequest, backend));
      }
      if (action.startsWith('mcp-')) {
        // A host update may remove its old installation directory. An explicit
        // backend (or environment override) has no dependency on that directory.
        const directory = request.backend || env.MAINSEQUENCE_ENDPOINT ? undefined : currentDirectory();
        const backend = await resolveBackend(request.backend, directory, env);
        if (request.action === 'mcp-catalog') return safeResult(await projectToolCatalogAction(request, backend));
        if (request.action === 'mcp-tool-call') {
          // The remote tool's own result in the host-neutral shape (ADR 0004); status, summary, error and effects are the call's.
          const output = await dispatch({ ...request, action: 'mcp-call' } as McpRequest);
          return safeResult({ ...output, action, data: projectToolResult(output) });
        }
        return safeResult(await new McpConnections(session, { connectionsPath: mcpConnectionsPath, env, fetch: options.fetch, signal: options.signal, requestTimeoutMs: options.requestTimeoutMs, projectRequestTimeoutMs, cache:mcpCache }).dispatch(request as McpRequest, backend));
      }
      let data: unknown;
      if (['login', 'logout', 'refresh-token', 'auth-status', 'repositories'].includes(action)) {
        const backend = await resolveBackend(request.backend, undefined, env);
        if (request.action === 'login') data = await session.login(backend);
        else if (request.action === 'logout') data = await session.logout(backend);
        else if (request.action === 'refresh-token') data = await session.refresh(backend);
        else if (request.action === 'auth-status') data = await session.status(backend, request.check);
        else data = await listRepositories(session, backend);
      } else if (request.action === 'setup-plan') {
        data = await repositorySetupPlan(session, { ...request, backend: await resolveBackend(request.backend, undefined, env) });
      } else if (request.action === 'setup') {
        data = await setupRepository(host, session, { ...request, backend: await resolveBackend(request.backend, undefined, env) }, { env, signal: options.signal, state });
      } else if ('root' in request && request.action !== 'insights') {
        const context = await projectContext(host, request.root, request.backend, request.projectType, env, options.signal);
        if (request.action === 'status') data = { project: context, capabilities: await projectCapabilities(host, context, env, options.signal, allowMcpSkills), session: await session.status(context.backend) };
        else if (request.action === 'resolve') data = { project: context, resolution: await resolveRepository(session, context) };
        else {
          const operation = () => runProjectAction(host, session, context, request.action as ProjectAction, { ...request, env, signal: options.signal, state, fetch: options.fetch, allowMcpSkills, allowLegacyProjectCredentials });
          data = ['sdk-status', 'open-folder', 'signed-terminal', 'run-locally'].includes(action) || ('dryRun' in request && request.dryRun)
            ? await operation() : await withProjectLock(context.gitCommonDir, operation);
        }
      }
      const summary = action === 'auth-status' ? authSummary(data as SessionStatus)
        : action === 'login' ? 'Signed in; the machine session was saved and verified.'
        : action === 'refresh-token' ? 'The saved machine session was renewed.'
        : action === 'logout' ? ((data as any).revoked ? 'The machine session was revoked and removed.' : 'The local machine session was removed; remote revocation was not confirmed.')
        : action === 'setup-plan' ? 'Nothing was changed. Review the folder before setting the repository up.'
        : action === 'sync' ? 'Dependency files were refreshed. Nothing was committed or pushed: review the changes, then commit and push them yourself.'
        : action === 'build-docker-env' ? 'The image the platform runs this repository on is on this computer, and .devcontainer/devcontainer.json points at it.'
        : action === 'run-locally' ? ((data as any)?.terminal ? 'It was started in a terminal. Nothing was created or deployed on the platform.' : 'Nothing was started. These are the resources that can be started on this computer.')
        : `${action} completed.`;
      return safeResult({ schemaVersion: 1, action, status: 'success', summary, data });
    } catch (error) {
      const failure = options.signal?.aborted ? new ToolingError('CANCELLED', 'The action was cancelled.')
        : error instanceof ToolingError ? error : new ToolingError('INTERNAL_ERROR', 'The action could not complete. Check the required local tools and project permissions.');
      return safeResult({ schemaVersion: 1, action, status: failure.code === 'CANCELLED' ? 'cancelled' : 'failure', summary: failure.message,
        error: { code: failure.code, message: failure.message, ...(failure.reason ? { reason: failure.reason } : {}) },
        ...(state.mutationStarted ? { effects: { state: 'partial-or-uncertain' as const, message: 'Files, dependencies, keys, or remote state may have changed. Inspect the result before retrying; no automatic rollback was attempted.' } } : {})
      });
    }
  }
  /** The shared project-tool registry as an action, for a host that prefers actions to imports (ADR 0004).
   * Without `refresh` it answers from the shared catalog file at once; with it, this process re-reads
   * the saved connections' catalogs (waiting up to two minutes for another process's refresh to end). */
  async function projectToolCatalogAction(request: Extract<McpRequest, { action: 'mcp-catalog' }>, backend: string): Promise<ActionResult<ProjectToolCatalogView>> {
    if (request.refresh !== undefined && typeof request.refresh !== 'boolean' && request.refresh !== 'force') throw new ToolingError('INVALID_REQUEST', 'refresh must be a boolean or "force".');
    if (request.environmentUid !== undefined && (typeof request.environmentUid !== 'string' || !UUID.test(request.environmentUid))) throw new ToolingError('INVALID_REQUEST', 'The environment must be an organization environment UUID.');
    const scope: ProjectToolScope = { backend, ...(request.environmentUid ? { environmentUid: request.environmentUid.toLowerCase() } : {}) };
    const catalog = createProjectToolCatalog({ file: projectToolCatalogPath, env, dispatch: () => dispatch });
    const refreshed = request.refresh ? await catalog.refresh(request.refresh === 'force', { scope, waitMs: 120_000 }) : false;
    const data: ProjectToolCatalogView = { backend, ...(scope.environmentUid ? { environmentUid: scope.environmentUid } : {}), file: catalog.file, refreshed, ...catalog.view(scope) };
    if (request.refresh && data.error) return { schemaVersion: 1, action: 'mcp-catalog', status: 'failure', summary: data.error.message, error: data.error, data };
    const unavailable = data.unavailable.length ? ` ${data.unavailable.join(', ')} could not be read now${data.retained ? '; earlier tools stay registered' : ''}.` : '';
    return { schemaVersion: 1, action: 'mcp-catalog', status: 'success', data,
      summary: `${data.count} project MCP tools from ${data.connections.length} saved connections${refreshed ? ', catalogs re-read' : ', from the shared catalog'}.${unavailable}` };
  }
  function safeResult(result: ActionResult): ActionResult {
    // The dispatcher is the one public output boundary for every host.
    const sanitize = (value: unknown): unknown => {
      if (typeof value === 'string') return session.sanitize?.(value) ?? value;
      if (Array.isArray(value)) return value.map(sanitize);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item)]));
      return value;
    };
    return sanitize(result) as ActionResult;
  }
  return { dispatch };
}

const ACTIONS = new Set(['login', 'logout', 'refresh-token', 'auth-status', 'repositories', 'status', 'resolve', 'setup', 'setup-plan', 'sync', 'sdk-status', 'update-sdk', 'update-agents', 'install-skills', 'skills-sync', 'install', 'env-cleanup', 'open-folder', 'signed-terminal', 'build-docker-env', 'run-locally']);
// Removed actions keep a specific answer, so that an older host learns what replaced them.
const RETIRED_ACTIONS: Record<string, string> = {
  'freeze-env': 'freeze-env was removed: sync now refreshes the lock file, the environment and requirements.txt. Run sync instead.',
};
export function validateRequest(request: ActionRequest): void {
  if (request && ['organization-environments', 'organization-projects', 'organization-project', 'organization-project-link', 'organization-project-setup', 'organization-project-setup-plan'].includes(request.action)) {
    if (request.backend !== undefined && typeof request.backend !== 'string') throw new ToolingError('INVALID_REQUEST', 'Backend must be a URL string.');
    return;
  }
  if (request && isOnboardingAction(request.action)) { validateOnboardingRequest(request as OnboardingRequest); return; }
  if (request && isInsightsAction(request.action)) { validateInsightsRequest(request as InsightsRequest); return; }
  if (request && isAgentAction(request.action)) {
    if (request.backend !== undefined && typeof request.backend !== 'string') throw new ToolingError('INVALID_REQUEST', 'Backend must be a URL string.');
    return;
  }
  if (request && ['mcp-environments', 'mcp-discover', 'mcp-add', 'mcp-list', 'mcp-remove', 'mcp-tools', 'mcp-call', 'mcp-catalog', 'mcp-tool-call'].includes(request.action)) {
    if (request.backend !== undefined && typeof request.backend !== 'string') throw new ToolingError('INVALID_REQUEST', 'Backend must be a URL string.');
    return;
  }
  if (request && typeof request.action === 'string' && Object.hasOwn(RETIRED_ACTIONS, request.action)) throw new ToolingError('UNSUPPORTED_ACTION', RETIRED_ACTIONS[request.action]);
  if (!request || !ACTIONS.has(request.action)) throw new ToolingError('INVALID_REQUEST', 'Unknown developer action. Run --help for supported commands.');
  if (!['login', 'logout', 'refresh-token', 'auth-status', 'repositories', 'setup', 'setup-plan'].includes(request.action) && !('root' in request)) throw new ToolingError('INVALID_REQUEST', 'A project root is required.');
  if ('root' in request && (typeof request.root !== 'string' || !request.root.trim() || request.root.includes('\0'))) throw new ToolingError('INVALID_REQUEST', 'A project root is required.');
  if (request.backend !== undefined && typeof request.backend !== 'string') throw new ToolingError('INVALID_REQUEST', 'Backend must be a URL string.');
  if ('projectType' in request && request.projectType && !['python', 'vite_react'].includes(request.projectType)) throw new ToolingError('INVALID_REQUEST', 'Project type must be python or vite_react.');
  if ('key' in request && request.key !== undefined) {
    if (request.action !== 'run-locally') throw new ToolingError('INVALID_REQUEST', 'Only run-locally takes a key.');
    validateLocalRunKey(request.key);
  }
  // A sync request from an older host may still carry a commit message. Sync ignores it.
  if ('dryRun' in request && request.dryRun && !(DRY_RUN_ACTIONS as readonly string[]).includes(request.action)) throw new ToolingError('INVALID_REQUEST', 'This action has no dry-run mode.');
  if (request.action === 'setup' || request.action === 'setup-plan') {
    for (const value of [request.repositoryUid, request.branch, request.baseDir]) if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) throw new ToolingError('INVALID_REQUEST', 'Setup requires --uid, --branch, and --base-dir.');
  }
}
