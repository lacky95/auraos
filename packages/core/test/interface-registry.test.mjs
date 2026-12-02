// Tests for the Interface Registry — the catalog/live projection, the
// leak-proofing, and the manifest schema that feeds it.
// @security-test inv.interface-access-grant
// @security-test inv.consumes-declaration-only
//
// Run via:
//   pnpm --filter @aura/core build
//   node --test packages/core/test/interface-registry.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InterfaceRegistry, interfaceUrl } from '../dist/interfaces/InterfaceRegistry.js';
import { AppManifestSchema } from '../dist/types/manifest.js';
import {
  CONSUMES_ALL_REVIEW_TEXT, computePermissionDiff, consumesInterface, diffRequiresApproval, interfaceGrantState, renderDiffPlainText, safeParse3,
} from '../dist/index.js';

/** Minimal valid manifest; `over` patches whatever the test cares about. */
function manifest(over = {}) {
  return AppManifestSchema.parse({
    id: 'com.acme.api',
    name: 'API',
    version: '1.0.0',
    entrypoint: 'index.js',
    ...over,
  });
}

function instance(over = {}) {
  return {
    instanceId: 'com.acme.api',
    appId: 'com.acme.api',
    state: 'resumed',
    pid: 1234,
    port: 4002,
    startedAt: new Date(),
    lastTransitionAt: new Date(),
    restartCount: 0,
    ...over,
  };
}

const REST  = { name: 'transcribe', kind: 'rest',  address: '/api/transcribe' };
const EVENT = { name: 'done',       kind: 'event', address: 'api:done' };

// ─────────────────────────────── schema ───────────────────────────────────

test('provides/consumes default to empty arrays', () => {
  const m = manifest();
  assert.deepEqual(m.provides, []);
  assert.deepEqual(m.consumes, []);
});

test('path kinds require a leading slash; event/kv must not have one', () => {
  assert.throws(() => manifest({ provides: [{ name: 'x', kind: 'rest', address: 'api/x' }] }));
  assert.throws(() => manifest({ provides: [{ name: 'x', kind: 'event', address: '/topic' }] }));
  // The valid forms of each.
  assert.ok(manifest({ provides: [{ name: 'x', kind: 'mcp', address: '/mcp' }] }));
  assert.ok(manifest({ provides: [{ name: 'x', kind: 'event', address: 'api:done' }] }));
});

test('duplicate provides[].name is rejected — the ref would be ambiguous', () => {
  assert.throws(() => manifest({
    provides: [
      { name: 'dup', kind: 'rest', address: '/a' },
      { name: 'dup', kind: 'ws',   address: '/b' },
    ],
  }));
});

test('interface names must be kebab-case', () => {
  assert.throws(() => manifest({ provides: [{ name: 'Not_Kebab', kind: 'rest', address: '/a' }] }));
});

// ─────────────────────────────── catalog ──────────────────────────────────

test('catalog: a declared-but-never-started path-kind interface is discoverable as an app-level alias', () => {
  const reg = new InterfaceRegistry();
  reg.reload([manifest({ provides: [REST] })]);
  const [view] = reg.list();
  assert.equal(reg.list().length, 1, 'the alias REPRESENTS the catalog entry, it does not duplicate it');
  assert.equal(view.id, 'com.acme.api/transcribe');
  assert.equal(view.status, 'catalog');
  assert.equal(view.scope, 'app');
  // Dialable even with nothing running: the proxy cold-starts an instance.
  assert.equal(view.url, '/api/proxy/com.acme.api/api/transcribe');
  assert.equal(view.instanceId, undefined);
  assert.equal(view.version, '1');           // schema default
});

test('catalog: non-path kinds get no app-level alias and no url', () => {
  const reg = new InterfaceRegistry();
  reg.reload([manifest({ provides: [
    { name: 'done', kind: 'event', address: 'api:done' },
    { name: 'jobs', kind: 'kv',    address: 'app/com.acme.api/jobs' },
  ] })]);
  for (const view of reg.list()) {
    assert.equal(view.status, 'catalog');
    assert.equal(view.scope, undefined);
    assert.equal(view.url, undefined);
  }
});

