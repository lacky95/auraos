// D121 O11: the D-4 switch job (os/release/migrate-d121.mjs) on the shared step journal (system/stepJournal.ts),
// against a fake Docker daemon. PLAN §4.1 "Migration journal (O11)": a crash at every point → resume reaches the
// same end state; R-a from every step restores the legacy installation; the journal lives on the legacy volume
// and is mirrored onto the new one; failed verification; no rollback after acceptance, no finalize without it;
// legacy resources kept after acceptance (retention until A4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRespawnRecord } from '../dist/runtimes/respawn.js';
import {
  DEV_STEPS, MANIFEST_VERSION, MIGRATION_DIR, STEPS, VOLATILE, checkoutFacts, composeFilesOf, developerSource, dotenvText, finalize, planFrom, readPlan, report, rollback, run, savePlan,
  scopedVolumeName, helperName,
  holderContainerGone, removeContainer, RM_GONE_POLLS, dockerOps, writeToVolume,
} from '../../../os/release/migrate-d121.mjs';

const SID = '6f1c2b9e-4d3a-4e5f-8a7b-1c2d3e4f5a6b';
const SCOPE = '1ed9012b';
const IMG = `sha256:${'a'.repeat(64)}`;
const DEVIMG = `sha256:${'d'.repeat(64)}`;
const BASE0 = `sha256:${'b'.repeat(64)}`; // aura-base before the window (the legacy checkout's build)
const BASE1 = `sha256:${'c'.repeat(64)}`; // aura-base the window's build makes
const C0 = '0'.repeat(40); // the checkout's HEAD (the legacy revision)
const C1 = '1'.repeat(40); // the release's commit (a fast-forward of C0)
const hex = (s) => createHash('sha256').update(s).digest('hex');

class Crash extends Error {}

