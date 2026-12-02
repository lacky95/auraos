// D112 WP4: interface grants asked for through the shell, approved in the
// owner's dialog with a tool subset and an expiry, written to the grant
// store. Against an in-memory approval store that applies core's own
// transitions and an in-memory grant store; the subset and expiry checks are
// core's `validateChoice`, run by the approve route against the record.
// @security-test inv.interface-grant-release
// @security-test inv.consumes-declaration-only
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import type {
  ApprovalClaim, ApprovalDecider, ApprovalRecord, ApprovalRequest, ApprovalResult, AuditInput, GrantRecord, GrantScope, GrantSubject,
  InstancePrincipal, Principal,
} from '@aura/core';
import { decideApproval, type ApprovalRouteDeps, type RouteCtx } from '../src/lib/approvals/routes.ts';
import {
  collectInterfaceGrant, interfaceGrantStatus, prepareInterfaceGrant, releaseInterfaceGrant, requestInterfaceGrant, sweepInterfaceGrants, writeInterfaceGrant,
  type GrantManifest, type InterfaceGrantDeps,
} from '../src/lib/interfaceGrants.ts';
import { credentialDisplay, confirmDisplay, OWNER_AGENT_GRANT_RISK, type ProviderTool } from '../src/lib/approvals/display.ts';
import { liveRevalidate } from '../src/lib/approvals/service.ts';
import { parseApprovalView, choiceOf } from '../src/lib/approvals/dialogClient.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import type { ResolvedPrincipal } from '../src/lib/access/identify.ts';

// ── fakes ───────────────────────────────────────────────────────────────────

class MemoryStore {
  records = new Map<string, ApprovalRecord>();
  now = 1_800_000_000_000;
  async create(request: ApprovalRequest): Promise<ApprovalResult> {
    const record = core.newApprovalRecord(request, core.newApprovalId(), this.now);
    this.records.set(record.id, record);
    return { ok: true, record };
  }
  async get(id: string) {
    const r = this.records.get(id);
    return r ? { ...r, state: core.effectiveApprovalState(r, this.now) } : null;
  }
  async listPending() { return [...this.records.values()].filter((r) => core.effectiveApprovalState(r, this.now) === 'pending'); }
  private apply(id: string, event: core.ApprovalEvent): ApprovalResult {
    const r = this.records.get(id);
    if (!r) return { ok: false, reason: 'not-found' };
    const t = core.transitionApproval(r, event, this.now);
    if (t.ok) this.records.set(id, t.record);
    return t;
  }
  async approve(id: string, by: ApprovalDecider) { return this.apply(id, { type: 'approve', by }); }
  async deny(id: string, by: ApprovalDecider) { return this.apply(id, { type: 'deny', by }); }
  async consume(id: string, claim: ApprovalClaim) { return this.apply(id, { type: 'consume', claim }); }
  async hold(id: string, by: ApprovalDecider) { return this.apply(id, { type: 'hold', by }); }
  async cancel(id: string, by: core.ApprovalCanceller) { return this.apply(id, { type: 'cancel', by }); }
  async setNotice(id: string, notice: string | null) { return this.apply(id, { type: 'notice', notice }); }
  async isBlocked() { return false; }
  async block() { /* unused */ }
  async unblock() { return false; }
  async listBlocked() { return []; }
}

const scopeKey = (s: GrantScope) => (s.kind === 'os' ? 'os' : `${s.kind}:${s.id}`);
class MemoryGrants {
  m = new Map<string, GrantRecord>();
  constructor(private readonly now: () => number) {}
  key = (s: GrantSubject, p: string, sc: GrantScope) => `${s.kind}:${s.id}|${scopeKey(sc)}|${p}`;
  async get(s: GrantSubject, p: string, sc: GrantScope, o: core.GrantListOptions = {}) {
    const r = this.m.get(this.key(s, p, sc)) ?? null;
    return r && !o.includeExpired && core.isGrantExpired(r, this.now()) ? null : r;
  }
  async grant(s: GrantSubject, p: string, o: Parameters<core.GrantStore['grant']>[2]) {
    // The real GrantStore's rules for interface.use (WP1): an app's, one user, bound, exact tools.
    assert.ok(core.parseInterfaceUsePermission(p), p);
    assert.equal(s.kind, 'app');
    assert.equal(o.scope?.kind, 'user');
    assert.ok(o.installationId && o.interface && o.tools?.length);
    const record = {
      subject: s, permission: p, scope: o.scope!, grantedBy: o.by, grantedAt: this.now(), installationId: o.installationId,
      ...(o.appScope ? { appScope: o.appScope } : {}), interface: o.interface, tools: [...o.tools!], expiresAt: o.expiresAt ?? null,
      approval: o.approval,
    } as unknown as GrantRecord;
    this.m.set(this.key(s, p, o.scope!), record);
    return { record, changed: true };
  }
  /** The real GrantStore's revoke emits `permissions:changed` (the follower ends open sessions); here: count calls. */
  revoked: string[] = [];
  async revoke(s: GrantSubject, p: string, sc: GrantScope) {
    this.revoked.push(this.key(s, p, sc));
    const r = this.m.get(this.key(s, p, sc)) ?? null;
    this.m.delete(this.key(s, p, sc));
    return r;
  }
}

