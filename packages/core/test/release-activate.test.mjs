// Phase 6 stream U: the release activation (os/release/activate.mjs) and the
// kernel's reads of it (core release/activate.ts): the pointer switch and its
// crash points, the writes-held marker, the data snapshot and its restore
// (files, and a real Valkey when the image has one), re-verification before a
// release runs, the preflight rules (no silent downgrade, lock, held state),
// the security rule of a rollback, the health verdict and accept-writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { ROOT, V, git, makeRepo, release, throwawayKey, tmp, trustOf, write } from './release-fixtures.mjs';
import { RELEASE_LOCK_STALE_MS, latestSnapshotInto, readWritesHeld, systemLockHolder } from '../dist/release/activate.js';

const A = await import(join(ROOT, 'os/release/activate.mjs'));
const LOCK = await import(join(ROOT, 'os/release/lock.mjs'));
const LAYOUT = await import(join(ROOT, 'os/release/layout.mjs'));

const JOB1 = '2026-11-27T10-00-00-000Z';
const JOB2 = '2026-11-27T11-00-00-000Z';

const err = (fn) => { try { fn(); } catch (e) { return e; } assert.fail('expected a refusal'); };
const aerr = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected a refusal'); };

/** A finished release written by hand: files, release.json with its treeDigest, `.complete`. */
function putRelease(data, id, { files = { 'package.json': '{"name":"aura"}\n' }, record = {} } = {}) {
  const dir = LAYOUT.layout(data).release(id);
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  const rec = {
    v: 1, id, version: record.version ?? null, commit: 'c'.repeat(40), gitTree: 't'.repeat(40), channel: 'main', maturity: null,
    meta: { signed: false, metaDigest: null, securityUpdate: false }, provenance: 'upstream-unsigned',
    series: { digest: 'sha256:0', base: null, order: [] }, composition: 'desktop',
    components: { source: [], built: [], deployed: [], skipped: [] }, images: { shell: `aura-shell:${id}`, base: 'aura-base:x', target: 'release' },
    node: { required: null, base: 'v22', shell: 'v22' }, lockfileHash: null, infraDigest: null, auraContract: 1, ari: 1,
    builtAt: '2026-11-27T00:00:00.000Z', builderJob: JOB1,
    treeDigest: `sha256:${V.gitTreeOfDir(dir, { algo: 'sha256', skip: ['release.json', '.complete'] })}`,
    ...record,
  };
  writeFileSync(join(dir, 'release.json'), JSON.stringify(rec, null, 2));
  writeFileSync(join(dir, '.complete'), `${JOB1}\n`);
  return rec;
}

function install(opts = {}) {
  const data = tmp('aura-act-');
  const a = putRelease(data, 'main-aaaaaaaaaaaa-11111111', opts.a);
  const b = putRelease(data, 'main-bbbbbbbbbbbb-22222222', opts.b);
  const L = LAYOUT.layout(data);
  mkdirSync(join(data, 'aura/release'), { recursive: true });
  writeFileSync(L.pointer, JSON.stringify({ v: 1, current: a.id, previous: null, switchedAt: '2026-11-27T00:00:00.000Z', jobId: JOB1 }));
  write(data, 'kv/dump.rdb', 'REDIS0011 original');
  write(data, 'kv/appendonlydir/appendonly.aof.1.incr.aof', 'SET a 1\n');
  return { data, a, b, L };
}

test('the TS reads match the .mjs side: the lock stale time, the marker and the snapshot of a switch', () => {
  assert.equal(RELEASE_LOCK_STALE_MS, LOCK.STALE_MS);
  const { data, a, b, L } = install();
  assert.equal(readWritesHeld(data), null);
  A.holdWrites(data, { jobId: JOB2, from: a.id, to: b.id, snapshot: null });
  assert.equal(readWritesHeld(data).to, b.id);
  writeFileSync(L.writesHeld, '{not json');
  assert.equal(readWritesHeld(data).unreadable, true, 'an unreadable marker still holds (fails closed)');
  // the lock: a fresh heartbeat holds, a silent one is gone
  writeFileSync(L.lock, JSON.stringify({ jobId: JOB2, pid: 1, host: 'updater', start: null, at: Date.now(), heartbeatAt: Date.now() }));
  assert.equal(systemLockHolder(data)?.jobId, JOB2);
  assert.equal(systemLockHolder(data, Date.now() + LOCK.STALE_MS + 1), null);
  // the snapshot of the switch INTO b, by that job only
  const s = A.snapshot(data, { from: a.id, to: b.id, jobId: JOB2 });
  assert.equal(latestSnapshotInto(data, b.id, JOB2), s.id);
  assert.equal(latestSnapshotInto(data, b.id, JOB1), null, 'a snapshot of another switch is never restored');
  assert.equal(latestSnapshotInto(data, a.id), null);
});

test('switch: the hold first, then the pointer; revert clears previous, so a second rollback has no target', () => {
  const { data, a, b, L } = install();
  const p = A.switchTo(data, { to: b.id, jobId: JOB2, snapshot: 'x' });
  assert.deepEqual([p.current, p.previous, p.jobId], [b.id, a.id, JOB2]);
  assert.equal(A.readWritesHeld(data).jobId, JOB2);
  assert.equal(err(() => A.switchTo(data, { to: b.id, jobId: JOB2 })).code, 'already-current');
  const r = A.revert(data, { jobId: JOB2 });
  assert.deepEqual([r.current, r.previous], [a.id, null]);
  assert.equal(err(() => A.revert(data, { jobId: JOB2 })).code, 'no-previous');
  assert.equal(err(() => A.rollbackTarget(data)).code, 'no-previous');
  // ids are never paths
  assert.throws(() => A.switchTo(data, { to: '../x', jobId: JOB2 }));
  assert.throws(() => A.switchTo(data, { to: b.id, jobId: '../../x' }));
  // an incomplete target is refused
  rmSync(join(L.release(b.id), '.complete'), { force: true });
  writeFileSync(L.pointer, JSON.stringify({ v: 1, current: a.id, previous: null, switchedAt: 'x', jobId: JOB1 }));
  assert.equal(err(() => A.switchTo(data, { to: b.id, jobId: JOB2 })).code, 'incomplete');
});