test('catalog: reload replaces wholesale — an uninstalled app disappears', () => {
  const reg = new InterfaceRegistry();
  reg.reload([manifest({ provides: [REST] })]);
  assert.equal(reg.list().length, 1);
  reg.reload([]);
  assert.equal(reg.list().length, 0);
});

// ──────────────────────────────── live ────────────────────────────────────

test('live: a running instance turns a catalog entry into a dialable address', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  reg.registerInstance(instance(), m);

  // One entry per id: the instance row and the app-level alias collapse
  // into the alias, which carries the serving instance's id and state.
  assert.equal(reg.list().length, 1);
  const [view] = reg.list();
  assert.equal(view.scope, 'app');
  assert.equal(view.status, 'live');
  assert.equal(view.source, 'manifest');
  assert.equal(view.instanceId, 'com.acme.api');
  assert.equal(view.state, 'resumed');
  assert.equal(view.url, '/api/proxy/com.acme.api/api/transcribe');
  assert.equal(reg.list({ live: true }).length, 1);
});

test('live: warm-pool members register nothing', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);

  reg.registerInstance(instance({ inPool: true }), m);
  assert.equal(reg.list()[0].status, 'catalog', 'a pool member must not claim an address');

  reg.registerInstance(instance({ inPool: false }), m);
  assert.equal(reg.list()[0].status, 'live');
});

test('live: a portless or dying instance is down, not live', () => {
  // A non-path kind has no app-level alias, so the instance row itself shows.
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [EVENT] });
  reg.reload([m]);

  reg.registerInstance(instance({ port: null }), m);
  let [view] = reg.list();
  assert.equal(view.status, 'down');
  assert.equal(view.url, undefined);

  reg.registerInstance(instance({ state: 'error' }), m);
  [view] = reg.list();
  assert.equal(view.status, 'down');
});

test('live: a path kind with only a dead instance falls back to the cold-startable alias', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);

  reg.registerInstance(instance({ state: 'error' }), m);
  const [view] = reg.list();
  assert.equal(reg.list().length, 1);
  assert.equal(view.scope, 'app');
  assert.equal(view.status, 'catalog', 'not live: nothing serves it right now');
  assert.equal(view.state, 'error', 'the alias still reports the instance state');
  assert.equal(view.url, '/api/proxy/com.acme.api/api/transcribe');
});

test('live: a paused instance stays live — the port is still bound', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  reg.registerInstance(instance({ state: 'paused' }), m);

  const [view] = reg.list();
  assert.equal(view.status, 'live');
  assert.equal(view.state, 'paused');
});

test('live: liveness is read fresh, not from the snapshot taken at register time', () => {
  // AppManager REPLACES instance objects on every transition, so a registry
  // holding a reference would report a stale port forever.
  const table = new Map([['com.acme.api', instance()]]);
  const reg = new InterfaceRegistry((id) => table.get(id));
  const m = manifest({ provides: [EVENT] });
  reg.reload([m]);
  reg.registerInstance(instance(), m);
  assert.equal(reg.list()[0].status, 'live');

  table.set('com.acme.api', instance({ port: null, state: 'stopped' }));
  assert.equal(reg.list()[0].status, 'down', 'must follow the current instance record');
});

// ───────────────────────── runtime registration ───────────────────────────

test('runtime: register appears, and dies with the instance even without unregister', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  reg.registerInstance(instance(), m);

  assert.deepEqual(reg.register('com.acme.api', { name: 'live-feed', kind: 'ws', address: '/ws', version: '1' }), { ok: true });
  const dynamic = reg.list({ name: 'live-feed' })[0];
  assert.equal(dynamic.source, 'runtime');
  assert.equal(dynamic.url, '/api/proxy/com.acme.api/ws');

  // The app crashes without ever calling unregister().
  reg.unregisterInstance(instance());
  assert.equal(reg.list({ name: 'live-feed' }).length, 0, 'runtime entries must not leak');
  assert.equal(reg.list()[0].status, 'catalog', 'the declared one falls back to catalog');
});

