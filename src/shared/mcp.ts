import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ActionResult, SessionService, ToolingError } from './models';
import { requireBackend } from './session';
import { McpTransport, sendProjectMcp, toolProblem } from './mcpTransport';
import { mainSequenceStateDirectory } from './stateDirectory';
import { DEFAULT_PROJECT_REQUEST_TIMEOUT_MS, projectToolTimeoutMs } from './projectTools';
import { codeRepositoryBranchFromResponse } from './repositoryModels';
import { listEnvironments } from './environments';
import type { McpConnection, McpDiscoveryPage } from './discoveryTypes';
import type { McpTool } from './discoveryTypes';
import { bindSessionAccount } from './accountScope';

type CachedConnection = { value:McpConnection; token:string; tools:McpTool[]; identity:string; account?:string; expiresAt:number; savedIdentity:string };
/** Opaque, memory-only runtime. No credentials or tool results are persisted. */
export type McpConnectionCache = Readonly<{ kind:'mainsequence-mcp-cache' }>;
const caches = new WeakMap<McpConnectionCache, Map<string,CachedConnection>>();
export function createMcpConnectionCache(): McpConnectionCache {
  const cache = Object.freeze({kind:'mainsequence-mcp-cache' as const}); caches.set(cache,new Map()); return cache;
}
const cacheKey = (backend:string, uid:string) => JSON.stringify([backend,uid]);
const savedIdentity = (value:McpConnection) => JSON.stringify([value.backend,value.resource_release_uid,value.mcp_connection]);
function credentialExpiry(token:string):number {
  // This is only a conservative cache lifetime hint; the server verifies the JWT.
  try {const exp=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString()).exp;return typeof exp==='number' && Number.isFinite(exp) ? exp*1000 : 0;} catch{return 0;}
}

export type McpRequest = { backend?: string; environmentUid?: string; expectedAccount?: string } & (
  | { action: 'mcp-discover'; search?: string; limit?: number; offset?: number; enrichNames?: boolean }
  | { action: 'mcp-list'; readOnly?: boolean }
  | { action: 'mcp-environments' }
  /** The shared project-tool registry (ADR 0004): definitions and bindings from the on-disk catalog,
   * re-reading the saved connections' catalogs when `refresh` is true (if stale) or 'force'. */
  | { action: 'mcp-catalog'; refresh?: boolean | 'force' }
  /** `mcp-call`, answered in the host-neutral tool result shape (`projectToolResult`). */
  | { action: 'mcp-tool-call'; releaseUid: string; tool: string; arguments: Record<string, unknown> }
  | { action: 'mcp-add' | 'mcp-remove' | 'mcp-tools'; releaseUid: string }
  | { action: 'mcp-call'; releaseUid: string; tool: string; arguments: Record<string, unknown> }
);
/** `name` is the release's own name, `display_name` its repository's name; both are
 * resolved when a connection is added and stored with it, so listing needs no lookup. */
