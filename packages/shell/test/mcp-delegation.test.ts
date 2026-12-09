// @security-test interface-grants
// D112 WP3: the kernel proxy's MCP JSON-RPC enforcement for a caller that
// reached a provider by an interface grant (plan §2.5, §2.8, §2.10, §2.11).
//   - request check: batch smuggling, notifications vs requests, unknown and
//     non-tool methods, malformed input, client responses, session ids;
//   - answers: tools/list filtered in JSON and SSE (split anywhere), server
//     requests and foreign ids dropped, a new provider tool never shows;
//   - the delegated forward: relay note `g` + in-flight registration, header
//     strip, SSE and streamable HTTP, revoke / switch / expiry mid-stream end
//     the call, first-use notice once, the audit never carries arguments;
//   - listProviderTools (JSON, SSE, pages, cache) and the proxy route itself.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OsEventBus, RELAY_CLAIM_HEADER, type RelayGrant } from '@aura/core';
import {
  McpSessionTable, REFUSAL_KEYS_PER_CALLER, RefusalAggregator, checkMcpRequest, clearProviderToolsCache, filterJsonText, filterContext,
  flushRefusals, forwardDelegated, sessionBindingKey, listProviderTools, mcpSseFilter, type DelegatedCall, type DelegationDeps, type GrantRef,
  type McpPlan,
} from '../src/lib/access/mcpDelegation.ts';
import { followSession, grantSession, GRANT_FOLLOW_EVENTS } from '../src/lib/streamSession.ts';

const PROVIDER = 'com.aura.aurashelld';
const ADDRESS = '/api/mcp/shell';
const PROBE_ARG = 'probe-argument-value';

const grantRef = (over: Partial<GrantRef> = {}): GrantRef => {
  const g = {
    permission: `interface.use:${PROVIDER}/shell`, provider: PROVIDER, interface: 'shell', address: ADDRESS,
    consumer: 'io.lakner.chatgpt', consumerInstanceId: 'io.lakner.chatgpt-1', userId: 'default',
    consumerInstallationId: 'inst-consumer', providerInstallationId: 'inst-provider',
    tools: ['focus_window', 'list_windows'], never: ['stop_process'], expiresAt: null, approval: 'apr-1', ...over,
  };
  return { key: `${g.consumer}|${g.permission}|user:${g.userId}`, ...g, ...over } as GrantRef;
};

const tick = () => new Promise((r) => setImmediate(r));
// The followers' timers are unref'd (the shell keeps running anyway); a test waiting on one needs a live loop.
const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));
const rpc = (method: string, id?: unknown, params?: unknown) =>
  ({ jsonrpc: '2.0', method, ...(id !== undefined ? { id } : {}), ...(params !== undefined ? { params } : {}) });
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('http://shell/api/proxy/com.aura.aurashelld/api/mcp/shell', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

async function check(body: unknown, opts: { headers?: Record<string, string>; grant?: GrantRef; sessions?: McpSessionTable } = {}) {
  return checkMcpRequest(post(body, opts.headers), opts.grant ?? grantRef(), opts.sessions ?? new McpSessionTable());
}

async function refusal(body: unknown, opts: Parameters<typeof check>[1] = {}) {
  const r = await check(body, opts);
  assert.equal(r.ok, false, `refused: ${JSON.stringify(body).slice(0, 120)}`);
  if (r.ok) throw new Error('unreachable');
  return { reason: r.reason, status: r.response.status, body: await r.response.json() as Record<string, any>, tool: r.tool };
}

// ── request check ──────────────────────────────────────────────────────────

test('allowed: initialize, ping, client notifications, tools/list, a granted tools/call', async () => {
  for (const [body, op] of [
    [rpc('initialize', 1, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } }), 'initialize'],
    [rpc('ping', 'a'), 'ping'],
    [rpc('notifications/initialized'), 'notifications/initialized'],
    [rpc('notifications/cancelled', undefined, { requestId: 3 }), 'notifications/cancelled'],
    [rpc('tools/list', 2, { cursor: 'p2' }), 'tools/list'],
    [rpc('tools/call', 3, { name: 'focus_window', arguments: { window: PROBE_ARG } }), 'tools/call:focus_window'],
  ] as const) {
    const r = await check(body);
    assert.ok(r.ok, JSON.stringify(body));
    if (r.ok) assert.equal(r.plan.op, op);
  }
  const r = await check(rpc('initialize', 1, {}));
  assert.ok(r.ok && r.plan.initialize);
});

test('an unknown or non-tool method is never forwarded: the shell answers it itself (HTTP 200, MCP-conformant), audited as refused', async () => {
  // Live 2026-12-03: ChatGPT's connector lists resources and prompts after initialize; a 403 read as "access denied".
  for (const method of ['resources/read', 'prompts/get', 'completion/complete',
    'logging/setLevel', 'tasks/get', 'sampling/createMessage', 'tools/delete', 'aura/escape', 'TOOLS/CALL', '']) {
    const r = await refusal(rpc(method, 9));
    assert.equal(r.reason, 'method-refused', method);
    assert.equal(r.status, 200, `${method}: a JSON-RPC answer, not an HTTP refusal`);
    assert.equal(r.body.error.code, -32601);
    assert.equal(r.body.error.message, 'Method not found');
    assert.equal(r.body.id, 9, 'answered on its id');
    assert.equal(r.body.result, undefined, 'no data');
  }
  for (const [method, result] of [
    ['resources/list', { resources: [] }], ['resources/templates/list', { resourceTemplates: [] }], ['prompts/list', { prompts: [] }],
  ] as const) {
    const r = await refusal(rpc(method, 'x'));
    assert.deepEqual([r.reason, r.status, r.body], ['method-refused', 200, { jsonrpc: '2.0', id: 'x', result }], `${method}: empty, never the provider's`);
  }
});

test('the ChatGPT connector sequence: initialize, initialized, tools/list forwarded; resources/prompts listed empty by the shell', async () => {
  const fwd = async (body: unknown) => { const r = await check(body); assert.ok(r.ok, JSON.stringify(body)); };
  await fwd(rpc('initialize', 0, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'openai-mcp', version: '1.0.0' } }));
  await fwd(rpc('notifications/initialized'));
  await fwd(rpc('tools/list', 1));
  for (const [method, key] of [['resources/list', 'resources'], ['resources/templates/list', 'resourceTemplates'], ['prompts/list', 'prompts']] as const) {
    const r = await refusal(rpc(method, 2));
    assert.equal(r.status, 200, method);
    assert.deepEqual(r.body.result[key], [], method);
  }
  // A batch mixing a local answer with a forwardable request: nothing forwarded, each element answered.
  const mixed = await refusal([rpc('tools/list', 1), rpc('resources/list', 2), rpc('prompts/get', 3)]);
  assert.equal(mixed.status, 200);
  assert.ok(Array.isArray(mixed.body));
  const byId = Object.fromEntries((mixed.body as unknown as Array<{ id: number }>).map((a) => [a.id, a]));
  assert.deepEqual((byId[2] as Record<string, unknown>)['result'], { resources: [] });
  assert.equal(((byId[3] as Record<string, any>)['error']).code, -32601);
  assert.equal(((byId[1] as Record<string, any>)['error']).code, -32600, 'the forwardable one: send it on its own');
});

