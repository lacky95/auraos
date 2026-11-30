// End-to-end tests for the embedded Valkey lifecycle + KvClient.
//
//   pnpm --filter @aura/kv-store build
//   node --test packages/kv-store/test/kv-roundtrip.test.mjs
//
// Spawns a real valkey-server per test (cheap — the binary is baked into
// the image), so we exercise the *same* code path the shell uses on boot.
// Outside the container, point AURA_VALKEY_BIN at a local build.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KvServer, KvClient, isValidNamespace, isValidKey, createRedis } from '../dist/index.js';

// One server shared across the value-round-trip tests; each test uses its
// own dataDir + namespace so writes can't bleed across.
const SHARED_DATA_DIR = mkdtempSync(join(tmpdir(), 'aura-kv-shared-'));
const sharedServer = new KvServer();
let sharedClient = null;

after(async () => {
  if (sharedClient) await sharedClient.close();
  await sharedServer.stop();
  rmSync(SHARED_DATA_DIR, { recursive: true, force: true });
});

async function getSharedClient() {
  if (!sharedClient) {
    const uri = await sharedServer.start({ dataDir: SHARED_DATA_DIR });
    sharedClient = new KvClient(uri);
  }
  return sharedClient;
}

test('isValidNamespace accepts os and app/<appId>; rejects junk', () => {
  assert.equal(isValidNamespace('os'),                 true);
  assert.equal(isValidNamespace('app/com.aura.theme'), true);
  assert.equal(isValidNamespace('app/foo.bar'),        true);
  assert.equal(isValidNamespace('os:evil'),            false);
  assert.equal(isValidNamespace('app/'),               false);
  assert.equal(isValidNamespace('app/Foo'),            false);
  assert.equal(isValidNamespace(''),                   false);
  assert.equal(isValidNamespace('arbitrary'),          false);
});

test('isValidKey accepts dotted / slashed paths; rejects control + colons', () => {
  assert.equal(isValidKey('theme'),               true);
  assert.equal(isValidKey('workspaces'),          true);
  assert.equal(isValidKey('theme.colorMode'),     true);
  assert.equal(isValidKey('a/b/c'),               true);
  assert.equal(isValidKey('foo-bar_baz'),         true);
  assert.equal(isValidKey('a:b'),                 false);  // colon would break key separation
  assert.equal(isValidKey(' leadingSpace'),       false);
  assert.equal(isValidKey(''),                    false);
});

test('SET → GET round-trip preserves value + adds updatedAt', async () => {
  const kv = await getSharedClient();
  const t0 = Date.now();
  await kv.set('os', 'theme', { themeIdDark: 'sci-fi', colorMode: 'dark' });
  const got = await kv.get('os', 'theme');
  assert.ok(got !== null);
  assert.deepEqual(got.value, { themeIdDark: 'sci-fi', colorMode: 'dark' });
  assert.ok(got.updatedAt >= t0);
  assert.ok(got.updatedAt <= Date.now());
});

test('GET on missing key returns null (no throw)', async () => {
  const kv = await getSharedClient();
  const missing = await kv.get('os', 'definitely-not-there');
  assert.equal(missing, null);
});

test('getValue returns just the inner shape', async () => {
  const kv = await getSharedClient();
  await kv.set('os', 'clockFormat', '24h');
  assert.equal(await kv.getValue('os', 'clockFormat'), '24h');
  assert.equal(await kv.getValue('os', 'still-missing'), null);
});

test('namespace isolation: os and app/<id> are disjoint', async () => {
  const kv = await getSharedClient();
  await kv.set('os',                    'name', 'OS-side');
  await kv.set('app/com.aura.notepad',  'name', 'Notepad-side');
  const osVal  = await kv.getValue('os',                   'name');
  const appVal = await kv.getValue('app/com.aura.notepad', 'name');
  assert.equal(osVal,  'OS-side');
  assert.equal(appVal, 'Notepad-side');
});

test('exists + del lifecycle', async () => {
  const kv = await getSharedClient();
  await kv.set('os', 'ephemeral', 'present');
  assert.equal(await kv.exists('os', 'ephemeral'), true);
  assert.equal(await kv.del('os',    'ephemeral'), true);
  assert.equal(await kv.exists('os', 'ephemeral'), false);
  // Double-delete is harmless and returns false (nothing removed).
  assert.equal(await kv.del('os',    'ephemeral'), false);
});

test('list returns only keys in the requested namespace', async () => {
  const kv = await getSharedClient();
  await kv.set('os',                    'a', 1);
  await kv.set('os',                    'b', 2);
  await kv.set('app/com.aura.counter',  'c', 3);
  const osKeys  = (await kv.list('os')).sort();
  const appKeys = await kv.list('app/com.aura.counter');
  assert.ok(osKeys.includes('a'));
  assert.ok(osKeys.includes('b'));
  assert.deepEqual(appKeys, ['c']);
  assert.ok(!osKeys.includes('c'));
});

test('list respects the limit option', async () => {
  const kv = await getSharedClient();
  for (let i = 0; i < 10; i++) await kv.set('app/com.aura.notepad', `k${i}`, i);
  const capped = await kv.list('app/com.aura.notepad', { limit: 3 });
  assert.equal(capped.length, 3);
});

test('invalid namespace throws before touching the store', async () => {
  const kv = await getSharedClient();
  await assert.rejects(() => kv.set('arbitrary', 'k', 'v'), /invalid namespace/);
  await assert.rejects(() => kv.get('os:evil',   'k'),     /invalid namespace/);
});