test('crash points: the pointer is old or new, never half; a hold without a job is visible', () => {
  const { data, a, b, L } = install();
  // Crash after the hold, before the pointer: the old release is current and held.
  A.holdWrites(data, { jobId: JOB2, from: a.id, to: b.id });
  assert.equal(A.readPointer(data).current, a.id);
  assert.equal(A.status(data).writesHeld.jobId, JOB2);
  // The pointer is written by temp + rename: no temp file is left, the file parses.
  A.releaseHold(data);
  A.switchTo(data, { to: b.id, jobId: JOB2 });
  assert.deepEqual(readdirSync(join(data, 'aura/release')).filter((n) => n.includes('.tmp')), []);
  assert.equal(JSON.parse(readFileSync(L.pointer, 'utf8')).current, b.id);
});

test('snapshot and restore: complete or absent, hashed, the replaced data kept aside, a corrupt snapshot refused', () => {
  const { data, a, b } = install({ b: { record: { migrations: [{ id: 'm1', paths: ['apps/x/db'] }] } } });
  write(data, 'apps/x/db/state.json', '{"v":1}');
  write(data, 'aura/system-mode', 'normal\n');
  const s = A.snapshot(data, { from: a.id, to: b.id, jobId: JOB2 });
  assert.ok(s.files.some((f) => f.path === 'kv/dump.rdb'));
  assert.ok(!s.files.some((f) => f.path === 'aura/system-mode'), 'between two releases the mode is not data: a restore never changes it');
  assert.ok(s.files.some((f) => f.path === 'apps/x/db/state.json'), 'a declared migration path is snapshotted');
  assert.equal(s.fromRelease, a.id);
  assert.equal(existsSync(join(data, 'aura/release/snapshots', `${s.id}.tmp`)), false);
  // The new release writes a marker key and migrates.
  write(data, 'kv/dump.rdb', 'REDIS0011 with marker');
  write(data, 'apps/x/db/state.json', '{"v":2}');
  const r = A.restore(data, { snapshot: s.id });
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 original');
  assert.equal(readFileSync(join(data, 'apps/x/db/state.json'), 'utf8'), '{"v":1}');
  assert.equal(readFileSync(join(data, r.replacedKeptAt, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 with marker', 'nothing is deleted');
  // tamper with the snapshot
  write(join(data, 'aura/release/snapshots', s.id), 'data/kv/dump.rdb', 'evil');
  assert.equal(err(() => A.restore(data, { snapshot: s.id })).code, 'snapshot-corrupt');
  assert.equal(err(() => A.restore(data, { snapshot: '../../x' })).code, 'bad-snapshot');
  // the release layout is never a snapshot path
  assert.equal(err(() => A.snapshot(data, { from: a.id, to: b.id, jobId: JOB2, paths: ['aura/release'] })).code, 'bad-path');
  assert.equal(err(() => A.snapshot(data, { from: a.id, to: b.id, jobId: JOB2, paths: ['../etc'] })).code, 'bad-path');
});

test('the sealed-record generation marks are snapshotted and restored with the kv (8.SR L-B)', () => {
  const { data, a, b } = install();
  write(data, `${A.SEALED_MARKS_DIR}/user+3apolicy+3asecurity.gen`, '{"g":3,"e":0}\n');
  const s = A.snapshot(data, { from: a.id, to: b.id, jobId: JOB2 });
  assert.ok(s.files.some((f) => f.path === `${A.SEALED_MARKS_DIR}/user+3apolicy+3asecurity.gen`));
  write(data, `${A.SEALED_MARKS_DIR}/user+3apolicy+3asecurity.gen`, '{"g":9,"e":0}\n');
  A.restore(data, { snapshot: s.id });
  assert.equal(readFileSync(join(data, A.SEALED_MARKS_DIR, 'user+3apolicy+3asecurity.gen'), 'utf8'), '{"g":3,"e":0}\n', 'the marks match the restored records');
});

test('a path a migration creates is removed again by the restore (kept aside)', () => {
  const { data, a, b } = install({ b: { record: { migrations: [{ id: 'm1', paths: ['apps/new'] }] } } });
  const s = A.snapshot(data, { from: a.id, to: b.id, jobId: JOB2 });
  write(data, 'apps/new/created.json', '{}');
  A.restore(data, { snapshot: s.id });
  assert.equal(existsSync(join(data, 'apps/new')), false);
});

const valkey = spawnSync('sh', ['-c', 'command -v valkey-server && command -v valkey-cli'], { encoding: 'utf8' });
test('snapshot/restore round trip on a real Valkey (the marker key is gone after the restore)', { skip: valkey.status !== 0 && 'no valkey-server in this image' }, async () => {
  const { data, a, b } = install();
  rmSync(join(data, 'kv'), { recursive: true, force: true });
  mkdirSync(join(data, 'kv'), { recursive: true });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  const cli = (...args) => spawnSync('valkey-cli', ['-p', port, ...args], { encoding: 'utf8' }).stdout.trim();
  const start = async () => {
    const p = spawn('valkey-server', ['--port', port, '--dir', join(data, 'kv'), '--appendonly', 'yes', '--save', ''], { stdio: 'ignore' });
    for (let i = 0; i < 100 && cli('PING') !== 'PONG'; i++) await new Promise((r) => setTimeout(r, 50));
    return p;
  };
  const stop = async (p) => { cli('SHUTDOWN', 'SAVE'); await new Promise((r) => p.once('exit', r)); };
  let p = await start();
  cli('SET', 'user:data', 'before');
  await stop(p);
  const s = A.snapshot(data, { from: a.id, to: b.id, jobId: JOB2 });
  p = await start();
  cli('SET', 'release:marker', 'B was here');
  assert.equal(cli('GET', 'release:marker'), 'B was here');
  await stop(p);
  A.restore(data, { snapshot: s.id });
  p = await start();
  try {
    assert.equal(cli('GET', 'release:marker'), '', 'the marker key is absent after the restore');
    assert.equal(cli('GET', 'user:data'), 'before');
  } finally { await stop(p); }
});

test('verify: a release changed after it was built is refused; a signed release verifies with the CURRENT trust only', () => {
  const key = throwawayKey();
  const repo = makeRepo([key]);
  const rel = release(repo, '0.2.0', key);
  const { data, a } = install();
  const L = LAYOUT.layout(data);
  git(repo, 'clone', '-q', '--bare', repo, L.mirror);
  const metaBytes = readFileSync(rel.metaFile);
  const signed = putRelease(data, '0.2.0-cccccccccccc-33333333', {
    record: {
      version: '0.2.0', commit: rel.commit, gitTree: git(repo, 'rev-parse', `${rel.commit}^{tree}`), channel: 'signed', maturity: 'alpha',
      provenance: 'upstream-signed', meta: { signed: true, keyId: key.keyId, metaDigest: V.metaDigest(metaBytes), securityUpdate: false },
    },
  });
  assert.equal(A.verifyRelease(data, signed.id, { trust: trustOf(key) }).meta.version, '0.2.0');
  assert.equal(err(() => A.verifyRelease(data, signed.id, { trust: trustOf(throwawayKey()) })).code, 'verify-untrusted-key');
  // the trusted tree's keys (the running release) plus the operator's
  const trustedTree = tmp('aura-trusted-');
  write(trustedTree, `os/release-keys/${key.keyId}.pub`, key.pem);
  assert.equal(A.verifyRelease(data, signed.id, { trustedTree }).record.id, signed.id);
  // a revoked key in the operator's record wins
  write(data, 'aura/release/trusted-keys/revoked.txt', `${key.keyId}\n`);
  assert.equal(err(() => A.verifyRelease(data, signed.id, { trustedTree })).code, 'verify-revoked-key');
  // a tampered file
  const f = join(L.release(a.id), 'package.json');
  chmodSync(f, 0o644);
  writeFileSync(f, '{"name":"evil"}\n');
  assert.equal(err(() => A.verifyRelease(data, a.id, {})).code, 'tree-digest-mismatch');
});

// @security-test update-channel
test('preflight: no silent downgrade, the lock, a held state, already current; the binding is the release', () => {
  const { data, a, b, L } = install();
  let p = A.preflight(data, { id: b.id, channel: 'signed', measureDisk: false });
  assert.deepEqual(p.blockers.map((x) => x.code), ['channel-downgrade'], 'a signed install never activates a main release');
  p = A.preflight(data, { id: b.id, channel: 'main', measureDisk: false });
  assert.deepEqual(p.blockers, []);
  assert.deepEqual(p.binding, {
    releaseId: b.id, commit: b.commit, treeDigest: b.treeDigest, metaDigest: null, provenance: 'upstream-unsigned',
    composition: 'desktop', series: { digest: 'sha256:0', base: null, order: [] }, infraDigest: null,
  });
  assert.ok(A.sameBinding(p.binding, A.bindingOf(b)));
  assert.equal(A.preflight(data, { id: a.id, channel: 'main', measureDisk: false }).blockers[0].code, 'already-current');
  const lock = LOCK.acquireLock(L.lock, { jobId: JOB2, autoHeartbeat: false });
  assert.ok(A.preflight(data, { id: b.id, channel: 'main', measureDisk: false }).blockers.some((x) => x.code === 'activation-busy'));
  lock.release();
  A.holdWrites(data, { jobId: JOB2, from: a.id, to: b.id });
  assert.ok(A.preflight(data, { id: b.id, channel: 'main', measureDisk: false }).blockers.some((x) => x.code === 'writes-held'));
});

test('rollback security: never past a resolved critical fix; a non-critical one only confirmed by its advisories', () => {
  const sec = (severity) => ({ version: '0.3.0', channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: 'sha256:x', securityUpdate: true, severity, advisories: ['AURA-2026-007'] } });
  for (const [severity, expect] of [['critical', 'critical'], ['high', 'confirm']]) {
    const data = tmp('aura-act-sec-');
    const old = putRelease(data, '0.2.0-aaaaaaaaaaaa-11111111', { record: { version: '0.2.0', channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: 'sha256:y', securityUpdate: false } } });
    const fix = putRelease(data, '0.3.0-bbbbbbbbbbbb-22222222', { record: sec(severity) });
    mkdirSync(join(data, 'aura/release'), { recursive: true });
    writeFileSync(LAYOUT.layout(data).pointer, JSON.stringify({ v: 1, current: fix.id, previous: old.id, switchedAt: 'x', jobId: JOB2 }));
    const t = A.rollbackTarget(data);
    const r = A.rollbackSecurity(data, t);
    assert.equal(r.allowed, false);
    if (expect === 'critical') {
      assert.equal(r.critical, true);
      assert.equal(A.rollbackSecurity(data, { ...t, confirmInsecure: 'AURA-2026-007' }).allowed, false, 'no confirmation unlocks a critical rollback');
    } else {
      assert.equal(r.needsConfirmation, true);
      assert.deepEqual(r.advisories, ['AURA-2026-007']);
      assert.equal(A.rollbackSecurity(data, { ...t, confirmInsecure: 'AURA-2026-001' }).allowed, false, 'the advisory must be named');
      assert.equal(A.rollbackSecurity(data, { ...t, confirmInsecure: 'AURA-2026-007' }).allowed, true);
    }
  }
  // an unsigned securityUpdate claim (main) never counts
  const { data, a, b } = install({ b: { record: { meta: { signed: false, metaDigest: null, securityUpdate: true, severity: 'critical' } } } });
  writeFileSync(LAYOUT.layout(data).pointer, JSON.stringify({ v: 1, current: b.id, previous: a.id, switchedAt: 'x', jobId: JOB2 }));
  assert.equal(A.rollbackSecurity(data, A.rollbackTarget(data)).allowed, true);
});

test('activation security (8.SR M-B): an older release is a rollback for the D71 rule on every activation path', () => {
  // Only the security update's record needs its signed flag (the rule reads records); the targets verify unsigned.
  const signed = (version, extra = {}) => ({ record: { version, meta: { signed: false, metaDigest: null, securityUpdate: false }, ...(extra.securityUpdate ? { channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: `sha256:${version}`, ...extra } } : {}) } });
  for (const severity of ['critical', 'high']) {
    const data = tmp('aura-act-down-');
    const old = putRelease(data, '0.2.0-aaaaaaaaaaaa-11111111', signed('0.2.0'));
    const fix = putRelease(data, '0.3.0-bbbbbbbbbbbb-22222222', signed('0.3.0', { securityUpdate: true, severity, advisories: ['AURA-2026-007'] }));
    const next = putRelease(data, '0.4.0-cccccccccccc-33333333', signed('0.4.0'));
    mkdirSync(join(data, 'aura/release'), { recursive: true });
    // the current release is AFTER the fix; the older one is still on disk (or rebuilt from an older tag)
    writeFileSync(LAYOUT.layout(data).pointer, JSON.stringify({ v: 1, current: next.id, previous: fix.id, switchedAt: 'x', jobId: JOB2 }));
    const pre = (o = {}) => A.preflight(data, { id: old.id, channel: 'main', measureDisk: false, ...o });
    const cli = (...extra) => spawnSync(process.execPath, [join(ROOT, 'os/release/activate.mjs'), 'activation-check', '--data', data, '--to', old.id, ...extra], { encoding: 'utf8' });
    if (severity === 'critical') {
      assert.deepEqual(pre().blockers.map((b) => b.code), ['downgrade-past-critical-fix']);
      assert.deepEqual(pre({ confirmInsecure: 'AURA-2026-007' }).blockers.map((b) => b.code), ['downgrade-past-critical-fix'], 'no confirmation unlocks it');
      assert.equal(cli('--confirm-insecure', 'AURA-2026-007').status, 3, 'the trusted-side check refuses too');
    } else {
      const p = pre();
      assert.deepEqual(p.blockers.map((b) => b.code), ['downgrade-insecure']);
      assert.deepEqual(p.blockers[0].advisories, ['AURA-2026-007']);
      assert.equal(p.security.downgrade, true);
      assert.deepEqual(pre({ confirmInsecure: 'AURA-2026-001' }).blockers.map((b) => b.code), ['downgrade-insecure'], 'the advisory must be named');
      assert.deepEqual(pre({ confirmInsecure: 'AURA-2026-007' }).blockers, []);
      assert.equal(cli().status, 3);
      assert.equal(cli('--confirm-insecure', 'AURA-2026-007').status, 0);
    }
    // forward, or the same version (a system-patch release of the running base): not checked
    writeFileSync(LAYOUT.layout(data).pointer, JSON.stringify({ v: 1, current: old.id, previous: null, switchedAt: 'x', jobId: JOB2 }));
    assert.deepEqual(A.preflight(data, { id: next.id, channel: 'main', measureDisk: false }).blockers, []);
    assert.equal(A.activationSecurity(data, { to: next.id }).downgrade, false);
    const same = putRelease(data, '0.2.0-dddddddddddd-44444444', signed('0.2.0'));
    assert.equal(A.activationSecurity(data, { to: same.id }).downgrade, false);
  }
});