test('notifications vs requests: a request named like a notification, a call sent as a notification', async () => {
  // No id: a notification; only notifications/* pass, so a tools/call can't ride along without an id.
  assert.equal((await refusal(rpc('tools/call', undefined, { name: 'stop_process' }))).reason, 'method-refused');
  assert.equal((await refusal(rpc('resources/read'))).reason, 'method-refused');
  // An id: a request; `notifications/…` as a request is no allowed method.
  assert.equal((await refusal(rpc('notifications/initialized', 1))).reason, 'method-refused');
  // A null, object or non-finite id is no valid request id.
  for (const id of [null, { x: 1 }, [1], true]) assert.equal((await refusal(rpc('ping', id))).reason, 'invalid-request', JSON.stringify(id));
  // A client's response to a server request (sampling, elicitation): refused.
  const resp = await refusal({ jsonrpc: '2.0', id: 4, result: { content: 'x' } });
  assert.deepEqual([resp.reason, resp.status], ['client-response', 403]);
  assert.equal((await refusal({ jsonrpc: '2.0', id: 4, error: { code: 1, message: 'm' } })).reason, 'client-response');
});

test('tools/call: an ungranted, a never-delegable (not in the effective set), a new, a malformed name is refused', async () => {
  for (const name of ['stop_process', 'start_app', 'new_tool_added_later', 'focus_window ', 'Focus_Window']) {
    const r = await refusal(rpc('tools/call', 5, { name, arguments: {} }));
    assert.deepEqual([r.reason, r.status, r.body.error.code], ['tool-not-granted', 403, -32001], name);
  }
  for (const params of [undefined, {}, { name: 7 }, { name: ['focus_window'] }, 'focus_window']) {
    const r = await refusal(rpc('tools/call', 5, params));
    assert.equal(r.reason, 'tool-not-granted', JSON.stringify(params));
    assert.equal(r.tool, undefined, 'no caller words in the audit');
  }
  // An expired or never-granted tool is absent from the effective set: refused even if the provider has it.
  const narrow = grantRef({ tools: ['list_windows'] });
  assert.equal((await refusal(rpc('tools/call', 1, { name: 'focus_window' }), { grant: narrow })).reason, 'tool-not-granted');
});

// AURASHELLD-ACTIVITY-TERMS-1: aurashelld's window tools became activity tools (focus_window -> focus_activity, …).
// A grant binds tool NAMES: a grant recorded before the rename authorizes neither the new names (no silent
// carry-over, re-approval needed) nor shows them in tools/list; a grant of the new names never reaches the old ones.
test('activity rename: a pre-rename grant (window tools) authorizes no activity tool; a new grant no window tool', async () => {
  const old = grantRef({ tools: ['focus_window', 'list_windows'] });
  for (const name of ['focus_activity', 'list_activities', 'close_activity', 'rename_activity', 'reload_activity']) {
    assert.equal((await refusal(rpc('tools/call', 1, { name, arguments: { activity: PROBE_ARG } }), { grant: old })).reason, 'tool-not-granted', name);
  }
  const plan = await planOf(rpc('tools/list', 7), old);
  const renamed = [{ name: 'focus_activity' }, { name: 'list_activities' }, { name: 'close_activity' }];
  assert.deepEqual(JSON.parse(filterJsonText(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { tools: renamed } }), filterContext(plan, old))!).result.tools, [],
    'the renamed tools are not discovered under a pre-rename grant');
  const fresh = grantRef({ tools: ['focus_activity', 'list_activities'] });
  for (const name of ['focus_window', 'list_windows', 'close_window', 'close_activity']) {
    assert.equal((await refusal(rpc('tools/call', 1, { name, arguments: {} }), { grant: fresh })).reason, 'tool-not-granted', name);
  }
  assert.ok((await check(rpc('tools/call', 2, { name: 'focus_activity', arguments: { activity: PROBE_ARG } }), { grant: fresh })).ok);
});

test('JSON-RPC batch smuggling: one refused element refuses the whole batch, nothing is forwarded in part', async () => {
  const cases: Array<[unknown[], string]> = [
    [[rpc('tools/call', 1, { name: 'focus_window' }), rpc('tools/call', 2, { name: 'stop_process' })], 'tool-not-granted'],
    [[rpc('ping', 1), rpc('tools/call', undefined, { name: 'stop_process' })], 'method-refused'],
    [[rpc('ping', 1), { jsonrpc: '2.0', id: 9, result: {} }], 'client-response'],
    [[rpc('ping', 1), { jsonrpc: '1.0', id: 2, method: 'ping' }], 'invalid-request'],
    [[rpc('ping', 1), 'tools/call'], 'invalid-request'],
    [[rpc('ping', 1), [rpc('tools/call', 2, { name: 'stop_process' })]], 'invalid-request'],
    [[rpc('ping', 1), rpc('ping', 1)], 'invalid-request'],
    [[], 'invalid-request'],
    [Array.from({ length: 101 }, (_, i) => rpc('ping', i)), 'invalid-request'],
  ];
  for (const [batch, reason] of cases) {
    const r = await refusal(batch);
    assert.equal(r.reason, reason, JSON.stringify(batch).slice(0, 160));
    assert.equal(r.body.id, null, 'a batch refusal names no id');
  }
  // A non-tool method in a batch: nothing forwarded either; the shell answers each element (no provider data).
  const smuggled = await refusal([rpc('tools/list', 1), rpc('resources/read', 2, { uri: 'file:///etc/shadow' })]);
  assert.equal(smuggled.reason, 'method-refused');
  assert.ok(Array.isArray(smuggled.body) && !JSON.stringify(smuggled.body).includes('"result"'), 'no result at all');
  // All allowed: forwarded whole, the list id remembered for the filter; one call names the note's operation.
  const ok = await check([rpc('tools/list', 1), rpc('ping', 2), rpc('notifications/initialized'), rpc('tools/call', 3, { name: 'list_windows' })]);
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.plan.op, 'tools/call:list_windows');
    assert.deepEqual([...ok.plan.lists], ['1']);
    assert.deepEqual([...ok.plan.calls], [['3', 'list_windows']]);
  }
  const noCall = await check([rpc('tools/list', 1), rpc('ping', 2)]);
  assert.ok(noCall.ok && noCall.plan.op === 'batch');
  // Several calls: one note naming every tool, once each, in order (WP2's `tools/call:<a>#<b>`).
  const two = await check([rpc('tools/call', 1, { name: 'list_windows' }), rpc('tools/call', 2, { name: 'focus_window' }), rpc('tools/call', 3, { name: 'list_windows' })]);
  assert.ok(two.ok && two.plan.op === 'tools/call:list_windows#focus_window');
  // More than a note can name: refused.
  const many = Array.from({ length: 30 }, (_, i) => `tool_number_${i}_padded`);
  const r = await refusal(many.map((name, i) => rpc('tools/call', i, { name })), { grant: grantRef({ tools: many }) });
  assert.equal(r.reason, 'batch-calls');
});

