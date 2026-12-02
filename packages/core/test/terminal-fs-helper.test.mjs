// D115 Stage A: os/fs-op/aura-fs.c, driven as a black box (plan §4 L1).
// Built from the repo's source with the Dockerfile's flags, once per source
// hash. It never runs as root, so a root test run drives it as `nobody`
// (65534) in a tmpdir that user owns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, chownSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'os', 'fs-op', 'aura-fs.c');
const ROOT = process.getuid?.() === 0;
const UID = ROOT ? 65534 : process.getuid();
const GID = ROOT ? 65534 : process.getgid();

function helper() {
  const hash = createHash('sha256').update(readFileSync(SRC)).digest('hex').slice(0, 16);
  const dir = join(tmpdir(), 'aura-test-fs-op');
  const bin = join(dir, `aura-fs-${hash}`);
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755);
  const tmp = `${bin}.${process.pid}`;
  execFileSync('cc', ['-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', '-o', tmp, SRC], { stdio: ['ignore', 'pipe', 'pipe'] });
  chmodSync(tmp, 0o755);
  renameSync(tmp, bin);
  return bin;
}

let BIN = null;
let BUILD_ERR = null;
try { BIN = helper(); } catch (err) { BUILD_ERR = err; }
const skip = BIN ? false : `no C compiler for os/fs-op/aura-fs.c (${BUILD_ERR?.message?.split('\n')[0]})`;

function home() {
  const base = mkdtempSync(join(tmpdir(), 'aura-fs-'));
  chmodSync(base, 0o755);
  const h = join(base, 'home');
  mkdirSync(h);
  if (ROOT) chownSync(h, UID, GID);
  return h;
}
const own = (p) => { if (ROOT) chownSync(p, UID, GID); return p; };