const CONSUMER = 'io.example.chat';
const PROVIDER = 'com.aura.aurashelld';
const IFACE = 'shell';
const PERMISSION = core.interfaceUsePermission(PROVIDER, IFACE);
const TOOLS: ProviderTool[] = [
  { name: 'list_windows', title: 'List windows', annotations: { readOnlyHint: true } },
  { name: 'focus_window', title: 'Focus a window' },
  { name: 'close_window', title: 'Close a window', annotations: { destructiveHint: true } },
  { name: 'stop_process', title: 'Stop a process', annotations: { destructiveHint: true } },
];

const CHAT: InstancePrincipal = { kind: 'instance', appId: CONSUMER, instanceId: `${CONSUMER}-1`, userId: 'default', verification: 'verified' } as InstancePrincipal;
const CHAT_SIDECAR = { ...CHAT, sidecar: 'electron' } as InstancePrincipal;
const CHAT_BOB = { ...CHAT, instanceId: `${CONSUMER}-2`, userId: 'bob' } as InstancePrincipal;
const SPY = { kind: 'instance', appId: 'io.example.spy', instanceId: 'io.example.spy-1', userId: 'default', verification: 'verified' } as InstancePrincipal;
const TERMINAL = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-3', userId: 'default', verification: 'verified' } as InstancePrincipal;
const PASSWORD = 'correct horse battery';

let store: MemoryStore;
let grants: MemoryGrants;
let audits: AuditInput[];
let caller: Principal;
let via: string;
let enabled: boolean;
let tools: ProviderTool[] | null;
let manifests: Record<string, GrantManifest>;
let bindings: Record<string, core.AppGrantBinding>;
let undeclared: string[];
let installed: Set<string>;
/** D113: the providers `providerQualifies` would accept (the trusted owner-upstream apps, and an app with an `access: grant` interface). */
let grantable: Set<string>;

function deps(): InterfaceGrantDeps & ApprovalRouteDeps {
  const d: InterfaceGrantDeps & ApprovalRouteDeps = {
    store,
    appName: (id) => ({ [CONSUMER]: 'Chat', [PROVIDER]: 'Aura Shell', 'com.aura.terminal': 'Terminal', 'io.example.spy': 'Spy' } as Record<string, string>)[id] ?? null,
    audit: async (e) => { audits.push(JSON.parse(JSON.stringify(e))); },
    tickets: {
      peek: async () => null,
      claim: async (code: string) => (code.startsWith('op:') ? { subject: code.slice(3) } as never : null),
    },
    revalidate: (record, when) => liveRevalidate(record, when, {
      isBlocked: async () => false, appInstalled: (id) => installed.has(id), instanceRunning: () => true,
    }),
    authenticate: async () => caller as never,
    shellOwner: async () => ({ owner: { userId: 'default', sessionId: 'sess-desk', username: 'owner' }, scheme: 'https' }),
    ownerRead: async () => ({ userId: 'default', sessionId: 'sess-desk', username: 'owner' }),
    scheme: () => 'https',
    freshAuthRequiresHttps: async () => false,
    lockOf: async () => 'unlocked',
    verifyPassword: async (_u, p) => (p === PASSWORD ? 'ok' : 'invalid'),
    rateKey: () => 'ip:10.0.0.1',
    resolve: async () => ({ principal: caller, via } as unknown as ResolvedPrincipal),
    grants,
    appBinding: async (id) => bindings[id] ?? { scope: undefined, installationId: null },
    manifest: (id) => manifests[id] ?? null,
    grantableProvider: (id) => grantable.has(id),
    isOwnerAgent: (p) => p.appId === 'com.aura.terminal' && !p.sidecar,
    enabled: async () => enabled,
    providerTools: async () => tools,
    countUndeclared: (id) => { undeclared.push(id); },
    now: () => store.now,
    interfaceGrants: {
      prepare: (record, choice) => prepareInterfaceGrant(d, record, choice),
      write: (prepared, record, by) => writeInterfaceGrant(d, prepared, record, by),
    },
  };
  return d;
}

beforeEach(() => {
  store = new MemoryStore();
  grants = new MemoryGrants(() => store.now);
  audits = [];
  caller = CHAT;
  via = 'instance-token';
  enabled = true;
  tools = TOOLS;
  manifests = {
    [CONSUMER]: { consumes: [{ name: IFACE, kind: 'http/mcp', appId: PROVIDER }] },
    [PROVIDER]: { provides: [{ name: IFACE, kind: 'http/mcp', description: 'Drive the desktop', delegation: { never: ['stop_process'] } }] },
    'com.aura.terminal': { provides: [{ name: 'terminal', kind: 'http/mcp' }] },
    'io.example.spy': { consumes: [] },
  };
  bindings = {
    [CONSUMER]: { scope: 'user', installationId: 'inst-chat-1' },
    [PROVIDER]: { scope: 'system', installationId: 'inst-shell-1' },
    'com.aura.terminal': { scope: 'system', installationId: 'inst-term-1' },
  };
  undeclared = [];
  installed = new Set([CONSUMER, PROVIDER, 'com.aura.terminal', 'io.example.spy']);
  grantable = new Set([PROVIDER, 'com.aura.terminal']);
});

const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => new Request(`http://shell.test${path}`, {
  method,
  headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});
const ctx = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): RouteCtx => ({ request: req(method, path, body, headers) });
const read = async (r: Response) => ({ status: r.status, body: JSON.parse(await r.text()) as Record<string, any> });
const desk = { 'x-aura-client-session': 'cs1.abc' };