test('malformed: bad JSON, no jsonrpc, wrong content type, a compressed or too large body, bad UTF-8', async () => {
  assert.deepEqual([(await refusal('{"jsonrpc":')).reason, (await refusal('{"jsonrpc":')).body.error.code], ['parse-error', -32700]);
  assert.equal((await refusal({ id: 1, method: 'ping' })).reason, 'invalid-request');
  assert.equal((await refusal('null')).reason, 'invalid-request');
  assert.equal((await refusal('"ping"')).reason, 'invalid-request');
  for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', 'application/jsonx', '']) {
    const r = await refusal(rpc('ping', 1), { headers: { 'content-type': ct } });
    assert.deepEqual([r.reason, r.status], ['content-type', 415], ct);
  }
  assert.ok((await check(rpc('ping', 1), { headers: { 'content-type': 'Application/JSON; charset=utf-8' } })).ok);
  for (const enc of ['gzip', 'br', 'deflate', 'identity, gzip']) {
    const r = await refusal(rpc('ping', 1), { headers: { 'content-encoding': enc } });
    assert.deepEqual([r.reason, r.status], ['content-encoding', 415], enc);
  }
  const big = JSON.stringify(rpc('tools/call', 1, { name: 'focus_window', arguments: { pad: 'x'.repeat(1 << 20) } }));
  assert.deepEqual([(await refusal(big)).reason, (await refusal(big)).status], ['too-large', 413]);
  // A chunked body with no length is counted as it is read.
  const stream = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < 20; i++) c.enqueue(new Uint8Array(64 * 1024).fill(32)); c.close(); } });
  const chunked = new Request('http://shell/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit);
  const r = await checkMcpRequest(chunked, grantRef(), new McpSessionTable());
  assert.ok(!r.ok && r.reason === 'too-large');
  const badUtf8 = new Request('http://shell/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: new Uint8Array([0x7b, 0xff, 0x7d]) });
  const u = await checkMcpRequest(badUtf8, grantRef(), new McpSessionTable());
  assert.ok(!u.ok && u.reason === 'parse-error');
});

test('HTTP methods: GET is a stream, DELETE needs a bound session, anything else 405', async () => {
  const sessions = new McpSessionTable();
  const req = (method: string, headers: Record<string, string> = {}) => new Request('http://shell/x', { method, headers });
  const get = await checkMcpRequest(req('GET'), grantRef(), sessions);
  assert.ok(get.ok && get.plan.op === 'stream' && get.plan.body === null);
  for (const m of ['PUT', 'PATCH', 'OPTIONS', 'HEAD']) {
    const r = await checkMcpRequest(req(m), grantRef(), sessions);
    assert.ok(!r.ok && r.reason === 'http-method' && r.response.status === 405, m);
    if (!r.ok) assert.equal(r.response.headers.get('allow'), 'GET, POST, DELETE');
  }
  const del = await checkMcpRequest(req('DELETE'), grantRef(), sessions);
  assert.ok(!del.ok && del.reason === 'session-required');
  sessions.bind('s-1', grantRef());
  assert.ok((await checkMcpRequest(req('DELETE', { 'mcp-session-id': 's-1' }), grantRef(), sessions)).ok);
});

test('session ids: bound to one grant record and consumer instance; foreign, the owner\'s or a renewed grant\'s: 404', async () => {
  const sessions = new McpSessionTable();
  const g = grantRef();
  assert.equal(sessions.bind('mine', g), true);
  assert.equal(sessions.bind('mine', g), true, 'idempotent');
  assert.equal(sessions.bind('mine', grantRef({ consumerInstanceId: 'io.lakner.chatgpt-2' })), false, 'never rebound');
  assert.ok((await check(rpc('ping', 1), { headers: { 'mcp-session-id': 'mine' }, sessions })).ok);
  for (const [sid, grant] of [
    ['owners-session', g],
    ['mine', grantRef({ consumerInstanceId: 'io.lakner.chatgpt-2' })],
    ['mine', grantRef({ consumer: 'io.ex.other' })],
    ['mine', grantRef({ approval: 'apr-2' })],
    ['mine', grantRef({ expiresAt: 99_000 })],
    ['mine', grantRef({ providerInstallationId: 'reinstalled' })],
  ] as const) {
    const r = await refusal(rpc('ping', 1), { headers: { 'mcp-session-id': sid }, sessions, grant });
    assert.deepEqual([r.reason, r.status], ['session-unknown', 404], `${sid} ${sessionBindingKey(grant)}`);
  }
  // A grant change drops that consumer's ids; the switch drops all.
  sessions.bind('other', grantRef({ consumer: 'io.ex.other' }));
  assert.deepEqual(sessions.dropFor('io.lakner.chatgpt', g.permission), ['mine']);
  assert.equal(sessions.size, 1);
  assert.deepEqual(sessions.dropFor(null), ['other']);
});

// ── response filter ────────────────────────────────────────────────────────

const PROVIDER_TOOLS = [
  { name: 'focus_window', description: 'Focus' }, { name: 'list_windows' }, { name: 'stop_process' },
  { name: 'new_tool_added_later', description: 'shipped after the approval' },
];

async function planOf(body: unknown, grant = grantRef()): Promise<McpPlan> {
  const r = await check(body, { grant });
  assert.ok(r.ok);
  if (!r.ok) throw new Error('unreachable');
  return r.plan;
}

test('tools/list in JSON: only the granted tools, a new provider tool never shows, nextCursor kept', async () => {
  const plan = await planOf(rpc('tools/list', 7));
  const out = filterJsonText(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { tools: PROVIDER_TOOLS, nextCursor: 'c2' } }), filterContext(plan, grantRef()));
  assert.deepEqual(JSON.parse(out!), { jsonrpc: '2.0', id: 7, result: { tools: [{ name: 'focus_window', description: 'Focus' }, { name: 'list_windows' }], nextCursor: 'c2' } });
  // A result without a tool array lists nothing.
  assert.deepEqual(JSON.parse(filterJsonText(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { tools: 'all' } }), filterContext(plan, grantRef()))!).result.tools, []);
  // Answers to ids this request never sent, and server requests, are dropped; notifications pass.
  const mixed = [
    { jsonrpc: '2.0', id: 8, result: { tools: PROVIDER_TOOLS } },
    { jsonrpc: '2.0', id: '7', result: { tools: PROVIDER_TOOLS } },
    { jsonrpc: '2.0', id: 1, method: 'sampling/createMessage', params: {} },
    { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
    { jsonrpc: '2.0', id: 7, result: { tools: PROVIDER_TOOLS } },
  ];
  const kept = JSON.parse(filterJsonText(JSON.stringify(mixed), filterContext(plan, grantRef()))!);
  assert.deepEqual(kept.map((m: any) => m.id ?? m.method), ['notifications/tools/list_changed', 7]);
  assert.deepEqual(kept[1].result.tools.map((t: any) => t.name), ['focus_window', 'list_windows']);
  assert.equal(filterJsonText('{"jsonrpc":"2.0","id":99,"result":{}}', filterContext(plan, grantRef())), null, 'nothing for us: a 502');
  assert.equal(filterJsonText('<html>', filterContext(plan, grantRef())), null);
});

async function drain(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

function chunked(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size)); c.close(); } });
}

const sseData = (out: string) => out.split('\n\n').filter(Boolean).map((e) => e.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))).flat();