/** A fake daemon: containers, volumes (file maps), images; the new shell's "kernel" respawns from the record. */
function fakeDocker() {
  const st = {
    containers: new Map(), volumes: new Map(), images: new Map([[IMG, new Set(['aura-shell:r2'])]]),
    networks: new Map(), corruptCopy: false, crashAt: -1, calls: 0, log: [],
  };
  const c = (id, name, o = {}) => st.containers.set(id, { id, name, running: o.running ?? true, labels: o.labels ?? {}, env: o.env ?? [], rm: o.rm ?? false, mounts: o.mounts ?? [] });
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
  st.shells = new Map();
  // The new shell's start. Normal: release-entry.sh holds without a readable pointer, and tries again. The kernel then
  // respawns what its record names, read by the kernel's own reader (anything it cannot read is no entry).
  const boot = (id) => {
    const sh = st.shells.get(id);
    if (!sh || sh.booted) return sh?.booted ?? true;
    const files = st.volumes.get(sh.volume).files;
    if (sh.normal) { try { if (!JSON.parse(files.get('aura/release/pointer.json')).current) return false; } catch { return false; } }
    sh.booted = true;
    const at = mkdtempSync(join(tmpdir(), 'd121-kernel-'));
    if (files.has('aura/runtime-respawn.json')) { mkdirSync(join(at, 'aura')); writeFileSync(join(at, 'aura/runtime-respawn.json'), files.get('aura/runtime-respawn.json')); }
    const rec = readRespawnRecord(at);
    rmSync(at, { recursive: true, force: true });
    const own = (app, logical) => ({ 'aura.system-id': SID, 'aura.managed-by': 'auraos', 'aura.kind': 'instance', 'aura.app': app, 'aura.logical': logical });
    // As the kernel does: a disabled or blocked app is skipped; every spawn is labelled with its owner (no owner named:
    // the owner's id), a warm-pool member handed out for a start is not.
    for (const e of rec.entries) {
      if (st.skips?.has(e.appId)) continue;
      if (st.proot?.has(e.appId)) { (st.prootLive ??= []).push({ installationId: null, appId: e.appId, formerInstanceId: `${e.appId}-${++seq}`, state: 'resumed', owner: e.owner ?? 'default' }); continue; }
      c(`ni${String(++seq).padStart(62, '0')}`, `aura-${SCOPE}-x${seq}`, { mounts: sh.mounts, labels: { ...own(e.appId, `${e.appId}-${seq}`), ...(st.fromPool?.has(e.appId) ? {} : { 'aura.owner': e.owner ?? 'default' }) } });
    }
    for (const app of st.pools ?? []) c(`np${String(++seq).padStart(62, '0')}`, `aura-${SCOPE}-p${seq}`, { mounts: sh.mounts, labels: own(app, `${app}-idle`) });
    return true;
  };
  const docker = (args, { input } = {}) => {
    st.calls++;
    if (st.calls === st.crashAt) throw new Crash(`crash at docker call ${st.calls}`);
    st.log.push(args.join(' '));
    const [a0, a1] = args;
    if (a0 === 'container' && a1 === 'inspect') {
      const x = byRef(args[2]);
      return x ? ok(JSON.stringify([{ Id: x.id, Name: `/${x.name}`, State: { Running: x.running, StartedAt: x.startedAt ?? '2020-01-01T00:00:00Z' }, Config: { Labels: x.labels, Env: x.env }, Mounts: x.mounts }])) : no();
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
    if (a0 === 'volume' && a1 === 'rm') { if ([...st.containers.values()].some((x) => x.mounts.some((m) => m.Name === args[2]))) return no('volume is in use'); st.volumes.delete(args[2]); return ok(); }
    // Docker 29 (containerd image store), as probed on vm6: a plain tag moves and the old image stays dangling; rmi of the
    // last tag deletes the image; `image prune` deletes every untagged image.
    if (a0 === 'tag') { const src = [...st.images.keys()].find((id) => id === args[1] || st.images.get(id).has(args[1])); if (!src) return no('No such image'); for (const t of st.images.values()) t.delete(args[2]); st.images.get(src).add(args[2]); return ok(); }
    if (a0 === 'rmi') { for (const [id, t] of st.images) if (t.delete(args.at(-1)) && !t.size) st.images.delete(id); return ok(); }
    if (a0 === 'image' && a1 === 'prune') { for (const [id, t] of st.images) if (!t.size) st.images.delete(id); return ok(); }
    if (a0 === 'network' && a1 === 'inspect') { const n = st.networks.get(args.at(-1)); return n ? ok(args.includes('-f') ? (n['aura.system-id'] ?? '') : '[]') : no(); }
    if (a0 === 'network' && a1 === 'create') { const l = {}; for (let i = 2; i < args.length - 1; i++) if (args[i] === '--label') { const [k, v] = args[++i].split('='); l[k] = v; } st.networks.set(args.at(-1), l); return ok(); }
    if (a0 === 'network' && a1 === 'rm') { st.networks.delete(args.at(-1)); return ok(); }
    if (a0 === 'network' && a1 === 'ls') {
      const f = args[args.indexOf('--filter') + 1].replace(/^label=/, '').split('=');
      return ok([...st.networks.entries()].filter(([, l]) => l[f[0]] === f[1]).map(([n]) => n).join('\n'));
    }
    if (a0 === 'compose') {
      const project = args[args.indexOf('-p') + 1];
      const env = Object.fromEntries(readFileSync(args[args.indexOf('--env-file') + 1], 'utf8').trim().split('\n').map((l) => l.split('=')));
      if (args.includes('build')) {
        st.images.set(DEVIMG, new Set([...(st.images.get(DEVIMG) ?? []), `aura-${env.AURA_SCOPE}-shell:dev`]));
        // The build re-points the shared tag; containerd's image store DROPS the old image when that was its only tag.
        for (const [id, t] of st.images) if (t.delete('aura-base') && !t.size) st.images.delete(id);
        st.images.set(BASE1, new Set([...(st.images.get(BASE1) ?? []), 'aura-base']));
        return ok();
      }
      env.AURA_APP_DATA_VOLUME ??= `aura-${env.AURA_SCOPE}-app-data`; // the Developer compose derives it from the scope
      if (args.includes('--project-directory')) {
        // The Developer compose file owns its networks (and refuses an existing one it did not create).
        const n = st.networks.get(`aura-${env.AURA_SCOPE}-net`);
        if (n && n['com.docker.compose.network'] !== 'aura-net') return no('network was found but has incorrect label com.docker.compose.network');
        st.networks.set(`aura-${env.AURA_SCOPE}-net`, { 'aura.system-id': env.AURA_SYSTEM_ID, 'com.docker.compose.project': project, 'com.docker.compose.network': 'aura-net' });
        st.networks.set(`${project}_default`, { 'com.docker.compose.project': project, 'com.docker.compose.network': 'default' });
      }
      if (!st.networks.has(`aura-${env.AURA_SCOPE}-net`)) return no('network not found');
      if (byRef(`aura-${env.AURA_SCOPE}-shell`)) return no('container name is already in use');
      const normal = !args.includes('--project-directory');
      // docker-compose.release.yml: `${AURA_BIND:?...}`, `${AURA_PROOT_HOST:?...}`.
      if (normal) for (const k of ['AURA_BIND', 'AURA_PROOT_HOST']) if (!env[k]) return no(`required variable ${k} is missing a value`);
      const id = `new${String(++seq).padStart(61, '0')}`;
      const mounts = [{ Type: 'volume', Name: env.AURA_APP_DATA_VOLUME, Destination: '/data' }];
      c(id, `aura-${env.AURA_SCOPE}-shell`, { mounts, labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': 'aura-os', 'aura.system-id': env.AURA_SYSTEM_ID, 'aura.managed-by': 'auraos', 'aura.kind': 'shell', 'aura.logical': 'shell' } });
      st.shells.set(id, { normal, volume: env.AURA_APP_DATA_VOLUME, mounts, booted: false });
      boot(id);
      return ok();
    }
    // The new kernel's boot status (aura/boot/status.json), read with cat: a boot after the switch, ready, no services waiting.
    if (a0 === 'exec' && args.at(-1) === '/data/aura/warm-pool.json') return st.poolFile ? st.poolFile() : ok(JSON.stringify((st.pools ?? []).map((a) => `${a}-idle`)));
    // The new kernel's respawn record: every healthy instance, container or PRoot, but no idle pool member, service or
    // autoStart app. `st.unhealthy(x)`: runs, its health check has not passed. `st.kernelRecord`: another answer.
    if (a0 === 'exec' && args.at(-1) === '/data/aura/runtime-respawn.json') {
      if (args[2] === 'stat') return ok(`${st.recordTime ?? 1_700_000_000}\n`);
      if (st.kernelRecord) return st.kernelRecord();
      const live = [...st.containers.values()].filter((x) => x.running && x.labels['aura.system-id'] === SID && x.labels['aura.kind'] === 'instance' && !x.id.startsWith('np')
        && !st.unhealthy?.(x) && !st.autoStart?.has(x.labels['aura.app']) && !(x.labels['aura.app'] in (st.services ?? {})));
      return ok(JSON.stringify({ v: 1, entries: [...live.map((x) => ({ installationId: null, appId: x.labels['aura.app'], formerInstanceId: x.labels['aura.logical'], state: 'resumed', owner: x.labels['aura.owner'] ?? 'default', adoptable: true })), ...(st.prootLive ?? [])] }));
    }
    if (a0 === 'exec' && args[2] === 'sh') return st.autoStart?.has(args.at(-1)) ? ok('{"autoStart":true}') : no();
    if (a0 === 'logs') return ok(st.logs ?? '');
    if (a0 === 'exec') { const x = byRef(args[1]); return x?.running && args[2] === 'cat' && boot(x.id) ? ok(JSON.stringify({ startedAt: '2100-01-01T00:00:00.000Z', kernelReadyAt: '2100-01-01T00:00:01.000Z', services: st.services ?? {}, systemId: SID })) : no(); }
    if (a0 === 'run') {
      const mounts = {}; for (let i = 0; i < args.length; i++) if (args[i] === '--mount') { const m = Object.fromEntries(args[i + 1].split(',').map((p) => p.split('='))); mounts[m.target] = m.source; }
      const script = args.at(-1);
      if (script.includes('tar ') && st.noDisk) return { status: 28, stdout: '', stderr: 'not enough disk for x' };
      if (script.includes('tar ')) {
        const from = st.volumes.get(mounts['/from']); const to = st.volumes.get(mounts['/to']);
        to.files = new Map([...from.files].filter(([p]) => !volatile(p)));
        if (st.corruptCopy) to.files.delete([...to.files.keys()][0]);
        return ok();
      }
      if (script.includes('getfattr')) return ok(JSON.stringify(manifest(st.volumes.get(mounts['/v']))));
      if (script.includes('cat > "$f.tmp"')) {
        // The script itself runs. As Docker does it: without -i the container's stdin is empty, whatever the client was given.
        const rel = /f=\/v\/(\S+);/.exec(script)[1];
        const files = st.volumes.get(mounts['/v']).files;
        const v = mkdtempSync(join(tmpdir(), 'd121-v-'));
        if (files.has(rel)) { mkdirSync(join(v, rel, '..'), { recursive: true }); writeFileSync(join(v, rel), files.get(rel)); }
        const stdin = args.includes('-i') ? (st.garble?.(rel, input) ?? input ?? '') : '';
        const r = spawnSync('sh', ['-c', script.replaceAll('/v/', `${v}/`).replace(/; sync$/, '')], { input: stdin, encoding: 'utf8' });
        if (existsSync(join(v, rel))) files.set(rel, readFileSync(join(v, rel), 'utf8'));
        if (existsSync(join(v, `${rel}.tmp`))) files.set(`${rel}.tmp`, 'left');
        rmSync(v, { recursive: true, force: true });
        return { status: r.status, stdout: r.stdout, stderr: r.stderr };
      }
      if (script.startsWith('cat /v/')) { const rel = /^cat \/v\/(\S+)/.exec(script)[1]; return ok(st.volumes.get(mounts['/v'])?.files.get(rel) ?? ''); }
    }
    throw new Error(`fake docker: unhandled ${args.join(' ')}`);
  };
  // The Developer checkout's git (a model: HEAD, branch, the commits it has, tracked changes).
  st.git = { head: C0, ref: 'refs/heads/main', has: new Set([C0, C1]), dirty: false, calls: [] };
  const git = (dir, args) => {
    st.calls++;
    if (st.calls === st.crashAt) throw new Crash(`crash at git call ${st.calls}`);
    const g = st.git; g.calls.push(args.join(' '));
    const [a0] = args[0] === '--no-optional-locks' ? args.slice(1) : args;
    if (a0 === 'rev-parse') return ok(`${g.head}\n`);
    if (a0 === 'symbolic-ref') return g.ref ? ok(`${g.ref}\n`) : no('');
    if (a0 === 'status') return ok(g.dirty ? ' M package.json\n' : '');
    if (a0 === 'cat-file') return g.has.has(args[2].replace('^{commit}', '')) ? ok() : no();
    if (a0 === 'merge-base') return (args[2] === C0 && args[3] === C1) || args[2] === args[3] ? ok() : no('');
    if (a0 === 'show') return ok(args[1] === 'HEAD:package.json' ? (g.pkg ?? '{"name":"aura","version":"0.0.72"}') : COMPOSE);
    if (a0 === 'merge' || a0 === 'checkout' || a0 === 'reset') { if (g.dirty) return no('local changes'); g.head = args.at(-1); if (a0 === 'checkout') g.ref = null; return ok(); }
    throw new Error(`fake git: unhandled ${args.join(' ')}`);
  };
  // os/developer-env.sh record (when the checkout has it): appends the two D117.6 keys like the real one.
  const sh = (args) => { st.calls++; st.log.push(`sh ${args.slice(1).join(' ')}`); const env = join(args[3], '.env'); const t = readFileSync(env, 'utf8'); if (!/AURA_BIND=/.test(t)) writeFileSync(env, `${t}AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\n`); return { status: 0, stdout: '', stderr: '' }; };
  return { st, c, vol, ops: { docker, git, sh, ownerOf: () => ({ uid: process.getuid(), gid: process.getgid() }), now: () => 1_700_000_000_000, sleep: async () => {} } };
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
  // The Q6 keep-tag carries the job id (one per job): compared as the role, not the id.
  const is = [...f.st.images.entries()].map(([id, t]) => `${id.slice(7, 10)}:${[...t].map((x) => x.replace(/:prewindow-d121-[0-9a-f]{12}$/, ':prewindow-<job>')).sort().join(',')}`);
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

test('D121 manifest version: a journal whose copy another build\'s manifest verified refuses to resume and to report (never a mixed comparison); R-a still works', async () => {
  const f = legacy();
  const { dir, made } = setup(f);
  const j0 = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  assert.equal(j0.state, 'applied');
  assert.ok(j0.steps.find((s) => s.id === 'copy-volumes').post.volumes.every((v) => v.manifest === MANIFEST_VERSION), 'the copy records its manifest version');
  // What a trains/r4-c7 build leaves: copy-volumes verified by manifest v1 (no field), a later step unfinished.
  const file = join(dir, MIGRATION_DIR, `${made.id}.json`);
  const jf = JSON.parse(readFileSync(file, 'utf8'));
  for (const v of jf.steps.find((s) => s.id === 'copy-volumes').post.volumes) delete v.manifest;
  jf.state = 'running'; jf.steps.at(-1).state = 'applying';
  writeFileSync(file, JSON.stringify(jf));
  await assert.rejects(run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }), (e) => e.code === 'manifest-version' && e.exit === 3 && /manifest v1, this build measures v2/.test(e.message));
  await assert.rejects(report(dir, { id: made.id, ops: f.ops }), (e) => e.code === 'manifest-version');
  const rb = await rollback(dir, { id: made.id, ops: f.ops, ...opts });
  assert.equal(rb.state, 'rolled-back');
  assert.equal(f.st.containers.get('shell0').running, true, 'R-a restores the legacy installation');
  rmSync(dir, { recursive: true, force: true });
});

test('D121 helpers: one deterministic name per step; an exited one of ours is removed, a running or foreign one refuses (never removed)', async () => {
  const own = { 'aura.system-id': SID, 'aura.kind': 'helper', 'aura.logical': 'migration-d121-copy', 'aura.managed-by': 'auraos' };
  const name = helperName({ scope: SCOPE }, 'copy');
  assert.equal(name, `aura-${SCOPE}-migrate-copy`);
  let f = legacy(); let r = setup(f);
  f.c('leftover', name, { running: false, labels: own });
  assert.equal((await run(r.dir, { id: r.made.id, planDigest: r.made.planDigest, ops: f.ops, ...opts })).state, 'applied');
  assert.ok(!f.st.containers.has('leftover'), 'a killed job\'s helper went before the copy (no name clash)');
  // Outside the lock (report): an exited helper of ours is removed by name, a running one refuses.
  const man = helperName({ scope: SCOPE }, 'manifest');
  f.c('exited', man, { running: false, labels: { ...own, 'aura.logical': 'migration-d121-manifest' } });
  await report(r.dir, { id: r.made.id, ops: f.ops });
  assert.ok(!f.st.containers.has('exited') && f.st.log.includes(`rm -f ${man}`), 'the exited helper removed by its name');
  f.c('busy', man, { running: true, labels: { ...own, 'aura.logical': 'migration-d121-manifest' } });
  await assert.rejects(report(r.dir, { id: r.made.id, ops: f.ops }), /is still running/);
  assert.ok(f.st.containers.get('busy').running, 'a running helper is not removed outside the lock');
  rmSync(r.dir, { recursive: true, force: true });
  f = legacy(); r = setup(f);
  f.c('alien', name, { running: false, labels: {} });
  await assert.rejects(run(r.dir, { id: r.made.id, planDigest: r.made.planDigest, ops: f.ops, ...opts }), /not this installation's migration helper/);
  assert.ok(f.st.containers.has('alien'), 'a foreign container is never removed');
  rmSync(r.dir, { recursive: true, force: true });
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
  // R-4 B: a deployment whose names disagree with the derived scope is no state to accept a migration in.
  assert.throws(() => acceptMigration(data, req, { guard: 'scope-mismatch' }), (e) => e.code === 'runtime-migration-guard' && /scope-mismatch/.test(e.message));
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

// ── app containers as 0.0.70 and 0.0.72 create them ───────────────────────────────────────────────────────

/**
 * An app container as the legacy kernel starts it: ContainerRunner.buildDockerArgs at a9fd1bc5 (0.0.70) and 2582e160
 * (0.0.72), the same code in both. NO `aura.app` label: the app is only in env APP_ID and APP_INSTANCE_ID. `aura.owner`
 * only when the start had an owner (never on a warm-pool member). Name `aura-<instanceId>`, always `--rm`.
 */
function legacyApp(f, id, appId, instanceId, { owner = 'default', labels = {}, env, running } = {}) {
  const terminal = appId === 'com.aura.terminal';
  f.c(id, `aura-${instanceId}`, {
    rm: true, running,
    labels: { 'aura.token.nonce': 'n0', ...(owner ? { 'aura.owner': owner } : {}), ...(terminal ? { 'aura.session-identity': '1000:1000' } : {}), ...labels },
    env: env ?? [
      'AURA_INSTANCE_TOKEN=x', `APP_ID=${appId}`, `APP_INSTANCE_ID=${instanceId}`, 'APP_PORT=4001', 'OS_API_BASE=http://aura-shell:3000', 'AURA_LAYER_TAG=[ctnr]',
      'AURA_SERVE=prod', `AURA_HOSTNAME=${appId}`, 'AURA_SHELL_HOSTNAME=aura-shell', 'AURA_APP_DATA_VOLUME=aura_aura-app-data',
      `AURA_APP_DATA_SUBPATH=scopes/users/default/apps/${appId}`, 'HOME=/home/aura', 'TERM=xterm-256color', 'AURA_TOOLS_MODE=hardlink', 'AURA_MOUNT_ROOT=/mnt/aura',
      ...(terminal ? ['AURA_SESSION_USER=default', 'AURA_SESSION_UID=1000', 'AURA_SESSION_HOST=1'] : ['AURA_LIFECYCLE_TOKEN=x']),
    ],
  });
  return { ref: `container:${id}`, name: `aura-${instanceId}`, kind: 'instance', current: { class: 'ambiguous', reason: 'unlabelled' },
    evidence: ['mounts-own-data-volume:aura_aura-app-data', `runtime-dir:${instanceId}`], dependencies: [], change: 'recreate' };
}

/** The legacy fixture's shell and volumes with these app containers instead of its labelled ones. */
function legacyWith(add) {
  const f = legacy();
  for (const id of ['inst1', 'inst2', 'side1', 'pool1']) f.st.containers.delete(id);
  const inv = inventory();
  inv.claim.items = inv.claim.items.filter((i) => i.kind === 'shell' || i.kind === 'volume');
  inv.claim.items.push(...add(f));
  return { f, inv };
}
const respawned = (f) => JSON.parse(f.st.volumes.get(`aura-${SCOPE}-app-data`).files.get('aura/runtime-respawn.json')).entries;
const ownership = (rep) => rep.checks.find((c) => c.id === 'ownership');

for (const version of ['0.0.70', '0.0.72']) {
  test(`D121 legacy app containers of ${version}: the app comes from env APP_ID; each one that ran is respawned, awaited and named in the report`, async () => {
    const { f, inv } = legacyWith((d) => {
      const pool = legacyApp(d, 'term3', 'com.aura.terminal', 'com.aura.terminal-3', { owner: null });
      pool.evidence.push('warm-pool:com.aura.terminal-3');
      d.c('box', 'aura-com.e2e.upgradebox--box', { labels: { 'aura.parent': 'com.e2e.upgradebox', 'aura.app': 'com.e2e.upgradebox', 'aura.service': 'box', 'aura.managed': 'os' } });
      // Not claimed (no evidence): its env alone never makes it this installation's.
      const alien = legacyApp(d, 'alien', 'com.other.app', 'com.other.app');
      return [
        legacyApp(d, 'registry', 'com.aura.registry', 'com.aura.registry'), legacyApp(d, 'ubox', 'com.e2e.upgradebox', 'com.e2e.upgradebox'),
        legacyApp(d, 'term1', 'com.aura.terminal', 'com.aura.terminal-1'), legacyApp(d, 'term2', 'com.aura.terminal', 'com.aura.terminal-2', { owner: 'u-2' }),
        legacyApp(d, 'off', 'com.aura.notepad', 'com.aura.notepad', { running: false }), pool,
        { ref: 'container:box', name: 'aura-com.e2e.upgradebox--box', kind: 'sidecar', current: { class: 'ambiguous', reason: 'unlabelled' }, evidence: ['parent-instance:com.e2e.upgradebox'], dependencies: [], change: 'recreate' },
        { ...alien, evidence: [], refusal: { code: 'no-evidence', message: 'x' } },
      ];
    });
    const { dir, made } = setup(f, inv);
    assert.deepEqual(Object.fromEntries(made.plan.workloads.map((w) => [w.id, w.app])), {
      box: 'com.e2e.upgradebox', off: 'com.aura.notepad', registry: 'com.aura.registry', term1: 'com.aura.terminal', term2: 'com.aura.terminal', term3: 'com.aura.terminal', ubox: 'com.e2e.upgradebox',
    });
    assert.ok(made.plan.workloads.every((w) => !w.appUnknown));
    const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
    assert.deepEqual(respawned(f).map((e) => [e.formerInstanceId, e.appId, e.owner]).sort(), [
      ['com.aura.registry', 'com.aura.registry', 'default'], ['com.aura.terminal-1', 'com.aura.terminal', 'default'],
      ['com.aura.terminal-2', 'com.aura.terminal', 'u-2'], ['com.e2e.upgradebox', 'com.e2e.upgradebox', 'default'],
    ], 'every one that ran; not the stopped one, the pool member or the unclaimed one');
    const recreated = j.steps.find((s) => s.id === 'recreate').post.recreated;
    assert.deepEqual(Object.fromEntries(Object.entries(recreated).map(([k, v]) => [k, v.length])), {
      'com.aura.registry': 1, 'com.aura.terminal': 2, 'com.e2e.upgradebox': 1,
    });
    const rep = await report(dir, { id: made.id, ops: f.ops });
    assert.equal(rep.ok, true);
    for (const a of ['com.aura.registry ×1', 'com.e2e.upgradebox ×1', 'com.aura.terminal ×2']) assert.ok(ownership(rep).detail.includes(a), a);
    assert.doesNotMatch(ownership(rep).detail, /none ran|not started again|Not running|Could not be determined/);
    assert.deepEqual(rep.notRecreated, []);
    rmSync(dir, { recursive: true, force: true });
  });
}

test('D121 legacy app containers: an unknown or contradictory app id is never guessed; plan and report name the instance, the others move', async () => {
  const cases = {
    label: [{ labels: { 'aura.app': 'io.x.other' } }, /contradictory app ids: label aura\.app="io\.x\.other", env APP_ID="io\.x\.label"/],
    twice: [{ env: ['APP_ID=io.x.twice', 'APP_ID=io.x.evil', 'APP_INSTANCE_ID=io.x.twice-1'] }, /contradictory app ids/],
    foreign: [{ env: ['APP_ID=io.x.evil', 'APP_INSTANCE_ID=io.x.foreign-1'] }, /env APP_ID="io\.x\.evil" does not fit the claimed instance io\.x\.foreign-1/],
    instance: [{ env: ['APP_ID=io.x.instance', 'APP_INSTANCE_ID=io.x.instance-7'] }, /env APP_INSTANCE_ID="io\.x\.instance-7" is not the claimed instance io\.x\.instance-1/],
    none: [{ env: ['HOME=/home/aura'] }, /neither the label aura\.app nor env APP_ID/],
  };
  const { f, inv } = legacyWith((d) => [
    legacyApp(d, 'good', 'io.x.good', 'io.x.good'),
    ...Object.entries(cases).map(([k, [o]]) => legacyApp(d, k, `io.x.${k}`, `io.x.${k}-1`, o)),
    legacyApp(d, 'stopped', 'io.x.stopped', 'io.x.stopped', { env: [], running: false }),
  ]);
  const { dir, made } = setup(f, inv);
  for (const [k, [, why]] of Object.entries(cases)) {
    const w = made.plan.workloads.find((x) => x.id === k);
    assert.equal(w.app, undefined, k);
    assert.match(w.appUnknown, why);
  }
  await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  assert.deepEqual(respawned(f).map((e) => e.appId), ['io.x.good'], 'nothing is started on a guess');
  const rep = await report(dir, { id: made.id, ops: f.ops });
  assert.deepEqual(rep.notRecreated.map((w) => w.name).sort(), Object.keys(cases).map((k) => `aura-io.x.${k}-1`).sort(), 'those that ran, not the stopped one');
  for (const k of Object.keys(cases)) assert.ok(ownership(rep).detail.includes(`aura-io.x.${k}-1 (app unknown: `), k);
  assert.match(ownership(rep).detail, /io\.x\.good ×1; legacy stopped\. Counted at \S+Z\. Ran before and was not started again: .*The data is kept/);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 report: "none ran" only when no workload ran; a preview is not brought back as the installed app', async () => {
  const detail = async (add) => {
    const { f, inv } = legacyWith(add);
    const { dir, made } = setup(f, inv);
    await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
    const rep = await report(dir, { id: made.id, ops: f.ops });
    const entries = respawned(f);
    rmSync(dir, { recursive: true, force: true });
    return { text: ownership(rep).detail, left: rep.notRecreated, entries };
  };
  const unknown = await detail((d) => [legacyApp(d, 'a', 'io.x.a', 'io.x.a', { env: [] })]);
  assert.match(unknown.text, /no instance \(ran before: instance ×1\).*not started again: aura-io\.x\.a \(/);
  const pool = await detail((d) => { const i = legacyApp(d, 'p', 'com.aura.terminal', 'com.aura.terminal-1', { owner: null }); i.evidence.push('warm-pool:com.aura.terminal-1'); return [i]; });
  assert.match(pool.text, /no instance \(ran before: idle warm-pool instance ×1\); legacy stopped\. Counted at \S+Z\. Whether apps ran in PRoot before the switch is not known/);
  const preview = await detail((d) => [legacyApp(d, 'v', 'io.x.a', 'io.x.a-1', { labels: { 'aura.preview': 'work/io.x.a' } })]);
  assert.deepEqual([preview.entries, preview.left.map((w) => w.name)], [[], ['aura-io.x.a-1']]);
  assert.match(preview.text, /aura-io\.x\.a-1 \(a preview/);
  const off = await detail((d) => [legacyApp(d, 'a', 'io.x.a', 'io.x.a', { running: false })]);
  assert.match(off.text, /: no app container ran; legacy stopped\. .*PRoot before the switch is not known/);
});

test('D121 recreate: a Terminal claimed from the warm pool (no owner label) and one handed out of the new pool count; an app that stays away is named, never fails the switch', async () => {
  const { f, inv } = legacyWith((d) => [
    legacyApp(d, 't1', 'com.aura.terminal', 'com.aura.terminal-1', { owner: null }), // claimed: in no pool record, never labelled
    legacyApp(d, 'a', 'io.x.a', 'io.x.a', { owner: null }), legacyApp(d, 'gone', 'io.x.gone', 'io.x.gone'), legacyApp(d, 'c1', 'io.x.c', 'io.x.c-1'),
  ]);
  f.st.fromPool = new Set(['com.aura.terminal']);
  f.st.skips = new Set(['io.x.gone', 'io.x.c']);
  f.st.pools = ['io.x.c']; // an idle member is no replacement for the one that ran
  const { dir, made } = setup(f, inv);
  const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  assert.equal(j.state, 'applied');
  const post = j.steps.find((s) => s.id === 'recreate').post;
  assert.deepEqual(Object.keys(post.recreated).sort(), ['com.aura.terminal', 'io.x.a']);
  assert.deepEqual(post.notRunning.sort((a, b) => a.app.localeCompare(b.app)), [{ app: 'io.x.c', have: 0, want: 1, owners: ['default'] }, { app: 'io.x.gone', have: 0, want: 1, owners: ['default'] }]);
  assert.deepEqual(post.undetermined, []);
  const rep = await report(dir, { id: made.id, ops: f.ops });
  assert.equal(rep.ok, true);
  assert.match(ownership(rep).detail, /Not running when counted at 2023-11-14T22:13:20\.000Z: io\.x\.c \(0 of 1 running, missing for user default\), io\.x\.gone \(0 of 1 running, missing for user default\)\..*Its data is kept\..*aura start app/);
  assert.doesNotMatch(ownership(rep).detail, /[\u2013\u2014]|Could not be determined/);
  assert.deepEqual([rep.notRunning, rep.countedAt], [post.notRunning, '2023-11-14T22:13:20.000Z']);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 recreate: an idle pool member never counts as an app that came back when the pool record cannot decide', async () => {
  const go = async (prep, o = {}) => {
    const { f, inv } = legacyWith((d) => [legacyApp(d, 't1', 'com.aura.terminal', 'com.aura.terminal-1', { owner: null }), legacyApp(d, 'a', 'io.x.a', 'io.x.a')]);
    f.st.skips = new Set(['com.aura.terminal']); f.st.pools = ['com.aura.terminal']; // only an idle member runs
    prep(f);
    const { dir, made } = setup(f, inv);
    const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts, ...o });
    assert.equal(j.state, 'applied');
    const rep = await report(dir, { id: made.id, ops: f.ops });
    rmSync(dir, { recursive: true, force: true });
    return { post: j.steps.find((s) => s.id === 'recreate').post, rep };
  };
  const res = (status, stdout) => () => ({ status, stdout, stderr: status ? stdout : '' });
  const bad = {
    'exec fails': res(126, 'OCI runtime exec failed'), 'file missing': res(1, 'cat: /data/aura/warm-pool.json: No such file or directory'), 'unreadable': res(1, 'cat: Permission denied'),
    'half written': res(0, '["com.aura.term'), 'empty': res(0, ''), 'wrong shape': res(0, '{"com.aura.terminal-idle":1}'), 'wrong items': res(0, '[{"id":"com.aura.terminal-idle"}]'),
  };
  for (const [name, poolFile] of Object.entries(bad)) {
    const { post, rep } = await go((f) => { f.st.poolFile = poolFile; });
    assert.deepEqual(post.undetermined, [{ app: 'com.aura.terminal', have: 0, want: 1, unsure: 1 }], name);
    assert.deepEqual([Object.keys(post.recreated), post.notRunning], [['io.x.a'], []], `${name}: an app with its owner label needs no pool record`);
    assert.match(ownership(rep).detail, /Could not be determined at \S+ whether these came back: com\.aura\.terminal \(0 of 1 running\), 1 more not confirmed: [^.]*idle spare[^.]*\. Their data is kept/, name);
    assert.deepEqual(rep.undetermined, post.undetermined);
  }
  // A container the kernel has not recorded yet (just started) is unsure too, not claimed.
  const young = await go((f) => {
    f.st.poolFile = res(0, '["com.aura.terminal-9"]'); // the legacy record's copy
    const real = f.ops.docker; const at = new Date(f.ops.now() - 5_000).toISOString();
    f.ops.docker = (args, o) => { for (const x of f.st.containers.values()) if (x.id.startsWith('np')) x.startedAt = at; return real(args, o); };
  });
  assert.equal(young.post.undetermined.length, 1);
  // Unreadable for a while: asked again until the deadline, then decided.
  let n = 0; let slept = 0;
  const later = await go((f) => {
    f.st.poolFile = () => (++n < 3 ? res(0, '[')() : res(0, '["com.aura.terminal-idle"]')());
    let t = f.ops.now(); f.ops.now = () => t; f.ops.sleep = async (ms) => { t += ms; slept++; };
  }, { recreateTimeoutMs: 20_000 });
  assert.deepEqual([later.post.notRunning, later.post.undetermined], [[{ app: 'com.aura.terminal', have: 0, want: 1 }], []]);
  assert.ok(n >= 3 && slept === 4, 'polled to the deadline');
});

// ── the count of what came back (review of 613d130b: A1 to A6) ─────────────────────────────────────────────

/** A switch of these legacy containers, with the legacy kernel's own respawn record (null: none), then what `go` asks. */
async function switched(add, go, { legacyRecord = [], prep, invPrep, runOpts = {} } = {}) {
  const { f, inv } = legacyWith(add);
  prep?.(f); invPrep?.(inv);
  const { dir, made } = setup(f, inv);
  f.dir = dir;
  if (legacyRecord) { mkdirSync(join(dir, 'aura'), { recursive: true }); writeFileSync(join(dir, 'aura/runtime-respawn.json'), JSON.stringify({ v: 1, entries: legacyRecord })); }
  try {
    const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts, ...runOpts });
    return await go({ f, dir, made, j, post: j.steps.find((s) => s.id === 'recreate').post, rep: () => report(dir, { id: made.id, ops: f.ops }) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const byApp = (list) => list.map((x) => [x.app, x.have, x.want, x.unsure ?? 0]).sort();

test('D121 A1: report counts again; an app that started and failed its health check since is named, one that came back later is not', async () => {
  await switched((d) => [legacyApp(d, 'a', 'io.x.a', 'io.x.a'), legacyApp(d, 'b', 'io.x.b', 'io.x.b')], async ({ f, post, rep }) => {
    assert.deepEqual(post.notRunning, []);
    const a = [...f.st.containers.values()].find((x) => x.labels['aura.app'] === 'io.x.a' && x.labels['aura.kind'] === 'instance');
    f.st.containers.delete(a.id); // the kernel removed it after the failed health check
    const gone = await rep();
    assert.deepEqual(byApp(gone.notRunning), [['io.x.a', 0, 1, 0]]);
    assert.match(ownership(gone).detail, /: io\.x\.b ×1; legacy stopped\. Counted at \S+Z\. Not running when counted at \S+Z: io\.x\.a \(0 of 1/);
    // Started again by its user: another container, another instance id.
    f.c('later', 'aura-x-later', { labels: { ...a.labels, 'aura.logical': 'io.x.a-9' } });
    const back = await rep();
    assert.deepEqual([back.notRunning, back.undetermined], [[], []]);
  });
});

test('D121 A1: a container that runs but is not healthy yet does not count; the wait keeps its limit', async () => {
  let slept = 0; let t = 1_700_000_000_000;
  await switched((d) => [legacyApp(d, 'a', 'io.x.a', 'io.x.a')], async ({ f, post, rep }) => {
    assert.deepEqual([byApp(post.undetermined), post.notRunning, slept], [[['io.x.a', 0, 1, 1]], [], 4]);
    f.st.unhealthy = null;
    assert.deepEqual((await rep()).undetermined, []);
    // Without a record of its own the kernel confirms nothing: missing, broken, or still the one the job wrote.
    for (const bad of [{ kernelRecord: () => ({ status: 1, stdout: '', stderr: 'No such file' }) }, { kernelRecord: () => ({ status: 0, stdout: '{"v":1,"ent', stderr: '' }) }, { recordTime: 1_500_000_000 }]) {
      Object.assign(f.st, { kernelRecord: null, recordTime: null }, bad);
      assert.deepEqual(byApp((await rep()).undetermined), [['io.x.a', 0, 1, 1]], JSON.stringify(bad));
    }
  }, { runOpts: { recreateTimeoutMs: 20_000 }, prep: (f) => { f.st.unhealthy = () => true; f.ops.now = () => t; f.ops.sleep = async (ms) => { t += ms; slept++; }; } });
});

test('D121 A1: services count by the boot status, autoStart apps once they outlived the health wait (the kernel\'s record names neither)', async () => {
  await switched((d) => [legacyApp(d, 's', 'com.aura.registry', 'com.aura.registry'), legacyApp(d, 'd', 'com.aura.docs', 'com.aura.docs')], async ({ f, post, rep }) => {
    assert.deepEqual([post.notRunning, post.undetermined], [[], []]);
    const docs = [...f.st.containers.values()].find((x) => x.labels['aura.app'] === 'com.aura.docs' && x.labels['aura.kind'] === 'instance');
    const at = (ms) => new Date(f.ops.now() - ms).toISOString();
    docs.startedAt = at(30_000);
    f.st.services = { 'com.aura.registry': { state: 'starting' } };
    assert.deepEqual(byApp((await rep()).undetermined), [['com.aura.docs', 0, 1, 1], ['com.aura.registry', 0, 1, 1]]);
    // Installing its dependencies re-arms the kernel's wait.
    docs.startedAt = at(300_000);
    f.st.services = { 'com.aura.registry': { state: 'resumed', readyAt: 't' } };
    for (const [logs, n] of [[`${at(299_000)} @@aura:provision:begin@@`, 1], [`${at(299_000)} @@aura:provision:begin@@\n${at(20_000)} @@aura:provision:end@@`, 1], [`${at(299_000)} @@aura:provision:begin@@\n${at(200_000)} @@aura:provision:end@@`, 0], ['', 0]]) {
      f.st.logs = logs;
      assert.equal((await rep()).undetermined.length, n, logs);
    }
  }, { prep: (f) => { f.st.services = { 'com.aura.registry': { state: 'resumed', readyAt: 't' } }; f.st.autoStart = new Set(['com.aura.docs']); } });
});

test('D121 A2: PRoot apps from the legacy respawn record are awaited, counted and named; without a readable record the report says they are not known', async () => {
  const entry = (app, owner) => ({ installationId: 'i1', appId: app, formerInstanceId: app, state: 'resumed', ...(owner ? { owner } : {}) });
  const only = (rec, o = {}) => switched(() => [], async ({ post, rep }) => ({ post, rep: await rep() }), { legacyRecord: rec, ...o });
  const back = await only([entry('io.x.p', 'default')], { prep: (f) => { f.st.proot = new Set(['io.x.p']); } });
  assert.match(ownership(back.rep).detail, /: io\.x\.p ×1; legacy stopped\. Counted at \S+Z$/);
  const gone = await only([entry('io.x.p', 'default'), entry('io.x.q')], { prep: (f) => { f.st.proot = new Set(['io.x.p']); f.st.skips = new Set(['io.x.q']); } });
  assert.deepEqual([byApp(gone.post.notRunning), byApp(gone.rep.notRunning)], [[['io.x.q', 0, 1, 0]], [['io.x.q', 0, 1, 0]]]);
  assert.match(ownership(gone.rep).detail, /Not running when counted at \S+Z: io\.x\.q \(0 of 1 running\)/);
  const none = await only([entry('io.x.q')], { prep: (f) => { f.st.skips = new Set(['io.x.q']); } });
  assert.match(ownership(none.rep).detail, /: no instance \(ran before: only PRoot apps\); legacy stopped/);
  // The stop empties the record when restoring is off: what ran before it is still named.
  const off = await only([entry('io.x.p')], { prep: (f) => {
    const real = f.ops.docker;
    f.ops.docker = (a, o) => { if (a[0] === 'stop' && a.at(-1) === 'shell0') writeFileSync(join(f.dir, 'aura/runtime-respawn.json'), '{"v":1,"entries":[]}'); return real(a, o); };
  } });
  assert.deepEqual([off.post.notRunning, byApp(off.rep.notRunning)], [[], [['io.x.p', 0, 1, 0]]]);
  // An empty record says none ran; none at all says nothing.
  assert.match(ownership((await only([])).rep).detail, /: none ran; legacy stopped\. Counted at \S+Z$/);
  const unknown = (await only(null)).rep;
  assert.equal(unknown.prootUnknown, true);
  assert.match(ownership(unknown).detail, /no app container ran; .*Whether apps ran in PRoot before the switch is not known/);
  assert.doesNotMatch(ownership(unknown).detail, /none ran/);
});

test('D121 A3: rollback says that the data is back and names the apps it does not start; plan says so before', async () => {
  const { ROLLBACK_NOTICE } = await import('../../../os/release/migrate-d121.mjs');
  assert.match(ROLLBACK_NOTICE, /not all started again/);
  await switched((d) => {
    const pool = legacyApp(d, 'p', 'com.aura.terminal', 'com.aura.terminal-2', { owner: null }); pool.evidence.push('warm-pool:com.aura.terminal-2');
    return [legacyApp(d, 't', 'com.aura.terminal', 'com.aura.terminal-1', { owner: 'u-2' }), legacyApp(d, 'odd', 'io.x.odd', 'io.x.odd', { env: [] }), legacyApp(d, 'off', 'io.x.off', 'io.x.off', { running: false }), pool];
  }, async ({ f, dir, made }) => {
    const out = await rollback(dir, { id: made.id, ops: f.ops, ...opts });
    assert.equal(out.state, 'rolled-back');
    assert.deepEqual(out.notStartedAgain, [{ name: 'aura-io.x.odd', owner: 'default' }, { name: 'aura-com.aura.terminal-1', app: 'com.aura.terminal', owner: 'u-2' }]);
    assert.match(out.notice, /does not start them: aura-io\.x\.odd \(user default\), com\.aura\.terminal \(user u-2\)\. .*open the others again/);
    assert.doesNotMatch(out.notice, /[\u2013\u2014]/);
  });
});

test('D121 A4: the user whose instance is missing is named, also when another user\'s second one makes up the number', async () => {
  await switched((d) => [legacyApp(d, 't1', 'com.aura.terminal', 'com.aura.terminal-1'), legacyApp(d, 't2', 'com.aura.terminal', 'com.aura.terminal-2', { owner: 'u-2' })], async ({ f, rep }) => {
    const mine = [...f.st.containers.values()].find((x) => x.labels['aura.owner'] === 'u-2' && x.labels['aura.kind'] === 'instance');
    mine.labels = { ...mine.labels, 'aura.owner': 'default' };
    const r = await rep();
    assert.deepEqual(r.notRunning, [{ app: 'com.aura.terminal', have: 2, want: 2, owners: ['u-2'] }]);
    assert.match(ownership(r).detail, /com\.aura\.terminal \(2 of 2 running, missing for user u-2\)/);
  });
});

test('D121 A5: an old pool-born container the kernel does not confirm is never a claimed app', async () => {
  await switched((d) => [legacyApp(d, 't', 'com.aura.terminal', 'com.aura.terminal-1', { owner: null })], async ({ f, rep }) => {
    for (const x of f.st.containers.values()) if (x.id.startsWith('np')) x.startedAt = new Date(f.ops.now() - 61_000).toISOString();
    assert.deepEqual(byApp((await rep()).undetermined), [['com.aura.terminal', 0, 1, 1]]);
  }, { prep: (f) => { f.st.skips = new Set(['com.aura.terminal']); f.st.pools = ['com.aura.terminal']; f.st.poolFile = () => ({ status: 0, stdout: '[]', stderr: '' }); } });
});

test('D121 A6: an owned instance is never an idle member, whatever the pool record says', async () => {
  await switched((d) => { const i = legacyApp(d, 't', 'com.aura.terminal', 'com.aura.terminal-1', { owner: 'u-2' }); i.evidence.push('warm-pool:com.aura.terminal-1'); return [i]; }, async ({ f, made, post }) => {
    assert.equal(made.plan.workloads[0].pool, false);
    assert.deepEqual(respawned(f).map((e) => [e.appId, e.owner]), [['com.aura.terminal', 'u-2']]);
    assert.equal(post.recreated['com.aura.terminal'].length, 1);
  });
});

// ── what the job writes arrives (vm2 run 20261228-182114: every file was empty) ────────────────────────────

test('D121 writes: a helper with input runs with -i, one without does not; other users of the argv get no -i', async () => {
  const { throwawayArgs } = await import('../../../os/release/container.mjs');
  const f = legacy();
  const { dir, made } = setup(f);
  await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  await report(dir, { id: made.id, ops: f.ops });
  const helpers = f.st.log.filter((l) => l.startsWith('run '));
  assert.ok(helpers.some((l) => l.includes('-migrate-write ')) && helpers.some((l) => l.includes('-migrate-manifest ')) && helpers.some((l) => l.includes('-migrate-copy ')));
  for (const l of helpers) assert.equal(l.startsWith('run --rm -i --name '), l.includes('-migrate-write '), l.slice(0, 80));
  const { RELEASE_BUILD_LIMITS } = await import('../../../os/release/limits.mjs');
  const o = { name: 'n', image: 'i', network: 'none', limits: RELEASE_BUILD_LIMITS, workdir: '/', entrypoint: 'sh' };
  assert.ok(!throwawayArgs(o).includes('-i'));
  assert.deepEqual(throwawayArgs({ ...o, stdin: true }).filter((a) => a !== '-i'), throwawayArgs(o));
  rmSync(dir, { recursive: true, force: true });
});

test('D121 writes: every file the new installation reads has its content (Normal: the pointer, compose.env, respawn record, claim, journal, report)', async () => {
  const f = legacy();
  const { dir, made } = setup(f);
  await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  await report(dir, { id: made.id, ops: f.ops });
  const files = f.st.volumes.get(`aura-${SCOPE}-app-data`).files;
  const json = (p) => JSON.parse(files.get(p));
  assert.deepEqual([json('aura/release/pointer.json').v, json('aura/release/pointer.json').current, json('aura/release/pointer.json').previous], [1, 'r2', 'r1']);
  // An installation without the two recorded decisions keeps what it ran with; the release's compose file needs them.
  assert.match(files.get('aura/release/compose.env'), /^AURA_BIND=0\.0\.0\.0\nAURA_PROOT_HOST=true\nAURA_PORT=3000\n/);
  assert.equal(json('aura/runtime-respawn.json').entries.length, 2);
  assert.deepEqual([json(`${MIGRATION_DIR}/${made.id}.claim.json`).journalId, json(`${MIGRATION_DIR}/${made.id}.json`).state, json(`${MIGRATION_DIR}/${made.id}.report.json`).ok], [made.id, 'applied', true]);
  assert.ok(![...files.keys()].some((k) => k.endsWith('.tmp')));
  rmSync(dir, { recursive: true, force: true });
});

test('D121 writes: exit 0 is no proof; content that did not arrive whole fails, the old file stays, no temporary one is left; empty on purpose is fine', async () => {
  const f = legacy();
  const plan = { scope: SCOPE, systemId: SID, target: { imageId: IMG } };
  const put = (text) => writeToVolume(f.ops, plan, 'v', 'aura/x.json', text);
  f.vol('v', { 'aura/x.json': 'old' });
  const files = f.st.volumes.get('v').files;
  for (const [garble, why] of [[() => '', /0 of 7 bytes arrived/], [() => 'new', /3 of 7 bytes arrived/], [() => 'NEW\u00e4xx', /7 of 7 bytes arrived, or other content/]]) {
    f.st.garble = garble;
    await assert.rejects(put('new\u00e4yz'), (e) => why.test(e.message) && /writing aura\/x\.json to v failed/.test(e.message) && /not replaced/.test(e.message));
    assert.deepEqual([...files], [['aura/x.json', 'old']]);
  }
  f.st.garble = null;
  await put('new\u00e4yz');
  assert.equal(files.get('aura/x.json'), 'new\u00e4yz');
  await put('');
  assert.equal(files.get('aura/x.json'), '');
  // A helper that says nothing is a failure too.
  const mute = { ...f.ops, docker: (a, o) => (a[0] === 'run' ? { status: 0, stdout: '', stderr: '' } : f.ops.docker(a, o)) };
  await assert.rejects(writeToVolume(mute, plan, 'v', 'aura/x.json', 'x'), /did not say what it received/);
});

test('D121 writes: a failed write stops the switch before the new shell starts, and a resume finishes it', async () => {
  const f = legacy();
  const { dir, made } = setup(f);
  f.st.garble = (rel, text) => (rel === 'aura/runtime-respawn.json' ? '' : text);
  await assert.rejects(run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }), /step project failed: writing aura\/runtime-respawn\.json .* 0 of \d+ bytes arrived/);
  assert.ok(!f.st.log.some((l) => l.startsWith('compose')));
  f.st.garble = null;
  const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  assert.deepEqual([j.state, j.steps.find((s) => s.id === 'recreate').post.notRunning], ['applied', []]);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 writes: the real docker runner hands the input over, and survives a client that ends before it read it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'd121-cli-'));
  const v = join(dir, 'v'); mkdirSync(v);
  const cli = join(dir, 'docker');
  // A docker client: `run` runs the script on the fake volume, with stdin only when -i is given.
  writeFileSync(cli, `#!/bin/sh
[ "$1" = run ] || { echo "Error: No such object" >&2; exit 1; }
[ ! -f ${dir}/early ] || exit 125
i=; for a; do [ "$a" != -i ] || i=1; s=$a; done
s=$(printf %s "$s" | sed 's#/v/#${v}/#g; s#; sync$##')
if [ -n "$i" ]; then exec sh -c "$s"; else exec sh -c "$s" < /dev/null; fi
`);
  chmodSync(cli, 0o755);
  const ops = dockerOps({ docker: cli });
  const plan = { scope: SCOPE, systemId: SID, target: { imageId: IMG } };
  const big = JSON.stringify({ x: 'y'.repeat(300_000) });
  await writeToVolume(ops, plan, 'vol', 'aura/boot/x', big);
  assert.equal(readFileSync(join(v, 'aura/boot/x'), 'utf8'), big);
  writeFileSync(join(dir, 'early'), '');
  await assert.rejects(writeToVolume(ops, plan, 'vol', 'aura/boot/x', 'z'.repeat(300_000)), /writing aura\/boot\/x to vol/);
  assert.equal(readFileSync(join(v, 'aura/boot/x'), 'utf8'), big);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 writes: a job that an earlier build left with empty files is healed before the first boot; a file with content is never replaced', async () => {
  for (const [record, missing] of [['', []], ['{"v":1,"entries":[]}', [['io.x.a', 0, 1, 0], ['io.x.b', 0, 1, 0]]]]) {
    const f = legacy();
    const { dir, made } = setup(f);
    const go = () => run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
    const real = f.ops.docker;
    f.ops.docker = (a, o) => { if (a[0] === 'compose') throw new Crash('stopped before the first boot'); return real(a, o); };
    await assert.rejects(go());
    f.ops.docker = real;
    const files = f.st.volumes.get(`aura-${SCOPE}-app-data`).files;
    for (const p of ['aura/release/compose.env', 'aura/release/pointer.json', `${MIGRATION_DIR}/${made.id}.claim.json`]) files.set(p, '');
    files.set('aura/runtime-respawn.json', record); // empty: nobody read it yet; else the new kernel wrote it in the meantime
    const file = join(dir, MIGRATION_DIR, `${made.id}.json`);
    const jf = JSON.parse(readFileSync(file, 'utf8'));
    delete jf.steps.find((s) => s.id === 'project').post.verified;
    writeFileSync(file, JSON.stringify(jf));
    const j = await go();
    assert.equal(j.state, 'applied');
    assert.equal(JSON.parse(files.get('aura/release/pointer.json')).current, 'r2');
    assert.match(files.get('aura/release/compose.env'), /AURA_RELEASE=r2/);
    if (record) assert.equal(files.get('aura/runtime-respawn.json'), record);
    assert.deepEqual(byApp(j.steps.find((s) => s.id === 'recreate').post.notRunning), missing, 'named, not started twice');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D121 Normal layout: the recorded bind address and PRoot decision are kept, with the compose files release-ctl.sh takes', async () => {
  const f = legacy();
  const dir = mkdtempSync(join(tmpdir(), 'd121-mig-'));
  const rel = join(dir, 'releases/r2'); mkdirSync(rel, { recursive: true }); mkdirSync(join(dir, 'aura/release'), { recursive: true });
  for (const p of [join(rel, 'docker-compose.no-proot.yml'), join(dir, 'aura/release/compose.infra.yml')]) writeFileSync(p, 'services: {}\n');
  const made = planFrom(inventory(), {
    release: 'r2', releaseRecord: { images: { shell: 'aura-shell:r2', base: 'aura-base:r2' } }, legacyCurrent: 'r1', composeFile: COMPOSE, imageId: IMG,
    composeEnv: { COMPOSE_PROJECT_NAME: 'aura', AURA_APP_DATA_VOLUME: 'aura_aura-app-data', AURA_BIND: '127.0.0.1', AURA_PROOT_HOST: 'false' },
    inspect: (id) => JSON.parse(f.ops.docker(['container', 'inspect', id]).stdout || '[{}]')[0],
  });
  savePlan(dir, made);
  await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  assert.match(f.st.volumes.get(`aura-${SCOPE}-app-data`).files.get('aura/release/compose.env'), /^AURA_BIND=127\.0\.0\.1\nAURA_PROOT_HOST=false\n/);
  assert.match(f.st.log.find((l) => l.startsWith('compose ')), /-f \S+release\.yml -f \S+no-proot\.yml -f \S+compose\.infra\.yml up /);
  rmSync(dir, { recursive: true, force: true });
});

// ── the Developer layout (live's path: Developer Mode, owner answer d) ─────────────────────────────────────

/** A legacy Developer installation: the shell runs from a host checkout (compose labels + binds), no compose.env. */
function legacyDev() {
  const f = fakeDocker();
  const co = mkdtempSync(join(tmpdir(), 'd121-co-'));
  writeFileSync(join(co, '.env'), 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=1\n', { mode: 0o640 });
  f.c('shell0', 'aura-shell', {
    labels: {
      'com.docker.compose.project': 'auraos-test', 'com.docker.compose.project.working_dir': co, 'com.docker.compose.service': 'aura-os',
      'com.docker.compose.project.config_files': `${co}/docker-compose.yml,${co}/docker-compose.override.yml`,
    },
    mounts: [
      { Type: 'bind', Source: co, Destination: '/workspace' },
      { Type: 'volume', Name: 'auraos-test_aura-node-modules', Destination: '/workspace/node_modules' },
      { Type: 'volume', Name: 'auraos-test_aura-app-data', Destination: '/data' },
    ],
  });
  f.c('inst1', 'aura-io.x.a-1', { labels: { 'aura.app': 'io.x.a' } });
  f.c('side1', 'aura-io.x.a-1--db', { labels: { 'aura.parent': 'io.x.a-1' } });
  f.c('other', 'unrelated');
  f.vol('auraos-test_aura-app-data', { 'aura/system.json': `{"systemId":"${SID}"}`, 'kv/dump.rdb': 'rdb' });
  f.vol('auraos-test_aura-node-modules', { 'node_modules/a/index.js': 'a' });
  f.st.images.set(BASE0, new Set(['aura-base']));
  f.co = co;
  return f;
}

function inventoryDev() {
  const inv = inventory();
  inv.claim.items = inv.claim.items.filter((i) => ['container:shell0', 'container:inst1', 'container:side1'].includes(i.ref));
  inv.claim.items.push({ ref: 'volume:auraos-test_aura-app-data', name: 'auraos-test_aura-app-data', kind: 'volume', current: { class: 'ambiguous', reason: 'unlabelled' }, evidence: ['mounted-by-own-shell'], dependencies: [], change: 'record' });
  inv.unreferenced = [];
  return inv;
}

async function setupDev(f, { target = C1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'd121-mig-'));
  const ins = (id) => JSON.parse(f.ops.docker(['container', 'inspect', id]).stdout || '[{}]')[0];
  const developer = { ...developerSource(ins('shell0')), ...await checkoutFacts(f.ops, f.co, target) };
  const made = planFrom(inventoryDev(), {
    release: 'r2', releaseRecord: { commit: target, images: { shell: 'aura-shell:r2' } }, legacyCurrent: null,
    composeEnv: {}, developer, imageId: IMG, inspect: ins,
  });
  savePlan(dir, made);
  return { dir, made };
}

const devState = (f) => ({ ...endState(f), head: f.st.git.head, ref: f.st.git.ref, env: readFileSync(join(f.co, '.env'), 'utf8') });

test('D121 O11 Developer layout: plan from the shell\'s compose labels and mounts + the checkout (fast-forward only)', async () => {
  const f = legacyDev();
  const { made } = await setupDev(f);
  const p = made.plan;
  assert.equal(p.layout, 'developer');
  assert.deepEqual(p.legacy, { project: 'auraos-test', dataVolume: 'auraos-test_aura-app-data', current: null, shell: { id: 'shell0', name: 'aura-shell' }, checkout: f.co, commit: C0, ref: 'refs/heads/main', composeFiles: ['docker-compose.yml', 'docker-compose.override.yml'] });
  assert.deepEqual(p.volumes, [{ from: 'auraos-test_aura-app-data', to: `aura-${SCOPE}-app-data` }, { from: 'auraos-test_aura-node-modules', to: `aura-${SCOPE}-node-modules` }]);
  assert.equal(p.target.commit, C1);
  assert.equal(p.target.shellImage, `aura-${SCOPE}-shell:dev`);
  assert.equal(p.target.containerName, `aura-${SCOPE}-shell`);
  assert.deepEqual(p.target.env, {});
  // Not a Developer shell: a missing label or a /workspace that is not the checkout.
  assert.equal(developerSource({ Config: { Labels: {} }, Mounts: [] }), null);
  const sh = JSON.parse(f.ops.docker(['container', 'inspect', 'shell0']).stdout)[0];
  assert.equal(developerSource({ ...sh, Mounts: sh.Mounts.map((m) => (m.Destination === '/workspace' ? { ...m, Source: '/elsewhere' } : m)) }), null);
  // Refusals: the target is not in the checkout; not a fast-forward; neither layout found.
  f.st.git.has.delete(C1);
  await assert.rejects(setupDev(f), (e) => e.code === 'target-commit-missing');
  f.st.git.has.add(C1);
  await assert.rejects(setupDev(f, { target: '2'.repeat(40) }), (e) => e.code === 'target-commit-missing');
  f.st.git.has.add('2'.repeat(40));
  await assert.rejects(setupDev(f, { target: '2'.repeat(40) }), (e) => e.code === 'not-fast-forward');
  assert.throws(() => planFrom(inventoryDev(), { release: 'r2', composeEnv: {}, inspect: () => ({}) }), (e) => e.code === 'no-compose-env');
  assert.equal(dotenvText(p, 'A=1\nAURA_SCOPE=old\nB=2\n'), `A=1\nB=2\nAURA_SYSTEM_ID=${SID}\nAURA_SCOPE=${SCOPE}\nCOMPOSE_PROJECT_NAME=aura-${SCOPE}\n`);
});

test('D121 O11 Developer layout run: quiesce → checkout (ff, as the owner) → copy → .env identity → build → first boot → recreate', async () => {
  const f = legacyDev();
  const { dir, made } = await setupDev(f);
  const before = new Map([...f.st.volumes.get('auraos-test_aura-app-data').files]);
  const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  assert.equal(j.state, 'applied');
  assert.deepEqual(j.steps.map((s) => s.id), DEV_STEPS);
  assert.equal(f.st.git.head, C1);
  assert.equal(f.st.git.ref, 'refs/heads/main', 'a branch fast-forwards (merge --ff-only), it is not detached');
  assert.ok(f.st.git.calls.some((c) => c.startsWith('merge --ff-only')));
  // Quiesce before the checkout: the legacy shell never sees the new code.
  const order = f.st.log.findIndex((l) => l.startsWith('stop') && l.endsWith('shell0'));
  assert.ok(order >= 0);
  const env = readFileSync(join(f.co, '.env'), 'utf8');
  assert.equal(env, `AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=1\nAURA_SYSTEM_ID=${SID}\nAURA_SCOPE=${SCOPE}\nCOMPOSE_PROJECT_NAME=aura-${SCOPE}\n`);
  assert.ok(f.st.log.some((l) => /^compose -p aura-1ed9012b --project-directory \S+ --env-file \S+\/\.env -f \S+\/docker-compose\.yml -f \S+\/docker-compose\.override\.yml build aura-base aura-os$/.test(l)));
  // B3: the new project starts from the legacy shell's compose files, in order (the host override is kept).
  assert.ok(f.st.log.some((l) => /--project-directory \S+ --env-file \S+ -f \S+\/docker-compose\.yml -f \S+\/docker-compose\.override\.yml up -d --no-build aura-os$/.test(l)));
  assert.ok(f.st.log.some((l) => /^exec new\S* cat \/data\/aura\/boot\/status\.json$/.test(l)), 'health from the new kernel\'s boot status');
  assert.ok(f.st.images.get(DEVIMG).has(`aura-${SCOPE}-shell:dev`));
  assert.deepEqual(new Map([...f.st.volumes.get('auraos-test_aura-app-data').files]), before, 'legacy data volume untouched');
  const nv = f.st.volumes.get(`aura-${SCOPE}-app-data`);
  assert.equal(nv.files.has('aura/release/compose.env'), false, 'no Normal-layout files on a Developer installation');
  assert.match(nv.files.get('aura/boot/build-requested') ?? '', /^d121-migration d121-[0-9a-f]{12} /, 'the first boot builds the new revision (os/boot.sh BUILD_REQUEST)');
  assert.deepEqual(JSON.parse(nv.files.get('aura/runtime-respawn.json')).entries.map((e) => e.formerInstanceId), ['io.x.a-1']);
  assert.equal([...f.st.containers.values()].filter((x) => x.labels['aura.kind'] === 'instance' && x.running).length, 1);
  const rep = await report(dir, { id: made.id, ops: f.ops });
  assert.equal(rep.ok, true, JSON.stringify(rep.checks));
  const calls = f.st.calls;
  assert.equal((await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts })).state, 'applied');
  assert.ok(f.st.log.slice(-(f.st.calls - calls)).every((l) => !/^(stop|start|rm|rename|compose|tag|volume create)/.test(l)), 'a finished job resumed changes nothing');
  rmSync(dir, { recursive: true, force: true }); rmSync(f.co, { recursive: true, force: true });
});

test('D121 O11 Developer layout R-a from every step: legacy shell on the old checkout, the .env and volumes as before', async () => {
  const pristine = legacyDev();
  const start = devState(pristine);
  for (let k = 1; k <= DEV_STEPS.length; k++) {
    const f = legacyDev();
    const { dir, made } = await setupDev(f);
    const kill = DEV_STEPS[k];
    if (kill) {
      const real = f.ops.docker; const realGit = f.ops.git; let armed = false;
      const trip = () => {
        if (armed) return;
        const jf = (() => { try { return JSON.parse(readFileSync(join(dir, MIGRATION_DIR, `${made.id}.json`), 'utf8')); } catch { return null; } })();
        if (jf?.steps.find((s) => s.id === kill)?.state === 'applying') { armed = true; throw new Crash(`crash in ${kill}`); }
      };
      f.ops.docker = (a, o) => { trip(); return real(a, o); };
      f.ops.git = (d, a, o) => { trip(); return realGit(d, a, o); };
      await assert.rejects(run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }));
      f.ops.docker = real; f.ops.git = realGit;
    } else await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
    assert.equal((await rollback(dir, { id: made.id, ops: f.ops, ...opts })).state, 'rolled-back');
    const got = devState(f);
    const norm = (x) => ({ ...x, env: x.env });
    assert.deepEqual(got.cs, start.cs, `R-a after ${DEV_STEPS[k - 1]}`);
    const moved = k > DEV_STEPS.indexOf('checkout');
    const legacyFiles = [...f.st.volumes.get('auraos-test_aura-app-data').files.keys()];
    assert.equal(legacyFiles.includes('aura/boot/build-requested'), moved, `R-a after ${DEV_STEPS[k - 1]}: the legacy boot rebuilds the shared checkout's packages iff the checkout had moved`);
    if (moved) assert.match(f.st.volumes.get('auraos-test_aura-app-data').files.get('aura/boot/build-requested'), /^d121-migration-rollback d121-[0-9a-f]{12} \S+\n$/);
    const noReq = (vs) => vs.map((v) => { const i = v.indexOf(':'); return `${v.slice(0, i)}:${v.slice(i + 1).split(',').filter((x) => x !== 'aura/boot/build-requested').join(',')}`; });
    assert.deepEqual(noReq(got.vs), noReq(start.vs), `R-a after ${DEV_STEPS[k - 1]}: volumes`);
    assert.deepEqual(got.ns, start.ns, `R-a after ${DEV_STEPS[k - 1]}: network`);
    assert.deepEqual([got.head, got.ref], [C0, 'refs/heads/main'], `R-a after ${DEV_STEPS[k - 1]}: the checkout is back (branch kept)`);
    assert.equal(norm(got).env, 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=1\n', `R-a after ${DEV_STEPS[k - 1]}: the .env exactly as before`);
    assert.equal([...(f.st.images.get(DEVIMG) ?? [])].length, 0, `R-a after ${DEV_STEPS[k - 1]}: the scoped dev tag removed`);
    // Q6: R-a points the shared aura-base tag back at the pre-window image (no manual retag).
    assert.ok(f.st.images.get(BASE0).has('aura-base') && !f.st.images.get(BASE1)?.has('aura-base'), `R-a after ${DEV_STEPS[k - 1]}: aura-base is the pre-window image`);
    assert.equal(f.st.containers.get('shell0').running, true);
    rmSync(dir, { recursive: true, force: true }); rmSync(f.co, { recursive: true, force: true });
  }
});

test('D121 B3/Q6 Developer layout: compose files kept in order (refused when unknown or outside the checkout); R-a restores aura-base, fails closed when it is gone', async () => {
  const co = '/srv/auraos';
  const L = (v) => ({ 'com.docker.compose.project.config_files': v });
  assert.deepEqual(composeFilesOf(L(`${co}/docker-compose.yml,${co}/docker-compose.override.yml`), co), ['docker-compose.yml', 'docker-compose.override.yml']);
  assert.deepEqual(composeFilesOf(L(`${co}/docker-compose.yml`), co), ['docker-compose.yml']);
  for (const bad of [undefined, '', `/etc/x.yml,${co}/docker-compose.yml`, `${co}/docker-compose.yml,/etc/override.yml`, `${co}/docker-compose.yml,${co}/../x.yml`,
    `${co}/docker-compose.override.yml`, `${co}/docker-compose.yml,${co}/docker-compose.yml`, `${co}/docker-compose.yml,${co}/a b.yml`]) {
    assert.equal(composeFilesOf(L(bad), co), null, String(bad));
  }
  // The plan refuses (nothing changed) when the legacy shell's files are not known.
  const f = legacyDev();
  f.st.containers.get('shell0').labels['com.docker.compose.project.config_files'] = '/etc/evil.yml';
  await assert.rejects(setupDev(f), (e) => e.code === 'compose-files');
  assert.equal(f.st.containers.get('shell0').running, true);
  rmSync(f.co, { recursive: true, force: true });
  // Q6 fail closed: the pre-window aura-base image AND its keep-tag are gone → R-a does not claim success, stops at the
  // build step (resumable) and names the operator's way back.
  const g = legacyDev();
  const { dir, made } = await setupDev(g);
  await run(dir, { id: made.id, planDigest: made.planDigest, ops: g.ops, ...opts });
  const keep = `aura-base:prewindow-${made.id}`;
  assert.ok(g.st.images.get(BASE1).has('aura-base'));
  assert.ok(g.st.images.get(BASE0).has(keep), 'the pre-window image survives the build under its keep-tag');
  g.st.images.delete(BASE0);
  await assert.rejects(rollback(dir, { id: made.id, ops: g.ops, ...opts }), (e) => /pre-window aura-base image b{12} is gone \(no aura-base:prewindow-d121-[0-9a-f]{12}\): R-a stopped at the build step/.test(e.message)
    && e.message.includes(`legacy commit ${C0.slice(0, 12)}`) && e.message.includes(`docker tag aura-base ${keep}`) && e.message.includes(`migrate-d121 rollback ${made.id}`));
  const stuck = JSON.parse(readFileSync(join(dir, MIGRATION_DIR, `${made.id}.json`), 'utf8'));
  assert.equal(stuck.state, 'rolling-back');
  assert.equal(stuck.steps.find((x) => x.id === 'build').state, 'reverting', 'the next rollback resumes at the build step');
  // The operator follows the message: a rebuild of the legacy base under the keep-tag; R-a then finishes from it.
  const REBUILT = `sha256:${'e'.repeat(64)}`;
  g.st.images.set(REBUILT, new Set([keep]));
  assert.equal((await rollback(dir, { id: made.id, ops: g.ops, ...opts })).state, 'rolled-back', 'once the keep-tag is back, R-a finishes');
  assert.ok(g.st.images.get(REBUILT).has('aura-base'));
  assert.equal([...g.st.images.values()].some((t) => t.has(keep)), false, 'R-a removed the keep-tag');
  assert.equal(g.st.containers.get('shell0').running, true);
  rmSync(dir, { recursive: true, force: true }); rmSync(g.co, { recursive: true, force: true });
});

test('D121 Q6 Developer layout: the build drops the untagged pre-window aura-base (containerd store); the keep-tag survives build + prune; R-a restores and removes it; acceptance removes it', async () => {
  // Without the keep-tag (the regression of vm6 20261213-102256-vm6): the fake's build drops BASE0 exactly like Docker 29.
  const f = legacyDev();
  const { dir, made } = await setupDev(f);
  const keep = `aura-base:prewindow-${made.id}`;
  await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  const iKeep = f.st.log.indexOf(`tag ${BASE0} ${keep}`); const iBuild = f.st.log.findIndex((l) => / build aura-base aura-os$/.test(l));
  assert.ok(iKeep >= 0 && iKeep < iBuild, 'the keep-tag is set before the build re-points aura-base');
  assert.ok(f.st.images.get(BASE1).has('aura-base'));
  // A dangling-image prune in the window (deploy.sh / disk relief: `docker image prune -f`) keeps a tagged image.
  await f.ops.docker(['image', 'prune', '-f']);
  assert.deepEqual([...f.st.images.get(BASE0)], [keep], 'the pre-window image is still there, only under its keep-tag');
  assert.equal((await rollback(dir, { id: made.id, ops: f.ops, ...opts })).state, 'rolled-back');
  assert.deepEqual([...f.st.images.get(BASE0)], ['aura-base'], 'R-a: aura-base is the pre-window image, the keep-tag is gone');
  rmSync(dir, { recursive: true, force: true }); rmSync(f.co, { recursive: true, force: true });

  // Acceptance: finalize (only with the kernel's record) removes the keep-tag; the window is closed, nothing else changes.
  const a = legacyDev();
  const sa = await setupDev(a);
  const keepA = `aura-base:prewindow-${sa.made.id}`;
  await run(sa.dir, { id: sa.made.id, planDigest: sa.made.planDigest, ops: a.ops, ...opts });
  assert.ok(a.st.images.get(BASE0).has(keepA));
  const rep = await report(sa.dir, { id: sa.made.id, ops: a.ops });
  a.st.volumes.get(`aura-${SCOPE}-app-data`).files.set(`${MIGRATION_DIR}/${sa.made.id}.accepted.json`, JSON.stringify({ journalId: sa.made.id, planDigest: sa.made.planDigest, reportDigest: rep.reportDigest, acceptedAt: 'now' }));
  assert.equal((await finalize(sa.dir, { id: sa.made.id, ops: a.ops })).state, 'finalized');
  assert.equal([...a.st.images.values()].some((t) => t.has(keepA)), false, 'acceptance removed the keep-tag');
  assert.ok(a.st.images.get(BASE1).has('aura-base'), 'aura-base stays the accepted build');
  assert.equal((await finalize(sa.dir, { id: sa.made.id, ops: a.ops })).state, 'finalized', 'a repeated finalize is a no-op');
  rmSync(sa.dir, { recursive: true, force: true }); rmSync(a.co, { recursive: true, force: true });
});

test('D121 O11 Developer layout R-a: networks the new kernel made at its first boot (new systemId) are removed; others stay', async () => {
  const f = legacyDev();
  const { dir, made } = await setupDev(f);
  await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  const sid = made.plan.systemId;
  f.st.networks.set(`aura-${SCOPE}-term-default`, { 'aura.system-id': sid, 'aura.managed-by': 'auraos', 'aura.kind': 'network' });
  f.st.networks.set('somebody-else', { 'aura.system-id': 'other', 'aura.managed-by': 'auraos' });
  assert.equal((await rollback(dir, { id: made.id, ops: f.ops, ...opts })).state, 'rolled-back');
  assert.equal(f.st.networks.has(`aura-${SCOPE}-term-default`), false, 'the first boot\'s Terminal network is gone');
  assert.equal(f.st.networks.has('somebody-else'), true, 'another installation\'s network stays');
  rmSync(dir, { recursive: true, force: true }); rmSync(f.co, { recursive: true, force: true });
});

test('D121 O11 Developer layout: a crash at EVERY docker or git call → resume reaches the same end state', async () => {
  const ref = legacyDev();
  const r = await setupDev(ref);
  await run(r.dir, { id: r.made.id, planDigest: r.made.planDigest, ops: ref.ops, ...opts });
  const strip = (x) => ({ ...x, env: x.env });
  const want = { ...devState(ref), env: null };
  const total = ref.st.calls;
  for (let n = 1; n <= total; n++) {
    const f = legacyDev();
    const { dir, made } = await setupDev(f);
    f.st.crashAt = f.st.calls + n;
    await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }).catch(() => {});
    f.st.crashAt = -1;
    const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
    assert.equal(j.state, 'applied', `crash at call ${n}`);
    assert.deepEqual({ ...strip(devState(f)), env: null }, want, `crash at call ${n}: same end state`);
    assert.match(readFileSync(join(f.co, '.env'), 'utf8'), new RegExp(`^AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=1\nAURA_SYSTEM_ID=${SID}\n`));
    rmSync(dir, { recursive: true, force: true }); rmSync(f.co, { recursive: true, force: true });
  }
  rmSync(ref.co, { recursive: true, force: true });
});

