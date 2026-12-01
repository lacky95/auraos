// D117.8 (owner OD5, RQ13; D124): the owner's type-review setting of one installation
// (`POST /api/admin/apps/type-review`, `aura admin app set-type-review <app> on|off`).
// Owner-only at fresh through the one owner boundary: the System Terminal and its agents only
// ask (202), the owner approves with the password; the host operator acts directly; a member is
// refused. Compare-and-set on the record, audited with the real actor and the future permission id.
// @security-test terminal.type-review

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import type { ApprovalClaim, ApprovalDecider, ApprovalRecord, ApprovalRequest, ApprovalResult, AuditInput } from '@aura/core';
import { ownerAction, type OwnerActionDeps } from '../src/lib/approvals/admin.ts';
import type { CallerPrincipal } from '../src/lib/access/identify.ts';
import { postTypeReview, typeReviewOn, TYPE_REVIEW_PERMISSION, type TypeReviewDeps } from '../src/lib/appTypeReview.ts';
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

const TERMINAL: CallerPrincipal = {
  kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-1', userId: 'default', verification: 'verified',
} as CallerPrincipal;
const MEMBER: CallerPrincipal = { kind: 'user', userId: 'u-member', role: 'member', sessionId: 's-m', verification: 'verified' } as CallerPrincipal;
const OPERATOR: CallerPrincipal = { kind: 'operator', verification: 'verified' };
const FRESH_OWNER: ApprovalDecider = { kind: 'user', userId: 'default', sessionId: 'sess-desk-0001', fresh: true };

let approvals: MemoryApprovals;
let caller: CallerPrincipal;
let audits: Array<{ action: string; by: unknown; opts: any }>;
let records: Map<string, core.AppInstallation>;

beforeEach(() => {
  approvals = new MemoryApprovals();
  audits = [];
  records = new Map([['i-term', {
    installationId: 'i-term', appId: 'com.aura.terminal', originId: null, scope: 'system', userId: 'default',
    source: { kind: 'local', ref: 'x' }, state: 'active', createdAt: 0, updatedAt: 0,
  } as core.AppInstallation]]);
});

function deps(): TypeReviewDeps {
  const ownerDeps: OwnerActionDeps = {
    approvals: {
      store: approvals as never,
      appName: (id) => (id === 'com.aura.terminal' ? 'Terminal' : null),
      audit: async (_e: AuditInput) => { /* approvals' own audit */ },
      tickets: { peek: async () => null, claim: async () => null },
    },
    authenticate: async () => caller,
    shellOwner: async () => ({ identity: {} }),
  };
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req, ownerDeps),
    audit: async (actor, action, opts) => { audits.push({ action, by: actor.by, opts }); },
    mgr: {
      registry: { getById: (id: string) => (id === 'com.aura.terminal' ? { id, scopeId: 'system' } : undefined) },
      getAllInstances: () => [{ instanceId: 'com.aura.terminal-1', appId: 'com.aura.terminal' }],
      ensureInstallation: async (appId: string) => {
        const installation = [...records.values()].find((r) => r.appId === appId) ?? null;
        return installation ? { installation } : { installation: null, error: `${appId} has no installation record` };
      },
    } as never,
    hosts: {
      setTypeReview: async (id: string, on: boolean) => {
        const { typeReview: _o, ...rest } = records.get(id)!;
        const next = { ...rest, ...(on ? { typeReview: true } : {}) } as core.AppInstallation;
        records.set(id, next);
        return { ok: true, installation: next };
      },
    },
  };
}

const req = (body: unknown, approval?: string) => ({
  request: new Request('http://shell.test/api/admin/apps/type-review', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(approval ? { 'x-aura-approval': approval } : {}) }, body: JSON.stringify(body),
  }),
  cookies: {} as never,
});
const read = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, any> });