test('tools/list in SSE: filtered event by event, split at every byte, LF / CRLF / CR, id and event lines kept', async () => {
  const plan = await planOf([rpc('tools/list', 1), rpc('tools/call', 2, { name: 'list_windows' })]);
  const events = [
    ': keep-alive',
    `id: e1\nevent: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}`,
    `data: ${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'elicitation/create', params: {} })}`,
    `id: e2\ndata: {"jsonrpc":"2.0","id":1,\ndata: "result":${JSON.stringify({ tools: PROVIDER_TOOLS })}}`,
    `data: ${JSON.stringify({ jsonrpc: '2.0', id: 3, result: { tools: PROVIDER_TOOLS } })}`,
    'data: not json',
    `data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [] } })}`,
  ];
  for (const eol of ['\n', '\r\n', '\r']) {
    const text = events.map((e) => e.replace(/\n/g, eol)).join(eol + eol) + eol + eol;
    for (const size of [1, 2, 3, 7, 64, text.length]) {
      const calls: string[] = [];
      const out = await drain(chunked(text, size).pipeThrough(mcpSseFilter(filterContext(plan, grantRef(), (t, ok) => calls.push(`${t}:${ok}`)))));
      const msgs = sseData(out);
      assert.deepEqual(msgs.map((m: any) => m.id ?? m.method), ['notifications/progress', 1, 2], `eol ${JSON.stringify(eol)} size ${size}`);
      assert.deepEqual(msgs[1].result.tools.map((t: any) => t.name), ['focus_window', 'list_windows']);
      assert.deepEqual(calls, ['list_windows:true']);
      assert.match(out, /id: e1\nevent: message\ndata: /);
      assert.match(out, /^: keep-alive\n\n/);
      assert.doesNotMatch(out, /stop_process|new_tool_added_later|elicitation/);
    }
  }
  // An unterminated last event is dropped (never half a message).
  const tail = await drain(chunked(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: PROVIDER_TOOLS } })}`, 5)
    .pipeThrough(mcpSseFilter(filterContext(plan, grantRef()))));
  assert.equal(tail, '');
});

// ── the delegated forward ──────────────────────────────────────────────────

interface Harness {
  deps: DelegationDeps;
  /** The admin trail (first use) and the execution trail (calls, refusals): owner decision 9 A. */
  audits: Array<Record<string, any>>;
  calls: Array<Record<string, any>>;
  /** Refusals as the aggregator writes them (their own retention, owner F6); `deps.refusals.flush()` ends the window. */
  refusals: Array<Record<string, any>>;
  notices: Array<Record<string, unknown>>;
  notes: Map<string, unknown>;
  signed: Array<{ ref: GrantRef; op: string; n: string; method: string; path: string }>;
  fetched: Array<{ url: string; init: RequestInit }>;
  touched: number;
}

function harness(answer: (init: RequestInit) => Response | Promise<Response>, over: Partial<DelegationDeps> = {}): Harness {
  const h: Harness = { audits: [], calls: [], refusals: [], notices: [], notes: new Map(), signed: [], fetched: [], touched: 0, deps: undefined as unknown as DelegationDeps };
  let first = true;
  h.deps = {
    fetch: (async (url: string, init: RequestInit) => { h.fetched.push({ url, init }); return answer(init); }) as unknown as typeof fetch,
    note: (call, ref, op) => {
      const n = `n${h.signed.length + 1}`;
      h.signed.push({ ref, op, n, method: call.method, path: call.path });
      h.notes.set(n, op);
      return { header: `agr1.note.${n}`, n, release: () => { h.notes.delete(n); } };
    },
    sessions: new McpSessionTable(),
    audit: async (e) => { h.audits.push(JSON.parse(JSON.stringify(e))); },
    callAudit: async (e) => { h.calls.push(JSON.parse(JSON.stringify(e))); },
    refusals: new RefusalAggregator(async (e) => { h.refusals.push(JSON.parse(JSON.stringify(e))); }, () => 5000, { timers: false }),
    touch: async () => { h.touched += 1; const f = first; first = false; return { first: f }; },
    notify: async (input) => { h.notices.push(input); },
    appName: (id) => ({ 'io.lakner.chatgpt': 'ChatGPT', [PROVIDER]: 'Aura Shell' } as Record<string, string>)[id] ?? null,
    now: () => 5000,
    heartbeatMs: 0,
    ...over,
  };
  return h;
}

async function delegated(h: Harness, body: unknown | null, opts: { method?: string; headers?: Record<string, string>; grant?: GrantRef; live?: () => Promise<boolean>; signal?: AbortSignal } = {}) {
  const grant = opts.grant ?? grantRef();
  const method = opts.method ?? 'POST';
  const request = new Request('http://shell/api/proxy/com.aura.aurashelld/api/mcp/shell', {
    method, headers: { ...(body !== null ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    ...(body !== null ? { body: JSON.stringify(body) } : {}), ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const checked = await checkMcpRequest(request, grant, h.deps.sessions);
  assert.ok(checked.ok, 'checked');
  if (!checked.ok) throw new Error('unreachable');
  const call: DelegatedCall = {
    request, plan: checked.plan, grant, targetUrl: 'http://aura-com.aura.aurashelld-1:4002/mcp/shell', path: ADDRESS,
    headers: new Headers({ 'x-aura-app-id': PROVIDER, 'last-event-id': 'e9', 'content-type': 'application/json', 'content-length': '999' }),
    instance: { appId: PROVIDER, instanceId: `${PROVIDER}-1` },
    gate: () => null, stillLive: opts.live ?? (async () => true),
  };
  return forwardDelegated(call, h.deps);
}

const jsonAnswer = (body: unknown, headers: Record<string, string> = {}, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-aura-app-id': PROVIDER, 'x-aura-relay': 'agr1.leak', 'x-aura-instance-id': `${PROVIDER}-1`, ...headers } });

test('a granted tools/list: note g bound and in flight for the call only, answer filtered, x-aura-* stripped', async () => {
  let inFlightDuring = 0;
  const h = harness((init) => {
    inFlightDuring = h.notes.size;
    const hdr = new Headers(init.headers);
    assert.equal(hdr.get(RELAY_CLAIM_HEADER), 'agr1.note.n1');
    assert.equal(hdr.get('last-event-id'), null, 'a resumed stream can\'t replay unfiltered answers');
    assert.equal(hdr.get('content-length'), null);
    return jsonAnswer({ jsonrpc: '2.0', id: 1, result: { tools: PROVIDER_TOOLS } }, { 'mcp-session-id': 'sess-A' });
  });
  const res = await delegated(h, rpc('tools/list', 1));
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json() as any).result.tools.map((t: any) => t.name), ['focus_window', 'list_windows']);
  for (const k of ['x-aura-relay', 'x-aura-app-id', 'x-aura-instance-id']) assert.equal(res.headers.get(k), null, k);
  assert.equal(inFlightDuring, 1, 'registered while the call runs');
  assert.equal(h.notes.size, 0, 'released when it ended');
  assert.deepEqual({ ...h.signed[0]!, ref: h.signed[0]!.ref.key }, {
    ref: `io.lakner.chatgpt|interface.use:${PROVIDER}/shell|user:default`, op: 'tools/list', n: 'n1', method: 'POST', path: ADDRESS,
  });
  assert.ok(h.deps.sessions.owns('sess-A', grantRef()), 'the provider\'s session id is bound to this grant');
  assert.equal(h.calls.length + h.audits.length, 0, 'no tools/call, no call audit');
});

test('a granted tools/call: audited once with tool and outcome, never the arguments or result; first use notified once', async () => {
  const h = harness(() => jsonAnswer({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: `secret result ${PROBE_ARG}` }] } }));
  for (let i = 0; i < 2; i++) {
    const res = await delegated(h, rpc('tools/call', 3, { name: 'focus_window', arguments: { window: PROBE_ARG } }));
    assert.equal(res.status, 200);
    assert.match(await res.text(), /secret result/, 'the answer itself reaches the caller');
  }
  await tick();
  assert.equal(h.signed[0]!.op, 'tools/call:focus_window');
  const calls = h.calls.filter((a) => a.action === 'interface.call');
  assert.ok(!h.audits.some((a) => a.action === 'interface.call'), 'execution events never in the admin trail');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {
    by: { kind: 'system' }, target: 'app:io.lakner.chatgpt', action: 'interface.call', outcome: 'ok',
    detail: { consumer: 'io.lakner.chatgpt', consumerInstance: 'io.lakner.chatgpt-1', provider: PROVIDER, interface: 'shell', user: 'default', tool: 'focus_window', result: 'allowed' },
  });
  const firstUse = h.audits.filter((a) => a.action === 'interface.grant.first-use');
  assert.ok(!h.calls.some((a) => a.action === 'interface.grant.first-use'), 'first use stays in the admin trail');
  assert.equal(firstUse.length, 1);
  assert.equal(firstUse[0]!.detail.tool, 'focus_window');
  assert.equal(h.notices.length, 1, 'once per grant record');
  assert.equal(h.notices[0]!['title'], 'ChatGPT used Aura Shell for the first time');
  assert.match(String(h.notices[0]!['text']), /Tools: focus_window, list_windows\.\nExpires: Never .*\nManage in Settings → Users & Identities → Interface grants\./);
  assert.doesNotMatch(JSON.stringify([h.audits, h.calls, h.notices]), new RegExp(PROBE_ARG));
});

test('a JSON-RPC error answer is no use: no notice; a refused call is audited denied; an upstream failure is audited', async () => {
  const h = harness(() => jsonAnswer({ jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'bad' } }));
  await (await delegated(h, rpc('tools/call', 3, { name: 'focus_window', arguments: {} }))).text();
  await tick();
  assert.equal(h.notices.length, 0);
  assert.equal(h.touched, 0);
  assert.equal(h.calls[0]!.detail.result, 'rpc-error');
  const down = harness(() => { throw new Error('ECONNREFUSED'); });
  assert.equal((await delegated(down, rpc('tools/call', 3, { name: 'focus_window' }))).status, 502);
  await tick();
  assert.equal(down.calls[0]!.detail.result, 'no-answer');
  assert.equal(down.notes.size, 0);
});

test('answers that can\'t be checked fail closed: a redirect, HTML, a JSON answer for other ids; no relay key: 503', async () => {
  for (const answer of [
    () => new Response(null, { status: 302, headers: { location: 'http://evil/' } }),
    () => new Response('<html>tools</html>', { headers: { 'content-type': 'text/html' } }),
    () => jsonAnswer({ jsonrpc: '2.0', id: 42, result: { tools: PROVIDER_TOOLS } }),
    () => jsonAnswer({ jsonrpc: '2.0', id: 1, result: {} }, { 'mcp-session-id': 'taken' }),
  ]) {
    const h = harness(answer);
    h.deps.sessions.bind('taken', grantRef({ consumer: 'io.ex.other' }));
    const res = await delegated(h, rpc('tools/list', 1));
    assert.equal(res.status, 502);
    assert.equal(h.notes.size, 0);
  }
  const unsigned = harness(() => jsonAnswer({}), { note: () => null });
  assert.equal((await delegated(unsigned, rpc('ping', 1))).status, 503);
  assert.equal(unsigned.fetched.length, 0, 'never forwarded without its note');
  // A provider's own error answer keeps its status but never its words.
  const err = harness(() => new Response('stack trace: /src/secret.ts', { status: 500, headers: { 'content-type': 'text/plain' } }));
  const e = await delegated(err, rpc('ping', 1));
  assert.equal(e.status, 500);
  assert.doesNotMatch(await e.text(), /stack trace/);
  // Notifications only: 202, no body.
  const accepted = harness(() => new Response(null, { status: 202 }));
  assert.equal((await delegated(accepted, rpc('notifications/initialized'))).status, 202);
});

test('an execution event that can\'t be written is never dropped silently: counted and logged, the call still answered', async () => {
  const { unwrittenCallAudits } = await import('../src/lib/access/mcpDelegation.ts');
  const before = unwrittenCallAudits();
  const h = harness(() => jsonAnswer({ jsonrpc: '2.0', id: 3, result: { content: [] } }), {
    callAudit: async () => { throw new Error('valkey down'); },
  });
  const logged: string[] = [];
  const err = console.error;
  console.error = (m: string) => { logged.push(String(m)); };
  try {
    assert.equal((await delegated(h, rpc('tools/call', 3, { name: 'focus_window', arguments: { w: PROBE_ARG } }))).status, 200);
    await tick();
  } finally {
    console.error = err;
  }
  assert.equal(unwrittenCallAudits(), before + 1);
  assert.match(logged.join('\n'), /interface audit write failed \(interface\.call/);
  assert.doesNotMatch(logged.join('\n'), new RegExp(PROBE_ARG));
});

interface OpenStream { stream: ReadableStream<Uint8Array>; push(text: string): void; aborted: Promise<void>; trigger(): void }

function openStream(): OpenStream {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  let trigger!: () => void;
  const aborted = new Promise<void>((r) => { trigger = r; });
  const stream = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
  return { stream, push: (t) => ctl.enqueue(new TextEncoder().encode(t)), aborted, trigger };
}

function sseUpstream(open: OpenStream) {
  return (init: RequestInit) => {
    const signal = init.signal!;
    signal.addEventListener('abort', () => open.trigger(), { once: true });
    // Like undici: an abort errors the body being read.
    const reader = open.stream.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (signal.aborted) { c.error(new DOMException('aborted', 'AbortError')); return; }
        const r = await Promise.race([reader.read(), new Promise<{ aborted: true }>((res) => signal.addEventListener('abort', () => res({ aborted: true }), { once: true }))]);
        if ('aborted' in r) { c.error(new DOMException('aborted', 'AbortError')); return; }
        if (r.done) c.close(); else c.enqueue(r.value);
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream', 'x-aura-relay': 'agr1.leak' } });
  };
}

test('streamable HTTP: a POST answered with SSE is filtered as it streams', async () => {
  const open = openStream();
  const h = harness(sseUpstream(open));
  const res = await delegated(h, [rpc('tools/list', 1), rpc('tools/call', 2, { name: 'list_windows' })]);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  assert.equal(res.headers.get('x-aura-relay'), null);
  const reader = res.body!.getReader();
  open.push(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: PROVIDER_TOOLS } })}\n`);
  open.push('\n');
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.deepEqual(sseData(first)[0].result.tools.map((t: any) => t.name), ['focus_window', 'list_windows']);
  open.push(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [] } })}\n\n`);
  await reader.read();
  assert.equal(h.notes.size, 1, 'in flight while the stream is open');
  await reader.cancel();
  await tick();
  assert.equal(h.notes.size, 0, 'released when the caller goes');
  assert.equal(h.calls.filter((a) => a.action === 'interface.call').length, 1, 'the call audited once, with its answer');
});

test('GET stream: notifications pass, answers and server requests are dropped', async () => {
  const open = openStream();
  const h = harness(sseUpstream(open));
  h.deps.sessions.bind('sess-A', grantRef());
  const res = await delegated(h, null, { method: 'GET', headers: { 'mcp-session-id': 'sess-A', 'last-event-id': 'e1' } });
  assert.equal(h.signed[0]!.op, 'stream');
  assert.equal(new Headers(h.fetched[0]!.init.headers).get('last-event-id'), null);
  open.push(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: PROVIDER_TOOLS } })}\n\n`);
  open.push(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'sampling/createMessage', params: {} })}\n\n`);
  open.push(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info' } })}\n\n`);
  const reader = res.body!.getReader();
  const got = new TextDecoder().decode((await reader.read()).value);
  assert.deepEqual(sseData(got).map((m: any) => m.method), ['notifications/message']);
  await reader.cancel();
  // A plain 405 (aurashelld's GET) passes as 405, without the provider's body.
  const stateless = harness(() => new Response('Method Not Allowed', { status: 405, headers: { 'content-type': 'text/plain' } }));
  const r405 = await delegated(stateless, null, { method: 'GET' });
  assert.equal(r405.status, 405);
  assert.doesNotMatch(await r405.text(), /Method Not Allowed/);
  // A 200 that is no stream: fail closed.
  assert.equal((await delegated(harness(() => jsonAnswer({ jsonrpc: '2.0', id: 1, result: {} })), null, { method: 'GET' })).status, 502);
});

