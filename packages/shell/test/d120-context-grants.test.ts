// D120: Context key grants through the owner's grants route
// (lib/contextGrants.ts, `/api/admin/grants` permission `context.key:…`), with
// the real `ownerAction` and the real GrantStore over an in-memory Valkey:
// the approval is `fresh` (the password), lists the matching keys and the
// mode, binds both, and an app can't grant itself; revoke names the running
// instances that still hold a value; the read view carries names only and the
// D120 migration suggestions. No value is ever in a response.
// @security-test inv.context-protected-keys
//
//   node tools/run-tests.mjs --only=shell
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import type { ApprovalClaim, ApprovalDecider, ApprovalRecord, ApprovalRequest, ApprovalResult, AuditInput } from '@aura/core';
import { ownerAction, type OwnerActionDeps } from '../src/lib/approvals/admin.ts';
import type { CallerPrincipal } from '../src/lib/access/identify.ts';
import { deleteContextKeyGrant, getContextKeyGrants, postContextKeyGrant, type ContextGrantsDeps } from '../src/lib/contextGrants.ts';

class MemoryApprovals {
  records = new Map<string, ApprovalRecord>();
  now = 1_800_000_000_000;
  async create(request: ApprovalRequest): Promise<ApprovalResult> {
    const record = core.newApprovalRecord(request, core.newApprovalId(), this.now);
    this.records.set(record.id, record);
    return { ok: true, record };
  }
  async get(id: string) { return this.records.get(id) ?? null; }
  async listPending() { return [...this.records.values()].filter((r) => r.state === 'pending'); }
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
  async isBlocked() { return false; }
  async block() { /* not used */ }
  async unblock() { return false; }
  async listBlocked() { return []; }
}

/** The hash and set commands GrantStore uses. */
function memoryRedis() {
  const h = new Map<string, Map<string, string>>();
  const s = new Map<string, Set<string>>();
  const hash = (k: string) => { if (!h.has(k)) h.set(k, new Map()); return h.get(k)!; };
  const r = {
    hget: async (k: string, f: string) => h.get(k)?.get(f) ?? null,
    hset: async (k: string, f: string, v: string) => { hash(k).set(f, v); return 1; },
    hdel: async (k: string, ...fs: string[]) => { let n = 0; for (const f of fs) if (h.get(k)?.delete(f)) n++; return n; },
    hgetall: async (k: string) => Object.fromEntries(h.get(k) ?? []),
    hlen: async (k: string) => h.get(k)?.size ?? 0,
    smembers: async (k: string) => [...(s.get(k) ?? [])],
    sadd: async (k: string, v: string) => { if (!s.has(k)) s.set(k, new Set()); s.get(k)!.add(v); return 1; },
    srem: async (k: string, v: string) => (s.get(k)?.delete(v) ? 1 : 0),
    del: async (k: string) => (h.delete(k) ? 1 : 0),
    multi() {
      const ops: Array<() => Promise<unknown>> = [];
      const m = {
        hset: (k: string, f: string, v: string) => { ops.push(() => r.hset(k, f, v)); return m; },
        hdel: (k: string, f: string) => { ops.push(() => r.hdel(k, f)); return m; },
        sadd: (k: string, v: string) => { ops.push(() => r.sadd(k, v)); return m; },
        srem: (k: string, v: string) => { ops.push(() => r.srem(k, v)); return m; },
        del: (k: string) => { ops.push(() => r.del(k)); return m; },
        exec: async () => { for (const o of ops) await o(); return []; },
      };
      return m;
    },
  };
  return r;
}

const SETTINGS: CallerPrincipal = {
  kind: 'user', userId: 'default', role: 'owner', sessionId: 'sess-desk-0001', verification: 'verified',
  through: { appId: 'com.aura.settings', instanceId: 'com.aura.settings-1' },
} as CallerPrincipal;
const TERMINAL: CallerPrincipal = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-1', userId: 'default', verification: 'verified' };
const MEMBER_TERMINAL: CallerPrincipal = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-2', userId: 'bob', verification: 'verified' };
const APP_SELF: CallerPrincipal = { kind: 'instance', appId: 'io.test.agent', instanceId: 'io.test.agent-1', verification: 'verified' } as CallerPrincipal;
const OPERATOR: CallerPrincipal = { kind: 'operator', verification: 'verified' };
const FRESH_OWNER: ApprovalDecider = { kind: 'user', userId: 'default', sessionId: 'sess-desk-0001', fresh: true };
const CLICK_OWNER: ApprovalDecider = { kind: 'user', userId: 'default', sessionId: 'sess-desk-0001', fresh: false };

