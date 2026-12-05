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
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, V, tmp, write } from './release-fixtures.mjs';
import { RELEASE_STEPS, renderReleaseScript } from '../dist/updater/SelfUpdater.js';

const LAYOUT = await import(join(ROOT, 'os/release/layout.mjs'));
const A = await import(join(ROOT, 'os/release/activate.mjs'));
const ACT = join(ROOT, 'os/release/activate.mjs');
const JOB = '2026-11-27T12-00-00-000Z';
const AID = 'main-aaaaaaaaaaaa-11111111';
const BID = 'main-bbbbbbbbbbbb-22222222';
const SID = '11111111-2222-4333-8444-555555555555';
const OTHER_SID = '99999999-8888-4777-8666-555555555555';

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
  *"inspect --type container --format"*) printf '%s|%s|auraos|%s\\n' shell-cid "\${STUB_SHELL_SID:-\${STUB_SID:-}}" "\${STUB_SHELL_KIND:-shell}" ;;
  stop*)  echo stopped > $STATE ;;
  start*) ${dir}/boot ;;
  rm*) echo removed > $STATE ;;
  *compose*)
    # only the Developer layout's own compose (the fallback of Developer -> Normal) may run here
    [ -f "${data}/aura/release/pointer.json" ] && { echo "compose must not run with a release pointer" >&2; exit 9; }
    ${dir}/boot ;;
  *) : ;;
esac`);
  // The health probe answers; an anonymous owner-route probe is refused (401) unless STUB_ANON says otherwise.
  put('curl', 'case "$*" in *"/api/os/context"*) echo "${STUB_ANON:-401}" ;; *) echo 200 ;; esac');
  // os/release-ctl.sh (stream L, the one compose.env writer): env <id> / up are logged; up boots the release.
  put('release-ctl.sh', `echo "$*" >> ${dir}/ctl.log; echo "$1 AURA_BIND=\${AURA_BIND-} AURA_PROOT_HOST=\${AURA_PROOT_HOST-} AURA_BIND6=\${AURA_BIND6-}" >> ${dir}/ctl-env.log; [ "$1" = up ] && ${dir}/boot; exit 0`);
  // os/release/builder.mjs (run with node): gc --held-by / build --held-by are logged; build "builds" FIRST_ID.
  writeFileSync(join(dir, 'builder'), `const fs = require('fs'); const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, 'builder.log'))}, a.join(' ') + '\\n');
if (a[0] === 'gc') console.log(JSON.stringify({ ok: true, removed: [] }));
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