test('D121 O11 Developer layout: tracked uncommitted changes refuse the checkout (nothing copied); R-a never discards them', async () => {
  const f = legacyDev();
  const { dir, made } = await setupDev(f);
  f.st.git.dirty = true;
  await assert.rejects(run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }), /uncommitted changes/);
  assert.equal(f.st.git.head, C0);
  assert.ok(!f.st.volumes.has(`aura-${SCOPE}-app-data`), 'no copy after a refused checkout');
  assert.equal((await rollback(dir, { id: made.id, ops: f.ops, ...opts })).state, 'rolled-back');
  assert.equal(f.st.containers.get('shell0').running, true);
  rmSync(dir, { recursive: true, force: true }); rmSync(f.co, { recursive: true, force: true });
});

test('D121 O11 Developer layout: a checkout with tracked uncommitted changes refuses at plan time (checkout-dirty), read-only', async () => {
  const f = legacyDev();
  f.st.git.dirty = true;
  await assert.rejects(setupDev(f), (e) => e.code === 'checkout-dirty');
  assert.ok(f.st.git.calls.includes('--no-optional-locks status --porcelain --untracked-files=no'), 'no index refresh');
  assert.equal(f.st.git.head, C0);
  rmSync(f.co, { recursive: true, force: true });
});

test('D121 O11 disk check: a copy without 1.2x headroom fails before anything boots; R-a is lossless', async () => {
  const f = legacy();
  const start = endState(f);
  const { dir, made } = setup(f);
  f.st.noDisk = true;
  await assert.rejects(run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }), /not enough disk/);
  assert.ok(!f.st.log.some((l) => l.startsWith('compose')));
  await rollback(dir, { id: made.id, ops: f.ops, ...opts });
  assert.deepEqual(endState(f).vs, start.vs);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 O11 a killed job\'s helper (still copying) is removed before the resume and before R-a; other helpers stay', async () => {
  const f = legacy();
  const { dir, made } = setup(f);
  const own = { 'aura.system-id': SID, 'aura.managed-by': 'auraos', 'aura.kind': 'helper' };
  f.c('stalecopy', `aura-${SCOPE}-migrate-copy-7`, { labels: { ...own, 'aura.logical': 'migration-d121-copy' } });
  f.c('otherhelper', `aura-${SCOPE}-build-x`, { labels: { ...own, 'aura.logical': 'release-build' } });
  f.c('foreignhelper', 'aura-zz-migrate-copy-7', { labels: { ...own, 'aura.system-id': 'other', 'aura.logical': 'migration-d121-copy' } });
  assert.equal((await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts })).state, 'applied');
  assert.equal(f.st.containers.has('stalecopy'), false);
  assert.ok(f.st.containers.has('otherhelper') && f.st.containers.has('foreignhelper'), 'only this installation\'s migration helpers');
  f.c('stalecopy2', `aura-${SCOPE}-migrate-copy-8`, { labels: { ...own, 'aura.logical': 'migration-d121-manifest' } });
  await rollback(dir, { id: made.id, ops: f.ops, ...opts });
  assert.equal(f.st.containers.has('stalecopy2'), false);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 O11 CLI: run through a symlinked tree (release-ctl.sh: /workspace -> the release) it still answers', async () => {
  const { spawnSync } = await import('node:child_process');
  const { symlinkSync, realpathSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const repo = realpathSync(join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..'));
  const tmp = mkdtempSync(join(tmpdir(), 'd121-cli-'));
  symlinkSync(repo, join(tmp, 'workspace'));
  const data = mkdtempSync(join(tmpdir(), 'd121-data-'));
  const r = spawnSync(process.execPath, [join(tmp, 'workspace', 'os/release/migrate-d121.mjs'), 'status', '--data', data], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), []);
  const u = spawnSync(process.execPath, [join(tmp, 'workspace', 'os/release/migrate-d121.mjs'), 'nope'], { encoding: 'utf8' });
  assert.equal(u.status, 64, 'usage through the symlink too');
  rmSync(tmp, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true });
});

