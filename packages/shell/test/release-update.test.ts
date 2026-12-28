// @security-test inv.release-line-authentic
// `aura update` on the server (lib/release/releaseUpdate.ts) with the real os/release/lines.mjs and activate.mjs over
// a throwaway source repository, throwaway keys and a temp data root; only the builder, the owner and the restart are fake.
//
//   node tools/run-tests.mjs --only=shell
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLines, updateState, type ActivationModule, type ReleaseAdminDeps } from '../src/lib/release/releaseAdmin.ts';
import { getLines, postUpdate } from '../src/lib/release/releaseUpdate.ts';
import type { AdminRequest, OwnerActor } from '../src/lib/approvals/admin.ts';

const ROOT = new URL('../../../', import.meta.url).pathname;
const FX = await import(join(ROOT, 'packages/core/test/release-fixtures.mjs')) as any;
const LF = await import(join(ROOT, 'packages/core/test/release-lines-fixtures.mjs')) as any;
const INFRA = await import(join(ROOT, 'packages/core/dist/infra/build.js')) as { sweepInfraRuns(dataDir: string): number };
const A = await import(join(ROOT, 'os/release/activate.mjs')) as ActivationModule;
const JOB = '2026-12-28T12-00-00-000Z';
const RC10 = '0.1.0-alpha.rc.10', RC10_1 = '0.1.0-alpha.rc.10.1', RC11 = '0.2.0-alpha.rc.11', REL = '0.1.0-alpha.release';
const CUR = '0.1.0-alpha.rc.10-aaaaaaaaaaaa-11111111';
const NEW = '0.1.0-alpha.rc.10.1-bbbbbbbbbbbb-22222222';
const ctx = { request: new Request('http://shell/api/admin/release/update', { method: 'POST' }), cookies: {} as never };

beforeEach(() => { updateState.run = null; });

function putRelease(data: string, id: string, version: string, src: any, o: Record<string, unknown> = {}): void {
  const dir = join(data, 'releases', id);
  mkdirSync(join(dir, 'os/release-keys'), { recursive: true });
  writeFileSync(join(dir, 'os/release-keys/k.pub'), src.key.pem);
  const commit = FX.git(src.dir, 'rev-parse', `v${version}^{commit}`), gitTree = FX.git(src.dir, 'rev-parse', `v${version}^{tree}`);
  const { metaDigest } = LF.TOOL.latestOf(src.dir, `v${version}`);
  writeFileSync(join(dir, 'release.json'), JSON.stringify({
    v: 1, id, version, commit, gitTree, channel: 'signed', maturity: 'alpha', meta: { signed: true, metaDigest, keyId: src.key.keyId, securityUpdate: false }, provenance: 'upstream-signed',
    series: { digest: 'sha256:0', base: null, order: [] }, composition: 'desktop', components: { source: [] }, images: { shell: 'aura-shell:x' }, auraContract: 0, infraDigest: null,
    treeDigest: `sha256:${FX.V.gitTreeOfDir(dir, { algo: 'sha256', skip: ['release.json', '.complete'] })}`, ...o,
  }));
  writeFileSync(join(dir, '.complete'), 'x\n');
}

interface Fake { deps: ReleaseAdminDeps; data: string; src: any; asked: AdminRequest[]; builds: any[]; restarts: any[]; audits: any[]; notes: string[]; onAsk: (() => void) | null; settled(): Promise<void> }

