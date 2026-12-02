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

test('review F6: the helper gets HOME/USER/LOGNAME/PATH only, never AURA_INSTANCE_TOKEN or context keys', async () => {
  const { fsHelperEnv } = await import('../src/session-fs.ts');
  assert.deepEqual(Object.keys(fsHelperEnv({ HOME: '/h', USER: 'u', LOGNAME: 'u', PATH: '/bin', AURA_INSTANCE_TOKEN: 't', MY_KEY: 'k' })).sort(),
    ['HOME', 'LOGNAME', 'PATH', 'USER']);
  process.env.AURA_INSTANCE_TOKEN = 'must-not-reach-the-helper';
  try {
    const a = await withBin(fake('env', 'cat >/dev/null; if env | grep -q AURA_INSTANCE_TOKEN; then v=leaked; else v=clean; fi; printf \'{"ok":true,"value":"%s"}\\n\' "$v"'),
      () => runFs({ op: 'stat', path: '/x' }));
    assert.deepEqual(a, { ok: true, value: 'clean' });
  } finally { delete process.env.AURA_INSTANCE_TOKEN; }
});

test('review F10/F5: a session host without the launcher refuses; at most FS_MAX_IN_FLIGHT helpers run at a time', async () => {
  const { FS_MAX_IN_FLIGHT } = await import('../src/session-fs.ts');
  const ok = fake('ok', 'cat >/dev/null; echo \'{"ok":true,"value":1}\'');
  process.env.AURA_SESSION_HOST = '1';
  try {
    const r = await withBin(ok, () => runFs({ op: 'stat', path: '/x' }));
    assert.equal(r.error, 'kernel-feature', 'never as the server\'s own uid');
  } finally { delete process.env.AURA_SESSION_HOST; }
  const slow = fake('slow2', 'cat >/dev/null; sleep 1; echo \'{"ok":true,"value":1}\'');
  const all = await withBin(slow, () => Promise.all(Array.from({ length: FS_MAX_IN_FLIGHT + 2 }, () => runFs({ op: 'stat', path: '/x' }))));
  assert.equal(all.filter((a) => a.ok).length, FS_MAX_IN_FLIGHT);
  assert.equal(all.filter((a) => a.error === 'rate-limited').length, 2);
  assert.deepEqual(await withBin(ok, () => runFs({ op: 'stat', path: '/x' })), { ok: true, value: 1 }, 'the slots are free again');
});
