// D121 O11: the D-4 switch job (os/release/migrate-d121.mjs) on the shared step journal (system/stepJournal.ts),
// against a fake Docker daemon. PLAN §4.1 "Migration journal (O11)": a crash at every point → resume reaches the
// same end state; R-a from every step restores the legacy installation; the journal lives on the legacy volume
// and is mirrored onto the new one; failed verification; no rollback after acceptance, no finalize without it;
// legacy resources kept after acceptance (retention until A4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MIGRATION_DIR, STEPS, VOLATILE, finalize, planFrom, readPlan, report, rollback, run, savePlan, scopedVolumeName,
} from '../../../os/release/migrate-d121.mjs';

const SID = '6f1c2b9e-4d3a-4e5f-8a7b-1c2d3e4f5a6b';
const SCOPE = '1ed9012b';
const IMG = `sha256:${'a'.repeat(64)}`;
const hex = (s) => createHash('sha256').update(s).digest('hex');

class Crash extends Error {}

/** A fake daemon: containers, volumes (file maps), images; the new shell's "kernel" respawns from the record. */
function fakeDocker() {
  const st = {
    containers: new Map(), volumes: new Map(), images: new Map([[IMG, new Set(['aura-shell:r2'])]]),
    networks: new Map(), corruptCopy: false, crashAt: -1, calls: 0, log: [],
  };
  const c = (id, name, o = {}) => st.containers.set(id, { id, name, running: o.running ?? true, labels: o.labels ?? {}, env: o.env ?? [], rm: o.rm ?? false });
  const vol = (name, files = {}, labels = {}) => st.volumes.set(name, { labels, files: new Map(Object.entries(files)) });
  const byRef = (r) => st.containers.get(r) ?? [...st.containers.values()].find((x) => x.name === r);
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const no = (stderr = 'no such object') => ({ status: 1, stdout: '', stderr });
  const volatile = (p) => VOLATILE.some((v) => p === v || p.startsWith(`${v}/`) || p.startsWith(`${v}.`));
  const manifest = (v) => {
    const lines = [...v.files.entries()].filter(([p]) => !volatile(p)).sort(([a], [b]) => a.localeCompare(b)).map(([p, x]) => `${p}\t${hex(x)}`);
    return { digest: hex(lines.join('\n')), entries: lines.length, xattrBlocks: 0 };
  };
  let seq = 0;
  const docker = (args, { input } = {}) => {
    st.calls++;
    if (st.calls === st.crashAt) throw new Crash(`crash at docker call ${st.calls}`);
    st.log.push(args.join(' '));
    const [a0, a1] = args;
    if (a0 === 'container' && a1 === 'inspect') {
      const x = byRef(args[2]);
      return x ? ok(JSON.stringify([{ Id: x.id, Name: `/${x.name}`, State: { Running: x.running }, Config: { Labels: x.labels, Env: x.env } }])) : no();
    }
    if (a0 === 'volume' && a1 === 'inspect') { const v = st.volumes.get(args[2]); return v ? ok(JSON.stringify([{ Name: args[2], Labels: v.labels }])) : no(); }
    if (a0 === 'image' && a1 === 'inspect') {
      for (const [id, tags] of st.images) if (id === args[2] || tags.has(args[2])) return ok(JSON.stringify([{ Id: id }]));
      return no();
    }
    if (a0 === 'stop') { const x = byRef(args.at(-1)); if (!x) return no(); x.running = false; if (x.rm) st.containers.delete(x.id); return ok(); }
    if (a0 === 'start') { const x = byRef(args[1]); if (!x) return no(); x.running = true; return ok(); }
    if (a0 === 'rename') { const x = byRef(args[1]); if (!x || byRef(args[2])) return no('name in use'); x.name = args[2]; return ok(); }
    if (a0 === 'rm') { const x = byRef(args.at(-1)); if (!x) return no(); if (x.running && !args.includes('-f')) return no('running'); st.containers.delete(x.id); return ok(); }
    if (a0 === 'ps') {
      const f = []; for (let i = 0; i < args.length; i++) if (args[i] === '--filter') f.push(args[i + 1].replace(/^label=/, '').split('='));
      return ok([...st.containers.values()].filter((x) => f.every(([k, v]) => x.labels[k] === v)).map((x) => x.id).join('\n'));
    }
    if (a0 === 'volume' && a1 === 'create') {
      const labels = {}; for (let i = 2; i < args.length - 1; i++) if (args[i] === '--label') { const [k, v] = args[++i].split('='); labels[k] = v; }
      if (!st.volumes.has(args.at(-1))) vol(args.at(-1), {}, labels);
      return ok();
    }
    if (a0 === 'volume' && a1 === 'rm') { st.volumes.delete(args[2]); return ok(); }
    if (a0 === 'tag') { st.images.get(args[1]).add(args[2]); return ok(); }
    if (a0 === 'rmi') { for (const t of st.images.values()) t.delete(args.at(-1)); return ok(); }
    if (a0 === 'network' && a1 === 'inspect') { const n = st.networks.get(args.at(-1)); return n ? ok(args.includes('-f') ? (n['aura.system-id'] ?? '') : '[]') : no(); }
    if (a0 === 'network' && a1 === 'create') { const l = {}; for (let i = 2; i < args.length - 1; i++) if (args[i] === '--label') { const [k, v] = args[++i].split('='); l[k] = v; } st.networks.set(args.at(-1), l); return ok(); }
    if (a0 === 'network' && a1 === 'rm') { st.networks.delete(args.at(-1)); return ok(); }
    if (a0 === 'compose') {
      const project = args[args.indexOf('-p') + 1];
      const env = Object.fromEntries(readFileSync(args[args.indexOf('--env-file') + 1], 'utf8').trim().split('\n').map((l) => l.split('=')));
      if (!st.networks.has(`aura-${env.AURA_SCOPE}-net`)) return no('network not found');
      if (byRef(`aura-${env.AURA_SCOPE}-shell`)) return no('container name is already in use');
      const id = `new${String(++seq).padStart(61, '0')}`;
      c(id, `aura-${env.AURA_SCOPE}-shell`, { labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': 'aura-os' } });
      // The new kernel: owned survivors aside, it respawns the record's entries with its labels.
      const rec = JSON.parse(st.volumes.get(env.AURA_APP_DATA_VOLUME).files.get('aura/runtime-respawn.json') ?? '{"entries":[]}');
      for (const e of rec.entries) {
        c(`ni${String(++seq).padStart(62, '0')}`, `aura-${SCOPE}-x${seq}`, { labels: { 'aura.system-id': SID, 'aura.managed-by': 'auraos', 'aura.kind': 'instance', 'aura.app': e.appId, ...(e.owner ? { 'aura.owner': e.owner } : {}) } });
      }
      return ok();
    }
    if (a0 === 'exec') { const x = byRef(args[1]); return x?.running ? ok(JSON.stringify({ ok: true, waiting: [], systemId: SID })) : no(); }
    if (a0 === 'run') {
      const mounts = {}; for (let i = 0; i < args.length; i++) if (args[i] === '--mount') { const m = Object.fromEntries(args[i + 1].split(',').map((p) => p.split('='))); mounts[m.target] = m.source; }
      const script = args.at(-1);
      if (script.includes('tar ')) {
        const from = st.volumes.get(mounts['/from']); const to = st.volumes.get(mounts['/to']);
        to.files = new Map([...from.files].filter(([p]) => !volatile(p)));
        if (st.corruptCopy) to.files.delete([...to.files.keys()][0]);
        return ok();
      }
      if (script.includes('getfattr')) return ok(JSON.stringify(manifest(st.volumes.get(mounts['/v']))));
      if (script.includes('cat > "$f.tmp"')) { const rel = /f=\/v\/(\S+);/.exec(script)[1]; st.volumes.get(mounts['/v']).files.set(rel, input); return ok(); }
      if (script.startsWith('cat /v/')) { const rel = /^cat \/v\/(\S+)/.exec(script)[1]; return ok(st.volumes.get(mounts['/v'])?.files.get(rel) ?? ''); }
    }
    throw new Error(`fake docker: unhandled ${args.join(' ')}`);
  };
  return { st, c, vol, ops: { docker, now: () => 1_700_000_000_000, sleep: async () => {} } };
}

/** A legacy installation: shell, two app instances (one --rm), a sidecar, a pool instance; data + node-modules volumes. */
function legacy() {
  const f = fakeDocker();
  f.c('shell0', 'aura-shell');
  f.c('inst1', 'aura-io.x.a-1', { labels: { 'aura.app': 'io.x.a' } });
  f.c('inst2', 'aura-io.x.b-2', { labels: { 'aura.app': 'io.x.b', 'aura.owner': 'u-2' }, rm: true });
  f.c('side1', 'aura-io.x.a-1--db', { labels: { 'aura.parent': 'io.x.a-1' } });
  f.c('pool1', 'aura-io.x.a-p', { labels: { 'aura.app': 'io.x.a' } });
  f.c('other', 'unrelated');
  f.vol('aura_aura-app-data', { 'aura/system.json': `{"systemId":"${SID}"}`, 'kv/dump.rdb': 'rdb', 'home/default/x': 'x' });
  f.vol('aura_aura-node-modules', { 'node_modules/a/index.js': 'a' });
  return f;
}

function inventory(extra = {}) {
  const item = (ref, name, kind, evidence) => ({ ref, name, kind, current: { class: 'ambiguous', reason: 'unlabelled' }, evidence, dependencies: [], change: kind === 'volume' ? 'record' : 'recreate' });
  return {
    v: 1, inventoryId: 'f'.repeat(32), runtime: 'container', systemId: SID, scope: SCOPE, basis: 'offline', guard: { state: 'ok', conflicts: [] },
    counts: { owned: 0, foreign: 0, ambiguous: 7 },
    claim: { planId: 'p', runtime: 'container', systemId: SID, guard: 'ok', notFound: [], adoptable: 6, items: [
      item('container:shell0', 'aura-shell', 'shell', ['own-shell']),
      item('container:inst1', 'aura-io.x.a-1', 'instance', ['runtime-dir:io.x.a-1']),
      item('container:inst2', 'aura-io.x.b-2', 'instance', ['respawn-record:io.x.b-2', 'runtime-dir:io.x.b-2']),
      item('container:side1', 'aura-io.x.a-1--db', 'sidecar', ['sidecar-of-instance:io.x.a-1']),
      item('container:pool1', 'aura-io.x.a-p', 'instance', ['warm-pool:io.x.a-p']),
      item('volume:aura_aura-app-data', 'aura_aura-app-data', 'volume', ['mounted-by-own-shell']),
      { ...item('container:zz', 'aura-old', 'instance', []), refusal: { code: 'no-evidence', message: 'x' } },
    ] },
    unreferenced: [{ ref: 'container:zz', name: 'aura-old', kind: 'instance', reason: 'unlabelled', why: 'no persisted state of this installation references it' }],
    owned: [], collisions: [], foreign: [], gc: { items: [], protected: [], skipped: { foreign: 0, ambiguous: 1 } },
    evidence: { instances: 3, users: 1, sources: {} }, ...extra,
  };
}

const COMPOSE = 'services:\n  aura-os:\n    container_name: aura-${AURA_SCOPE:?scope}-shell\n';

function setup(f, inv = inventory()) {
  const dir = mkdtempSync(join(tmpdir(), 'd121-mig-'));
  mkdirSync(join(dir, 'aura/release'), { recursive: true });
  writeFileSync(join(dir, 'aura/release/compose.env'), 'COMPOSE_PROJECT_NAME=aura\nAURA_APP_DATA_VOLUME=aura_aura-app-data\nAURA_PORT=3000\n');
  const made = planFrom(inv, {
    release: 'r2', releaseRecord: { images: { shell: 'aura-shell:r2', base: 'aura-base:r2' } }, legacyCurrent: 'r1',
    composeEnv: { COMPOSE_PROJECT_NAME: 'aura', AURA_APP_DATA_VOLUME: 'aura_aura-app-data', AURA_PORT: '3000', SECRETISH: 'x' },
    composeFile: COMPOSE, imageId: IMG, nodeModulesVolume: 'aura_aura-node-modules',
    inspect: (id) => JSON.parse(f.ops.docker(['container', 'inspect', id]).stdout || '[{}]')[0],
  });
  savePlan(dir, made);
  return { dir, made };
}

/** The daemon state that matters (ids of fresh containers normalised). */
function endState(f) {
  const cs = [...f.st.containers.values()].map((x) => `${x.id.startsWith('n') ? x.id.slice(0, 2) : x.id}:${x.name.replace(/x\d+$/, 'x')}:${x.running ? 'up' : 'down'}:${x.labels['aura.app'] ?? ''}`).sort();
  const vs = [...f.st.volumes.entries()].map(([n, v]) => `${n}:${[...v.files.keys()].filter((p) => !p.startsWith(MIGRATION_DIR)).sort().join(',')}`).sort();
  const is = [...f.st.images.entries()].map(([id, t]) => `${id.slice(7, 10)}:${[...t].sort().join(',')}`);
  const ns = [...f.st.networks.keys()].sort();
  return { cs, vs, is, ns };
}
const opts = { lock: false, bootTimeoutMs: 0, recreateTimeoutMs: 0 };

test('D121 O11 plan: only the claim moves; ambiguous listed; names scoped; the digest binds', () => {
  const f = legacy();
  const { made } = setup(f);
  const p = made.plan;
  assert.equal(made.id, `d121-${made.planDigest.slice(0, 12)}`);
  assert.deepEqual(p.workloads.map((w) => w.id), ['inst1', 'inst2', 'pool1', 'side1']);
  assert.equal(p.workloads.find((w) => w.id === 'inst2').instanceId, 'io.x.b-2');
  assert.equal(p.workloads.find((w) => w.id === 'pool1').pool, true);
  assert.deepEqual(p.volumes, [{ from: 'aura_aura-app-data', to: `aura-${SCOPE}-app-data` }, { from: 'aura_aura-node-modules', to: `aura-${SCOPE}-node-modules` }]);
  assert.deepEqual(p.ambiguous.map((a) => a.ref), ['container:zz']);
  assert.equal(p.target.renameLegacyShell, false, 'O3: the new shell is aura-<scope>-shell, the legacy one keeps its name');
  assert.equal(p.target.containerName, `aura-${SCOPE}-shell`);
  assert.deepEqual(p.target.env, { AURA_PORT: '3000' }, 'only the named compose keys carry over');
  assert.equal(scopedVolumeName('pgdata', 'aura', SCOPE), `aura-${SCOPE}-pgdata`);
  assert.equal(scopedVolumeName('aura_aura-node-modules', 'aura', SCOPE), `aura-${SCOPE}-node-modules`);
  assert.throws(() => planFrom(inventory({ guard: { state: 'duplicate-identity', conflicts: [] } }), { release: 'r2', composeEnv: {}, inspect: () => ({}) }), /guard/);
});

test('D121 O11 run: quiesce → copy+verify → retag → project → first boot → recreate; journal on legacy + new; legacy untouched', async () => {
  const f = legacy();
  const { dir, made } = setup(f);
  const before = new Map([...f.st.volumes.get('aura_aura-app-data').files]);
  const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  assert.equal(j.state, 'applied');
  assert.deepEqual(j.steps.map((s) => s.id), STEPS);
  assert.ok(j.steps.every((s) => s.state === 'applied'));
  // Quiesce journaled the --rm workload's inspect JSON before it vanished.
  assert.equal(j.steps[0].pre.workloads.find((w) => w.id === 'inst2').inspect.Name, '/aura-io.x.b-2');
  assert.equal(f.st.containers.has('inst2'), false);
  // Legacy data volume: byte-identical (only the job's own journal dir lives there besides).
  assert.deepEqual(new Map([...f.st.volumes.get('aura_aura-app-data').files]), before);
  const nv = f.st.volumes.get(`aura-${SCOPE}-app-data`);
  assert.equal(nv.labels['aura.system-id'], SID);
  assert.match(nv.files.get('aura/release/compose.env'), new RegExp(`COMPOSE_PROJECT_NAME=aura-${SCOPE}\n`));
  assert.doesNotMatch(nv.files.get('aura/release/compose.env'), /SECRETISH/);
  assert.equal(JSON.parse(nv.files.get(`${MIGRATION_DIR}/${made.id}.json`)).state, 'applied', 'journal mirrored onto the new volume');
  assert.equal(JSON.parse(readFileSync(join(dir, MIGRATION_DIR, `${made.id}.json`), 'utf8')).state, 'applied', 'journal on the legacy volume');
  // Respawn: the two instances that ran (not the pool one).
  assert.deepEqual(JSON.parse(nv.files.get('aura/runtime-respawn.json')).entries.map((e) => e.formerInstanceId).sort(), ['io.x.a-1', 'io.x.b-2']);
  assert.ok(f.st.images.get(IMG).has(`aura-${SCOPE}-shell:r2`) && f.st.images.get(IMG).has('aura-shell:r2'), 'scoped tag added, legacy tag kept');
  assert.equal(f.st.containers.get('shell0').name, 'aura-shell', 'the legacy shell keeps its name (rollback point)');
  assert.equal(f.st.networks.get(`aura-${SCOPE}-net`)['aura.system-id'], SID, 'the labelled installation network');
  assert.match(nv.files.get('aura/release/compose.env'), new RegExp(`AURA_SCOPE=${SCOPE}\n[\\s\\S]*AURA_APP_DATA_VOLUME=aura-${SCOPE}-app-data|AURA_APP_DATA_VOLUME=aura-${SCOPE}-app-data[\\s\\S]*AURA_SCOPE=${SCOPE}`));
  assert.equal(f.st.containers.get('shell0').running, false);
  assert.equal(f.st.containers.get('other').running, true, 'unclaimed resources untouched');
  // Idempotent: a second run is a no-op.
  const calls = f.st.calls;
  assert.equal((await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts })).state, 'applied');
  assert.ok(f.st.log.slice(-(f.st.calls - calls)).every((l) => !/^(stop|start|rm|rename|compose|tag|volume create)/.test(l)), 'a finished job resumed changes nothing');
  rmSync(dir, { recursive: true, force: true });
});

