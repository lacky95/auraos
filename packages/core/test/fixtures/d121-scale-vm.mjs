// D121 switch job at live scale on a real Docker host (test VM only, synthetic data, own volumes; never live).
// Runs in a container of the release/shell image with the Docker socket, the host cgroup tree at /hostcg (ro) and this
// tree at /w:  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v /sys/fs/cgroup:/hostcg:ro -v <tree>:/w:ro
//   -e IMG=<image id> [-e S=1000000 -e L=7 -e Y=800000] --entrypoint node <image> /w/packages/core/test/fixtures/d121-scale-vm.mjs
// A pnpm-like volume: S store files, each hardlinked L times into package trees, Y symlinks (some dangling), a
// SELinux-shaped security.selinux xattr on every inode. Then, with the switch job's own code (copy-volumes apply,
// manifestOf, the helpers): copy + verify, a second manifest (stable digest), detection at scale (an xattr changed)
// and on a small real tree (content, missing, extra, xattr, hardlink → copy), cancellation (cancelHelpers), a
// SIGKILLed job (orphan helper: refused, removed under the lock's cleanup, retry without a name clash).
// One JSON line per phase on stdout: elapsed ms, peak anon/total memory of the helper containers (cgroup), disk.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cancelHelpers, dockerOps, helperName, manifestOf, removeStaleHelpers, steps } from '../../../../os/release/migrate-d121.mjs';

const IMG = process.env.IMG, S = Number(process.env.S || 1_000_000), L = Number(process.env.L || 7), Y = Number(process.env.Y || 800_000);
const SID = 'd121scale-0000', SCOPE = 'd121scale';
const V = { src: 'aura-d121scale-src', dst: 'aura-d121scale-dst', dst2: 'aura-d121scale-dst2', sm: 'aura-d121scale-sm', smd: 'aura-d121scale-smd' };
const ops = dockerOps();
const plan = (volumes = []) => ({ scope: SCOPE, systemId: SID, target: { imageId: IMG }, volumes, legacy: { shell: { id: 'none' }, checkout: '/' }, workloads: [], layout: 'normal' });
const log = (o) => console.log(JSON.stringify({ at: new Date().toISOString(), ...o }));
const sh = (args) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 1 << 26 });

// Peak memory per helper (cgroup v2 of the host): anon = the process heap/RSS, peak = incl. page cache.
const peaks = {};
const sample = () => {
  for (const l of sh(['ps', '--no-trunc', '--filter', `label=aura.system-id=${SID}`, '--format', '{{.ID}} {{.Names}}']).stdout.trim().split('\n').filter(Boolean)) {
    const [id, name] = l.split(' ');
    try {
      const st = readFileSync(`/hostcg/system.slice/docker-${id}.scope/memory.stat`, 'utf8');
      const anon = Number(/^anon (\d+)/m.exec(st)?.[1] ?? 0);
      let peak = 0; try { peak = Number(readFileSync(`/hostcg/system.slice/docker-${id}.scope/memory.peak`, 'utf8')); } catch {}
      const p = (peaks[name] ??= { anonMiB: 0, peakMiB: 0 });
      p.anonMiB = Math.max(p.anonMiB, Math.round(anon / 2 ** 20)); p.peakMiB = Math.max(p.peakMiB, Math.round(peak / 2 ** 20));
    } catch {}
  }
};
const timer = setInterval(sample, 3000);
const phase = async (name, fn) => {
  for (const k of Object.keys(peaks)) delete peaks[k];
  const t0 = Date.now();
  try { const r = await fn(); sample(); log({ phase: name, ok: true, ms: Date.now() - t0, peaks: { ...peaks }, ...r }); return r; }
  catch (e) { log({ phase: name, ok: false, ms: Date.now() - t0, peaks: { ...peaks }, error: String(e.message ?? e).slice(0, 600) }); throw e; }
};
const runIn = (vol, script, { caps = [], ro = false } = {}) => {
  const r = sh(['run', '--rm', '--network', 'none', '--label', `aura.system-id=${SID}-fx`, '--cap-drop', 'ALL', ...caps.flatMap((c) => ['--cap-add', c]),
    '--mount', `type=volume,source=${vol},target=/v${ro ? ',readonly' : ''}`, '-e', `S=${S}`, '-e', `L=${L}`, '-e', `Y=${Y}`, '--entrypoint', 'sh', IMG, '-c', script]);
  if (r.status !== 0) throw new Error(`fixture: ${(r.stderr || r.stdout).slice(-400)}`);
  return r.stdout;
};
const copyStep = (p) => steps(p, ops, { journal: () => ({ id: 'scale', steps: [] }), dataDir: '/nonexistent' }).find((s) => s.id === 'copy-volumes');
// Waits until the copy helper runs (the source manifest/disk check comes first), then a little into the tar.
const copyRunning = async () => { const n = helperName({ scope: SCOPE }, 'copy'); for (let i = 0; i < 600; i++) { if (sh(['ps', '-q', '--filter', `name=^${n}$`]).stdout.trim()) { await new Promise((r) => setTimeout(r, Number(process.env.INTO_MS || 45_000))); return; } await new Promise((r) => setTimeout(r, 1000)); } };
const copy = async (from, to) => (await copyStep(plan([{ from, to }])).apply({ volumes: [{ from, to, existed: false }] })).volumes[0];
const label = '0x' + Buffer.from('system_u:object_r:container_file_t:s0:c123,c456\0').toString('hex');