test('D121 O11 the image the switch job\'s helpers run carries getfattr (attr): the copy manifest needs it', async () => {
  const { fileURLToPath } = await import('node:url');
  const df = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'Dockerfile'), 'utf8');
  const base = /\nFROM [^\n]* AS base\n[\s\S]*?\n(?=FROM )/.exec(df)?.[0] ?? '';
  assert.match(base, /apt-get install[^&]*\n\s+attr \\\n/, 'the base stage (development and release images build on it) installs attr');
});

test('D121 O11 copy manifest: a Unix socket (a stopped server\'s endpoint, tar cannot copy it) is counted apart, not data', async () => {
  const { MANIFEST_SCRIPT } = await import('../../../os/release/migrate-d121.mjs');
  const { spawnSync } = await import('node:child_process');
  const { createServer } = await import('node:net');
  const { chmodSync, copyFileSync, utimesSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'd121-man-'));
  const a = join(root, 'a'); const b = join(root, 'b'); const bin = join(root, 'bin');
  for (const d of [a, b, join(a, 'kv'), join(b, 'kv'), bin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(a, 'kv', 'dump.rdb'), 'rdb');
  copyFileSync(join(a, 'kv', 'dump.rdb'), join(b, 'kv', 'dump.rdb'));
  const srv = createServer(); await new Promise((r) => srv.listen(join(a, 'kv', 'valkey.sock'), r)); // closing would unlink it
  // Whole-second times on both sides (a copy keeps ns; a Date round trip here would not).
  const T = 1_700_000_000;
  for (const d of [a, b]) for (const p of ['kv/dump.rdb', 'kv', '.']) utimesSync(join(d, p), T, T);
  // A getfattr stand-in (no xattrs here): the helper image has the real one (attr).
  writeFileSync(join(bin, 'getfattr'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'getfattr'), 0o755);
  const man = (d) => JSON.parse(spawnSync(process.execPath, ['-e', MANIFEST_SCRIPT, d, '[]'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).stdout.trim());
  const ma = man(a); const mb = man(b);
  assert.equal(ma.sockets, 1);
  assert.equal(mb.sockets, 0);
  assert.equal(ma.entries, mb.entries);
  assert.equal(ma.digest, mb.digest, 'the socket is not part of the verified data');
  // A directory holding a volatile entry (the journal dir's parent) may change its mtime while the job runs.
  mkdirSync(join(a, 'jr')); mkdirSync(join(b, 'jr'));
  utimesSync(join(a, 'jr'), 1e9, 1e9); utimesSync(join(b, 'jr'), 2e9, 2e9);
  for (const d of [a, b]) utimesSync(d, T, T);
  const manv = (d) => JSON.parse(spawnSync(process.execPath, ['-e', MANIFEST_SCRIPT, d, '["jr/journal"]'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).stdout.trim());
  assert.equal(manv(a).digest, manv(b).digest, 'a volatile parent\'s mtime is not compared');
  assert.notEqual(man(a).digest, man(b).digest, 'any other directory\'s mtime is');
  assert.deepEqual(Object.keys(man(a).parts).sort(), ['.', 'jr', 'kv'], 'per top-level digests for the diagnosis');
  srv.close();
  rmSync(root, { recursive: true, force: true });
});

test('D121 O11 copy manifest: getfattr\'s "No such file" for a dangling symlink is accepted, any other getfattr error fails', async () => {
  const { MANIFEST_SCRIPT } = await import('../../../os/release/migrate-d121.mjs');
  const { spawnSync } = await import('node:child_process');
  const { chmodSync, symlinkSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'd121-xa-'));
  const v = join(root, 'v'); const bin = join(root, 'bin');
  mkdirSync(join(v, '.pnpm', 'node_modules'), { recursive: true }); mkdirSync(bin);
  symlinkSync('../../gone', join(v, '.pnpm', 'node_modules', 'pkg'));
  const fake = (msg) => { writeFileSync(join(bin, 'getfattr'), `#!/bin/sh\necho 'getfattr: ${msg}: No such file or directory' >&2\nexit 1\n`); chmodSync(join(bin, 'getfattr'), 0o755); };
  const man = () => JSON.parse(spawnSync(process.execPath, ['-e', MANIFEST_SCRIPT, v, '[]'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).stdout.trim());
  fake('./.pnpm/node_modules/pkg');
  assert.match(man().digest ?? '', /^[0-9a-f]{64}$/, 'a dangling link only: verified');
  fake('./.pnpm/node_modules');
  assert.match(man().error ?? '', /^xattrs-unverifiable: getfattr failed \(exit 1\): getfattr: \.\/\.pnpm\/node_modules: No such file/, 'not a symlink: fails, naming it');
  rmSync(root, { recursive: true, force: true });
});

test('D121 O11 Developer layout: a pre-D117.6 checkout gets AURA_BIND/AURA_PROOT_HOST recorded from the legacy shell; R-a restores the .env', async () => {
  const f = legacyDev();
  writeFileSync(join(f.co, '.env'), 'X=1\n');
  mkdirSync(join(f.co, 'os'), { recursive: true }); writeFileSync(join(f.co, 'os', 'developer-env.sh'), '# stand-in\n');
  const { dir, made } = await setupDev(f);
  assert.equal((await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts })).state, 'applied');
  assert.ok(f.st.log.includes(`sh record --dir ${f.co} --container shell0 --legacy-families`), 'record from the legacy shell, by id');
  const iRec = f.st.log.findIndex((l) => l.startsWith('sh record')); const iBuild = f.st.log.findIndex((l) => / build aura-base aura-os$/.test(l));
  assert.ok(iRec >= 0 && iRec < iBuild, 'recorded before the build/up that needs them');
  assert.match(readFileSync(join(f.co, '.env'), 'utf8'), /^X=1\nAURA_SYSTEM_ID=.*\nAURA_BIND=0\.0\.0\.0\nAURA_PROOT_HOST=true\n$/s);
  await rollback(dir, { id: made.id, ops: f.ops, ...opts });
  assert.equal(readFileSync(join(f.co, '.env'), 'utf8'), 'X=1\n', 'R-a: the .env exactly as before');
  rmSync(dir, { recursive: true, force: true }); rmSync(f.co, { recursive: true, force: true });
});

