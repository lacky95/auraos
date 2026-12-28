// Phase 6 stream U: the release write gate (lib/release/writeGate.ts) and the
// release routes (lib/release/releaseAdmin.ts) with fake dependencies over the
// real os/release/activate.mjs and a temp data root.
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallerPrincipal } from '../src/lib/access/identify.ts';
import { isHeldWrite, resetWriteGate, writeGate, RELEASE_VERIFYING } from '../src/lib/release/writeGate.ts';
import {
  postAcceptWrites, postActivate, postConvert, postRollback, releaseActivator, getStatus, reportReleaseJobs,
  type ActivationModule, type ReleaseAdminDeps,
} from '../src/lib/release/releaseAdmin.ts';
import type { AdminRequest, OwnerActor } from '../src/lib/approvals/admin.ts';

const ROOT = new URL('../../../', import.meta.url).pathname;
/** The activation module, plus the two writers these tests set up state with. */
type ActivationForTests = ActivationModule & {
  snapshot(dataRoot: string, o: { from: string; to: string; jobId: string }): { id: string };
  holdWrites(dataRoot: string, o: { jobId: string; from: string; to: string }): unknown;
};
const A = await import(join(ROOT, 'os/release/activate.mjs')) as ActivationForTests;
const V = await import(join(ROOT, 'os/release-verify.mjs')) as { gitTreeOfDir(d: string, o: unknown): string };
const JOB = '2026-11-27T12-00-00-000Z';
const AID = 'main-aaaaaaaaaaaa-11111111';
const BID = 'main-bbbbbbbbbbbb-22222222';

// ── the write gate ──────────────────────────────────────────────────────────

test('write gate: mutating calls answer 503 release-verifying while held; reads, login, approvals and the release routes pass', async () => {
  for (const [m, p] of [['GET', '/api/kv/os/x'], ['POST', '/api/auth/login'], ['POST', '/api/approvals/apr_1/decide'], ['POST', '/api/admin/release/accept-writes'], ['POST', '/api/os/clients']] as const) {
    assert.equal(isHeldWrite(m, p), false, `${m} ${p}`);
  }
  for (const [m, p] of [['PUT', '/api/kv/app/x'], ['POST', '/api/apps/x/start'], ['DELETE', '/api/notifications/1'], ['PATCH', '/api/os/theme']] as const) {
    assert.equal(isHeldWrite(m, p), true, `${m} ${p}`);
  }
  let accepting = false;
  let marker = true;
  let t = 0;
  const deps = {
    system: () => ({ status: () => ({ acceptingWrites: accepting }) as never, acceptWrites: () => { accepting = true; } }),
    markerExists: () => marker,
    now: () => t,
  };
  resetWriteGate();
  const r = writeGate('PUT', '/api/kv/app/x', deps);
  assert.equal(r?.status, 503);
  assert.equal((await r!.json() as { error: string }).error, RELEASE_VERIFYING);
  assert.equal(writeGate('GET', '/api/kv/app/x', deps), null);
  // The marker removed (the accept-writes route, or the updater's fallback): the gate opens and tells the kernel.
  marker = false;
  t += 5_000;
  assert.equal(writeGate('PUT', '/api/kv/app/x', deps), null);
  assert.equal(accepting, true);
  assert.equal(writeGate('PUT', '/api/kv/app/x', { ...deps, system: () => null }), null, 'no kernel (tests, early boot): no gate');
});

// ── the routes ──────────────────────────────────────────────────────────────

function putRelease(data: string, id: string, record: Record<string, unknown> = {}): void {
  const dir = join(data, 'releases', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), `{"id":"${id}"}\n`);
  const treeDigest = `sha256:${V.gitTreeOfDir(dir, { algo: 'sha256', skip: ['release.json', '.complete'] })}`;
  writeFileSync(join(dir, 'release.json'), JSON.stringify({
    v: 1, id, version: null, commit: 'c'.repeat(40), gitTree: 't'.repeat(40), channel: 'main', maturity: null,
    meta: { signed: false, metaDigest: null, securityUpdate: false }, provenance: 'upstream-unsigned',
    series: { digest: 'sha256:0', base: null, order: [] }, composition: 'desktop', components: { source: [] },
    images: { shell: 'aura-shell:x' }, auraContract: 1, infraDigest: null, treeDigest, ...record,
  }));
  writeFileSync(join(dir, '.complete'), 'x\n');
}