test('a revoke mid-stream ends the session: the stream closes, the upstream is aborted, the note and session ids go', async () => {
  for (const [event, payload] of [
    ['permissions:changed', { subjectKind: 'app', subjectId: 'io.lakner.chatgpt', permission: `interface.use:${PROVIDER}/shell`, change: 'revoked' }],
    ['permissions:changed', { subjectKind: 'app', subjectId: 'io.lakner.chatgpt', permission: `interface.use:${PROVIDER}/shell`, change: 'expired' }],
    ['security:optionChanged', { id: 'interface-grants', value: false }],
  ] as const) {
    let live = true;
    const open = openStream();
    const h = harness(sseUpstream(open));
    h.deps.sessions.bind('sess-A', grantRef());
    const res = await delegated(h, null, { method: 'GET', headers: { 'mcp-session-id': 'sess-A' }, live: async () => live });
    const reader = res.body!.getReader();
    open.push(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: {} })}\n\n`);
    assert.ok(!(await reader.read()).done);
    OsEventBus.emit('permissions:changed', { subjectKind: 'app', subjectId: 'io.ex.unrelated', permission: 'x', change: 'granted' });
    await tick();
    assert.equal(h.notes.size, 1, `${event}: an unrelated change keeps a still-live grant's stream`);
    live = false;
    (OsEventBus.emit as (e: string, p: unknown) => boolean)(event, payload);
    await open.aborted;
    const end = await reader.read();
    assert.equal(end.done, true, `${event}: the caller's stream ends`);
    assert.equal(h.notes.size, 0);
    assert.equal(h.deps.sessions.owns('sess-A', grantRef()), false, 'its session ids are dropped');
    await h.deps.refusals.flush();
    assert.ok(h.refusals.some((a) => a.action === 'interface.refused' && a.detail.reason === 'grant-ended'));
    h.refusals.splice(0);
  }
});

