// D-A (owner decision 2026-12-23, option (a)): deny overrides last-known-good.
// A source the current D94 infra policy refuses (the built-in public store index
// under infra-public-fallback=deny with an infrastructure config rendered) lists
// nothing from ANY catalog path: fresh fetch, disk cache within the TTL, the
// stale fallback, the last known good catalog after a restart, or an in-memory
// aggregate taken while it was allowed. Allowed sources are unchanged, and a
// source allowed again lists its entries.
//
//   pnpm --filter @aura/core build && node --test packages/core/test/nexus-catalog-deny.test.mjs
// @security-test infra-public-fallback
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CatalogAggregator, catalogSourceRefusals, sourceFingerprint } from '../dist/nexus/CatalogAggregator.js';
import { OFFICIAL_INDEX_URL } from '../dist/nexus/SourcesConfig.js';

const OFFICIAL = { name: 'official', kind: 'git-index', url: OFFICIAL_INDEX_URL, priority: 0 };
// An allowed, network-free source that lists the same id (shadowed by the official one while allowed) and one of its own.
const LOCAL = (id) => ({ name: 'local', kind: 'git-app', url: 'https://git.example/local.git', priority: 10,
  appMeta: { id, name: `Local ${id}`, description: 'local', version: '2.0.0' } });
const OTHER_INDEX = { name: 'mirror', kind: 'git-index', url: 'https://mirror.example/index.yaml', priority: 5 };

const INDEX_YAML = 'schema: 1\napps:\n  - id: io.a.one\n    name: One\n    description: from the public index\nfeatured: [io.a.one]\n';

