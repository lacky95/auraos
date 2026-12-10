// POST /api/instances/<id>/activities with `presents: 'existing-window'`: the
// desktop opens an activity for a window the instance already has (a native
// app's own second window, ANDI `window-opened`). The route hands `presents`
// to AppManager.openActivity (which forwards it as the onActivityCreate
// body's `presents`, so a runtime starts nothing for it); it is never mistaken
// for the legacy data bag, and an unknown value is ignored.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { POST } from '../src/pages/api/instances/[instanceId]/activities.ts';

const APP = 'native.org.x.browser';
const INST = `${APP}-1`;
let calls: Array<{ instanceId: string; data: unknown; opts: Record<string, unknown> }>;

const g = globalThis as Record<string | symbol, unknown>;
g.__aura_app_manager__ = {
  getInstance: (id: string) => (id === INST ? { instanceId: INST, appId: APP } : undefined),
  getManifest: (id: string) => (id === APP ? { id: APP, componentType: 'activity', activityMode: 'multi' } : undefined),
  openActivity: async (instanceId: string, data: unknown, opts: Record<string, unknown>) => {
    calls.push({ instanceId, data, opts });
    return { activityId: `${INST}#a${calls.length}`, path: '/' };
  },
};

beforeEach(() => { calls = []; });

const post = (body: unknown) => POST({
  params: { instanceId: INST },
  request: new Request(`http://desk.test/api/instances/${INST}/activities`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
} as never);

test('presents: existing-window reaches openActivity; no data bag is made of it', async () => {
  const r = await post({ presents: 'existing-window' });
  assert.equal(r.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.opts.presents, 'existing-window');
  assert.equal(calls[0]!.data, undefined, 'the control field is not the app\'s data');
});

test('presents with explicit data: both, separately', async () => {
  await post({ presents: 'existing-window', data: { a: 1 } });
  assert.equal(calls[0]!.opts.presents, 'existing-window');
  assert.deepEqual(calls[0]!.data, { a: 1 });
});

test('an ordinary open (legacy data bag, unknown presents) has no presents', async () => {
  await post({ q: 'x' });
  await post({ presents: 'something-else' });
  assert.equal(calls[0]!.opts.presents, undefined);
  assert.deepEqual(calls[0]!.data, { q: 'x' });
  assert.equal(calls[1]!.opts.presents, undefined, 'unknown values are ignored');
});