test('runtime: an app that declares nothing can still register at runtime', () => {
  // The dynamic case: an app whose interface address is not known until it is
  // up has nothing to put in its manifest. Being live is what earns the slot.
  const reg = new InterfaceRegistry();
  const m = manifest();                       // no `provides` at all
  reg.reload([m]);
  reg.registerInstance(instance(), m);

  assert.deepEqual(reg.register('com.acme.api', { name: 'feed', kind: 'ws', address: '/ws', version: '1' }), { ok: true });
  const [view] = reg.list();
  assert.equal(view.source, 'runtime');
  assert.equal(view.status, 'live');
});

test('runtime: unknown instance → 404, manifest name → 409, runtime name → overwrite', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  reg.registerInstance(instance(), m);

  assert.equal(reg.register('nope', { ...REST, name: 'other', version: '1' }).status, 404);
  assert.equal(reg.register('com.acme.api', { ...REST, version: '1' }).status, 409);

  reg.register('com.acme.api', { name: 'feed', kind: 'ws', address: '/ws-1', version: '1' });
  reg.register('com.acme.api', { name: 'feed', kind: 'ws', address: '/ws-2', version: '1' });
  const feeds = reg.list({ name: 'feed' });
  assert.equal(feeds.length, 1, 're-registering moves the address, it does not duplicate');
  assert.equal(feeds[0].address, '/ws-2');
});

test('runtime: unregister removes only runtime entries, never a declaration', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  reg.registerInstance(instance(), m);
  reg.register('com.acme.api', { name: 'feed', kind: 'ws', address: '/ws', version: '1' });

  assert.equal(reg.unregister('com.acme.api', 'feed'), true);
  assert.equal(reg.unregister('com.acme.api', 'transcribe'), false, 'a declaration is not the app\'s to drop');
  assert.equal(reg.list({ name: 'transcribe' })[0].status, 'live');
});

/** The shape AppManager passes to reconcile(). */
function liveMap(...pairs) {
  return new Map(pairs.map(([inst, m]) => [inst.instanceId, { instance: inst, manifest: m }]));
}

test('reconcile drops records for instances the OS no longer tracks', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  const inst = instance();
  reg.registerInstance(inst, m);

  assert.deepEqual(reg.reconcile(liveMap([inst, m])), { dropped: 0, restored: 0 }, 'a tracked instance survives');
  assert.deepEqual(reg.reconcile(new Map()), { dropped: 1, restored: 0 });
  assert.equal(reg.list()[0].status, 'catalog');
});

test('reconcile restores a live instance that lost its declared interfaces', () => {
  // Observed for real: stop() deregisters BEFORE it transitions, so a stop that
  // then throws leaves a running, resumed app with no interfaces and nothing to
  // re-register it. Discovery would keep lying until the next restart.
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  const inst = instance();
  reg.registerInstance(inst, m);

  reg.unregisterInstance(inst);                       // the failed stop
  assert.equal(reg.list()[0].status, 'catalog', 'precondition: the entry is gone');

  const delta = reg.reconcile(liveMap([inst, m]));    // the app never actually stopped
  assert.deepEqual(delta, { dropped: 0, restored: 1 });
  assert.equal(reg.list()[0].status, 'live', 'the projection heals itself');
});

test('reconcile never resurrects runtime registrations', () => {
  // A runtime entry is a fact about a process; only that process can assert it.
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  const inst = instance();
  reg.registerInstance(inst, m);
  reg.register(inst.instanceId, { name: 'feed', kind: 'ws', address: '/ws', version: '1' });

  reg.unregisterInstance(inst);
  reg.reconcile(liveMap([inst, m]));
  assert.equal(reg.list({ name: 'transcribe' })[0].status, 'live', 'declared entries come back');
  assert.equal(reg.list({ name: 'feed' }).length, 0, 'runtime entries do not');
});

test('reconcile leaves pool members alone', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  const pooled = instance({ inPool: true });

  assert.deepEqual(reg.reconcile(liveMap([pooled, m])), { dropped: 0, restored: 0 });
  assert.equal(reg.list()[0].status, 'catalog');
});

// ──────────────────────────── resolve / consumers ─────────────────────────

