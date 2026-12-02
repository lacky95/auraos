// D115 Stage A: the Terminal's side of the filesystem API (src/session-fs.ts):
// one aura-fs run per op, its answer passed on as data; anything malformed,
// a non-zero exit, a timeout or a missing helper is a closed error, never the
// helper's raw output. The helper itself: packages/core/test/terminal-fs-helper.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

delete process.env.AURA_TERM_LAUNCH;
const { runFs } = await import('../src/session-fs.ts');

const dir = mkdtempSync(join(tmpdir(), 'term-fs-'));
function fake(name, body) {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}
async function withBin(bin, fn) {
  const old = process.env.AURA_FS_BIN;
  process.env.AURA_FS_BIN = bin;
  try { return await fn(); } finally { if (old === undefined) delete process.env.AURA_FS_BIN; else process.env.AURA_FS_BIN = old; }
}

test('the request goes in on stdin; a well-formed answer comes back as data', async () => {
  const bin = fake('echo', 'read line; printf \'{"ok":true,"value":{"got":%s}}\\n\' "$line"');
  const a = await withBin(bin, () => runFs({ op: 'stat', path: '/x' }));
  assert.deepEqual(a, { ok: true, value: { got: { op: 'stat', path: '/x' } } });
  const e = await withBin(fake('err', 'cat >/dev/null; echo \'{"ok":false,"error":"not-found","message":"m"}\''), () => runFs({ op: 'stat', path: '/x' }));
  assert.deepEqual(e, { ok: false, error: 'not-found', message: 'm' });
});

test('garbage, a non-zero exit, a timeout or no helper are closed errors without the raw text', async () => {
  const g = await withBin(fake('garbage', 'cat >/dev/null; echo "secret-ish raw text"'), () => runFs({ op: 'stat', path: '/x' }));
  assert.equal(g.error, 'helper-failed'); assert.ok(!JSON.stringify(g).includes('secret-ish'));
  const x = await withBin(fake('exit', 'cat >/dev/null; echo \'{"ok":true,"value":1}\'; exit 3'), () => runFs({ op: 'stat', path: '/x' }));
  assert.equal(x.error, 'helper-failed');
  const t = await withBin(fake('slow', 'sleep 5'), () => runFs({ op: 'stat', path: '/x' }, { timeoutMs: 200 }));
  assert.equal(t.error, 'timeout');
  const m = await withBin(join(dir, 'missing'), () => runFs({ op: 'stat', path: '/x' }));
  assert.equal(m.error, 'kernel-feature');
});
