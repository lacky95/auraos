// Owner decision 2026-12-02: one notification per approval request that
// expired undecided, carrying what the approve dialog showed. Against an
// in-memory store that applies core's own transitions and hands expired
// requests out once, like core `ValkeyApprovalStore.drainExpired` (whose
// Valkey behaviour core's approval-store.test.mjs proves).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import type { ApprovalDecider, ApprovalDisplay, ApprovalRecord, ApprovalRequest, ApprovalResult } from '@aura/core';
import { announceExpiredApprovals, postHoldNotice, reconcileHoldNotices, type ApprovalServiceDeps } from '../src/lib/approvals/service.ts';
import { EXPIRED_NOTICE_PUBLIC_TITLE, expiredNoticeInput } from '../src/lib/approvals/expiryNotice.ts';
import type { HoldNoticeDeps } from '../src/lib/approvals/holdNotice.ts';

class MemoryStore {
  records = new Map<string, ApprovalRecord>();
  expired = new Map<string, ApprovalRecord>();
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
  private apply(id: string, event: core.ApprovalEvent): ApprovalResult {
    const r = this.records.get(id);
    if (!r) return { ok: false, reason: 'not-found' };
    const t = core.transitionApproval(r, event, this.now);
    if (t.ok) {
      this.records.set(id, t.record);
      if (r.state === 'pending' && t.record.state === 'expired') this.expired.set(id, t.record);
    }
    return t;
  }
  async listPending() {
    for (const r of [...this.records.values()]) {
      if (r.state === 'pending' && core.effectiveApprovalState(r, this.now) === 'expired') this.apply(r.id, { type: 'expire' });
    }
    return [...this.records.values()].filter((r) => r.state === 'pending');
  }
  async drainExpired(announce: (r: ApprovalRecord) => Promise<void>) {
    let n = 0;
    for (const [id, r] of [...this.expired]) {
      this.expired.delete(id);
      try { await announce(r); n++; } catch { this.expired.set(id, r); }
    }
    return n;
  }
  async approve(id: string, by: ApprovalDecider) { return this.apply(id, { type: 'approve', by }); }
  async deny(id: string, by: ApprovalDecider) { return this.apply(id, { type: 'deny', by }); }
  async hold(id: string, by: ApprovalDecider) { return this.apply(id, { type: 'hold', by }); }
  async cancel(id: string) { return this.apply(id, { type: 'cancel', by: { kind: 'system', reason: 'test' } }); }
  async consume(id: string, claim: core.ApprovalClaim) { return this.apply(id, { type: 'consume', claim }); }
  async setNotice(id: string, notice: string | null) { return this.apply(id, { type: 'notice', notice }); }
}

/** Like the live notices: listActive sees only AuraOS items of context kind `approval`. */
class Notices implements HoldNoticeDeps {
  items = new Map<string, Record<string, unknown>>();
  removed: string[] = [];
  n = 0;
  async create(input: Record<string, unknown>) { const id = `ntf_test${++this.n}aaaaa`; this.items.set(id, input); return id; }
  async remove(id: string) { if (this.items.delete(id)) this.removed.push(id); }
  async listActive() {
    return [...this.items].flatMap(([id, n]) => {
      const c = n['context'] as { kind: string; id: string } | undefined;
      return c?.kind === 'approval' ? [{ id, approvalId: c.id }] : [];
    });
  }
}

const TERMINAL = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-3', userId: 'default' } as const;
const OWNER: ApprovalDecider = { kind: 'user', userId: 'default', sessionId: 's1', fresh: true };
/** Stands in for a password, token or payload value: it must never reach the notice. */
const LEAK_MARKER = 'leak-marker';
const DISPLAY: ApprovalDisplay = {
  title: 'Let Notes use Calendar tools',
  details: ['Provider: com.example.calendar', 'Scope: user default'],
  requestedBy: 'Terminal (com.aura.terminal-3)',
  reason: 'I need it for the weekly plan',
  highRisk: [{ item: 'delete_event', why: 'removes calendar entries', added: true }],
  choices: {
    items: [{ id: 'list_events', label: 'List events', hint: 'read-only' }, { id: 'delete_event', label: 'Delete event', hint: 'destructive' }],
    expiry: { options: ['1h', '24h', 'never'], default: '24h' },
  },
  diff: `--- a\n+++ b\n+${LEAK_MARKER}`,
  explanation: { format: 'markdown', text: `explained ${LEAK_MARKER}` },
};

let store: MemoryStore;
let notices: Notices;

const deps = (): ApprovalServiceDeps & { store: MemoryStore } => ({
  store, notices,
  appName: () => 'Terminal',
  audit: async () => undefined,
  tickets: { peek: async () => null, claim: async () => null },
}) as unknown as ApprovalServiceDeps & { store: MemoryStore };

async function ask(over: Partial<ApprovalRequest> = {}): Promise<ApprovalRecord> {
  const r = await store.create({
    requester: TERMINAL, action: 'interface.grant', payloadHash: core.payloadHash({ password: LEAK_MARKER }),
    display: DISPLAY, level: 'fresh', payload: { password: LEAK_MARKER, token: LEAK_MARKER }, ...over,
  });
  assert.ok(r.ok);
  return r.record;
}

