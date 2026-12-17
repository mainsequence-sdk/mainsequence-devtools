import { ToolingError } from './models';
import type { McpTool } from './discoveryTypes';
import { DEFAULT_PROJECT_REQUEST_TIMEOUT_MS } from './projectTools';

/** One request's own options; the transport's defaults apply otherwise. */
export type McpRequestOptions = { timeoutMs?: number };
export type McpSend = (message: Record<string, unknown>, options?: McpRequestOptions) => Promise<unknown>;

const safeText = (value: unknown, max: number) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '').trim().slice(0, max);
/** `initialize`, `tools/list`, `tools/call crm_contacts_list`: what a message asked the server for. */
export function describeMcpMessage(message: Record<string, unknown>): string {
  const method = typeof message.method === 'string' ? message.method : 'request';
  const name = method === 'tools/call' && message.params && typeof message.params === 'object' ? (message.params as Record<string, unknown>).name : undefined;
  return typeof name === 'string' && name ? `${method} ${safeText(name, 120)}` : method;
}
/** "0.3", "1", "120": a budget in seconds, as a person reads it. */
export const describeSeconds = (ms: number): string => (ms / 1000).toFixed(ms % 1000 ? 1 : 0);
/** Why a request failed before any response arrived: the system error code (ECONNREFUSED, ENOTFOUND,
 * ECONNRESET, a certificate code) when there is one. Free-text error messages never reach a host:
 * they can carry addresses and credentials. */
export function failureReason(error: unknown): string {
  const code = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code ?? (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : '';
}

/** What a server said about a failure, in its own words: `text` for a person, `code` for a program. */
export type Problem = { text: string; code: string };
const NO_PROBLEM: Problem = { text: '', code: '' };
const sentence = (value: string) => /[.!?]$/.test(value) ? value : value + '.';
const words = (value: unknown, max: number): string => typeof value === 'string' ? safeText(value, max)
  : Array.isArray(value) && value.length && value.every(item => typeof item === 'string') ? safeText(value.join(' '), max) : '';
/** The reason an error body gives: a problem document's `title` and `detail` ("Cloud tenancy required: No
 * cloud tenancy is assigned to this organization."), a lone `detail`, `message` or `error`, or field errors
 * ("name: This field is required."). Bounded and without control characters; the dispatcher redacts
 * credentials before any host sees it. Empty text when the body gives no reason. */
export function problemOf(body: unknown): Problem {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return NO_PROBLEM;
  const row = body as Record<string, unknown>;
  if (row.error && typeof row.error === 'object' && !Array.isArray(row.error)) {
    const nested = problemOf(row.error);
    if (nested.text) return nested;
  }
  const code = typeof row.code === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(row.code) ? row.code : '';
  const title = words(row.title, 200), detail = words(row.detail, 1000) || words(row.message, 1000) || words(row.error, 1000);
  if (title && detail && title !== detail) return { text: `${title.replace(/[.:!?]+$/, '')}: ${sentence(detail)}`, code };
  if (title || detail) return { text: sentence(title || detail), code };
  // Django REST field errors are lists: { "name": ["This field is required."] }.
  const fields = Object.entries(row).filter(([key, value]) => Array.isArray(value) && /^[A-Za-z_][\w.-]{0,60}$/.test(key) && words(value, 300)).slice(0, 5)
    .map(([key, value]) => (key === 'non_field_errors' ? '' : key + ': ') + sentence(words(value, 300)));
  return { text: fields.join(' '), code };
}
/** The reason in an error response's JSON body, read up to 16 KB; nothing for other bodies. */
export async function responseProblem(response: Response): Promise<Problem> {
  if (!response.body) return NO_PROBLEM;
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); size += value.byteLength;
      if (size >= 16_384) break;
    }
  } catch { return NO_PROBLEM; } finally { void reader.cancel().catch(() => undefined); }
  const raw = Buffer.concat(chunks).toString('utf8', 0, Math.min(size, 16_384)).trim();
  if (!raw.startsWith('{')) return NO_PROBLEM;
  try { return problemOf(JSON.parse(raw)); } catch { return NO_PROBLEM; }
}
/** The reason a failed platform tool result gives: its `structuredContent.body` (the backend's error), its
 * structuredContent, or its text block, as JSON or as words. */