test('D121 O11 quiesce shell-first (PLAN O11-Q): the respawn record the recreate uses holds EVERY claimed workload that ran, even one the kernel dropped', async () => {
  const f = legacy();
  const { dir, made } = setup(f);
  // The kernel's frozen record lost io.x.b-2 (a reconcile drop before the freeze) and holds another, unclaimed entry.
  mkdirSync(join(dir, 'aura'), { recursive: true });
  writeFileSync(join(dir, 'aura/runtime-respawn.json'), JSON.stringify({ v: 1, entries: [
    { installationId: null, appId: 'io.x.a', formerInstanceId: 'io.x.a-1', state: 'started' },
    { installationId: null, appId: 'io.y.keep', formerInstanceId: 'io.y.keep-1', state: 'started' },
  ] }));
  const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  assert.equal(j.state, 'applied');
  assert.equal(j.steps[0].id, 'quiesce');
  const ran = j.steps[0].pre.workloads.filter((w) => w.running).map((w) => w.id);
  const ids = JSON.parse(f.st.volumes.get(`aura-${SCOPE}-app-data`).files.get('aura/runtime-respawn.json')).entries.map((e) => e.formerInstanceId);
  for (const w of made.plan?.workloads ?? []) if (w.kind === 'instance' && !w.pool && ran.includes(w.id)) assert.ok(ids.includes(w.instanceId), `${w.instanceId} in the respawn record`);
  assert.deepEqual([...new Set(ids)].sort(), ['io.x.a-1', 'io.x.b-2', 'io.y.keep-1'], 'every claimed instance that ran once, the kernel\'s other entries kept');
  rmSync(dir, { recursive: true, force: true });
});

