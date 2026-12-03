/**
 * D112 (plan §2.5, §2.8, §2.10, §2.11): the kernel proxy's MCP JSON-RPC
 * enforcement for a caller that reached a provider's interface by an
 * `interface.use` grant (`locals.access.grant`, set by `decide()` through the
 * one grant resolver). It never re-decides access: it narrows what the
 * granted caller may say on the connection the gate already let through.
 *
 *   request   POST application/json only, no Content-Encoding, ≤ 1 MiB, JSON-RPC 2.0.
 *             Per message: initialize, ping, client notifications, tools/list
 *             (filtered), tools/call of a granted tool. Everything else is
 *             refused (resources, prompts, completion, logging, tasks, client
 *             responses to server requests, …). One refused element refuses
 *             the whole batch; nothing is forwarded in part. GET (a stream)
 *             and DELETE (a bound session) as the spec has them; other
 *             methods 405.
 *   response  tools/list results keep the granted tools only, in JSON and in
 *             SSE (parsed across chunks); server-to-client requests and
 *             responses to ids this request did not send are dropped; any
 *             other 2xx body is a 502; `x-aura-*` headers are removed.
 *   sessions  an `Mcp-Session-Id` the provider gave this grant and consumer
 *             instance is usable by that pair only; any other is a 404 (the
 *             spec's "initialize again").
 *   streams   every delegated forward follows its grant (streamSession
 *             `followSession` + `grantSession`): a revoke, expiry, re-grant or
 *             the `interface-grants` switch going off aborts it, JSON
 *             long-polls and SSE alike.
 *   note      each forward carries the relay note `g` (core relayClaim.ts),
 *             bound to provider, caller, both installations, the operation
 *             and a one-time id `n` registered in the kernel's in-flight
 *             table for exactly the life of the call (P2).
 *   audit     `interface.call` per tools/call (tool and outcome) and `interface.refused`
 *             per refused request (reason code) in the execution trail
 *             `audit:interface`; `interface.grant.first-use` once per grant
 *             record in the admin trail (owner decision 9 A). Never a payload,
 *             argument or result.
 *
 * Pure apart from `liveDelegationDeps`: no Astro, every effect injected.
 */
import * as core from '@aura/core';
import type { AuditInput } from '@aura/core';
import { GRANT_FOLLOW_EVENTS, followSession, grantSession } from '../streamSession.ts';
import { relayClaimFor, type RelayNote, type RelaySigner } from './relay.ts';
import type { InterfaceGrantRef } from './types.ts';

// ── The grant the gate let the caller through on ───────────────────────────

/**
 * What `decide()` puts on `locals.access.grant` (interfaceGrants.ts
 * `interfaceGrantFor`): the live, active grant of this caller for this
 * address. `tools` is the EFFECTIVE set (approved minus the provider's
 * current `delegation.never`, core `interfaceGrantState`).
 */
export type GrantRef = InterfaceGrantRef;

/**
 * One approved record of one grant, for the session-id map: `key`
 * (interfaceGrants.ts `grantKey`) names the grant slot, so the approval, both installations and the expiry
 * are added. A re-grant (renewal, other tools) is another binding, so no
 * session id carries over.
 */
export const sessionBindingKey = (g: GrantRef): string =>
  [g.key, g.approval ?? '', g.consumerInstallationId, g.providerInstallationId, String(g.expiresAt),
    // D113 F8: a forwarder's sessions for one original caller are never another caller's, nor its own direct ones.
    ...(g.onBehalfOf ? [`on:${g.onBehalfOf.app}`, g.onBehalfOf.instanceId, g.onBehalfOf.permission] : [])].join('\0');

// ── Request check ───────────────────────────────────────────────────────────

export const MCP_MAX_REQUEST_BYTES = 1 << 20;
/** A non-streamed answer larger than this is refused (fail closed, the filter has to hold it). */
export const MCP_MAX_RESPONSE_BYTES = 8 << 20;
const MAX_BATCH = 100;
export const MCP_SESSION_HEADER = 'mcp-session-id';

/** Closed labels: the audit's and the refusal's reason. */
export type McpRefusalReason =
  | 'http-method' | 'content-type' | 'content-encoding' | 'too-large' | 'parse-error' | 'invalid-request'
  | 'method-refused' | 'client-response' | 'tool-not-granted' | 'batch-calls' | 'session-unknown' | 'session-required'
  | 'relay-unavailable' | 'grant-ended' | 'bad-upstream' | 'session-conflict' | 'wrong-provider';

/** A checked request: exactly what may be forwarded, and what its answer may carry. */
export interface McpPlan {
  method: 'POST' | 'GET' | 'DELETE';
  /** The checked body, forwarded as is (the request stream is never read again). */
  body: string | null;
  sessionId: string | null;
  /** The relay note's operation (relay.ts `relayGrantNoteFor` `op`): `tools/call:<tool>` (a batch: `tools/call:<a>#<b>`), the single method, `batch`, `stream` or `session/delete`. */
  op: string;
  /** Ids (`idKey`) of every request in the body, and of its tools/list and tools/call requests. */
  ids: Set<string>;
  lists: Set<string>;
  calls: Map<string, string>;
  initialize: boolean;
}

export type McpCheck =
  | { ok: true; plan: McpPlan }
  | { ok: false; reason: McpRefusalReason; response: Response; tool?: string };

const ALLOWED_REQUESTS = new Set(['initialize', 'ping', 'tools/list', 'tools/call']);

/**
 * Discovery a granted caller's client makes after `initialize` (MCP clients list resources and prompts too) that the
 * grant does not cover (tools only): the shell answers it itself with an empty list, never the provider's. Any other
 * request outside ALLOWED_REQUESTS: -32601 Method not found. Both HTTP 200 (a 403 reads as "access denied" to a
 * client such as ChatGPT's connector, live 2026-12-03); nothing is forwarded either way.
 */