/** rc10 installed and announced; `build` is what the fake builder leaves (default: the announced version as NEW). */
function fake(o: { approve?: boolean; developer?: boolean; channel?: 'signed' | 'main'; line?: string; record?: Record<string, unknown>; build?: (f: Fake, b: any) => void } = {}): Fake {
  const src = LF.rc10Source(FX.throwawayKey());
  const data = mkdtempSync(join(tmpdir(), 'aura-relupd-'));
  process.env['AURA_DATA_DIR'] = data;
  mkdirSync(join(data, 'aura/release/jobs'), { recursive: true });
  putRelease(data, CUR, RC10, src, o.record);
  writeFileSync(join(data, 'aura/release/source.json'), JSON.stringify({ v: 1, url: src.dir }));
  writeFileSync(join(data, 'aura/release/pointer.json'), JSON.stringify({ v: 1, current: CUR, previous: null, switchedAt: 'x', jobId: JOB, ...(o.line ? { line: o.line } : {}) }));
  const tree = join(data, 'releases', CUR);
  // The running release's own modules are the checkout's (the trusted tree has only the keys here).
  mkdirSync(join(tree, 'os/release'), { recursive: true });
  const f = { data, src, asked: [], builds: [], restarts: [], audits: [], notes: [], onAsk: null } as unknown as Fake;
  const actor: OwnerActor = { by: { kind: 'user', userId: 'default' } as never, detail: {} };
  const mirror = join(data, 'aura/release/mirror.git');
  f.deps = {
    dataDir: data, developerMode: () => o.developer === true, activation: async () => A, trustedTree: () => (o.developer ? null : tree), pollMs: 5,
    updater: () => ({ isRunning: () => false, readJob: () => null, startBuild: (b: any) => {
      f.builds.push(b);
      FX.git(data, 'init', '-q', '--bare', mirror);
      FX.git(mirror, 'fetch', '-q', '--prune', '--force', '--tags', src.dir, ...LF.LINES.SOURCE_REFSPECS);
      try { (o.build ?? ((x: Fake, y: any) => putRelease(x.data, NEW, y.ref.slice(1), x.src)))(f, b); } catch (e) {
        writeFileSync(join(data, 'aura/release/jobs', `${JOB}.json`), JSON.stringify({ id: JOB, phase: 'failed', error: (e as Error).message }));
        return { ok: true, jobId: JOB };
      }
      writeFileSync(join(data, 'aura/release/jobs', `${JOB}.json`), JSON.stringify({ id: JOB, phase: 'done', result: { id: NEW } }));
      return { ok: true, jobId: JOB };
    } }) as never,
    channel: async () => o.channel ?? 'signed', securityPolicy: async () => 'follow-signed', authenticate: async () => { throw new Error('unused'); },
    ownerAction: async (_c, req) => { f.asked.push(req); f.onAsk?.(); return o.approve === false ? new Response('{"needsApproval":true}', { status: 202 }) : actor; },
    audit: async (_a, action, x) => { f.audits.push({ action, ...x }); },
    plannedRestart: async (x) => { f.restarts.push(x); return { ok: true, job: { id: JOB } }; },
    convertSource: () => ({ ok: false, reason: 'x' }), incompatibleApps: () => [], acceptWrites: () => undefined, switchSystemApps: async () => undefined,
    notify: async (_t, text) => { f.notes.push(text); },
    // What liveReleaseDeps runs, from the checkout's module with the running release's keys.
    releaseLines: async (x) => runLinesOf(tree, data, x),
  };
  f.settled = async () => { for (let i = 0; i < 400 && updateState.run?.state === 'building'; i++) await new Promise((r) => setTimeout(r, 10)); await new Promise((r) => setTimeout(r, 20)); };
  return f;
}
/** runLines with the checkout's modules: the fake tree is only the keys, so the module path is linked in. */
async function runLinesOf(tree: string, data: string, o: Parameters<typeof runLines>[2]) {
  const { symlinkSync } = await import('node:fs');
  for (const p of ['release/lines.mjs', 'release/activate.mjs', 'release/durable.mjs', 'release/layout.mjs', 'release/proc.mjs', 'release/floor.mjs', 'release/lock.mjs', 'release-verify.mjs', 'main-module.mjs', 'infra']) {
    if (!existsSync(join(tree, 'os', p))) symlinkSync(join(ROOT, 'os', p), join(tree, 'os', p));
  }
  return runLines(tree, data, o);
}
const bodyOf = async (r: Response) => await r.json() as any;
const digest = (dir: string): string => {
  const h = createHash('sha256');
  const walk = (d: string): void => { for (const n of readdirSync(d).sort()) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else h.update(p).update(readFileSync(p)); } };
  walk(dir);
  return h.digest('hex');
};