beforeEach(() => {
  store = new MemoryStore();
  notices = new Notices();
});

test('expired undecided: one notice with exactly the dialog\'s information, informational only', async () => {
  const record = await ask();
  assert.equal(await announceExpiredApprovals(deps()), 0, 'nothing before the deadline');
  store.now = record.expiresAt;
  assert.equal(await announceExpiredApprovals(deps()), 1);
  assert.equal(notices.items.size, 1);
  const [n] = [...notices.items.values()];
  assert.deepEqual(Object.keys(n!).sort(), ['priority', 'publicTitle', 'text', 'title', 'type', 'visibility'], 'no context, component, timeout or payload field');
  assert.equal(n!['type'], 'simple', 'dismissible by the owner');
  assert.equal(n!['priority'], 'medium', 'not the sticky high one');
  assert.equal(n!['visibility'], 'private');
  assert.equal(n!['publicTitle'], EXPIRED_NOTICE_PUBLIC_TITLE);
  assert.equal(n!['title'], `Expired: ${DISPLAY.title}`);
  const text = String(n!['text']);
  for (const s of [
    'Nothing was approved', 'ask again', DISPLAY.requestedBy, 'app com.aura.terminal', 'Action: interface.grant', 'level: fresh',
    'Asked ', 'expired ', 'Provider: com.example.calendar', 'Scope: user default', 'delete_event: removes calendar entries (new)',
    'Offered: List events (read-only), Delete event (destructive).', 'Expiry options: 1 hour, 24 hours, Never (preselected: 24 hours).',
    'In the requester\'s own words (not verified): I need it for the weekly plan',
  ]) assert.ok(text.includes(s), `shows: ${s}`);
  assert.ok(!text.includes(LEAK_MARKER) && !String(n!['title']).includes(LEAK_MARKER), 'no payload, password, diff body or explanation');
  assert.ok(!/approve it|Review/i.test(text), 'offers no way to approve');
});

test('exactly once: the periodic sweep and the boot pass after it announce nothing more', async () => {
  const record = await ask();
  store.now = record.expiresAt + 1;
  assert.equal(await announceExpiredApprovals(deps()), 1, 'the sweep');
  assert.equal(await announceExpiredApprovals(deps()), 0, 'the boot pass');
  assert.equal(await reconcileHoldNotices(deps()), 0, 'reconcile leaves the expiry notice alone');
  assert.equal(notices.items.size, 1);
});

test('expired while the shell was down: the boot pass marks and announces it once', async () => {
  const record = await ask();
  store.now = record.expiresAt + 6 * 3_600_000;
  assert.equal(await announceExpiredApprovals(deps()), 1);
  assert.equal(await announceExpiredApprovals(deps()), 0);
});

test('decided requests are never announced: approved (even unused), denied, cancelled, consumed', async () => {
  const a = await ask();
  await store.approve(a.id, OWNER);
  const d = await ask();
  await store.deny(d.id, OWNER);
  const c = await ask();
  await store.cancel(c.id);
  const u = await ask();
  await store.approve(u.id, OWNER);
  await store.consume(u.id, { requester: TERMINAL, action: 'interface.grant', payloadHash: u.payloadHash });
  store.now += 2 * core.APPROVAL_TTL_MS;
  assert.equal(await announceExpiredApprovals(deps()), 0);
  assert.equal(notices.items.size, 0);
});

test('a held request that expires: its hold notice is replaced, not stacked', async () => {
  const record = await ask({ action: 'app.source.open', class: 'deferrable' });
  await store.hold(record.id, OWNER);
  const held = await postHoldNotice(deps(), (await store.get(record.id))!, store.now);
  assert.ok(held.notice);
  assert.equal(notices.items.size, 1);
  store.now = record.createdAt + core.HOLD_TTL_MS;
  assert.equal(await announceExpiredApprovals(deps()), 1);
  assert.deepEqual(notices.removed, [held.notice], 'the hold notice is gone');
  assert.equal(notices.items.size, 1);
  const [n] = [...notices.items.values()];
  assert.ok(String(n!['text']).includes('was on hold'));
  assert.equal(n!['context'], undefined);
});

test('the notice service fails: nothing lost, the next sweep announces it', async () => {
  const record = await ask();
  store.now = record.expiresAt;
  const failing = { ...deps(), notices: { create: async () => { throw new Error('down'); }, remove: async () => undefined } };
  assert.equal(await announceExpiredApprovals(failing), 0);
  assert.equal(await announceExpiredApprovals(deps()), 1);
});

test('expiredNoticeInput: a bare record shows title, requester, action, level and times only', () => {
  const n = expiredNoticeInput({
    id: core.newApprovalId(), requester: { kind: 'apiKey', keyId: 'k1', name: 'ci' } as never, action: 'user.confirm', payloadHash: 'x',
    display: { title: 'Confirm', details: [], requestedBy: 'API key ci' }, level: 'session', state: 'expired', createdAt: 0, expiresAt: 600_000,
  });
  const text = String(n['text']);
  assert.ok(text.includes('Requested by API key ci.'));
  assert.ok(!/High risk|Details|Offered|Expiry options|own words/.test(text));
});