test('D121 O11 crash injection: a crash at EVERY docker call (failed or mid-step) → resume reaches the same end state', async () => {
  const ref = legacy();
  const r = setup(ref);
  await run(r.dir, { id: r.made.id, planDigest: r.made.planDigest, ops: ref.ops, ...opts });
  const want = endState(ref);
  const total = ref.st.calls;
  assert.ok(total > 30);
  for (const midStep of [false, true]) {
    for (let n = 1; n <= total; n++) {
      const f = legacy();
      const { dir, made } = setup(f);
      f.st.crashAt = f.st.calls + n;
      // A crash inside the best-effort journal mirror is not fatal; every other one is.
      await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }).catch(() => {});
      if (midStep) {
        // What a killed process leaves: the step `applying`, the journal `running` (no failure recorded).
        const file = join(dir, MIGRATION_DIR, `${made.id}.json`);
        const jf = JSON.parse(readFileSync(file, 'utf8'));
        for (const s of jf.steps) if (s.state === 'failed') { s.state = 'applying'; delete s.error; }
        if (jf.state === 'failed') jf.state = 'running';
        writeFileSync(file, JSON.stringify(jf));
      }
      f.st.crashAt = -1;
      const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
      assert.equal(j.state, 'applied', `crash at call ${n}`);
      assert.deepEqual(endState(f), want, `crash at call ${n} (${midStep ? 'killed' : 'failed'}): same end state`);
      assert.equal([...f.st.containers.values()].filter((x) => x.labels['aura.kind'] === 'instance').length, 2, `no double recreation (call ${n})`);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('D121 O11 rollback R-a from every step: the legacy installation runs again on untouched volumes', async () => {
  const pristine = legacy();
  const startState = endState(pristine);
  for (let k = 1; k <= STEPS.length; k++) {
    const f = legacy();
    const { dir, made } = setup(f);
    // Stop after step k: a crash on the first docker call of step k+1 while it is `applying` (k = all: none).
    const kill = STEPS[k];
    if (kill) {
      const real = f.ops.docker; let armed = false;
      f.ops.docker = (a, o) => {
        if (!armed) {
          const jf = (() => { try { return JSON.parse(readFileSync(join(dir, MIGRATION_DIR, `${made.id}.json`), 'utf8')); } catch { return null; } })();
          if (jf?.steps.find((s) => s.id === kill)?.state === 'applying') { armed = true; throw new Crash(`crash in ${kill}`); }
        }
        return real(a, o);
      };
      await assert.rejects(run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }));
      f.ops.docker = real;
    } else {
      await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
    }
    const rb = await rollback(dir, { id: made.id, ops: f.ops, ...opts });
    assert.equal(rb.state, 'rolled-back');
    const got = endState(f);
    // The --rm workload is gone once quiesce stopped it (its record is the journaled inspect); all else as before.
    assert.deepEqual(got.cs, startState.cs.filter((x) => !x.startsWith('inst2:')), `R-a after ${STEPS[k - 1]}`);
    assert.deepEqual(got.vs, startState.vs, `R-a after ${STEPS[k - 1]}: new volumes removed, legacy unchanged`);
    assert.deepEqual(got.is, startState.is, `R-a after ${STEPS[k - 1]}: scoped tag removed`);
    assert.deepEqual(got.ns, startState.ns, `R-a after ${STEPS[k - 1]}: the new installation network removed`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D121 O11 failed verification: a differing manifest fails copy-volumes; nothing boots; R-a is lossless', async () => {
  const f = legacy();
  const start = endState(f);
  const { dir, made } = setup(f);
  f.st.corruptCopy = true;
  await assert.rejects(run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }), /verification failed/);
  assert.ok(!f.st.log.some((l) => l.startsWith('compose')), 'no first boot after a failed verification');
  await rollback(dir, { id: made.id, ops: f.ops, ...opts });
  assert.deepEqual(endState(f).vs, start.vs);
  assert.equal(f.st.containers.get('shell0').running, true);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 O11 acceptance: report checks + ambiguous items; finalize only with the kernel record; no rollback after; legacy kept (retention)', async () => {
  const f = legacy();
  const { dir, made } = setup(f);
  await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  const rep = await report(dir, { id: made.id, ops: f.ops });
  assert.deepEqual(rep.checks.map((c) => [c.id, c.ok]), [['completion', true], ['integrity', true], ['ownership', true], ['readiness', true], ['rollback-available', true]]);
  assert.equal(rep.ok, true);
  assert.match(rep.reportDigest, /^[0-9a-f]{32}$/);
  assert.deepEqual(rep.ambiguous.map((a) => [a.ref, a.why, a.decisions]), [['container:zz', 'no persisted state of this installation references it', ['adopt', 'manual-removal']]]);
  assert.ok(f.st.volumes.get(`aura-${SCOPE}-app-data`).files.has(`${MIGRATION_DIR}/${made.id}.report.json`), 'report on the new volume for the kernel');
  // Never inferred: a green report alone does not finalize.
  await assert.rejects(finalize(dir, { id: made.id, ops: f.ops }), /no owner acceptance/);
  // The kernel's acceptance record (written by the owner's fresh-auth accept) for another plan is refused.
  const nv = f.st.volumes.get(`aura-${SCOPE}-app-data`);
  nv.files.set(`${MIGRATION_DIR}/${made.id}.accepted.json`, JSON.stringify({ journalId: made.id, planDigest: 'x'.repeat(32) }));
  await assert.rejects(finalize(dir, { id: made.id, ops: f.ops }), /another plan/);
  nv.files.set(`${MIGRATION_DIR}/${made.id}.accepted.json`, JSON.stringify({ journalId: made.id, planDigest: made.planDigest, reportDigest: rep.reportDigest, acceptedAt: 'now' }));
  // After acceptance: no rollback (roll forward; D70 restore last resort).
  await assert.rejects(rollback(dir, { id: made.id, ops: f.ops, ...opts }), /no rollback after acceptance/);
  const fin = await finalize(dir, { id: made.id, ops: f.ops });
  assert.equal(fin.state, 'finalized');
  await assert.rejects(rollback(dir, { id: made.id, ops: f.ops, ...opts }), /finalized/);
  // Retention (OQ-6 a): the legacy shell, volumes and tags stay until the A4 cleanup.
  assert.ok(f.st.containers.has('shell0') && f.st.volumes.has('aura_aura-app-data') && f.st.volumes.has('aura_aura-node-modules') && f.st.images.get(IMG).has('aura-shell:r2'));
  assert.equal(readPlan(dir, made.id).planDigest, made.planDigest);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 O11 resume refuses another plan digest', async () => {
  const f = legacy();
  const { dir, made } = setup(f);
  await assert.rejects(run(dir, { id: made.id, planDigest: '0'.repeat(32), ops: f.ops, ...opts }), /not the approved/);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 O11 kernel acceptance: the runtime checks the job\'s report (digest, checks, guard, a decision per ambiguous item) and records it once', async () => {
  const { acceptMigration, migrationStatus, verifiedReport } = await import('../dist/runtimes/container/migration.js');
  const f = legacy();
  const { dir, made } = setup(f);
  await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  const rep = await report(dir, { id: made.id, ops: f.ops });
  // The new installation's /data: what the job wrote onto the new volume.
  const data = mkdtempSync(join(tmpdir(), 'd121-new-'));
  for (const [p, x] of f.st.volumes.get(`aura-${SCOPE}-app-data`).files) { mkdirSync(join(data, p, '..'), { recursive: true }); writeFileSync(join(data, p), x); }
  const st = migrationStatus(data);
  assert.deepEqual(st.map((s) => [s.journalId, s.state, s.report?.reportDigest, s.acceptance]), [[made.id, 'applied', rep.reportDigest, null]]);
  assert.ok(verifiedReport(st[0].report), 'the job\'s digest recomputes in the kernel (one canon)');
  const req = { journalId: made.id, reportDigest: rep.reportDigest, decisions: { 'container:zz': 'manual-removal' }, actor: 'user:u-1' };
  assert.throws(() => acceptMigration(data, { ...req, decisions: {} }, { guard: 'ok' }), (e) => e.code === 'runtime-migration-decisions');
  assert.throws(() => acceptMigration(data, { ...req, decisions: { 'container:zz': 'delete' } }, { guard: 'ok' }), (e) => e.code === 'runtime-migration-decisions');
  assert.throws(() => acceptMigration(data, { ...req, reportDigest: '0'.repeat(32) }, { guard: 'ok' }), (e) => e.code === 'runtime-migration-report-changed');
  assert.throws(() => acceptMigration(data, req, { guard: 'duplicate-identity' }), (e) => e.code === 'runtime-migration-guard');
  // A tampered report (a failed check flipped to ok) no longer verifies.
  const rf = join(data, MIGRATION_DIR, `${made.id}.report.json`);
  const orig = readFileSync(rf, 'utf8');
  writeFileSync(rf, orig.replace('"generatedAt"', '"x": 1, "generatedAt"'));
  assert.throws(() => acceptMigration(data, req, { guard: 'ok' }), (e) => e.code === 'runtime-migration-report-changed');
  writeFileSync(rf, orig);
  const rec = acceptMigration(data, req, { guard: 'ok', now: () => 0 });
  assert.equal(rec.permission, 'runtime.migration.accept');
  assert.equal(rec.actor, 'user:u-1');
  assert.deepEqual(rec.decisions, { 'container:zz': 'manual-removal' });
  assert.equal(acceptMigration(data, req, { guard: 'ok' }).again, true, 'the same report again: the existing record');
  assert.throws(() => acceptMigration(data, { ...req, reportDigest: 'f'.repeat(32) }, { guard: 'ok' }), (e) => e.code === 'runtime-migration-accepted');
  // The job's finalize reads exactly this record.
  f.st.volumes.get(`aura-${SCOPE}-app-data`).files.set(`${MIGRATION_DIR}/${made.id}.accepted.json`, readFileSync(join(data, MIGRATION_DIR, `${made.id}.accepted.json`), 'utf8'));
  assert.equal((await finalize(dir, { id: made.id, ops: f.ops })).state, 'finalized');
  // A journal that is not applied cannot be accepted.
  const jf = join(data, MIGRATION_DIR, `${made.id}.json`);
  rmSync(join(data, MIGRATION_DIR, `${made.id}.accepted.json`));
  writeFileSync(jf, readFileSync(jf, 'utf8').replace('"state": "applied"', '"state": "failed"'));
  assert.throws(() => acceptMigration(data, req, { guard: 'ok' }), (e) => e.code === 'runtime-migration-not-ready');
  rmSync(dir, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true });
});