test('the System Terminal (and its agents) only ask: the owner approves exactly this change with the password (fresh)', async () => {
  caller = TERMINAL;
  const first = await read(await postTypeReview(req({ appId: 'com.aura.terminal', typeReview: true }), deps()));
  assert.equal(first.status, 202);
  assert.equal(records.get('i-term')!.typeReview, undefined, 'nothing changed by asking');
  const rec = approvals.records.get(first.body.approvalId)!;
  assert.equal(rec.level, 'fresh');
  assert.ok(JSON.stringify(rec.display).includes('Turn type review on for com.aura.terminal'), 'the dialog names exactly this change');
  await approvals.approve(rec.id, FRESH_OWNER);
  // Off while already off is a no-op that needs no approval and leaves the approval unused.
  const noop = await read(await postTypeReview(req({ appId: 'com.aura.terminal', typeReview: false }, rec.id), deps()));
  assert.deepEqual([noop.status, noop.body.changed], [200, false]);
  assert.equal(records.get('i-term')!.typeReview, undefined);
  const done = await read(await postTypeReview(req({ appId: 'com.aura.terminal', typeReview: true }, rec.id), deps()));
  assert.deepEqual([done.status, done.body.changed, done.body.typeReview], [200, true, true]);
  assert.equal(records.get('i-term')!.typeReview, true);
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.action, 'app.type-review-changed');
  assert.deepEqual(audits[0]!.by, core.userAttribution({ userId: 'default', sessionId: 'sess-desk-0001' }), 'the owner who approved is the actor');
  assert.equal(audits[0]!.opts.detail.permission ?? audits[0]!.opts.detail?.permission, 'app.type-review.set');
  assert.deepEqual(audits[0]!.opts.detail, { appId: 'com.aura.terminal', from: 'off', to: 'on', permission: 'app.type-review.set' });
  // Used up, and bound to its value: the same approval does not turn it off.
  const again = await read(await postTypeReview(req({ appId: 'com.aura.terminal', typeReview: false }, rec.id), deps()));
  assert.notEqual(again.status, 200);
  assert.equal(records.get('i-term')!.typeReview, true);
  assert.equal(audits.length, 1);
});

test('the host operator acts directly; off removes the field (absent = off); unchanged is a no-op', async () => {
  caller = OPERATOR;
  assert.equal((await postTypeReview(req({ appId: 'com.aura.terminal', typeReview: true }), deps())).status, 200);
  assert.equal(audits[0]!.by && (audits[0]!.by as { kind: string }).kind, 'operator');
  const off = await read(await postTypeReview(req({ appId: 'com.aura.terminal', typeReview: false }), deps()));
  assert.deepEqual([off.status, off.body.changed], [200, true]);
  assert.equal('typeReview' in records.get('i-term')!, false);
  const same = await read(await postTypeReview(req({ appId: 'com.aura.terminal', typeReview: false }), deps()));
  assert.deepEqual([same.status, same.body.changed], [200, false]);
  assert.equal(audits.length, 2);
});

test('a member is refused; invalid requests and unknown apps answer before any approval', async () => {
  caller = MEMBER;
  assert.equal((await postTypeReview(req({ appId: 'com.aura.terminal', typeReview: true }), deps())).status, 403);
  caller = OPERATOR;
  for (const body of [{ appId: 'com.aura.terminal', typeReview: 'on' }, { appId: 'com.aura.terminal' }, { typeReview: true }]) {
    assert.equal((await postTypeReview(req(body), deps())).status, 400, JSON.stringify(body));
  }
  assert.equal((await postTypeReview(req({ appId: 'org.none', typeReview: true }), deps())).status, 404);
  assert.equal(approvals.records.size, 0);
  assert.equal(audits.length, 0);
});

test('a stored value: absent or false is off; anything else (an invalid value) is on (X9)', () => {
  assert.equal(typeReviewOn({}), false);
  assert.equal(typeReviewOn({ typeReview: false }), false);
  assert.equal(typeReviewOn({ typeReview: true }), true);
  assert.equal(typeReviewOn({ typeReview: 'yes' as never }), true);
});

test('route manifest: owner-managed (the Terminal may only ask), never public, with its D124 permission id', () => {
  const rule = effectiveRule(ROUTE_ACCESS_MANIFEST, { route: '/api/admin/apps/type-review', handlers: ['POST'] }, 'POST');
  assert.equal(rule?.systemApp, 'com.aura.terminal');
  assert.equal(rule?.guard, 'rule');
  assert.ok(!rule?.allow.includes('public' as never));
  assert.equal(rule?.permission, TYPE_REVIEW_PERMISSION);
  assert.equal(TYPE_REVIEW_PERMISSION, 'app.type-review.set');
});
