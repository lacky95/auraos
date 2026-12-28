// Phase 6 stream U: the updater's release program (SelfUpdater modes
// `release` and `rollback`), RUN with a fake docker/curl against a real data
// root and the real os/release/activate.mjs: the activation reaches "accepting
// writes"; a release that fails before that is rolled back with its data
// (the marker key is gone); a rollback restores the data only when chosen; a
// second job is refused by the lock. Like updater-script.test.mjs, this is
// generated shell: only running it proves it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, V, tmp, write } from './release-fixtures.mjs';
import { RELEASE_STEPS, renderReleaseScript } from '../dist/updater/SelfUpdater.js';

const LAYOUT = await import(join(ROOT, 'os/release/layout.mjs'));
const A = await import(join(ROOT, 'os/release/activate.mjs'));
const ACT = join(ROOT, 'os/release/activate.mjs');
const JOB = '2026-11-27T12-00-00-000Z';
const AID = 'main-aaaaaaaaaaaa-11111111';
const BID = 'main-bbbbbbbbbbbb-22222222';

function putRelease(data, id, apps = {}) {
  const dir = LAYOUT.layout(data).release(id);
  write(dir, 'package.json', `{"name":"aura","release":"${id}"}\n`);
  const rec = {
    v: 1, id, version: null, commit: 'c'.repeat(40), gitTree: 't'.repeat(40), channel: 'main', maturity: null,
    meta: { signed: false, metaDigest: null, securityUpdate: false }, provenance: 'upstream-unsigned',
    series: { digest: 'sha256:0', base: null, order: [] }, composition: 'desktop',
    components: { source: Object.entries(apps).map(([name, tree]) => ({ name, kind: 'app', path: `apps/${name}`, tree })), built: [], deployed: [], skipped: [] },
    images: { shell: 'aura-shell:same', base: 'aura-base:x', target: 'release' },
    node: { required: null, base: 'v22', shell: 'v22' }, lockfileHash: null, infraDigest: null, auraContract: 1, ari: 1,
    builtAt: 'x', builderJob: JOB, treeDigest: `sha256:${V.gitTreeOfDir(dir, { algo: 'sha256', skip: ['release.json', '.complete'] })}`,
  };
  writeFileSync(join(dir, 'release.json'), JSON.stringify(rec));
  writeFileSync(join(dir, '.complete'), 'x\n');
}

/**
 * A fake docker: stop/start flip a state file; `start` boots "the kernel" of
 * whatever release the pointer names (status.json), and a release listed in
 * FAIL_RELEASE writes a marker key and fails its boot.
 */