// The generator (inside a helper-like container, /v the volume): store, packages with hardlinks, symlinks, xattrs.
const GEN = String.raw`
const fs = require('fs'); const S = +process.env.S, L = +process.env.L, Y = +process.env.Y, PER = 50;
const P = Math.ceil(S / PER), out = fs.openSync('/tmp/xattrs', 'w'); let xa = '';
const x = (p) => { xa += '# file: ' + p + '\nsecurity.selinux=' + process.env.LABEL + '\n\n'; if (xa.length > 1 << 20) { fs.writeSync(out, xa); xa = ''; } };
const md = (p) => { fs.mkdirSync('/v/' + p, { recursive: true }); x(p); };
for (let b = 0; b < 256; b++) md('.pnpm-store/v3/files/' + b.toString(16).padStart(2, '0'));
for (let i = 0; i < S; i++) { const p = '.pnpm-store/v3/files/' + (i % 256).toString(16).padStart(2, '0') + '/' + i.toString(36) + '-index.js'; fs.writeFileSync('/v/' + p, 'module.exports = ' + i + ';\n'); if (i % 7 === 0) fs.chownSync('/v/' + p, 1000, 1000); if (i % 11 === 0) fs.chmodSync('/v/' + p, 0o755); x(p); }
let y = 0;
for (let k = 0; k < P; k++) for (let c = 0; c < L; c++) {
  const d = 'node_modules/.pnpm/p' + k + '@1.0.' + c + '/node_modules/p' + k; md(d);
  for (let j = 0; j < PER && k * PER + j < S; j++) { const i = k * PER + j; fs.linkSync('/v/.pnpm-store/v3/files/' + (i % 256).toString(16).padStart(2, '0') + '/' + i.toString(36) + '-index.js', '/v/' + d + '/f' + j + '.js'); }
  const want = Math.ceil(Y / (P * L));
  for (let m = 0; m < want && y < Y; m++, y++) fs.symlinkSync(y % 800 === 0 ? '../../missing' + y : '../../p' + ((k + m + 1) % P) + '@1.0.0/node_modules/p' + ((k + m + 1) % P), '/v/node_modules/.pnpm/p' + k + '@1.0.' + c + '/node_modules/dep' + m);
}
fs.writeSync(out, xa); fs.closeSync(out);
`;