const APP = 'io.test.agent';
let approvals: MemoryApprovals;
let grants: core.GrantStore;
let caller: CallerPrincipal;
let audits: Array<{ action: string; opts: unknown }>;
let vault: Record<string, string[]>;
let system: Array<{ key: string; inject: string[] }>;
let running: Set<string>;
let installation: string;

function ownerDeps(): OwnerActionDeps {
  return {
    approvals: {
      store: approvals as never,
      appName: (id) => (id === 'com.aura.terminal' ? 'Terminal' : id === 'com.aura.settings' ? 'Settings' : null),
      audit: async (_e: AuditInput) => { /* approvals' own audit */ },
      tickets: { peek: async () => null, claim: async () => null },
    },
    authenticate: async () => caller,
    shellOwner: async () => ({ identity: {} }),
  };
}

function deps(): ContextGrantsDeps {
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req, ownerDeps()),
    audit: async (_a, action, opts) => { audits.push({ action, opts }); },
    grants,
    app: (id) => (id === APP ? { declared: ['DECLARED_KEY'], scope: 'user' } : id === 'com.aura.terminal' ? { declared: [], scope: 'system' } : null),
    installation: async () => ({ installationId: installation }),
    binding: async (id) => ({ scope: id === 'com.aura.terminal' ? 'system' : 'user', installationId: installation }),
    userExists: async (u) => u === 'default' || u === 'bob',
    vaultNames: async (u) => vault[u] ?? [],
    systemKeys: async () => system,
    running: (id) => running.has(id),
    appIds: () => [APP, 'com.aura.terminal'],
  };
}

beforeEach(() => {
  approvals = new MemoryApprovals();
  const redis = memoryRedis();
  grants = new core.GrantStore(() => redis as never);
  caller = SETTINGS;
  audits = [];
  vault = { default: ['TEAM_A', 'TEAM_B', 'OTHER_X'], bob: ['TEAM_C'] };
  system = [{ key: 'TEAM_SYS', inject: ['env'] }, { key: 'TEAM_FILE', inject: ['file'] }, { key: 'AURA_SECRET', inject: ['env'] }];
  running = new Set();
  installation = 'inst-1';
});

const ctx = (method: string, headers: Record<string, string> = {}) => ({
  request: new Request('http://shell.test/api/admin/grants', { method, headers }), cookies: {} as never,
});
const read = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, any> });
const post = (src: Record<string, unknown>, headers: Record<string, string> = {}) =>
  postContextKeyGrant(ctx('POST', headers), { id: String(src['subjectId'] ?? APP), permission: String(src['permission']), src }, deps()).then(read);

/** Ask, approve with the password, send again. */
async function approvedPost(src: Record<string, unknown>) {
  const ask = await post(src);
  assert.equal(ask.status, 202, JSON.stringify(ask.body));
  assert.equal((await approvals.approve(ask.body.approvalId, FRESH_OWNER)).ok, true);
  return { ask, done: await post(src, { 'x-aura-approval': ask.body.approvalId }) };
}