const UPDATER_CT = 'a1'.repeat(32);
const LEFT_CT = 'b2'.repeat(32);
function stubs(dir, data) {
  mkdirSync(dir, { recursive: true });
  const put = (name, body) => { writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`); chmodSync(join(dir, name), 0o755); };
  // "the kernel" of whatever the pointer names (no pointer: the Developer layout) boots into status.json.
  put('boot', `
echo running > ${dir}/state
node -e '
  const fs=require("fs"); const [data, fail]=process.argv.slice(1);
  let cur="developer"; try { cur=JSON.parse(fs.readFileSync(data+"/aura/release/pointer.json","utf8")).current; } catch {}
  const now=new Date().toISOString();
  const held=fs.existsSync(data+"/aura/boot/writes-held");
  let st={v:1,startedAt:now,kernelReadyAt:now,acceptingWrites:!held,services:{"io.e2e.svc":{state:"resumed",readyAt:now}},kv:{version:"8.1.3"}};
  // D80 Option A: a release kernel reports its Developer-layout survivors check (DEV_SURVIVORS: its state).
  if (cur!=="developer") { const ds=process.env.DEV_SURVIVORS||"safe"; st.developerSurvivors={v:1,state:ds,restarted:[{from:"com.aura.notepad",to:"com.aura.notepad-2",appId:"com.aura.notepad"}],stopped:[],failed:ds==="safe"?[]:[{instanceId:"com.aura.counter-3",appId:"com.aura.counter",error:"the restart failed: boom",running:ds==="unsafe"}],...(ds==="safe"?{}:{error:{error:"mode-switch-"+ds,message:"not complete",hint:"aura restart inst com.aura.counter-3"}})}; if (ds==="absent") delete st.developerSurvivors; }
  if (fail && cur===fail) { fs.writeFileSync(data+"/kv/dump.rdb","REDIS0011 with B marker"); st={...st,kernelReadyAt:null,error:"migration threw"}; }
  fs.mkdirSync(data+"/aura/boot",{recursive:true}); fs.writeFileSync(data+"/aura/boot/status.json", JSON.stringify(st));
' "${data}" "\${FAIL_RELEASE:-}"`);
  put('docker', `
STATE=${dir}/state
echo "$*" >> ${dir}/docker.log
case "$*" in
  *"exec aura-shell aura admin security"*) if [ -n "\${STUB_ACCESS:-}" ]; then printf %s "$STUB_ACCESS"; else printf %s '[{"id":"access-enforce","value":"enforce","effectiveSource":"default"}]'; fi ;;
  *"inspect -f {{.State.Running}}"*) [ "$(cat $STATE 2>/dev/null)" = stopped ] && echo false || echo true ;;
  *"inspect -f {{.Config.Image}}"*)  echo aura-shell:same ;;
  "ps -q"|"ps -q --no-trunc") if [ -n "\${STUB_PS_DENIED:-}" ]; then echo "permission denied while trying to connect to the Docker daemon socket (avc: denied)" >&2; exit 1; fi
    [ -z "\${STUB_WS:-}" ] || echo ${UPDATER_CT}; [ -z "\${STUB_LEFT:-}" ] || echo ${LEFT_CT} ;;
  "inspect -f {{.Id}} {{.Name}} aura-updater-${JOB}") echo "${UPDATER_CT} /aura-updater-${JOB}" ;;
  # The updater of this very job, as launched (SelfUpdater launch): it binds the checkout at its host path.
  *"inspect -f {{.Name}}"*" ${UPDATER_CT}") echo "/aura-updater-${JOB} bind:/var/run/docker.sock:/var/run/docker.sock:true bind:$STUB_WS:$STUB_WS:true volume:/v/_data:/data:true " ;;
  *"inspect -f {{.Name}}"*) [ -z "\${STUB_LEFT:-}" ] || printf '%s\\n' "$STUB_LEFT" ;;
  stop*)  echo stopped > $STATE ;;
  start*) ${dir}/boot ;;
  rm*) echo removed > $STATE ;;
  *compose*)
    if [ -n "\${STUB_COMPOSE_FAIL:-}" ]; then echo "Error response from daemon: $STUB_COMPOSE_FAIL" >&2; exit 1; fi
    # only the Developer layout's own compose (the fallback of Developer -> Normal) may run here
    [ -f "${data}/aura/release/pointer.json" ] && { echo "compose must not run with a release pointer" >&2; exit 9; }
    ${dir}/boot ;;
  *) : ;;
esac`);
  // The health probe answers; an anonymous owner-route probe is refused (401) unless STUB_ANON says otherwise.
  // STUB_API_FOLLOWS_KERNEL: the API answers only while a kernel runs and is ready (000 = down, connection refused);
  // otherwise every other probe answers 200.
  put('curl', `case "$*" in *"/api/os/context"*) echo "\${STUB_ANON:-401}" ;; *)
  if [ -n "\${STUB_API_FOLLOWS_KERNEL:-}" ] && { [ "$(cat ${dir}/state 2>/dev/null)" != running ] || grep -q '"kernelReadyAt":null' ${data}/aura/boot/status.json 2>/dev/null; }; then echo 000; else echo 200; fi ;; esac`);
  // os/release-ctl.sh (stream L, the one compose.env writer): env <id> / up are logged; up boots the release.
  put('release-ctl.sh', `echo "$*" >> ${dir}/ctl.log; echo "AURA_BIND=\${AURA_BIND:-} AURA_PROOT_HOST=\${AURA_PROOT_HOST:-}" >> ${dir}/ctl-env.log
if [ "$1" = up ] && [ -n "\${STUB_CTL_FAIL:-}" ]; then echo "release-ctl: $STUB_CTL_FAIL" >&2; exit 1; fi
[ "$1" = up ] && ${dir}/boot; exit 0`);
  // os/release/builder.mjs (run with node): gc --held-by / build --held-by are logged; build "builds" FIRST_ID.
  writeFileSync(join(dir, 'builder'), `const fs = require('fs'); const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, 'builder.log'))}, a.join(' ') + '\\n');
if (a[0] === 'gc') console.log(JSON.stringify({ ok: true, removed: ['old-1'], summary: 'removed old-1; kept old-2: still used by aura-x' }));
if (a[0] === 'build') console.log(JSON.stringify(process.env.FIRST_ID ? { ok: true, id: process.env.FIRST_ID } : { ok: false, error: 'compile error' }));
process.exitCode = a[0] === 'build' && !process.env.FIRST_ID ? 1 : 0;
`);
  return dir;
}

function setup() {
  const data = tmp('aura-relscript-');
  putRelease(data, AID, { 'com.aura.settings': 's1' });
  putRelease(data, BID, { 'com.aura.settings': 's2' });
  mkdirSync(join(data, 'aura/release'), { recursive: true });
  writeFileSync(LAYOUT.layout(data).pointer, JSON.stringify({ v: 1, current: AID, previous: null, switchedAt: 'x', jobId: JOB }));
  write(data, 'kv/dump.rdb', 'REDIS0011 original');
  return data;
}

function run(data, { mode = 'release', from = AID, to = BID, restoreSnapshot = null, env = {}, extra = {}, edit = (x) => x } = {}) {
  const work = tmp('aura-relscript-run-');
  const jobFile = join(work, 'job.json');
  writeFileSync(jobFile, JSON.stringify({
    id: JOB, phase: 'queued', mode, steps: RELEASE_STEPS.map((s) => ({ ...s, status: s.key === 'action' || s.key === 'drain' ? 'done' : 'pending' })), log: [],
  }));
  const script = renderReleaseScript({
    jobFile, logFile: join(work, 'job.log'), jobId: JOB, mode, from, to, restoreSnapshot, fromImage: 'aura-shell:same', toImage: 'aura-shell:same',
    confirmInsecure: '', dataDir: data, activate: ACT, releaseCtl: join(work, 'bin', 'release-ctl.sh'), builder: join(work, 'bin', 'builder'), dataVolume: 'p_aura-app-data', ...(mode === 'to-normal' ? { sourceUrl: 'https://example.invalid/aura.git' } : {}), ...extra, shellUrl: 'http://shell.invalid', healthBudget: 4, poll: 1,
  });
  const file = join(work, 'run.sh');
  writeFileSync(file, edit(script));
  execFileSync('bash', ['-n', file]);
  const bin = stubs(join(work, 'bin'), data);
  let status = 0;
  try {
    execFileSync('bash', [file], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, env: { ...process.env, ...(mode === 'to-normal' && extra.workDir ? { STUB_WS: extra.workDir } : {}), ...env, PATH: `${bin}:${process.env.PATH}` } });
  } catch (e) { status = e.status ?? 1; }
  const job = JSON.parse(readFileSync(jobFile, 'utf8'));
  const logOf = (n) => (existsSync(join(bin, n)) ? readFileSync(join(bin, n), 'utf8') : '');
  const ctl = logOf('ctl.log');
  return { status, job, ctl, ctlEnv: logOf('ctl-env.log'), builderLog: logOf('builder.log'), dockerLog: logOf('docker.log'), step: (k) => job.steps.find((s) => s.key === k), log: readFileSync(join(work, 'job.log'), 'utf8') };
}

const pointer = (data) => JSON.parse(readFileSync(LAYOUT.layout(data).pointer, 'utf8'));

