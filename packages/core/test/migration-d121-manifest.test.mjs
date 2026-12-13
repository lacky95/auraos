// D121 copy manifest at volume scale: the streaming manifest holds no list of lines and no getfattr buffer (live has
// >8.7M entries; the joined lines passed V8's string limit at ~3.5M), and it reaches the same verdicts as the v1 one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANIFEST_SCRIPT, copyScript } from '../../../os/release/migrate-d121.mjs';
import { run as runProc } from '../../../os/release/proc.mjs';
import { MANIFEST_SCRIPT_V1 } from './fixtures/d121-manifest-v1.mjs';
import { scaleRun } from './fixtures/d121-scale-run.mjs';

const N = Number(process.env.D121_SCALE_N || 5_000_000);

test(`D121 copy manifest: ${N} entries with one SELinux xattr block each verify (no joined string, no dump buffer)`, () => {
  const r = scaleRun('v2', N, { selinux: true });
  assert.equal(r.status, 0, JSON.stringify(r));
  const m = JSON.parse(r.out);
  assert.match(m.digest ?? '', /^[0-9a-f]{64}$/, JSON.stringify(r));
  assert.equal(m.entries, N);
  assert.equal(m.xattrBlocks, N);
  assert.ok(r.progress >= Math.floor(N / 100000), `progress lines for the watchdog (${r.progress})`);
});

test('D121 copy manifest: hardlink groups (typed-array table: growth, deletion) give the same digest for any inode numbering and another digest for other partners', () => {
  const n = 300_000;
  for (const nlink of [2, 3]) { // 2: every group closes in the walk (deletion); 3: none does (the table grows to n/2)
    const run = (env) => { const r = scaleRun('v2', n, { env: { D121_HL: String(nlink), ...env } }); assert.equal(r.status, 0, JSON.stringify(r)); return JSON.parse(r.out).digest; };
    const base = run({});
    assert.equal(run({ D121_SALT: '1' }), base, `nlink ${nlink}: permuted inode numbers, same structure: equal`);
    assert.notEqual(run({ D121_SWAP: '1' }), base, `nlink ${nlink}: two files with swapped partners: differs`);
  }
});

test('D121 helpers: the progress watchdog ends a silent command and keeps one that reports progress', async () => {
  const silent = await runProc('sh', ['-c', 'echo start; sleep 5; echo never'], { idleTimeoutMs: 400 });
  assert.notEqual(silent.code, 0);
  assert.match(silent.out, /no progress for 0 s/);
  assert.doesNotMatch(silent.out, /never/);
  const busy = await runProc('sh', ['-c', 'for i in 1 2 3 4 5 6; do echo d121-progress $i; sleep 0.2; done; echo done'], { idleTimeoutMs: 700 });
  assert.equal(busy.code, 0, busy.out);
  assert.match(busy.out, /done/);
  const capped = await runProc('sh', ['-c', 'while :; do echo d121-progress; sleep 0.1; done'], { idleTimeoutMs: 700, timeoutMs: 600 });
  assert.match(capped.out, /timed out after/);
});