test('grant: fresh approval; the dialog lists the matching keys, their source and the mode; the record stores the snapshot', async () => {
  const { ask, done } = await approvedPost({ permission: 'context.key:TEAM_*', mode: 'existing' });
  assert.equal(ask.body.level, 'fresh');
  const lines = (ask.body.display.details as string[]).join('\n');
  assert.match(ask.body.display.title, /TEAM_\* for default/);
  assert.match(lines, /EXISTING keys only: the 4 key\(s\)/);
  assert.match(lines, /TEAM_A: the user's vault/);
  assert.match(lines, /TEAM_SYS: System Context/);
  assert.match(lines, /TEAM_FILE: System Context, NOT injected/);
  assert.match(lines, /installation only \(inst-1\)/);
  assert.doesNotMatch(lines, /OTHER_X|TEAM_C/, 'not another user\'s or another prefix\'s keys');
  assert.equal(done.status, 200);
  assert.deepEqual(done.body.record.context, { mode: 'existing', keys: ['TEAM_A', 'TEAM_B', 'TEAM_FILE', 'TEAM_SYS'] });
  assert.deepEqual(done.body.record.scope, { kind: 'user', id: 'default' });
  assert.equal(done.body.record.installationId, 'inst-1');
  assert.deepEqual(audits.at(-1)?.action, 'grant');
  assert.equal((audits.at(-1)?.opts as any).detail.mode, 'existing');
  // A one-click approval does not satisfy it.
  const again = await post({ permission: 'context.key:TEAM_*', mode: 'future' });
  assert.equal((await approvals.approve(again.body.approvalId, CLICK_OWNER)).ok, false);
});

test('grant: the approval binds the snapshot: a key created meanwhile means a new approval', async () => {
  const ask = await post({ permission: 'context.key:TEAM_*', mode: 'existing' });
  await approvals.approve(ask.body.approvalId, FRESH_OWNER);
  vault.default!.push('TEAM_NEW');
  const r = await post({ permission: 'context.key:TEAM_*', mode: 'existing' }, { 'x-aura-approval': ask.body.approvalId });
  assert.notEqual(r.status, 200, 'not the approved payload');
  assert.equal((await grants.listAll()).length, 0);
});

test('grant: future mode is said in the dialog; a wildcard without a mode, a protected selector are refused before asking', async () => {
  const ask = await post({ permission: 'context.key:TEAM_*', mode: 'future' });
  assert.match((ask.body.display.details as string[]).join('\n'), /ALSO FUTURE keys/);
  approvals.records.clear();
  assert.equal((await post({ permission: 'context.key:TEAM_*' })).body.error, 'mode-required');
  assert.equal((await post({ permission: 'context.key:TEAM_X', mode: 'future' })).body.error, 'invalid-mode');
  for (const sel of ['AURA_*', 'AURA_SECRET', 'LD_PRELOAD', 'PATH']) {
    const r = await post({ permission: `context.key:${sel}`, ...(sel.endsWith('*') ? { mode: 'future' } : {}) });
    assert.deepEqual([r.status, r.body.error], [400, 'protected-key'], sel);
  }
  assert.equal((await post({ permission: 'context.key:NOPE_*', mode: 'existing' })).status, 409, 'nothing matches now');
  assert.equal((await post({ permission: 'context.key:TEAM_X', userId: 'mallory' })).status, 404);
  assert.equal(approvals.records.size, 0, 'no approval for an invalid request');
});

test('grant: a bare * says ALL, lists vault and env-injected system keys only, and needs a mode', async () => {
  assert.equal((await post({ permission: 'context.key:*' })).body.error, 'mode-required');
  const { ask, done } = await approvedPost({ permission: 'context.key:*', mode: 'future' });
  assert.equal(ask.body.level, 'fresh');
  assert.match(ask.body.display.title, /ALL Context keys \(\*\) for default/);
  assert.deepEqual(done.body.matching.map((k: any) => k.key), ['OTHER_X', 'TEAM_A', 'TEAM_B', 'TEAM_SYS'], 'not file-only, not protected, not bob\'s');
  assert.deepEqual(done.body.record.context, { mode: 'future' });
});

test('grant: protected keys never appear in a wildcard\'s listing or snapshot', async () => {
  system.push({ key: 'AURA_TEAM_X', inject: ['env'] }, { key: 'NODE_OPTIONS', inject: ['env'] }, { key: 'NODE_FLAVOR', inject: ['env'] });
  const { ask, done } = await approvedPost({ permission: 'context.key:NODE_*', mode: 'existing' });
  assert.match((ask.body.display.details as string[]).join('\n'), /Protected keys are never included .* 1 matching/);
  assert.deepEqual(done.body.record.context.keys, ['NODE_FLAVOR']);
});

test('grant: an app (even the System Terminal) can\'t grant itself; a member is refused', async () => {
  caller = APP_SELF;
  const self = await post({ permission: 'context.key:TEAM_A' });
  assert.ok([202, 403].includes(self.status), `waits for the owner or is refused (${self.status})`);
  assert.equal((await grants.listAll()).length, 0);
  // Presenting someone else's or an unapproved approval id does not pass.
  const forged = await post({ permission: 'context.key:TEAM_A' }, { 'x-aura-approval': String(self.body.approvalId ?? 'apr_none') });
  assert.notEqual(forged.status, 200);
  assert.equal((await grants.listAll()).length, 0);
  caller = MEMBER_TERMINAL;
  assert.equal((await post({ permission: 'context.key:TEAM_C', userId: 'bob' })).status, 403);
  caller = TERMINAL;
  assert.equal((await post({ permission: 'context.key:TEAM_A' })).status, 202);
});

test('revoke: answers the running instances that still hold a value; the read view lists names only', async () => {
  await approvedPost({ permission: 'context.key:TEAM_*', mode: 'future' });
  await grants.recordContextKeyUse({ instanceId: `${APP}-1`, appId: APP, installationId: 'inst-1', userId: 'default', at: 1, keys: { TEAM_A: 'TEAM_*' } });
  await grants.recordContextKeyUse({ instanceId: `${APP}-2`, appId: APP, installationId: 'inst-1', userId: 'default', at: 1, keys: { TEAM_B: 'TEAM_*' } });
  running.add(`${APP}-1`);
  let view = await read(await getContextKeyGrants(ctx('GET'), deps()));
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.grants.map((g: any) => [g.appId, g.userId, g.selector, g.mode, g.counts]), [[APP, 'default', 'TEAM_*', 'future', true]]);
  assert.deepEqual(view.body.instances.map((i: any) => [i.instanceId, i.revoked]), [[`${APP}-1`, []]], 'a stopped instance\'s record is dropped');
  // From Settings a revoke asks the owner (one click); the host operator acts directly.
  assert.equal((await deleteContextKeyGrant(ctx('DELETE'), { id: APP, permission: 'context.key:TEAM_*', src: {} }, deps())).status, 202);
  caller = OPERATOR;
  const del = await read(await deleteContextKeyGrant(ctx('DELETE'), { id: APP, permission: 'context.key:TEAM_*', src: {} }, deps()));
  assert.equal(del.status, 200);
  caller = SETTINGS;
  assert.deepEqual(del.body.restartRequired.map((i: any) => [i.instanceId, i.revoked]), [[`${APP}-1`, ['TEAM_A']]]);
  assert.deepEqual((audits.at(-1)?.opts as any).detail.restartRequired, [`${APP}-1`]);
  view = await read(await getContextKeyGrants(ctx('GET'), deps()));
  assert.deepEqual(view.body.grants, []);
  assert.deepEqual(view.body.instances[0].revoked, ['TEAM_A'], 'credentials revoked — restart required');
});