test('resolve prefers a resumed instance over any other live state', () => {
  const m = manifest({ instanceMode: 'multi', provides: [REST] });
  const table = new Map([
    ['com.acme.api-1', instance({ instanceId: 'com.acme.api-1', state: 'started' })],
    ['com.acme.api-2', instance({ instanceId: 'com.acme.api-2', state: 'resumed' })],
  ]);
  const reg = new InterfaceRegistry((id) => table.get(id));
  reg.reload([m]);
  for (const inst of table.values()) reg.registerInstance(inst, m);

  assert.equal(reg.list().length, 1, 'both instances and the alias collapse into one entry');
  assert.equal(reg.list()[0].instanceId, 'com.acme.api-2', 'the alias carries the resumed instance');
  assert.equal(reg.resolve('com.acme.api/transcribe').instanceId, 'com.acme.api-2');
});

// ───────────────────────── app-level aliases ──────────────────────────────

test('resolve: the alias carries the live instance; once it dies the alias stays dialable', () => {
  const table = new Map([['com.acme.api', instance()]]);
  const reg = new InterfaceRegistry((id) => table.get(id));
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  reg.registerInstance(instance(), m);

  let view = reg.resolve('com.acme.api/transcribe');
  assert.equal(view.scope, 'app', 'resolve sees the collapsed entry');
  assert.equal(view.status, 'live');
  assert.equal(view.instanceId, 'com.acme.api', 'the concrete instance still rides along');

  // The instance dies: its row goes `down`, but the alias (cold-startable,
  // hence dialable) is what resolve should now hand out.
  table.set('com.acme.api', instance({ port: null, state: 'stopped' }));
  view = reg.resolve('com.acme.api/transcribe');
  assert.equal(view.scope, 'app');
  assert.equal(view.url, '/api/proxy/com.acme.api/api/transcribe');
});

test('alias survives unregisterInstance — it is a projection of the catalog, not live state', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST] });
  reg.reload([m]);
  const inst = instance();
  reg.registerInstance(inst, m);
  reg.unregisterInstance(inst);

  const [view] = reg.list();
  assert.equal(reg.list().length, 1);
  assert.equal(view.scope, 'app');
  assert.equal(view.status, 'catalog');
  assert.equal(view.url, '/api/proxy/com.acme.api/api/transcribe');
});

test('runtime registrations get no app-level alias', () => {
  const reg = new InterfaceRegistry();
  const m = manifest();                       // declares nothing
  reg.reload([m]);
  reg.registerInstance(instance(), m);
  reg.register('com.acme.api', { name: 'feed', kind: 'ws', address: '/ws', version: '1' });

  const feeds = reg.list({ name: 'feed' });
  assert.equal(feeds.length, 1, 'only the per-instance runtime row');
  assert.equal(feeds[0].scope, undefined);
});

test('resolve falls back to the catalog entry so callers see it exists but is stopped', () => {
  const reg = new InterfaceRegistry();
  reg.reload([manifest({ provides: [REST] })]);
  const view = reg.resolve({ name: 'transcribe', kind: 'rest' });
  assert.equal(view.status, 'catalog');
  assert.equal(reg.resolve('com.acme.api/nothing-here'), null);
});

test('consumers report live / installed / unmet', () => {
  const provider = manifest({ provides: [REST] });
  const consumer = AppManifestSchema.parse({
    id: 'com.acme.ui', name: 'UI', version: '1.0.0', entrypoint: 'index.js',
    consumes: [
      { name: 'transcribe', kind: 'rest' },
      { name: 'nowhere',    kind: 'mcp', required: false },
    ],
  });

  const reg = new InterfaceRegistry();
  reg.reload([provider, consumer]);

  let [transcribe, nowhere] = reg.consumers();
  assert.equal(transcribe.status, 'installed', 'declared but nothing running');
  assert.deepEqual(transcribe.matches, ['com.acme.api/transcribe']);
  assert.equal(nowhere.status, 'unmet');
  assert.equal(nowhere.need.required, false);

  reg.registerInstance(instance(), provider);
  [transcribe] = reg.consumers();
  assert.equal(transcribe.status, 'live');
});