test('health: a boot after the switch, kernel ready, every service resumed; a boot error fails at once', () => {
  const { data } = install();
  const since = '2026-11-27T12:00:00.000Z';
  const st = (o) => write(data, 'aura/boot/status.json', JSON.stringify({ startedAt: '2026-11-27T12:00:01.000Z', kernelReadyAt: '2026-11-27T12:00:05.000Z', services: {}, acceptingWrites: false, ...o }));
  assert.deepEqual(A.health(data, { since }).waiting, ['status.json']);
  st({ startedAt: '2026-11-27T11:59:00.000Z' });
  assert.equal(A.health(data, { since }).ok, false, 'the previous boot does not count');
  st({ kernelReadyAt: null });
  assert.deepEqual(A.health(data, { since }).waiting, ['kernel']);
  st({ services: { 'io.e2e.svc': { state: 'started' } } });
  assert.deepEqual(A.health(data, { since }).waiting, ['io.e2e.svc (started)'], 'the reason names the service');
  st({ services: { 'io.e2e.svc': { state: 'resumed', readyAt: 'x' } } });
  assert.equal(A.health(data, { since }).ok, true);
  st({ error: 'migration threw' });
  assert.match(A.health(data, { since }).failed, /migration threw/);
});

test('accept: the operator call; the marker alone only when the API is unreachable; a refusal is never overridden', async () => {
  const { data, a, b } = install();
  A.holdWrites(data, { jobId: JOB2, from: a.id, to: b.id });
  const calls = [];
  const okFetch = async (url, init) => { calls.push({ url, init }); A.releaseHold(data); return new Response('{}', { status: 200 }); };
  assert.equal((await A.accept(data, { jobId: JOB2, ticket: async () => 'CODE', fetchImpl: okFetch })).via, 'api');
  assert.equal(calls[0].init.headers['x-aura-operator'], 'CODE');
  assert.match(calls[0].url, /\/api\/admin\/release\/accept-writes$/);
  A.holdWrites(data, { jobId: JOB2, from: a.id, to: b.id });
  const down = async () => { throw new Error('ECONNREFUSED'); };
  assert.equal((await A.accept(data, { jobId: JOB2, ticket: async () => 'CODE', fetchImpl: down })).via, 'marker');
  assert.equal(A.readWritesHeld(data), null);
  A.holdWrites(data, { jobId: JOB2, from: a.id, to: b.id });
  const refused = async () => new Response('{"error":"not-this-job"}', { status: 409 });
  assert.equal((await aerr(A.accept(data, { jobId: JOB2, ticket: async () => 'CODE', fetchImpl: refused }))).code, 'accept-refused');
  assert.ok(A.readWritesHeld(data), 'still held');
  assert.equal((await aerr(A.accept(data, { jobId: JOB1, ticket: async () => 'CODE', fetchImpl: okFetch }))).code, 'not-this-job');
});