/** A Developer checkout (the switch's workDir) with os/developer-env.sh and its recorded deployment decisions. */
function checkout(env = 'AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=true\n') {
  const ws = tmp('aura-relscript-ws-');
  write(ws, 'os/developer-env.sh', readFileSync(join(ROOT, 'os/developer-env.sh'), 'utf8'));
  if (env !== null) writeFileSync(join(ws, '.env'), env);
  return ws;
}

test('release: lock, verify, stop, snapshot, switch (held), start, health, accept — and the lock is released', () => {
  const data = setup();
  const r = run(data);
  assert.equal(r.status, 0, r.log);
  assert.equal(r.job.phase, 'done');
  for (const k of ['lock', 'verify', 'stop', 'snapshot', 'switch', 'start', 'health', 'accept', 'complete']) assert.equal(r.step(k).status, 'done', k);
  assert.equal(r.step('rollback').status, 'skipped');
  assert.deepEqual([pointer(data).current, pointer(data).previous], [BID, AID]);
  assert.equal(A.readWritesHeld(data), null, 'writes accepted (the marker, since no API answers here)');
  assert.match(r.step('accept').detail, /marker/);
  assert.ok(r.job.snapshot && existsSync(join(data, 'aura/release/snapshots', r.job.snapshot, 'snapshot.json')));
  assert.equal(existsSync(LAYOUT.layout(data).lock), false);
  assert.ok(!r.job.steps.some((s) => s.status === 'running'));
  assert.equal(r.ctl.trim(), `env ${BID}`, 'compose.env through release-ctl.sh; same image: a plain start, no up');
  assert.match(r.builderLog, new RegExp(`^gc --data-root ${data} --data-volume p_aura-app-data --held-by ${JOB}$`, 'm'), 'gc under this job\'s lock after the switch');
  assert.ok(r.job.log.includes('gc: removed old-1; kept old-2: still used by aura-x'), 'the job log says what stays and why');
});

test('release with a line: checked before anything stops, saved with the release, restored with it at every failure', () => {
  const lines = join(tmp('aura-relscript-lines-'), 'lines.mjs');
  writeFileSync(lines, `const no = process.env.STUB_LINE_REFUSED;
console.log(JSON.stringify(no ? { ok: false, code: 'line-eol', message: no } : { ok: true })); process.exitCode = no ? 3 : 0;\n`);
  const from = (data) => { const p = LAYOUT.layout(data).pointer; writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), line: 'rc10' })); };
  const lineOf = (data) => [pointer(data).current, pointer(data).line ?? null, pointer(data).previousLine ?? null];
  const extra = { line: 'rc11', lines };

  const good = setup(); from(good);
  const r = run(good, { extra });
  assert.equal(r.status, 0, r.log);
  assert.deepEqual(lineOf(good), [BID, 'rc11', 'rc10']);
  assert.match(r.dockerLog, /^stop/m);
  assert.equal(run(good, { mode: 'rollback', from: BID, to: AID }).status, 0);
  assert.deepEqual(lineOf(good), [AID, 'rc10', null]);

  const refused = setup(); from(refused);
  const n = run(refused, { extra, env: { STUB_LINE_REFUSED: 'rc11 has reached its end of life' } });
  assert.equal(n.status, 1);
  assert.match(n.step('verify').status + n.step('complete').detail, /failed.*rc11 has reached its end of life/);
  assert.doesNotMatch(n.dockerLog, /^stop/m, 'nothing was stopped');
  assert.deepEqual(lineOf(refused), [AID, 'rc10', null]);

  const failing = setup(); from(failing);
  assert.equal(run(failing, { extra, env: { FAIL_RELEASE: BID } }).job.phase, 'rolled-back');
  assert.deepEqual(lineOf(failing), [AID, 'rc10', null]);

  // Every step that fails before the switch leaves both as they were.
  for (const step of ['snapshot', 'switch']) {
    const data = setup(); from(data);
    const s = run(data, { extra, edit: (x) => x.replace(`act ${step} `, 'act no-such-step ') });
    assert.equal(s.step(step).status, 'failed', step);
    assert.deepEqual(lineOf(data), [AID, 'rc10', null], step);
  }
});

test('boot-fails-before-writes: automatic rollback, release AND data (the marker key is gone)', () => {
  const data = setup();
  const r = run(data, { env: { FAIL_RELEASE: BID } });
  assert.equal(r.status, 1);
  assert.equal(r.job.phase, 'rolled-back', r.log);
  assert.equal(r.step('health').status, 'failed');
  assert.match(r.step('health').detail, /migration threw/);
  assert.equal(r.step('rollback').status, 'done');
  assert.equal(r.step('complete').status, 'failed', 'a rolled-back job never reports its process done');
  assert.equal(pointer(data).current, AID);
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 original', 'snapshot restored');
  assert.equal(A.readWritesHeld(data), null);
  assert.match(r.job.error, /migration threw/);
});

test('rollback after accepting writes: release only by default; the data only when chosen', () => {
  const data = setup();
  assert.equal(run(data).status, 0);
  write(data, 'kv/dump.rdb', 'REDIS0011 a write after accept');
  // release only
  let r = run(data, { mode: 'rollback', from: BID, to: AID });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.step('restore').status, 'skipped');
  assert.deepEqual([pointer(data).current, pointer(data).previous], [AID, null]);
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 a write after accept', 'the write survives');
  // forward again, then roll back WITH the data
  assert.equal(run(data).status, 0);
  const snap = A.status(data).snapshots.find((s) => s.toRelease === BID && s.jobId === JOB)?.id;
  write(data, 'kv/dump.rdb', 'REDIS0011 later');
  r = run(data, { mode: 'rollback', from: BID, to: AID, restoreSnapshot: snap });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.step('restore').status, 'done');
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 a write after accept', 'the snapshot of that switch is back');
});

