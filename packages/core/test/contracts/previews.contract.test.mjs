// The previews contract suite (Phase 8 D3, D97; core/src/previews/types.ts
// `PreviewService`) against the built-in service (`createPreviewService`), over
// fakes of its ports (lifecycle, activities, catalog) and a temp data dir: no
// AppManager, no runtime, no Valkey. The cases call `test()` here, so the runner
// attributes them to this file.
//
// Errors: a plain Error for an unknown app (`App not found`) and for an instance
// that is not a preview (messages as before the move). State: the idle clock per
// preview, in memory; the preview marker is set by the lifecycle's spawn. A
// preview never installs and never touches the running app's data (Track P).
// Run via: node tools/run-tests.mjs --only=core

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPlain, failure, isolationGuard } from './harness.mjs';
import { PREVIEW_IDLE_MS, createPreviewService } from '../../dist/previews/index.js';

const guard = isolationGuard('previews');
const label = '[previews contract]';
const APP = 'io.shop.app';
const ROOT = mkdtempSync(join(tmpdir(), 'aura-previews-contract-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

function setup({ stopFails = false, stopLeaves = false } = {}) {
  const appData = join(ROOT, String(n++), 'apps', APP);
  const instances = new Map([[APP, { instanceId: APP, appId: APP, state: 'resumed', owner: 'default' }]]);
  const activities = [];
  const calls = [];
  let seq = 0;
  const lifecycle = {
    getInstance: (id) => instances.get(id),
    getInstancesByApp: (appId) => [...instances.values()].filter((i) => i.appId === appId),
    getAllInstances: () => [...instances.values()],
    instanceHome: () => null,
    async spawnPreview(appId, opts) {
      calls.push(['spawnPreview', appId, opts]);
      const id = `${appId}-${++seq}`;
      instances.set(id, { instanceId: id, appId, state: 'resumed', owner: opts.owner, preview: { workspace: opts.workspace, startedAt: 'now' } });
      mkdirSync(join(appData, id), { recursive: true });
      return id;
    },
    async claimHostSlot(appId, id) { calls.push(['claimHostSlot', appId, id]); },
    async stop(id) {
      calls.push(['stop', id]);
      if (stopFails) throw new Error('runtime gone');
      if (!stopLeaves) instances.delete(id);
    },
    forceKill(id) { calls.push(['forceKill', id]); instances.delete(id); },
  };
  const svc = createPreviewService({
    lifecycle,
    activities: { getActivitiesByInstance: (id) => activities.filter((a) => a.parentInstanceId === id) },
    catalog: {
      getManifest: (id) => (id === APP ? { id: APP, name: 'Shop' } : undefined),
      appDataDir: (id) => (id === APP ? appData : null),
    },
  });
  return { svc, calls, instances, activities, appData };
}
const opts = (owner = 'default', workspace = `aura/workspaces/${owner}/inst-1/1`) => ({ appDir: `/w/${owner}`, workspace, owner });

test(`${label} startPreview: an unknown app is refused before anything spawns`, async () => {
  const { svc, calls } = setup();
  assert.match((await failure(() => svc.startPreview('nope', opts()))).message, /App not found: nope/);
  assert.deepEqual(calls, []);
});

test(`${label} startPreview: a preview spawn on the user's data, then its own App Host slot`, async () => {
  const { svc, calls, appData } = setup();
  mkdirSync(join(appData, APP), { recursive: true });
  const id = await svc.startPreview(APP, opts());
  assert.deepEqual(calls, [
    ['spawnPreview', APP, { ...opts(), dataFrom: join(appData, APP) }],
    ['claimHostSlot', APP, id],
  ]);
  assertPlain(calls[0][2], 'the spawn request');
});

test(`${label} startPreview: no data of the user's instance or the singleton: dataFrom is null`, async () => {
  const { svc, calls } = setup();
  await svc.startPreview(APP, opts('bob'));
  assert.equal(calls[0][2].dataFrom, null);
});

test(`${label} startPreview replaces the same user's preview of the app (its data copy goes), not another user's`, async () => {
  const { svc, appData } = setup();
  const first = await svc.startPreview(APP, opts());
  const bob = await svc.startPreview(APP, opts('bob'));
  const second = await svc.startPreview(APP, opts());
  assert.equal(existsSync(join(appData, first)), false, 'the old copy is gone');
  assert.deepEqual(svc.previewsOf(APP, 'default').map((i) => i.instanceId), [second]);
  assert.deepEqual(svc.previewsOf(APP).map((i) => i.instanceId).sort(), [bob, second].sort());
  assert.deepEqual(svc.previewsOf('other'), []);
});

test(`${label} stopPreview: only a preview; its data copy is removed; a failed or incomplete stop is forced`, async () => {
  const s = setup();
  assert.match((await failure(() => s.svc.stopPreview(APP))).message, /is not a preview/, 'the real instance is never stopped as a preview');
  assert.match((await failure(() => s.svc.stopPreview('gone'))).message, /is not a preview/);
  const id = await s.svc.startPreview(APP, opts());
  writeFileSync(join(s.appData, id, 'x'), '1');
  await s.svc.stopPreview(id);
  assert.equal(existsSync(join(s.appData, id)), false);
  assert.ok(s.instances.has(APP), 'the running app is untouched');

  for (const mode of [{ stopFails: true }, { stopLeaves: true }]) {
    const f = setup(mode);
    const p = await f.svc.startPreview(APP, opts());
    await f.svc.stopPreview(p);
    assert.equal(f.instances.has(p), false, `forced (${Object.keys(mode)[0]})`);
    assert.ok(f.calls.some((c) => c[0] === 'forceKill' && c[1] === p));
  }
});

test(`${label} reapIdlePreviews: the idle clock starts at the first pass without a window; a window resets it`, async () => {
  const { svc, activities, instances } = setup();
  const idle = await svc.startPreview(APP, opts());
  const shown = await svc.startPreview(APP, opts('bob'));
  activities.push({ activityId: 'w1', parentInstanceId: shown });
  const t0 = 1_000_000;
  assert.deepEqual(await svc.reapIdlePreviews(t0), []);
  assert.deepEqual(await svc.reapIdlePreviews(t0 + PREVIEW_IDLE_MS - 1), []);
  assert.deepEqual(await svc.reapIdlePreviews(t0 + PREVIEW_IDLE_MS), [idle]);
  assert.ok(instances.has(shown) && instances.has(APP));
  activities.length = 0;
  assert.deepEqual(await svc.reapIdlePreviews(t0 + 10 * PREVIEW_IDLE_MS), [], 'its window just closed: the clock starts now');
  assert.deepEqual(await svc.reapIdlePreviews(t0 + 11 * PREVIEW_IDLE_MS, PREVIEW_IDLE_MS), [shown]);
});

guard.finish();
