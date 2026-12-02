// ADR 0078 of the native host: the owner's host-account approval of one
// installation (`POST /api/admin/apps/host-account`). Only an app whose
// manifest declares `hostAccount` can be approved; a change from Settings
// needs the owner's `fresh` approval with a high-risk line, the host operator
// acts directly; compare-and-set, audited; revoke removes it.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import type { ApprovalClaim, ApprovalDecider, ApprovalRecord, ApprovalRequest, ApprovalResult, AuditInput } from '@aura/core';
import { ownerAction, type OwnerActionDeps } from '../src/lib/approvals/admin.ts';
import type { CallerPrincipal } from '../src/lib/access/identify.ts';
import { postHostAccount, type HostAccountDeps } from '../src/lib/appHostAccount.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import { effectiveRule } from '../src/lib/access/resolve.ts';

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

const SETTINGS: CallerPrincipal = {
  kind: 'user', userId: 'default', role: 'owner', sessionId: 'sess-desk-0001', verification: 'verified',
  through: { appId: 'com.aura.settings', instanceId: 'com.aura.settings-1' },
} as CallerPrincipal;
const OPERATOR: CallerPrincipal = { kind: 'operator', verification: 'verified' };
const FRESH_OWNER: ApprovalDecider = { kind: 'user', userId: 'default', sessionId: 'sess-desk-0001', fresh: true };
const DIGEST = core.hostAccountDigest({ v: 1, identity: 'host-account' });

let approvals: MemoryApprovals;
let caller: CallerPrincipal;
let audits: Array<{ action: string; opts: any }>;
let records: Map<string, core.AppInstallation>;

function deps(): HostAccountDeps {
  const ownerDeps: OwnerActionDeps = {
    approvals: {
      store: approvals as never,
      appName: (id) => (id === 'com.aura.settings' ? 'Settings' : null),
      audit: async (_e: AuditInput) => { /* approvals' own audit */ },
      tickets: { peek: async () => null, claim: async () => null },
    },
    authenticate: async () => caller,
    shellOwner: async () => ({ identity: {} }),
  };
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req, ownerDeps),
    audit: async (_actor, action, opts) => { audits.push({ action, opts }); },
    now: () => 42,
    mgr: {
      registry: {
        getById: (id: string) => (id === 'native.pad' ? { id, scopeId: 'user', hostAccount: { reason: 'a host desktop application' } }
          : id === 'org.a.notes' ? { id, scopeId: 'user' } : undefined),
      },
      getAllInstances: () => [],
      ensureInstallation: async (appId: string) => {
        const installation = [...records.values()].find((r) => r.appId === appId) ?? null;
        return installation ? { installation } : { installation: null, error: `${appId} has no installation record` };
      },
    } as never,
    hosts: {
      setHostAccount: async (id: string, approval: core.HostAccountApproval | null, expect: string | null) => {
        const cur = records.get(id)!;
        if ((cur.hostAccount?.digest ?? null) !== expect) return { ok: false, installation: cur };
        const { hostAccount: _old, ...rest } = cur;
        const next = { ...rest, ...(approval ? { hostAccount: approval } : {}) };
        records.set(id, next);
        return { ok: true, installation: next };
      },
    },
  };
}

beforeEach(() => {
  approvals = new MemoryApprovals();
  caller = OPERATOR;
  audits = [];
  const rec = (appId: string) => ({
    installationId: `i-${appId}`, appId, originId: null, scope: 'user', userId: 'default', runAs: 'app',
    source: { kind: 'local', ref: appId }, state: 'active', createdAt: 0, updatedAt: 0,
  } as core.AppInstallation);
  records = new Map([['i-native.pad', rec('native.pad')], ['i-org.a.notes', rec('org.a.notes')]]);
});

const req = (body: unknown, approval?: string) => ({
  request: new Request('http://shell.test/api/admin/apps/host-account', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(approval ? { 'x-aura-approval': approval } : {}) }, body: JSON.stringify(body),
  }),
  cookies: {} as never,
});
const read = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, any> });

test('from Settings: the approval needs the owner\'s password (fresh) and names the risk; then it is recorded and audited', async () => {
  caller = SETTINGS;
  const first = await read(await postHostAccount(req({ appId: 'native.pad' }), deps()));
  assert.equal(first.status, 202);
  const rec = approvals.records.get(first.body.approvalId)!;
  assert.equal(rec.level, 'fresh');
  assert.match(JSON.stringify(rec.display), /host account/);
  assert.equal(records.get('i-native.pad')!.hostAccount, undefined, 'nothing changed yet');
  await approvals.approve(rec.id, FRESH_OWNER);
  const done = await read(await postHostAccount(req({ appId: 'native.pad' }, rec.id), deps()));
  assert.deepEqual([done.status, done.body.changed, done.body.approved, done.body.digest], [200, true, true, DIGEST]);
  assert.deepEqual(records.get('i-native.pad')!.hostAccount, { digest: DIGEST, approvedAt: 42, via: 'admin.host-account' });
  assert.equal(records.get('i-native.pad')!.runAs, 'app', 'runAs untouched');
  assert.deepEqual(audits.map((a) => [a.action, a.opts.target, a.opts.detail.digest]), [['app.host-account-approved', 'installation:i-native.pad', DIGEST]]);
});

test('the operator approves and revokes; idempotent; an undeclared app, an unknown app and bad input are refused', async () => {
  assert.equal((await read(await postHostAccount(req({ appId: 'native.pad' }), deps()))).body.changed, true);
  assert.equal((await read(await postHostAccount(req({ appId: 'native.pad' }), deps()))).body.changed, false);
  const off = await read(await postHostAccount(req({ appId: 'native.pad', revoke: true }), deps()));
  assert.deepEqual([off.status, off.body.changed, off.body.approved], [200, true, false]);
  assert.equal(records.get('i-native.pad')!.hostAccount, undefined);
  assert.equal((await read(await postHostAccount(req({ appId: 'native.pad', revoke: true }), deps()))).body.changed, false);
  assert.deepEqual(audits.map((a) => a.action), ['app.host-account-approved', 'app.host-account-revoked']);
  const undeclared = await read(await postHostAccount(req({ appId: 'org.a.notes' }), deps()));
  assert.deepEqual([undeclared.status, undeclared.body.error], [409, 'not-declared']);
  assert.equal((await postHostAccount(req({ appId: 'nope' }), deps())).status, 404);
  assert.equal((await postHostAccount(req({ appId: 'native.pad', revoke: 'yes' }), deps())).status, 400);
});

test('route row: an owner-managed admin route', () => {
  const rule = effectiveRule(ROUTE_ACCESS_MANIFEST, { route: '/api/admin/apps/host-account', handlers: ['POST'] }, 'POST');
  assert.ok(rule);
  assert.ok(!rule!.allow.includes('public' as never));
  const runAs = effectiveRule(ROUTE_ACCESS_MANIFEST, { route: '/api/admin/apps/run-as', handlers: ['POST'] }, 'POST');
  assert.deepEqual(rule!.allow, runAs!.allow);
});