const LOCAL_EMPTY: Readonly<Record<string, Record<string, unknown[]>>> = {
  'resources/list': { resources: [] },
  'resources/templates/list': { resourceTemplates: [] },
  'prompts/list': { prompts: [] },
};
type LocalAnswer = { jsonrpc: '2.0'; id: unknown; result?: unknown; error?: { code: number; message: string } };
function localAnswer(id: unknown, method: string): LocalAnswer {
  const empty = Object.prototype.hasOwnProperty.call(LOCAL_EMPTY, method) ? LOCAL_EMPTY[method] : undefined;
  return empty ? { jsonrpc: '2.0', id, result: { ...empty } } : { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
}
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/** A JSON-RPC id as a map key: `1` and `"1"` are different ids. */
export const idKey = (id: unknown): string => JSON.stringify(id);

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  });
}

const rpcError = (status: number, code: number, message: string, id: unknown = null, data?: Record<string, unknown>): Response =>
  json(status, { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });

function refuse(reason: McpRefusalReason, response: Response, tool?: string): McpCheck {
  return { ok: false, reason, response, ...(tool ? { tool } : {}) };
}

function mediaType(v: string | null): string {
  return (v ?? '').split(';')[0]!.trim().toLowerCase();
}

/** The body as UTF-8 text, or null past `max` bytes. Throws on invalid UTF-8. */
async function readCapped(stream: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!stream) return '';
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return new TextDecoder('utf-8', { fatal: true }).decode(all);
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const validId = (id: unknown): boolean => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

/**
 * Check one delegated request against its grant. Reads the body once (the
 * caller forwards `plan.body`, never `request.body`).
 */
export async function checkMcpRequest(request: Request, grant: GrantRef, sessions: McpSessionTable): Promise<McpCheck> {
  const method = request.method.toUpperCase();
  if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
    return refuse('http-method', json(405, { error: 'method-not-allowed', message: 'A granted MCP interface takes POST, GET and DELETE only.' }, { Allow: 'GET, POST, DELETE' }));
  }
  const sessionId = request.headers.get(MCP_SESSION_HEADER);
  if (sessionId !== null && !sessions.owns(sessionId, grant)) {
    return refuse('session-unknown', json(404, { error: 'session-unknown', message: 'Unknown MCP session for this grant: initialize again.' }));
  }
  if (method === 'GET') return { ok: true, plan: emptyPlan('GET', sessionId, 'stream') };
  if (method === 'DELETE') {
    if (sessionId === null) return refuse('session-required', json(400, { error: 'session-required', message: 'DELETE ends a bound MCP session: send its Mcp-Session-Id.' }));
    return { ok: true, plan: emptyPlan('DELETE', sessionId, 'session/delete') };
  }

  const encoding = (request.headers.get('content-encoding') ?? '').trim().toLowerCase();
  if (encoding && encoding !== 'identity') {
    return refuse('content-encoding', json(415, { error: 'content-encoding', message: 'A granted MCP call is sent uncompressed (it is checked before it is forwarded).' }));
  }
  if (mediaType(request.headers.get('content-type')) !== 'application/json') {
    return refuse('content-type', json(415, { error: 'content-type', message: 'A granted MCP call is application/json.' }));
  }
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MCP_MAX_REQUEST_BYTES) return refuse('too-large', json(413, { error: 'too-large' }));
  let text: string | null;
  try { text = await readCapped(request.body, MCP_MAX_REQUEST_BYTES); } catch { return refuse('parse-error', rpcError(400, -32700, 'Parse error')); }
  if (text === null) return refuse('too-large', json(413, { error: 'too-large' }));
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return refuse('parse-error', rpcError(400, -32700, 'Parse error')); }

  const batch = Array.isArray(parsed);
  const messages: unknown[] = batch ? parsed as unknown[] : [parsed];
  if (messages.length === 0 || messages.length > MAX_BATCH) return refuse('invalid-request', rpcError(400, -32600, 'Invalid Request'));
  const plan = emptyPlan('POST', sessionId, '');
  plan.body = text;
  const granted = new Set(grant.tools);
  const methods: string[] = [];
  /** Requests the shell answers itself (outside the allowlist), and the ids of the ones it would forward. */
  const local: LocalAnswer[] = [];
  const forwardable: unknown[] = [];
  for (const m of messages) {
    if (!isObject(m) || m['jsonrpc'] !== '2.0') return refuse('invalid-request', rpcError(400, -32600, 'Invalid Request'));
    const id = m['id'];
    const hasId = 'id' in m;
    if (typeof m['method'] !== 'string') {
      // A client's answer to a server request (sampling, elicitation, roots): not for a delegated caller.
      if (hasId && ('result' in m || 'error' in m)) {
        return refuse('client-response', rpcError(403, -32600, 'Responses to server requests are not accepted from a granted caller', null));
      }
      return refuse('invalid-request', rpcError(400, -32600, 'Invalid Request'));
    }
    const name = m['method'];
    if (!hasId) {
      if (!name.startsWith('notifications/')) return refuse('method-refused', rpcError(403, -32601, 'Method not available to a granted caller'));
      methods.push(name);
      continue;
    }
    if (!validId(id)) return refuse('invalid-request', rpcError(400, -32600, 'Invalid Request'));
    const key = idKey(id);
    if (plan.ids.has(key)) return refuse('invalid-request', rpcError(400, -32600, 'Invalid Request: duplicate id'));
    plan.ids.add(key);
    const replyId = batch ? null : id;
    if (!ALLOWED_REQUESTS.has(name)) {
      // Never forwarded. The shell answers it itself, MCP-conformant (a client's discovery after initialize must not
      // read as "access denied"): an empty list for resources/prompts, else -32601 Method not found.
      local.push(localAnswer(id, name));
      continue;
    }
    forwardable.push(id);
    methods.push(name);
    if (name === 'initialize') plan.initialize = true;
    if (name === 'tools/list') plan.lists.add(key);
    if (name === 'tools/call') {
      const params = m['params'];
      const tool = isObject(params) ? params['name'] : undefined;
      if (typeof tool !== 'string' || !granted.has(tool)) {
        return refuse('tool-not-granted', rpcError(403, -32001, 'Tool not granted', replyId, typeof tool === 'string' ? { tool } : undefined),
          typeof tool === 'string' && TOOL_NAME.test(tool) ? tool : undefined);
      }
      plan.calls.set(key, tool);
    }
  }
  if (local.length) {
    // Nothing is forwarded: a request the shell answers itself is never sent on (and a batch mixing it with forwarded
    // methods gets those answered "send separately"), HTTP 200 with the JSON-RPC answers. Audited as method-refused.
    const answers: LocalAnswer[] = [
      ...local,
      ...forwardable.map((fid) => ({ jsonrpc: '2.0' as const, id: fid, error: { code: -32600, message: 'Send this request on its own: this batch mixes it with methods AuraOS answers itself' } })),
    ];
    return refuse('method-refused', json(200, batch ? answers : answers[0]));
  }
  // P2: one note names its operation. The tools of a batch, in order, once each (relay.ts: `tools/call:<a>#<b>`).
  const called = [...new Set(plan.calls.values())];
  plan.op = called.length ? `tools/call:${called.join('#')}` : (methods.length === 1 ? methods[0]! : 'batch');
  // A note's fields are at most 256 characters (core relayClaim `verifyRelayNote`).
  if (plan.op.length > 256) return refuse('batch-calls', rpcError(403, -32600, 'Too many tools in one request from a granted caller'));
  return { ok: true, plan };
}