test('an update: one approval on version, commit and line; the build is bound to them; the switch saves the line', async () => {
  const f = fake();
  f.src.publish('rc10', RC10_1);
  f.src.line('rc10', { latest: RC10_1 });
  const r = await postUpdate(ctx, f.deps, {});
  assert.equal(r.status, 202, await r.clone().text());
  assert.deepEqual(await bodyOf(r), { ok: true, upToDate: false, job: JOB, version: RC10_1, line: 'rc10', fromLine: 'rc10', state: 'tracking', successor: null });
  await f.settled();
  assert.equal(updateState.run?.state, 'switching', String(updateState.run?.message));
  assert.equal(f.asked.length, 1, 'one approval');
  const commit = FX.git(f.src.dir, 'rev-parse', `v${RC10_1}^{commit}`);
  const p = f.asked[0]!.payload as any;
  assert.deepEqual([f.asked[0]!.action, f.asked[0]!.level, p.version, p.commit, p.line, p.fromLine], ['system.release.activate', 'session', RC10_1, commit, 'rc10', 'rc10']);
  assert.deepEqual([f.builds[0].ref, f.builds[0].line, f.builds[0].expectCommit, f.builds[0].channel], [`v${RC10_1}`, 'rc10', commit, 'signed']);
  assert.deepEqual(f.restarts, [{ mode: 'release', releaseId: NEW, when: 'next-start', line: 'rc10' }]);
  assert.deepEqual(f.audits.map((a) => a.action), ['release.update', 'release.activate']);
});

test('nothing newer: said, nobody is asked; also when main recommends another line', async () => {
  const f = fake({ line: 'rc10' });
  f.src.line('rc10', { latest: RC10, state: 'frozen' });
  f.src.publish('rc11', RC11);
  f.src.line('rc11', { latest: RC11 });
  f.src.main(RC11);
  const b = await bodyOf(await postUpdate(ctx, f.deps, {}));
  assert.deepEqual([b.upToDate, b.version, b.line], [true, RC10, 'rc10']);
  assert.deepEqual([f.asked.length, f.builds.length], [0, 0]);
});

test('another line: the password, the switch named; refused without the target\'s consent', async () => {
  const f = fake({ line: 'rc10', build: (x) => putRelease(x.data, NEW, RC11, x.src) });
  f.src.line('rc10', { latest: RC10, state: 'frozen' });
  f.src.publish('rc11', RC11);
  f.src.line('rc11', { latest: RC11 });
  const no = await postUpdate(ctx, f.deps, { line: 'rc11' });
  assert.deepEqual([no.status, (await bodyOf(no)).error, f.asked.length], [409, 'switch-not-allowed', 0]);
  f.src.line('rc11', { latest: RC11, switchFrom: ['rc10'] });
  f.src.main(RC11);
  for (const line of ['rc11', 'main']) {
    updateState.run = null; f.restarts.length = 0;
    const r = await postUpdate(ctx, f.deps, { line });
    assert.equal(r.status, 202, await r.clone().text());
    await f.settled();
    assert.equal(f.asked.at(-1)!.level, 'fresh');
    assert.match(f.asked.at(-1)!.highRisk![0]!.item, /follow rc11 instead of rc10/);
    assert.equal(f.restarts[0]?.line, 'rc11', String(updateState.run?.message));
  }
});

test('refusals before anybody is asked: developer layout, main channel, bad names, unreachable source, no manifest', async () => {
  const code = async (f: Fake, body = {}) => { const r = await postUpdate(ctx, f.deps, body); return [r.status, (await bodyOf(r)).error]; };
  const dev = fake({ developer: true });
  assert.deepEqual(await code(dev), [409, 'developer-mode']);
  assert.match((await bodyOf(await getLines(ctx, dev.deps))).message, /Settings → About/);
  assert.deepEqual(await code(fake({ channel: 'main' })), [409, 'line-channel']);
  const f = fake({ line: 'rc10' });
  for (const line of ['../x', 'rc', 'rc010', 7, '', '--upload-pack=x']) assert.deepEqual(await code(f, { line }), [400, 'invalid-line'], String(line));
  FX.git(f.src.dir, 'checkout', '-q', '--detach');
  FX.git(f.src.dir, 'branch', '-f', 'release/rc10', 'release/rc10~1');
  assert.deepEqual(await code(f), [409, 'no-manifest'], 'also inside the own line');
  writeFileSync(join(f.data, 'aura/release/source.json'), JSON.stringify({ url: join(f.data, 'gone') }));
  assert.deepEqual(await code(f), [503, 'source-unreachable']);
  assert.equal((await getLines(ctx, f.deps)).status, 503);
  assert.equal(f.asked.length + f.builds.length, 0);
});

