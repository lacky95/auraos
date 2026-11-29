// The `approvals` contract suite (Phase 8 C, D97 A4; plan §3.5): what any
// `ApprovalStore` (approvals/types.ts) must do, run over fakes only.
//
//   runApprovalsContract(factory, fakes, { gaps })
//     fakes()          fresh ports per case: { kv, clock: { now(), advance(ms) } }
//     factory(ports)   { store: ApprovalStore,
//                        admin?: { block(appId, by), unblock(appId) }   (the "Deny and block" list),
//                        principals: { requester(p), decider(p, opts) } (approvalRequester / approvalDecider) }
//     gaps             case key → reason: a known product gap, run as a todo
//
// Contract (approvals/types.ts): pending → approved → consumed exactly once;
// deny, hold (D102, deferrable only), cancel (requester or system), notice;
// open records past `expiresAt` read `expired`; one open request per
// requester, the same request again resumes it; a rate limit and blocked
// apps. Refusals are data: { ok: false, reason } with the `ApprovalRefusal`
// codes, never a throw. State: only `approval:*` and the store's
// `ratelimit:approval:*` buckets. Events: the module owns none (the shell's
// dialog reads `listPending`), so there is no event case.

import assert from 'node:assert/strict';
import { assertPlain, caseFactory, isolationGuard, keysOutside } from '../harness.mjs';

export const APPROVAL_TTL = 10 * 60 * 1000;
export const HOLD_TTL = 24 * 60 * 60 * 1000;
const ID_RE = /^apr_[A-Za-z0-9_-]{22}$/;
const OWN_PREFIXES = ['approval:', 'ratelimit:approval:'];

const TERMINAL = { kind: 'instance', appId: 'com.example.term', instanceId: 'com.example.term-3', userId: 'default' };
const OTHER = { kind: 'instance', appId: 'com.example.other', instanceId: 'com.example.other-1', userId: 'default' };
const OWNER = { kind: 'user', userId: 'default', sessionId: 's1', fresh: false };
const OWNER_FRESH = { ...OWNER, fresh: true };
const OPERATOR = { kind: 'operator' };
const HASH = 'a'.repeat(64);
const HASH2 = 'b'.repeat(64);
const DISPLAY = { title: 'Install Notes 1.0.0', details: ['Scope: user'], requestedBy: 'Terminal' };

const request = (over = {}) => ({ requester: TERMINAL, action: 'nexus.install', payloadHash: HASH, display: DISPLAY, level: 'session', ...over });
const claim = (over = {}) => ({ requester: TERMINAL, action: 'nexus.install', payloadHash: HASH, ...over });
const refused = (reason) => ({ ok: false, reason });