function emptyPlan(method: McpPlan['method'], sessionId: string | null, op: string): McpPlan {
  return { method, body: null, sessionId, op, ids: new Set(), lists: new Set(), calls: new Map(), initialize: false };
}

// ── Response filter ─────────────────────────────────────────────────────────

export interface McpFilterContext {
  /** The effective granted tools. */
  tools: ReadonlySet<string>;
  ids: ReadonlySet<string>;
  lists: ReadonlySet<string>;
  calls: ReadonlyMap<string, string>;
  /** A response to a tools/call: whether it came without a JSON-RPC error. */
  onCall?(tool: string, ok: boolean): void;
}

export const filterContext = (plan: McpPlan, grant: GrantRef, onCall?: McpFilterContext['onCall']): McpFilterContext =>
  ({ tools: new Set(grant.tools), ids: plan.ids, lists: plan.lists, calls: plan.calls, ...(onCall ? { onCall } : {}) });

/**
 * One server message as the granted caller may see it, or null (dropped):
 * notifications pass; server-to-client requests are dropped (the caller
 * could not answer them); a response passes only for an id this request
 * sent, a tools/list result with the granted tools only.
 */
function filterOne(m: unknown, ctx: McpFilterContext): Record<string, unknown> | null {
  if (!isObject(m)) return null;
  if (typeof m['method'] === 'string') return 'id' in m ? null : m;
  if (!('id' in m)) return null;
  const key = idKey(m['id']);
  if (!ctx.ids.has(key)) return null;
  const tool = ctx.calls.get(key);
  if (tool !== undefined) ctx.onCall?.(tool, !('error' in m) && 'result' in m);
  if (ctx.lists.has(key) && 'result' in m) {
    const result = isObject(m['result']) ? m['result'] : {};
    const tools = Array.isArray(result['tools']) ? result['tools'] : [];
    return { ...m, result: { ...result, tools: tools.filter((t) => isObject(t) && typeof t['name'] === 'string' && ctx.tools.has(t['name'])) } };
  }
  return m;
}

/** A parsed JSON-RPC body (one message or a batch) filtered; undefined when nothing of it may pass. */
export function filterMessages(value: unknown, ctx: McpFilterContext): unknown {
  if (Array.isArray(value)) {
    const kept = value.map((m) => filterOne(m, ctx)).filter((m): m is Record<string, unknown> => m !== null);
    return kept.length ? kept : undefined;
  }
  return filterOne(value, ctx) ?? undefined;
}

/** A JSON answer filtered, or null when it is no JSON-RPC answer for this request (the proxy answers 502). */
export function filterJsonText(text: string, ctx: McpFilterContext): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  const out = filterMessages(parsed, ctx);
  return out === undefined ? null : JSON.stringify(out);
}

const MAX_SSE_EVENT = 4 << 20;

/**
 * SSE rewritten message by message (`data:` JSON-RPC through
 * `filterMessages`; `id:`/`event:`/`retry:` and comments pass). Events may
 * be split across chunks anywhere, and lines end in LF, CRLF or CR. An event
 * whose data is no JSON, or of which nothing may pass, is dropped whole; an
 * unterminated last event is dropped (as the SSE spec has it); an event
 * larger than 4 MiB ends the stream (fail closed).
 */
export function mcpSseFilter(ctx: McpFilterContext): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buf = '';
  let pendingCr = false;
  let lines: string[] = [];
  let eventSize = 0;
  const emit = (controller: TransformStreamDefaultController<Uint8Array>) => {
    const event = lines;
    lines = [];
    eventSize = 0;
    if (event.length === 0) return;
    const data: string[] = [];
    const keep: string[] = [];
    for (const line of event) {
      if (line.startsWith(':')) { keep.push(line); continue; }
      const at = line.indexOf(':');
      const field = at < 0 ? line : line.slice(0, at);
      let value = at < 0 ? '' : line.slice(at + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') data.push(value);
      else if (field === 'id' || field === 'event' || field === 'retry') keep.push(`${field}: ${value}`);
    }
    if (data.length) {
      let parsed: unknown;
      try { parsed = JSON.parse(data.join('\n')); } catch { return; }
      const out = filterMessages(parsed, ctx);
      if (out === undefined) return;
      keep.push(`data: ${JSON.stringify(out)}`);
    }
    controller.enqueue(encoder.encode(`${keep.join('\n')}\n\n`));
  };
  const feed = (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (pendingCr && text.startsWith('\n')) text = text.slice(1);
    pendingCr = false;
    buf += text;
    for (;;) {
      const m = /\r\n|\r|\n/.exec(buf);
      if (!m) break;
      // A CR at the very end may be the first half of a CRLF split across chunks.
      if (m[0] === '\r' && m.index === buf.length - 1) { pendingCr = true; }
      const line = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      if (line === '') emit(controller);
      else {
        eventSize += line.length;
        if (eventSize > MAX_SSE_EVENT) throw new Error('mcp-sse-event-too-large');
        lines.push(line);
      }
    }
    if (buf.length + eventSize > MAX_SSE_EVENT) throw new Error('mcp-sse-event-too-large');
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { feed(decoder.decode(chunk, { stream: true }), controller); },
    flush(controller) { feed(decoder.decode(), controller); /* an unterminated event is dropped */ },
  });
}

