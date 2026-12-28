// The layout is decided by where the shell runs, not by the release pointer. After Developer -> Normal and
// `docker compose up -d` in the checkout, pointer.json still names a release: every release route, system patches and a
// second conversion refuse there with the next step, before anybody is asked and without a restart. The same data
// volume under a shell that runs from the release (the Normal layout) works as before. The LIVE dependencies decide here.
//
//   node tools/run-tests.mjs --only=shell
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallerPrincipal } from '../src/lib/access/identify.ts';
import type { ReleaseAdminDeps } from '../src/lib/release/releaseAdmin.ts';
import type { SystemPatchDeps } from '../src/lib/systemPatches.ts';

const ROOT = new URL('../../../', import.meta.url).pathname;
const data = mkdtempSync(join(tmpdir(), 'aura-way-back-'));
process.env['AURA_DATA_DIR'] = data;
const R = await import('../src/lib/release/releaseAdmin.ts');
const U = await import('../src/lib/release/releaseUpdate.ts');
const { availability } = await import('../src/lib/systemPatches.ts');
const A = await import(join(ROOT, 'os/release/activate.mjs')) as import('../src/lib/release/releaseAdmin.ts').ActivationModule;

const ID = 'main-aaaaaaaaaaaa-11111111';
const HEAD = 'h'.repeat(40);
const releaseDir = join(data, 'releases', ID);
const pointer = join(data, 'aura/release/pointer.json');
const checkout = join(data, 'checkout');
const workspace = join(data, 'workspace');
mkdirSync(releaseDir, { recursive: true });
mkdirSync(join(data, 'aura/release'), { recursive: true });
mkdirSync(checkout);
writeFileSync(join(releaseDir, '.complete'), 'x\n');
writeFileSync(join(releaseDir, 'release.json'), JSON.stringify({ v: 1, id: ID, version: '0.1.0', commit: 'c'.repeat(40), channel: 'signed', provenance: 'upstream-signed', composition: 'desktop' }));
// The release layout as os/release-entry.sh makes it: the workspace is a link to releases/<id>.
symlinkSync(releaseDir, workspace);
const before = process.env['AURA_WORKSPACE_DIR'];
after(() => {
  if (before === undefined) delete process.env['AURA_WORKSPACE_DIR']; else process.env['AURA_WORKSPACE_DIR'] = before;
  rmSync(data, { recursive: true, force: true });
});
beforeEach(() => {
  writeFileSync(pointer, JSON.stringify({ v: 1, current: ID, previous: null, switchedAt: 'x', jobId: '2026-11-27T12-00-00-000Z' }));
  writeFileSync(join(data, 'aura/release/source.json'), JSON.stringify({ url: 'https://git.example.invalid/x.git', channel: 'signed' }));
});

const ctx = { request: new Request('http://shell/api/admin/release/x', { method: 'POST' }), cookies: {} as never };
const owner = { kind: 'user', userId: 'default', role: 'owner', verification: 'verified' } as unknown as CallerPrincipal;

/** The live dependencies, with what would ask, build or restart replaced by a record of the call. */
function live(from: string): { deps: ReleaseAdminDeps; calls: string[] } {
  process.env['AURA_WORKSPACE_DIR'] = from;
  const calls: string[] = [];
  return { calls, deps: {
    ...R.liveReleaseDeps(),
    developerMode: () => false,
    activation: async () => A,
    channel: async () => 'signed',
    recordAudit: undefined,
    authenticate: async () => owner,
    updater: () => ({ isRunning: () => false, readJob: () => null }) as never,
    ownerAction: async () => { calls.push('asked'); return new Response('{}', { status: 202 }); },
    audit: async () => undefined,
    plannedRestart: async () => { calls.push('restart'); return { ok: false, error: 'not here' }; },
    releaseLines: async () => { calls.push('lines'); return { ok: false, code: 'no-lines', message: 'none' }; },
    buildInfra: async () => null,
    convertSource: () => ({ ok: true, head: HEAD }),
  } };
}
const NEXT_STEP = /runs from its checkout again.*Turn Developer Mode on \(Settings → System, or on the host: docker exec -it .* aura mode developer\), then update in Settings → About\.$/;
const routes = (deps: ReleaseAdminDeps): Array<[string, () => Promise<Response>]> => [
  ['build', () => R.postBuild(ctx, deps, {})],
  ['activate', () => R.postActivate(ctx, deps, { releaseId: ID })],
  ['rollback', () => R.postRollback(ctx, deps, {})],
  ['rollback --restore-data', () => R.postRollback(ctx, deps, { restoreData: true })],
  ['update', () => U.postUpdate(ctx, deps, {})],
  ['update --line', () => U.postUpdate(ctx, deps, { line: 'rc10' })],
  ['update --list', () => U.getLines(ctx, deps)],
];