test('changed apps: a system app whose source tree differs (or is new) between two releases', () => {
  const rec = (apps) => ({ components: { source: Object.entries(apps).map(([name, tree]) => ({ name, kind: 'app', path: `apps/${name}`, tree })) } });
  assert.deepEqual(A.changedApps(rec({ 'com.aura.settings': 't1', 'com.aura.docs': 'd1' }), rec({ 'com.aura.settings': 't2', 'com.aura.docs': 'd1', 'com.aura.new': 'n' })),
    ['com.aura.settings', 'com.aura.new']);
});

test('hold-lock: one job holds the system lock; a second is refused with the holder named', async () => {
  const { data, L } = install();
  const p = spawn(process.execPath, [join(ROOT, 'os/release/activate.mjs'), 'hold-lock', '--data', data, '--job', JOB1], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  for (let i = 0; i < 100 && !out.includes('"ok": true'); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(out, /"ok": true/);
  assert.equal(JSON.parse(readFileSync(L.lock, 'utf8')).host, hostname());
  const second = spawnSync(process.execPath, [join(ROOT, 'os/release/activate.mjs'), 'hold-lock', '--data', data, '--job', JOB2], { encoding: 'utf8' });
  assert.equal(second.status, 3);
  assert.match(second.stdout, /activation-busy/);
  p.kill('SIGTERM');
  await new Promise((r) => p.once('exit', r));
  assert.equal(existsSync(L.lock), false, 'released on SIGTERM');
});

// Owner D9 D #2 = C (option A): the supported upgrade floor, one check (os/release/floor.mjs) on every path.
const FLOOR = (minFrom) => JSON.stringify({ minFrom });
const floorInstall = (from, to, floor) => install({
  a: { record: { version: from } },
  b: { files: { 'package.json': '{"name":"aura"}\n', 'os/release/upgrade-floor.json': FLOOR(floor) }, record: { version: to } },
});

test('upgrade floor (Normal activation): a source below the target tree\'s floor is refused; at and above it pass', () => {
  for (const [from, ok] of [['0.0.69', false], ['0.0.62', false], ['0.0.70-rc.1', false], ['0.0.70', true], ['0.0.72', true], ['0.1.0-alpha.1', true]]) {
    const { data, b } = floorInstall(from, '0.1.0-alpha.2', '0.0.70');
    const p = A.preflight(data, { id: b.id, channel: 'main', measureDisk: false });
    const refusal = p.blockers.find((x) => x.code === 'min-from');
    assert.equal(Boolean(refusal), !ok, `${from}: ${JSON.stringify(p.blockers)}`);
    if (refusal) {
      assert.match(refusal.message, new RegExp(`runs AuraOS ${from.replace(/\./g, '\\.')}; AuraOS 0\\.1\\.0-alpha\\.2 updates only from AuraOS 0\\.0\\.70 or later`));
      assert.match(refusal.message, /Update to AuraOS 0\.0\.70 or later first.*Nothing was changed\./);
      assert.deepEqual([refusal.from, refusal.minFrom], [from, '0.0.70']);
    }
  }
});

test('upgrade floor (Normal activation): an unreadable source version or an invalid floor file refuses; a rollback is no upgrade', () => {
  let { data, b } = floorInstall(null, '0.1.0-alpha.2', '0.0.70');
  assert.ok(A.preflight(data, { id: b.id, channel: 'main', measureDisk: false }).blockers.some((x) => x.code === 'min-from' && /cannot be read/.test(x.message)));
  ({ data, b } = floorInstall('0.0.72', '0.1.0-alpha.2', 'not-a-version'));
  assert.ok(A.preflight(data, { id: b.id, channel: 'main', measureDisk: false }).blockers.some((x) => x.code === 'invalid-floor'));
  // b older than the running a: a rollback, which the D71 security rule governs, not the floor.
  ({ data, b } = floorInstall('0.1.0', '0.0.71', '0.0.70'));
  assert.ok(!A.preflight(data, { id: b.id, channel: 'main', measureDisk: false }).blockers.some((x) => x.code === 'min-from'));
});

test('upgrade floor helper: the higher of meta and tree applies; this revision declares R1 = 0.0.70; no bypass', async () => {
  const F = await import(join(ROOT, 'os/release/floor.mjs'));
  assert.equal(F.effectiveFloor(null, undefined), null);
  assert.equal(F.effectiveFloor('0.0.70', '0.0.66'), '0.0.70');
  assert.equal(F.effectiveFloor('0.0.66', '0.1.0-alpha.1'), '0.1.0-alpha.1');
  assert.throws(() => F.effectiveFloor('x'), (e) => e.code === 'invalid-floor');
  assert.equal(F.floorRefusal({ from: '0.0.1', to: '1.0.0', minFrom: null }), null, 'no floor declared: nothing to enforce');
  assert.equal(F.treeFloor(ROOT), '0.0.70', 'the shipped floor is R1');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(ROOT, F.FLOOR_FILE), 'utf8'))).sort(), ['about', 'commit', 'minFrom', 'release']);
  for (const src of ['os/release/floor.mjs', 'os/release/activate.mjs', 'os/release/migrate-d121.mjs', 'packages/core/src/updater/SelfUpdater.ts']) {
    assert.doesNotMatch(readFileSync(join(ROOT, src), 'utf8'), /skip[-_]?floor|no[-_]?floor|AURA_\w*FLOOR\w*|ignore[-_]?min[-_]?from/i, `${src}: no bypass`);
  }
});