test('a revoke during a JSON long-poll (wait_for_answer) ends it with 403; the call is audited grant-ended', async () => {
  let live = true;
  const h = harness((init) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  const pending = delegated(h, rpc('tools/call', 4, { name: 'list_windows' }), { live: async () => live });
  await tick();
  assert.equal(h.notes.size, 1);
  live = false;
  OsEventBus.emit('permissions:changed', { subjectKind: 'app', subjectId: 'io.lakner.chatgpt', permission: `interface.use:${PROVIDER}/shell`, change: 'revoked' });
  const res = await pending;
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as any).error, 'grant-ended');
  await tick();
  assert.equal(h.notes.size, 0);
  assert.ok(h.calls.some((a) => a.action === 'interface.call' && a.detail.result === 'grant-ended'));
});

test('expiry ends an open call at expiresAt, with no event and no request', async () => {
  const h = harness((init) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  const res = await delegated(h, rpc('tools/call', 4, { name: 'list_windows' }), { grant: grantRef({ expiresAt: Date.now() + 80 }) });
  assert.equal(res.status, 403);
  assert.equal(h.notes.size, 0);
});

test('the caller going away aborts the upstream and releases the note', async () => {
  const caller = new AbortController();
  let upstreamAborted = false;
  const h = harness((init) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener('abort', () => { upstreamAborted = true; reject(new DOMException('aborted', 'AbortError')); });
  }));
  const pending = delegated(h, rpc('ping', 1), { signal: caller.signal });
  await tick();
  caller.abort();
  assert.equal((await pending).status, 499);
  assert.ok(upstreamAborted);
  assert.equal(h.notes.size, 0);
});

test('followSession: the default follower is unchanged; events, deadline and heartbeat options', async () => {
  let ended = 0;
  let live = true;
  const s = grantSession(async () => live);
  const f = followSession(s, () => { ended += 1; }, { events: GRANT_FOLLOW_EVENTS });
  OsEventBus.emit('auth:sessionsRevoked', { count: 1 });
  live = false;
  await tick();
  assert.equal(ended, 0, 'a grant follower does not listen to login revocations');
  OsEventBus.emit('app:removed', { appId: 'io.lakner.chatgpt' });
  await tick();
  assert.equal(ended, 1);
  f.stop();
  const broken = grantSession(async () => { throw new Error('valkey down'); });
  assert.equal(await broken.live(), false, 'fails closed');
  let atDeadline = 0;
  followSession(grantSession(async () => true), () => { atDeadline += 1; }, { deadline: Date.now() - 1 });
  assert.equal(atDeadline, 0, 'never synchronously');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(atDeadline, 1, 'a past deadline ends at once');
  let beats = 0;
  let beatEnded = 0;
  const hb = followSession(grantSession(async () => { beats += 1; return beats < 3; }), () => { beatEnded += 1; }, { heartbeatMs: 5 });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(beatEnded, 1, 'the heartbeat catches a lapsed grant');
  hb.stop();
});

// ── listProviderTools ──────────────────────────────────────────────────────