/** Response headers for a granted caller: no `x-aura-*` (the relay note, the provider's ids), no cookie. */
export function delegatedResponseHeaders(from: Headers): Headers {
  const out = new Headers(from);
  for (const name of [...out.keys()]) if (name.toLowerCase().startsWith('x-aura-')) out.delete(name);
  for (const name of ['content-encoding', 'content-length', 'set-cookie', 'location']) out.delete(name);
  return out;
}

// ── Session ids ─────────────────────────────────────────────────────────────

interface SessionEntry { key: string; consumer: string; permission: string; consumerInstanceId: string }
const MAX_SESSIONS = 2000;

/**
 * `Mcp-Session-Id` → the grant record and consumer instance it was given
 * to. In memory: a shell restart forgets every binding, and an unknown id
 * is a 404 (the client initializes again). An id of the owner's or of
 * another app is never in here for this grant, so never usable.
 */
export class McpSessionTable {
  private readonly byId = new Map<string, SessionEntry>();

  owns(id: string, grant: GrantRef): boolean {
    const e = this.byId.get(id);
    return !!e && e.key === sessionBindingKey(grant) && e.consumerInstanceId === grant.consumerInstanceId;
  }

  /** Bind an id the provider answered with; false when it is bound to someone else. */
  bind(id: string, grant: GrantRef): boolean {
    const e = this.byId.get(id);
    if (e) return this.owns(id, grant);
    if (this.byId.size >= MAX_SESSIONS) this.byId.delete(this.byId.keys().next().value!);
    this.byId.set(id, { key: sessionBindingKey(grant), consumer: grant.consumer, permission: grant.permission, consumerInstanceId: grant.consumerInstanceId });
    return true;
  }

  drop(id: string): void { this.byId.delete(id); }

  /** Drop every id of one grant record; the ids dropped. */
  dropGrant(grant: GrantRef): string[] {
    const key = sessionBindingKey(grant);
    return this.dropWhere((e) => e.key === key);
  }

  /** Drop every id of a consumer's permission (a grant change), or all (`null`: the switch). */
  dropFor(consumer: string | null, permission?: string): string[] {
    return this.dropWhere((e) => consumer === null || (e.consumer === consumer && (!permission || e.permission === permission)));
  }

  get size(): number { return this.byId.size; }

  private dropWhere(pred: (e: SessionEntry) => boolean): string[] {
    const out: string[] = [];
    for (const [id, e] of this.byId) if (pred(e)) { this.byId.delete(id); out.push(id); }
    return out;
  }
}

/**
 * Keep the table in step with grants without any open stream: a grant change
 * or expiry drops that consumer's ids, the switch drops all. Returns the
 * unsubscribe.
 */
export function followGrantChanges(sessions: McpSessionTable, dropNotes?: (key?: string) => void): () => void {
  const onGrant = (e: { subjectKind: string; subjectId: string; permission: string }) => {
    if (e.subjectKind === 'app' && core.parseInterfaceUsePermission(e.permission)) sessions.dropFor(e.subjectId, e.permission);
  };
  const onOption = (e: { id: string; value: unknown }) => {
    if (e.id !== core.INTERFACE_GRANTS_OPTION) return;
    sessions.dropFor(null);
    if (e.value === false) { try { dropNotes?.(); } catch { /* the notes' TTL is the backstop */ } }
  };
  core.OsEventBus.on('permissions:changed', onGrant);
  core.OsEventBus.on('security:optionChanged', onOption);
  return () => {
    core.OsEventBus.off('permissions:changed', onGrant);
    core.OsEventBus.off('security:optionChanged', onOption);
  };
}

// ── The delegated forward ───────────────────────────────────────────────────

/** relay.ts `relayGrantNoteFor(mgr, call, ref, op)` bound to the live AppManager: signs the note `g` and registers it in flight. */
export type GrantNoteSigner = (call: { appId: string; instanceId: string; method: string; path: string }, ref: GrantRef, op: string) => RelayNote | null;

export interface DelegationDeps {
  fetch: typeof fetch;
  /** Sign the note `g` and register it in flight (relay.ts `relayGrantNoteFor`); null: refuse the call. */
  note: GrantNoteSigner;
  /** End every note of one grant (`ref.key`) in flight, or all (interfaceGrants.ts `dropGrantNotes`). */
  dropNotes?(key?: string): void;
  sessions: McpSessionTable;
  /** The admin trail (`audit:admin`): the first use of a grant (owner decision 9 A). */
  audit(entry: AuditInput): Promise<unknown>;
  /** The execution trail (`audit:interface`): every `interface.call` (owner decision 9 A). */
  callAudit(entry: AuditInput): Promise<unknown>;
  /** Refused requests, aggregated into their own retention (`audit:interface:refused`, owner F6). */
  refusals: RefusalAggregator;
  /** GrantStore.touch for the grant; `first` once per record. */
  touch(grant: GrantRef, at: number): Promise<{ first: boolean } | null>;
  /** Create a notification as AuraOS (SYSTEM_CALLER). */
  notify(input: Record<string, unknown>): Promise<unknown>;
  appName(appId: string): string | null;
  now(): number;
  heartbeatMs: number;
}

export interface DelegatedCall {
  /** The caller's request (its abort signal); its body was read by `checkMcpRequest`. */
  request: Request;
  plan: McpPlan;
  grant: GrantRef;
  targetUrl: string;
  /** The path (with query) the provider receives: what the relay claim names. */
  path: string;
  /** Forward headers, shell credentials stripped, ids set; the relay note is added here. */
  headers: Headers;
  instance: { appId: string; instanceId: string };
  /** The proxy's identity gate on the upstream answer: its refusal, or null. */
  gate(upstream: Response): Response | null;
  /** The kernel's grant resolver again (interfaceGrants.ts `recheckInterfaceGrant`): is this grant record still the live one? */
  stillLive(): Promise<boolean>;
}

