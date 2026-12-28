// RP35-P1 (owner decision 2026-12-21): the persistent local store catalog.
// Cold (empty) cache: the read waits for one sync. Warm: answered from the
// cache, no registry call. Restart with an old cache and the source offline:
// the last known good catalog answers at once with its freshness, and the
// revalidation keeps it. A busted source syncs again. The background sync
// runs after boot and periodically, independent of any app.
//
//   pnpm --filter @aura/core build && node --test packages/core/test/nexus-catalog-lkg.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CatalogAggregator } from '../dist/nexus/CatalogAggregator.js';
import { startNexusCatalogSync } from '../dist/nexus/singleton.js';

/** A stand-in `oras` that lists one app, counts its calls, and fails while <root>/offline exists. */
function fakeRegistry() {
  const root = mkdtempSync(join(tmpdir(), 'aura-lkg-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const manifest = JSON.stringify({ artifactType: 'application/vnd.aura.app.manifest.v1+json',
    annotations: { 'app.aura.id': 'io.a.one', 'org.opencontainers.image.title': 'One', 'org.opencontainers.image.version': '1.0.0' } });
  writeFileSync(join(root, 'one.json'), manifest);
  writeFileSync(join(bin, 'oras'), `#!/bin/sh
echo x >> "${root}/calls"
[ -f "${root}/offline" ] && { echo "dial tcp: connection refused" >&2; exit 1; }
if [ "$1 $2" = "repo ls" ]; then printf 'aura-apps/io.a.one\\n'; exit 0; fi
if [ "$1 $2" = "manifest fetch" ]; then
  case "$3" in *:latest) cat "${root}/one.json"; exit 0;; esac
fi
exit 1
`);
  chmodSync(join(bin, 'oras'), 0o755);
  const calls = () => (existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').split('\n').filter(Boolean).length : 0);
  return { root, bin, calls };
}

const SOURCES = () => ({ schema: 1, sources: [{ name: 'reg', kind: 'oci', url: 'https://reg.example', priority: 0 }] });
const agg = (root) => new CatalogAggregator({ rootDataDir: root, getSources: SOURCES });
const ids = (c) => c.apps.filter((a) => a.sourceName === 'reg').map((a) => a.id);
const cacheFile = (root) => join(root, 'nexus', 'sources', readdirSync(join(root, 'nexus', 'sources'))[0]);

async function withPath(bin, fn) {
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  try { return await fn(); } finally { process.env.PATH = old; }
}

test('cold cache: the first read waits for one sync and records when it synced', async () => {
  const r = fakeRegistry();
  await withPath(r.bin, async () => {
    const before = Date.now();
    const c = await agg(r.root).get();
    assert.deepEqual(ids(c), ['io.a.one']);
    const st = c.sources.find((s) => s.name === 'reg');
    assert.equal(st.ok, true);
    assert.ok(st.fetchedAt >= before, 'fetchedAt is the sync time');
    assert.equal(st.stale, undefined);
    assert.equal(c.stale, undefined);
    assert.equal(c.syncedAt, st.fetchedAt);
    assert.ok(r.calls() > 0, 'the empty cache synced');
  });
});

test('warm cache (a restart within the TTL): answered from disk, no registry call', async () => {
  const r = fakeRegistry();
  await withPath(r.bin, async () => {
    await agg(r.root).get();
    const n = r.calls();
    const c = await agg(r.root).get();           // a new process: no memo
    assert.deepEqual(ids(c), ['io.a.one']);
    assert.equal(c.stale, undefined);
    assert.equal(r.calls(), n, 'no network for a fresh cache');
  });
});

test('restart with an old cache while the source is offline: last known good at once, with its freshness; revalidation keeps it', async () => {
  const r = fakeRegistry();
  await withPath(r.bin, async () => {
    await agg(r.root).get();
    const file = cacheFile(r.root);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const old = Date.now() - 3 * 60 * 60 * 1000;
    writeFileSync(file, JSON.stringify({ ...doc, ts: old }));
    writeFileSync(join(r.root, 'offline'), '');

    const a = agg(r.root);
    const t0 = Date.now();
    const c = await a.get();
    assert.ok(Date.now() - t0 < 1000, 'answered from disk, not after the registry');
    assert.deepEqual(ids(c), ['io.a.one']);
    assert.equal(c.stale, true);
    assert.equal(c.syncedAt, old);
    assert.deepEqual(c.sources.map((s) => [s.name, s.fetchedAt, s.stale]), [['reg', old, true]]);

    const after = await a.sync();                // the background revalidation, offline
    const st = after.sources[0];
    assert.equal(st.ok, false);
    assert.match(st.error, /using stale cache/);
    assert.equal(st.fetchedAt, old, 'still the last good sync');
    assert.equal(st.stale, true);
    assert.deepEqual(ids(after), ['io.a.one'], 'the app stays listed while offline');
  });
});

test('offline with no cache at all: empty with the error, nothing invented', async () => {
  const r = fakeRegistry();
  writeFileSync(join(r.root, 'offline'), '');
  await withPath(r.bin, async () => {
    const c = await agg(r.root).get();
    assert.deepEqual(ids(c), []);
    assert.equal(c.sources[0].ok, false);
    assert.equal(c.sources[0].fetchedAt, undefined);
    assert.equal(c.syncedAt, undefined);
  });
});

test('a busted source (after a publish) syncs again on the next read instead of serving an empty cache', async () => {
  const r = fakeRegistry();
  await withPath(r.bin, async () => {
    const a = agg(r.root);
    await a.get();
    const n = r.calls();
    a.bustSource('reg');
    const c = await a.get();
    assert.ok(r.calls() > n, 'synced again');
    assert.deepEqual(ids(c), ['io.a.one']);
    // A restart after a bust: no last known good for that source, so the read syncs.
    a.bustSource('reg');
    const m = r.calls();
    assert.deepEqual(ids(await agg(r.root).get()), ['io.a.one']);
    assert.ok(r.calls() > m);
  });
});

test('a cache synced under another configuration of the source (login, URL) or without a fingerprint is never served', async () => {
  const r = fakeRegistry();
  await withPath(r.bin, async () => {
    await agg(r.root).get();
    const file = cacheFile(r.root);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(typeof doc.fp, 'string', 'the cache records its source configuration');
    writeFileSync(join(r.root, 'offline'), '');
    // The same name, now with a login: the old listing is not this source's last known good.
    const withLogin = () => ({ schema: 1, sources: [{ ...SOURCES().sources[0], auth: { type: 'basic', username: 'u', secret: 'NEXUS_SRC_REG_PASSWORD' } }] });
    const c = await new CatalogAggregator({ rootDataDir: r.root, getSources: withLogin }).get();
    assert.deepEqual(ids(c), [], 'not served after the configuration changed');
    assert.equal(c.sources[0].ok, false);
    // A file from before the fingerprint (no fp): not served either; the next read syncs.
    writeFileSync(file, JSON.stringify({ ts: Date.now(), entries: doc.entries }));
    assert.deepEqual(ids(await agg(r.root).get()), [], 'offline: nothing invented from an unfingerprinted file');
  });
});

test('an aggregation started before invalidate() never becomes the memo', async () => {
  const r = fakeRegistry();
  await withPath(r.bin, async () => {
    const a = agg(r.root);
    const p = a.refresh();
    a.invalidate();                               // e.g. a source got a login while it ran
    const during = a.get();                        // a read after the invalidate never joins the stale run
    const stale = await p;                        // either run may finish first: only WHOSE result is the memo counts
    assert.ok(stale, 'the stale run has a result of its own');
    assert.notEqual(a.memo, stale, 'the stale result is not the memo');
    const fresh = await during;
    assert.notEqual(fresh, stale, 'the read after the invalidate did not join the stale run');
    assert.equal(a.memo, fresh, 'the read after the invalidate set its own memo');
    assert.ok(a.memoAt > 0);
  });
});

test('startNexusCatalogSync: once after the delay, then periodically; stop ends it; AURA_NEXUS_SYNC=off disables it', async () => {
  let n = 0;
  const stop = startNexusCatalogSync({ delayMs: 10, intervalMs: 40, sync: async () => { n++; } });
  await new Promise((res) => setTimeout(res, 150));
  stop();
  assert.ok(n >= 3, `startup + periodic syncs ran (${n})`);
  const at = n;
  await new Promise((res) => setTimeout(res, 80));
  assert.equal(n, at, 'stopped');

  let failed = 0;
  const stop2 = startNexusCatalogSync({ delayMs: 5, intervalMs: 0, sync: async () => { failed++; throw new Error('registry down'); } });
  await new Promise((res) => setTimeout(res, 40));
  stop2();
  assert.equal(failed, 1, 'a failing sync is contained; no periodic sync with interval 0');

  const prev = process.env.AURA_NEXUS_SYNC;
  process.env.AURA_NEXUS_SYNC = 'off';
  try {
    let m = 0;
    const stop3 = startNexusCatalogSync({ delayMs: 5, intervalMs: 10, sync: async () => { m++; } });
    await new Promise((res) => setTimeout(res, 40));
    stop3();
    assert.equal(m, 0);
  } finally {
    if (prev === undefined) delete process.env.AURA_NEXUS_SYNC; else process.env.AURA_NEXUS_SYNC = prev;
  }
});