test('a consumer pinned to an appId ignores a same-name provider from another app', () => {
  const other = AppManifestSchema.parse({
    id: 'com.other.api', name: 'Other', version: '1.0.0', entrypoint: 'index.js',
    provides: [REST],
  });
  const consumer = AppManifestSchema.parse({
    id: 'com.acme.ui', name: 'UI', version: '1.0.0', entrypoint: 'index.js',
    consumes: [{ name: 'transcribe', kind: 'rest', appId: 'com.acme.api' }],
  });

  const reg = new InterfaceRegistry();
  reg.reload([other, consumer]);
  assert.equal(reg.consumers()[0].status, 'unmet', 'the pin excludes the other app');
});

// ────────────────────────────── addresses ─────────────────────────────────

test('interfaceUrl routes each kind to the transport that already exists', () => {
  // Takes canonical kinds only — manifests normalise legacy names at parse time.
  assert.equal(interfaceUrl('inst-1', 'http/mcp', '/mcp'),       '/api/proxy/inst-1/mcp');
  assert.equal(interfaceUrl('inst-1', 'ws/raw',   '/ws'),        '/api/proxy/inst-1/ws');
  assert.equal(interfaceUrl('inst-1', 'os/kv',    'app/x/jobs'), '/api/kv/app/x/jobs');
  assert.equal(interfaceUrl('inst-1', 'os/event', 'api:done'),   '/api/apps/events?topics=api%3Adone');
});

// ───────────────────── access: open | grant (D113 Q2(b)) ──────────────────

const MCP_GRANT = { name: 'tools', kind: 'http/mcp', address: '/mcp', access: 'grant' };

test('access: optional (open by default, as before); grant only on http/mcp; delegation never open', () => {
  const plain = manifest({ provides: [{ name: 'x', kind: 'mcp', address: '/mcp' }] });
  assert.equal(plain.provides[0].access, undefined, 'no default written into the manifest (golden-stable)');
  assert.equal(manifest({ provides: [MCP_GRANT] }).provides[0].access, 'grant');
  assert.equal(manifest({ provides: [{ ...MCP_GRANT, access: 'open' }] }).provides[0].access, 'open');
  assert.throws(() => manifest({ provides: [{ ...REST, access: 'grant' }] }), /access: grant is only for http\/mcp/);
  assert.throws(() => manifest({ provides: [{ ...MCP_GRANT, access: 'public' }] }));
  assert.throws(() => manifest({ provides: [{ name: 's', kind: 'mcp', address: '/s', access: 'open', delegation: { never: [] } }] }), /never open/);
  assert.ok(manifest({ provides: [{ name: 's', kind: 'mcp', address: '/s', access: 'grant', delegation: { never: ['x'] } }] }));
});

test('views: every app entry says its access (open default); custom entries do not; grant entries list as before otherwise', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [REST, MCP_GRANT] });
  reg.reload([m]);
  reg.registerInstance(instance(), m);
  reg.setCustom([{ name: 'remote', kind: 'http/mcp', address: 'https://example.com/mcp', version: '1' }]);
  const byName = Object.fromEntries(reg.list().map((v) => [v.name, v]));
  assert.equal(byName.transcribe.access, 'open');
  assert.equal(byName.tools.access, 'grant');
  assert.equal(byName.tools.url, '/api/proxy/com.acme.api/mcp', 'still discoverable: discovery is not authorization');
  assert.equal(byName.remote.access, undefined);
});