async function ask(body: Record<string, unknown> = { appId: PROVIDER, name: IFACE }, as: Principal = CHAT) {
  caller = as;
  return read(await requestInterfaceGrant(req('POST', '/api/interfaces/grants/requests', body), deps()));
}
async function ownerDecides(id: string, decision: 'approve' | 'deny' | 'hold', body: Record<string, unknown> = {}) {
  caller = { kind: 'anonymous', verification: 'unverified' } as Principal;
  return read(await decideApproval(ctx('POST', `/api/approvals/${id}/${decision}`, body, desk), id, decision, deps()));
}
const approveWith = (id: string, choice: unknown, password = PASSWORD) => ownerDecides(id, 'approve', { password, choice });
async function collect(id: string, as: Principal = CHAT, body: Record<string, unknown> = { appId: PROVIDER, name: IFACE }) {
  caller = as;
  return read(await collectInterfaceGrant(req('POST', `/api/interfaces/grants/requests/${id}`, body), id, deps()));
}
async function status(as: Principal = CHAT) {
  caller = as;
  return read(await interfaceGrantStatus(req('GET', `/api/interfaces/grants?appId=${PROVIDER}&name=${IFACE}`), deps()));
}
const held = () => grants.m.get(grants.key({ kind: 'app', id: CONSUMER }, PERMISSION, core.userScope('default'))) ?? null;
const DELEGABLE = ['close_window', 'focus_window', 'list_windows'];

// ── asking ──────────────────────────────────────────────────────────────────

test('a request: fresh, deferrable, the verified apps, the fixed warning, every delegable tool ticked, the eight expiry options', async () => {
  const r = await ask({ appId: PROVIDER, name: IFACE, purpose: 'Let ChatGPT drive my desktop' });
  assert.equal(r.status, 202);
  assert.equal(r.body.needsApproval, true);
  assert.equal(r.body.approvalId, r.body.id);
  assert.equal(r.body.action, 'interface.grant');
  assert.equal(r.body.level, 'fresh');
  assert.equal(r.body.class, 'deferrable', 'D102: Later is offered');
  const d = r.body.display;
  assert.equal(d.title, 'Allow Chat to use Aura Shell (shell)');
  assert.deepEqual(d.highRisk, [OWNER_AGENT_GRANT_RISK], 'the fixed warning for an owner-agent interface');
  assert.ok(d.details.some((l: string) => l.includes('inst-chat-1')) && d.details.some((l: string) => l.includes('inst-shell-1')));
  assert.match(d.reason, /Let ChatGPT drive my desktop/, 'the app\'s words only as the labelled reason');
  assert.deepEqual(d.choices.items.map((i: { id: string }) => i.id), DELEGABLE, 'never-delegable stop_process is not offered');
  assert.deepEqual(d.choices.items.find((i: { id: string }) => i.id === 'list_windows'), { id: 'list_windows', label: 'List windows (list_windows)', hint: 'read-only' });
  assert.deepEqual(d.choices.expiry, { options: ['15m', '1h', '24h', '7d', '30d', '90d', 'never', 'custom'], default: '24h' });
  assert.ok(!JSON.stringify(r.body).match(/aura1\.|aura-sess1\.|agr1\./), 'never a token');
  // The dialog parses exactly that.
  const view = parseApprovalView({ ...r.body, appId: CONSUMER });
  assert.deepEqual(view?.display.choices?.items?.map((i) => i.id), DELEGABLE);
  assert.equal(view?.display.choices?.expiry?.default, '24h');
});

test('request validation: undeclared, unknown or never tool, not delegable, switch off, no tool list, a sidecar, another app', async () => {
  manifests[CONSUMER] = { consumes: [] };
  const und = await ask();
  assert.equal(und.status, 403);
  assert.equal(und.body.error, 'interface-undeclared');
  assert.deepEqual(undeclared, [CONSUMER], 'the existing contract signal is counted');
  manifests[CONSUMER] = { consumes: [{ name: IFACE, kind: 'http/mcp', appId: PROVIDER }] };

  assert.equal((await ask({ appId: PROVIDER, name: IFACE, tools: ['rm_rf'] })).body.error, 'unknown-tool');
  const never = await ask({ appId: PROVIDER, name: IFACE, tools: ['list_windows', 'stop_process'] });
  assert.equal(never.status, 400);
  assert.equal(never.body.error, 'tool-not-delegable');
  assert.equal((await ask({ appId: PROVIDER, name: IFACE, tools: [] })).body.error, 'invalid-tools');

  // A Terminal MCP that is not `access: grant` (and offers no delegation) is not grantable, without naming it
  // (D113: the shipped Terminal manifest declares access: grant, owner decision B; see the test below).
  manifests[CONSUMER] = { consumes: [{ name: 'terminal', kind: 'http/mcp', appId: 'com.aura.terminal' }] };
  const term = await ask({ appId: 'com.aura.terminal', name: 'terminal' });
  assert.equal(term.status, 403);
  assert.equal(term.body.error, 'not-delegable');
  // An ordinary app's interface is not a v1 provider either.
  manifests[CONSUMER] = { consumes: [{ name: 'notes', kind: 'http/mcp', appId: 'io.example.notes' }] };
  manifests['io.example.notes'] = { provides: [{ name: 'notes', kind: 'http/mcp', delegation: { never: [] } }] };
  assert.equal((await ask({ appId: 'io.example.notes', name: 'notes' })).body.error, 'not-delegable');
  manifests[CONSUMER] = { consumes: [{ name: IFACE, kind: 'http/mcp', appId: PROVIDER }] };

  enabled = false;
  assert.equal((await ask()).body.error, 'interface-grants-disabled');
  enabled = true;
  tools = null;
  const down = await ask();
  assert.equal(down.status, 503, 'no live tool list: fail closed');
  tools = TOOLS;

  assert.equal((await ask(undefined, CHAT_SIDECAR)).body.error, 'sidecar-refused');
  via = 'app-host';
  caller = CHAT;
  assert.equal((await read(await requestInterfaceGrant(req('POST', '/x', { appId: PROVIDER, name: IFACE }), deps()))).status, 403, 'only its own token or its gateway page');
  via = 'instance-token';
  assert.equal((await ask({ appId: PROVIDER, name: IFACE, for: CONSUMER }, SPY)).body.error, 'not-your-app', 'an app asks only for itself');
  assert.equal((await ask(undefined, { kind: 'anonymous', verification: 'unverified' } as Principal)).status, 401);
  const owner = { kind: 'user', userId: 'default', role: 'owner', sessionId: 's', verification: 'verified' } as Principal;
  assert.equal((await ask(undefined, owner)).status, 403);
  bindings[CONSUMER] = { scope: 'user', installationId: null };
  assert.equal((await ask()).body.error, 'no-installation');
  assert.equal(store.records.size, 0, 'no refused request leaves an approval');
});