/** A switchable policy + a counting fetch stub (no network in these tests). */
function world({ configured = true } = {}) {
  const state = { fallback: 'allow', reads: 0, fetches: 0, fetchGate: null };
  const policy = {
    configured: () => configured,
    readPolicy: async () => { state.reads++; return { publicFallback: state.fallback }; },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    state.fetches++;
    if (state.fetchGate) await state.fetchGate;
    if (String(url) === OFFICIAL_INDEX_URL) return new Response(INDEX_YAML, { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const restore = () => { globalThis.fetch = realFetch; };
  return { state, policy, restore };
}

function dataRoot() { return mkdtempSync(join(tmpdir(), 'aura-deny-')); }

/** Plant the official source's cache as a sync that happened `ageMs` ago (the fingerprint of that source configuration). */
function plantOfficialCache(root, ageMs) {
  const dir = join(root, 'nexus', 'sources');
  mkdirSync(dir, { recursive: true });
  const entries = [{ id: 'io.a.one', name: 'One', sourceName: 'official', sourceKind: 'git-index' }];
  writeFileSync(join(dir, 'official.json'), JSON.stringify({ ts: Date.now() - ageMs, fp: sourceFingerprint(OFFICIAL), entries }));
}

const fromOfficial = (c) => c.apps.filter((a) => a.sourceName === 'official').map((a) => a.id);
const officialStatus = (c) => c.sources.find((s) => s.name === 'official');

async function withWorld(opts, fn) {
  const w = world(opts);
  try { return await fn(w); } finally { w.restore(); }
}

const agg = (root, w, sources) => new CatalogAggregator({ rootDataDir: root, getSources: () => ({ schema: 1, sources }), policy: w.policy });

function assertRefused(c, label) {
  assert.deepEqual(fromOfficial(c), [], `${label}: no entry of the refused source`);
  const st = officialStatus(c);
  assert.equal(st.ok, false, `${label}: status not ok`);
  assert.equal(st.apps, 0, `${label}: 0 apps`);
  assert.match(st.error, /public endpoint and infra-public-fallback is deny/, `${label}: names the policy`);
  assert.doesNotMatch(st.error, /stale cache/, `${label}: never the stale fallback`);
  assert.equal(st.fetchedAt, undefined, `${label}: no sync time`);
  assert.equal(st.stale, undefined, `${label}: not served as stale`);
  assert.ok(!c.featured.includes('io.a.one') || c.apps.some((a) => a.id === 'io.a.one' && a.sourceName !== 'official'), `${label}: featured only for listed entries`);
}

// ─── the one rule ─────────────────────────────────────────────────────────

test('catalogSourceRefusals: refuses only the public store index, only under deny with a rendered config; fails closed', async () => {
  const sources = [OFFICIAL, OTHER_INDEX, LOCAL('io.l.x'), { name: 'reg', kind: 'oci', url: 'https://reg.example', priority: 3 }];
  let reads = 0;
  const deny = async () => { reads++; return { publicFallback: 'deny' }; };
  const allow = async () => { reads++; return { publicFallback: 'allow' }; };

  const r1 = await catalogSourceRefusals(sources, { configured: () => true, readPolicy: deny });
  assert.deepEqual([...r1.keys()], ['official']);
  assert.match(r1.get('official'), /the default Nexus store index: nexus\.aura\.lakner\.io is a public endpoint/);

  assert.equal((await catalogSourceRefusals(sources, { configured: () => true, readPolicy: allow })).size, 0, 'allow: nothing refused');

  reads = 0;
  assert.equal((await catalogSourceRefusals(sources, { configured: () => false, readPolicy: deny })).size, 0, 'no infra config: the switch governs nothing');
  assert.equal(reads, 0, 'the policy is not read when no source is governed');
  assert.equal((await catalogSourceRefusals([OTHER_INDEX, LOCAL('io.l.x')], { configured: () => true, readPolicy: deny })).size, 0, 'other sources are never refused');
  assert.equal(reads, 0);

  const unreadable = await catalogSourceRefusals(sources, { configured: () => true, readPolicy: async () => { throw new Error('valkey down'); } });
  assert.deepEqual([...unreadable.keys()], ['official'], 'an unreadable policy refuses (fail closed)');
  const unknownConfig = await catalogSourceRefusals(sources, { configured: () => { throw new Error('eio'); }, readPolicy: deny });
  assert.deepEqual([...unknownConfig.keys()], ['official'], 'an unreadable config state counts as configured (fail closed)');
});

// ─── every read path ─────────────────────────────────────────────────────

test('deny: a cache within the TTL is not served, the source is not fetched; allowed sources unchanged', async () => {
  await withWorld({}, async (w) => {
    const root = dataRoot();
    plantOfficialCache(root, 1000);                          // fresh: the TTL-hit path
    w.state.fallback = 'deny';
    const a = agg(root, w, [OFFICIAL, LOCAL('io.l.own')]);
    const c = await a.get();
    assertRefused(c, 'get, TTL-fresh cache');
    assert.deepEqual(c.apps.filter((x) => x.sourceName === 'local').map((x) => x.id), ['io.l.own'], 'the allowed source still lists');
    assert.equal(officialStatus(c).ok, false);
    assert.equal(c.sources.find((s) => s.name === 'local').ok, true);
    assert.equal(w.state.fetches, 0, 'the refused source is not fetched');
    assert.equal(await a.lookup('io.a.one'), null, 'lookup');
    assert.equal(await a.lookupIn('io.a.one', 'official'), null, 'lookupIn');
    assert.deepEqual((await a.search('one')).filter((x) => x.sourceName === 'official'), [], 'search');
    assert.deepEqual(await a.featured(), [], 'featured');
    assertRefused(await a.refresh(), 'refresh');
    assertRefused(await a.sync(), 'sync');
    assert.equal(w.state.fetches, 0);
  });
});

test('deny: an old cache is not the stale fallback (the refused fetch never degrades to it)', async () => {
  await withWorld({}, async (w) => {
    const root = dataRoot();
    plantOfficialCache(root, 3 * 60 * 60 * 1000);
    const a = agg(root, w, [OFFICIAL]);
    w.state.fallback = 'deny';                                 // the cache is older than the TTL: before D-A the refusal fell back to it
    const c = await a.refresh();
    assertRefused(c, 'refresh with an old cache');
    const s = await a.sync();
    assertRefused(s, 'background sync with an old cache');
  });
});

test('deny: after a restart the last known good catalog does not carry the refused source, and answers at once', async () => {
  await withWorld({}, async (w) => {
    const root = dataRoot();
    plantOfficialCache(root, 3 * 60 * 60 * 1000);
    w.state.fallback = 'deny';
    w.state.fetchGate = new Promise(() => {});              // any network call would hang this read
    const t0 = Date.now();
    // Only the refused source configured: lastKnownGood() itself answers (a source without a cache would make it
    // return null and the read wait for an aggregation instead), so this case exercises the restart path's refusal.
    const a = agg(root, w, [OFFICIAL]);                        // a new process: no memo
    const c = await a.get();
    assert.ok(Date.now() - t0 < 1000, 'answered without waiting for a sync');
    assertRefused(c, 'restart');
    assert.deepEqual(c.apps, []);
    assert.equal(w.state.fetches, 0);
  });
});

test('policy flip allowed -> denied -> allowed: the memo never outlives the policy; a shadowed allowed entry takes over', async () => {
  await withWorld({}, async (w) => {
    const root = dataRoot();
    plantOfficialCache(root, 1000);
    const a = agg(root, w, [OFFICIAL, LOCAL('io.a.one')]);

    const allowed = await a.get();
    assert.deepEqual(fromOfficial(allowed), ['io.a.one'], 'allowed: the official entry wins');
    assert.equal(allowed.apps.find((x) => x.id === 'io.a.one').sourceName, 'official');
    assert.equal((await a.lookupIn('io.a.one', 'official'))?.sourceName, 'official');

    w.state.fallback = 'deny';                                 // the memo is still fresh (MEMO_TTL)
    const denied = await a.get();
    assertRefused(denied, 'memo after the flip');
    const one = denied.apps.find((x) => x.id === 'io.a.one');
    assert.equal(one?.sourceName, 'local', 'the lower-priority allowed source now provides the id');
    assert.equal(await a.lookupIn('io.a.one', 'official'), null, 'lookupIn reads the policy view');
    assert.equal((await a.lookup('io.a.one'))?.sourceName, 'local');
    assertRefused(await a.get(), 'second read after the flip');

    w.state.fallback = 'allow';
    let again = await a.get();
    for (let i = 0; i < 20 && fromOfficial(again).length === 0; i++) {
      await new Promise((res) => setTimeout(res, 10));
      again = await a.get();
    }
    assert.deepEqual(fromOfficial(again), ['io.a.one'], 'allowed again: listed (the cache was kept)');
    assert.equal(again.apps.find((x) => x.id === 'io.a.one').sourceName, 'official');
    assert.equal(officialStatus(again).ok, true);
  });
});

test('an aggregation started while allowed and finished after the deny is not served', async () => {
  await withWorld({}, async (w) => {
    const root = dataRoot();                                   // no cache: the refresh fetches
    let release;
    w.state.fetchGate = new Promise((res) => { release = res; });
    const a = agg(root, w, [OFFICIAL, LOCAL('io.l.own')]);
    const p = a.refresh();
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(w.state.fetches, 1, 'the fetch is in flight under allow');
    w.state.fallback = 'deny';
    release();
    assertRefused(await p, 'in-flight refresh');
    assertRefused(await a.get(), 'the next read');
  });
});

test('allowed: unchanged (TTL hit, no fetch, entries listed) and the policy is not read without an infra config', async () => {
  await withWorld({ configured: false }, async (w) => {
    const root = dataRoot();
    plantOfficialCache(root, 1000);
    w.state.fallback = 'deny';                                 // no rendered config: the switch governs nothing
    const c = await agg(root, w, [OFFICIAL, LOCAL('io.l.own')]).get();
    assert.deepEqual(fromOfficial(c), ['io.a.one']);
    assert.equal(officialStatus(c).ok, true);
    assert.equal(w.state.fetches, 0);
    assert.equal(w.state.reads, 0);
  });
  await withWorld({}, async (w) => {
    const root = dataRoot();
    plantOfficialCache(root, 1000);
    const c = await agg(root, w, [OFFICIAL]).get();            // configured + allow
    assert.deepEqual(fromOfficial(c), ['io.a.one']);
    assert.equal(officialStatus(c).ok, true);
    assert.equal(w.state.fetches, 0, 'served from the fresh cache as before');
    // and a fetch under allow still works and writes the cache
    const r = await agg(root, w, [OFFICIAL]).refresh();
    assert.deepEqual(fromOfficial(r), ['io.a.one']);
    assert.equal(w.state.fetches, 1);
  });
});