test('D121 O11 the real ops run docker and sh from / (release-ctl.sh removed the ctl container\'s WORKDIR)', async () => {
  const { dockerOps } = await import('../../../os/release/migrate-d121.mjs');
  const { spawnSync } = await import('node:child_process');
  const tmp = mkdtempSync(join(tmpdir(), 'd121-cwd-'));
  // A process whose cwd was removed: `sh -c pwd` through the job's ops must still work.
  const script = `process.chdir(${JSON.stringify(tmp)}); require('node:fs').rmSync(${JSON.stringify(tmp)}, { recursive: true });
    import(${JSON.stringify(new URL('../../../os/release/migrate-d121.mjs', import.meta.url).href)}).then(async (m) => {
      const r = await m.dockerOps({ docker: 'sh' }).docker(['-c', 'pwd']); console.log(JSON.stringify(r)); });`;
  const out = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  const r = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.equal(r.status, 0, out.stderr);
  assert.equal(r.stdout.trim(), '/');
  assert.equal(typeof dockerOps().sh, 'function');
});

test('D121 O11 R-a after a failed first boot: workloads the new kernel already started go first, then the networks; R-a finishes', async () => {
  const f = legacyDev();
  const { dir, made } = await setupDev(f);
  // The new kernel starts a workload during its boot, then its health never turns ok.
  const real = f.ops.docker;
  f.ops.docker = (a, o) => {
    if (a[0] === 'exec') {
      if (![...f.st.containers.values()].some((x) => x.labels['aura.kind'] === 'instance' && x.id.startsWith('early'))) f.c('early1', `aura-${SCOPE}-early`, { labels: { 'aura.system-id': SID, 'aura.managed-by': 'auraos', 'aura.kind': 'instance', 'aura.app': 'io.x.a' } });
      return { status: 0, stdout: JSON.stringify({ startedAt: '2100-01-01T00:00:00.000Z', error: 'boot refused' }), stderr: '' };
    }
    return real(a, o);
  };
  await assert.rejects(run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts }), /boot refused/);
  f.ops.docker = real;
  assert.equal((await rollback(dir, { id: made.id, ops: f.ops, ...opts })).state, 'rolled-back');
  assert.equal(f.st.containers.has('early1'), false, 'the early workload removed');
  assert.equal(f.st.containers.get('shell0').running, true);
  assert.deepEqual([...f.st.networks.keys()].filter((n) => n.startsWith(`aura-${SCOPE}`)), [], 'no network of the new project left');
  rmSync(dir, { recursive: true, force: true }); rmSync(f.co, { recursive: true, force: true });
});