const AUDIT_BY = { kind: 'system' } as const;

function auditBase(g: GrantRef): Pick<AuditInput, 'by' | 'target'> & { detail: Record<string, unknown> } {
  return {
    by: AUDIT_BY, target: `app:${g.consumer}`,
    detail: {
      consumer: g.consumer, consumerInstance: g.consumerInstanceId, provider: g.provider, interface: g.interface, user: g.userId,
      // D113 F8: a forwarder's onward call names the original caller it acts for (the audit names the real actor).
      ...(g.onBehalfOf ? { onBehalfOf: g.onBehalfOf.app, onBehalfOfInstance: g.onBehalfOf.instanceId, onBehalfOfGrant: g.onBehalfOf.permission } : {}),
    },
  };
}

async function safeAudit(deps: Pick<DelegationDeps, 'audit'>, entry: AuditInput): Promise<void> {
  try { await deps.audit(entry); } catch { /* the audit trail must not fail the call */ }
}

let unwritten = 0;

/**
 * Execution events that could not be written since this shell started
 * (owner decision 9 A: never dropped silently). Shown with the stream's
 * retention by `GET /api/admin/audit?stream=interface`.
 */
export const unwrittenCallAudits = (): number => unwritten;

/** One execution event. A failed write never fails the call, but it is counted and logged (no detail beyond the action). */
async function callAudit(deps: Pick<DelegationDeps, 'callAudit'>, entry: AuditInput): Promise<void> {
  try {
    await deps.callAudit(entry);
  } catch (err) {
    unwritten += 1;
    console.error(`[proxy] interface audit write failed (${entry.action}, ${unwritten} unwritten since start): ${(err as Error).message}`);
  }
}

/** A refused request (an ungranted tool, a refused method, a malformed body, the grant ended…): aggregated, never the body. */
export async function auditRefusal(deps: Pick<DelegationDeps, 'refusals'>, grant: GrantRef, reason: McpRefusalReason, tool?: string): Promise<void> {
  deps.refusals.add(grant, reason, tool ?? null);
}

// ── refusal aggregation (owner, F6) ─────────────────────────────────────────

/** One tumbling window: identical refusals in it become ONE entry with a count and the first and last occurrence. */
export const REFUSAL_WINDOW_MS = 60_000;
/** Distinct refusals one caller (consumer instance) may hold per window; more fold into its one `varied` entry. */
export const REFUSAL_KEYS_PER_CALLER = 16;
/** The whole table; beyond it every new refusal folds into one global `overflow` entry. */
export const REFUSAL_KEYS_MAX = 2_048;

interface PendingRefusal {
  grant: Pick<GrantRef, 'consumer' | 'consumerInstanceId' | 'provider' | 'interface' | 'userId'> | null;
  reason: string;
  tool: string | null;
  fold?: 'varied' | 'overflow';
  count: number;
  firstAt: number;
  lastAt: number;
}

/**
 * Refused delegated requests, aggregated (owner F6): identical refusals (same
 * authenticated caller instance, target interface, user, reason and tool)
 * within REFUSAL_WINDOW_MS are one `interface.refused` entry with `count`,
 * `firstAt` and `lastAt`. The table is bounded twice: a caller that varies its
 * requests (tools, ids, sizes, reasons) gets at most REFUSAL_KEYS_PER_CALLER
 * keys, then everything else of it folds into one `varied` entry; past
 * REFUSAL_KEYS_MAX keys, into one global `overflow` entry. Nothing is dropped:
 * every refusal is counted in some entry. The entries go to their own
 * retention (`audit:interface:refused`), so refusals can never push
 * `interface.call` executions out of `audit:interface`.
 */
export class RefusalAggregator {
  private readonly table = new Map<string, PendingRefusal>();
  private readonly perCaller = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly write: (entry: AuditInput) => Promise<unknown>,
    private readonly now: () => number = Date.now,
    private readonly opts: { windowMs?: number; perCaller?: number; max?: number; timers?: boolean } = {},
  ) {}

  /** Distinct entries waiting for the window's end (tests, diagnostics). */
  get size(): number { return this.table.size; }

  add(grant: GrantRef, reason: string, tool: string | null): void {
    const at = this.now();
    const caller = grant.consumerInstanceId;
    const target = `${grant.provider}/${grant.interface}`;
    const exact = `${caller}|${target}|${grant.userId}|${reason}|${tool ?? ''}`;
    let key = exact;
    let fold: PendingRefusal['fold'];
    if (!this.table.has(exact)) {
      if (this.table.size >= (this.opts.max ?? REFUSAL_KEYS_MAX)) { key = '*overflow*'; fold = 'overflow'; }
      else if ((this.perCaller.get(caller) ?? 0) >= (this.opts.perCaller ?? REFUSAL_KEYS_PER_CALLER)) { key = `${caller}|*varied*`; fold = 'varied'; }
      if (fold === 'varied' && !this.table.has(key) && this.table.size >= (this.opts.max ?? REFUSAL_KEYS_MAX)) { key = '*overflow*'; fold = 'overflow'; }
    }
    const cur = this.table.get(key);
    if (cur) { cur.count += 1; cur.lastAt = at; }
    else {
      this.table.set(key, {
        grant: fold === 'overflow' ? null : grant, reason: fold ? '*' : reason, tool: fold ? null : tool,
        ...(fold ? { fold } : {}), count: 1, firstAt: at, lastAt: at,
      });
      if (!fold) this.perCaller.set(caller, (this.perCaller.get(caller) ?? 0) + 1);
    }
    if (!this.timer && this.opts.timers !== false) {
      this.timer = setTimeout(() => { void this.flush(); }, this.opts.windowMs ?? REFUSAL_WINDOW_MS);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  /** End the window: write one entry per key, empty the table. A failed write is counted as unwritten events, never silent. */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const pending = [...this.table.values()];
    this.table.clear();
    this.perCaller.clear();
    for (const p of pending) {
      const detail: Record<string, unknown> = p.grant
        ? { consumer: p.grant.consumer, consumerInstance: p.grant.consumerInstanceId, provider: p.grant.provider, interface: p.grant.interface, user: p.grant.userId }
        : { consumer: '*' };
      try {
        await this.write({
          by: AUDIT_BY, ...(p.grant ? { target: `app:${p.grant.consumer}` } : {}), action: 'interface.refused', outcome: 'denied',
          detail: { ...detail, reason: p.reason, ...(p.tool ? { tool: p.tool } : {}), ...(p.fold ? { aggregated: p.fold } : {}), count: p.count, firstAt: p.firstAt, lastAt: p.lastAt },
        });
      } catch (err) {
        unwritten += p.count;
        console.error(`[proxy] interface refusal audit write failed (${p.count} refusals, ${unwritten} unwritten since start): ${(err as Error).message}`);
      }
    }
  }
}