interface Fake { deps: ReleaseAdminDeps; asked: AdminRequest[]; audits: Array<{ action: string; detail?: Record<string, unknown> }>; restarts: unknown[]; accepted: number; data: string }

function fake(principal: CallerPrincipal, o: { developer?: boolean; running?: boolean; approve?: boolean; pointer?: Record<string, unknown> } = {}): Fake {
  const data = mkdtempSync(join(tmpdir(), 'aura-reladmin-'));
  putRelease(data, AID);
  putRelease(data, BID);
  mkdirSync(join(data, 'aura/release'), { recursive: true });
  writeFileSync(join(data, 'aura/release/pointer.json'), JSON.stringify({ v: 1, current: AID, previous: null, switchedAt: 'x', jobId: JOB, ...o.pointer }));
  const f: Fake = { asked: [], audits: [], restarts: [], accepted: 0, data, deps: null as unknown as ReleaseAdminDeps };
  const actor: OwnerActor = { by: { kind: 'user', userId: 'default' } as never, detail: {} };
  f.deps = {
    dataDir: data,
    developerMode: () => o.developer === true,
    activation: async () => A,
    trustedTree: () => join(data, 'releases', AID),
    updater: () => ({ isRunning: () => o.running === true, readJob: () => null, startBuild: () => ({ ok: true, jobId: JOB }) }) as never,
    channel: async () => 'main',
    securityPolicy: async () => 'follow-signed',
    authenticate: async () => principal,
    ownerAction: async (_ctx, req) => { f.asked.push(req); return o.approve === false ? new Response('{"error":"needs-approval"}', { status: 202 }) : actor; },
    audit: async (_a, action, opts) => { f.audits.push({ action, ...(opts.detail ? { detail: opts.detail } : {}) }); },
    plannedRestart: async (opts) => { f.restarts.push(opts); return { ok: true, job: { id: JOB } }; },
    convertSource: () => ({ ok: true, head: 'h'.repeat(40) }),
    incompatibleApps: (c) => (c === 1 ? ['io.e2e.contract2'] : []),
    acceptWrites: () => { f.accepted++; },
    switchSystemApps: async () => undefined,
    notify: async () => undefined,
  };
  return f;
}

const ctx = { request: new Request('http://shell/api/admin/release/x', { method: 'POST' }), cookies: {} as never };
const owner: CallerPrincipal = { kind: 'user', userId: 'default', role: 'owner', verification: 'verified' } as never;
const operator: CallerPrincipal = { kind: 'operator', verification: 'verified' } as never;

test('Developer Mode: every release change answers 409 with the Developer workflow', async () => {
  const f = fake(owner, { developer: true });
  for (const r of [await postActivate(ctx, f.deps, { releaseId: BID }), await postRollback(ctx, f.deps, {})]) {
    assert.equal(r.status, 409);
    assert.equal((await r.json() as { error: string }).error, 'developer-mode');
  }
  assert.equal(f.asked.length, 0);
});

test('activate: the approval binds the exact release (system.release.activate), then the drain + updater; incompatible apps listed', async () => {
  const f = fake(owner);
  const r = await postActivate(ctx, f.deps, { releaseId: BID, when: 'now' });
  assert.equal(r.status, 202);
  assert.equal(f.asked[0]!.action, 'system.release.activate');
  assert.equal(f.asked[0]!.level, 'session', 'an upstream release is one click');
  const payload = f.asked[0]!.payload as Record<string, unknown>;
  assert.equal(payload['releaseId'], BID);
  assert.equal(payload['when'], 'now');
  assert.match(String(payload['treeDigest']), /^sha256:/);
  assert.ok(f.asked[0]!.highRisk?.some((h) => /Terminal sessions end/.test(h.item)));
  assert.ok(f.asked[0]!.highRisk?.some((h) => /io\.e2e\.contract2/.test(h.item)), 'the update proceeds; the app is listed');
  assert.deepEqual(f.restarts, [{ mode: 'release', releaseId: BID, when: 'now' }]);
  assert.equal(f.audits[0]!.action, 'release.activate');
  // a refused preflight asks nobody
  const g = fake(owner);
  const bad = await postActivate(ctx, g.deps, { releaseId: AID });
  assert.equal(bad.status, 409);
  assert.equal(g.asked.length, 0);
  assert.equal((await postActivate(ctx, g.deps, { releaseId: '../x' })).status, 400);
});