test('not approved: nothing starts, the pointer and the saved line stay byte for byte', async () => {
  const f = fake({ approve: false, line: 'rc10' });
  f.src.publish('rc10', RC10_1); f.src.line('rc10', { latest: RC10_1 });
  const before = readFileSync(join(f.data, 'aura/release/pointer.json'), 'utf8');
  assert.equal((await postUpdate(ctx, f.deps, {})).status, 202);
  assert.deepEqual([f.builds.length, f.restarts.length, updateState.run], [0, 0, null]);
  assert.equal(readFileSync(join(f.data, 'aura/release/pointer.json'), 'utf8'), before);
});

test('an approval is for what was shown: a source that moved gives another payload', async () => {
  const f = fake({ approve: false });
  f.src.publish('rc10', RC10_1); f.src.line('rc10', { latest: RC10_1 });
  await postUpdate(ctx, f.deps, {});
  f.src.line('rc10', { latest: RC10_1, state: 'maintenance' });
  await postUpdate(ctx, f.deps, {});
  assert.notDeepEqual(f.asked[0]!.payload, f.asked[1]!.payload);
});

test('after the approval: a build that is not the approved commit, local changes, a line that ended or a failed build stop before the switch', async () => {
  const cases: Array<[string, (f: Fake, b: any) => void, RegExp]> = [
    ['another commit', (f) => putRelease(f.data, NEW, RC10, f.src), /not the approved version and commit|not newer|already/],
    ['local changes', (f, b) => putRelease(f.data, NEW, b.ref.slice(1), f.src, { provenance: 'locally-modified' }), /local modifications/],
    ['ended before that version', (f, b) => {
      putRelease(f.data, NEW, b.ref.slice(1), f.src);
      f.src.line('rc10', { latest: RC10, state: 'eol' });
      FX.git(join(f.data, 'aura/release/mirror.git'), 'fetch', '-q', '--force', '--tags', f.src.dir, ...LF.LINES.SOURCE_REFSPECS);
    }, /end of life/],
    ['failed', () => { throw new Error('compile error'); }, /compile error/],
  ];
  for (const [what, build, why] of cases) {
    const f = fake({ build });
    f.src.publish('rc10', RC10_1); f.src.line('rc10', { latest: RC10_1 });
    assert.equal((await postUpdate(ctx, f.deps, {})).status, 202, what);
    await f.settled();
    assert.equal(updateState.run?.state, 'stopped', what);
    assert.match(updateState.run!.message!, why, what);
    assert.equal(f.restarts.length, 0, what);
    assert.equal(f.notes.length, 1, what);
    assert.equal(f.audits.at(-1).outcome, 'failed', what);
    updateState.run = null;
  }
});

test('the list writes nothing under the data root, asks nobody, and is what the resolver says', async () => {
  const f = fake({ line: 'rc10' });
  f.src.publish('rc10', RC10_1); f.src.line('rc10', { latest: RC10_1 });
  await runLinesOf(join(f.data, 'releases', CUR), f.data, { stored: true });
  const before = digest(f.data);
  const r = await getLines(ctx, f.deps);
  const v = await bodyOf(r);
  assert.equal(r.status, 200, JSON.stringify(v));
  assert.equal(digest(f.data), before, 'byte for byte');
  assert.equal(f.asked.length, 0);
  assert.deepEqual(v.lines.map((l: any) => [l.line, l.update, l.updateVersion]), [['main', 'none', null], ['rc10', 'available', RC10_1]]);
  assert.ok(v.readAt);
  const stored = await getLines(ctx, f.deps, { stored: true });
  assert.equal(stored.status, 503, 'nothing was fetched yet: never a stand-in');
});