test('concurrent: a second job is refused by the lock and changes nothing', async () => {
  const data = setup();
  const holder = spawn(process.execPath, [ACT, 'hold-lock', '--data', data, '--job', '2026-11-27T11-00-00-000Z'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  holder.stdout.on('data', (d) => { out += d; });
  for (let i = 0; i < 100 && !out.includes('"ok": true'); i++) await new Promise((r) => setTimeout(r, 50));
  try {
    const r = run(data);
    assert.equal(r.status, 1);
    assert.equal(r.step('lock').status, 'failed');
    assert.match(r.job.log.join('\n'), /activation-busy/);
    assert.equal(pointer(data).current, AID);
    assert.equal(r.step('stop').status, 'pending', 'the kernel was never stopped');
  } finally {
    holder.kill('SIGTERM');
    await new Promise((r) => holder.once('exit', r));
  }
});

test('a tampered target is refused at verify, before the kernel stops', () => {
  const data = setup();
  writeFileSync(join(LAYOUT.layout(data).release(BID), 'package.json'), '{"evil":true}\n');
  const r = run(data);
  assert.equal(r.status, 1);
  assert.equal(r.step('verify').status, 'failed');
  assert.match(r.step('verify').detail, /changed after it was built/);
  assert.equal(r.step('stop').status, 'pending');
  assert.equal(pointer(data).current, AID);
});

test('release (8.SR M-B): activating an older release past a signed critical fix is refused at verify, before the kernel stops', () => {
  const data = setup();
  const mark = (id, record) => {
    const f = join(LAYOUT.layout(data).release(id), 'release.json');
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), ...record }));
  };
  mark(AID, { version: '0.3.0', channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: 'sha256:a', securityUpdate: true, severity: 'critical', advisories: ['AURA-2026-007'] } });
  mark(BID, { version: '0.2.0' });
  const r = run(data, { extra: { confirmInsecure: 'AURA-2026-007' } });
  assert.equal(r.status, 1);
  assert.equal(r.step('verify').status, 'failed');
  assert.match(r.job.error ?? r.log, /critical/);
  assert.equal(r.step('stop').status, 'pending', 'the kernel was never stopped');
  assert.equal(pointer(data).current, AID);
});

test('interrupted-switch: an abandoned hold (pointer switched, never accepted) is rolled back with its data and the hold ends', () => {
  const data = setup();
  const snap = A.snapshot(data, { from: AID, to: BID, jobId: JOB });
  A.switchTo(data, { to: BID, jobId: JOB, snapshot: snap.id });
  write(data, 'kv/dump.rdb', 'REDIS0011 written by B at boot');
  assert.ok(A.readWritesHeld(data));
  const r = run(data, { mode: 'rollback', from: BID, to: AID, restoreSnapshot: snap.id });
  assert.equal(r.status, 0, r.log);
  assert.equal(pointer(data).current, AID);
  assert.equal(A.readWritesHeld(data), null, 'the rolled-back release does not boot held');
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 original');
});

test('to-normal: the clean HEAD built under the job lock, snapshot, first pointer held, mode normal, release-ctl up, accept, source.json', () => {
  const data = tmp('aura-relscript-dev-');
  const CID = 'main-cccccccccccc-33333333';
  putRelease(data, CID);
  write(data, 'kv/dump.rdb', 'REDIS0011 developer');
  write(data, 'aura/system-mode', 'developer\n');
  const ws = checkout();
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID }, extra: { workDir: ws, headCommit: 'h'.repeat(40), sourceUrl: 'https://example.invalid/aura.git' } });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.job.phase, 'done');
  assert.equal(r.job.toRelease, CID);
  for (const k of ['lock', 'build', 'verify', 'stop', 'snapshot', 'switch', 'start', 'health', 'accept']) assert.equal(r.step(k).status, 'done', k);
  assert.match(r.builderLog, new RegExp(`^build --data-root ${data} --data-volume p_aura-app-data --fetch-from ${ws} --channel main --ref refs/heads/main --expect-commit h{40} --composition desktop --job ${JOB} --held-by ${JOB}`, 'm'));
  assert.doesNotMatch(r.builderLog, /^gc/m, 'nothing to collect after a first release');
  assert.deepEqual([pointer(data).current, pointer(data).previous], [CID, null]);
  assert.equal(readFileSync(join(data, 'aura/system-mode'), 'utf8').trim(), 'normal');
  assert.match(r.dockerLog, /^rm -f aura-shell$/m, 'the stopped Developer container goes');
  assert.equal(r.ctl.trim(), 'up', 'the Normal layout comes up through release-ctl.sh');
  assert.equal(A.readWritesHeld(data), null);
  assert.equal(JSON.parse(readFileSync(join(data, 'aura/release/source.json'), 'utf8')).url, 'https://example.invalid/aura.git');
  assert.deepEqual(readdirSync(join(data, 'aura/release')).filter((f) => f.startsWith('source.json.')), [], 'no prepared copy stays');
});

test('to-normal: the record of a Developer install (old address, mode developer) is replaced, once writes are accepted', () => {
  const old = JSON.stringify({ v: 1, url: 'https://old.invalid/aura.git', mode: 'developer', commit: 'old' });
  for (const [fails, url, mode] of [[false, 'https://example.invalid/aura.git', 'normal'], [true, 'https://old.invalid/aura.git', 'developer']]) {
    const data = tmp('aura-relscript-dev-');
    const CID = 'main-cccccccccccc-33333333';
    putRelease(data, CID);
    write(data, 'kv/dump.rdb', 'REDIS0011 developer');
    write(data, 'aura/system-mode', 'developer\n');
    write(data, 'aura/release/source.json', old);
    const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, ...(fails ? { FAIL_RELEASE: CID } : {}) }, extra: { workDir: checkout(), headCommit: 'h'.repeat(40) } });
    assert.equal(r.job.phase, fails ? 'rolled-back' : 'done', r.log);
    const now = JSON.parse(readFileSync(join(data, 'aura/release/source.json'), 'utf8'));
    assert.deepEqual([now.url, now.mode], [url, mode]);
    assert.deepEqual(readdirSync(join(data, 'aura/release')).filter((f) => f.startsWith('source.json.')), []);
  }
});