let liveRefusals: RefusalAggregator | null = null;
/** The shell's one aggregator (lazy; its window timer is unref'd). */
function liveRefusalAggregator(): RefusalAggregator {
  liveRefusals ??= new RefusalAggregator((entry) => core.getAuthServices().interfaceRefusalAudit.record(entry));
  return liveRefusals;
}

/** End the live aggregator's window now (tests; a shell shutdown hook may call it). */
export const flushRefusals = (): Promise<void> => (liveRefusals ? liveRefusals.flush() : Promise.resolve());

function whenText(at: number | null): string {
  if (at === null) return 'Never (until you revoke it)';
  try {
    return new Date(at).toLocaleString('en-GB', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return new Date(at).toISOString();
  }
}

/** The first-use notice (plan §2.10): AuraOS's own, server data only. */
export function firstUseNoticeInput(grant: GrantRef, names: { consumer: string; provider: string }): Record<string, unknown> {
  return {
    type: 'simple',
    title: `${names.consumer} used ${names.provider} for the first time`.slice(0, 200),
    text: [
      `Tools: ${grant.tools.join(', ')}.`,
      `Expires: ${whenText(grant.expiresAt)}.`,
      'Manage in Settings → Users & Identities → Interface grants.',
    ].join('\n').slice(0, 4000),
    priority: 'medium',
    visibility: 'private',
    publicTitle: 'An app used a granted interface for the first time',
  };
}

/**
 * Forward one checked request for a granted caller and filter its answer.
 * The upstream fetch has its own AbortController, linked to the caller's
 * signal and ended by the grant follower; the note `n` is in flight for
 * exactly the life of the call (released when the answer ends, is aborted
 * or the grant ends).
 */
export async function forwardDelegated(call: DelegatedCall, deps: DelegationDeps): Promise<Response> {
  const { plan, grant, headers } = call;
  let note: RelayNote | null = null;
  try { note = deps.note({ ...call.instance, method: plan.method, path: call.path }, grant, plan.op); } catch { note = null; }
  if (!note) {
    await auditRefusal(deps, grant, 'relay-unavailable');
    return json(503, { error: 'relay-unavailable', message: 'The provider cannot be reached for a granted call right now.' });
  }
  headers.set(core.RELAY_CLAIM_HEADER, note.header);
  for (const h of ['last-event-id', 'content-length', 'content-encoding', 'transfer-encoding']) headers.delete(h);
  const held = note;
  const release = () => { try { held.release(); } catch { /* the note's TTL is the backstop */ } };
  const ctl = new AbortController();
  const onCallerAbort = () => ctl.abort();
  if (call.request.signal.aborted) ctl.abort();
  else call.request.signal.addEventListener('abort', onCallerAbort, { once: true });

  // Every tools/call is audited once: with its answer, or when the call ends without one.
  const unanswered = new Map(plan.calls);
  const used = (tool: string, ok: boolean) => {
    for (const [k, t] of unanswered) if (t === tool) { unanswered.delete(k); break; }
    void callAudit(deps, { ...auditBase(grant), action: 'interface.call', outcome: ok ? 'ok' : 'failed',
      detail: { ...auditBase(grant).detail, tool, result: ok ? 'allowed' : 'rpc-error' } });
    if (ok) void recordUse(deps, grant, tool);
  };
  let status = 0;
  let ended = false;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    following.stop();
    call.request.signal.removeEventListener('abort', onCallerAbort);
    release();
    for (const tool of unanswered.values()) {
      void callAudit(deps, { ...auditBase(grant), action: 'interface.call', outcome: 'failed',
        detail: { ...auditBase(grant).detail, tool, result: ended ? 'grant-ended' : 'no-answer', ...(status ? { status } : {}) } });
    }
    unanswered.clear();
  };
  const following = followSession(grantSession(call.stillLive), () => {
    ended = true;
    deps.sessions.dropGrant(grant);
    try { deps.dropNotes?.(grant.key); } catch { /* the notes' TTL is the backstop */ }
    void auditRefusal(deps, grant, 'grant-ended');
    ctl.abort();
    finish();
  }, { events: GRANT_FOLLOW_EVENTS, deadline: grant.expiresAt, heartbeatMs: deps.heartbeatMs });

  // The gate decided before the body was read: now that the follower listens, check the grant once more,
  // so a revoke, an expiry or the switch going off in between is never forwarded.
  let live = false;
  try { live = await call.stillLive(); } catch { live = false; }
  if (!live || ended) {
    if (!ended) {
      ended = true;
      deps.sessions.dropGrant(grant);
      try { deps.dropNotes?.(grant.key); } catch { /* the notes' TTL is the backstop */ }
      void auditRefusal(deps, grant, 'grant-ended');
    }
    finish();
    return json(403, { error: 'grant-ended', message: 'The interface grant was revoked, expired or suspended.' });
  }

  let upstream: Response;
  try {
    upstream = await deps.fetch(call.targetUrl, {
      method: plan.method, headers, body: plan.body ?? undefined, signal: ctl.signal, redirect: 'manual',
    });
  } catch {
    finish();
    if (ended) return json(403, { error: 'grant-ended', message: 'The interface grant was revoked, expired or suspended.' });
    if (call.request.signal.aborted) return new Response(null, { status: 499 });
    return json(502, { error: 'upstream-failed' });
  }
  status = upstream.status;
  const gated = call.gate(upstream);
  if (gated) { finish(); return gated; }
  const fail = (reason: McpRefusalReason, code = 502): Response => {
    try { upstream.body?.cancel().catch(() => {}); } catch { /* ignore */ }
    finish();
    void auditRefusal(deps, grant, reason);
    return json(code, { error: reason });
  };
  if (status >= 300 && status < 400) return fail('bad-upstream');

  const outHeaders = delegatedResponseHeaders(upstream.headers);
  const sid = upstream.headers.get(MCP_SESSION_HEADER);
  if (sid !== null && !deps.sessions.bind(sid, grant)) return fail('session-conflict');
  if (plan.method === 'DELETE' && status < 300 && plan.sessionId) deps.sessions.drop(plan.sessionId);

  const ctx = filterContext(plan, grant, used);
  const ok2xx = status >= 200 && status < 300;
  if (ok2xx && mediaType(upstream.headers.get('content-type')) === 'text/event-stream' && upstream.body) {
    return new Response(endWith(upstream.body.pipeThrough(mcpSseFilter(ctx)), finish), { status, headers: outHeaders });
  }
  if (plan.method === 'GET' && ok2xx && status !== 204) return fail('bad-upstream');
  let text: string | null;
  try { text = await readCapped(upstream.body, MCP_MAX_RESPONSE_BYTES); } catch {
    finish();
    if (ended) return json(403, { error: 'grant-ended', message: 'The interface grant was revoked, expired or suspended.' });
    return json(502, { error: 'bad-upstream' });
  }
  if (ended) { finish(); return json(403, { error: 'grant-ended', message: 'The interface grant was revoked, expired or suspended.' }); }
  if (text === null) return fail('bad-upstream');
  if (text === '') { finish(); return new Response(null, { status, headers: outHeaders }); }
  if (mediaType(upstream.headers.get('content-type')) === 'application/json') {
    const filtered = filterJsonText(text, ctx);
    if (filtered === null) {
      if (ok2xx) return fail('bad-upstream');
      finish();
      return json(status, { error: 'upstream-error', status });
    }
    finish();
    outHeaders.set('content-type', 'application/json');
    return new Response(filtered, { status, headers: outHeaders });
  }
  if (ok2xx) return fail('bad-upstream');
  finish();
  return json(status, { error: 'upstream-error', status });
}