test('rollback: refused without a previous release; fresh; the data restore needs the snapshot of that switch', async () => {
  const none = fake(owner);
  assert.equal((await postRollback(ctx, none.deps, {})).status, 409);
  const f = fake(owner, { pointer: { current: BID, previous: AID } });
  const noSnap = await postRollback(ctx, f.deps, { restoreData: true });
  assert.equal(noSnap.status, 409);
  assert.equal((await noSnap.json() as { error: string }).error, 'no-snapshot');
  A.snapshot(f.data, { from: AID, to: BID, jobId: JOB });
  const r = await postRollback(ctx, f.deps, { restoreData: true });
  assert.equal(r.status, 202);
  assert.equal(f.asked[0]!.level, 'fresh');
  assert.ok(f.asked[0]!.highRisk?.some((h) => /is lost/.test(h.item)), 'the dialog says what is lost');
  assert.deepEqual(f.restarts, [{ mode: 'rollback', restoreData: true }]);
});

test('rollback-insecure: a signed security update is not rolled back without naming its advisories; a critical one never', async () => {
  for (const severity of ['high', 'critical']) {
    const f = fake(owner, { pointer: { current: BID, previous: AID } });
    putRelease(f.data, BID, { version: '0.3.0', channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: 'sha256:x', securityUpdate: true, severity, advisories: ['AURA-2026-007'] } });
    putRelease(f.data, AID, { version: '0.2.0', channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: 'sha256:y', securityUpdate: false } });
    const r = await postRollback(ctx, f.deps, {});
    assert.equal(r.status, 409);
    const body = await r.json() as { error: string; advisories: string[] };
    assert.equal(body.error, severity === 'critical' ? 'rollback-past-critical-fix' : 'rollback-insecure');
    assert.deepEqual(body.advisories, ['AURA-2026-007']);
    const confirmed = await postRollback(ctx, f.deps, { confirmInsecure: 'AURA-2026-007' });
    assert.equal(confirmed.status, severity === 'critical' ? 409 : 202);
    if (severity !== 'critical') assert.equal(f.audits.at(-1)!.action, 'release.rollback-insecure');
  }
});

test('activate an older release (8.SR M-B): past a signed security update only with its advisories named, fresh and audited; a critical one never', async () => {
  for (const severity of ['high', 'critical']) {
    const f = fake(owner, { pointer: { current: BID, previous: null } });
    putRelease(f.data, BID, { version: '0.3.0', channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: 'sha256:x', securityUpdate: true, severity, advisories: ['AURA-2026-007'] } });
    putRelease(f.data, AID, { version: '0.2.0' });
    const r = await postActivate(ctx, f.deps, { releaseId: AID });
    assert.equal(r.status, 409);
    const body = await r.json() as { error: string; advisories: string[] };
    assert.equal(body.error, severity === 'critical' ? 'downgrade-past-critical-fix' : 'downgrade-insecure');
    assert.deepEqual(body.advisories, ['AURA-2026-007']);
    assert.equal(f.asked.length, 0, 'nobody is asked before the advisories are named');
    const confirmed = await postActivate(ctx, f.deps, { releaseId: AID, confirmInsecure: 'AURA-2026-007' });
    if (severity === 'critical') {
      assert.equal(confirmed.status, 409);
      assert.equal(f.restarts.length, 0);
      continue;
    }
    assert.equal(confirmed.status, 202);
    assert.equal(f.asked[0]!.level, 'fresh');
    assert.equal((f.asked[0]!.payload as Record<string, unknown>)['confirmInsecure'], 'AURA-2026-007', 'the approval binds the override');
    assert.ok(f.asked[0]!.highRisk?.some((h) => /Brings back fixed vulnerabilities: AURA-2026-007/.test(h.item)));
    assert.deepEqual(f.restarts, [{ mode: 'release', releaseId: AID, when: 'next-start', confirmInsecure: 'AURA-2026-007' }]);
    assert.equal(f.audits.at(-1)!.action, 'release.activate-insecure');
    assert.deepEqual(f.audits.at(-1)!.detail?.['advisories'], ['AURA-2026-007']);
  }
  // the system-patch activator has no override: an insecure downgrade is refused
  const g = fake(owner, { pointer: { current: BID, previous: null } });
  putRelease(g.data, BID, { version: '0.3.0', channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: 'sha256:x', securityUpdate: true, severity: 'high', advisories: ['AURA-2026-007'] } });
  putRelease(g.data, AID, { version: '0.2.0' });
  const res = await releaseActivator(g.deps).activate({ releaseId: AID, endsSessions: [], when: 'next-start' });
  assert.equal(res.ok, false);
  assert.match(res.reason ?? '', /AURA-2026-007/);
  assert.equal(g.restarts.length, 0);
});