// ── after accepting writes: release-entry.sh's crash-loop guard (owner approval 2026-12-14, Q35) ─────────────

const IMG = { shell: 'aura-shell:same', base: 'aura-base:x', target: 'release' };
const T0 = Date.parse('2026-12-14T10:00:00.000Z');
const at = (s) => new Date(T0 + s * 1000);
/** A → B activated and accepted (snapshot of the switch, writes held, then accepted); then a write on B. */
// Positive compatibility evidence: the same shell image, the explicit persisted-format declaration, the Valkey version
// recorded by the boot status at the switch snapshot.
const PF = { persistedFormat: 1, migrations: [] };
const VK = '8.1.0';
function accepted({ a = {}, b = {} } = {}) {
  const env = install({ a: { record: { images: IMG, ...PF, ...a } }, b: { record: { images: IMG, ...PF, ...b } } });
  const { data } = env;
  write(data, 'aura/boot/status.json', JSON.stringify({ kv: { version: VK } }));
  const snap = A.snapshot(data, { from: env.a.id, to: env.b.id, jobId: JOB2 });
  A.switchTo(data, { to: env.b.id, jobId: JOB2, snapshot: snap.id });
  A.releaseHold(data); // accepting writes
  write(data, 'kv/dump.rdb', 'REDIS0011 written by B after accept');
  return { ...env, snap };
}
const guard = (data, s, o = {}) => A.bootGuard(data, { now: at(s), ...o });
const jobsOf = (data) => (existsSync(join(data, 'aura/update')) ? readdirSync(join(data, 'aura/update')).filter((n) => n.endsWith('.json')) : []);
const jobOf = (data, id) => JSON.parse(readFileSync(join(data, 'aura/update', `${id}.json`), 'utf8'));