function run(data, { mode = 'release', from = AID, to = BID, restoreSnapshot = null, env = {}, extra = {} } = {}) {
  const work = tmp('aura-relscript-run-');
  const jobFile = join(work, 'job.json');
  writeFileSync(jobFile, JSON.stringify({
    id: JOB, phase: 'queued', mode, steps: RELEASE_STEPS.map((s) => ({ ...s, status: s.key === 'action' || s.key === 'drain' ? 'done' : 'pending' })), log: [],
  }));
  const script = renderReleaseScript({
    jobFile, logFile: join(work, 'job.log'), jobId: JOB, mode, from, to, restoreSnapshot, fromImage: 'aura-shell:same', toImage: 'aura-shell:same',
    confirmInsecure: '', dataDir: data, activate: ACT, releaseCtl: join(work, 'bin', 'release-ctl.sh'), builder: join(work, 'bin', 'builder'), dataVolume: 'p_aura-app-data', ...extra, shellUrl: 'http://shell.invalid', healthBudget: 4, poll: 1,
  });
  const file = join(work, 'run.sh');
  writeFileSync(file, script);
  execFileSync('bash', ['-n', file]);
  const bin = stubs(join(work, 'bin'), data);
  let status = 0;
  try {
    execFileSync('bash', [file], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` } });
  } catch (e) { status = e.status ?? 1; }
  const job = JSON.parse(readFileSync(jobFile, 'utf8'));
  const logOf = (n) => (existsSync(join(bin, n)) ? readFileSync(join(bin, n), 'utf8') : '');
  const ctl = logOf('ctl.log');
  return { status, job, ctl, ctlEnv: logOf('ctl-env.log'), builderLog: logOf('builder.log'), dockerLog: logOf('docker.log'), step: (k) => job.steps.find((s) => s.key === k), log: readFileSync(join(work, 'job.log'), 'utf8') };
}

/** A Developer checkout whose .env records the D117.6/7 deployment decisions (os/developer-env.sh). */
const devWs = (text = 'AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=false\n') => { const ws = tmp('aura-relscript-ws-'); writeFileSync(join(ws, '.env'), text); return ws; };

const pointer = (data) => JSON.parse(readFileSync(LAYOUT.layout(data).pointer, 'utf8'));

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
});

test('boot-fails-before-writes: automatic rollback, release AND data (the marker key is gone)', () => {
  const data = setup();
  const r = run(data, { env: { FAIL_RELEASE: BID } });
  assert.equal(r.status, 1);
  assert.equal(r.job.phase, 'rolled-back', r.log);
  assert.equal(r.step('health').status, 'failed');
  assert.match(r.step('health').detail, /migration threw/);
  assert.equal(r.step('rollback').status, 'done');
  assert.equal(r.step('complete').status, 'done');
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
  const ws = devWs();
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, STUB_SID: SID }, extra: { workDir: ws, headCommit: 'h'.repeat(40), sourceUrl: 'https://example.invalid/aura.git', systemId: SID } });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.job.phase, 'done');
  assert.equal(r.job.toRelease, CID);
  for (const k of ['lock', 'build', 'verify', 'stop', 'snapshot', 'switch', 'start', 'health', 'accept']) assert.equal(r.step(k).status, 'done', k);
  assert.match(r.builderLog, new RegExp(`^build --data-root ${data} --data-volume p_aura-app-data --fetch-from ${ws} --channel main --ref refs/heads/main --expect-commit h{40} --composition desktop --job ${JOB} --held-by ${JOB}`, 'm'));
  assert.doesNotMatch(r.builderLog, /^gc/m, 'nothing to collect after a first release');
  assert.deepEqual([pointer(data).current, pointer(data).previous], [CID, null]);
  assert.equal(readFileSync(join(data, 'aura/system-mode'), 'utf8').trim(), 'normal');
  assert.match(r.dockerLog, /^rm -f shell-cid$/m, 'the stopped Developer container goes, by its id, after it verified as this installation\'s shell');
  assert.equal(r.ctl.trim(), 'up', 'the Normal layout comes up through release-ctl.sh');
  assert.equal(r.ctlEnv.trim(), 'up AURA_BIND=127.0.0.1 AURA_PROOT_HOST=false AURA_BIND6=', 'the checkout\'s recorded decisions reach compose.env (D117.6/7)');
  assert.equal(A.readWritesHeld(data), null);
  assert.equal(JSON.parse(readFileSync(join(data, 'aura/release/source.json'), 'utf8')).url, 'https://example.invalid/aura.git');
});

test('to-normal fails before accepting writes: back to the Developer layout with its data; the pointer kept aside', () => {
  const data = tmp('aura-relscript-dev-');
  const CID = 'main-cccccccccccc-33333333';
  putRelease(data, CID);
  write(data, 'kv/dump.rdb', 'REDIS0011 developer');
  const ws = devWs();
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, FAIL_RELEASE: CID, STUB_SID: SID }, extra: { workDir: ws, headCommit: 'h'.repeat(40), systemId: SID } });
  assert.equal(r.status, 1);
  assert.equal(r.job.phase, 'rolled-back', r.log);
  assert.equal(existsSync(LAYOUT.layout(data).pointer), false, 'no pointer: the Developer layout again');
  assert.ok(readdirSync(join(data, 'aura/release')).some((n) => n.startsWith('pointer.json.abandoned-')), 'kept aside');
  assert.equal(readFileSync(join(data, 'aura/system-mode'), 'utf8').trim(), 'developer');
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 developer', 'the data snapshot is back');
  assert.match(r.dockerLog, /compose -p aura -f \/workspace\/docker-compose\.yml --project-directory .* up -d --no-build aura-os/);
  assert.equal(A.readWritesHeld(data), null);
});

// D121 (D9 R): the Developer ↔ Normal switch replaces the shell only when it verifies as this installation's (the
// container runtime's remove_master); another installation's, an unlabelled one or no systemId: never removed.
for (const [what, env, systemId] of [
  ['another installation\'s shell', { STUB_SHELL_SID: OTHER_SID }, SID],
  ['an unlabelled container under the name', { STUB_SHELL_SID: '' }, SID],
  ['an owned container of another kind', { STUB_SID: SID, STUB_SHELL_KIND: 'instance' }, SID],
  ['no systemId given to the script', { STUB_SID: SID }, ''],
]) {
  test(`to-normal: ${what} is never removed; the start fails before compose`, () => {
    const data = tmp('aura-relscript-dev-');
    const CID = 'main-cccccccccccc-33333333';
    putRelease(data, CID);
    write(data, 'kv/dump.rdb', 'REDIS0011 developer');
    const ws = devWs();
    const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, ...env }, extra: { workDir: ws, headCommit: 'h'.repeat(40), systemId } });
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.dockerLog, /^rm /m, 'nothing removed');
    assert.equal(r.ctl.includes('up'), false, 'the Normal layout was not brought up over it');
    assert.match(r.log, /not this installation's shell/);
  });
}

test('to-normal: a failed build changes nothing (no pointer, the Developer container never stopped)', () => {
  const data = tmp('aura-relscript-dev-');
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: '' }, extra: { workDir: devWs(), headCommit: 'h'.repeat(40) } });
  assert.equal(r.status, 1);
  assert.equal(r.step('build').status, 'failed');
  assert.equal(r.step('stop').status, 'pending');
  assert.equal(existsSync(LAYOUT.layout(data).pointer), false);
});

// D117.6/7: release-ctl.sh refuses a first install that names no binding (never all interfaces by default), so the
// switch hands over the checkout's recorded decisions; a checkout without them is refused before anything changes
// (vm4 run 20261205-110020-vm4, hardening/phase6/mode-switch: "no port binding chosen for this install").
for (const [what, text] of [['no .env', null], ['no AURA_BIND', 'AURA_PROOT_HOST=true\n'], ['no AURA_PROOT_HOST', 'AURA_BIND=0.0.0.0\n']]) {
  test(`to-normal: a checkout with ${what} is refused before the build; nothing stopped, no pointer, release-ctl never called`, () => {
    const data = tmp('aura-relscript-dev-');
    const CID = 'main-cccccccccccc-33333333';
    putRelease(data, CID);
    const ws = text === null ? tmp('aura-relscript-ws-') : devWs(text);
    const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID }, extra: { workDir: ws, headCommit: 'h'.repeat(40) } });
    assert.equal(r.status, 1);
    assert.equal(r.step('build').status, 'failed');
    assert.equal(r.step('stop').status, 'pending', 'the Developer shell never stopped');
    assert.equal(r.builderLog, '', 'nothing built');
    assert.equal(r.ctl, '', 'release-ctl.sh never ran');
    assert.equal(existsSync(LAYOUT.layout(data).pointer), false);
    assert.match(r.log, /records no AURA_BIND\/AURA_PROOT_HOST \(D117\.6\/7\)/);
  });
}

// B4 on Developer -> Normal: a checkout that publishes on IPv6 too hands its AURA_BIND6 over (the Normal layout keeps
// both families), only as the exact counterpart of AURA_BIND; any other pairing is refused before anything changes.
test('to-normal: the IPv6 counterpart is handed over with the binding (B4: both families kept)', () => {
  const data = tmp('aura-relscript-dev-');
  const CID = 'main-cccccccccccc-33333333';
  putRelease(data, CID);
  write(data, 'kv/dump.rdb', 'REDIS0011 developer');
  const ws = devWs('AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\nAURA_BIND6=::\nCOMPOSE_FILE=docker-compose.yml:docker-compose.ipv6.yml\n');
  const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID, STUB_SID: SID }, extra: { workDir: ws, headCommit: 'h'.repeat(40), systemId: SID } });
  assert.equal(r.status, 0, r.log);
  assert.equal(r.ctlEnv.trim(), 'up AURA_BIND=0.0.0.0 AURA_PROOT_HOST=true AURA_BIND6=::');
});
for (const [bind, bind6] of [['127.0.0.1', '::'], ['10.0.0.5', '::'], ['0.0.0.0', '::1'], ['127.0.0.1', 'fe80::1']]) {
  test(`to-normal: AURA_BIND6=${bind6} with AURA_BIND=${bind} (not its counterpart, never wider) is refused before the build`, () => {
    const data = tmp('aura-relscript-dev-');
    const CID = 'main-cccccccccccc-33333333';
    putRelease(data, CID);
    const ws = devWs(`AURA_BIND=${bind}\nAURA_PROOT_HOST=true\nAURA_BIND6=${bind6}\n`);
    const r = run(data, { mode: 'to-normal', from: 'developer', to: '', env: { FIRST_ID: CID }, extra: { workDir: ws, headCommit: 'h'.repeat(40) } });
    assert.equal(r.status, 1);
    assert.equal(r.step('build').status, 'failed');
    assert.equal(r.step('stop').status, 'pending', 'the Developer shell never stopped');
    assert.equal(r.builderLog, '', 'nothing built');
    assert.equal(r.ctl, '', 'release-ctl.sh never ran');
    assert.match(r.log, /not the IPv6 counterpart of AURA_BIND/);
  });
}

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