test('runtime: never less strict than the declaration (open at a grant address: 409 interface-access-downgrade)', () => {
  const reg = new InterfaceRegistry();
  const m = manifest({ provides: [MCP_GRANT] });
  reg.reload([m]);
  reg.registerInstance(instance(), m);
  const open = reg.register('com.acme.api', { name: 'alias', kind: 'http/mcp', address: '/mcp', version: '1' });
  assert.equal(open.ok, false);
  assert.equal(open.status, 409);
  assert.equal(open.code, 'interface-access-downgrade');
  assert.equal(reg.register('com.acme.api', { name: 'alias', kind: 'http/mcp', address: '/mcp', version: '1', access: 'open' }).code, 'interface-access-downgrade');
  assert.deepEqual(reg.register('com.acme.api', { name: 'alias', kind: 'http/mcp', address: '/mcp', version: '1', access: 'grant' }), { ok: true });
  // A runtime grant entry can't be re-registered open (by the same name or another one at its address).
  assert.deepEqual(reg.register('com.acme.api', { name: 'agg', kind: 'http/mcp', address: '/agg', version: '1', access: 'grant' }), { ok: true });
  assert.equal(reg.register('com.acme.api', { name: 'agg', kind: 'http/mcp', address: '/agg', version: '1' }).code, 'interface-access-downgrade');
  assert.equal(reg.register('com.acme.api', { name: 'agg2', kind: 'http/mcp', address: '/agg', version: '1' }).code, 'interface-access-downgrade');
  // Another address stays free to be open (golden: an ordinary registration behaves exactly as before).
  assert.deepEqual(reg.register('com.acme.api', { name: 'feed', kind: 'ws', address: '/ws', version: '1' }), { ok: true });
  assert.equal(reg.list({ name: 'agg' })[0].access, 'grant');
  assert.equal(reg.list({ name: 'feed' })[0].access, 'open');
});

// ─────────────────── consumes[] wildcard (owner 2026-12-02) ───────────────────
// Declaration is not authorization: `"*"` declares every provider and is shown
// in the reviews; a grant is still exact, approved, expiring and revocable.

test('consumes ["*"]: accepted next to entries; selective manifests parse exactly as before', () => {
  const sel = [{ name: 'shell', kind: 'http/mcp', appId: 'com.aura.aurashelld', required: false }, { name: 'transcribe', kind: 'rest' }];
  assert.deepEqual(manifest({ consumes: sel }).consumes, [
    { name: 'shell', kind: 'http/mcp', appId: 'com.aura.aurashelld', required: false },
    { name: 'transcribe', kind: 'http/rest', required: true },
  ], 'the selective form is unchanged (defaults, kind normalization)');
  assert.deepEqual(manifest({ consumes: ['*'] }).consumes, ['*']);
  assert.deepEqual(manifest({ consumes: ['*', sel[0]] }).consumes, ['*', sel[0]]);
  // A bad entry is reported as it was, never as a vague union error; other strings are not wildcards.
  // The boundary parse (safeParse3): zod 3's messages, as every manifest is validated.
  const bad = (entry) => safeParse3(AppManifestSchema, { id: 'com.acme.api', name: 'API', version: '1.0.0', entrypoint: 'index.js', consumes: [entry] });
  for (const [entry, path, message] of [
    ['x', ['consumes', 0], 'Expected object, received string'],
    ['**', ['consumes', 0], 'Expected object, received string'],
    [0, ['consumes', 0], 'Expected object, received number'],
    [{ kind: 'http/mcp' }, ['consumes', 0, 'name'], 'Required'],
    [{ name: 'Bad Name', kind: 'http/mcp' }, ['consumes', 0, 'name'], 'Invalid'],
  ]) {
    const r = bad(entry);
    assert.equal(r.success, false, JSON.stringify(entry));
    assert.deepEqual(r.issues[0].path, path, JSON.stringify(entry));
    assert.equal(r.issues[0].message, message, JSON.stringify(entry));
  }
});

test('consumesInterface: "*" declares every provider; a pinned entry only its own; an unpinned one none (as before)', () => {
  assert.equal(consumesInterface(['*'], 'com.aura.aurashelld', 'shell'), true);
  assert.equal(consumesInterface(['*'], 'com.aura.terminal', 'terminal'), true);
  const pinned = [{ name: 'shell', kind: 'http/mcp', appId: 'com.aura.aurashelld' }];
  assert.equal(consumesInterface(pinned, 'com.aura.aurashelld', 'shell'), true);
  assert.equal(consumesInterface(pinned, 'com.aura.terminal', 'terminal'), false);
  assert.equal(consumesInterface([{ name: 'shell', kind: 'http/mcp' }], 'com.aura.aurashelld', 'shell'), false);
  assert.equal(consumesInterface([], 'com.aura.aurashelld', 'shell'), false);
  assert.equal(consumesInterface(undefined, 'com.aura.aurashelld', 'shell'), false);
});