test('D113 decision B: the Terminal and Console MCPs (access: grant) are asked for with the password (fresh), tool by tool, with the owner-agent warning; an ordinary app\'s grant interface too, without it', async () => {
  manifests['com.aura.terminal'] = { provides: [{ name: 'terminal', kind: 'http/mcp', access: 'grant' }] };
  manifests['com.aura.console'] = { provides: [{ name: 'logs', kind: 'http/mcp', access: 'grant' }] };
  manifests['io.example.gw'] = { provides: [{ name: 'agg', kind: 'http/mcp', access: 'grant' }] };
  bindings['com.aura.console'] = { scope: 'system', installationId: 'inst-con-1' };
  bindings['io.example.gw'] = { scope: 'user', installationId: 'inst-gw-1' };
  grantable = new Set([PROVIDER, 'com.aura.terminal', 'com.aura.console', 'io.example.gw']);
  const cases: Array<[string, string, boolean]> = [['com.aura.terminal', 'terminal', true], ['com.aura.console', 'logs', true], ['io.example.gw', 'agg', false]];
  for (const [provider, name, ownerAgentWarning] of cases) {
    manifests[CONSUMER] = { consumes: [{ name, kind: 'http/mcp', appId: provider }] };
    const r = await ask({ appId: provider, name, tools: ['list_windows'] });
    assert.equal(r.status, 202, provider);
    assert.equal(r.body.level, 'fresh', `${provider}: the owner's password, never a one-click approval`);
    assert.deepEqual(r.body.display.choices.items.map((i: { id: string }) => i.id), ['list_windows'], 'tool-level selection');
    if (ownerAgentWarning) assert.deepEqual(r.body.display.highRisk, [OWNER_AGENT_GRANT_RISK], `${provider}: the fixed owner-agent warning`);
    else assert.equal(r.body.display.highRisk, undefined, `${provider}: an ordinary app's interface acts as that app`);
    store.records.clear();
  }
  // Without access: grant (and without delegation) the same app is not grantable.
  manifests['io.example.gw'] = { provides: [{ name: 'agg', kind: 'http/mcp' }] };
  manifests[CONSUMER] = { consumes: [{ name: 'agg', kind: 'http/mcp', appId: 'io.example.gw' }] };
  assert.equal((await ask({ appId: 'io.example.gw', name: 'agg' })).body.error, 'not-delegable');
});

// ── releasing its own grant (owner 2026-12-02 SMG track 2 decision 2) ───────

async function release(as: Principal = CHAT, query = `appId=${PROVIDER}&name=${IFACE}`, how = 'instance-token') {
  caller = as;
  via = how;
  return read(await releaseInterfaceGrant(req('DELETE', `/api/interfaces/grants?${query}`), deps()));
}
const seed = (subject: string, user = 'default', installationId = 'inst-chat-1') => grants.m.set(
  grants.key({ kind: 'app', id: subject }, PERMISSION, core.userScope(user)),
  { subject: { kind: 'app', id: subject }, permission: PERMISSION, scope: core.userScope(user), installationId, tools: ['list_windows'], approval: 'apr_x' } as unknown as GrantRecord,
);

test('release: an app gives up its own grant (revoke → open sessions end), audited with the app as actor; idempotent', async () => {
  seed(CONSUMER);
  const r = await release();
  assert.deepEqual([r.status, r.body], [200, { ok: true, released: true }]);
  assert.equal(held(), null, 'gone');
  assert.deepEqual(grants.revoked, [grants.key({ kind: 'app', id: CONSUMER }, PERMISSION, core.userScope('default'))],
    'the GrantStore revoke (its permissions:changed ends open MCP sessions and streams, as for the owner\'s revoke)');
  const row = audits.find((a) => a.action === 'interface.grant-released');
  assert.ok(row, 'audited');
  assert.equal(row!.detail?.['actor'], `app:${CONSUMER}`);
  assert.equal(row!.detail?.['onBehalfOf'], null);
  assert.ok(!JSON.stringify(row).match(/aura1\.|agr1\./), 'no token in the audit');
  const again = await release();
  assert.deepEqual([again.status, again.body], [200, { ok: true, released: false }], 'idempotent');
  assert.equal(audits.filter((a) => a.action === 'interface.grant-released').length, 1, 'nothing released, nothing audited');
});