test('accept-writes: the operator accepts and the marker goes; the owner only an abandoned hold, at fresh', async () => {
  const op = fake(operator);
  A.holdWrites(op.data, { jobId: JOB, from: AID, to: BID });
  const wrong = await postAcceptWrites(ctx, op.deps, { jobId: '2026-11-27T13-00-00-000Z' });
  assert.equal(wrong.status, 409);
  const r = await postAcceptWrites(ctx, op.deps, { jobId: JOB });
  assert.equal(r.status, 200);
  assert.equal(op.accepted, 1);
  assert.equal(A.readWritesHeld(op.data), null);
  assert.equal(op.audits[0]!.action, 'release.activated');

  const running = fake(owner, { running: true });
  A.holdWrites(running.data, { jobId: JOB, from: AID, to: BID });
  assert.equal((await postAcceptWrites(ctx, running.deps, {})).status, 403, 'a verifying release is the updater\'s');
  const abandoned = fake(owner, { running: false });
  A.holdWrites(abandoned.data, { jobId: JOB, from: AID, to: BID });
  assert.equal((await postAcceptWrites(ctx, abandoned.deps, {})).status, 200);
  assert.equal(abandoned.asked[0]!.level, 'fresh');
  assert.equal(abandoned.audits[0]!.action, 'release.accepted-by-owner');
});

test('accept-writes step 11: changed system apps switch after the accept, except the services the kernel switched at boot before the health step (J-N health-timeout)', async () => {
  const comps = (reg: string, term: string, shelld: string) => ({ components: { source: [
    { kind: 'app', name: 'com.aura.registry', tree: reg }, { kind: 'app', name: 'com.aura.terminal', tree: term }, { kind: 'app', name: 'com.aura.aurashelld', tree: shelld },
  ] } });
  const run = async (atBoot: string[] | undefined) => {
    const f = fake(operator, { pointer: { current: BID, previous: AID } });
    putRelease(f.data, AID, comps('r1', 't1', 's1'));
    putRelease(f.data, BID, comps('r2', 't2', 's1'));
    const switched: Array<{ apps: string[]; when: string }> = [];
    f.deps.switchSystemApps = async (apps, when) => { switched.push({ apps, when }); };
    if (atBoot) f.deps.switchedAtBoot = () => atBoot;
    A.holdWrites(f.data, { jobId: JOB, from: AID, to: BID });
    const r = await postAcceptWrites(ctx, f.deps, { jobId: JOB });
    assert.equal(r.status, 200);
    return { body: await r.json() as { switchedApps: string[]; switchedAtBoot: string[] }, switched };
  };
  const boot = await run(['com.aura.registry']);
  assert.deepEqual(boot.body.switchedApps, ['com.aura.terminal'], 'the registry ran B at boot already: not restarted again');
  assert.deepEqual(boot.body.switchedAtBoot, ['com.aura.registry']);
  assert.deepEqual(boot.switched, [{ apps: ['com.aura.terminal'], when: 'next-start' }], 'D35: the Terminal still at its next start');
  const none = await run(undefined);
  assert.deepEqual(none.body.switchedApps.sort(), ['com.aura.registry', 'com.aura.terminal'], 'no boot switch reported: step 11 as before');
});