test('the line left counts also when its manifest does not: with it valid the switch needs consent, missing or unsigned it is refused; nothing is built', async () => {
  const cases: Array<[string, (f: Fake) => void, string]> = [
    ['valid', () => undefined, 'switch-not-allowed'],
    ['missing', (f) => { FX.git(f.src.dir, 'checkout', '-q', 'release/rc10'); FX.git(f.src.dir, 'rm', '-q', 'release.yaml'); FX.git(f.src.dir, 'commit', '-qm', 'no manifest'); }, 'no-line'],
    ['unsigned', (f) => { LF.putManifest(f.src.dir, 'rc10', f.src.manifest('rc10', { latest: RC10, state: 'maintenance' })); }, 'no-line'],
    ['no branch', (f) => { FX.git(f.src.dir, 'checkout', '-q', '--detach'); FX.git(f.src.dir, 'branch', '-qD', 'release/rc10'); }, 'no-line'],
  ];
  for (const [what, change, want] of cases) {
    const f = fake({ build: (x) => putRelease(x.data, NEW, RC11, x.src) });
    f.src.line('rc10', { latest: RC10, state: 'frozen' });
    f.src.publish('rc11', RC11); f.src.line('rc11', { latest: RC11 }); f.src.main(RC11);
    change(f);
    for (const line of ['rc11', 'main']) {
      const r = await postUpdate(ctx, f.deps, { line });
      assert.deepEqual([r.status, (await bodyOf(r)).error], [409, want], `${what}: ${line}`);
    }
    if (want === 'no-line') {
      const b = await bodyOf(await postUpdate(ctx, f.deps, {}));
      assert.equal(b.error, 'no-line', what);
      assert.doesNotMatch(b.message, /--line|release build/, 'no way around the check is suggested');
    }
    await f.settled();
    assert.deepEqual([f.asked.length, f.builds.length, f.restarts.length], [0, 0, 0], what);
  }
});

test('0.0.72 joins a line, and the dialog says that it leaves none', async () => {
  const f = fake({ approve: false, record: { version: '0.0.72' } });
  assert.equal((await bodyOf(await postUpdate(ctx, f.deps, {}))).error, 'no-line');
  assert.equal((await postUpdate(ctx, f.deps, { line: 'rc10' })).status, 202);
  assert.deepEqual([f.asked.length, f.asked[0]!.level], [1, 'fresh']);
  assert.match(f.asked[0]!.highRisk![0]!.item, /follow rc10 \(this installation follows no release line yet\)/);
});

test('busy or held: refused before the source is asked and before anybody is', async () => {
  const f = fake({ line: 'rc10' });
  f.src.publish('rc10', RC10_1); f.src.line('rc10', { latest: RC10_1 });
  let asked = 0;
  const { releaseLines, updater } = f.deps;
  f.deps.releaseLines = async (o) => { asked++; return releaseLines!(o); };
  const code = async () => { const r = await postUpdate(ctx, f.deps, {}); return [r.status, (await bodyOf(r)).error]; };
  f.deps.updater = () => ({ ...updater(), isRunning: () => true }) as never;
  assert.deepEqual(await code(), [409, 'activation-busy']);
  f.deps.updater = updater;
  updateState.run = { state: 'building', job: JOB, version: RC10_1, line: 'rc10', message: null };
  assert.deepEqual(await code(), [409, 'activation-busy'], 'an update that waits for its build');
  updateState.run = null;
  const HELD = await import(join(ROOT, 'os/release/activate.mjs')) as any;
  HELD.holdWrites(f.data, { jobId: JOB });
  assert.deepEqual(await code(), [409, 'writes-held']);
  HELD.releaseHold(f.data);
  assert.equal(asked + f.asked.length + f.builds.length, 0);
  assert.deepEqual(await code(), [202, undefined], 'neither: it starts');
  await f.settled();
});