test('after writes: a crash loop with compatible data rolls the release back automatically, the data kept, the restore offered', () => {
  const { data, a, b, snap } = accepted();
  for (let i = 0; i < A.CRASH_LOOP_BOOTS; i++) assert.equal(guard(data, i * 5).action, 'boot', `boot ${i + 1} serves B`);
  const r = guard(data, 30);
  assert.equal(r.action, 'rolled-back');
  assert.deepEqual([r.release, r.from, r.snapshot], [a.id, b.id, snap.id]);
  const ptr = A.readPointer(data);
  assert.deepEqual([ptr.current, ptr.previous, ptr.jobId], [a.id, null, r.jobId]);
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 written by B after accept', 'the data is never touched');
  const j = jobOf(data, r.jobId);
  assert.equal(j.phase, 'rolled-back');
  assert.equal(j.mode, 'rollback');
  assert.equal(j.afterWrites, true);
  assert.equal(j.restoreData, false);
  assert.equal(j.dataRestoreOffer.snapshot, snap.id);
  assert.match(JSON.stringify(j), /restore/);
  assert.equal(j.steps.find((s) => s.key === 'complete').status, 'failed', 'a rolled-back job never reports done (D80)');
  assert.equal(LOCK.lockStatus(LAYOUT.layout(data).lock).held, false, 'the lock is released');
  // the owner's data restore of that activation: the snapshot into place, in place on A (Q35)
  const offer = A.afterWritesRestore(data);
  assert.deepEqual([offer.from, offer.to, offer.snapshot, offer.restoreOnly], [a.id, a.id, snap.id, true]);
  A.restore(data, { snapshot: offer.snapshot });
  assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 original');
});