test('to-normal: an update source that cannot be written refuses the switch before anything stops; one that cannot take its place is said', () => {
  const make = () => { const data = tmp('aura-relscript-dev-'); const CID = 'main-cccccccccccc-33333333'; putRelease(data, CID); write(data, 'kv/dump.rdb', 'x'); return { data, CID }; };
  const go = ({ data, CID }, more = {}) => run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID }, extra: { workDir: checkout(), headCommit: 'h'.repeat(40), ...more } });
  const full = make();
  mkdirSync(join(full.data, `aura/release/source.json.${JOB}`), { recursive: true }); // the write fails (also for root)
  for (const r of [go(full), go(make(), { sourceUrl: '' })]) {
    assert.equal(r.job.phase, 'failed', r.log);
    assert.match(r.job.log.at(-1), /update source .* could not be written .*the Developer layout is unchanged/);
    assert.equal(r.step('verify').status, 'failed');
    assert.equal(r.step('stop').status, 'pending', 'nothing was stopped');
    assert.doesNotMatch(r.dockerLog, /^(stop|rm)/m);
  }
  const taken = make();
  mkdirSync(join(taken.data, 'aura/release/source.json/x'), { recursive: true });
  const r = go(taken);
  assert.equal(r.job.phase, 'done', r.log);
  assert.match(r.job.sourceError, /source\.json could not be written/);
  assert.match(r.job.log.join('\n'), /WARNING: the update source \(https:\/\/example\.invalid\/aura\.git\) could not be recorded .*gets no updates/);
});

// ── D80 Option A (owner decision 2026-12-07): the switch reports success only in a verified safe state ──
function toNormal(env = {}, more = {}) {
  const data = tmp('aura-relscript-dev-');
  const CID = 'main-cccccccccccc-33333333';
  putRelease(data, CID);
  write(data, 'kv/dump.rdb', 'REDIS0011 developer');
  write(data, 'aura/system-mode', 'developer\n');
  const ws = checkout();
  return { data, ws, r: run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, ...env }, extra: { workDir: ws, headCommit: 'h'.repeat(40), ...more } }) };
}

test('D80 to-normal: the mounts step is done only when the kernel says safe and no container but this job\'s own updater binds the checkout', () => {
  const { r, ws } = toNormal();
  assert.equal(r.status, 0, r.log);
  assert.equal(r.step('mounts').status, 'done');
  assert.match(r.step('mounts').detail, /^safe restarted 1, stopped 0/);
  assert.match(r.step('mounts').detail, new RegExp(`no container binds ${ws}`));
  assert.match(r.dockerLog, /^ps -q --no-trunc$/m, 'the containers themselves are inspected');
});

// Real run 20261228-195454-vm5: every conversion rolled back, because the updater counted itself.
for (const [what, name] of [['an earlier job\'s updater', '/aura-updater-2026-11-26T09-00-00-000Z'], ['a container whose name only begins like this updater\'s', `/aura-updater-${JOB}-2`], ['an app', '/aura-p-com.aura.counter-2']]) {
  test(`D80 to-normal: beside this job's own updater, ${what} that binds the checkout still fails the switch, and only it is named`, () => {
    const ws = checkout();
    const { r } = toNormal({ STUB_LEFT: `${name} bind:${ws}:${ws}:true ` }, { workDir: ws });
    assert.equal(r.status, 1);
    assert.equal(r.job.phase, 'rolled-back', r.log);
    assert.equal(r.step('mounts').detail, `still binding the checkout: ${name} `);
  });
}

for (const [state, why] of [['unsafe', /mode-switch|not complete/], ['incomplete', /not complete/], ['unknown', /unknown|not complete/], ['absent', /reported no Developer-layout check/]]) {
  test(`D80 to-normal: a kernel report "${state}" is no success: rolled back to the Developer layout with its data`, () => {
    const { r, data } = toNormal({ DEV_SURVIVORS: state });
    assert.equal(r.status, 1);
    assert.equal(r.job.phase, 'rolled-back', r.log);
    assert.equal(r.step('mounts').status, 'failed');
    assert.match(r.step('mounts').detail, why);
    assert.equal(r.step('health').status, 'done', 'the kernel was healthy: the mounts gate refused');
    assert.notEqual(r.step('accept').status, 'done', 'writes never accepted');
    assert.equal(readFileSync(join(data, 'aura/system-mode'), 'utf8').trim(), 'developer');
    assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 developer', 'the data snapshot is back');
  });
}

test('D80 to-normal: a container that still binds the checkout fails the switch, whatever the kernel says', () => {
  // A real directory: the rollback's compose runs in the checkout (a fixed path that does not exist made it
  // depend on the test host).
  const ws0 = checkout();
  const data = tmp('aura-relscript-dev-');
  const CID = 'main-cccccccccccc-33333333';
  putRelease(data, CID);
  write(data, 'kv/dump.rdb', 'REDIS0011 developer');
  write(data, 'aura/system-mode', 'developer\n');
  const left = `/aura-p-com.aura.counter-2 volume:/v:/data:true bind:${ws0}/apps/com.aura.counter:/workspace/apps/com.aura.counter:true`;
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, STUB_LEFT: left }, extra: { workDir: ws0, headCommit: 'h'.repeat(40) } });
  assert.equal(r.status, 1);
  assert.equal(r.step('mounts').status, 'failed');
  assert.match(r.step('mounts').detail, /still binding the checkout: \/aura-p-com\.aura\.counter-2/);
  assert.equal(r.job.phase, 'rolled-back', r.log);
  // The hardening/phase6/mode-switch-fault contract: actionable error, and no step claims the switch complete.
  assert.match(r.job.error, /Developer mounts left: .* still bind the checkout .*restart them through the lifecycle: aura restart inst/);
  assert.equal(r.step('start').status, 'done');
  assert.equal(r.step('health').status, 'done');
  assert.equal(r.step('complete').status, 'failed');
});

test('D80: a release activation skips the mounts step (no Developer layout involved)', () => {
  const r = run(setup());
  assert.equal(r.status, 0, r.log);
  assert.equal(r.step('mounts').status, 'skipped');
});

