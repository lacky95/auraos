// The Interface Registry contract suite (Phase 8 C, D97 A4; plan §3.5 and §5,
// interface-registry-review.md R1/R7), run over fakes only.
//
// Two groups, so a read-only provider can pass the first (R1: the read
// contract `InterfaceCatalog {list, resolve, consumers, snapshot}`; the
// static-file alternative under test/contracts/alt/ comes after Stage 0
// freezes it in core/src/interfaces/types.ts):
//
//   read      what any catalog answers for a scenario, independent of how it
//             was filled: views, statuses, urls, filters, ranking, consumers,
//             custom entries, app hosts, determinism and R7's stable tie-break
//             (`id`, then `instanceId`) that never overrides the rank (trust)
//   writer    the built-in's internal writer (`reload`, `setCustom`,
//             `registerInstance`, `unregisterInstance`, `register`,
//             `unregister`, `reconcile`); skipped for a provider without one
//
//   runInterfacesContract(factory, fakes, { gaps })
//     fakes()                    fresh ports per case: { instances: Map instanceId → AppInstance
//                                  (the lifecycle's instance table), manifest(over), custom(over), instance(over) }
//     factory(ports, scenario)   { catalog, writer? } filled with
//                                  scenario = { manifests: AppManifest[], custom: CustomInterface[],
//                                               live: [{ instance, manifest }] (registration order) }
//
// Errors: `register` answers { ok: false, status: 404 | 409, error }, never a
// throw. State: none persisted (a projection of manifests, the instance table
// and the custom list); the custom list's KV key `os/interfaces` belongs to
// interfaces/custom.ts, which has no port today (see the report). Events: none.

import assert from 'node:assert/strict';
import { assertPlain, caseFactory, isolationGuard } from '../harness.mjs';