test('after the approval: exactly the approved version and commit, and no app that would stop starting', async () => {
  const stops = async (build: (f: Fake, b: any) => void, why: RegExp, apps: string[] = []) => {
    const f = fake({ build });
    f.deps.incompatibleApps = () => apps;
    f.src.publish('rc10', RC10_1); f.src.line('rc10', { latest: RC10_1 });
    assert.equal((await postUpdate(ctx, f.deps, {})).status, 202);
    await f.settled();
    assert.equal(updateState.run?.state, 'stopped', String(why));
    assert.match(updateState.run!.message!, why);
    assert.equal(f.restarts.length, 0);
    updateState.run = null;
  };
  const wrong = /^The built release is not the approved version and commit\./;
  // All are signed, announced and newer by the time they are built: only the approval says no.
  const moved = (f: Fake, version: string, publish = () => { f.src.publish('rc10', version); }) => {
    publish(); f.src.line('rc10', { latest: version });
    FX.git(join(f.data, 'aura/release/mirror.git'), 'fetch', '-q', '--force', '--tags', f.src.dir, ...LF.LINES.SOURCE_REFSPECS);
    putRelease(f.data, NEW, version, f.src);
  };
  await stops((f) => moved(f, '0.1.0-alpha.rc.10.2'), wrong);
  // The same commit, signed again as the release: only the version differs.
  await stops((f) => moved(f, REL, () => {
    const keys = mkdtempSync(join(tmpdir(), 'aura-relupd-keys-')), sig = join(keys, 'sig');
    writeFileSync(join(keys, 'k.pub'), f.src.key.pem);
    const r = FX.CUT.promote({ repo: f.src.dir, version: REL, from: `v${RC10_1}`, keyId: f.src.key.keyId, out: mkdtempSync(join(tmpdir(), 'aura-relupd-out-')), keys: [keys] });
    writeFileSync(sig, FX.SIGN.signMetaBytes(readFileSync(r.metaFile), f.src.key.privateKey));
    FX.CUT.tag({ repo: f.src.dir, meta: r.metaFile, sig, keys: [keys] });
  }), wrong);
  await stops((f) => {
    FX.git(f.src.dir, 'tag', '-d', `v${RC10_1}`);
    FX.git(f.src.dir, 'checkout', '-q', 'release/rc10');
    writeFileSync(join(f.src.dir, 'CODE'), 'another commit under the same version\n');
    writeFileSync(join(f.src.dir, 'package.json'), JSON.stringify({ version: RC10 }));
    FX.git(f.src.dir, 'commit', '-qam', 'other');
    moved(f, RC10_1);
  }, wrong);
  await stops((f, b) => putRelease(f.data, NEW, b.ref.slice(1), f.src), /will not start on this version.*: com\.example\.notes\./, ['com.example.notes']);
});

test('the source is read with the build\'s infrastructure inputs (list and update); their files are gone afterwards; without them it is refused', async () => {
  const f = fake({ line: 'rc10', approve: false });
  f.src.publish('rc10', RC10_1); f.src.line('rc10', { latest: RC10_1 });
  const url = 'https://source.example/aura.git';
  writeFileSync(join(f.data, 'aura/release/source.json'), JSON.stringify({ v: 1, url }));
  const dirs: string[] = [];
  f.deps.buildInfra = async (runId) => {
    const dir = join(f.data, 'aura/infra/run', runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'gitconfig'), `[url "${f.src.dir}"]\n\tinsteadOf = ${url}\n`);
    writeFileSync(join(dir, 'inputs.json'), JSON.stringify({ v: 1, gitConfig: join(dir, 'gitconfig') }));
    dirs.push(dir);
    return { file: join(dir, 'inputs.json'), dir };
  };
  await runLinesOf(join(f.data, 'releases', CUR), f.data, { stored: true });
  const before = digest(f.data);
  const [a, b] = await Promise.all([getLines(ctx, f.deps), getLines(ctx, f.deps)]);
  assert.deepEqual([a.status, b.status], [200, 200], await a.clone().text());
  assert.equal((await postUpdate(ctx, f.deps, {})).status, 202);
  assert.equal(f.asked.length, 1);
  assert.equal(new Set(dirs).size, 3, 'each question has its own');
  assert.deepEqual(dirs.filter((d) => existsSync(d)), []);
  // A shell killed in the middle: the next boot removes them at once.
  for (const d of dirs) mkdirSync(d, { recursive: true });
  assert.equal(INFRA.sweepInfraRuns(f.data), 3);
  assert.equal(digest(f.data), before, 'byte for byte');
  // A failed read cleans up too.
  FX.git(f.src.dir, 'checkout', '-q', '--detach');
  writeFileSync(join(f.data, 'aura/release/source.json'), JSON.stringify({ v: 1, url: join(f.data, 'gone') }));
  assert.equal((await getLines(ctx, f.deps)).status, 503);
  assert.equal(existsSync(dirs.at(-1)!), false);
  let read = 0;
  f.deps.releaseLines = async () => { read++; return { ok: false, code: 'x', message: 'x' }; };
  f.deps.buildInfra = async () => { throw Object.assign(new Error('credential system:x can\'t be resolved'), { code: 'infra-credential-unresolved' }); };
  for (const r of [await getLines(ctx, f.deps), await postUpdate(ctx, f.deps, {})]) assert.deepEqual([r.status, (await bodyOf(r)).error], [409, 'infra-inputs']);
  assert.equal(read, 0, 'never a direct connection instead');
});