test('listProviderTools: initialize, initialized, every tools/list page, JSON or SSE, as AuraOS, cached per installation', async () => {
  clearProviderToolsCache();
  for (const sse of [false, true]) {
    clearProviderToolsCache();
    const seen: Array<{ method: string; relay: string | null; session: string | null }> = [];
    const answer = (body: Record<string, any>) => {
      const result = body.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
        : body.params?.cursor === 'p2' ? { tools: [{ name: 'list_windows', annotations: { readOnlyHint: true } }, { name: 'bad name' }] }
          : { tools: [{ name: 'focus_window', title: 'Focus', description: 'd' }, { name: 'stop_process' }], nextCursor: 'p2' };
      const msg = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
      return sse
        ? new Response(`event: message\ndata: ${msg}\n\n`, { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'list-sess' } })
        : new Response(msg, { headers: { 'content-type': 'application/json' } });
    };
    const deps = {
      fetch: (async (url: string, init: RequestInit) => {
        const h = new Headers(init.headers);
        assert.equal(url, `http://aura-shelld:4002${ADDRESS}`);
        if (init.method === 'DELETE') { seen.push({ method: 'DELETE', relay: h.get(RELAY_CLAIM_HEADER), session: h.get('mcp-session-id') }); return new Response(null, { status: 200 }); }
        const body = JSON.parse(String(init.body));
        seen.push({ method: body.method, relay: h.get(RELAY_CLAIM_HEADER), session: h.get('mcp-session-id') });
        return 'id' in body ? answer(body) : new Response(null, { status: 202 });
      }) as unknown as typeof fetch,
      upstream: () => ({ instanceId: `${PROVIDER}-1`, base: 'http://aura-shelld:4002' }),
      installationId: async () => 'inst-provider',
      sign: (c: { method: string; path: string }) => `agr1.system.${c.method}.${c.path}`,
      now: () => 1000,
    };
    const tools = await listProviderTools(PROVIDER, ADDRESS, deps);
    assert.deepEqual(tools.map((t) => t.name), ['focus_window', 'list_windows', 'stop_process']);
    assert.deepEqual(tools[1]!.annotations, { readOnlyHint: true });
    assert.deepEqual(seen.slice(0, 4).map((s) => s.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
    assert.ok(seen.every((s) => s.relay?.startsWith('agr1.system.')));
    if (sse) assert.equal(seen[1]!.session, 'list-sess', 'the session the provider gave is used');
    await tick();
    if (sse) assert.deepEqual(seen.at(-1), { method: 'DELETE', relay: `agr1.system.DELETE.${ADDRESS}`, session: 'list-sess' }, 'its session is ended');
    const before = seen.length;
    assert.deepEqual(await listProviderTools(PROVIDER, ADDRESS, deps), tools);
    assert.equal(seen.length, before, 'cached');
    await assert.rejects(listProviderTools(PROVIDER, ADDRESS, { ...deps, installationId: async () => 'reinstalled', upstream: () => null }), /provider-not-running/, 'another installation is another key');
    await assert.rejects(listProviderTools(PROVIDER, ADDRESS, { ...deps, installationId: async () => null }), /provider-not-installed/);
  }
});

// ── the proxy route ────────────────────────────────────────────────────────

const G = globalThis as unknown as Record<string, unknown>;
const MANAGER = '__aura_app_manager__';
const AUTH_SERVICES = '__auraAuthServices';

async function withUpstream(handler: http.RequestListener, run: (port: number) => Promise<void>): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try { await run((server.address() as AddressInfo).port); } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
}

test('the proxy route: granted callers are checked and filtered in every access mode; any other app instance never reaches an owner-agent server', async () => {
  const { ALL } = await import('../src/pages/api/proxy/[id]/[...path].ts');
  const { world, instancePrincipal, CONSUMER } = await import('./interface-grant-fixtures.ts');
  const received: Array<{ relay: string | undefined; body: string }> = [];
  await withUpstream((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ relay: req.headers[RELAY_CLAIM_HEADER] as string | undefined, body });
      res.writeHead(200, { 'content-type': 'application/json', 'x-aura-app-id': PROVIDER, 'x-aura-relay': 'agr1.echo' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: PROVIDER_TOOLS } }));
    });
  }, async (port) => {
    const w = world();
    w.state.now = Date.now();
    Object.assign(w.instances[`${PROVIDER}-1`]!, { state: 'running', port });
    const signed: Array<{ caller?: string; op?: string }> = [];
    const mgr = {
      ...w.mgr,
      getUpstreamUrl: () => ({ host: '127.0.0.1', port }),
      relayClaim: (_i: string, call: { grant?: RelayGrant; caller?: string }) => {
        signed.push({ caller: call.caller, op: call.grant?.op });
        return `agr1.${call.grant ? 'grant' : 'plain'}.${signed.length}`;
      },
    };
    const audits: unknown[] = [];
    const execAudits: unknown[] = [];
    const refusalAudits: unknown[] = [];
    const saved = [G[MANAGER], G[AUTH_SERVICES]];
    G[MANAGER] = mgr;
    G[AUTH_SERVICES] = {
      version: Number.MAX_SAFE_INTEGER, grants: w.grantDeps.grants, securityPolicy: { get: async () => ({}) },
      audit: { record: async (e: unknown) => { audits.push(e); return ''; } },
      interfaceAudit: { record: async (e: unknown) => { execAudits.push(e); return ''; } },
      interfaceRefusalAudit: { record: async (e: unknown) => { refusalAudits.push(e); return ''; } },
    };
    try {
      const consumer = instancePrincipal(CONSUMER, `${CONSUMER}-1`);
      const call = (body: unknown, locals: Record<string, unknown>, headers: Record<string, string> = {}) => ALL({
        params: { id: PROVIDER, path: 'api/mcp/shell' }, request: post(body, headers), locals,
      } as unknown as Parameters<typeof ALL>[0]) as Promise<Response>;
      const tools = async (r: Response) => ((await r.json()) as any).result.tools.map((t: any) => t.name);

      // No grant record: refused before anything is forwarded, with or without a gate verdict.
      assert.equal((await call(rpc('tools/list', 1), { access: { principal: consumer, via: 'instance-token' } })).status, 403);
      assert.equal((await call(rpc('tools/list', 1), {}, { authorization: 'Bearer aura1.not-a-token' })).status, 403, 'report mode, unverifiable token');
      assert.equal(received.length, 0);

      w.grant({ tools: ['focus_window', 'list_windows'] });
      // enforce: the gate's grant. report: no grant on the verdict, so the one resolver decides here.
      const viaGate = (await import('../src/lib/access/interfaceGrants.ts')).interfaceGrantFor;
      const ref = await viaGate(consumer, 'instance-token', PROVIDER, ADDRESS, w.grantDeps);
      assert.ok(ref, 'the fixture grant counts');
      for (const access of [{ principal: consumer, via: 'instance-token', grant: ref }, { principal: consumer, via: 'instance-token' }]) {
        const ok = await call(rpc('tools/list', 1), { access });
        assert.equal(ok.status, 200);
        assert.deepEqual(await tools(ok), ['focus_window', 'list_windows']);
        assert.equal(ok.headers.get('x-aura-relay'), null);
        assert.equal(signed.at(-1)!.op, 'tools/list', 'forwarded with the note g');
        assert.equal(signed.at(-1)!.caller, `instance:${CONSUMER}-1`);
      }
      // Refused before anything is forwarded.
      const n = received.length;
      // A non-tool method: answered by the shell itself (200, JSON-RPC), never forwarded.
      assert.equal((await call([rpc('tools/list', 1), rpc('resources/read', 2)], { access: { principal: consumer, via: 'instance-token', grant: ref } })).status, 200);
      assert.equal((await call(rpc('resources/list', 3), { access: { principal: consumer, via: 'instance-token', grant: ref } })).status, 200);
      assert.equal((await call(rpc('tools/call', 1, { name: 'stop_process' }), { access: { principal: consumer, via: 'instance-token' } })).status, 403);
      assert.equal(received.length, n, 'nothing forwarded');
      // A grant for another provider never reaches this one.
      assert.equal((await call(rpc('ping', 1), { access: { principal: consumer, via: 'instance-token', grant: { ...ref!, provider: 'com.aura.terminal' } } })).status, 403);
      // Another app (no grant), a sidecar of the consumer, the consumer through a gateway: refused.
      for (const [principal, via] of [
        [instancePrincipal('com.other.app', 'com.other.app-1'), 'instance-token'],
        [instancePrincipal(CONSUMER, `${CONSUMER}-1`, { sidecar: 'agent' }), 'instance-token'],
        [consumer, 'gateway'],
      ] as const) {
        const r = await call(rpc('tools/list', 1), { access: { principal, via } });
        assert.equal(r.status, 403, `${principal.appId} ${via}`);
        assert.equal(((await r.json()) as any).error, 'owner-agent-upstream');
      }
      assert.equal(received.length, n);
      // The owner's own call is unchanged: forwarded raw with the plain relay claim.
      const owner = { kind: 'user', userId: 'default', role: 'owner', sessionId: 's1', verification: 'verified' };
      const raw = await call(rpc('tools/list', 1), { access: { principal: owner, via: 'login-session' } });
      assert.equal(((await raw.json()) as any).result.tools.length, PROVIDER_TOOLS.length);
      assert.equal(received.at(-1)!.relay?.startsWith('agr1.plain.'), true);
      await flushRefusals();
      assert.ok(refusalAudits.some((a: any) => a.action === 'interface.refused'), 'refusals audited, aggregated, in their own retention');
      assert.ok(!execAudits.some((a: any) => a.action === 'interface.refused'), 'never in the execution trail (they can\'t evict calls)');
      assert.ok(!audits.some((a: any) => a.action === 'interface.refused' || a.action === 'interface.call'), 'never in the admin trail');
    } finally {
      for (const [k, v] of [[MANAGER, saved[0]], [AUTH_SERVICES, saved[1]]] as const) { if (v === undefined) delete G[k]; else G[k] = v; }
    }
  });
});