/** A stream that runs `done` once when it ends, errors or is cancelled; aborts close it quietly. */
function endWith(body: ReadableStream<Uint8Array>, done: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: end, value } = await reader.read();
        if (end) { done(); controller.close(); return; }
        controller.enqueue(value);
      } catch {
        done();
        controller.close();
      }
    },
    cancel(reason) { done(); reader.cancel(reason).catch(() => {}); },
  });
}

/** The first successful call of a grant record: one notice to the owner and one audit entry (plan §2.10). */
async function recordUse(deps: DelegationDeps, grant: GrantRef, tool: string): Promise<void> {
  let first = false;
  try { first = (await deps.touch(grant, deps.now()))?.first === true; } catch { return; }
  if (!first) return;
  const base = auditBase(grant);
  await safeAudit(deps, { ...base, action: 'interface.grant.first-use', outcome: 'ok', detail: { ...base.detail, tool } });
  try {
    await deps.notify(firstUseNoticeInput(grant, {
      consumer: deps.appName(grant.consumer) ?? grant.consumer, provider: deps.appName(grant.provider) ?? grant.provider,
    }));
  } catch { /* a notice must not fail the call */ }
}

// ── Provider tools (request validation and the approval dialog) ────────────

export interface ProviderTool {
  name: string;
  title?: string;
  description?: string;
  annotations?: Record<string, unknown>;
}

export interface ProviderToolsDeps {
  fetch: typeof fetch;
  /** A running instance of the provider and its upstream base (`http://host:port`), or null. */
  upstream(provider: string): { instanceId: string; base: string } | null;
  installationId(provider: string): Promise<string | null>;
  /** The relay claim for the shell's own call (`caller: 'system'`). */
  sign(call: { appId: string; instanceId: string; method: string; path: string }): string | null;
  now(): number;
}

export const PROVIDER_TOOLS_TTL_MS = 5 * 60_000;
const MAX_TOOL_PAGES = 20;
const toolsCache = new Map<string, { at: number; tools: ProviderTool[] }>();

/** Forget the cached tool lists (tests; a provider update is another installation, so another key). */
export function clearProviderToolsCache(): void { toolsCache.clear(); }

/**
 * The provider's live tool list on one of its MCP addresses, straight from
 * its upstream as AuraOS itself: initialize, notifications/initialized,
 * then tools/list over every page. JSON or SSE answers. Cached per provider
 * installation for 5 minutes. Throws when the provider can't be asked.
 */