test('after writes: idempotent across repeated boots; A starts its own count; the TS read agrees on the restore offer', async () => {
  const { data, a, snap } = accepted();
  for (let i = 0; i <= A.CRASH_LOOP_BOOTS; i++) guard(data, i);
  const before = jobsOf(data);
  assert.equal(before.length, 1);
  // the next boots run A (a new pointer key): counted afresh, never a second decision
  for (let i = 0; i < 6; i++) {
    const r = guard(data, 100 + i * 200);
    assert.equal(r.action, 'boot');
    assert.equal(r.release, a.id);
    A.bootStable(data); // A stays up
  }
  assert.deepEqual(jobsOf(data), before);
  const { afterWritesRestoreSnapshot } = await import('../dist/release/activate.js');
  assert.equal(afterWritesRestoreSnapshot(data, a.id, null), snap.id);
  assert.equal(afterWritesRestoreSnapshot(data, a.id, 'x'), null, 'never once something was switched since');
});

test('after writes: a stable boot or a clean kernel stop is no crash; the guard leaves a held activation and a running job alone', () => {
  const { data, b } = accepted();
  guard(data, 0); guard(data, 5); guard(data, 10);
  assert.equal(A.bootStable(data), true);
  assert.equal(guard(data, 200).action, 'boot');
  guard(data, 205); guard(data, 210);
  // a clean stop (D77) after the last boot: the count starts again
  write(data, 'aura/boot/status.json', JSON.stringify({ startedAt: at(210).toISOString(), stoppedAt: at(215).toISOString(), kv: { version: VK } }));
  assert.equal(guard(data, 220).crashes, 0);
  // writes held (an activation before accepting writes: the updater's / the owner's): never this guard's
  A.holdWrites(data, { jobId: JOB2, from: 'x', to: b.id });
  for (let i = 0; i < 5; i++) assert.equal(guard(data, 300 + i).action, 'boot');
  A.releaseHold(data);
  // a running release job holds the lock
  const lock = LOCK.acquireLock(LAYOUT.layout(data).lock, { jobId: JOB1, by: 'test', autoHeartbeat: false, now: () => T0 + 400_000 });
  assert.match(guard(data, 401).note ?? '', /lock/);
  lock.release();
  assert.equal(guard(data, 402).action, 'rolled-back');
});

test('after writes: data not proven readable by the previous release fails closed: held, nothing switched, the same decision every boot', () => {
  for (const [name, b] of [
    ['another shell image', { images: { ...IMG, shell: 'aura-shell:newer' } }],
    ['a declared data migration', { migrations: [{ id: 'kv-v2', paths: ['kv'] }] }],
    ['a newer app contract', { auraContract: 2 }],
  ]) {
    const { data, a, b: rb } = accepted({ b });
    for (let i = 0; i < A.CRASH_LOOP_BOOTS; i++) guard(data, i);
    const r = guard(data, 10);
    assert.equal(r.action, 'hold', name);
    assert.match(r.reason, /not proven readable/, name);
    assert.deepEqual([A.readPointer(data).current, A.readPointer(data).previous], [rb.id, a.id], `${name}: nothing switched`);
    const j = jobOf(data, r.jobId);
    assert.deepEqual([j.phase, j.held, j.afterWrites], ['failed', true, true], name);
    assert.equal(j.compatibility.compatible, false);
    for (let i = 0; i < 4; i++) assert.deepEqual([guard(data, 20 + i).action, guard(data, 20 + i).jobId], ['hold', r.jobId], `${name}: idempotent`);
    assert.equal(jobsOf(data).length, 1, `${name}: one job`);
    assert.equal(readFileSync(join(data, 'kv/dump.rdb'), 'utf8'), 'REDIS0011 written by B after accept');
  }
  // a Valkey that changed between the snapshot and now
  const { data } = accepted();
  write(data, 'aura/boot/status.json', JSON.stringify({ kv: { version: '9.9.9' } }));
  const snapDir = readdirSync(LAYOUT.layout(data).snapshots)[0];
  const sj = join(LAYOUT.layout(data).snapshots, snapDir, 'snapshot.json');
  writeFileSync(sj, JSON.stringify({ ...JSON.parse(readFileSync(sj, 'utf8')), valkeyVersion: '8.1.0' }));
  for (let i = 0; i <= A.CRASH_LOOP_BOOTS; i++) guard(data, i);
  assert.equal(guard(data, 9).action, 'hold');
});