export function runApprovalsContract(factory, fakes, { gaps = {} } = {}) {
  const guard = isolationGuard('approvals');
  const contractCase = caseFactory('approvals', gaps);
  const setup = () => { const ports = fakes(); return { ports, ...factory(ports) }; };

  contractCase('create', 'create: a pending record with an id, the requester\'s binding, forced by default and a 10-minute deadline', async () => {
    const { store, ports } = setup();
    const t0 = ports.clock.now();
    const r = await store.create(request());
    assert.equal(r.ok, true);
    const rec = r.record;
    assert.match(rec.id, ID_RE);
    assert.equal(rec.state, 'pending');
    assert.equal(rec.class, 'forced', 'absent class means forced');
    assert.equal(rec.createdAt, t0);
    assert.equal(rec.expiresAt, t0 + APPROVAL_TTL);
    assert.deepEqual(rec.requester, TERMINAL);
    assert.equal(rec.payloadHash, HASH);
    assert.equal(r.resumed, undefined);
    assertPlain(rec, 'the record');
    assert.deepEqual(await store.get(rec.id), rec);
    assert.deepEqual((await store.listPending()).map((x) => x.id), [rec.id]);
  });

  contractCase('get', 'get: an unknown or malformed id is null, never a throw', async () => {
    const { store } = setup();
    assert.equal(await store.get('apr_' + 'A'.repeat(22)), null);
    assert.equal(await store.get('not-an-id'), null);
    assert.equal(await store.get(''), null);
  });

  contractCase('approve-consume', 'approve then consume: exactly once; the use window restarts at the approve', async () => {
    const { store, ports } = setup();
    const { record } = await store.create(request());
    ports.clock.advance(60_000);
    const a = await store.approve(record.id, OWNER);
    assert.equal(a.ok, true);
    assert.equal(a.record.state, 'approved');
    assert.deepEqual(a.record.decidedBy, OWNER);
    assert.equal(a.record.approvedAt, ports.clock.now());
    assert.equal(a.record.expiresAt, ports.clock.now() + APPROVAL_TTL);
    assert.deepEqual(await store.listPending(), [], 'an approved record leaves the dialog queue');
    const c = await store.consume(record.id, claim());
    assert.equal(c.ok, true);
    assert.equal(c.record.state, 'consumed');
    assert.deepEqual(await store.consume(record.id, claim()), refused('wrong-state'), 'single use');
    assert.equal((await store.get(record.id)).state, 'consumed');
  });

  contractCase('consume-mismatch', 'consume: another requester, action or payload is `mismatch` and does not use it up', async () => {
    const { store } = setup();
    const { record } = await store.create(request());
    await store.approve(record.id, OWNER);
    assert.deepEqual(await store.consume(record.id, claim({ payloadHash: HASH2 })), refused('mismatch'));
    assert.deepEqual(await store.consume(record.id, claim({ action: 'nexus.update' })), refused('mismatch'));
    assert.deepEqual(await store.consume(record.id, claim({ requester: { ...TERMINAL, instanceId: 'com.example.term-4' } })), refused('mismatch'));
    assert.deepEqual(await store.consume(record.id, claim({ requester: OTHER })), refused('mismatch'));
    assert.equal((await store.consume(record.id, claim())).ok, true);
  });

  contractCase('consume-pending', 'consume before approve is `wrong-state`', async () => {
    const { store } = setup();
    const { record } = await store.create(request());
    assert.deepEqual(await store.consume(record.id, claim()), refused('wrong-state'));
    assert.equal((await store.get(record.id)).state, 'pending');
  });

  contractCase('fresh', 'level fresh: a session decider is `needs-fresh-auth`; a fresh owner or the operator approves', async () => {
    const { store } = setup();
    const { record } = await store.create(request({ level: 'fresh' }));
    assert.deepEqual(await store.approve(record.id, OWNER), refused('needs-fresh-auth'));
    assert.equal((await store.get(record.id)).state, 'pending', 'a refused approve changes nothing');
    assert.equal((await store.approve(record.id, OWNER_FRESH)).ok, true);
    const { store: s2 } = setup();
    const r2 = await s2.create(request({ level: 'fresh' }));
    assert.equal((await s2.approve(r2.record.id, OPERATOR)).ok, true, 'the operator is always fresh (D18)');
  });

  contractCase('principals', 'principals: only the shell\'s own signed-in user or the operator decide; anonymous and system never request', () => {
    const { principals } = setup();
    assert.deepEqual(principals.decider({ kind: 'operator' }), { kind: 'operator' });
    assert.deepEqual(principals.decider({ kind: 'user', userId: 'default', sessionId: 's' }), { kind: 'user', userId: 'default', sessionId: 's', fresh: false });
    assert.equal(principals.decider({ kind: 'user', userId: 'default', sessionId: 's' }, { fresh: true }).fresh, true);
    assert.equal(principals.decider({ kind: 'user', userId: 'default', sessionId: 's', through: { appId: 'com.example.app' } }), null, 'never through an app');
    assert.equal(principals.decider({ kind: 'instance', appId: 'a.b', instanceId: 'a.b-1' }), null);
    assert.equal(principals.decider({ kind: 'apiKey', keyId: 'k', name: 'n' }), null);
    assert.equal(principals.requester({ kind: 'anonymous' }), null);
    assert.equal(principals.requester({ kind: 'system' }), null);
    assert.equal(principals.requester({ kind: 'operator' }), null);
    const r = principals.requester({ kind: 'instance', appId: 'a.b', instanceId: 'a.b-1', userId: 'u', lifetime: 'L', token: 'never-kept' });
    assert.deepEqual(r, { kind: 'instance', appId: 'a.b', instanceId: 'a.b-1', userId: 'u', lifetime: 'L' }, 'stable identity fields only');
  });

  contractCase('deny', 'deny: final, with the owner\'s feedback cleaned and bounded; nothing applies afterwards', async () => {
    const { store } = setup();
    const { record } = await store.create(request());
    const d = await store.deny(record.id, OWNER, `  use the other scope\u0007${'x'.repeat(600)}  `);
    assert.equal(d.ok, true);
    assert.equal(d.record.state, 'denied');
    assert.deepEqual(d.record.decidedBy, OWNER);
    assert.ok(!d.record.feedback.includes('\u0007'), 'control characters removed');
    assert.equal([...d.record.feedback].length, 500, 'at most 500 characters');
    assert.ok(d.record.feedback.startsWith('use the other scope'), 'trimmed');
    for (const op of [() => store.approve(record.id, OWNER), () => store.deny(record.id, OWNER), () => store.hold(record.id, OWNER),
      () => store.cancel(record.id, { kind: 'system', reason: 'x' }), () => store.setNotice(record.id, 'n'), () => store.consume(record.id, claim())]) {
      assert.deepEqual(await op(), refused('wrong-state'));
    }
    const { store: s2 } = setup();
    const r2 = await s2.create(request());
    assert.equal((await s2.deny(r2.record.id, OWNER, '   ')).record.feedback, undefined, 'empty feedback is left out');
  });

  contractCase('hold', 'hold (D102 Later): deferrable only, once, stays pending with a 24 h deadline; approve still starts a 10-minute window', async () => {
    const { store, ports } = setup();
    const { record } = await store.create(request({ action: 'admin.read', class: 'deferrable' }));
    ports.clock.advance(1000);
    const h = await store.hold(record.id, OWNER);
    assert.equal(h.ok, true);
    assert.equal(h.record.state, 'pending');
    assert.equal(h.record.heldAt, ports.clock.now());
    assert.deepEqual(h.record.heldBy, OWNER);
    assert.equal(h.record.expiresAt, record.createdAt + HOLD_TTL);
    assert.deepEqual(await store.hold(record.id, OWNER), refused('wrong-state'), 'a hold can\'t be repeated (it would push the deadline)');
    assert.deepEqual((await store.listPending()).map((x) => x.heldAt), [h.record.heldAt], 'a held record stays in the queue');
    ports.clock.advance(APPROVAL_TTL + 1000);
    assert.equal((await store.get(record.id)).state, 'pending', 'held past the normal deadline');
    const a = await store.approve(record.id, OWNER);
    assert.equal(a.ok, true);
    assert.equal(a.record.expiresAt, ports.clock.now() + APPROVAL_TTL);
    const { store: s2 } = setup();
    const forced = await s2.create(request());
    assert.deepEqual(await s2.hold(forced.record.id, OWNER), refused('not-deferrable'));
  });

  contractCase('cancel', 'cancel: the requester itself (another one is `mismatch`) or the system (`system:<reason>`); pending or approved only', async () => {
    const { store } = setup();
    const { record } = await store.create(request());
    assert.deepEqual(await store.cancel(record.id, { kind: 'requester', requester: OTHER }), refused('mismatch'));
    const c = await store.cancel(record.id, { kind: 'requester', requester: TERMINAL });
    assert.equal(c.ok, true);
    assert.equal(c.record.state, 'cancelled');
    assert.equal(c.record.cancelledBy, 'requester');
    assert.deepEqual(await store.listPending(), []);
    const { store: s2 } = setup();
    const r2 = await s2.create(request());
    await s2.approve(r2.record.id, OWNER);
    const sys = await s2.cancel(r2.record.id, { kind: 'system', reason: 'app-removed' });
    assert.equal(sys.record.cancelledBy, 'system:app-removed');
    assert.deepEqual(await s2.consume(r2.record.id, claim()), refused('wrong-state'), 'a cancelled approval authorizes nothing');
  });

  contractCase('notice', 'setNotice: set and clear on an open record, no state change; refused on a final one', async () => {
    const { store } = setup();
    const { record } = await store.create(request());
    const n = await store.setNotice(record.id, 'ntf_1');
    assert.equal(n.record.notice, 'ntf_1');
    assert.equal(n.record.state, 'pending');
    const cleared = await store.setNotice(record.id, null);
    assert.equal('notice' in cleared.record, false);
    await store.approve(record.id, OWNER);
    assert.equal((await store.setNotice(record.id, 'ntf_2')).ok, true, 'an approved record still carries it');
    await store.consume(record.id, claim());
    assert.deepEqual(await store.setNotice(record.id, 'ntf_3'), refused('wrong-state'));
  });

  contractCase('expiry', 'expiry: an open record past its deadline reads `expired`; every event on it is `expired`', async () => {
    const { store, ports } = setup();
    const { record } = await store.create(request());
    ports.clock.advance(APPROVAL_TTL);
    assert.equal((await store.get(record.id)).state, 'expired', 'at the deadline');
    assert.deepEqual(await store.approve(record.id, OWNER), refused('expired'));
    assert.deepEqual(await store.listPending(), [], 'an expired record leaves the queue');
    const { store: s2, ports: p2 } = setup();
    const r2 = await s2.create(request());
    await s2.approve(r2.record.id, OWNER);
    p2.clock.advance(APPROVAL_TTL + 1);
    assert.deepEqual(await s2.consume(r2.record.id, claim()), refused('expired'), 'an unused approval expires too');
  });

  contractCase('not-found', 'every event on an unknown or malformed id is `not-found`', async () => {
    const { store } = setup();
    const unknown = 'apr_' + 'B'.repeat(22);
    for (const id of [unknown, 'nope']) {
      assert.deepEqual(await store.approve(id, OWNER), refused('not-found'));
      assert.deepEqual(await store.deny(id, OWNER), refused('not-found'));
      assert.deepEqual(await store.hold(id, OWNER), refused('not-found'));
      assert.deepEqual(await store.cancel(id, { kind: 'system', reason: 'x' }), refused('not-found'));
      assert.deepEqual(await store.setNotice(id, 'n'), refused('not-found'));
      assert.deepEqual(await store.consume(id, claim()), refused('not-found'));
    }
  });

  contractCase('one-open', 'one open request per requester: another one is `too-many-pending`; an approved one waiting for its use does not block', async () => {
    const { store } = setup();
    const first = await store.create(request());
    assert.deepEqual(await store.create(request({ payloadHash: HASH2 })), refused('too-many-pending'));
    assert.equal((await store.create(request({ requester: OTHER }))).ok, true, 'another requester is independent');
    await store.approve(first.record.id, OWNER);
    const second = await store.create(request({ payloadHash: HASH2 }));
    assert.equal(second.ok, true);
    assert.notEqual(second.record.id, first.record.id);
    assert.equal((await store.consume(first.record.id, claim())).ok, true, 'the earlier approval is still usable');
  });

  contractCase('resume', 'idempotent create: the same request again resumes the open record (pending or approved), never a duplicate', async () => {
    const { store } = setup();
    const first = await store.create(request());
    const again = await store.create(request());
    assert.equal(again.ok, true);
    assert.equal(again.resumed, true);
    assert.equal(again.record.id, first.record.id);
    assert.equal((await store.listPending()).length, 1);
    await store.approve(first.record.id, OWNER);
    const afterApprove = await store.create(request());
    assert.equal(afterApprove.record.id, first.record.id);
    assert.equal(afterApprove.record.state, 'approved');
    await store.consume(first.record.id, claim());
    const fresh = await store.create(request());
    assert.notEqual(fresh.record.id, first.record.id, 'a used approval is not resumed');
    assert.equal(fresh.resumed, undefined);
  });

  contractCase('rate-limited', 'rate limit: past the per-minute creates of one requester, `rate-limited`; the next minute is open again', async () => {
    const { store, ports } = setup();
    let n = 0;
    for (;; n++) {
      const r = await store.create(request({ payloadHash: n.toString(16).padStart(64, '0') }));
      if (!r.ok) { assert.equal(r.reason, 'rate-limited'); break; }
      assert.equal((await store.cancel(r.record.id, { kind: 'requester', requester: TERMINAL })).ok, true);
      assert.ok(n < 100, 'a limit exists');
    }
    assert.ok(n >= 1, 'at least one create per minute');
    ports.clock.advance(60_000);
    assert.equal((await store.create(request({ payloadHash: HASH2 }))).ok, true);
  });

  contractCase('blocked', 'blocked apps: a blocked app\'s requests are `blocked`, also through a user; unblocking lifts it', async () => {
    const { store, admin } = setup();
    assert.ok(admin, 'the store offers the block list');
    await admin.block(TERMINAL.appId, 'owner');
    assert.deepEqual(await store.create(request()), refused('blocked'));
    assert.deepEqual(await store.create(request({ requester: { kind: 'user', userId: 'default', through: { appId: TERMINAL.appId } } })), refused('blocked'));
    assert.equal((await store.create(request({ requester: OTHER }))).ok, true);
    await admin.unblock(TERMINAL.appId);
    assert.equal((await store.create(request())).ok, true);
  });

  contractCase('single-use-race', 'single use under a race: of two concurrent consumers exactly one wins', async () => {
    const { store } = setup();
    const { record } = await store.create(request());
    await store.approve(record.id, OWNER);
    const results = await Promise.all([store.consume(record.id, claim()), store.consume(record.id, claim())]);
    assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
    assert.equal(results.find((r) => !r.ok).reason, 'wrong-state');
    const other = await store.create(request({ requester: OTHER }));
    const decisions = await Promise.all([store.approve(other.record.id, OWNER), store.deny(other.record.id, OWNER)]);
    assert.deepEqual(decisions.map((r) => r.ok).sort(), [false, true], 'approve and deny race: one decision');
  });

  contractCase('queue', 'listPending: oldest first, held ones included, decided and expired ones gone', async () => {
    const { store, ports } = setup();
    const a = await store.create(request({ requester: OTHER, action: 'admin.read', class: 'deferrable' }));
    ports.clock.advance(10);
    const b = await store.create(request());
    ports.clock.advance(10);
    const c = await store.create(request({ requester: { kind: 'apiKey', keyId: 'k1', name: 'ci' } }));
    await store.hold(a.record.id, OWNER);
    await store.deny(c.record.id, OWNER);
    assert.deepEqual((await store.listPending()).map((r) => r.id), [a.record.id, b.record.id]);
    ports.clock.advance(APPROVAL_TTL);
    assert.deepEqual((await store.listPending()).map((r) => r.id), [a.record.id], 'b expired; a is held');
  });

  contractCase('ownership', 'state ownership: writes only its own keys, leaves foreign keys alone; the state lives in the port, not the object', async () => {
    const { store, ports } = setup();
    ports.kv.seed((s) => { s.set('approvalx', 'foreign'); s.set('other:key', 'foreign'); });
    const { record } = await store.create(request());
    await store.approve(record.id, OWNER);
    await store.deny((await store.create(request({ requester: OTHER }))).record.id, OWNER);
    assert.deepEqual(keysOutside(ports.kv, OWN_PREFIXES), []);
    assert.equal(ports.kv.peek.get('approvalx'), 'foreign');
    assert.equal(ports.kv.peek.get('other:key'), 'foreign');
    const second = factory(ports).store;
    assert.deepEqual(await second.get(record.id), await store.get(record.id), 'a second store over the same port sees the same record');
    assert.equal((await second.consume(record.id, claim())).ok, true);
    assert.deepEqual(await store.consume(record.id, claim()), refused('wrong-state'), 'and the first sees it used');
  });

  contractCase('no-credential', 'records carry no credential: the requester\'s binding and the payload hash only', async () => {
    const { store } = setup();
    const { record } = await store.create(request({ payload: { name: 'GITHUB_TOKEN', app: 'com.example.term' } }));
    const text = JSON.stringify(record);
    for (const k of ['token', 'cookie', 'password', 'secret', 'sessionId']) assert.ok(!new RegExp(`"${k}"`, 'i').test(text), k);
  });

  guard.finish();
}