test('to-normal fails before accepting writes: back to the Developer layout with its data; the pointer kept aside', () => {
  const data = tmp('aura-relscript-dev-');
  const CID = 'main-cccccccccccc-33333333';
  putRelease(data, CID);
  write(data, 'kv/dump.rdb', 'REDIS0011 developer');
  write(data, 'aura/system-mode', 'developer\n');
  const ws = checkout();
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, FAIL_RELEASE: CID }, extra: { workDir: ws, headCommit: 'h'.repeat(40) } });
  assert.equal(r.status, 1);
  assert.equal(r.job.phase, 'rolled-back', r.log);
  assert.equal(existsSync(LAYOUT.layout(data).pointer), false, 'no pointer: the Developer layout again');
  assert.ok(readdirSync(join(data, 'aura/release')).some((n) => n.startsWith('pointer.json.abandoned-')), 'kept aside');
  assert.equal(readFileSync(join(data, 'aura/system-mode'), 'utf8').trim(), 'developer');
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 developer', 'the data snapshot is back');
  assert.match(r.dockerLog, /compose -p aura -f \/workspace\/docker-compose\.yml --project-directory .* up -d --no-build aura-os/);
  assert.equal(A.readWritesHeld(data), null);
});

// The switch is possible on a checkout whose owner had recorded Normal: only the owner turns Developer Mode on, so a
// failed switch puts back what was recorded, from the data snapshot, and never a mode of its own.
const MODE = 'aura/system-mode';
const FIRST = 'main-cccccccccccc-33333333';
const modeOf = (data) => (existsSync(join(data, MODE)) ? readFileSync(join(data, MODE)).toString('latin1') : null);
function modeSwitch(recorded, { env = { FAIL_RELEASE: FIRST }, edit } = {}) {
  const data = tmp('aura-relscript-dev-');
  putRelease(data, FIRST);
  write(data, 'kv/dump.rdb', 'REDIS0011 developer');
  mkdirSync(join(data, 'aura'), { recursive: true });
  if (recorded !== null) writeFileSync(join(data, MODE), Buffer.from(recorded, 'latin1'), { mode: 0o600 });
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: FIRST, ...env }, extra: { workDir: checkout(), headCommit: 'h'.repeat(40) }, edit });
  return { data, r };
}
const RECORDED = [['normal', 'normal\n'], ['developer', 'developer\n'], ['no file', null], ['a value that names no mode', 'develop\xff\n\n']];

for (const [what, recorded] of RECORDED) {
  test(`to-normal fails with ${what} recorded: exactly that is back`, () => {
    const { data, r } = modeSwitch(recorded);
    assert.equal(r.job.phase, 'rolled-back', r.log);
    assert.equal(modeOf(data), recorded);
    if (recorded !== null) assert.equal(statSync(join(data, MODE)).mode & 0o777, 0o600, 'the file itself, not a new one');
    assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 developer');
  });

  test(`to-normal, the updater killed after it wrote normal, ${what} recorded: normal until the snapshot is put back, then exactly that`, () => {
    // The lock holder dies with it, as it does when its container is killed.
    const wrote = ` && mv -fT "$MODE_FILE.new" "$MODE_FILE"`;
    const { data, r } = modeSwitch(recorded, { env: {}, edit: (script) => { assert.equal(script.split(wrote).length, 2); return script.replace(wrote, () => `${wrote} && kill -9 "$LOCKPID" $$`); } });
    assert.notEqual(r.status, 0);
    assert.ok(!['done', 'failed', 'rolled-back'].includes(r.job.phase), 'the job never finished');
    assert.equal(modeOf(data), 'normal\n');
    assert.equal(A.readWritesHeld(data).snapshot, r.job.snapshot, 'the hold names the snapshot for whoever finishes');
    A.abandonFirst(data, { jobId: JOB });
    assert.equal(modeOf(data), 'normal\n', 'setting the pointer aside changes no mode');
    A.restore(data, { snapshot: r.job.snapshot });
    assert.equal(modeOf(data), recorded);
  });
}

for (const [what, recorded] of RECORDED) {
  test(`to-normal, normal cannot be recorded (a full disk), ${what} recorded: the switch is undone at once, the mode untouched`, () => {
    const full = (script) => { const at = `printf 'normal\n' > "$MODE_FILE.new"`; assert.equal(script.split(at).length, 2); return script.replace(at, () => `ln -s /dev/full "$MODE_FILE.new"; ${at}`); };
    const { data, r } = modeSwitch(recorded, { env: {}, edit: full });
    assert.equal(r.status, 1);
    assert.equal(r.job.phase, 'failed', r.log);
    assert.match(r.step('switch').detail, /the mode could not be recorded/);
    assert.equal(r.step('start').status, 'pending', 'the release never started');
    assert.equal(modeOf(data), recorded);
    assert.equal(existsSync(LAYOUT.layout(data).pointer), false, 'the first pointer is set aside');
    assert.equal(A.readWritesHeld(data), null);
    assert.deepEqual(readdirSync(join(data, 'aura')).filter((n) => n.startsWith('system-mode.')), [], 'nothing left beside it');
    assert.match(r.dockerLog, /^stop -t 15 aura-shell$[\s\S]*^start aura-shell$/m, 'the Developer container runs again');
  });

  test(`to-normal, the updater killed between writing normal and putting it in place, ${what} recorded: the mode untouched`, () => {
    const place = 'mv -fT "$MODE_FILE.new" "$MODE_FILE"';
    const { data, r } = modeSwitch(recorded, { env: {}, edit: (script) => { assert.equal(script.split(place).length, 2); return script.replace(place, () => `kill -9 "$LOCKPID" $$ && ${place}`); } });
    assert.notEqual(r.status, 0);
    assert.equal(readFileSync(join(data, `${MODE}.new`), 'utf8'), 'normal\n', 'killed right there');
    assert.equal(modeOf(data), recorded);
  });
}