export function toolProblem(output: unknown): Problem {
  const result = output && typeof output === 'object' ? output as { structuredContent?: any; content?: unknown } : {};
  for (const body of [result.structuredContent?.body, result.structuredContent]) {
    const problem = problemOf(body);
    if (problem.text) return problem;
  }
  const text = Array.isArray(result.content) ? result.content.find((row: any) => row?.type === 'text' && typeof row.text === 'string')?.text : undefined;
  if (typeof text !== 'string') return { text: '', code: problemOf(result.structuredContent?.body).code };
  try { const problem = problemOf(JSON.parse(text)); if (problem.text) return problem; } catch { /* plain words */ }
  const plain = safeText(text, 300);
  return { text: plain && !plain.startsWith('{') ? sentence(plain) : '', code: problemOf(result.structuredContent?.body).code };
}
/** "Cloud tenancy required: No cloud … organization. The backend X returned HTTP 409 (cloud_tenancy_required)
 * for GET /api/…": the server's reason first, then which server answered which request with which status. */
export const failedResponse = (problem: Problem, where: string, status: string, request: string): string =>
  (problem.text ? problem.text + ' ' : '') + `${where} ${status}${problem.code ? ` (${problem.code})` : ''} for ${request}.`;

/** The platform's stateless Streamable HTTP profile; no legacy SSE endpoint. */
export class McpTransport {
  private sequence = 0;
  constructor(private readonly send: McpSend, private initialized = false) {}

  async initialize(): Promise<void> {
    const result = await this.request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'mainsequence-devtools', version: '0.2.7' },
    });
    if (result?.protocolVersion !== '2025-11-25' || !result?.capabilities?.tools) {
      throw new ToolingError('UNSUPPORTED_ACTION', 'This endpoint does not support the platform MCP tools profile (2025-11-25).');
    }
    await this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.initialized = true;
  }

  async request(method: string, params: Record<string, unknown>, options?: McpRequestOptions): Promise<any> {
    if (method !== 'initialize' && !this.initialized) throw new ToolingError('API_ERROR', 'The MCP connection has not initialized.');
    const id = ++this.sequence;
    const message = { jsonrpc: '2.0', id, method, params };
    const response = await this.send(message, options) as any;
    if (!response || response.jsonrpc !== '2.0' || response.id !== id) {
      throw new ToolingError('API_ERROR', 'The MCP endpoint returned an invalid or mismatched response to ' + describeMcpMessage(message) + '.');
    }
    if (response.error) {
      // The server's own words, bounded; the dispatcher redacts credentials before any host sees them.
      const detail = safeText(response.error.message, 300);
      throw new ToolingError('API_ERROR', 'The MCP endpoint rejected ' + describeMcpMessage(message)
        + (Number.isInteger(response.error.code) ? ' (JSON-RPC ' + response.error.code + ')' : '') + (detail ? ': ' + detail : '.'));
    }
    if (!Object.hasOwn(response, 'result')) throw new ToolingError('API_ERROR', 'The MCP response to ' + describeMcpMessage(message) + ' has no result.');
    return response.result;
  }

  async tools(): Promise<McpTool[]> {
    const tools: McpTool[] = [], cursors = new Set<string>(), names = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.request('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(page?.tools)) throw new ToolingError('API_ERROR', 'The MCP tool catalog is invalid.');
      for (const tool of page.tools) {
        if (!tool || typeof tool.name !== 'string' || !tool.name || !tool.inputSchema || typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema) || names.has(tool.name)) {
          throw new ToolingError('API_ERROR', 'The MCP tool catalog contains an invalid or duplicate tool.');
        }
        const normalized = { ...tool };
        if (typeof normalized.description !== 'string') delete normalized.description;
        for (const field of ['annotations', '_meta']) if (!normalized[field] || typeof normalized[field] !== 'object' || Array.isArray(normalized[field])) delete normalized[field];
        if (normalized.annotations) {
          normalized.annotations = { ...normalized.annotations };
          for (const flag of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
            if (typeof normalized.annotations[flag] !== 'boolean') delete normalized.annotations[flag];
          }
        }
        names.add(tool.name); tools.push(normalized);
      }
      cursor = page.nextCursor;
      if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursors.has(cursor))) {
        throw new ToolingError('API_ERROR', 'The MCP tool catalog returned an invalid pagination cursor.');
      }
      if (cursor) cursors.add(cursor);
      if (tools.length > 10_000 || cursors.size > 100) throw new ToolingError('API_ERROR', 'The MCP tool catalog exceeded the client limit.');
    } while (cursor);
    return tools;
  }
}

/** Read bounded JSON or POST SSE; never reconnect or replay a tool invocation. `target` names the
 * endpoint in errors ("project MCP https://crm.example"), so a person or a model sees which server
 * answered which request with which status. */