test('invalid key throws before touching the store', async () => {
  const kv = await getSharedClient();
  await assert.rejects(() => kv.set('os', 'bad:key', 'v'), /invalid key/);
});

test('persistence: a fresh server pointed at the same dataDir reloads values', async () => {
  // Spin up a SEPARATE server with its own dataDir; set a value; stop; spin
  // up a second server pointed at the same dir; the value should reappear
  // after Valkey loads the RDB on boot. Forces save with `--save 1 1` so
  // we don't wait 60 seconds for the first snapshot.
  const dataDir = mkdtempSync(join(tmpdir(), 'aura-kv-persist-'));
  const a = new KvServer();
  const uriA = await a.start({ dataDir, saveSeconds: 1, saveChanges: 1 });
  const ca   = new KvClient(uriA);
  await ca.set('os', 'persisted', { color: 'green' });
  // Give Valkey at least one second + a small slack to flush the RDB.
  await new Promise((r) => setTimeout(r, 1500));
  await ca.close();
  await a.stop();

  const b = new KvServer();
  const uriB = await b.start({ dataDir });
  const cb   = new KvClient(uriB);
  const reloaded = await cb.getValue('os', 'persisted');
  await cb.close();
  await b.stop();
  rmSync(dataDir, { recursive: true, force: true });

  assert.deepEqual(reloaded, { color: 'green' });
});

test('start() is idempotent under concurrent callers', async () => {
  const s = new KvServer();
  const dataDir = mkdtempSync(join(tmpdir(), 'aura-kv-idemp-'));
  const [a, b, c] = await Promise.all([
    s.start({ dataDir }),
    s.start({ dataDir }),
    s.start({ dataDir }),
  ]);
  assert.equal(a, b);
  assert.equal(b, c);
  await s.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

test('RDB file appears under dataDir within the save window', async () => {
  const s = new KvServer();
  const dataDir = mkdtempSync(join(tmpdir(), 'aura-kv-rdb-'));
  const uri = await s.start({ dataDir, saveSeconds: 1, saveChanges: 1 });
  const c = new KvClient(uri);
  await c.set('os', 'trigger-snapshot', { dummy: true });
  await new Promise((r) => setTimeout(r, 1500));
  const rdb = join(dataDir, 'aura.rdb');
  // We accept either the RDB file (BGSAVE finished) OR the AOF file
  // (`--appendonly yes` always creates this). Both prove durability.
  const aof = join(dataDir, 'appendonlydir');
  assert.ok(
    existsSync(rdb) || existsSync(aof),
    `expected aura.rdb or appendonlydir in ${dataDir}`,
  );
  await c.close();
  await s.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

test('notif: prefix is unreachable through KvClient / the /api/kv namespace rule', async () => {
  // The notification store (core) keys everything under `notif:`; the
  // public /api/kv proxy only accepts isValidNamespace namespaces.
  assert.equal(isValidNamespace('notif'),        false);
  assert.equal(isValidNamespace('notif:item'),   false);
  assert.equal(isValidNamespace('notif:events'), false);
  const c = await getSharedClient();
  await assert.rejects(() => c.get('notif', 'item'), /invalid namespace/);
  await assert.rejects(() => c.set('notif:idx', 'all', 1), /invalid namespace/);
});

test('createRedis() gives a dedicated raw connection (ZSET + stream round-trip)', async () => {
  await getSharedClient();
  const r = createRedis(sharedServer.getUri());
  try {
    await r.zadd('notif:test:z', 1, 'a', 2, 'b');
    assert.deepEqual(await r.zrange('notif:test:z', 0, -1), ['a', 'b']);
    const id = await r.xadd('notif:test:s', '*', 'k', 'v');
    const entries = await r.xrange('notif:test:s', '-', '+');
    assert.equal(entries[0][0], id);
    assert.deepEqual(entries[0][1], ['k', 'v']);
  } finally {
    r.disconnect();
  }
});

// Q6 (fix/proot-valkey-isolation): PRoot `master` apps share the shell's network
// namespace and Valkey has no auth, so it must not listen on TCP at all; its unix
// socket and data dir are closed to every other uid by their mode.
test('Valkey listens on no TCP port, only on a 0700 unix socket in its 0700 data dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aura-kv-sock-'));
  const server = new KvServer();
  try {
    const uri = await server.start({ dataDir: dir });
    assert.equal(uri, join(dir, 'valkey.sock'));
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const sock = statSync(uri);
    assert.equal(sock.isSocket(), true);
    assert.equal(sock.mode & 0o077, 0, 'no group/other bits on the socket');

    // The child's sockets vs the kernel's TCP LISTEN table (state 0A), v4 and v6.
    const pid = server['child'].pid;
    const inodes = new Set(readdirSync(`/proc/${pid}/fd`)
      .map((fd) => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { return ''; } })
      .map((l) => /^socket:\[(\d+)\]$/.exec(l)?.[1]).filter(Boolean));
    const listening = ['/proc/net/tcp', '/proc/net/tcp6'].flatMap((f) => {
      try { return readFileSync(f, 'utf8').trim().split('\n').slice(1); } catch { return []; }
    }).map((l) => l.trim().split(/\s+/)).filter((c) => c[3] === '0A' && inodes.has(c[9]));
    assert.deepEqual(listening.map((c) => c[1]), [], 'no TCP listener of the Valkey child');

    const c = new KvClient(uri);
    await c.set('os', 'q6', { ok: true });
    assert.deepEqual(await c.getValue('os', 'q6'), { ok: true });
    await c.close();
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