test('a shell that boots during the build of an update leaves the build its infrastructure inputs', async () => {
  let kept: boolean | null = null;
  const f = fake({ line: 'rc10', build: (x, b) => { INFRA.sweepInfraRuns(x.data); kept = existsSync(b.infra.file); putRelease(x.data, NEW, b.ref.slice(1), x.src); } });
  f.src.publish('rc10', RC10_1); f.src.line('rc10', { latest: RC10_1 });
  f.deps.buildInfra = async (runId) => {
    const dir = join(f.data, 'aura/infra/run', runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'inputs.json'), '{"v":1}');
    return { file: join(dir, 'inputs.json'), dir };
  };
  assert.equal((await postUpdate(ctx, f.deps, {})).status, 202);
  await f.settled();
  assert.equal(kept, true);
});

test('an ended line: from below to its final version, at it "up to date" with the state; the switch away is explicit, the way in refused, a broken manifest refuses', async () => {
  const at = async (f: Fake, body = {}) => { const r = await postUpdate(ctx, f.deps, body); return { status: r.status, ...(await bodyOf(r)) }; };
  const f = fake({ line: 'rc10' });
  f.src.publish('rc10', RC10_1);
  f.src.line('rc10', { latest: RC10_1, state: 'eol', successor: 'rc11' });
  f.src.publish('rc11', RC11); f.src.line('rc11', { latest: RC11, switchFrom: ['rc10'] }); f.src.main(RC11);
  f.src.publish('rc10', '0.1.0-alpha.rc.10.2');   // signed, newer, not announced
  const up = await at(f);
  assert.deepEqual([up.status, up.version, up.line, up.state, up.successor], [202, RC10_1, 'rc10', 'eol', 'rc11']);
  assert.match(f.asked[0]!.details!.join('\n'), /Release line rc10 has ended: 0\.1\.0-alpha\.rc\.10\.1 is its final version/);
  await f.settled();
  assert.deepEqual(f.restarts.map((x) => [x.releaseId, x.line]), [[NEW, 'rc10']], String(updateState.run?.message));

  const done = fake({ line: 'rc10', approve: false });
  done.src.line('rc10', { latest: RC10, state: 'eol', successor: 'rc11' });
  done.src.publish('rc11', RC11); done.src.line('rc11', { latest: RC11, switchFrom: ['rc10'] }); done.src.main(RC11);
  assert.deepEqual(await at(done), { status: 200, ok: true, upToDate: true, line: 'rc10', version: RC10, state: 'eol', successor: 'rc11', finalVersion: RC10 });
  assert.equal(done.asked.length, 0);
  await at(done, { line: 'rc11' });
  assert.match(done.asked[0]!.highRisk![0]!.item, /follow rc11 instead of rc10/);
  LF.putManifest(done.src.dir, 'rc10', done.src.manifest('rc10', { latest: RC10, state: 'maintenance' }));
  assert.deepEqual([(await at(done)).error, done.asked.length], ['manifest-unsigned', 1]);

  // Above the final version (the line ended with an earlier one): nothing goes back, and the answer names both.
  const above = fake({ line: 'rc10' });
  above.src.publish('rc10', RC10_1); putRelease(above.data, CUR, RC10_1, above.src); above.src.line('rc10', { latest: RC10, state: 'eol' });
  const over = await at(above);
  assert.deepEqual([over.status, over.upToDate, over.version, over.finalVersion, above.asked.length], [200, true, RC10_1, RC10, 0]);

  const other = fake({ line: 'rc11' });
  other.src.line('rc10', { latest: RC10, state: 'eol', switchFrom: ['rc11'] });
  other.src.publish('rc11', RC11); other.src.line('rc11', { latest: RC11 }); other.src.main(RC11);
  const into = await at(other, { line: 'rc10' });
  assert.deepEqual([into.status, into.error, other.asked.length], [409, 'line-eol', 0]);
});