test('status shows an abandoned hold; the 7b ReleaseActivator starts the same job and reports it pending', async () => {
  const f = fake(owner);
  A.holdWrites(f.data, { jobId: JOB, from: AID, to: BID });
  const s = await (await getStatus(f.deps)).json() as { held: { abandoned: boolean } };
  assert.equal(s.held.abandoned, true);
  const g = fake(owner);
  const r = await releaseActivator(g.deps).activate({ releaseId: BID, endsSessions: [], when: 'next-start' });
  assert.deepEqual(r, { ok: true, pending: true, jobId: JOB });
  assert.equal(g.asked.length, 0, 'the approval is the caller\'s (system.patch.activate)');
});

test('GET release: a user and token in a hand-written source.json never reach the status', async () => {
  const f = fake(owner);
  writeFileSync(join(f.data, 'aura/release/source.json'), JSON.stringify({ url: 'https://u:CANARY@git.example.invalid/x.git', channel: 'main' }));
  const before = process.env['AURA_DATA_DIR'];
  process.env['AURA_DATA_DIR'] = f.data;
  try {
    const text = await (await getStatus(f.deps)).text();
    assert.equal((JSON.parse(text) as { source: { url: string } }).source.url, 'https://git.example.invalid/x.git');
    assert.equal(text.includes('CANARY'), false);
  } finally { if (before === undefined) delete process.env['AURA_DATA_DIR']; else process.env['AURA_DATA_DIR'] = before; }
});

test('Developer -> Normal: refused on a release or a dirty tree; the password, then the to-normal job', async () => {
  const normal = fake(owner);
  assert.equal((await postConvert(ctx, normal.deps, { clean: true, head: 'h'.repeat(40) }, 'desktop')).status, 409, 'already a release');
  const dev = fake(owner);
  dev.deps.trustedTree = () => null;
  const dirty = await postConvert(ctx, dev.deps, { clean: false, head: 'h'.repeat(40) }, 'desktop');
  assert.equal(dirty.status, 409);
  assert.equal(dev.asked.length, 0, 'a dirty tree asks nobody');
  dev.deps.convertSource = () => ({ ok: true, head: 'h'.repeat(40), sourceUrl: 'https://git.example.invalid/x.git' });
  const r = await postConvert(ctx, dev.deps, { clean: true, head: 'h'.repeat(40) }, 'server');
  assert.equal(r.status, 202);
  assert.equal(dev.asked[0]!.level, 'fresh');
  assert.deepEqual(dev.asked[0]!.payload, { op: 'system-mode.convert', head: 'h'.repeat(40), composition: 'server' });
  assert.ok(dev.asked[0]!.details!.some((d) => d.startsWith('Updates come from https://git.example.invalid/x.git ')), 'the approval names where updates come from');
  // The way back: the compose start alone leaves the recorded mode at normal (only the owner turns Developer Mode on).
  const back = dev.asked[0]!.details!.filter((d) => d.includes('Going back to Developer Mode'));
  assert.equal(back.length, 1);
  assert.match(back[0]!, /two steps: docker compose up -d in the checkout on the host, then Developer Mode on \(Settings → System, or on the host: docker exec -it \S.* aura mode developer\)\.$/);
  assert.deepEqual(dev.restarts, [{ mode: 'to-normal', composition: 'server' }]);
  assert.equal(dev.audits[0]!.action, 'system-mode.convert');
});

test('Developer -> Normal: the updater\'s source check (HEAD == main) runs BEFORE the approval, with its reason (D80)', async () => {
  const dev = fake(owner);
  dev.deps.trustedTree = () => null;
  const reason = '/workspace has no branch main: the first release is built from main, and HEAD is branch e2e/x at hhhhhhhhhhhh. Make main the commit to release (check out main, or create it there), then switch again.';
  dev.deps.convertSource = () => ({ ok: false, reason });
  const r = await postConvert(ctx, dev.deps, { clean: true, head: 'h'.repeat(40) }, 'desktop');
  assert.equal(r.status, 409);
  assert.deepEqual(await r.json(), { ok: false, error: 'convert-refused', message: reason });
  assert.equal(dev.asked.length, 0, 'no approval is asked for a switch the updater refuses');
  assert.equal(dev.restarts.length, 0);
  // A HEAD that moved after the tree was read: refused too, nothing asked.
  dev.deps.convertSource = () => ({ ok: true, head: 'a'.repeat(40) });
  const moved = await postConvert(ctx, dev.deps, { clean: true, head: 'h'.repeat(40) }, 'desktop');
  assert.equal(moved.status, 409);
  assert.match(((await moved.json()) as { message: string }).message, /moved while the switch was prepared/);
  assert.equal(dev.asked.length, 0);
});