export async function listProviderTools(provider: string, address: string, deps: ProviderToolsDeps = liveProviderToolsDeps()): Promise<ProviderTool[]> {
  const installation = await deps.installationId(provider);
  if (!installation) throw new Error('provider-not-installed');
  const cacheKey = `${provider}\0${installation}\0${address}`;
  const hit = toolsCache.get(cacheKey);
  if (hit && deps.now() - hit.at < PROVIDER_TOOLS_TTL_MS) return hit.tools;
  const up = deps.upstream(provider);
  if (!up) throw new Error('provider-not-running');
  let sessionId: string | null = null;
  let nextId = 1;
  const rpc = async (body: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
    const claim = deps.sign({ appId: provider, instanceId: up.instanceId, method: 'POST', path: address });
    if (!claim) throw new Error('relay-unavailable');
    const headers: Record<string, string> = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', [core.RELAY_CLAIM_HEADER]: claim,
      'x-aura-app-id': provider, 'x-aura-instance-id': up.instanceId,
      ...(sessionId ? { [MCP_SESSION_HEADER]: sessionId } : {}),
    };
    const res = await deps.fetch(`${up.base}${address}`, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual' });
    const sid = res.headers.get(MCP_SESSION_HEADER);
    if (sid) sessionId = sid;
    if (!('id' in body)) { await res.body?.cancel().catch(() => {}); return null; }
    if (!res.ok) throw new Error(`provider-status-${res.status}`);
    const text = await readCapped(res.body, MCP_MAX_RESPONSE_BYTES);
    if (text === null) throw new Error('provider-answer-too-large');
    const messages = mediaType(res.headers.get('content-type')) === 'text/event-stream' ? sseMessages(text) : [JSON.parse(text) as unknown];
    const answer = messages.flat().find((m) => isObject(m) && m['id'] === body['id']);
    if (!isObject(answer) || !isObject(answer['result'])) throw new Error('provider-rpc-error');
    return answer['result'];
  };
  await rpc({ jsonrpc: '2.0', id: nextId++, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'aura-shell', version: '1' },
  } });
  await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const tools: ProviderTool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const result = await rpc({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: cursor ? { cursor } : {} });
    for (const t of Array.isArray(result?.['tools']) ? result!['tools'] as unknown[] : []) {
      if (!isObject(t) || typeof t['name'] !== 'string' || !TOOL_NAME.test(t['name'])) continue;
      tools.push({
        name: t['name'],
        ...(typeof t['title'] === 'string' ? { title: t['title'] } : {}),
        ...(typeof t['description'] === 'string' ? { description: t['description'] } : {}),
        ...(isObject(t['annotations']) ? { annotations: t['annotations'] } : {}),
      });
    }
    cursor = typeof result?.['nextCursor'] === 'string' && result['nextCursor'] ? result['nextCursor'] : undefined;
    if (!cursor) break;
  }
  if (sessionId) {
    const claim = deps.sign({ appId: provider, instanceId: up.instanceId, method: 'DELETE', path: address });
    if (claim) {
      void deps.fetch(`${up.base}${address}`, { method: 'DELETE', headers: { [core.RELAY_CLAIM_HEADER]: claim, [MCP_SESSION_HEADER]: sessionId } })
        .then((r) => r.body?.cancel()).catch(() => {});
    }
  }
  const unique = [...new Map(tools.map((t) => [t.name, t])).values()].sort((a, b) => a.name.localeCompare(b.name));
  toolsCache.set(cacheKey, { at: deps.now(), tools: unique });
  return unique;
}

/** The JSON-RPC messages of a complete SSE body (data lines only). */
function sseMessages(text: string): unknown[] {
  const out: unknown[] = [];
  for (const event of text.split(/\r\n\r\n|\n\n|\r\r/)) {
    const data = event.split(/\r\n|\n|\r/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
    if (!data.length) continue;
    try { out.push(JSON.parse(data.join('\n'))); } catch { /* not a message */ }
  }
  return out;
}

// ── Live wiring ─────────────────────────────────────────────────────────────

type LiveManager = RelaySigner & {
  getInstancesByApp(appId: string): Array<{ instanceId: string; inPool?: boolean; preview?: unknown; state: string; port?: number | null }>;
  getUpstreamUrl?(instanceId: string): { host: string; port: number } | null | undefined;
  installationIdOf(appId: string): Promise<string | null>;
  registry: { getById(appId: string): { name?: string } | undefined | null };
};

const liveManager = (): LiveManager => core.getAppManager() as unknown as LiveManager;

function liveProviderToolsDeps(): ProviderToolsDeps {
  return {
    fetch: (...a) => fetch(...a),
    upstream: (provider) => {
      const mgr = liveManager();
      const inst = mgr.getInstancesByApp(provider)
        .find((i) => !i.inPool && !i.preview && i.port != null && !['error', 'destroyed', 'destroying'].includes(i.state));
      if (!inst) return null;
      const up = mgr.getUpstreamUrl?.(inst.instanceId);
      return { instanceId: inst.instanceId, base: `http://${up?.host ?? 'localhost'}:${up?.port ?? inst.port}` };
    },
    installationId: (provider) => liveManager().installationIdOf(provider),
    sign: (call) => relayClaimFor(liveManager(), call, { caller: 'system' }),
    now: Date.now,
  };
}

/**
 * The one session table of this shell process (module state, not a global:
 * a restart forgets it, which ends every binding by design).
 */
export const delegatedSessions = new McpSessionTable();
let sessionsFollowing = false;

/** How often an open delegated call rechecks its grant (a revoke or the switch end it at once, by event). */
export const GRANT_HEARTBEAT_MS = 30_000;

/**
 * The proxy's live dependencies. `note` is relay.ts `relayGrantNoteFor` over
 * the live AppManager (it signs and registers the note the onward-call
 * resolver accepts back, in interfaceGrants.ts's one in-flight table);
 * `dropNotes` is interfaceGrants.ts `dropGrantNotes`.
 */
export function liveDelegationDeps(note: GrantNoteSigner, dropNotes?: (key?: string) => void): DelegationDeps {
  if (!sessionsFollowing) { sessionsFollowing = true; followGrantChanges(delegatedSessions, dropNotes); }
  return {
    fetch: (...a) => fetch(...a),
    note,
    ...(dropNotes ? { dropNotes } : {}),
    sessions: delegatedSessions,
    audit: (entry) => core.getAuthServices().audit.record(entry),
    callAudit: (entry) => core.getAuthServices().interfaceAudit.record(entry),
    refusals: liveRefusalAggregator(),
    touch: async (g, at) => core.getAuthServices().grants.touch({ kind: 'app', id: g.consumer }, g.permission, core.userScope(g.userId), at),
    notify: (input) => core.getNotificationService().create(input as Parameters<ReturnType<typeof core.getNotificationService>['create']>[0], core.SYSTEM_CALLER),
    appName: (appId) => { try { return liveManager().registry.getById(appId)?.name ?? null; } catch { return null; } },
    now: Date.now,
    heartbeatMs: GRANT_HEARTBEAT_MS,
  };
}