const API = 'com.example.api';
const OTHER = 'com.example.other';
const REST = { name: 'transcribe', kind: 'rest', address: '/api/transcribe' };
const EVENT = { name: 'done', kind: 'event', address: 'api:done' };
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function runInterfacesContract(factory, fakes, { gaps = {} } = {}) {
  const guard = isolationGuard('interfaces');
  const contractCase = caseFactory('interfaces', gaps);
  /** A catalog for a scenario; live instances go into the fake instance table first. */
  const build = (scenario = {}, ports = fakes()) => {
    for (const { instance } of scenario.live ?? []) ports.instances.set(instance.instanceId, instance);
    const impl = factory(ports, { manifests: [], custom: [], live: [], ...scenario });
    return { ports, ...impl };
  };
  const view = (catalog, id, filter = {}) => catalog.list(filter).find((v) => v.id === id);

  // ── read contract ─────────────────────────────────────────────────────────

  contractCase('catalog', 'catalog: a declared interface with nothing running is listed; a path kind as a dialable app alias', () => {
    const p = fakes();
    const { catalog } = build({ manifests: [p.manifest({ provides: [REST, EVENT] })] }, p);
    const ev = view(catalog, `${API}/done`);
    assert.equal(ev.status, 'catalog');
    assert.equal(ev.source, 'manifest');
    assert.equal(ev.kind, 'os/event', 'legacy kinds are canonical in views');
    assert.equal(ev.url, undefined, 'nothing dialable');
    assert.equal(ev.instanceId, undefined);
    const rest = view(catalog, `${API}/transcribe`);
    assert.equal(rest.scope, 'app');
    assert.equal(rest.status, 'catalog');
    assert.equal(rest.url, `/api/proxy/${API}/api/transcribe`, 'the bare-appId proxy cold-starts an instance');
  });

  contractCase('live', 'live: a running instance serves its declarations; one view per id, the alias carries the instance', () => {
    const p = fakes();
    const m = p.manifest({ provides: [REST, EVENT] });
    const inst = p.instance({ instanceId: `${API}-1` });
    const { catalog } = build({ manifests: [m], live: [{ instance: inst, manifest: m }] }, p);
    const all = catalog.list();
    assert.equal(new Set(all.map((v) => v.id)).size, all.length, 'ids are unique');
    const ev = view(catalog, `${API}/done`);
    assert.deepEqual([ev.status, ev.instanceId, ev.state], ['live', `${API}-1`, 'resumed']);
    assert.equal(ev.url, `/api/apps/events?topics=${encodeURIComponent('api:done')}`);
    const rest = view(catalog, `${API}/transcribe`);
    assert.deepEqual([rest.scope, rest.status, rest.instanceId], ['app', 'live', `${API}-1`]);
  });

  contractCase('down', 'down: an instance without a port (or dying) holds its entry but is not dialable', () => {
    const p = fakes();
    const m = p.manifest({ provides: [EVENT] });
    const { catalog } = build({ manifests: [m], live: [{ instance: p.instance({ port: null, state: 'starting' }), manifest: m }] }, p);
    const ev = view(catalog, `${API}/done`);
    assert.equal(ev.status, 'down');
    assert.equal(ev.url, undefined);
    assert.equal(ev.instanceId, API);
  });

  contractCase('shape', 'views and consumer reports are plain data: id `<appId>/<name>`, this system\'s id, no live objects', () => {
    const p = fakes();
    const m = p.manifest({ provides: [REST, EVENT], consumes: [{ name: 'done', kind: 'event' }] });
    const { catalog } = build({ manifests: [m], live: [{ instance: p.instance(), manifest: m }], custom: [p.custom()] }, p);
    const snap = catalog.snapshot();
    assertPlain(snap, 'the snapshot');
    const systems = new Set();
    for (const v of snap.interfaces) {
      assert.equal(v.id, `${v.appId}/${v.name}`);
      for (const k of ['appId', 'name', 'kind', 'version', 'address', 'source', 'status']) assert.equal(typeof v[k], 'string', `${v.id}.${k}`);
      systems.add(v.systemId);
    }
    assert.equal(systems.size, 1, 'one system provides everything (alpha)');
    assert.equal(typeof [...systems][0], 'string');
  });

  contractCase('filters', 'list filters: kind (legacy names too), appId, name, live', () => {
    const p = fakes();
    const a = p.manifest({ provides: [REST, EVENT] });
    const b = p.manifest({ id: OTHER, provides: [{ ...EVENT, name: 'other-done' }] });
    const { catalog } = build({ manifests: [a, b], live: [{ instance: p.instance(), manifest: a }] }, p);
    assert.deepEqual(catalog.list({ kind: 'event' }).map((v) => v.id).sort(), [`${API}/done`, `${OTHER}/other-done`]);
    assert.deepEqual(catalog.list({ kind: 'os/event' }).map((v) => v.id).sort(), [`${API}/done`, `${OTHER}/other-done`]);
    assert.deepEqual(catalog.list({ appId: OTHER }).map((v) => v.id), [`${OTHER}/other-done`]);
    assert.deepEqual(catalog.list({ name: 'transcribe' }).map((v) => v.id), [`${API}/transcribe`]);
    assert.deepEqual(catalog.list({ live: true }).map((v) => v.id).sort(), [`${API}/done`, `${API}/transcribe`]);
    assert.deepEqual(catalog.list({ appId: 'com.example.none' }), []);
  });

  contractCase('resolve', 'resolve: resumed beats other live, live beats the alias, the alias beats down and catalog; refs by string or object; null when nothing', () => {
    const p = fakes();
    const m = p.manifest({ provides: [EVENT, REST] });
    const { catalog } = build({
      manifests: [m],
      live: [
        { instance: p.instance({ instanceId: `${API}-a`, state: 'starting' }), manifest: m },
        { instance: p.instance({ instanceId: `${API}-b`, state: 'resumed' }), manifest: m },
      ],
    }, p);
    assert.equal(catalog.resolve(`${API}/done`).instanceId, `${API}-b`, 'resumed first');
    assert.equal(catalog.resolve('done').instanceId, `${API}-b`, 'a bare name');
    assert.equal(catalog.resolve({ name: 'done', kind: 'event' }).instanceId, `${API}-b`, 'an object ref, legacy kind');
    assert.equal(catalog.resolve({ name: 'done', version: '2' }), null, 'version is an exact match');
    assert.equal(catalog.resolve({ name: 'done', version: '1' }).id, `${API}/done`);
    assert.equal(catalog.resolve('nothing-here'), null);
    assert.equal(catalog.resolve(`${OTHER}/done`), null);
    const p2 = fakes();
    const m2 = p2.manifest({ provides: [REST] });
    const { catalog: c2 } = build({ manifests: [m2], live: [{ instance: p2.instance({ port: null }), manifest: m2 }] }, p2);
    const r = c2.resolve('transcribe');
    assert.equal(r.scope, 'app', 'the always-dialable alias beats a down instance');
  });

  contractCase('consumers', 'consumers: live, installed or unmet per declared need, matches best-first; filtered by app', () => {
    const p = fakes();
    const provider = p.manifest({ provides: [EVENT, { ...REST, name: 'idle' }] });
    const consumer = p.manifest({
      id: 'com.example.client',
      consumes: [{ name: 'done', kind: 'event' }, { name: 'idle', kind: 'rest' }, { name: 'missing', kind: 'mcp' }, { name: 'done', kind: 'event', appId: OTHER }],
    });
    const { catalog } = build({ manifests: [provider, consumer], live: [{ instance: p.instance({ port: null }), manifest: p.manifest({ provides: [EVENT] }) }] }, p);
    const rep = catalog.consumers();
    assert.deepEqual(rep.map((c) => [c.need.name, c.need.appId ?? null, c.status]),
      [['done', null, 'installed'], ['idle', null, 'installed'], ['missing', null, 'unmet'], ['done', OTHER, 'unmet']]);
    assert.deepEqual(rep[0].matches, [`${API}/done`]);
    assert.deepEqual(rep[2].matches, []);
    assert.deepEqual(catalog.consumers({ appId: 'com.example.client' }).length, 4);
    assert.deepEqual(catalog.consumers({ appId: API }), []);
    const p2 = fakes();
    const live = p2.manifest({ provides: [EVENT] });
    const { catalog: c2 } = build({ manifests: [live, consumer], live: [{ instance: p2.instance(), manifest: live }] }, p2);
    assert.equal(c2.consumers()[0].status, 'live');
  });

  contractCase('snapshot', 'snapshot: exactly list() and consumers() in one call', () => {
    const p = fakes();
    const m = p.manifest({ provides: [EVENT], consumes: [{ name: 'done', kind: 'event' }] });
    const { catalog } = build({ manifests: [m], live: [{ instance: p.instance(), manifest: m }] }, p);
    assert.deepEqual(catalog.snapshot(), { interfaces: catalog.list(), consumers: catalog.consumers() });
  });

  contractCase('custom', 'custom entries: under the `custom` namespace, external, dialed at their own address, never an app\'s id', () => {
    const p = fakes();
    const m = p.manifest({ provides: [{ name: 'remote-mcp', kind: 'mcp', address: '/mcp' }] });
    const c = p.custom({ name: 'remote-mcp' });
    const { catalog } = build({ manifests: [m], custom: [c] }, p);
    const v = view(catalog, 'custom/remote-mcp');
    assert.deepEqual([v.appId, v.source, v.status, v.url], ['custom', 'custom', 'external', c.address]);
    assert.equal(view(catalog, `${API}/remote-mcp`).source, 'manifest', 'the app\'s own entry is untouched');
  });

  contractCase('hosts', 'app hosts: one app-scoped `http/host` entry per declared host, dialed through the shell\'s redirect', () => {
    const p = fakes();
    const { catalog } = build({ manifests: [p.manifest({ hosts: [{ name: 'web', description: 'The site' }] })] }, p);
    const v = view(catalog, `${API}/web`);
    assert.deepEqual([v.kind, v.scope, v.status, v.url, v.description], ['http/host', 'app', 'catalog', `/api/apps/${API}/hosts/web`, 'The site']);
  });

  contractCase('pool-preview', 'a warm-pool or preview instance never claims an address', () => {
    const p = fakes();
    const m = p.manifest({ provides: [EVENT] });
    const { catalog } = build({ manifests: [m], live: [
      { instance: p.instance({ instanceId: `${API}-pool`, inPool: true }), manifest: m },
      { instance: p.instance({ instanceId: `${API}-pre`, preview: true }), manifest: m },
    ] }, p);
    const ev = view(catalog, `${API}/done`);
    assert.equal(ev.status, 'catalog');
    assert.equal(ev.instanceId, undefined);
  });

  contractCase('live-lookup', 'liveness is read from the instance table on every read (a state change counts without re-registering)', () => {
    const p = fakes();
    const m = p.manifest({ provides: [EVENT] });
    const inst = p.instance();
    const { catalog, ports } = build({ manifests: [m], live: [{ instance: inst, manifest: m }] }, p);
    assert.equal(view(catalog, `${API}/done`).status, 'live');
    ports.instances.set(API, { ...inst, state: 'error' });
    assert.equal(view(catalog, `${API}/done`).status, 'down');
    ports.instances.set(API, { ...inst, state: 'resumed' });
    assert.equal(view(catalog, `${API}/done`).status, 'live');
  });

  contractCase('deterministic', 'deterministic: the same facts in another input order give the same views', () => {
    const run = (reverse) => {
      const p = fakes();
      const a = p.manifest({ provides: [REST, EVENT] });
      const b = p.manifest({ id: OTHER, provides: [{ ...EVENT, name: 'tick' }] });
      const manifests = reverse ? [b, a] : [a, b];
      return build({ manifests, custom: [p.custom()], live: [{ instance: p.instance(), manifest: a }] }, p).catalog.list().sort(byId);
    };
    assert.deepEqual(run(true), run(false));
  });

  // R7: ties resolve by `id`, then `instanceId` (interface-registry-review.md R7), only WITHIN a rank.
  contractCase('r7-tie-break', 'R7 tie-break: two equally ranked instances of one interface collapse to the lowest instanceId, in any registration order', () => {
    for (const order of [['-2', '-1'], ['-1', '-2']]) {
      const p = fakes();
      const m = p.manifest({ provides: [EVENT, REST] });
      const live = order.map((s) => ({ instance: p.instance({ instanceId: `${API}${s}` }), manifest: m }));
      const { catalog } = build({ manifests: [m], live }, p);
      assert.equal(view(catalog, `${API}/done`).instanceId, `${API}-1`, `registered ${order.join(' then ')}`);
      assert.equal(view(catalog, `${API}/transcribe`).instanceId, `${API}-1`, 'the alias carries the same instance');
      assert.equal(catalog.resolve(`${API}/done`).instanceId, `${API}-1`);
    }
  });

  contractCase('r7-tie-break', 'R7 tie-break: a bare-name resolve across equally ranked providers picks the lowest id, in any manifest order', () => {
    for (const reverse of [false, true]) {
      const p = fakes();
      const a = p.manifest({ provides: [EVENT] });
      const b = p.manifest({ id: OTHER, provides: [EVENT] });
      const { catalog } = build({ manifests: reverse ? [b, a] : [a, b] }, p);
      assert.equal(catalog.resolve('done').id, `${API}/done`, reverse ? 'other first' : 'api first');
    }
  });

  contractCase('r7-tie-break', 'R7 tie-break: a consumer\'s matches among equally ranked providers are in id order', () => {
    for (const reverse of [false, true]) {
      const p = fakes();
      const a = p.manifest({ provides: [EVENT] });
      const b = p.manifest({ id: OTHER, provides: [EVENT] });
      const c = p.manifest({ id: 'com.example.client', consumes: [{ name: 'done', kind: 'event' }] });
      const { catalog } = build({ manifests: reverse ? [c, b, a] : [a, b, c] }, p);
      assert.deepEqual(catalog.consumers({ appId: 'com.example.client' })[0].matches, [`${API}/done`, `${OTHER}/done`]);
    }
  });

  contractCase('trust', 'the tie-break never overrides the rank: a live provider beats a lower id that is not running; custom never beats an app', () => {
    const p = fakes();
    const MCP = { name: 'done', kind: 'mcp', address: '/mcp' };
    const a = p.manifest({ id: 'com.example.aaa', provides: [MCP] });
    const z = p.manifest({ id: 'com.example.zzz', provides: [MCP] });
    const { catalog } = build({
      manifests: [a, z], custom: [p.custom({ name: 'done', kind: 'mcp', address: 'https://mcp.example.invalid/done' })],
      live: [{ instance: p.instance({ instanceId: 'com.example.zzz', appId: 'com.example.zzz' }), manifest: z }],
    }, p);
    const r = catalog.resolve('done');
    assert.equal(r.id, 'com.example.zzz/done', 'live beats not running, regardless of id');
    assert.equal(r.status, 'live');
    assert.equal(catalog.resolve({ name: 'done', appId: 'com.example.aaa' }).id, 'com.example.aaa/done');
    assert.deepEqual(catalog.list({ name: 'done' }).map((v) => v.id).sort(), ['com.example.aaa/done', 'com.example.zzz/done', 'custom/done'], 'every provider stays visible');
    const p2 = fakes();
    const { catalog: c2 } = build({ manifests: [a], custom: [p2.custom({ name: 'done', kind: 'mcp', address: 'https://mcp.example.invalid/done' })] }, p2);
    assert.equal(c2.resolve('done').id, 'com.example.aaa/done', 'an installed app\'s alias beats a custom entry');
  });

  // ── the built-in's writer ─────────────────────────────────────────────────

  const writerCase = (key, title, fn) => contractCase(key, `writer: ${title}`, async (t) => {
    const p = fakes();
    const impl = factory(p, { manifests: [], custom: [], live: [] });
    if (!impl.writer) { t.skip("a read-only provider has no writer"); return; }
    await fn({ ...impl, ports: p });
  });
  const goLive = (writer, ports, instance, manifest) => { ports.instances.set(instance.instanceId, instance); writer.registerInstance(instance, manifest); };

  writerCase('register', 'register a runtime interface on a live instance; 404 for no instance, 409 for shadowing a declaration', ({ catalog, writer, ports }) => {
    const m = ports.manifest({ provides: [EVENT] });
    writer.reload([m]);
    goLive(writer, ports, ports.instance(), m);
    assert.deepEqual(writer.register(API, { name: 'extra', kind: 'os/event', address: 'api:extra', version: '1' }), { ok: true });
    const v = view(catalog, `${API}/extra`);
    assert.deepEqual([v.source, v.status], ['runtime', 'live']);
    const missing = writer.register('com.example.ghost', { name: 'x', kind: 'os/event', address: 'x', version: '1' });
    assert.deepEqual([missing.ok, missing.status, typeof missing.error], [false, 404, 'string']);
    const shadow = writer.register(API, { name: 'done', kind: 'os/event', address: 'api:other', version: '1' });
    assert.deepEqual([shadow.ok, shadow.status], [false, 409]);
    assert.equal(view(catalog, `${API}/done`).address, 'api:done', 'the declaration is unchanged');
  });

  writerCase('unregister', 'unregister removes a runtime entry only; unregisterInstance drops everything the instance served', ({ catalog, writer, ports }) => {
    const m = ports.manifest({ provides: [EVENT] });
    writer.reload([m]);
    const inst = ports.instance();
    goLive(writer, ports, inst, m);
    writer.register(API, { name: 'extra', kind: 'os/event', address: 'api:extra', version: '1' });
    assert.equal(writer.unregister(API, 'done'), false, 'a declaration can\'t be unregistered');
    assert.equal(writer.unregister(API, 'nope'), false);
    assert.equal(writer.unregister(API, 'extra'), true);
    assert.equal(view(catalog, `${API}/extra`), undefined);
    writer.register(API, { name: 'extra', kind: 'os/event', address: 'api:extra', version: '1' });
    writer.unregisterInstance(inst);
    assert.equal(view(catalog, `${API}/extra`), undefined, 'a runtime entry can\'t outlive its instance');
    assert.equal(view(catalog, `${API}/done`).status, 'catalog');
  });

  writerCase('register-instance', 'registerInstance replaces the slot: a reused instance id inherits no runtime entry', ({ catalog, writer, ports }) => {
    const m = ports.manifest({ provides: [EVENT] });
    writer.reload([m]);
    goLive(writer, ports, ports.instance(), m);
    writer.register(API, { name: 'extra', kind: 'os/event', address: 'api:extra', version: '1' });
    goLive(writer, ports, ports.instance(), m);
    assert.equal(view(catalog, `${API}/extra`), undefined);
    assert.equal(view(catalog, `${API}/done`).status, 'live');
  });

  writerCase('reconcile', 'reconcile: drops ghosts, restores lost declarations (never runtime ones); a second pass is a no-op', ({ catalog, writer, ports }) => {
    const m = ports.manifest({ provides: [EVENT] });
    writer.reload([m]);
    const a = ports.instance();
    const ghost = ports.instance({ instanceId: `${API}-ghost` });
    goLive(writer, ports, a, m);
    goLive(writer, ports, ghost, m);
    writer.register(API, { name: 'extra', kind: 'os/event', address: 'api:extra', version: '1' });
    writer.unregisterInstance(a);
    const table = new Map([[API, { instance: a, manifest: m }]]);
    assert.deepEqual(writer.reconcile(table), { dropped: 1, restored: 1 });
    assert.equal(view(catalog, `${API}/done`).instanceId, API);
    assert.equal(view(catalog, `${API}/extra`), undefined, 'runtime registrations are the process\'s to assert');
    assert.deepEqual(writer.reconcile(table), { dropped: 0, restored: 0 }, 'idempotent');
  });

  writerCase('reload', 'reload and setCustom replace their layer wholesale', ({ catalog, writer, ports }) => {
    writer.reload([ports.manifest({ provides: [EVENT] })]);
    writer.setCustom([ports.custom()]);
    writer.reload([ports.manifest({ id: OTHER, provides: [{ ...EVENT, name: 'tick' }] })]);
    writer.setCustom([]);
    assert.deepEqual(catalog.list().map((v) => v.id), [`${OTHER}/tick`]);
  });

  writerCase('projection', 'a projection, not a store: a fresh registry fed the same facts lists the same', ({ catalog, writer, ports }) => {
    const m = ports.manifest({ provides: [REST, EVENT] });
    writer.reload([m]);
    writer.setCustom([ports.custom()]);
    goLive(writer, ports, ports.instance(), m);
    const again = factory(ports, { manifests: [m], custom: [ports.custom()], live: [{ instance: ports.instance(), manifest: m }] });
    assert.deepEqual(again.catalog.list(), catalog.list());
  });

  guard.finish();
}