test('"*" never authorizes: no grant, an expired, another provider\'s or a revoked grant counts for nothing; never-delegable tools stay out', () => {
  const facts = (over = {}) => ({
    now: 1_000, enabled: true, consumer: { scope: 'user', installationId: 'inst-c1' },
    declared: consumesInterface(['*'], 'com.aura.aurashelld', 'shell'),
    provider: { installationId: 'inst-p1', delegable: true, never: ['stop_process'] }, ...over,
  });
  const record = (over = {}) => ({
    subject: { kind: 'app', id: 'io.example.gw' }, permission: 'interface.use:com.aura.aurashelld/shell', scope: { kind: 'user', id: 'default' },
    appScope: 'user', installationId: 'inst-c1', tools: ['list_windows', 'stop_process'], expiresAt: null,
    interface: { provider: 'com.aura.aurashelld', name: 'shell', kind: 'http/mcp', providerInstallationId: 'inst-p1' }, ...over,
  });
  assert.deepEqual(interfaceGrantState(null, facts()), { state: 'none', tools: [] }, 'declared, no grant: nothing');
  assert.deepEqual(interfaceGrantState(record(), facts()), { state: 'active', tools: ['list_windows'] }, 'only the approved tools, minus delegation.never');
  assert.equal(interfaceGrantState(record({ expiresAt: 999 }), facts()).state, 'expired');
  assert.equal(interfaceGrantState(record(), facts({ provider: { installationId: 'inst-t1', delegable: true, never: [] } })).state, 'provider-changed',
    'a grant bound to one provider installation never counts for another');
  assert.equal(interfaceGrantState(record({ installationId: 'inst-c0' }), facts()).state, 'consumer-changed');
  assert.equal(interfaceGrantState(record({ tools: ['stop_process'] }), facts()).state, 'no-tools');
  assert.equal(interfaceGrantState(record(), facts({ enabled: false })).state, 'suspended');
  assert.equal(interfaceGrantState(record(), facts({ declared: consumesInterface([], 'com.aura.aurashelld', 'shell') })).state, 'undeclared',
    'dropping "*" suspends its grants like dropping an entry');
});

test('registry consumers report: "*" is one row matching every other app\'s interface', () => {
  const reg = new InterfaceRegistry();
  reg.reload([
    manifest({ id: 'com.acme.api', provides: [REST] }),
    manifest({ id: 'io.example.gw', consumes: ['*'], provides: [{ name: 'gw', kind: 'mcp', address: '/mcp' }] }),
  ]);
  const rows = reg.consumers({ appId: 'io.example.gw' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].need, '*');
  assert.equal(rows[0].status, 'installed');
  assert.deepEqual(rows[0].matches, ['com.acme.api/transcribe'], 'its own interfaces are not "consumed"');
});

test('install, update and patch review: "*" is shown in the owner\'s words, and adding it in an update needs approval', () => {
  const base = { id: 'io.example.gw', name: 'GW', version: '1.0.0', entrypoint: 'index.js' };
  const v1 = AppManifestSchema.parse({ ...base, consumes: [{ name: 'shell', kind: 'http/mcp', appId: 'com.aura.aurashelld' }] });
  const v2 = AppManifestSchema.parse({ ...base, version: '1.1.0', consumes: ['*'] });
  const fresh = computePermissionDiff(null, v2);
  assert.equal(fresh.consumesAll, true);
  assert.equal(fresh.consumesAllAdded, true);
  assert.equal(diffRequiresApproval(fresh), true);
  assert.ok(renderDiffPlainText(fresh).includes(CONSUMES_ALL_REVIEW_TEXT));
  assert.equal(CONSUMES_ALL_REVIEW_TEXT,
    'This application wants to discover all available providers and may request access to them. No access is granted automatically.');
  const upd = computePermissionDiff(v1, v2);
  assert.equal(upd.consumesAllAdded, true);
  assert.equal(diffRequiresApproval(upd), true, 'no silent expansion');
  const same = computePermissionDiff(v2, { ...v2, version: '1.2.0' });
  assert.equal(same.consumesAll, true);
  assert.equal(same.consumesAllAdded, undefined);
  const selective = computePermissionDiff(null, v1);
  assert.equal('consumesAll' in selective || 'consumesAllAdded' in selective, false, 'a selective manifest\'s diff is unchanged');
});
