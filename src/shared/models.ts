import type { McpRequest } from './mcp';
import { credentialStoreFailure, type CredentialStoreFailureReason } from './credentialStoreFailure';
import type { AgentRequest } from './agents';
import type { OrganizationProjectRequest } from './organizationProjects';
import type { OnboardingRequest } from './onboarding';
import type { InsightsRequest } from './insights';
export type ProjectType = 'python' | 'vite_react';
export type ProjectAction = 'sync' | 'sdk-status' | 'update-sdk' | 'update-agents' | 'install-skills' | 'skills-sync' | 'install' | 'env-cleanup' | 'open-folder' | 'signed-terminal'
  | 'build-docker-env' | 'run-locally';
/** A resource of the repository's workflow files that the SDK can start on this computer. */
export type LocalRunResource = { key: string; kind: 'job' | 'fastapi' | 'harness_agent' | 'static_site' };
/**
 * @deprecated `freeze-env` was removed: `sync` now writes the locked requirements.txt. The request type
 * still names it so existing callers compile; dispatch reports UNSUPPORTED_ACTION.
 */
export type RetiredProjectAction = 'freeze-env';
type BackendSelection = { backend?: string };
export type ActionRequest = McpRequest | AgentRequest | OrganizationProjectRequest | OnboardingRequest | InsightsRequest
  | (BackendSelection & { action: 'login' | 'logout' | 'refresh-token' })
  | (BackendSelection & { action: 'auth-status'; check?: boolean })
  | (BackendSelection & { action: 'repositories' })
  | (BackendSelection & { action: 'status' | 'resolve'; root: string; projectType?: ProjectType })
  | (BackendSelection & {
    action: ProjectAction | RetiredProjectAction; root: string; projectType?: ProjectType;
    /** @deprecated Ignored. `sync` refreshes dependency files only and takes no commit message. */
    message?: string;
    /** Only update-sdk and install-skills have a dry-run mode. */
    dryRun?: boolean;
    /**
     * Only run-locally takes it: the `key` of the resource to start, as run-locally listed it.
     * Without it, run-locally starts nothing and answers the resources that can be started.
     */
    key?: string;
  })
  /** `setup-plan` answers with the SetupPlan of the same `setup` request, and changes nothing. */
  | (BackendSelection & { action: 'setup' | 'setup-plan'; repositoryUid: string; branch: string; baseDir: string; install?: boolean });

/**
 * What a local setup will do, for the person to confirm. Every host shows the title, the facts in order and the
 * note as they are, so the same setup reads the same everywhere.
 */
export type SetupPlan = {
  title: string;
  /** The full path of the folder everything goes into. */
  folder: string;
  /** Few and short: the folder first, always by its full path. A `value` with several lines is a list. */
  facts: { label: string; value: string }[];
  note?: string;
};