test('release: never another app\'s grant (no subject parameter, `for` refused, the same answer as nothing held), no sidecar, no other installation', async () => {
  seed(CONSUMER);
  const spy = await release(SPY);
  assert.deepEqual([spy.status, spy.body], [200, { ok: true, released: false }], 'another app: a no-op, no information');
  assert.ok(held(), 'the consumer\'s grant is untouched');
  const forOther = await release(SPY, `appId=${PROVIDER}&name=${IFACE}&for=${CONSUMER}`);
  assert.equal(forOther.status, 403, 'for is refused');
  const term = await release(TERMINAL, `appId=${PROVIDER}&name=${IFACE}&for=${CONSUMER}`);
  assert.equal(term.status, 403, 'not even the owner\'s Terminal CLI releases another app\'s grant (that is the owner\'s revoke)');
  assert.ok(held());
  assert.equal((await release(CHAT_SIDECAR)).status, 403, 'a sidecar never');
  assert.equal((await release(CHAT, 'appId=bad&name=x')).status, 400);
  // Another user's instance of the same app releases that user's grant only.
  const bob = await release(CHAT_BOB);
  assert.deepEqual(bob.body, { ok: true, released: false });
  assert.ok(held(), 'the owner\'s grant stays');
  // A record of another installation of the same app id is not the caller's (S1).
  bindings[CONSUMER] = { scope: 'user', installationId: 'inst-chat-2' };
  assert.deepEqual((await release()).body, { ok: true, released: false });
  assert.ok(held());
  assert.equal(grants.revoked.length, 0, 'no revoke at all');
});

test('the System Terminal CLI asks for another app (`for`), for the owner', async () => {
  const r = await ask({ appId: PROVIDER, name: IFACE, for: CONSUMER, tools: ['list_windows'] }, TERMINAL);
  assert.equal(r.status, 202);
  assert.match(r.body.display.requestedBy, /^Terminal/);
  assert.deepEqual(r.body.display.choices.items.map((i: { id: string }) => i.id), ['list_windows'], 'the named tools only');
  assert.equal((await approveWith(r.body.id, { items: ['list_windows'], expiry: { option: '1h' } })).status, 200);
  assert.deepEqual(held()?.tools, ['list_windows']);
  assert.equal((await collect(r.body.id, TERMINAL, { appId: PROVIDER, name: IFACE, for: CONSUMER })).body.ok, true);
});

// ── approving: the subset and the expiry, checked on the server ─────────────

test('approve with a subset: the grant holds exactly it, bound to both installations; collect answers tools and expiry', async () => {
  const r = await ask();
  const ok = await approveWith(r.body.id, { items: ['list_windows', 'focus_window'], expiry: { option: '1h' } });
  assert.equal(ok.status, 200);
  const g = held()!;
  assert.deepEqual(g.tools, ['focus_window', 'list_windows']);
  assert.equal(g.expiresAt, store.now + 3_600_000);
  assert.equal(g.installationId, 'inst-chat-1');
  assert.deepEqual(g.interface, { provider: PROVIDER, name: IFACE, kind: 'http/mcp', providerInstallationId: 'inst-shell-1' });
  assert.equal(g.approval, r.body.id);
  assert.deepEqual(g.scope, core.userScope('default'));
  const granted = audits.find((a) => a.action === 'interface.grant.granted');
  assert.ok(granted);
  assert.deepEqual((granted!.detail as Record<string, unknown>)['tools'], ['focus_window', 'list_windows']);
  const decided = audits.find((a) => a.action === 'approval.approved')!;
  assert.equal((decided.detail as Record<string, unknown>)['interface'], `${PROVIDER}/${IFACE}`);
  const got = await collect(r.body.id);
  assert.deepEqual(got.body, { ok: true, tools: ['focus_window', 'list_windows'], expiresAt: store.now + 3_600_000 });
  assert.equal((await collect(r.body.id)).status, 409, 'used up');
  assert.equal((await collect(r.body.id, SPY)).status, 404, 'another app\'s id reads as unknown');
});

test('a forged superset, an empty set, a malformed set or no choice is refused server-side; the request stays pending', async () => {
  const r = await ask({ appId: PROVIDER, name: IFACE, tools: ['list_windows'] });
  const forged = await approveWith(r.body.id, { items: ['list_windows', 'close_window'], expiry: { option: '1h' } });
  assert.equal(forged.status, 400);
  assert.equal(forged.body.error, 'item-not-requested');
  const never = await approveWith(r.body.id, { items: ['list_windows', 'stop_process'], expiry: { option: '1h' } });
  assert.equal(never.body.error, 'item-not-requested', 'a never-delegable tool cannot be smuggled in');
  assert.equal((await approveWith(r.body.id, { items: [], expiry: { option: '1h' } })).body.error, 'items-required');
  assert.equal((await approveWith(r.body.id, { items: 'list_windows', expiry: { option: '1h' } })).body.error, 'invalid-items');
  assert.equal((await approveWith(r.body.id, { items: ['list_windows'] })).body.error, 'invalid-expiry');
  assert.equal((await approveWith(r.body.id, { items: ['list_windows'], expiry: { option: '1y' } })).body.error, 'invalid-expiry');
  assert.equal((await ownerDecides(r.body.id, 'approve', { password: PASSWORD })).status, 400, 'no choice at all');
  assert.equal(held(), null, 'no grant');
  assert.equal(store.records.get(r.body.id)!.state, 'pending');
  // A wrong password with a valid choice: no grant either.
  assert.equal((await approveWith(r.body.id, { items: ['list_windows'], expiry: { option: '1h' } }, 'wrong')).status, 401);
  assert.equal(held(), null);
  assert.equal((await approveWith(r.body.id, { items: ['list_windows'], expiry: { option: '1h' } })).status, 200);
});