export async function readMcpResponse(response: Response, message: Record<string, unknown>, target = 'MCP endpoint'): Promise<unknown> {
  if (response.headers.has('mcp-session-id')) {
    await response.body?.cancel();
    throw new ToolingError('UNSUPPORTED_ACTION', 'Stateful MCP sessions are outside the platform profile.');
  }
  if (!response.ok) {
    throw new ToolingError(response.status === 401 ? 'AUTH_REJECTED' : response.status === 403 ? 'FORBIDDEN' : 'API_ERROR',
      failedResponse(await responseProblem(response), 'The ' + target, 'returned HTTP ' + response.status, describeMcpMessage(message)));
  }
  if (!Object.hasOwn(message, 'id')) {
    await response.body?.cancel();
    if (response.status !== 202 && response.status !== 204) throw new ToolingError('API_ERROR', 'The ' + target + ' did not acknowledge ' + describeMcpMessage(message) + ' (HTTP ' + response.status + ').');
    return undefined;
  }
  const kind = response.headers.get('content-type')?.split(';')[0].trim();
  if (kind !== 'application/json' && kind !== 'text/event-stream') {
    await response.body?.cancel();
    throw new ToolingError('API_ERROR', 'The ' + target + ' returned an unsupported content type for ' + describeMcpMessage(message) + '.');
  }
  if (!response.body) throw new ToolingError('API_ERROR', 'The ' + target + ' returned an empty response to ' + describeMcpMessage(message) + '.');
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let size = 0, text = '';
  const parse = (raw: string) => {
    try { return JSON.parse(raw); } catch { throw new ToolingError('API_ERROR', 'The ' + target + ' returned invalid JSON for ' + describeMcpMessage(message) + '.'); }
  };
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 8_000_000) throw new ToolingError('API_ERROR', 'The MCP response exceeded the client limit.');
      text += decoder.decode(part.value, { stream: true });
      if (kind === 'text/event-stream') {
        // Normalize CRLF only once both bytes have arrived; chunk boundaries may split them.
        text = text.replace(/\r\n/g, '\n');
        let end: number;
        while ((end = text.indexOf('\n\n')) >= 0) {
          const event = text.slice(0, end); text = text.slice(end + 2);
          const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
          if (!data) continue;
          const value = parse(data);
          if (value?.id === message.id && !value.method) return value;
          if (value?.method && Object.hasOwn(value, 'id')) throw new ToolingError('UNSUPPORTED_ACTION', 'The MCP endpoint requested an unsupported client capability.');
          if (value && Object.hasOwn(value, 'id')) throw new ToolingError('API_ERROR', 'The MCP stream returned a mismatched response.');
        }
      }
    }
    text += decoder.decode();
    if (kind === 'application/json') return parse(text);
    throw new ToolingError('API_ERROR', 'The MCP stream from the ' + target + ' ended before the response to ' + describeMcpMessage(message) + ' arrived. The call was not retried.');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** One request to a project's MCP endpoint with the release credential. The budget is the project
 * request timeout (default 120 s: a scaled-to-zero release has taken over a minute to answer
 * `initialize`), or the caller's own for a tool that advertises a longer run. A timeout and a
 * connection failure keep the same code, `BACKEND_UNREACHABLE`, and say which they were. */
export async function sendProjectMcp(url: string, token: string, message: Record<string, unknown>, options: {
  fetch?: typeof fetch; signal?: AbortSignal; timeoutMs?: number;
}): Promise<unknown> {
  options.signal?.throwIfAborted();
  const controller = new AbortController(), abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  const budget = options.timeoutMs ?? DEFAULT_PROJECT_REQUEST_TIMEOUT_MS;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, budget);
  const origin = (() => { try { return new URL(url).origin; } catch { return url; } })();
  try {
    return await readMcpResponse(await (options.fetch ?? fetch)(url, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      ...(['initialize', 'notifications/initialized', 'tools/list'].includes(String(message.method)) ? { cache: 'force-cache' as const } : {}),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': '2025-11-25' },
      body: JSON.stringify(message),
    }), message, 'project MCP ' + origin);
  } catch (error) {
    if (options.signal?.aborted) throw new ToolingError('CANCELLED', 'The MCP request was cancelled. Cancellation does not undo a remote operation.');
    if (error instanceof ToolingError) throw error;
    if (timedOut) throw new ToolingError('BACKEND_UNREACHABLE', 'The project MCP ' + describeMcpMessage(message) + ' request to ' + origin + ' timed out after ' + describeSeconds(budget) + ' s. It was not retried.');
    const reason = failureReason(error);
    throw new ToolingError('BACKEND_UNREACHABLE', 'The project MCP ' + describeMcpMessage(message) + ' request to ' + origin + ' failed before a response arrived' + (reason ? ' (' + reason + ')' : '') + '. It was not retried.');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}