export type ErrorCode = 'CURRENT_DIRECTORY_UNAVAILABLE' | 'INVALID_REQUEST' | 'NOT_AUTHENTICATED' | 'AUTH_REJECTED' | 'FORBIDDEN' | 'STORE_UNAVAILABLE' | 'KEYRING_LOCKED' | 'STORE_ERROR' | 'PERSISTENCE_FAILED' | 'BACKEND_UNREACHABLE' | 'API_ERROR' | 'MCP_TOOL_ERROR' | 'BROWSER_FAILED' | 'LOGIN_TIMEOUT' | 'INVALID_CALLBACK' | 'PROJECT_NOT_FOUND' | 'INVALID_GIT_CONTEXT' | 'PROJECT_TYPE_REQUIRED' | 'BACKEND_MISMATCH' | 'MISSING_PREREQUISITE' | 'UNSUPPORTED_ACTION' | 'PROJECT_BUSY' | 'PROCESS_FAILED' | 'PROCESS_TIMEOUT' | 'CANCELLED' | 'INTERNAL_ERROR';
export class ToolingError extends Error {
  /** The backend's HTTP status, for a backend answer other than 401 and 403 (those have their own codes). */
  readonly httpStatus?: number;
  /** Why the credential store failed, when that is known. Never the store program's own output. */
  readonly reason?: CredentialStoreFailureReason;
  constructor(public readonly code: ErrorCode, message: string, details: { httpStatus?: number; reason?: CredentialStoreFailureReason } = {}) {
    super(message); this.name = 'ToolingError';
    if (details.httpStatus !== undefined) this.httpStatus = details.httpStatus;
    const reason = credentialStoreFailure(details.reason)?.reason;
    if (reason) this.reason = reason;
  }
}
export type SessionStatus = {
  backend: string;
  authenticated: boolean;
  source: 'machine' | 'host' | 'environment' | 'none';
  persistence: 'machine' | 'host' | 'environment' | 'unavailable';
  store: string | null;
  username?: string;
  expiresAt?: string;
  /** When the saved login ends: its refresh token's expiry. From then on the session is signed out. */
  sessionEndsAt?: string;
  checked?: boolean;
  /** A session is saved, but this tool has its own client id and has not signed in with it yet.
   * It is reported signed out until it signs in once; the other tools stay signed in. */
  clientSignInRequired?: boolean;
};
export type ActionCapability = { action: ProjectAction; state: 'available' | 'unavailable' | 'unsupported'; reason?: string };
export type ProjectContext = {
  root: string;
  projectType?: ProjectType;
  backend: string;
  origin: string;
  repositoryIdentity: string;
  branch: string;
  ref: string;
  commit: string;
  gitCommonDir: string;
};
export type ActionResult<T = unknown> = {
  schemaVersion: 1;
  action: string;
  status: 'success' | 'failure' | 'cancelled';
  summary: string;
  error?: { code: ErrorCode; message: string; reason?: CredentialStoreFailureReason };
  data?: T;
  effects?: { state: 'partial-or-uncertain'; message: string };
};
export type ProcessSpec = { executable: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number };
/** stdout/stderr are private integration data, never public action output. */
export type ProcessResult = { exitCode: number | null; stdout: string; stderr: string; cancelled?: boolean; timedOut?: boolean; unavailable?: boolean };
export interface HostServices {
  openBrowser(url: string): Promise<boolean>;
  runProcess(spec: ProcessSpec): Promise<ProcessResult>;
  progress?(message: string): void;
  openFolder?(root: string): Promise<void>;
  /**
   * Open a terminal in the project. With `command`, the terminal runs it, as a process with these
   * arguments and no shell text, and stays open for its output.
   */
  openTerminal?(spec: { root: string; env: NodeJS.ProcessEnv; command?: { executable: string; args: string[] } }): Promise<void>;
}
/** Authenticated requests expose API results, never the credential pair. */
export interface SessionService {
  status(backend: string, check?: boolean): Promise<SessionStatus>;
  login(backend: string): Promise<SessionStatus>;
  refresh(backend: string): Promise<SessionStatus>;
  logout(backend: string): Promise<{ revoked: boolean }>;
  request<T>(backend: string, method: 'GET' | 'POST', apiPath: string, body?: unknown, retrySafe?: boolean, options?: { timeoutMs?: number }): Promise<T>;
  /** Optional for legacy custom transports. Scoped operations fail closed if unavailable. */
  withAccount?(backend: string, expectedAccount: string): Promise<SessionService>;
  /** Opaque identity of the currently selected credentials, reread locally. No secrets.
   * Optional: transports without it never reuse a cached project MCP connection. */
  selectionIdentity?(backend: string): Promise<{ key: string; expiresAt?: number }>;
}

/** Trusted host persistence only. Credentials never cross the action-result boundary. */
export interface SessionPersistence {
  readonly name: string;
  readonly mode: 'machine' | 'host';
  read(backend: string): Promise<{ username: string; access: string; refresh: string } | null>;
  write(backend: string, value: { username: string; access: string; refresh: string }): Promise<void>;
  remove(backend: string): Promise<void>;
}