test('every expiry option binds the right expiresAt; Never is null; Custom in the past (or under a minute) is refused', async () => {
  const want: Record<string, number | null> = {
    '15m': 15 * 60_000, '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, '90d': 90 * 86_400_000, never: null,
  };
  for (const [option, ms] of Object.entries(want)) {
    const r = await ask();
    assert.equal((await approveWith(r.body.id, { items: DELEGABLE, expiry: { option } })).status, 200, option);
    assert.equal(held()!.expiresAt, ms === null ? null : store.now + ms, option);
  }
  const past = await ask();
  const p = await approveWith(past.body.id, { items: DELEGABLE, expiry: { option: 'custom', at: store.now - 1000 } });
  assert.equal(p.status, 400);
  assert.equal(p.body.error, 'expiry-in-past');
  assert.equal((await approveWith(past.body.id, { items: DELEGABLE, expiry: { option: 'custom', at: store.now + 30_000 } })).body.error, 'expiry-in-past');
  assert.equal((await approveWith(past.body.id, { items: DELEGABLE, expiry: { option: 'custom' } })).body.error, 'invalid-expiry');
  const at = store.now + 3 * 86_400_000 + 123;
  assert.equal((await approveWith(past.body.id, { items: DELEGABLE, expiry: { option: 'custom', at } })).status, 200);
  assert.equal(held()!.expiresAt, at);
});

test('a binding that changed between request and approve (a reinstall, the switch, the manifest) is refused', async () => {
  const r = await ask();
  bindings[CONSUMER] = { scope: 'user', installationId: 'inst-chat-2' };
  const re = await approveWith(r.body.id, { items: DELEGABLE, expiry: { option: '1h' } });
  assert.equal(re.status, 409);
  assert.equal(re.body.error, 'binding-changed');
  bindings[CONSUMER] = { scope: 'user', installationId: 'inst-chat-1' };
  enabled = false;
  assert.equal((await approveWith(r.body.id, { items: DELEGABLE, expiry: { option: '1h' } })).body.error, 'interface-grants-disabled');
  enabled = true;
  tools = TOOLS.filter((t) => t.name !== 'close_window');
  assert.equal((await approveWith(r.body.id, { items: DELEGABLE, expiry: { option: '1h' } })).body.error, 'tool-not-offered');
  tools = TOOLS;
  assert.equal(held(), null);
});

test('a grant for another user is not the deciding owner\'s to give', async () => {
  const r = await ask(undefined, CHAT_BOB);
  assert.equal(r.status, 202);
  const x = await approveWith(r.body.id, { items: DELEGABLE, expiry: { option: '1h' } });
  assert.equal(x.status, 403);
  assert.equal(x.body.error, 'other-user');
});

test('the host operator approves: the requested tools for the default 24 h, or its own subset', async () => {
  const r = await ask();
  caller = { kind: 'anonymous', verification: 'unverified' } as Principal;
  const op = await read(await decideApproval(ctx('POST', `/api/approvals/${r.body.id}/approve`, { operatorCode: `op:approve:${r.body.id}` }), r.body.id, 'approve', deps()));
  assert.equal(op.status, 200);
  assert.deepEqual(held()!.tools, DELEGABLE);
  assert.equal(held()!.expiresAt, store.now + 86_400_000);
  const r2 = await ask();
  const forged = await read(await decideApproval(ctx('POST', `/api/approvals/${r2.body.id}/approve`, {
    operatorCode: `op:approve:${r2.body.id}`, choice: { items: ['stop_process'], expiry: { option: 'never' } },
  }), r2.body.id, 'approve', deps()));
  assert.equal(forged.body.error, 'item-not-requested', 'the same server check');
});

test('expanding or renewing needs a new approval: the dialog says what it replaces; the old approval does not carry over', async () => {
  const first = await ask({ appId: PROVIDER, name: IFACE, tools: ['list_windows'] });
  await approveWith(first.body.id, { items: ['list_windows'], expiry: { option: '15m' } });
  assert.deepEqual(held()!.tools, ['list_windows']);
  const more = await ask();
  assert.ok(more.body.display.details.some((l: string) => /^Replaces its current grant: tools list_windows; expires 20\d\d-/.test(l)));
  assert.deepEqual(held()!.tools, ['list_windows'], 'asking grants nothing');
  // The old approval's id says nothing about the new request.
  const stale = await read(await decideApproval(ctx('POST', `/api/approvals/${first.body.id}/approve`, { password: PASSWORD, choice: { items: DELEGABLE, expiry: { option: 'never' } } }, desk), first.body.id, 'approve', deps()));
  assert.notEqual(stale.status, 200);
  assert.equal((await approveWith(more.body.id, { items: DELEGABLE, expiry: { option: '7d' } })).status, 200);
  assert.deepEqual(held()!.tools, DELEGABLE);
  assert.equal(held()!.approval, more.body.id);
  assert.equal((await collect(first.body.id)).status, 409, 'the replaced grant is not the first approval\'s any more');
});

