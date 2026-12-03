// A launch that starts nothing says why, and leaves no window behind.
//
//   lib/launchFlow.ts            start → activity: a window only after a
//                                successful start; never on a failed instance
//   lib/startRefusal.ts          the refusal body (409 + code, the fix) and its toast
//
//   cd packages/shell && npx tsx --test test/launch-refusal.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { launchActivity, reusableInstance, canHostActivity, errorOf } = await import('../src/lib/launchFlow.ts');
const { startRefusal, refusalNotice, notifyRefusal } = await import('../src/lib/startRefusal.ts');

type Io = Parameters<typeof launchActivity<{ path: string }>>[1];
function io(over: Partial<Io> & { list?: Array<{ instanceId: string; state: string; inPool?: boolean }> } = {}) {
  const calls: string[] = [];
  const base: Io = {
    instances: async () => { calls.push('instances'); return over.list ?? []; },
    start: async () => { calls.push('start'); return { ok: true, instanceId: 'app-2', state: 'resumed' }; },
    openActivity: async (id) => { calls.push(`open:${id}`); return { ok: true, activityId: `${id}#a1`, activity: { path: '/' } }; },
  };
  return { calls, io: { ...base, ...over } };
}

test('[launch] a refused start opens no activity and reports the kernel\'s code and reason', async () => {
  const { calls, io: x } = io({
    start: async () => ({ ok: false, status: 409, code: 'host-account-not-approved', message: 'Editor needs owner approval' }),
  });
  const r = await launchActivity(false, x);
  assert.deepEqual(r, { ok: false, stage: 'start', status: 409, code: 'host-account-not-approved', message: 'Editor needs owner approval' });
  assert.deepEqual(calls, ['instances'], 'nothing after the refused start: no activity');
});

test('[launch] an instance whose start failed (error) or that is going away is never reused: the app is started', async () => {
  for (const state of ['error', 'destroying', 'destroyed']) assert.equal(canHostActivity(state), false, state);
  for (const state of ['creating', 'starting', 'resumed', 'paused']) assert.equal(canHostActivity(state), true, state);
  assert.equal(reusableInstance([{ instanceId: 'a-1', state: 'error' }, { instanceId: 'a-2', state: 'resumed', inPool: true }]), null);
  assert.equal(reusableInstance([{ instanceId: 'a-1', state: 'error' }, { instanceId: 'a-3', state: 'resumed' }])?.instanceId, 'a-3');

  const { calls, io: x } = io({ list: [{ instanceId: 'app-1', state: 'error' }] });
  const r = await launchActivity(false, x);
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ['instances', 'start', 'open:app-2']);
});

test('[launch] a live instance is reused; one that failed meanwhile (instance-not-running) is replaced by one start', async () => {
  const reuse = io({ list: [{ instanceId: 'app-1', state: 'resumed' }] });
  const r = await launchActivity(false, reuse.io);
  assert.equal(r.ok && r.instanceId, 'app-1');
  assert.deepEqual(reuse.calls, ['instances', 'open:app-1']);

  const raced = io({
    list: [{ instanceId: 'app-1', state: 'resumed' }],
    openActivity: async (id) => {
      raced.calls.push(`open:${id}`);
      return id === 'app-1' ? { ok: false, status: 409, code: 'instance-not-running', message: 'app-1 is error' } : { ok: true, activityId: `${id}#a1`, activity: { path: '/' } };
    },
  });
  const r2 = await launchActivity(false, raced.io);
  assert.equal(r2.ok && r2.activityId, 'app-2#a1');
  assert.deepEqual(raced.calls, ['instances', 'open:app-1', 'start', 'open:app-2']);

  // A fresh instance that can't host it is not retried in a loop.
  const fresh = io({ openActivity: async () => ({ ok: false, status: 409, code: 'instance-not-running', message: 'gone' }) });
  const r3 = await launchActivity(true, fresh.io);
  assert.deepEqual(r3, { ok: false, stage: 'activity', status: 409, code: 'instance-not-running', message: 'gone' });
  assert.deepEqual(fresh.calls, ['start'], 'new-instance launches never list');
});