type Connection = McpConnection;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new ToolingError('INVALID_REQUEST', 'Select an exact resource release UUID from MCP discovery or saved connections.');
  }
  return value.toLowerCase();
}
type Labels = Pick<Connection, 'name' | 'display_name' | 'code_repository_branch_uid'>;
/** Optional labels: an absent or malformed value is dropped, never an error. */
function labels(row: any): Labels {
  const text = (value: unknown) => typeof value === 'string' && value.trim() && !/[\r\n\0]/.test(value) ? value.trim() : undefined;
  const name = text(row?.name), display = text(row?.display_name);
  const branch = typeof row?.code_repository_branch_uid === 'string' && UUID.test(row.code_repository_branch_uid) ? row.code_repository_branch_uid.toLowerCase() : undefined;
  return { ...(name ? { name } : {}), ...(display ? { display_name: display } : {}), ...(branch ? { code_repository_branch_uid: branch } : {}) };
}
function endpoint(value: unknown, metadata = false): string {
  if (typeof value !== 'string') throw new ToolingError('API_ERROR', 'The backend returned no MCP endpoint.');
  let url: URL;
  try { url = new URL(value); } catch { throw new ToolingError('API_ERROR', 'The backend returned an invalid MCP endpoint.'); }
  if (url.username || url.password || (!metadata && url.search) || url.hash || /[\r\n\0]/.test(value)
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new ToolingError('API_ERROR', 'An HTTPS endpoint, or loopback HTTP endpoint for local development, is required.');
  }
  return value;
}
function connection(backend: string, row: any): Connection {
  const c = row?.mcp_connection;
  if (!c || c.transport !== 'streamable-http') {
    throw new ToolingError('API_ERROR', 'The selected release has no active platform MCP connection.');
  }
  const url = endpoint(c.url);
  if (new URL(url).pathname !== '/mcp') throw new ToolingError('API_ERROR', 'The release returned a non-canonical MCP endpoint.');
  const releaseUid = uuid(row.resource_release_uid ?? row.uid), metadataUrl = endpoint(c.resource_metadata_url, true);
  const metadataQuery = new URL(metadataUrl).searchParams;
  if ([...metadataQuery.keys()].some(key => key !== 'resource_release_uid') || metadataQuery.getAll('resource_release_uid').length !== 1
    || metadataQuery.get('resource_release_uid') !== releaseUid) throw new ToolingError('API_ERROR', 'The MCP metadata targets another release.');
  return { backend: requireBackend(backend), resource_release_uid: releaseUid, ...labels(row),
    mcp_connection: { url, transport: 'streamable-http', resource_metadata_url: metadataUrl,
      organization_environment_uid: uuid(c.organization_environment_uid),
      ...(typeof c.organization_environment_name === 'string' && c.organization_environment_name.trim() ? { organization_environment_name: c.organization_environment_name.trim() } : {}), active_revision_uid: uuid(c.active_revision_uid) } };
}
function storagePath(env: NodeJS.ProcessEnv): string {
  return path.join(mainSequenceStateDirectory(env), 'mcp-connections.json');
}

/** Only endpoint metadata is persisted. A bounded runtime may reuse an in-memory grant. */
export class McpConnections {
  private readonly file: string;
  private readonly secrets = new Set<string>();
  private session: SessionService & { sanitize?(text:string):string };
  private checkAccount?: (fresh?:boolean)=>Promise<void>;
  constructor(private readonly originalSession: SessionService & { sanitize?(text: string): string }, private readonly options: {
    connectionsPath?: string; env?: NodeJS.ProcessEnv; fetch?: typeof fetch; signal?: AbortSignal; requestTimeoutMs?: number;
    /** The HTTP budget of one project MCP request (default 120 s); backend requests keep `requestTimeoutMs`. */
    projectRequestTimeoutMs?: number; cache?:McpConnectionCache;
  } = {}) { this.file = options.connectionsPath ?? storagePath(options.env ?? process.env); this.session=originalSession; }