test('read view: the D120 migration suggests explicit grants for keys a manifest no longer declares, grants nothing', async () => {
  for (const k of ['LAKNERIO_REGISTRY_USER', 'LAKNERIO_REGISTRY_PASSWORD']) {
    await grants.grant({ kind: 'app', id: 'com.aura.terminal' }, core.credentialReadPermission(k), {
      by: { kind: 'system' }, appScope: 'system', installationId: 'inst-1', scope: core.userScope('default'),
    });
  }
  await grants.grant({ kind: 'app', id: APP }, core.contextReadPermission('DECLARED_KEY'), { by: { kind: 'system' }, appScope: 'user', installationId: 'inst-1' });
  let view = await read(await getContextKeyGrants(ctx('GET'), deps()));
  assert.deepEqual(view.body.suggestions.map((s: any) => s.command).sort(), [
    'aura grant ctx com.aura.terminal LAKNERIO_REGISTRY_PASSWORD', 'aura grant ctx com.aura.terminal LAKNERIO_REGISTRY_USER',
  ]);
  assert.ok(!(await grants.listAll()).some((g) => core.CONTEXT_KEY_GRANT_PERMISSION_RE.test(g.permission)), 'nothing granted by the read');
  vault.default!.push('LAKNERIO_REGISTRY_USER', 'LAKNERIO_REGISTRY_PASSWORD');
  await approvedPost({ subjectId: 'com.aura.terminal', permission: 'context.key:LAKNERIO_*', mode: 'existing' });
  view = await read(await getContextKeyGrants(ctx('GET'), deps()));
  assert.deepEqual(view.body.suggestions, [], 'covered by the explicit grant');
  assert.doesNotMatch(JSON.stringify(view.body), /"value"/);
});

test('isolation: a grant for one installation stops counting after a reinstall under the same id', async () => {
  await approvedPost({ permission: 'context.key:TEAM_A' });
  installation = 'inst-2';
  const view = await read(await getContextKeyGrants(ctx('GET'), deps()));
  assert.equal(view.body.grants[0].counts, false);
});