test('to-normal fails and the way back fails too: the mode stays normal, and is never missing (a checkout without the file starts in Developer Mode)', () => {
  const aside = modeSwitch('developer\n', { edit: (script) => script.replace('act abandon-first --job "$ID" >/dev/null ||', 'false ||') });
  assert.match(aside.r.step('rollback').detail, /pointer not set aside/);
  assert.equal(modeOf(aside.data), 'normal\n');
  // The copy out of the snapshot fails (a full disk) between the old file and the new one.
  const cp = tmp('aura-relscript-cp-');
  writeFileSync(join(cp, 'cp'), '#!/bin/sh\ncase "$*" in *"/data/aura/system-mode "*) exit 1 ;; esac\nexec /bin/cp "$@"\n', { mode: 0o755 });
  const full = modeSwitch('developer\n', { edit: (script) => script.replace('act restore --snapshot "$SNAP"', `PATH=${cp}:$PATH act restore --snapshot "$SNAP"`) });
  assert.match(full.r.step('rollback').detail, /snapshot restore failed/);
  assert.equal(modeOf(full.data), 'normal\n');
});

test('to-normal succeeds: normal is recorded, whatever was there', () => {
  for (const [, recorded] of RECORDED) {
    const { data, r } = modeSwitch(recorded, { env: {} });
    assert.equal(r.job.phase, 'done', r.log);
    assert.equal(modeOf(data), 'normal\n');
  }
});

// ── D80 #8 (run 20261208-140115-vm4): the first Normal start through the updater ──
// G1-ARI-1 (owner decision 2026-12-09): the D80 recovery runs through the container runtime's holder ops
// (runtimes/container/holderOps.ts) inside the updater container, so it works with the kernel and its API DOWN.
test('G1-ARI-1 to-normal, kernel and API down: the Developer layout comes back through the runtime ops, data restored', () => {
  const data = tmp('aura-relscript-dev-');
  const CID = 'main-cccccccccccc-33333333';
  putRelease(data, CID);
  write(data, 'kv/dump.rdb', 'REDIS0011 developer');
  write(data, 'aura/system-mode', 'developer\n');
  const ws = checkout();
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, FAIL_RELEASE: CID, STUB_API_FOLLOWS_KERNEL: '1' }, extra: { workDir: ws, headCommit: 'h'.repeat(40) } });
  assert.equal(r.status, 1);
  assert.equal(r.job.phase, 'rolled-back', r.log);
  assert.notEqual(r.step('accept').status, 'done');
  assert.equal(readFileSync(join(data, 'aura/system-mode'), 'utf8').trim(), 'developer');
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 developer');
  const lines = r.dockerLog.split('\n');
  const stop = lines.findIndex((l) => /^stop -t 15 aura-shell$/.test(l));
  const up = lines.findIndex((l) => new RegExp(`^compose -p aura -f /workspace/docker-compose\\.yml --project-directory ${ws} up -d --no-build aura-os$`).test(l));
  assert.ok(stop >= 0 && up > stop, `the shell is stopped, then started again by rt_compose_up_no_build:\n${r.dockerLog}`);
});

test('G1-ARI-1 release, kernel and API down: the automatic rollback still stops and starts the shell container', () => {
  const data = setup();
  const r = run(data, { env: { FAIL_RELEASE: BID, STUB_API_FOLLOWS_KERNEL: '1' } });
  assert.equal(r.status, 1);
  assert.equal(r.job.phase, 'rolled-back', r.log);
  assert.equal(pointer(data).current, AID);
  const ops = r.dockerLog.split('\n').filter((l) => /^(stop|start) /.test(l));
  assert.deepEqual(ops.slice(-2).map((l) => l.split(' ')[0]), ['stop', 'start'], r.dockerLog);
});

// G1-ARI-1 fault tests: a refused, missing or failing runtime op is never a success.
function toNormalRun(env = {}, edit) {
  const data = tmp('aura-relscript-dev-');
  const CID = 'main-cccccccccccc-33333333';
  putRelease(data, CID);
  write(data, 'kv/dump.rdb', 'REDIS0011 developer');
  write(data, 'aura/system-mode', 'developer\n');
  const ws = checkout();
  return { data, r: run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, ...env }, extra: { workDir: ws, headCommit: 'h'.repeat(40) }, edit }) };
}

test('G1-ARI-1 fault, SELinux/socket denial: a refused container listing fails the mounts gate (never "no container binds")', () => {
  const { r, data } = toNormalRun({ STUB_PS_DENIED: '1' });
  assert.equal(r.status, 1);
  assert.equal(r.step('mounts').status, 'failed');
  assert.match(r.step('mounts').detail, /could not list the running containers/);
  assert.match(r.job.error, /Developer mounts unverified/);
  assert.equal(r.step('health').status, 'done', 'the kernel was healthy: the mounts step names what failed');
  assert.match(r.log, /avc: denied/, 'the engine\'s refusal is in the job log');
  assert.equal(r.job.phase, 'rolled-back', r.log);
  assert.notEqual(r.step('accept').status, 'done');
  assert.equal(readFileSync(join(data, 'aura/system-mode'), 'utf8').trim(), 'developer');
});

test('G1-ARI-1 fault, helper missing: without the runtime ops the gate and the Developer start fail, nothing reports done', () => {
  const { r, data } = toNormalRun({}, (script) => script.replace(/^rt_containers_binding\(\) \{[\s\S]*?^\}\n^rt_compose_up_no_build\(\) \{[\s\S]*?^\}$/m, '# (runtime ops missing)'));
  assert.equal(r.status, 1);
  assert.equal(r.step('mounts').status, 'failed');
  assert.notEqual(r.job.phase, 'done');
  assert.notEqual(r.step('complete').status, 'done');
  assert.equal(r.step('rollback').status, 'failed', 'the Developer start through the missing op fails: no false recovery');
  assert.match(r.step('rollback').detail, /docker compose up of the Developer layout failed \(exit 127\)/);
  assert.equal(readFileSync(join(data, 'aura/system-mode'), 'utf8').trim(), 'developer');
});