test('boot report: a job still in flight at boot (the automatic rollback finishes after A is healthy) is audited once it settles', async () => {
  const f = fake(owner);
  mkdirSync(join(f.data, 'aura/update'), { recursive: true });
  let job: Record<string, unknown> = { id: JOB, mode: 'release', phase: 'rolling-back', fromRelease: AID, toRelease: BID, log: [], steps: [] };
  const file = join(f.data, 'aura/update', `${JOB}.json`);
  writeFileSync(file, JSON.stringify(job));
  f.deps.updater = () => ({ readJob: () => job }) as never;
  await reportReleaseJobs(f.deps, { pollMs: 10, maxPolls: 50 });
  assert.deepEqual(f.audits, [], 'nothing reported while the release script still runs');
  job = { ...job, phase: 'rolled-back', finishedAt: new Date().toISOString(), error: 'not healthy after 300s' };
  writeFileSync(file, JSON.stringify(job));
  const audits: Fake['audits'] = f.audits; // read after the poll settles (not narrowed by the empty check above)
  for (let i = 0; i < 100 && !audits.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(audits.map((a) => a.action), ['release.rolled-back']);
  job = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  assert.ok(job.reported, 'marked reported: announced once');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(audits.length, 1, 'the poll stops after the report');
});

test('boot report: a switch to Normal that was undone or failed is announced and audited once; a finished one without update source is announced', async () => {
  const report = async (job: Record<string, unknown>): Promise<{ audits: Fake['audits']; notes: string[][] }> => {
    const f = fake(owner);
    f.deps.trustedTree = () => null;
    const notes: string[][] = [];
    f.deps.notify = async (title, text) => { notes.push([title, text]); };
    mkdirSync(join(f.data, 'aura/update'), { recursive: true });
    const file = join(f.data, 'aura/update', `${JOB}.json`);
    writeFileSync(file, JSON.stringify({ id: JOB, mode: 'to-normal', fromRelease: 'developer', log: ['last line'], steps: [], ...job }));
    f.deps.updater = () => ({ isRunning: () => false, readJob: () => JSON.parse(readFileSync(file, 'utf8')) as unknown }) as never;
    await reportReleaseJobs(f.deps);
    await reportReleaseJobs(f.deps); // the next boot: nothing again
    return { audits: f.audits, notes };
  };
  const finishedAt = new Date().toISOString();
  const back = await report({ phase: 'rolled-back', finishedAt, toRelease: BID, error: 'Developer mounts left: x' });
  assert.deepEqual(back.audits.map((a) => a.action), ['release.rolled-back']);
  assert.deepEqual([back.audits[0]!.detail!['mode'], back.audits[0]!.detail!['to'], back.audits[0]!.detail!['reason']], ['to-normal', BID, 'Developer mounts left: x']);
  assert.equal(back.notes.length, 1);
  assert.match(back.notes[0]!.join(' '), /switch to Normal was undone .*Developer layout again, with its data.*Developer mounts left: x/);
  const failed = await report({ phase: 'failed', finishedAt });
  assert.deepEqual([failed.audits.map((a) => a.action), failed.notes], [['release.activation-failed'], [['The switch to Normal failed', 'last line']]]);
  const noSource = await report({ phase: 'done', finishedAt, sourceError: 'aura/release/source.json could not be written' });
  assert.equal(noSource.audits.length, 0);
  assert.match(noSource.notes[0]!.join(' '), /no update source .*gets no updates/);
  assert.deepEqual((await report({ phase: 'done', finishedAt })).notes, []);
});

test('accept-writes: after Developer -> Normal no app is restarted a second time; a release switch still moves the changed ones', async () => {
  for (const [from, expected] of [['developer', []], [AID, ['com.example.app']]] as const) {
    const f = fake(operator, { pointer: { current: BID, previous: from === AID ? AID : null } });
    putRelease(f.data, BID, { components: { source: [{ kind: 'app', name: 'com.example.app', tree: 't1' }] } });
    A.holdWrites(f.data, { jobId: JOB, from, to: BID });
    const switched: string[] = [];
    f.deps.switchSystemApps = async (ids) => { switched.push(...ids); };
    const r = await postAcceptWrites(ctx, f.deps, { jobId: JOB });
    assert.equal(r.status, 200);
    assert.deepEqual([(await r.json() as { switchedApps: string[] }).switchedApps, switched], [[...expected], [...expected]]);
    assert.equal(f.accepted, 1);
  }
});

test('accept-writes: the owner who accepts an abandoned Developer -> Normal gets the apps restarted (nobody checked their mounts)', async () => {
  const f = fake(owner, { pointer: { current: BID, previous: null } });
  putRelease(f.data, BID, { components: { source: [{ kind: 'app', name: 'com.example.app', tree: 't1' }] } });
  A.holdWrites(f.data, { jobId: JOB, from: 'developer', to: BID });
  const switched: string[] = [];
  f.deps.switchSystemApps = async (ids) => { switched.push(...ids); };
  const r = await postAcceptWrites(ctx, f.deps, {});
  assert.equal(r.status, 200, await r.clone().text());
  assert.deepEqual(switched, ['com.example.app']);
});

test('Developer -> Normal: a switch that fails while this shell runs is announced and audited at once, and only once', async () => {
  // With `boot`, the boot's follower of the same shell sees the job too.
  for (const boot of [false, true]) {
    const f = fake(owner);
    f.deps.trustedTree = () => null;
    f.deps.follow = { pollMs: 5, maxPolls: 200 };
    mkdirSync(join(f.data, 'aura/update'), { recursive: true });
    const file = join(f.data, 'aura/update', `${JOB}.json`);
    const write = (extra: object): void => writeFileSync(file, JSON.stringify({ id: JOB, mode: 'to-normal', phase: 'building', log: [], steps: [], ...extra }));
    write({});
    f.deps.updater = () => ({ readJob: () => JSON.parse(readFileSync(file, 'utf8')) }) as never;
    const told: string[] = [];
    f.deps.notify = async (title) => { told.push(title); await new Promise((r) => setTimeout(r, 20)); };
    if (boot) await reportReleaseJobs(f.deps, { pollMs: 5, maxPolls: 200 });
    assert.equal((await postConvert(ctx, f.deps, { clean: true, head: 'h'.repeat(40) }, 'desktop')).status, 202);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(told, [], 'still building');
    write({ phase: 'failed', finishedAt: new Date().toISOString(), log: ['the build failed'] });
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(told, ['The switch to Normal failed']);
    assert.deepEqual(f.audits.map((a) => a.action), ['system-mode.convert', 'release.activation-failed']);
    assert.ok(JSON.parse(readFileSync(file, 'utf8')).reported);
  }
});

test('Developer -> Normal: a failed switch is announced although another job started before it was read', async () => {
  const f = fake(owner);
  f.deps.trustedTree = () => null;
  f.deps.follow = { pollMs: 20, maxPolls: 50 };
  const dir = join(f.data, 'aura/update');
  mkdirSync(dir, { recursive: true });
  const later = `${JOB.slice(0, -1)}${JOB.endsWith('f') ? 'e' : 'f'}`;
  const put = (id: string, o: object): void => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, log: [], steps: [], ...o }));
  put(JOB, { mode: 'to-normal', phase: 'building' });
  let latest = JOB;
  f.deps.updater = () => ({ readJob: (id?: string) => JSON.parse(readFileSync(join(dir, `${id ?? latest}.json`), 'utf8')) }) as never;
  const told: string[] = [];
  f.deps.notify = async (title) => { told.push(title); };
  assert.equal((await postConvert(ctx, f.deps, { clean: true, head: 'h'.repeat(40) }, 'desktop')).status, 202);
  put(JOB, { mode: 'to-normal', phase: 'failed', finishedAt: new Date().toISOString(), log: ['the build failed'] });
  put(later, { mode: 'rebuild', phase: 'building' });
  latest = later;
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(told, ['The switch to Normal failed']);
});