test('os/boot.sh: the install uses the data volume\'s store and metadata cache, prefers it offline; a node_modules of another store is emptied first', () => {
  const boot = readFileSync(join(import.meta.dirname, '..', '..', '..', 'os', 'boot.sh'), 'utf8');
  const start = boot.indexOf('BOOT_PNPM_STORE=/data/aura/pnpm-store');
  const end = boot.indexOf("  || echo '[aura] pnpm install exited non-zero", start);
  assert.ok(start > 0 && end > start, 'the install block');
  const dir = mkdtempSync(join(tmpdir(), 'boot-store-'));
  const block = boot.slice(start, end).replaceAll('/data/aura/pnpm-store', `${dir}/data/aura/pnpm-store`).replaceAll('/workspace/node_modules', `${dir}/nm`);
  // `run` records the command it was given instead of installing
  const script = `LOG=${dir}/log; INFRA_NPMRC=; run() { printf '%s\\n' "$@" > ${dir}/run; }\n${block}\n`;
  const sh = (files) => {
    rmSync(join(dir, 'nm'), { recursive: true, force: true }); mkdirSync(join(dir, 'nm', 'pkg'), { recursive: true });
    for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, 'nm', f), c);
    execFileSync('sh', ['-c', script]);
    return { left: readdirSync(join(dir, 'nm')).sort(), run: readFileSync(join(dir, 'run'), 'utf8').split('\n') };
  };
  const foreign = sh({ '.modules.yaml': '{\n  "storeDir": "/workspace/.pnpm-store/v11"\n}\n' });
  assert.deepEqual(foreign.left, [], 'another store: the mount point is emptied (never removed)');
  const own = sh({ '.modules.yaml': `{\n  "storeDir": "${dir}/data/aura/pnpm-store/v11"\n}\n` });
  assert.deepEqual(own.left, ['.modules.yaml', 'pkg'], 'its own store: kept');
  assert.deepEqual(sh({}).left, ['pkg'], 'no install record: nothing removed');
  for (const e of [`pnpm_config_store_dir=${dir}/data/aura/pnpm-store`, `pnpm_config_cache_dir=${dir}/data/aura/pnpm-store/metadata-cache`,
    'pnpm_config_prefer_offline=true', 'pnpm_config_confirm_modules_purge=false']) assert.ok(own.run.includes(e), e);
  rmSync(dir, { recursive: true, force: true });
});