test('D121 copy helper script (real tar): ".." symlinks are created as symlinks (no placeholder list), hardlinks stay linked, an earlier copy is emptied, progress reaches the watchdog', { skip: spawnSync('tar', ['--help'], { encoding: 'utf8' }).stdout?.includes('--acls') ? false : 'no GNU tar with --acls' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'd121-copy-'));
  try {
    const from = join(root, 'from'), to = join(root, 'to');
    mkdirSync(join(from, 'store'), { recursive: true }); mkdirSync(to);
    const n = 3000;
    for (let i = 0; i < n; i++) writeFileSync(join(from, 'store', `${i}.js`), `module.exports = ${i};\n`);
    for (let k = 0; k < 30; k++) {
      const d = join(from, `node_modules/.pnpm/p${k}/node_modules/p${k}`); mkdirSync(d, { recursive: true });
      for (let j = 0; j < 100; j++) linkSync(join(from, 'store', `${k * 100 + j}.js`), join(d, `f${j}.js`));
      symlinkSync(`../../p${(k + 1) % 30}/node_modules/p${(k + 1) % 30}`, join(d, 'dep'));
    }
    for (const d of ['old0', 'old1/deep']) mkdirSync(join(to, d), { recursive: true }); // an earlier copy's leftovers
    writeFileSync(join(to, 'old0', 'x'), 'stale');
    const script = copyScript('src').replaceAll('/from', from).replaceAll('/to', to).replace('--checkpoint=2000', '--checkpoint=10'); // a small tree: a line every 100 KB
    const r = spawnSync('sh', ['-c', script], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /d121-progress \d+/, 'tar checkpoints are on the helper\'s output');
    assert.equal(spawnSync('ls', [to], { encoding: 'utf8' }).stdout.includes('old0'), false, 'the earlier copy is gone');
    const dep = join(to, 'node_modules/.pnpm/p3/node_modules/p3/dep');
    assert.ok(lstatSync(dep).isSymbolicLink(), 'a ".." symlink is a symlink at once');
    assert.equal(readlinkSync(dep), '../../p4/node_modules/p4');
    assert.equal(lstatSync(join(to, 'node_modules/.pnpm/p3/node_modules/p3/f7.js')).ino, lstatSync(join(to, 'store/307.js')).ino, 'hardlinks stay one inode');
    assert.equal(lstatSync(join(to, 'store/307.js')).nlink, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('D121 copy manifest: the streaming manifest lists the same lines as v1 and reaches the same verdicts', () => {
  const root = mkdtempSync(join(tmpdir(), 'd121-eq-'));
  const bin = join(root, 'bin'); mkdirSync(bin);
  const stub = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'd121-getfattr-stub.cjs');
  writeFileSync(join(bin, 'getfattr'), `#!/bin/sh\nexec "${process.execPath}" "${stub}"\n`); chmodSync(join(bin, 'getfattr'), 0o755);
  const T = 1_700_000_000;
  const tree = (d) => {
    for (const x of ['apps/a/data', 'jr', 'kv', 'x y']) mkdirSync(join(d, x), { recursive: true });
    writeFileSync(join(d, 'apps/a/data/db'), 'rows'); writeFileSync(join(d, 'x y/ü.txt'), 'utf8 name');
    writeFileSync(join(d, 'kv/dump.rdb'), 'rdb'); linkSync(join(d, 'kv/dump.rdb'), join(d, 'kv/hard'));
    symlinkSync('../gone', join(d, 'apps/dangling')); writeFileSync(join(d, 'jr/journal'), 'volatile');
    for (const p of ['apps/a/data/db', 'x y/ü.txt', 'kv/dump.rdb', 'apps/a/data', 'apps/a', 'apps', 'jr', 'kv', 'x y', '.']) utimesSync(join(d, p), T, T);
  };
  const a = join(root, 'a'); const b = join(root, 'b'); tree(a); tree(b);
  const blocks = ['# file: ./apps/a/data/db\nuser.k=0x01\n', '# file: ./kv\nsecurity.selinux=0x733000\n', '# file: ./jr/journal\nuser.v=0x02\n', '# file: ./x y/ü.txt\nuser.u=0x03\n'];
  const man = (script, d, dump) => {
    writeFileSync(join(root, 'dump'), dump.map((x) => x + '\n').join(''));
    const r = spawnSync(process.execPath, ['-e', script, d, '["jr/journal"]'], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GF_DUMP: join(root, 'dump') } });
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  const both = (d, dump) => [man(MANIFEST_SCRIPT_V1, d, dump), man(MANIFEST_SCRIPT, d, dump)];
  const [v1a, v2a] = both(a, blocks);
  // The hardlink group is named by the ordinal of its first line (link=#n) instead of its path: only kv/ (the group) differs.
  assert.deepEqual({ ...v2a, digest: 0, parts: { ...v2a.parts, kv: 0 } }, { ...v1a, digest: 0, parts: { ...v1a.parts, kv: 0 } }, 'entries, xattr blocks, sockets and the per-top line hashes (byte for byte the same lines) agree');
  assert.notEqual(v2a.parts.kv, v1a.parts.kv);
  assert.equal(v2a.xattrBlocks, 3, 'the volatile entry\'s block is left out');
  const verdicts = (d, dump) => { const [x1, x2] = both(d, dump); return [x1.digest === v1a.digest, x2.digest === v2a.digest]; };
  assert.deepEqual(verdicts(b, [...blocks].reverse()), [true, true], 'a copy in another getfattr order: equal for both');
  assert.deepEqual(verdicts(b, [blocks[0], blocks[1].replace('0x733000', '0x743000'), blocks[3]]), [false, false], 'an xattr value differs');
  assert.deepEqual(verdicts(b, [blocks[0], blocks[1]]), [false, false], 'an xattr block is missing');
  assert.deepEqual(verdicts(b, [...blocks, blocks[0]]), [false, false], 'an xattr block is doubled');
  assert.equal(man(MANIFEST_SCRIPT, a, blocks).digest, v2a.digest, 'stable: the same tree twice, the same digest');
  writeFileSync(join(b, 'extra'), ''); utimesSync(join(b, 'extra'), T, T); utimesSync(b, T, T);
  assert.deepEqual(verdicts(b, blocks), [false, false], 'an extra entry');
  rmSync(join(b, 'extra')); utimesSync(b, T, T);
  assert.deepEqual(verdicts(b, blocks), [true, true], 'back to equal');
  rmSync(join(b, 'kv/hard')); writeFileSync(join(b, 'kv/hard'), 'rdb'); for (const p of ['kv/hard', 'kv/dump.rdb', 'kv']) utimesSync(join(b, p), T, T);
  assert.deepEqual(verdicts(b, blocks), [false, false], 'a hardlink became a copy (same content)');
  rmSync(join(b, 'kv/hard')); linkSync(join(b, 'kv/dump.rdb'), join(b, 'kv/hard')); utimesSync(join(b, 'kv'), T, T);
  assert.deepEqual(verdicts(b, blocks), [true, true], 'linked again: equal');
  rmSync(join(b, 'x y/ü.txt')); utimesSync(join(b, 'x y'), T, T);
  assert.deepEqual(verdicts(b, blocks), [false, false], 'a missing entry');
  writeFileSync(join(b, 'x y/ü.txt'), 'utf8 name'); utimesSync(join(b, 'x y/ü.txt'), T, T); utimesSync(join(b, 'x y'), T, T);
  writeFileSync(join(b, 'apps/a/data/db'), 'rowz'); utimesSync(join(b, 'apps/a/data/db'), T, T);
  assert.deepEqual(verdicts(b, blocks), [false, false], 'a file\'s content differs');
  const [w1, w2] = both(b, blocks);
  assert.deepEqual({ ...w2.parts, kv: 0 }, { ...w1.parts, kv: 0 }, 'the same subtree is named');
  assert.equal(w2.parts.apps !== v2a.parts.apps && w2.parts['x y'] === v2a.parts['x y'], true, 'only apps/ differs');
  rmSync(root, { recursive: true, force: true });
});

test('D121 copy manifest: a getfattr that cannot run fails the streaming manifest (never a pass)', () => {
  const d = mkdtempSync(join(tmpdir(), 'd121-nogf-'));
  const r = spawnSync(process.execPath, ['-e', MANIFEST_SCRIPT, d, '[]'], { encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent' } });
  rmSync(d, { recursive: true, force: true });
  assert.match(JSON.parse(r.stdout.trim()).error ?? '', /^xattrs-unverifiable: getfattr is missing/);
});