test('G1-ARI-1 fault, the Developer start fails (engine/SELinux refusal): rollback failed with the engine\'s reason, never rolled-back', () => {
  const { r } = toNormalRun({ FAIL_RELEASE: 'main-cccccccccccc-33333333', STUB_COMPOSE_FAIL: 'SELinux relabeling of /workspace is not allowed' });
  assert.equal(r.status, 1);
  assert.notEqual(r.job.phase, 'rolled-back');
  assert.equal(r.step('rollback').status, 'failed');
  assert.match(r.step('rollback').detail, /docker compose up of the Developer layout failed \(exit 1\): Error response from daemon: SELinux relabeling/);
});

test('to-normal: release-ctl gets the checkout\'s recorded port binding and PRoot setting (a first install names its binding, D117.6)', () => {
  const { r } = toNormal();
  assert.equal(r.status, 0, r.log);
  assert.equal(r.ctl.trim(), 'up');
  assert.equal(r.ctlEnv.trim(), 'AURA_BIND=127.0.0.1 AURA_PROOT_HOST=true');
});

test('to-normal through the release image (/os/release-ctl.sh): the docker run hands release-ctl the recorded decisions', () => {
  const { r } = toNormal({}, { releaseCtl: '/os/release-ctl.sh' });
  assert.match(r.dockerLog, /^run --rm .* -e AURA_BIND=127\.0\.0\.1 -e AURA_PROOT_HOST=true aura-shell:same \/os\/release-ctl\.sh up$/m);
});

test('to-normal: no recorded deployment decisions and no shell to read them from: refused before the build, nothing changed', () => {
  const data = tmp('aura-relscript-dev-');
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: 'main-cccccccccccc-33333333' }, extra: { workDir: checkout(null), headCommit: 'h'.repeat(40) } });
  assert.equal(r.status, 1);
  assert.equal(r.job.phase, 'failed', r.log);
  assert.equal(r.step('build').status, 'failed');
  assert.match(r.step('build').detail, /no deployment settings/);
  assert.equal(r.builderLog, '', 'nothing was built');
  assert.equal(r.step('stop').status, 'pending', 'the Developer container never stopped');
  assert.notEqual(r.step('complete').status, 'done');
});

test('to-normal: a release that does not start (release-ctl up fails) is a failed start, rolled back with the data; nothing reports done', () => {
  const { r, data } = toNormal({ STUB_CTL_FAIL: 'no port binding chosen for this install' });
  assert.equal(r.status, 1);
  assert.equal(r.job.phase, 'rolled-back', r.log);
  assert.equal(r.step('start').status, 'failed');
  assert.match(r.step('start').detail, /release-ctl\.sh up failed \(exit 1\): release-ctl: no port binding chosen/);
  assert.equal(r.step('health').status, 'skipped');
  assert.match(r.job.error, /release-ctl\.sh up failed/);
  for (const k of ['mounts', 'accept']) assert.notEqual(r.step(k).status, 'done', k);
  assert.equal(r.step('rollback').status, 'done');
  assert.equal(r.step('complete').status, 'failed', 'a rolled-back switch never reports complete');
  assert.equal(readFileSync(join(data, 'aura/system-mode'), 'utf8').trim(), 'developer');
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 developer');
});

test('to-normal: a failed build changes nothing (no pointer, the Developer container never stopped)', () => {
  const data = tmp('aura-relscript-dev-');
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: '' }, extra: { workDir: checkout(), headCommit: 'h'.repeat(40) } });
  assert.equal(r.status, 1);
  assert.equal(r.step('build').status, 'failed');
  assert.equal(r.step('stop').status, 'pending');
  assert.equal(existsSync(LAYOUT.layout(data).pointer), false);
});

// ── access-enforcement incident (2026-11-30): the release must enforce, or it rolls back before writes ──
test('release: a release whose shell does not enforce its access policy rolls back before accepting writes', () => {
  const data = setup();
  const r = run(data, { env: { STUB_ACCESS: '[{"id":"access-enforce","value":"report","effectiveSource":"default"}]', STUB_ANON: '200' } });
  assert.equal(r.status, 1);
  assert.equal(r.step('security').status, 'failed');
  assert.notEqual(r.step('accept').status, 'done', 'writes were never accepted');
  assert.match(r.log, /SECURITY GATE FAILED/);
  assert.match(r.log, /restoring/);
});

test('release: an enforcing release passes the gate; the owner\'s sealed report passes with a warning', () => {
  const ok = run(setup());
  assert.equal(ok.status, 0);
  assert.match(ok.step('security').detail, /enforce.*401/);
  const owner = run(setup(), { env: { STUB_ACCESS: '[{"id":"access-enforce","value":"report","effectiveSource":"policy"}]', STUB_ANON: '200' } });
  assert.equal(owner.status, 0);
  assert.match(owner.log, /WARNING: the access policy is NOT enforced/);
});

// D121 O3: every docker handle of the release script is the probed shell container (aura-<scope>-shell); the
// DNS alias aura-shell stays only in URLs (the health probe), never as a docker CLI argument.
test('scoped shell (D121): the release script stops/starts/inspects the probed container, never the alias', () => {
  const s = renderReleaseScript({
    jobFile: '/j.json', logFile: '/j.log', jobId: JOB, mode: 'release', from: AID, to: BID, restoreSnapshot: null,
    fromImage: 'x', toImage: 'y', confirmInsecure: '', shellContainer: 'aura-0e39b142-shell',
  });
  assert.match(s, /^SHELL_CT="aura-0e39b142-shell"$/m);
  const handles = s.split('\n').filter((l) => /\bdocker\b/.test(l) && /(^|[\s'"])aura-shell([\s'"]|$)/.test(l));
  assert.deepEqual(handles, [], 'no docker command names aura-shell');
  assert.match(s, /docker stop -t 15 "\$SHELL_CT"/);
  assert.throws(() => renderReleaseScript({ jobFile: '/j', logFile: '/l', jobId: JOB, mode: 'release', from: AID, to: BID, restoreSnapshot: null, fromImage: 'x', toImage: 'y', confirmInsecure: '', shellContainer: '$(id)' }), /not a shell container name/);
});