test('after writes: compatibility needs positive evidence; missing or unknown markers are held, an explicit "no format change" rolls back', () => {
  const held = (name, env, re) => {
    for (let i = 0; i < A.CRASH_LOOP_BOOTS; i++) guard(env.data, i);
    const r = guard(env.data, 10);
    assert.equal(r.action, 'hold', name);
    assert.match(r.reason, re, name);
    assert.equal(A.readPointer(env.data).current, env.b.id, `${name}: nothing switched`);
    assert.equal(jobOf(env.data, r.jobId).compatibility.compatible, false, name);
  };
  // an undeclared migration field: absent is not "none" (either side)
  held('no migrations[] in the new release', accepted({ b: { migrations: undefined } }), /does not declare its persisted format/);
  held('no migrations[] in the previous release', accepted({ a: { migrations: undefined } }), /does not declare its persisted format/);
  held('no persistedFormat', accepted({ b: { persistedFormat: undefined } }), /does not declare its persisted format/);
  held('a malformed migration entry', accepted({ b: { migrations: [{ paths: ['kv'] }] } }), /does not declare its persisted format/);
  // an unknown data-format version
  held('a newer persisted format', accepted({ b: { persistedFormat: 2 } }), /persists format 2/);
  held('a non-integer persisted format', accepted({ b: { persistedFormat: '1' } }), /does not declare its persisted format/);
  // contract/ARI not recorded
  held('no app contract recorded', accepted({ b: { auraContract: null } }), /auraContract is not recorded/);
  // an unknown store version: Valkey not recorded at the snapshot, or not now
  const noSnapVk = accepted();
  const snapDir = readdirSync(noSnapVk.L.snapshots)[0];
  const sj = join(noSnapVk.L.snapshots, snapDir, 'snapshot.json');
  writeFileSync(sj, JSON.stringify({ ...JSON.parse(readFileSync(sj, 'utf8')), valkeyVersion: null }));
  held('Valkey not recorded at the snapshot', noSnapVk, /Valkey version is not recorded at the switch snapshot/);
  const noNowVk = accepted();
  write(noNowVk.data, 'aura/boot/status.json', JSON.stringify({}));
  held('Valkey not recorded now', noNowVk, /Valkey version is not recorded in the boot status/);
  const noSnap = accepted();
  rmSync(noSnap.L.snapshots, { recursive: true, force: true });
  held('no snapshot of the switch', noSnap, /no snapshot of the switch/);
  // an explicit "no format change" (same persistedFormat, migrations [] / known) + the same versions: rolled back
  const ok = accepted({ a: { migrations: [{ id: 'm0', paths: ['kv'] }] }, b: { migrations: [{ id: 'm0', paths: ['kv'] }] } });
  for (let i = 0; i < A.CRASH_LOOP_BOOTS; i++) guard(ok.data, i);
  const r = guard(ok.data, 10);
  assert.equal(r.action, 'rolled-back');
  assert.equal(jobOf(ok.data, r.jobId).compatibility.compatible, true);
  assert.deepEqual(A.persistedFormatOf({ persistedFormat: 1, migrations: [] }), { persistedFormat: 1, migrations: [] });
  assert.equal(A.persistedFormatOf({ persistedFormat: 1 }), null, 'absent is not none');
});

test('after writes: the source tree declares its persisted format, so a normal build records it', () => {
  const decl = A.persistedFormatOf(JSON.parse(readFileSync(join(ROOT, A.PERSISTED_FORMAT_FILE), 'utf8')));
  assert.ok(decl, `${A.PERSISTED_FORMAT_FILE} is a valid declaration`);
  assert.match(readFileSync(join(ROOT, 'os/release/builder.mjs'), 'utf8'), /persistedFormatOf\(readJson\(join\(staging, PERSISTED_FORMAT_FILE\)\)\)/);
});

test('after writes: a missing or tampered previous release, or one a signed security update supersedes, is held for the owner', () => {
  const missing = accepted();
  rmSync(join(missing.L.release(missing.a.id), '.complete'));
  for (let i = 0; i < A.CRASH_LOOP_BOOTS; i++) guard(missing.data, i);
  const m = guard(missing.data, 10);
  assert.equal(m.action, 'hold');
  assert.match(m.reason, /cannot be run/);
  const tampered = accepted();
  write(tampered.L.release(tampered.a.id), 'package.json', '{"name":"evil"}\n');
  for (let i = 0; i <= A.CRASH_LOOP_BOOTS; i++) guard(tampered.data, i);
  assert.match(guard(tampered.data, 10).reason, /changed after it was built/);
  const sec = accepted({ a: { version: '0.2.0' }, b: { version: '0.3.0', channel: 'signed', provenance: 'upstream-signed', meta: { signed: true, metaDigest: 'sha256:x', securityUpdate: true, severity: 'high', advisories: ['AURA-2026-009'] } } });
  for (let i = 0; i <= A.CRASH_LOOP_BOOTS; i++) guard(sec.data, i);
  const s = guard(sec.data, 10);
  assert.equal(s.action, 'hold');
  assert.match(s.reason, /needs the owner/);
});

test('after writes: owner recovery from a hold (host rollback, or retry) ends it; the restore offer follows the host rollback', () => {
  const { data, a, b, snap } = accepted({ b: { auraContract: 2 } });
  for (let i = 0; i <= A.CRASH_LOOP_BOOTS; i++) guard(data, i);
  assert.equal(guard(data, 10).action, 'hold');
  // retry (release-ctl.sh retry removes the record): B boots again, counted afresh
  rmSync(join(data, A.BOOT_RECORD));
  assert.deepEqual([guard(data, 50).action, guard(data, 50).release], ['boot', b.id]);
  for (let i = 0; i < A.CRASH_LOOP_BOOTS; i++) guard(data, 60 + i);
  assert.equal(A.readPointer(data).current, b.id);
  // host rollback (release-ctl.sh rollback: the one pointer writer, current := previous, previous := null)
  A.writePointer(data, { current: a.id, previous: null, jobId: JOB1 });
  const r = guard(data, 100);
  assert.deepEqual([r.action, r.release], ['boot', a.id]);
  const offer = A.afterWritesRestore(data);
  assert.equal(offer?.snapshot, snap.id, 'the owner may still restore the activation snapshot (Q35)');
});

test('disk: the one free-disk rule (2× the current release) for the activation preflight and the builder', () => {
  const { data, a } = install();
  assert.equal(A.diskShortfall(data, a.id, { free: 100, need: 300 }).code, 'disk');
  assert.match(A.diskShortfall(data, a.id, { free: 100, need: 300 }).message, /disk/);
  assert.equal(A.diskShortfall(data, a.id, { free: 300, need: 300 }), null);
  assert.equal(A.diskShortfall(data, a.id, { free: null, need: 300 }), null);
});
