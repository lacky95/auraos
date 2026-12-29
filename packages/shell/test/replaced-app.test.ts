// A clone or scaffold that overwrites or hides an app stops its instances first: one that kept running
// would count as the copy (lib/replacedApp.ts). Refused where that would end the caller's own session or
// the System Terminal's.
//
//   node tools/run-tests.mjs --only=shell
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '@aura/core';
import { getNexusManager } from '@aura/core';
import type { OwnerActionDeps } from '../src/lib/approvals/admin.ts';
import type { CallerPrincipal } from '../src/lib/access/identify.ts';
import { stopReplacedApp } from '../src/lib/replacedApp.ts';
import { postClone } from '../src/pages/api/admin/clone-app.ts';
import { postScaffold } from '../src/pages/api/admin/scaffold.ts';
import { liveScaffoldConfigDeps } from '../src/lib/scaffoldConfig.ts';

const APP = 'com.example.notes';
const SOURCE = 'com.example.source';
const TERMINAL = 'com.aura.terminal';
const KEY = '__aura_app_manager__';
const roots: string[] = [];
let root: string;
let calls: string[];
let running: Map<string, string[]>;
let visible: Record<string, string>;
let stopFails: boolean;
let asked: number;

const dir = (scope: string, id: string) => join(root, scope, 'apps', id);
function putApp(scope: string, id: string) {
  mkdirSync(dir(scope, id), { recursive: true });
  writeFileSync(join(dir(scope, id), 'app.manifest.json'), JSON.stringify({ id, name: 'App', version: '1.0.0' }));
  visible[id] = scope;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'replaced-app-'));
  roots.push(root);
  calls = []; running = new Map(); visible = {}; stopFails = false; asked = 0;
  for (const s of ['system', 'global', 'user']) mkdirSync(join(root, s, 'apps'), { recursive: true });
  const landed = (id: string) => (existsSync(dir('user', id)) ? 'after landing' : 'before landing');
  (globalThis as Record<string, unknown>)[KEY] = {
    registry: { getScopeId: (id: string) => visible[id], getById: (id: string) => (visible[id] ? { id, scopeId: visible[id] } : undefined), getAppDir: (id: string) => dir(visible[id]!, id) },
    getScopeDefinitions: () => [['system', 0], ['global', 1], ['user', 2]].map(([id, priority]) => (
      { id, priority, immutable: id === 'system', appsDir: join(root, String(id), 'apps'), dataDir: join(root, String(id)) })),
    getDataDir: () => root,
    getInstancesByApp: (id: string) => (running.get(id) ?? []).map((instanceId) => ({ instanceId, appId: id })),
    stopAll: async (id: string) => {
      calls.push(`stop ${id} ${landed(id)}`);
      if (stopFails) throw new Error('a hook hangs');
      running.delete(id);
    },
    forceKill: (instanceId: string) => {
      calls.push(`kill ${instanceId}`);
      for (const [id, list] of running) running.set(id, list.filter((i) => i !== instanceId));
    },
    markUninstalling: (id: string, on: boolean) => { calls.push(`hold ${id} ${on}`); },
    portExpose: { forgetApp: (id: string) => { calls.push(`ports ${id} ${landed(id)}`); return 1; } },
    reloadScopedApp: (id: string) => { calls.push(`register ${id}`); },
    syncAppHost: async () => null,
  };
});
after(() => {
  delete (globalThis as Record<string, unknown>)[KEY];
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** What moving the overwritten copy to trash does (the Nexus manager over the fake AppManager). */
const setAside = (fn: (id: string, scope: string) => Promise<{ trash: string | null; retained: boolean }>) => {
  (getNexusManager() as unknown as Record<string, unknown>)['setAsideForOverwrite'] = fn;
};
const operator = { kind: 'operator', verification: 'verified' } as CallerPrincipal;
const instance = (appId: string) => ({ kind: 'instance', appId, instanceId: `${appId}-1`, verification: 'verified' }) as CallerPrincipal;
const owner = (caller: CallerPrincipal) => (): OwnerActionDeps => ({
  // Only an operator goes ahead here; for anyone else reaching the approval service is itself the finding.
  get approvals(): never { asked++; throw new Error('the owner was asked'); },
  authenticate: async () => caller,
  shellOwner: async () => ({ error: 'no', status: 403 }),
});
const ctx = (path: string, body: unknown) => ({ request: new Request(`http://shell${path}`, { method: 'POST', body: JSON.stringify(body) }) }) as never;
type Post = (id: string, caller: CallerPrincipal, over?: Record<string, unknown>) => Promise<{ status: number; body: any }>;
const read = async (r: Response) => ({ status: r.status, body: await r.json() });
const clone: Post = async (id, caller, over = {}) => read(await postClone(ctx('/api/admin/clone-app', { sourceAppId: SOURCE, targetAppId: id, ...over }), owner(caller)));
const scaffold: Post = async (id, caller, over = {}) => read(await postScaffold(ctx('/api/admin/scaffold', {
  appId: id, scope: 'user', files: [{ relPath: 'app.manifest.json', content: JSON.stringify({ id, name: 'App', version: '0.1.0' }) }], ...over,
}), liveScaffoldConfigDeps, owner(caller)));

for (const [name, post] of [['clone', clone], ['scaffold', scaffold]] as const) {
  test(`${name}: an app the copy hides is stopped before the copy lands, held until it is registered, its saved ports ended`, async () => {
    putApp('global', SOURCE);
    putApp('global', APP);
    running.set(APP, [`${APP}-1`]);
    const r = await post(APP, operator);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(calls, [`hold ${APP} true`, `stop ${APP} before landing`, `ports ${APP} after landing`, `register ${APP}`, `hold ${APP} false`]);
    assert.ok(existsSync(join(dir('user', APP), 'app.manifest.json')));
    assert.ok(existsSync(join(dir('global', APP), 'app.manifest.json')), 'the hidden app stays installed');
    assert.ok(r.body.warnings.some((w: string) => /1 saved port exposure/.test(w)));
  });

  test(`${name}: a new id, and a copy that a higher scope still hides, stop nothing`, async () => {
    putApp('global', SOURCE);
    assert.equal((await post('com.example.fresh', operator)).status, 200);
    putApp('user', APP);
    running.set(APP, [`${APP}-1`]);
    assert.equal((await post(APP, operator, { scope: 'global' })).status, 200);
    assert.ok(existsSync(dir('global', APP)));
    assert.deepEqual(calls.filter((c) => !c.startsWith('register')), []);
    assert.deepEqual(running.get(APP), [`${APP}-1`]);
  });

  test(`${name}: from inside the app it would stop: refused before anything is asked, stopped or written`, async () => {
    putApp('global', SOURCE);
    putApp('global', APP);
    running.set(APP, [`${APP}-1`]);
    const hidden = await post(APP, instance(APP));
    assert.deepEqual([hidden.status, hidden.body.error], [409, 'replaces-caller']);
    assert.match(hidden.body.message, /runs inside com\.example\.notes/);
    assert.equal(existsSync(dir('user', APP)), false);
    // The same for an overwrite.
    putApp('user', APP);
    const forced = await post(APP, instance(APP), { force: true });
    assert.deepEqual([forced.status, forced.body.error], [409, 'replaces-caller']);
    assert.deepEqual([calls, asked], [[], 0]);
  });

  test(`${name}: the running System Terminal is never stopped, whoever asks`, async () => {
    putApp('global', SOURCE);
    putApp('system', TERMINAL);
    running.set(TERMINAL, [`${TERMINAL}-1`]);
    for (const caller of [instance(TERMINAL), operator]) {
      const r = await post(TERMINAL, caller);
      assert.deepEqual([r.status, r.body.error], [409, 'replaces-system-terminal']);
    }
    assert.deepEqual([calls, asked], [[], 0]);
    assert.equal(existsSync(dir('user', TERMINAL)), false);
  });
}

for (const [name, post] of [['clone', clone], ['scaffold', scaffold]] as const) {
  test(`${name}: overwriting a copy that a higher scope hides leaves the running copy and its ports alone`, async () => {
    putApp('global', SOURCE);
    putApp('global', APP);
    putApp('user', APP);
    running.set(APP, [`${APP}-1`]);
    setAside(async (_id, scope) => { rmSync(dir(scope, APP), { recursive: true, force: true }); return { trash: '/trash/notes', retained: false }; });
    const r = await post(APP, operator, { scope: 'global', force: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(calls.filter((c) => !c.startsWith('register')), []);
    assert.deepEqual(running.get(APP), [`${APP}-1`]);
  });
}

test('clone: a dry run stops nothing and says the real run is refused', async () => {
  putApp('global', SOURCE);
  putApp('global', APP);
  running.set(APP, [`${APP}-1`]);
  const r = await clone(APP, instance(APP), { dryRun: true });
  assert.equal(r.status, 200);
  assert.ok(r.body.warnings.some((w: string) => /the real run is refused: This command runs inside/.test(w)));
  assert.deepEqual(calls, []);
});

test('an instance whose stop fails is killed; one that is still there stops the copy from landing', async () => {
  putApp('global', SOURCE);
  putApp('global', APP);
  running.set(APP, [`${APP}-1`, `${APP}-2`]);
  stopFails = true;
  const mgr = (globalThis as Record<string, any>)[KEY];
  const { notes, stopped } = await stopReplacedApp(mgr, APP);
  assert.equal(stopped, true);
  assert.deepEqual(calls.filter((c) => c.startsWith('kill')), [`kill ${APP}-1`, `kill ${APP}-2`]);
  assert.match(notes[0]!, /a hook hangs/);
  running.set(APP, [`${APP}-3`]);
  mgr.forceKill = () => {};
  for (const post of [clone, scaffold]) {
    calls.length = 0;
    const r = await post(APP, operator);
    assert.deepEqual([r.status, r.body.error], [500, 'stop-failed']);
    assert.equal(existsSync(dir('user', APP)), false, 'nothing landed');
    assert.match(r.body.message, /To start it again: aura start app com\.example\.notes\./);
    assert.equal(calls.at(-1), `hold ${APP} false`, 'the hold ends with the request');
  }
  // Who asked is not known as the owner here: the text of an engine error names no container, path or secret.
  mgr.forceKill = () => { throw new Error('docker rm aura-1234abcd-notes failed at /data/scopes/x: DB_PASSWORD=hunter2'); };
  for (const post of [clone, scaffold]) {
    const r = await post(APP, operator);
    assert.deepEqual([r.status, r.body.error], [500, 'stop-failed']);
    assert.doesNotMatch(r.body.message, /aura-1234abcd|\/data\/|hunter2/);
    assert.match(r.body.message, /docker rm .*nothing was written\..*aura start app com\.example\.notes\./);
  }
});

for (const [name, post] of [['clone', clone], ['scaffold', scaffold]] as const) {
  test(`${name}: a failure after the stop says that the app is down and how to start it; its ports stay`, async () => {
    putApp('global', SOURCE);
    putApp('user', APP);
    running.set(APP, [`${APP}-1`]);
    setAside(async () => { throw new Error('kv down'); });
    const aside = await post(APP, operator, { force: true });
    assert.deepEqual([aside.status, aside.body.error], [500, 'overwrite-failed']);
    assert.match(aside.body.message, /kv down; nothing was written\. com\.example\.notes was stopped\. To start it again: aura start app com\.example\.notes\.$/);

    // The old copy is in the trash and the new one can't land: a file lies in its place.
    running.set(APP, [`${APP}-1`]);
    setAside(async () => {
      rmSync(dir('user', APP), { recursive: true, force: true });
      writeFileSync(dir('user', APP), '');
      return { trash: '/trash/notes', retained: false };
    });
    const land = await post(APP, operator, { force: true });
    assert.deepEqual([land.status, land.body.error], [500, name === 'clone' ? 'land-failed' : 'write-failed']);
    assert.match(land.body.message, /com\.example\.notes was stopped\. To start it again: .*move \/trash\/notes back .*, then aura start app com\.example\.notes\.$/);
    assert.deepEqual(calls.filter((c) => c.startsWith('ports')), [], 'no copy landed: the saved ports are kept');

    // The settings overlay refuses the landing (the scope's apps can't be read): the same note.
    rmSync(dir('user', APP), { force: true });
    putApp('user', APP);
    running.set(APP, [`${APP}-1`]);
    const overlays = join(core.releasePaths.layout(root).overlayApps, 'user');
    mkdirSync(overlays, { recursive: true });
    writeFileSync(join(overlays, `${APP}.json`), JSON.stringify({ v: 1, permissions: { add: [], remove: ['apps.port'] } }));
    setAside(async () => { rmSync(join(root, 'user', 'apps'), { recursive: true, force: true }); return { trash: '/trash/notes', retained: false }; });
    const refused = await post(APP, operator, { force: true });
    rmSync(overlays, { recursive: true, force: true });
    mkdirSync(join(root, 'user', 'apps'), { recursive: true });
    assert.deepEqual([refused.status, refused.body.error], [500, name === 'clone' ? 'land-failed' : 'write-failed']);
    assert.match(refused.body.message, /cannot tell whether the user scope holds.*com\.example\.notes was stopped\. To start it again: .*move \/trash\/notes back .*, then aura start app/);

    // Nothing ran: nothing to start again.
    rmSync(dir('user', APP), { force: true });
    putApp('user', APP);
    setAside(async () => { throw new Error('kv down'); });
    assert.doesNotMatch((await post(APP, operator, { force: true })).body.message, /was stopped|start app/);
  });
}