(async () => {
  log({ phase: 'config', S, L, Y, IMG, expectEntries: S * (L + 1) + Y + Math.ceil(S / 50) * L * 4 + 260 });
  const clean = async () => {
    for (const id of sh(['ps', '-aq', '--filter', `label=aura.system-id=${SID}`]).stdout.trim().split('\n').filter(Boolean)) sh(['rm', '-f', id]);
    for (const id of sh(['ps', '-aq', '--filter', `label=aura.system-id=${SID}-fx`]).stdout.trim().split('\n').filter(Boolean)) sh(['rm', '-f', id]);
    for (const v of Object.values(V)) sh(['volume', 'rm', '-f', v]);
  };
  await phase('clean', clean);
  for (const v of [V.src, V.sm]) sh(['volume', 'create', v]);
  await phase('generate', async () => {
    runIn(V.src, `set -e; LABEL=${label} node -e '${GEN.replace(/'/g, `'\\''`)}'; cd /v && setfattr --restore=/tmp/xattrs`, { caps: ['CHOWN', 'FOWNER', 'DAC_OVERRIDE', 'SYS_ADMIN'] });
    const du = runIn(V.src, 'du -sB1M /v | cut -f1; df -i /v | tail -1', { ro: true }).trim().split('\n');
    return { usedMiB: Number(du[0]), inodes: du[1] };
  });
  const big = await phase('copy+verify (tar, manifest src, manifest dst)', async () => copy(V.src, V.dst));
  await phase('stable digest (second manifest of the source)', async () => {
    const m = await manifestOf(ops, plan(), V.src, 'manifest');
    if (m.digest !== big.digest) throw new Error(`digest changed: ${m.digest} vs ${big.digest}`);
    return { entries: m.entries, xattrBlocks: m.xattrBlocks, digest: m.digest.slice(0, 16) };
  });
  await phase('detect at scale: one xattr changed on a hardlinked store file of the copy', async () => {
    runIn(V.dst, 'setfattr -n security.selinux -v 0x733000 /v/.pnpm-store/v3/files/00/0-index.js', { caps: ['SYS_ADMIN'] });
    const m = await manifestOf(ops, plan(), V.dst, 'manifest');
    if (m.digest === big.digest) throw new Error('an xattr change was not detected');
    return { detected: true, entries: m.entries };
  });
  // Small real tree: every mutation kind through the real tar/getfattr helpers.
  await phase('detect small: content, missing, extra, xattr, hardlink → copy', async () => {
    runIn(V.sm, `set -e; S=3000 L=3 Y=500 LABEL=${label} node -e '${GEN.replace(/'/g, `'\\''`)}'; cd /v && setfattr --restore=/tmp/xattrs`, { caps: ['CHOWN', 'FOWNER', 'DAC_OVERRIDE', 'SYS_ADMIN'] });
    const ref = await copy(V.sm, V.smd);
    const f = '/v/.pnpm-store/v3/files/01/1-index.js';
    const muts = {
      content: `t=$(stat -c %y ${f}); printf 'module.exports = 9;\\n' > ${f}; touch -d "$t" ${f}`,
      missing: 'rm /v/node_modules/.pnpm/p0@1.0.0/node_modules/p0/f3.js',
      extra: 'd=/v/node_modules/.pnpm/p0@1.0.0/node_modules/p0; t=$(stat -c %y $d); : > $d/extra.js; touch -d "$t" $d',
      xattr: `setfattr -n security.selinux -v 0x733000 ${f}`,
      'hardlink→copy': 'p=/v/node_modules/.pnpm/p0@1.0.0/node_modules/p0/f1.js; d=$(dirname $p); t=$(stat -c %y $d); cp -p $p $p.tmp && mv $p.tmp $p; touch -d "$t" $d',
    };
    const out = {};
    for (const [k, s] of Object.entries(muts)) {
      runIn(V.smd, `set -e; ${s}`, { caps: ['SYS_ADMIN', 'DAC_OVERRIDE', 'FOWNER', 'CHOWN'] });
      out[k] = (await manifestOf(ops, plan(), V.smd, 'manifest')).digest !== ref.digest ? 'detected' : 'MISSED';
      await copy(V.sm, V.smd); // the copy step restores (and re-verifies) the target
    }
    if (Object.values(out).some((x) => x !== 'detected')) throw new Error(JSON.stringify(out));
    return { entries: ref.entries, xattrBlocks: ref.xattrBlocks, ...out };
  });
  await phase('cancel mid-copy (cancelHelpers): helper removed, nothing left', async () => {
    const p = copy(V.src, V.dst2).then(() => 'finished', (e) => `rejected: ${e.message.slice(0, 160)}`);
    await copyRunning();
    const before = sh(['ps', '-q', '--filter', `name=^${helperName({ scope: SCOPE }, 'copy')}$`]).stdout.trim();
    const t0 = Date.now(); await cancelHelpers(ops); const result = await p;
    const left = sh(['ps', '-aq', '--filter', `label=aura.system-id=${SID}`]).stdout.trim();
    if (!before || left) throw new Error(`helper running before: ${Boolean(before)}; left after: ${left}`);
    return { result, removeMs: Date.now() - t0 };
  });
  await phase('SIGKILLed job: orphan refused, removed by the lock cleanup, retry without a name clash', async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { steps, dockerOps } from '/w/os/release/migrate-d121.mjs';
const p = { scope: '${SCOPE}', systemId: '${SID}', target: { imageId: '${IMG}' }, volumes: [{ from: '${V.src}', to: '${V.dst2}' }], legacy: { shell: { id: 'none' }, checkout: '/' }, workloads: [], layout: 'normal' };
await steps(p, dockerOps(), { journal: () => ({ id: 'x', steps: [] }) }).find((s) => s.id === 'copy-volumes').apply({ volumes: p.volumes });`], { detached: true, stdio: 'ignore' });
    await copyRunning();
    process.kill(-child.pid, 'SIGKILL'); // the job and its docker client, as a killed ctl container leaves them
    await new Promise((r) => setTimeout(r, 3000));
    const orphan = sh(['ps', '-q', '--filter', `name=^${helperName({ scope: SCOPE }, 'copy')}$`]).stdout.trim();
    if (!orphan) throw new Error('no orphan helper after SIGKILL (nothing to test)');
    const refused = await copy(V.sm, V.smd).then(() => 'NOT REFUSED', (e) => e.message.slice(0, 160));
    if (!/still running/.test(refused)) throw new Error(`retry beside a running orphan: ${refused}`);
    await removeStaleHelpers(ops, plan());
    const left = sh(['ps', '-aq', '--filter', `label=aura.system-id=${SID}`]).stdout.trim();
    const retry = await copy(V.sm, V.smd);
    return { orphan: orphan.slice(0, 12), refused, leftAfterCleanup: left || 'none', retry: `ok ${retry.entries} entries` };
  });
  await phase('clean', clean);
  clearInterval(timer);
})().catch(async (e) => { clearInterval(timer); log({ phase: 'abort', error: String(e.message ?? e).slice(0, 400) }); process.exitCode = 1; });