test('D102: Later holds an interface grant without granting; approving it later still takes the choice', async () => {
  const r = await ask();
  const h = await ownerDecides(r.body.id, 'hold', { choice: { items: ['list_windows'], expiry: { option: 'never' } } });
  assert.equal(h.status, 200);
  assert.equal(held(), null, 'a hold authorizes nothing');
  assert.equal(JSON.stringify(store.records.get(r.body.id)).includes('"choice"'), false, 'no choice is kept on the record');
  assert.equal((await collect(r.body.id)).status, 409, 'still pending');
  assert.equal((await approveWith(r.body.id, { items: ['list_windows'], expiry: { option: '1h' } })).status, 200);
  assert.deepEqual(held()!.tools, ['list_windows']);
});

test('deny: no grant, the requester sees it', async () => {
  const r = await ask();
  assert.equal((await ownerDecides(r.body.id, 'deny', { feedback: 'not now' })).status, 200);
  assert.equal(held(), null);
  assert.equal((await collect(r.body.id)).status, 409);
});

test('D102 revalidation: a removed consumer or provider cancels the request', async () => {
  const r = await ask({ appId: PROVIDER, name: IFACE, for: CONSUMER }, TERMINAL);
  installed.delete(CONSUMER);
  const x = await approveWith(r.body.id, { items: DELEGABLE, expiry: { option: '1h' } });
  assert.equal(x.status, 409);
  assert.equal(x.body.error, 'stale');
  assert.equal(held(), null);
});

// ── status ──────────────────────────────────────────────────────────────────

test('status: core\'s own state (none, active with the effective tools, suspended, undeclared, expired)', async () => {
  assert.deepEqual((await status()).body, { state: 'none', tools: [], expiresAt: null });
  const r = await ask();
  await approveWith(r.body.id, { items: DELEGABLE, expiry: { option: '15m' } });
  assert.deepEqual((await status()).body, { state: 'active', tools: DELEGABLE, expiresAt: store.now + 15 * 60_000 });
  manifests[PROVIDER] = { provides: [{ name: IFACE, kind: 'http/mcp', delegation: { never: ['stop_process', 'close_window'] } }] };
  assert.deepEqual((await status()).body.tools, ['focus_window', 'list_windows'], 'a newly never-delegable tool stops counting');
  enabled = false;
  assert.deepEqual((await status()).body, { state: 'suspended', tools: [], expiresAt: store.now + 15 * 60_000 });
  enabled = true;
  manifests[CONSUMER] = { consumes: [] };
  assert.equal((await status()).body.state, 'undeclared');
  manifests[CONSUMER] = { consumes: [{ name: IFACE, kind: 'http/mcp', appId: PROVIDER }] };
  store.now += 15 * 60_000;
  assert.equal((await status()).body.state, 'expired');
  assert.equal((await status(CHAT_SIDECAR)).status, 403, 'a sidecar has no grant');
  assert.equal((await status(SPY)).body.state, 'none', 'another app sees only its own');
});

// ── the sweeper ─────────────────────────────────────────────────────────────

test('the sweeper announces expiries once and drops the grants of a removed provider, audited', async () => {
  const expiredRec = { subject: { kind: 'app', id: CONSUMER }, permission: PERMISSION, scope: core.userScope('default'), expiresAt: 1 } as unknown as GrantRecord;
  const gone = { subject: { kind: 'app', id: CONSUMER }, permission: core.interfaceUsePermission('io.example.gone', 'mcp'), scope: core.userScope('default'), interface: { provider: 'io.example.gone', name: 'mcp', kind: 'http/mcp', providerInstallationId: 'x' } } as unknown as GrantRecord;
  const kept = { ...gone, permission: PERMISSION, interface: { provider: PROVIDER, name: IFACE, kind: 'http/mcp', providerInstallationId: 'y' } } as unknown as GrantRecord;
  const other = { subject: { kind: 'app', id: CONSUMER }, permission: 'credential.read:X', scope: core.userScope('default') } as unknown as GrantRecord;
  let due = [expiredRec];
  const matched: GrantRecord[] = [];
  const result = await sweepInterfaceGrants({
    grants: {
      expireDue: async () => { const out = due; due = []; return out; },
      revokeMatching: async (pred: (g: GrantRecord) => boolean) => { const out = [gone, kept, other].filter(pred); matched.push(...out); return out; },
    } as never,
    audit: async (e) => { audits.push(e); },
    installed: (id) => id !== 'io.example.gone',
  });
  assert.deepEqual(result, { expired: 1, revoked: 1 });
  assert.deepEqual(matched, [gone], 'only an interface grant of a removed provider');
  assert.deepEqual(audits.map((a) => a.action), ['interface.grant.expired', 'interface.grant.revoked']);
});

// ── unaffected approvals, the route manifest, the dialog's pure half ────────

test('other approvals carry no choices; the new routes are classified', () => {
  assert.equal(credentialDisplay({ name: 'X', for: CONSUMER }, 'Chat', 'Chat').choices, undefined);
  assert.equal(confirmDisplay({ action: 'x' }, 'Chat').choices, undefined);
  for (const path of ['/api/interfaces/grants', '/api/interfaces/grants/requests', '/api/interfaces/grants/requests/[id]']) {
    const entry = (ROUTE_ACCESS_MANIFEST.routes as Record<string, { methods: Record<string, { credentials?: readonly string[] }> }>)[path];
    assert.ok(entry, path);
    for (const r of Object.values(entry.methods)) assert.deepEqual(r.credentials, ['instance-token', 'gateway'], path);
  }
});