test('back on the checkout: every release route refuses with the next step, asks nobody and restarts nothing', async () => {
  const { deps, calls } = live(checkout);
  assert.equal(deps.trustedTree(), null, 'a leftover pointer is no running release');
  for (const [name, run] of routes(deps)) {
    const r = await run();
    const b = await r.json() as { error: string; message: string };
    assert.deepEqual([r.status, b.error], [409, 'no-release'], name);
    assert.match(b.message, NEXT_STEP, name);
  }
  assert.equal((await R.releaseActivator(deps).activate({ releaseId: ID, endsSessions: [], when: 'now' })).ok, false);
  assert.deepEqual(calls, []);
});

test('the Normal layout with the same data: the release is the trusted side and the routes go on as before', async () => {
  const { deps, calls } = live(workspace);
  assert.equal(deps.trustedTree(), releaseDir);
  assert.equal(deps.leftRelease!(), false);
  for (const [name, run] of routes(deps)) assert.doesNotMatch(await (await run()).text(), /no-release|runs from its checkout/, name);
  assert.deepEqual(calls, ['asked', 'lines', 'lines', 'lines'], 'the build asks the owner, the updates and the list ask the source');
  const converted = await R.postConvert(ctx, deps, { clean: true, head: HEAD }, 'desktop');
  assert.equal((await converted.json() as { error: string }).error, 'already-normal');
});

test('status: back on the checkout it names the next step and no running release; the Normal layout shows its release', async () => {
  const s = await (await R.getStatus(live(checkout).deps)).json() as Record<string, unknown>;
  assert.match(String(s['message']), NEXT_STEP);
  assert.deepEqual([s['mode'], 'pointer' in s, 'current' in s], ['normal', false, false]);
  assert.equal((s['releases'] as unknown[]).length, 1, 'what is on disk stays listed');
  const n = await (await R.getStatus(live(workspace).deps)).json() as { message?: string; pointer: { current: string } };
  assert.deepEqual([n.message, n.pointer.current], [undefined, ID]);
});

test('a second conversion is refused before the password, a dirty tree or not; without a pointer the first one is asked', async () => {
  const { deps, calls } = live(checkout);
  for (const clean of [true, false]) {
    const r = await R.postConvert(ctx, deps, { clean, head: HEAD }, 'desktop');
    const b = await r.json() as { error: string; message: string };
    assert.deepEqual([r.status, b.error], [409, 'convert-refused']);
    assert.match(b.message, /can not convert a second time\. Keep running AuraOS from the checkout: .*aura mode developer.*Settings → About updates it\.$/);
  }
  assert.deepEqual(calls, []);
  rmSync(pointer);
  const plain = live(checkout);
  assert.equal((await R.postConvert(ctx, plain.deps, { clean: true, head: HEAD }, 'desktop')).status, 202, "the owner's approval is pending");
  assert.deepEqual(plain.calls, ['asked']);
});

test('system patches: refused back on the checkout with the next step, available in the Normal layout', () => {
  const deps = (auraRoot: string): SystemPatchDeps => ({ dataDir: data, auraRoot, mode: () => 'normal' }) as unknown as SystemPatchDeps;
  const back = availability(deps(checkout));
  assert.ok(!back.ok);
  assert.deepEqual([back.status, back.error], [409, 'no-release']);
  assert.match(back.message, NEXT_STEP);
  const normal = availability(deps(workspace));
  assert.equal(normal.ok && normal.release.id, ID);
});