test('D121 resume after a kill: the killed job\'s lock holder is proved gone by Docker (absent or stopped container), never a live one', async () => {
  const C = 'c'.repeat(64);
  const ops = (r) => ({ docker: async (args) => { assert.deepEqual(args.slice(0, 4), ['container', 'inspect', '-f', '{{.State.Running}}']); return r; } });
  const self = { bootId: 'b', container: 'd'.repeat(64) };
  const h = { jobId: 'j', at: 1, container: C };
  assert.equal(await holderContainerGone(ops({ status: 1, stdout: '', stderr: 'Error: No such container: ' + C }), h, self), true, 'removed');
  assert.equal(await holderContainerGone(ops({ status: 0, stdout: 'false\n', stderr: '' }), h, self), true, 'stopped (docker kill)');
  assert.equal(await holderContainerGone(ops({ status: 0, stdout: 'true\n', stderr: '' }), h, self), false, 'running: never released');
  assert.equal(await holderContainerGone(ops({ status: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }), h, self), false, 'unknown: not proved');
  const never = { docker: async () => { throw new Error('not asked'); } };
  assert.equal(await holderContainerGone(never, { ...h, container: self.container }, self), false, 'its own container: the pid rule decides');
  assert.equal(await holderContainerGone(never, { jobId: 'j', at: 1 }, self), false, 'an older holder without a container');
  assert.equal(await holderContainerGone(never, { ...h, container: 'x' }, self), false, 'not a container id');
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
  assert.throws(() => quarantineMount(mounts, '/data/../etc/x'), /on no mount/);
  assert.throws(() => quarantineMount(mounts, '/data/kv.redis-x,readonly=false'), /comma/);
});