// Exceptions audit F3: the Redis→Valkey recovery container (os/migrate-redis-to-valkey.mjs recover)
// gets only the quarantine dir, never `--volumes-from` the shell (its socket, /workspace), from a
// digest-pinned image, with no capabilities and no-new-privileges.
test('Redis→Valkey recovery container: only the quarantine dir, pinned image, no caps (audit F3)', async () => {
  const { recoverRunArgs, quarantineMount, RECOVER_IMAGE, RECOVER_DIR } = await import('../../../os/kv-recover-args.mjs');
  const mounts = [
    { Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' },
    { Type: 'bind', Source: '/srv/auraos', Destination: '/workspace' },
    { Type: 'volume', Name: 'aura-s1-app-data', Source: '/var/lib/docker/volumes/aura-s1-app-data/_data', Destination: '/data' },
  ];
  const args = recoverRunArgs({ name: 'aura-kv-recover', shell: 'aura-s1-shell', mounts, quarantineDir: '/data/kv.redis-20261202T000000Z', port: 41855 });
  const flat = args.join(' ');
  assert.ok(!flat.includes('--volumes-from') && !flat.includes('docker.sock') && !flat.includes('/workspace'), flat);
  assert.deepEqual(args.filter((a, i) => args[i - 1] === '--mount'),
    [`type=volume,source=aura-s1-app-data,target=${RECOVER_DIR},volume-subpath=kv.redis-20261202T000000Z`]);
  assert.match(RECOVER_IMAGE, /^redis:8\.\d+\.\d+-bookworm@sha256:[0-9a-f]{64}$/);
  assert.ok(flat.includes(`--cap-drop ALL --security-opt no-new-privileges`));
  assert.ok(flat.includes(`--network container:aura-s1-shell ${RECOVER_IMAGE}`));
  assert.ok(flat.endsWith(`--dir ${RECOVER_DIR} --appendonly yes`));
  // The AURA_APP_DATA_VOLUME override names the /data volume; a bind-mounted /data lends a subdir bind.
  assert.deepEqual(quarantineMount(mounts, '/data/kv.redis-x', 'override-vol'), ['--mount', `type=volume,source=override-vol,target=${RECOVER_DIR},volume-subpath=kv.redis-x`]);
  assert.deepEqual(quarantineMount([{ Type: 'bind', Source: '/host/data', Destination: '/data' }], '/data/kv.redis-x'),
    ['--mount', `type=bind,source=/host/data/kv.redis-x,target=${RECOVER_DIR}`]);
  // Refused: outside every mount, the mount root itself, traversal, a comma (mount option injection).
  assert.throws(() => quarantineMount(mounts, '/tmp/kv.redis-x'), /on no mount/);
  assert.throws(() => quarantineMount(mounts, '/data'), /not below/);
  assert.throws(() => quarantineMount(mounts, '/data/../workspace/x'), /not below|on no mount/);
  assert.throws(() => quarantineMount(mounts, '/data/kv.redis-x,readonly=false'), /comma/);
});