/** One request as the session user; the parsed answer. */
function fs(h, req, { raw, asRoot = false } = {}) {
  const r = spawnSync(BIN, [], {
    input: raw ?? JSON.stringify(req),
    env: { HOME: h, PATH: '/usr/bin:/bin' },
    ...(ROOT && !asRoot ? { uid: UID, gid: GID } : {}),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  const lines = String(r.stdout).split('\n').filter(Boolean);
  assert.equal(lines.length, 1, 'one JSON line');
  return JSON.parse(lines[0]);
}
const ok = (a) => { assert.equal(a.ok, true, JSON.stringify(a)); return a.value; };
const err = (a, code) => { assert.equal(a.ok, false, JSON.stringify(a)); assert.equal(a.error, code, JSON.stringify(a)); return a; };
const sha = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

test('create, stat, read, list: as the session user, revision = sha256 of the content', { skip }, () => {
  const h = home();
  const v = ok(fs(h, { op: 'write', intent: 'create', path: '~/a.txt', data: 'hello' }));
  assert.equal(v.rev, sha('hello'));
  assert.equal(statSync(join(h, 'a.txt')).uid, UID, 'owned by the session uid, never 0');
  err(fs(h, { op: 'write', intent: 'create', path: '~/a.txt', data: 'x' }), 'exists');
  const s = ok(fs(h, { op: 'stat', path: `${h}/a.txt` }));
  assert.equal(s.type, 'file'); assert.equal(s.size, 5); assert.equal(s.rev, sha('hello')); assert.equal(s.nlink, 1);
  const r = ok(fs(h, { op: 'read', path: '~/a.txt' }));
  assert.equal(r.data, 'hello'); assert.equal(r.eof, true); assert.equal(r.rev, sha('hello'));
  const b = ok(fs(h, { op: 'read', path: '~/a.txt', encoding: 'base64', offset: 1, length: 3 }));
  assert.equal(Buffer.from(b.data, 'base64').toString(), 'ell'); assert.equal(b.eof, false);
  const l = ok(fs(h, { op: 'list', path: '~' }));
  assert.deepEqual(l.entries.map((e) => e.name), ['a.txt']);
});

test('create with fileMode and base64; list pages by cursor', { skip }, () => {
  const h = home();
  ok(fs(h, { op: 'write', intent: 'create', path: '~/bin', data: Buffer.from([0, 1, 2, 255]).toString('base64'), encoding: 'base64', fileMode: 0o600 }));
  assert.equal(statSync(join(h, 'bin')).mode & 0o777, 0o600);
  assert.deepEqual([...readFileSync(join(h, 'bin'))], [0, 1, 2, 255]);
  err(fs(h, { op: 'read', path: '~/bin' }), 'invalid-input');
  for (const n of ['c', 'd', 'e']) ok(fs(h, { op: 'write', intent: 'create', path: `~/${n}`, data: n }));
  const p1 = ok(fs(h, { op: 'list', path: '~', limit: 2 }));
  assert.deepEqual(p1.entries.map((e) => e.name), ['bin', 'c']);
  const p2 = ok(fs(h, { op: 'list', path: '~', limit: 2, cursor: p1.next }));
  assert.deepEqual(p2.entries.map((e) => e.name), ['d', 'e']);
});

test('edit needs the current revision; atomic keeps the mode; foreign or linked files are not atomic', { skip }, () => {
  const h = home();
  const v = ok(fs(h, { op: 'write', intent: 'create', path: '~/f', data: 'one', fileMode: 0o640 }));
  err(fs(h, { op: 'write', intent: 'edit', path: '~/f', data: 'two' }), 'missing-input');
  err(fs(h, { op: 'write', intent: 'edit', path: '~/f', data: 'two', expectedRev: sha('nope') }), 'rev-mismatch');
  const e = ok(fs(h, { op: 'write', intent: 'edit', path: '~/f', data: 'two', expectedRev: v.rev }));
  assert.equal(readFileSync(join(h, 'f'), 'utf8'), 'two');
  assert.equal(statSync(join(h, 'f')).mode & 0o777, 0o640);
  linkSync(join(h, 'f'), join(h, 'f2'));
  err(fs(h, { op: 'write', intent: 'edit', path: '~/f', data: 'three', expectedRev: e.rev }), 'not-atomic');
  ok(fs(h, { op: 'write', intent: 'edit', path: '~/f', data: 'three', expectedRev: e.rev, mode: 'in-place' }));
  assert.equal(readFileSync(join(h, 'f2'), 'utf8'), 'three', 'in-place keeps the hard link');
  assert.equal(readdirTmp(h), 0, 'no temp file left behind');
});

const readdirTmp = (h) => spawnSync('sh', ['-c', `ls -a ${h} | grep -c aura-fs || true`]).stdout.toString().trim() * 1;

test('replace, truncate and delete act only on the approved facts (plan + expect), else stale', { skip }, () => {
  const h = home();
  ok(fs(h, { op: 'write', intent: 'create', path: '~/r', data: 'abc' }));
  err(fs(h, { op: 'write', intent: 'replace', path: '~/r', data: 'xyz' }), 'stale');
  const plan = ok(fs(h, { op: 'write', intent: 'replace', path: '~/r', data: 'xyz', plan: true }));
  assert.equal(plan.class, 'replace'); assert.equal(plan.target.rev, sha('abc'));
  assert.equal(plan.target.path, join(h, 'r'));
  ok(fs(h, { op: 'write', intent: 'replace', path: '~/r', data: 'xyz', expect: plan }));
  assert.equal(readFileSync(join(h, 'r'), 'utf8'), 'xyz');
  // the same approval for the next change: the file changed, so it is stale
  err(fs(h, { op: 'write', intent: 'replace', path: '~/r', data: '123', expect: plan }), 'stale');
  err(fs(h, { op: 'write', intent: 'truncate', path: '~/r', length: 1 }), 'stale');
  const tp = ok(fs(h, { op: 'write', intent: 'truncate', path: '~/r', length: 1, plan: true }));
  assert.equal(tp.length, 1);
  ok(fs(h, { op: 'write', intent: 'truncate', path: '~/r', length: 1, expect: tp }));
  assert.equal(readFileSync(join(h, 'r'), 'utf8'), 'x');
  err(fs(h, { op: 'delete', path: '~/r' }), 'stale');
  const dp = ok(fs(h, { op: 'delete', path: '~/r', plan: true }));
  writeFileSync(own(join(h, 'r')), 'changed');
  err(fs(h, { op: 'delete', path: '~/r', expect: dp }), 'stale');
  const dp2 = ok(fs(h, { op: 'delete', path: '~/r', plan: true }));
  assert.equal(ok(fs(h, { op: 'delete', path: '~/r', expect: dp2 })).deleted, 1);
  assert.equal(existsSync(join(h, 'r')), false);
});

test('a symlink swap after the plan is stale; the target outside is untouched (SR-FS-1)', { skip }, () => {
  const h = home();
  const outside = join(dirname(h), 'outside');
  writeFileSync(outside, 'keep'); own(outside);
  ok(fs(h, { op: 'write', intent: 'create', path: '~/v', data: 'victim' }));
  const dp = ok(fs(h, { op: 'delete', path: '~/v', plan: true }));
  rmSync(join(h, 'v')); symlinkSync(outside, join(h, 'v'));
  const a = fs(h, { op: 'delete', path: '~/v', expect: dp });
  assert.equal(a.ok, false); assert.ok(['stale', 'is-symlink'].includes(a.error));
  assert.equal(readFileSync(outside, 'utf8'), 'keep');
});

test('symlinks: reads follow them, mutations refuse a link as the final component or in the parent', { skip }, () => {
  const h = home();
  const real = join(h, 'real');
  ok(fs(h, { op: 'mkdir', path: '~/real' }));
  ok(fs(h, { op: 'write', intent: 'create', path: '~/real/x', data: 'x' }));
  symlinkSync(real, join(h, 'link'));
  symlinkSync(join(real, 'x'), join(h, 'xl'));
  assert.equal(ok(fs(h, { op: 'read', path: '~/link/x' })).data, 'x');
  assert.equal(ok(fs(h, { op: 'stat', path: '~/xl' })).type, 'symlink');
  assert.equal(ok(fs(h, { op: 'stat', path: '~/xl', follow: true })).type, 'file');
  err(fs(h, { op: 'write', intent: 'create', path: '~/link/y', data: 'y' }), 'is-symlink');
  err(fs(h, { op: 'write', intent: 'edit', path: '~/xl', data: 'z', expectedRev: sha('x') }), 'is-symlink');
  err(fs(h, { op: 'delete', path: '~/xl', plan: true }), 'is-symlink');
  err(fs(h, { op: 'mkdir', path: '~/link/sub' }), 'is-symlink');
  err(fs(h, { op: 'move', from: '~/link/x', to: '~/moved' }), 'is-symlink');
  assert.equal(readFileSync(join(real, 'x'), 'utf8'), 'x');
});

test('magic links, .. and malformed requests are refused (SR-FS-2)', { skip }, () => {
  const h = home();
  assert.equal(fs(h, { op: 'read', path: '/proc/self/root/etc/hostname' }).ok, false);
  assert.equal(fs(h, { op: 'list', path: '/proc/self/cwd' }).ok, false);
  err(fs(h, { op: 'read', path: '~/../x' }), 'invalid-path');
  err(fs(h, { op: 'read', path: 'relative' }), 'invalid-path');
  err(fs(h, null, { raw: '{"op":' }), 'invalid-input');
  err(fs(h, null, { raw: '[1,2]' }), 'invalid-input');
  err(fs(h, null, { raw: '{"op":"read","path":"/a\\u0000b"}' }), 'invalid-input');
  err(fs(h, null, { raw: '' }), 'invalid-input');
  err(fs(h, { op: 'frobnicate', path: '~' }), 'invalid-input');
});

test('security review H1: kernel pseudo-filesystems are never reached, by any path or symlinked directory', { skip }, () => {
  const h = home();
  symlinkSync('/proc', join(h, 'p'));
  symlinkSync('/sys', join(h, 's'));
  mkdirSync(join(h, 'd')); own(join(h, 'd'));
  symlinkSync(`/proc/${process.pid}`, join(h, 'd', 'pid'));
  for (const req of [
    { op: 'read', path: '/proc/self/environ' },
    { op: 'read', path: `/proc/${process.pid}/environ` },
    { op: 'read', path: '~/p/self/environ' },
    { op: 'read', path: '~/d/pid/environ' },
    { op: 'stat', path: '~/p/self/status' },
    { op: 'list', path: '/proc' },
    { op: 'list', path: '~/p' },
    { op: 'list', path: '/sys' },
    { op: 'read', path: '~/s/kernel/hostname' },
    { op: 'stat', path: '/sys/kernel', follow: true },
  ]) {
    const a = fs(h, req);
    assert.equal(a.ok, false, JSON.stringify(req));
    // a /proc/<pid> the session user may not see answers not-found before anything is opened; never data
    assert.ok(['pseudo-filesystem', 'not-found', 'permission-denied'].includes(a.error), `${JSON.stringify(req)} → ${JSON.stringify(a)}`);
    assert.doesNotMatch(JSON.stringify(a), /PATH=|HOME=/, 'no environ content');
  }
  err(fs(h, { op: 'read', path: '~/p/self/environ' }), 'pseudo-filesystem');
  err(fs(h, { op: 'list', path: '/sys' }), 'pseudo-filesystem');
  err(fs(h, { op: 'write', intent: 'create', path: '~/p/self/x', data: 'a' }), 'is-symlink');
  ok(fs(h, { op: 'list', path: '~' }));
});

test('FIFOs and devices are not-regular for read and write; nothing blocks', { skip }, () => {
  const h = home();
  execFileSync('mkfifo', [join(h, 'pipe')]); own(join(h, 'pipe'));
  err(fs(h, { op: 'read', path: '~/pipe' }), 'not-regular');
  err(fs(h, { op: 'write', intent: 'edit', path: '~/pipe', data: 'x', expectedRev: sha('') }), 'not-regular');
  err(fs(h, { op: 'read', path: '/dev/null' }), 'not-regular');
});

test('mkdir and moves: no-replace by default, replacing only with the approved facts', { skip }, () => {
  const h = home();
  err(fs(h, { op: 'mkdir', path: '~/a/b' }), 'not-found');
  assert.equal(ok(fs(h, { op: 'mkdir', path: '~/a/b', parents: true })).created, true);
  assert.equal(ok(fs(h, { op: 'mkdir', path: '~/a/b', parents: true })).created, false);
  err(fs(h, { op: 'mkdir', path: '~/a' }), 'exists');
  ok(fs(h, { op: 'write', intent: 'create', path: '~/a/f', data: '1' }));
  ok(fs(h, { op: 'write', intent: 'create', path: '~/a/g', data: '2' }));
  err(fs(h, { op: 'move', from: '~/a/f', to: '~/a/g' }), 'exists');
  ok(fs(h, { op: 'move', from: '~/a/f', to: '~/a/h' }));
  err(fs(h, { op: 'move', from: '~/a/h', to: '~/a/g', replace: true }), 'stale');
  const mp = ok(fs(h, { op: 'move', from: '~/a/h', to: '~/a/g', replace: true, plan: true }));
  assert.equal(mp.class, 'move-replace'); assert.equal(mp.replaced.rev, sha('2'));
  ok(fs(h, { op: 'move', from: '~/a/h', to: '~/a/g', replace: true, expect: mp }));
  assert.equal(readFileSync(join(h, 'a', 'g'), 'utf8'), '1');
  err(fs(h, { op: 'move', from: '~/a/g', to: '~/a/x', expectedRev: sha('nope') }), 'rev-mismatch');
});

test('recursive delete: the plan digest moves on any add, remove or rename; delete removes the approved tree', { skip }, () => {
  const h = home();
  ok(fs(h, { op: 'mkdir', path: '~/t/u/v', parents: true }));
  ok(fs(h, { op: 'write', intent: 'create', path: '~/t/u/v/f', data: 'data' }));
  ok(fs(h, { op: 'write', intent: 'create', path: '~/t/g', data: 'gg' }));
  const p1 = ok(fs(h, { op: 'delete', path: '~/t', recursive: true, plan: true }));
  assert.equal(p1.class, 'delete-recursive'); assert.equal(p1.target.entries, 4); assert.equal(p1.target.bytes, 6);
  assert.equal(ok(fs(h, { op: 'delete', path: '~/t', recursive: true, plan: true })).target.treeDigest, p1.target.treeDigest, 'stable');
  ok(fs(h, { op: 'write', intent: 'create', path: '~/t/new', data: '' }));
  const p2 = ok(fs(h, { op: 'delete', path: '~/t', recursive: true, plan: true }));
  assert.notEqual(p2.target.treeDigest, p1.target.treeDigest, 'add');
  ok(fs(h, { op: 'move', from: '~/t/new', to: '~/t/renamed' }));
  const p3 = ok(fs(h, { op: 'delete', path: '~/t', recursive: true, plan: true }));
  assert.notEqual(p3.target.treeDigest, p2.target.treeDigest, 'rename');
  err(fs(h, { op: 'delete', path: '~/t', recursive: true, expect: p1 }), 'stale');
  assert.equal(existsSync(join(h, 't', 'g')), true, 'nothing removed on stale');
  err(fs(h, { op: 'delete', path: '~/t', expect: p3 }), 'stale');
  assert.equal(ok(fs(h, { op: 'delete', path: '~/t', recursive: true, expect: p3 })).deleted, 6);
  assert.equal(existsSync(join(h, 't')), false);
});

test('a recursive delete unlinks links themselves, never what they point to', { skip }, () => {
  const h = home();
  const keep = join(dirname(h), 'keep');
  mkdirSync(keep); writeFileSync(join(keep, 'k'), 'k');
  ok(fs(h, { op: 'mkdir', path: '~/t' }));
  symlinkSync(keep, join(h, 't', 'l'));
  const p = ok(fs(h, { op: 'delete', path: '~/t', recursive: true, plan: true }));
  ok(fs(h, { op: 'delete', path: '~/t', recursive: true, expect: p }));
  assert.equal(readFileSync(join(keep, 'k'), 'utf8'), 'k');
});

test('limits: a request over 8 MiB and a read over 4 MiB are too-large; never root', { skip }, () => {
  const h = home();
  err(fs(h, null, { raw: `{"op":"write","intent":"create","path":"~/x","data":"${'a'.repeat(9 * 1024 * 1024)}"}` }), 'too-large');
  err(fs(h, { op: 'read', path: '~', length: 5 * 1024 * 1024 }), 'too-large');
  if (ROOT) err(fs(h, { op: 'stat', path: '/' }, { asRoot: true }), 'permission-denied');
});

test('Stage A review F4/F8: a recursive delete of a file plans as a plain delete with its size; a truncate never grows and keeps the approved length', { skip }, () => {
  const h = home();
  ok(fs(h, { op: 'write', intent: 'create', path: '~/f', data: 'hello' }));
  const p = ok(fs(h, { op: 'delete', path: '~/f', recursive: true, plan: true }));
  assert.equal(p.class, 'delete'); assert.equal(p.target.bytes, 5); assert.equal(p.target.entries, undefined);
  err(fs(h, { op: 'write', intent: 'truncate', path: '~/f', length: 99, plan: true }), 'invalid-input');
  const tp = ok(fs(h, { op: 'write', intent: 'truncate', path: '~/f', length: 2, plan: true }));
  err(fs(h, { op: 'write', intent: 'truncate', path: '~/f', length: 1, expect: tp }), 'stale');
  err(fs(h, { op: 'write', intent: 'truncate', path: '~/f', length: 99, expect: { ...tp, length: 99 } }), 'invalid-input');
  assert.equal(readFileSync(join(h, 'f'), 'utf8'), 'hello');
  ok(fs(h, { op: 'write', intent: 'truncate', path: '~/f', length: 2, expect: tp }));
  assert.equal(readFileSync(join(h, 'f'), 'utf8'), 'he');
  const p2 = ok(fs(h, { op: 'delete', path: '~/f', recursive: true, plan: true }));
  assert.equal(ok(fs(h, { op: 'delete', path: '~/f', recursive: true, expect: p2 })).deleted, 1);
});

test('Stage A review F7: a replacing move approved with nothing at the target never overwrites what appeared since', { skip }, () => {
  const h = home();
  ok(fs(h, { op: 'write', intent: 'create', path: '~/a', data: 'a' }));
  const mp = ok(fs(h, { op: 'move', from: '~/a', to: '~/b', replace: true, plan: true }));
  assert.equal(mp.replaced, undefined);
  writeFileSync(join(h, 'b'), 'appeared'); own(join(h, 'b'));
  err(fs(h, { op: 'move', from: '~/a', to: '~/b', replace: true, expect: mp }), 'stale');
  assert.equal(readFileSync(join(h, 'b'), 'utf8'), 'appeared');
});

test('Stage A review F10: stale temp files of a killed helper are swept before a new one; fresh ones and others are kept', { skip }, () => {
  const h = home();
  ok(fs(h, { op: 'write', intent: 'create', path: '~/e', data: '1' }));
  const old = join(h, '.aura-fs-0123456789abcdef.tmp'); writeFileSync(old, 'x'); own(old);
  const past = new Date(Date.now() - 3600_000);
  utimesSync(old, past, past);
  const fresh = join(h, '.aura-fs-fedcba9876543210.tmp'); writeFileSync(fresh, 'y'); own(fresh);
  const other = join(h, '.aura-fs-notatempfile.tmp'); writeFileSync(other, 'z'); own(other); utimesSync(other, past, past);
  ok(fs(h, { op: 'write', intent: 'edit', path: '~/e', data: '2', expectedRev: sha('1') }));
  assert.equal(existsSync(old), false, 'swept');
  assert.equal(existsSync(fresh), true, 'younger than 10 minutes: kept');
  assert.equal(existsSync(other), true, 'not one of ours: kept');
});