// Owner D9 D #2 = C (option A): the D121 switch refuses a source below the target's supported upgrade floor, at plan
// time (before anything moves), with the shared check (os/release/floor.mjs) and code min-from; no bypass.
const floorCtx = (f, extra) => ({
  release: 'r2', releaseRecord: { version: '0.1.0-alpha.2', images: { shell: 'aura-shell:r2', base: 'aura-base:r2' } }, legacyCurrent: 'r1',
  composeEnv: { COMPOSE_PROJECT_NAME: 'aura', AURA_APP_DATA_VOLUME: 'aura_aura-app-data' }, composeFile: COMPOSE, imageId: IMG,
  inspect: (id) => JSON.parse(f.ops.docker(['container', 'inspect', id]).stdout || '[{}]')[0], ...extra,
});

test('D121 upgrade floor (Normal layout plan): below the floor or an unreadable source refuses; at and above it plan', () => {
  const f = legacy();
  for (const [fromVersion, ok] of [['0.0.69', false], ['0.0.62', false], [null, false], ['0.0.70', true], ['0.0.72', true]]) {
    const run1 = () => planFrom(inventory(), floorCtx(f, { fromVersion, minFrom: '0.0.70' }));
    if (ok) assert.ok(run1().planDigest, `${fromVersion} plans`);
    else {
      assert.throws(run1, (e) => e.code === 'min-from' && e.exit === 3 && /updates only from AuraOS 0\.0\.70 or later/.test(e.message) && /Nothing was changed/.test(e.message), `${fromVersion} refused`);
      if (fromVersion) assert.throws(run1, new RegExp(`runs AuraOS ${fromVersion.replace(/\./g, '\\.')}`));
    }
  }
  assert.ok(planFrom(inventory(), floorCtx(f, { fromVersion: '0.0.1', minFrom: null })).planDigest, 'a target without a floor: nothing to enforce');
});

test('D121 upgrade floor (Developer layout): the checkout HEAD\'s package.json is the source version; below the floor refuses', async () => {
  const f = legacyDev();
  const ins = (id) => JSON.parse(f.ops.docker(['container', 'inspect', id]).stdout || '[{}]')[0];
  const plan = async () => {
    const developer = { ...developerSource(ins('shell0')), ...await checkoutFacts(f.ops, f.co, C1) };
    return planFrom(inventoryDev(), {
      release: 'r2', releaseRecord: { version: '0.1.0-alpha.2', commit: C1, images: { shell: 'aura-shell:r2' } }, legacyCurrent: null,
      composeEnv: {}, imageId: IMG, inspect: ins, minFrom: '0.0.70', developer, fromVersion: developer.version,
    });
  };
  assert.equal((await checkoutFacts(f.ops, f.co, C1)).version, '0.0.72');
  assert.ok((await plan()).planDigest, '0.0.72 (live) plans');
  f.st.git.pkg = '{"name":"aura","version":"0.0.66"}';
  await assert.rejects(plan(), (e) => e.code === 'min-from' && /runs AuraOS 0\.0\.66/.test(e.message));
  f.st.git.pkg = '{"name":"aura"}';
  await assert.rejects(plan(), (e) => e.code === 'min-from' && /cannot be read/.test(e.message));
  f.st.git.pkg = '{"name":"aura","version":"0.0.70"}';
  assert.ok((await plan()).planDigest, 'at the floor: plans');
});

test('D121 upgrade floor (CLI plan): the target release tree\'s floor file applies; an invalid one refuses (exit 3, JSON)', async () => {
  const F = await import(new URL('../../../os/release/floor.mjs', import.meta.url).href);
  const dir = mkdtempSync(join(tmpdir(), 'd121-floor-'));
  mkdirSync(join(dir, 'os/release'), { recursive: true });
  writeFileSync(join(dir, F.FLOOR_FILE), JSON.stringify({ minFrom: '0.0.70' }));
  assert.equal(F.treeFloor(dir), '0.0.70');
  writeFileSync(join(dir, F.FLOOR_FILE), '{"minFrom":"latest"}');
  assert.throws(() => F.treeFloor(dir), (e) => e.code === 'invalid-floor');
  assert.equal(F.treeFloor(join(dir, 'nothing')), null);
});

// C11 run 20261217-010427-vm6 (release-progress #17): R-a's `rm -f` of a `--rm` workload the daemon was already
// auto-removing answered "removal of container … is already in progress"; R-a aborted, the journal stuck at rolling-back.
const RACE = (id) => ({ status: 1, stdout: '', stderr: `Error response from daemon: removal of container ${id} is already in progress` });

test('C12 removeContainer: "already in progress" / "No such container" count only once inspect proves it gone (bounded); anything else fails', async () => {
  const fake = (rm, gone, { inspectErr = 'Error response from daemon: No such container: x' } = {}) => {
    const st = { calls: [], sleeps: 0, inspects: 0 };
    return { st, ops: {
      sleep: async () => { st.sleeps++; },
      docker: async (a) => {
        st.calls.push(a.join(' '));
        if (a[0] === 'rm') return rm;
        if (a[0] === 'container' && a[1] === 'inspect') { st.inspects++; return st.inspects > gone ? { status: 1, stdout: '', stderr: inspectErr } : { status: 0, stdout: '[{}]', stderr: '' }; }
        throw new Error(`unexpected ${a.join(' ')}`);
      },
    } };
  };
  // Removed: no inspect.
  let f = fake({ status: 0, stdout: 'x', stderr: '' }, 0);
  await removeContainer(f.ops, 'x', 'removing x');
  assert.deepEqual(f.st.calls, ['rm -f x']);
  // The race, still there twice, then gone: success after waiting.
  f = fake(RACE('x'), 2);
  await removeContainer(f.ops, 'x', 'removing x');
  assert.equal(f.st.inspects, 3); assert.equal(f.st.sleeps, 2);
  // No such container, gone at once.
  f = fake({ status: 1, stdout: '', stderr: 'Error response from daemon: No such container: x' }, 0);
  await removeContainer(f.ops, 'x', 'removing x');
  // The race, but it never goes: fails after the bounded wait.
  f = fake(RACE('x'), Infinity);
  await assert.rejects(removeContainer(f.ops, 'x', 'removing x'), /removing x failed: .*already in progress.*not gone after/);
  assert.equal(f.st.inspects, RM_GONE_POLLS + 1); assert.equal(f.st.sleeps, RM_GONE_POLLS);
  // The race, but inspect cannot prove absence (a daemon error): fails, never assumed gone.
  f = fake(RACE('x'), 0, { inspectErr: 'Cannot connect to the Docker daemon' });
  await assert.rejects(removeContainer(f.ops, 'x', 'removing x'), /not gone after/);
  // Any other rm error fails at once, no wait.
  f = fake({ status: 1, stdout: '', stderr: 'Error response from daemon: cannot remove container: device or resource busy' }, 0);
  await assert.rejects(removeContainer(f.ops, 'x', 'removing x'), /removing x failed: .*busy/);
  assert.equal(f.st.inspects, 0);
  // Without force the plain rm is used.
  f = fake({ status: 0, stdout: '', stderr: '' }, 0);
  await removeContainer(f.ops, 'x', 'removing x', { force: false });
  assert.deepEqual(f.st.calls, ['rm x']);
});

test('C12 R-a: a new workload the daemon is already auto-removing (--rm race) is waited for; the journal reaches rolled-back. One that stays fails closed (rolling-back)', async () => {
  for (const stays of [false, true]) {
    const f = legacy();
    const { dir, made } = setup(f);
    assert.equal((await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts })).state, 'applied');
    const real = f.ops.docker; let raced = 0;
    f.ops.docker = (a, o) => {
      // The daemon's auto-removal of a stopped --rm workload wins the race against R-a's rm -f.
      if (a[0] === 'rm' && a.includes('-f') && a.at(-1).startsWith('ni') && !raced++) {
        if (!stays) f.st.containers.delete(a.at(-1));
        return RACE(a.at(-1));
      }
      return real(a, o);
    };
    if (stays) {
      await assert.rejects(rollback(dir, { id: made.id, ops: f.ops, ...opts }), /already in progress.*not gone after/);
      const jf = JSON.parse(readFileSync(join(dir, MIGRATION_DIR, `${made.id}.json`), 'utf8'));
      assert.equal(jf.state, 'rolling-back', 'fail closed: resumable');
      f.ops.docker = real; // the daemon finished; a second R-a completes
      assert.equal((await rollback(dir, { id: made.id, ops: f.ops, ...opts })).state, 'rolled-back');
    } else {
      assert.equal((await rollback(dir, { id: made.id, ops: f.ops, ...opts })).state, 'rolled-back');
    }
    assert.equal(raced >= 1, true, 'the race was exercised');
    assert.equal([...f.st.containers.keys()].some((id) => id.startsWith('ni')), false, 'no new workload left');
    assert.equal(f.st.containers.get('shell0').running, true, 'the legacy shell runs again');
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── C18 P2 option A: an SDK-era per-app sidecar volume is claimed, copied (labelled) and then mounted scoped ─────

test('C18 P2 (A): a claimed per-app sidecar volume is copied to aura-<scope>-aura-<appId>-<vol> with owner labels; P2 then mounts the copy, never the original', async (t) => {
  const f = legacy();
  f.vol('aura-io.x.a-data', { 'pg/PG_VERSION': '16', 'pg/base/1': 'rows' });
  // The real scope of SID (the kernel derives it; the fixtures' SCOPE is a stand-in), as the resolver's inventory names it.
  const { deriveScope } = await import('../dist/runtimes/container/ownership.js');
  const scope = deriveScope(SID);
  const inv = inventory({ scope });
  // The item exactly as the resolver's inventory makes it from the manifest evidence (runtime-ownership.test.mjs).
  inv.claim.items.splice(-1, 0, { ref: 'volume:aura-io.x.a-data', name: 'aura-io.x.a-data', kind: 'volume', current: { class: 'ambiguous', reason: 'unlabelled' },
    evidence: ['per-app-volume-of:io.x.a/data'], dependencies: [], change: 'record' });
  const { dir, made } = setup(f, inv);
  const SV = `aura-${scope}-aura-io.x.a-data`;
  assert.ok(made.plan.volumes.some((v) => v.from === 'aura-io.x.a-data' && v.to === SV), 'claimed and planned');
  const before = new Map([...f.st.volumes.get('aura-io.x.a-data').files]);
  const j = await run(dir, { id: made.id, planDigest: made.planDigest, ops: f.ops, ...opts });
  assert.equal(j.state, 'applied');
  const copy = f.st.volumes.get(SV);
  assert.deepEqual(copy.labels, { 'aura.system-id': SID, 'aura.managed-by': 'auraos', 'aura.kind': 'volume', 'aura.logical': 'aura-io.x.a-data', 'aura.contract': '1' });
  assert.deepEqual(new Map([...copy.files]), before, 'contents copied');
  assert.deepEqual(new Map([...f.st.volumes.get('aura-io.x.a-data').files]), before, 'the original is untouched: the rollback point');
  assert.deepEqual(f.st.volumes.get('aura-io.x.a-data').labels, {}, 'the original stays unlabelled');

  // P2 on the migrated install: the runtime's probe (real containerSidecars over this daemon state) and the kernel's pick.
  const childProcess = (await import('node:child_process')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  t.mock.method(childProcess, 'execFile', (cmd, args, _o, cb) => {
    const v = args[0] === 'volume' && args[1] === 'inspect' ? f.st.volumes.get(args.at(-1)) : undefined;
    queueMicrotask(() => (v ? cb(null, `${JSON.stringify(v.labels)}\n`, '') : cb(Object.assign(new Error('no such volume'), { code: 1 }), '', `Error: no such volume: ${args.at(-1)}`)));
    return { stdin: { end() {} } };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const { containerSidecars } = await import('../dist/runtimes/container/sidecars.js');
  const { perAppVolumeSource } = await import('../dist/app-manager/sidecar-spec.js');
  const found = await containerSidecars({}, { baseImage: 'aura-base', systemId: () => SID }).perAppStorage('aura-io.x.a-data');
  assert.equal(found.scoped.name, SV);
  assert.equal(found.scoped.state, 'owned');
  assert.equal(found.legacy.state, 'unowned');
  assert.equal(perAppVolumeSource(found, 'db'), SV, 'the scoped copy is mounted; the unlabelled original never is');
  rmSync(dir, { recursive: true, force: true });
});