test('the owner read API: GET /api/admin/audit takes stream admin (default) or interface, nothing else, before asking who calls', async () => {
  const { GET } = await import('../src/pages/api/admin/audit.ts');
  const url = new URL('http://shell/api/admin/audit?stream=../admin');
  const r = await GET({ url, request: new Request(url) } as unknown as Parameters<typeof GET>[0]) as Response;
  assert.equal(r.status, 400);
  assert.equal(((await r.json()) as any).error, 'unknown-stream');
  // The server-side filters (action, actor) take only names as the trail writes them.
  for (const q of ['action=vault.read%20x', 'action=' + Array.from({ length: 21 }, (_, i) => `a${i}`).join(','), 'actor=user:%2Fdefault', 'action=a{b}']) {
    const u = new URL(`http://shell/api/admin/audit?${q}`);
    const f = await GET({ url: u, request: new Request(u) } as unknown as Parameters<typeof GET>[0]) as Response;
    assert.equal(f.status, 400, q);
    assert.equal(((await f.json()) as any).error, 'invalid-filter', q);
  }
  // Who may read it is ownerAction's (an owner view), unchanged and covered by its own tests.
});

test('a grant that ended between the gate and the forward is never forwarded (re-checked once the follower listens)', async () => {
  const h = harness(() => jsonAnswer({ jsonrpc: '2.0', id: 1, result: { content: [] } }));
  const res = await delegated(h, rpc('tools/call', 1, { name: 'list_windows', arguments: {} }), { live: async () => false });
  assert.equal(res.status, 403);
  assert.equal((await res.json() as any).error, 'grant-ended');
  assert.equal(h.fetched.length, 0, 'nothing reached the provider');
  assert.equal(h.notes.size, 0, 'its note is released');
  assert.ok(h.calls.some((c) => c.action === 'interface.call' && c.detail?.result === 'grant-ended'), 'the unanswered call is audited as grant-ended');
  const throwing = harness(() => jsonAnswer({ jsonrpc: '2.0', id: 1, result: {} }));
  const r2 = await delegated(throwing, rpc('tools/list', 1), { live: async () => { throw new Error('facts unreadable'); } });
  assert.equal(r2.status, 403, 'an unreadable re-check fails closed');
  assert.equal(throwing.fetched.length, 0);
});

// ── refusal aggregation (owner F6) ─────────────────────────────────────────

test('F6: identical refusals in one window are ONE entry with count, first and last occurrence, caller, target, reason', async () => {
  let now = 1000;
  const out: Array<Record<string, any>> = [];
  const agg = new RefusalAggregator(async (e) => { out.push(JSON.parse(JSON.stringify(e))); }, () => now, { timers: false });
  const g = grantRef();
  for (let i = 0; i < 500; i++) { agg.add(g, 'tool-not-granted', 'stop_process'); now += 10; }
  agg.add(g, 'method-refused', null);
  assert.equal(agg.size, 2);
  await agg.flush();
  assert.equal(out.length, 2, 'two distinct refusals, two entries');
  const e = out.find((x) => x.detail.reason === 'tool-not-granted')!;
  assert.equal(e.action, 'interface.refused');
  assert.deepEqual({ count: e.detail.count, firstAt: e.detail.firstAt, lastAt: e.detail.lastAt }, { count: 500, firstAt: 1000, lastAt: 1000 + 499 * 10 });
  assert.deepEqual([e.detail.consumer, e.detail.consumerInstance, e.detail.provider, e.detail.interface, e.detail.user, e.detail.tool],
    [g.consumer, g.consumerInstanceId, g.provider, g.interface, g.userId, 'stop_process']);
  assert.equal(agg.size, 0, 'the window ends empty');
});

test('F6: varying requests (tools, reasons) can\'t grow the table past the per-caller budget or the global bound; nothing is dropped', async () => {
  const out: Array<Record<string, any>> = [];
  const agg = new RefusalAggregator(async (e) => { out.push(e as never); }, () => 1, { timers: false, max: 64 });
  const g = grantRef();
  for (let i = 0; i < 5000; i++) agg.add(g, i % 2 ? 'tool-not-granted' : 'unknown-method', `tool_${i}`);
  assert.equal(agg.size, REFUSAL_KEYS_PER_CALLER + 1, 'one caller: its budget plus one varied entry');
  // Many callers: the global bound holds, the rest folds into one overflow entry.
  for (let c = 0; c < 200; c++) for (let i = 0; i < 5; i++) agg.add({ ...g, consumerInstanceId: `io.flood.app-${c}` }, 'unknown-method', `t${i}`);
  assert.ok(agg.size <= 64 + 1, `bounded (${agg.size})`);
  await agg.flush();
  const total = out.reduce((n, e: any) => n + e.detail.count, 0);
  assert.equal(total, 5000 + 200 * 5, 'every refusal counted in some entry');
  assert.ok(out.some((e: any) => e.detail.aggregated === 'varied' && e.detail.consumerInstance === g.consumerInstanceId));
  assert.ok(out.some((e: any) => e.detail.aggregated === 'overflow'));
});

test('F6: refusals never reach the execution trail, so a flood can\'t evict interface.call successes', async () => {
  const h = harness(() => jsonAnswer({ jsonrpc: '2.0', id: 1, result: { content: [] } }));
  // A real granted call, then a flood of refused requests (the route audits a refusal before forwarding).
  assert.equal((await delegated(h, rpc('tools/call', 1, { name: 'list_windows', arguments: {} }))).status, 200);
  const { auditRefusal } = await import('../src/lib/access/mcpDelegation.ts');
  for (let i = 0; i < 3000; i++) await auditRefusal(h.deps, grantRef(), i % 3 ? 'tool-not-granted' : 'malformed', `x${i}`);
  await tick();
  assert.deepEqual(h.calls.map((c) => [c.action, c.detail.result]), [['interface.call', 'allowed']], 'the execution trail holds the call only');
  await h.deps.refusals.flush();
  assert.ok(h.refusals.length <= REFUSAL_KEYS_PER_CALLER + 1, `refusals aggregated (${h.refusals.length} entries)`);
  assert.equal(h.refusals.reduce((n, e) => n + e.detail.count, 0), 3000);
});