  private sanitize(value: any): any {
    if (typeof value === 'string') {
      for (const secret of this.secrets) value = value.split(secret).join('[redacted]');
      return this.session.sanitize?.(value) ?? value;
    }
    if (Array.isArray(value)) return value.map(item => this.sanitize(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.sanitize(key), this.sanitize(item)]));
    return value;
  }
  private async read(): Promise<Connection[]> {
    try {
      const stat = await fs.lstat(this.file);
      if (!stat.isFile() || stat.size > 2_000_000) throw new Error('invalid store');
      const rows = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (!Array.isArray(rows)) throw new Error('invalid store');
      return rows.map(row => connection(row.backend, row));
    } catch (error: any) {
      if (error.code === 'ENOENT') return [];
      throw new ToolingError('STORE_ERROR', 'Saved MCP connections could not be read. The existing file has been kept.');
    }
  }
  private async update(change: (rows: Connection[]) => Connection[]): Promise<void> {
    this.options.signal?.throwIfAborted();
    await this.checkAccount?.();
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const lock = this.file + '.lock', temporary = this.file + '.' + randomUUID() + '.tmp';
    let handle;
    try { handle = await fs.open(lock, 'wx', 0o600); }
    catch { throw new ToolingError('PROJECT_BUSY', 'Another action holds the saved MCP connection lock. After an interrupted action, verify it has stopped before removing ' + lock + '.'); }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid }));
      const rows = change(await this.read());
      this.options.signal?.throwIfAborted();
      const serialized = JSON.stringify(rows, null, 2) + '\n';
      if (Buffer.byteLength(serialized) > 2_000_000) throw new ToolingError('PERSISTENCE_FAILED', 'The saved MCP connections exceed the client limit.');
      await fs.writeFile(temporary, serialized, { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, this.file);
    } catch (error) {
      if (error instanceof ToolingError) throw error;
      throw new ToolingError('PERSISTENCE_FAILED', 'The MCP connections could not be saved.');
    } finally {
      await fs.rm(temporary, { force: true });
      await handle.close(); await fs.unlink(lock);
    }
  }
  private async current(backend: string, releaseUid: string): Promise<Connection> {
    const row = await this.session.request<any>(backend, 'GET', '/api/v1/resource-releases/' + releaseUid + '/');
    const value = connection(backend, row);
    if (value.resource_release_uid !== releaseUid) throw new ToolingError('API_ERROR', 'The backend returned a different release.');
    return value;
  }
  private get projectTimeoutMs(): number { return this.options.projectRequestTimeoutMs ?? DEFAULT_PROJECT_REQUEST_TIMEOUT_MS; }
  private client(value:Connection, token:string, initialized=false):McpTransport {
    this.secrets.add(token);
    return new McpTransport(async (message, request) => {
      await this.checkAccount?.();
      const result = await sendProjectMcp(value.mcp_connection.url, token, message, { fetch: this.options.fetch, signal: this.options.signal, timeoutMs: request?.timeoutMs ?? this.projectTimeoutMs });
      await this.checkAccount?.();
      return result;
    },initialized);
  }
  private async open(value: Connection): Promise<{client:McpTransport; token:string; expiresAt:number}> {
    const grant = await this.session.request<any>(value.backend, 'GET',
      '/api/v1/resource-releases/' + value.resource_release_uid + '/exchange-launch/');
    if (grant?.mode !== 'token' || grant.release_kind !== 'fastapi' || typeof grant.token !== 'string' || !grant.token || /[\r\n]/.test(grant.token)) {
      throw new ToolingError('API_ERROR', 'The backend returned no usable FastAPI release credential.');
    }
    this.secrets.add(grant.token);
    if (new URL(endpoint(grant.rpc_url)).origin !== new URL(value.mcp_connection.url).origin) {
      throw new ToolingError('API_ERROR', 'The release credential targets a different endpoint.');
    }
    const client = this.client(value,grant.token);
    await client.initialize();
    return {client,token:grant.token,expiresAt:credentialExpiry(grant.token)};
  }
  /** The release's name and repository from the release directory and its branch. Whatever
   * cannot be read is left out: labels never make a working MCP unavailable. */
  private async resolveLabels(value: Connection): Promise<Labels> {
    const found: Labels = {};
    const read = async <T>(apiPath: string): Promise<T | undefined> => {
      try { return await this.session.request<T>(value.backend, 'GET', apiPath, undefined, true); }
      catch { this.options.signal?.throwIfAborted(); return undefined; }
    };
    // The release detail carries no name or repository; the directory projection does.
    const page = await read<any>('/api/v1/resource-releases/?search=' + encodeURIComponent(value.resource_release_uid) + '&limit=100');
    const row = Array.isArray(page?.results) ? page.results.find((item: any) => typeof item?.uid === 'string' && item.uid.toLowerCase() === value.resource_release_uid) : undefined;
    if (row) Object.assign(found, labels({ name: row.name, code_repository_branch_uid: row.code_repository_branch_uid }));
    const branchUid = found.code_repository_branch_uid ?? value.code_repository_branch_uid;
    if (branchUid) {
      const branch = await read<unknown>('/api/v1/code-repository-branches/' + encodeURIComponent(branchUid) + '/');
      try {
        const parsed = codeRepositoryBranchFromResponse(branch, 'CodeRepositoryBranch response');
        if (parsed.uid.toLowerCase() === branchUid) Object.assign(found, labels({ display_name: parsed.code_repository_name, code_repository_branch_uid: branchUid }));
      } catch { /* an unreadable branch leaves the repository name out */ }
    }
    return found;
  }
  private labelled(value: Connection, found: Labels): Connection {
    return connection(value.backend, { ...value, ...found });
  }
  /** Optional discovery labels, deduplicated by branch. Never writes connection metadata. */
  private async discoveryNames(rows: Connection[]): Promise<Connection[]> {
    const pending = [...new Set(rows.filter(row => !row.display_name).flatMap(row => row.code_repository_branch_uid ? [row.code_repository_branch_uid] : []))];
    const names = new Map<string, string>();
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (pending.length) {
        this.options.signal?.throwIfAborted();
        const uid = pending.shift()!;
        try {
          const raw = await this.session.request(rows[0].backend, 'GET', '/api/v1/code-repository-branches/' + uid + '/');
          const branch = codeRepositoryBranchFromResponse(raw, 'CodeRepositoryBranch response');
          if (branch.uid.toLowerCase() === uid) names.set(uid, branch.code_repository_name);
        } catch (error) {
          this.options.signal?.throwIfAborted();
          if (error instanceof ToolingError && error.code === 'CANCELLED') throw error;
          await this.checkAccount?.();
          // Unavailable optional names must not hide usable endpoints.
        }
      }
    }));
    return rows.map(row => !row.display_name && row.code_repository_branch_uid && names.has(row.code_repository_branch_uid)
      ? this.labelled(row, { display_name: names.get(row.code_repository_branch_uid) }) : row);
  }
  /** Records saved before labels were stored are completed once, when the backend answers. */
  private async backfill(rows: Connection[]): Promise<Connection[]> {
    const pending = rows.filter(row => !row.display_name);
    if (!pending.length) return rows;
    const found = new Map<string, Labels>();
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (pending.length) {
        const row = pending.shift()!;
        const resolved = await this.resolveLabels(row);
        const added = Object.entries(resolved).filter(([key, item]) => item !== row[key as keyof Labels]);
        if (added.length) found.set(row.backend + ' ' + row.resource_release_uid, Object.fromEntries(added));
      }
    }));
    if (!found.size) return rows;
    const key = (row: Connection) => row.backend + ' ' + row.resource_release_uid;
    const merge = (row: Connection) => found.has(key(row)) ? this.labelled(row, { ...found.get(key(row)) }) : row;
    try { await this.update(all => all.map(merge)); }
    catch (error) {
      // A held lock or a failed write keeps the listing itself available.
      if (error instanceof ToolingError && error.code === 'CANCELLED') throw error;
      this.options.signal?.throwIfAborted();
    }
    return rows.map(merge);
  }
  async dispatch(request: McpRequest, inputBackend: string): Promise<ActionResult> {
    let callStarted = false, resultData: unknown;
    let key:string|undefined, reused=false;
    let retained:CachedConnection|undefined;
    const cache=this.options.cache ? caches.get(this.options.cache) : undefined;
    try {
      const backend = requireBackend(inputBackend);
      this.options.signal?.throwIfAborted();
      if (request.action === 'mcp-catalog' || request.action === 'mcp-tool-call') throw new ToolingError('INVALID_REQUEST', 'mcp-catalog and mcp-tool-call are dispatched by createDevTools(), not by the connection client.');
      let cached:CachedConnection|undefined, selected:{key:string;expiresAt?:number}|undefined;
      if ('releaseUid' in request) {
        key=cacheKey(backend,uuid(request.releaseUid));
        if (cache && request.action==='mcp-remove') cache.delete(key);
        else if (cache) {
          for(const [id,item] of cache) if(item.expiresAt<=Date.now()) cache.delete(id);
          selected=await this.originalSession.selectionIdentity?.(backend);
          cached=cache.get(key);
          if(cached && (cached.identity!==selected?.key || cached.account!==request.expectedAccount || !['mcp-tools','mcp-call'].includes(request.action))) {cache.delete(key);cached=undefined;}
          if(cached) {
            const saved=(await this.read()).find(row=>row.backend===backend && row.resource_release_uid===request.releaseUid);
            if(!saved || savedIdentity(saved)!==cached.savedIdentity) {cache.delete(key);cached=undefined;}
          }
        }
      }
      reused=Boolean(cached);
      if(cached) {
        const identity=cached.identity;
        this.checkAccount=async()=>{
          this.options.signal?.throwIfAborted();
          if((await this.originalSession.selectionIdentity?.(backend))?.key!==identity) throw new ToolingError('AUTH_REJECTED','The shared MainSequence login changed. Refresh the current view.');
        };
        await this.checkAccount();
      } else {
        this.session=await bindSessionAccount(this.originalSession,backend,request.expectedAccount);
        this.checkAccount=request.expectedAccount===undefined ? undefined : (fresh=false)=>this.session.status(backend,fresh).then(()=>{});
        if(cache && key) selected=await this.originalSession.selectionIdentity?.(backend);
      }
      if (request.action === 'mcp-list' && request.readOnly !== undefined && typeof request.readOnly !== 'boolean'
        || request.action === 'mcp-discover' && request.enrichNames !== undefined && typeof request.enrichNames !== 'boolean') {
        throw new ToolingError('INVALID_REQUEST', 'Discovery and listing options must be booleans.');
      }
      const environmentUid = request.environmentUid === undefined ? undefined : uuid(request.environmentUid);
      const belongs = (value: Connection) => !environmentUid || value.mcp_connection.organization_environment_uid === environmentUid;
      const requireEnvironment = (value: Connection) => {
        if (!belongs(value)) throw new ToolingError('INVALID_REQUEST', 'This MCP belongs to a different organization environment. Select that environment first.');
      };
      let data: unknown, summary: string;
      if (request.action === 'mcp-environments') {
        data = await listEnvironments(this.session, backend, this.options.signal);
        summary = 'Organization environments available to your MainSequence account.';
      } else if (request.action === 'mcp-discover') {
        if ((request.search !== undefined && typeof request.search !== 'string')
          || (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 100))
          || (request.offset !== undefined && (!Number.isInteger(request.offset) || request.offset < 0))) {
          throw new ToolingError('INVALID_REQUEST', 'Discovery requires a text search, a limit from 1 to 100, and a nonnegative offset.');
        }
        const client = new McpTransport(message => this.session.request(backend, 'POST', '/mcp', message, true));
        await client.initialize();
        const query = async (offset: number, limit: number) => {
          const output = await client.request('tools/call', { name: 'resource_release.mcp_endpoints',
            arguments: { ...(request.search !== undefined ? { search: request.search } : {}), limit, offset } });
          if (output?.isError) {
            const problem = toolProblem(output);
            throw new ToolingError('API_ERROR', (problem.text ? problem.text + ' ' : '') + `Platform MCP could not list available project endpoints${problem.code ? ` (${problem.code})` : ''}.`);
          }
          const page = output?.structuredContent;
          if (!Number.isInteger(page?.count) || page.count < 0 || !Array.isArray(page?.results)) throw new ToolingError('API_ERROR', 'Platform MCP returned an invalid directory.');
          return { count: page.count, results: page.results.map((row: unknown) => connection(backend, row)) as Connection[] };
        };
        if (!environmentUid) data = await query(request.offset ?? 0, request.limit ?? 100);
        else {
          // The existing platform MCP has no environment filter. Scan its pages
          // before paginating the matching releases; never show an incomplete page as complete.
          const matching = new Map<string, Connection>();
          for (let offset = 0; ; offset += 100) {
            this.options.signal?.throwIfAborted();
            if (offset >= 10000) throw new ToolingError('API_ERROR', 'MCP discovery is too large; narrow the search.');
            const page = await query(offset, 100);
            for (const value of page.results.filter(belongs)) matching.set(value.resource_release_uid, value);
            if (offset + 100 >= page.count) break;
          }
          const values = [...matching.values()], offset = request.offset ?? 0;
          data = { count: values.length, results: values.slice(offset, offset + (request.limit ?? 100)) };
        }
        if (request.enrichNames) {
          const page = data as McpDiscoveryPage;
          data = { ...page, results: await this.discoveryNames(page.results) };
        }
        summary = 'Available project MCP endpoints; discovery does not save a connection.';
      } else if (request.action === 'mcp-list') {
        const saved = (await this.read()).filter(row => row.backend === backend && belongs(row));
        data = request.readOnly ? saved : await this.backfill(saved);
        summary = 'Saved MCP connections for this backend. Availability is checked when used.';
      } else {
        const releaseUid = uuid(request.releaseUid);
        if (request.action === 'mcp-remove') {
          const saved = (await this.read()).find(row => row.backend === backend && row.resource_release_uid === releaseUid);
          if (saved) requireEnvironment(saved);
          await this.update(rows => rows.filter(row => !(row.backend === backend && row.resource_release_uid === releaseUid)));
          data = { resource_release_uid: releaseUid }; summary = 'The saved connection was removed.';
        } else {
          let value = cached?.value ?? await this.current(backend, releaseUid);
          let savedSnapshot=savedIdentity(value);
          requireEnvironment(value);
          if (request.action !== 'mcp-add') {
            const saved = (await this.read()).find(row => row.backend === backend && row.resource_release_uid === releaseUid);
            if (!saved) throw new ToolingError('INVALID_REQUEST', 'Add this MCP connection before using it.');
            if (saved.mcp_connection.url !== value.mcp_connection.url) throw new ToolingError('INVALID_REQUEST', 'The MCP endpoint changed. Add the release again to confirm its new endpoint.');
            savedSnapshot=savedIdentity(saved);
            value = this.labelled(value, labels(saved));
          }
          const opened = cached ? {client:this.client(value,cached.token,true),token:cached.token,expiresAt:cached.expiresAt} : await this.open(value);
          const client=opened.client;
          // An explicit catalog read always refreshes tools. A following call reuses it.
          let tools = cached && request.action==='mcp-call' ? cached.tools : await client.tools();
          if(cached && request.action==='mcp-call' && !tools.some(tool=>tool.name===request.tool)) tools=await client.tools();
          if (request.action === 'mcp-add') {
            value = this.labelled(value, await this.resolveLabels(value));
            await this.update(rows => [...rows.filter(row => !(row.backend === backend && row.resource_release_uid === releaseUid)), value]);
            data = { connection: value, tools }; summary = 'MCP connection verified and saved. Its tools can now be used through the plugin.';
          } else if (request.action === 'mcp-tools') {
            data = { connection: value, tools }; summary = 'Current tools from the selected MCP.';
          } else if (request.action === 'mcp-call') {
            if (typeof request.tool !== 'string' || !tools.some(tool => tool.name === request.tool)) throw new ToolingError('INVALID_REQUEST', 'The selected tool is absent from the current MCP catalog.');
            if (!request.arguments || typeof request.arguments !== 'object' || Array.isArray(request.arguments)) throw new ToolingError('INVALID_REQUEST', 'Tool arguments must be a JSON object.');
            this.options.signal?.throwIfAborted();
            callStarted = true;
            // A tool that advertises a longer run (`_meta["mainsequence.ai/timeout-seconds/v1"]`) gets it, capped at 300 s.
            const output = await client.request('tools/call', { name: request.tool, arguments: request.arguments },
              { timeoutMs: projectToolTimeoutMs(tools.find(tool => tool.name === request.tool), this.projectTimeoutMs) });
            if (!output || !Array.isArray(output.content)) throw new ToolingError('API_ERROR', 'The MCP tool returned an invalid result.');
            resultData = output;
            if (output.isError) {
              await this.checkAccount?.(!reused);
              throw new ToolingError('MCP_TOOL_ERROR', 'The connected MCP tool returned an error. Its original content and structuredContent are included in the result.');
            }
            data = output; summary = 'The MCP tool completed.';
          } else throw new ToolingError('INVALID_REQUEST', 'Unknown MCP action.');
          if(cache && key && selected && (await this.originalSession.selectionIdentity?.(backend))?.key===selected.key) {
            // Check local selection again before retaining a grant; never extend a lease
            // on a warm call. Unknown/expired credential lifetimes are not cached.
            // A cold setup may renew the same account while resolving labels or
            // checking access. The account-bound checks below remain authoritative;
            // skip retaining an old identity instead of failing an already saved connection.
            const expiresAt=cached?.expiresAt ?? Math.min(Date.now()+60_000,opened.expiresAt-5_000,(selected.expiresAt ?? Infinity)-5_000);
            if(expiresAt>Date.now()) {
              retained={value,token:opened.token,tools,identity:selected.key,account:request.expectedAccount,expiresAt,savedIdentity:savedSnapshot};
            }
          }
        }
      }
      await this.checkAccount?.(!reused);
      if(cache && key && retained && retained.expiresAt>Date.now()) {
        while(cache.size>=32 && !cache.has(key)) cache.delete(cache.keys().next().value!);
        cache.set(key,retained);
      }
      return this.sanitize({ schemaVersion: 1, action: request.action, status: 'success', summary, data });
    } catch (error) {
      const failure = this.options.signal?.aborted ? new ToolingError('CANCELLED', 'The MCP action was cancelled.')
        : error instanceof ToolingError ? error : new ToolingError('INTERNAL_ERROR', 'The MCP action could not complete.');
      if(cache && key && failure.code!=='MCP_TOOL_ERROR') cache.delete(key);
      return this.sanitize({ schemaVersion: 1, action: request.action, status: failure.code === 'CANCELLED' ? 'cancelled' : 'failure',
        summary: failure.message, error: { code: failure.code, message: failure.message, ...(failure.reason ? { reason: failure.reason } : {}) }, ...(resultData === undefined || ['AUTH_REJECTED', 'NOT_AUTHENTICATED'].includes(failure.code) ? {} : { data: resultData }),
        ...(callStarted ? { effects: { state: 'partial-or-uncertain', message: 'The tool may have changed remote state. No automatic retry was attempted; verify the outcome before repeating it.' } } : {}) });
    } finally { this.secrets.clear(); }
  }
}