test('choiceOf: only offered items, one at least, a known expiry, Custom from local time in the future', () => {
  const choices = { items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], expiry: { options: ['1h', 'custom'], default: '1h' } };
  assert.deepEqual(choiceOf(choices, ['a', 'zz'], '1h', ''), { choice: { items: ['a'], expiry: { option: '1h' } } });
  assert.ok('error' in choiceOf(choices, [], '1h', ''));
  assert.ok('error' in choiceOf(choices, ['a'], 'never', ''), 'an option not offered');
  assert.ok('error' in choiceOf(choices, ['a'], 'custom', '2001-01-01T10:00'), 'in the past');
  assert.ok('error' in choiceOf(choices, ['a'], 'custom', 'tomorrow'));
  const c = choiceOf(choices, ['b'], 'custom', '2999-01-01T10:00');
  assert.ok('choice' in c && c.choice.expiry?.option === 'custom' && c.choice.expiry.at === new Date('2999-01-01T10:00').getTime());
});

// ── consumes ["*"] (owner 2026-12-02): it may ask for any grant interface; only the owner grants ──

test('consumes ["*"]: the app may ask without a pinned entry; the owner still approves the exact provider, interface and tools (fresh); nothing before that', async () => {
  manifests[CONSUMER] = { consumes: ['*'] };
  const r = await ask({ appId: PROVIDER, name: IFACE });
  assert.equal(r.status, 202);
  assert.equal(r.body.level, 'fresh', 'the password, as for a pinned entry');
  assert.equal(r.body.display.title, 'Allow Chat to use Aura Shell (shell)', 'the exact provider and interface');
  assert.deepEqual(r.body.display.choices.items.map((i: { id: string }) => i.id), DELEGABLE, 'tool by tool; stop_process never offered');
  assert.deepEqual(undeclared, [], '"*" is a declaration');
  assert.equal(held(), null, 'asking grants nothing');
  assert.equal((await status()).body.state, 'none');
  // The owner ticks one tool: the grant holds exactly that provider, interface and tool.
  assert.equal((await approveWith(r.body.id, { items: ['list_windows'], expiry: { option: '1h' } })).status, 200);
  const g = held()!;
  assert.deepEqual(g.tools, ['list_windows']);
  assert.deepEqual(g.interface, { provider: PROVIDER, name: IFACE, kind: 'http/mcp', providerInstallationId: 'inst-shell-1' });
  assert.equal(g.permission, PERMISSION);
  assert.equal(grants.m.size, 1, 'no grant for any other provider');
  // A never-delegable tool stays out, wildcard or not.
  const never = await ask({ appId: PROVIDER, name: IFACE, tools: ['stop_process'] });
  assert.equal(never.status, 400);
  assert.equal(never.body.error, 'tool-not-delegable');
  // A provider that offers nothing grantable stays not grantable.
  manifests['io.example.spy'] = { provides: [{ name: 'notes', kind: 'http/mcp' }] };
  bindings['io.example.spy'] = { scope: 'user', installationId: 'inst-spy-1' };
  assert.equal((await ask({ appId: 'io.example.spy', name: 'notes' })).body.error, 'not-delegable');
});

test('consumes ["*"]: the Terminal and the Console still need the password and carry the owner-agent warning', async () => {
  manifests[CONSUMER] = { consumes: ['*'] };
  manifests['com.aura.terminal'] = { provides: [{ name: 'terminal', kind: 'http/mcp', access: 'grant' }] };
  manifests['com.aura.console'] = { provides: [{ name: 'logs', kind: 'http/mcp', access: 'grant' }] };
  bindings['com.aura.console'] = { scope: 'system', installationId: 'inst-con-1' };
  grantable = new Set([PROVIDER, 'com.aura.terminal', 'com.aura.console']);
  for (const [provider, name] of [['com.aura.terminal', 'terminal'], ['com.aura.console', 'logs']] as const) {
    const r = await ask({ appId: provider, name, tools: ['list_windows'] });
    assert.equal(r.status, 202, provider);
    assert.equal(r.body.level, 'fresh', provider);
    assert.deepEqual(r.body.display.highRisk, [OWNER_AGENT_GRANT_RISK], provider);
    store.records.clear();
  }
  assert.equal(grants.m.size, 0);
});

test('consumes ["*"]: request flooding is refused by the approval store (one pending request per app)', async () => {
  manifests[CONSUMER] = { consumes: ['*'] };
  manifests['com.aura.terminal'] = { provides: [{ name: 'terminal', kind: 'http/mcp', access: 'grant' }] };
  // The store's one-slot rule (core ValkeyApprovalStore, pinned against a real valkey in core's approval-store test).
  const create = store.create.bind(store);
  store.create = async (request) => {
    const open = [...store.records.values()].find((x) => x.state === 'pending' && JSON.stringify(x.requester) === JSON.stringify(request.requester));
    if (open && open.payloadHash !== request.payloadHash) return { ok: false, reason: 'too-many-pending' };
    return create(request);
  };
  assert.equal((await ask({ appId: PROVIDER, name: IFACE })).status, 202);
  const next = await ask({ appId: 'com.aura.terminal', name: 'terminal', tools: ['list_windows'] });
  assert.equal(next.status, 429);
  assert.equal(next.body.error, 'too-many-pending');
  assert.equal(store.records.size, 1);
});