test('[launch] errorOf reads the structured body and the old {error: message} form', async () => {
  const res = (status: number, text: string) => ({ status, text: async () => text });
  assert.deepEqual(await errorOf(res(409, JSON.stringify({ error: 'host-account-not-approved', message: 'needs approval' }))),
    { status: 409, code: 'host-account-not-approved', message: 'needs approval' });
  assert.deepEqual(await errorOf(res(500, JSON.stringify({ error: 'Error: boom happened' }))), { status: 500, message: 'Error: boom happened' });
  assert.deepEqual(await errorOf(res(502, 'Bad Gateway')), { status: 502, message: 'Bad Gateway' });
});

test('[start refusal] host-account not approved: 409, needs-approval, the owner\'s fix in the message and the toast', () => {
  const err = Object.assign(new Error('native.editor: runtime native runs every workload as its host account (no app identity): not approved'), {
    code: 'host-account-not-approved', reason: 'not-approved',
  });
  const r = startRefusal({ id: 'native.editor', name: 'Editor' }, err);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'host-account-not-approved');
  assert.equal(r.body.category, 'needs-approval');
  assert.equal(r.body.hint, 'aura admin apps host-account native.editor');
  assert.match(r.body.message, /^Editor needs owner approval: it would run as .*without its own app identity\. Approve with `aura admin apps host-account native\.editor`\.$/);
  const n = refusalNotice(r);
  assert.deepEqual(n, { type: 'simple', title: 'Editor needs owner approval', text: r.body.message }, 'the fix is not repeated');
  // Not declared / root-approved: no approval helps; the kernel's sentence.
  const nd = startRefusal({ id: 'native.editor', name: 'Editor' }, Object.assign(new Error('not declared'), { code: 'host-account-not-approved', reason: 'not-declared' }));
  assert.deepEqual([nd.status, nd.body.category, nd.body.message, nd.title], [409, 'not-grantable', 'not declared', 'Editor can\'t start']);
});

test('[start refusal] every other refusal: a coded one is 409 with its code, an uncoded failure 500 start-failed; never a stack or "Error:"', () => {
  const root = startRefusal({ id: 'x.app', name: 'X' }, Object.assign(new Error('x.app: root not approved'), { code: 'root-execution-not-approved' }));
  assert.deepEqual([root.status, root.body.error, root.body.category, root.title], [409, 'root-execution-not-approved', 'needs-approval', 'X needs owner approval']);
  const coded = startRefusal({ id: 'x.app' }, Object.assign(new Error('runtime remote is unavailable'), { code: 'runtime-unavailable', category: 'runtime-unavailable' }));
  assert.deepEqual([coded.status, coded.body.error, coded.body.category, coded.title], [409, 'runtime-unavailable', 'runtime-unavailable', 'x.app can\'t start']);
  const plain = startRefusal({ id: 'x.app', name: 'X' }, new Error('App x.app is disabled. Enable it from Settings'));
  assert.deepEqual(plain, { status: 500, title: 'X could not start', body: { error: 'start-failed', target: 'x.app', message: 'App x.app is disabled. Enable it from Settings' } });
  assert.equal(startRefusal({ id: 'x.app' }, 'Error: odd').body.message, 'odd');
  // A code that isn't a code (spaces, upper case) is not passed on as one.
  assert.equal(startRefusal({ id: 'x.app' }, Object.assign(new Error('m'), { code: 'Bad Code' })).body.error, 'start-failed');
});

test('[start refusal] the toast is sent; a failing notification service never fails the answer', async () => {
  const sent: unknown[] = [];
  const r = startRefusal({ id: 'x.app', name: 'X' }, new Error('boom'));
  await notifyRefusal(r, async (n) => { sent.push(n); });
  assert.deepEqual(sent, [{ type: 'simple', title: 'X could not start', text: 'boom' }]);
  await notifyRefusal(r, async () => { throw new Error('notifications down'); });
});
