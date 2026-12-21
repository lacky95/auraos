// @security-test inv.delegation.owner-ui
// @security-test inv.identity-by-token
// RP35-P1 (owner decision 2026-12-21): GET /api/nexus. The Nexus app's own
// server-side first paint (its instance token, no owner SSR claim) is a
// scoped catalog read, allowed and answered the general catalog only; the
// owner keeps the whole answer; private data (install states, private
// sources, source errors), a forced refresh and every Nexus mutation still
// need the owner, in every access mode.
//
//   cd packages/shell && npx tsx --test test/nexus-catalog-access.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Authorizer, OFFICIAL_INDEX_URL } from '@aura/core';
import type { AccessPrincipal, InstancePrincipal, Catalog } from '@aura/core';
import { createDecide } from '../src/lib/access/decide.ts';
import { accessGate, type GateDeps } from '../src/lib/access/enforce.ts';
import { isTrustedOwnerAgent } from '../src/lib/access/identify.ts';
import { decideRule, type ObserverManager } from '../src/lib/access/observer.ts';
import { candidateRules, effectiveRule } from '../src/lib/access/resolve.ts';
import { ROUTE_ACCESS_MANIFEST as M } from '../src/lib/access/routeManifest.ts';
import type { AccessVia, VerifiedIdentity } from '../src/lib/access/types.ts';
import { catalogViewOf, generalCatalog, pageOf, paged, publicSourceNames } from '../src/lib/nexusCatalogView.ts';

const NEXUS = 'com.aura.nexus';
const anon: AccessPrincipal = { kind: 'anonymous', verification: 'unverified' };
const inst = (appId: string, instanceId = `${appId}-1`, extra: Partial<InstancePrincipal> = {}): InstancePrincipal =>
  ({ kind: 'instance', appId, instanceId, verification: 'verified', ...extra });
const operator: AccessPrincipal = { kind: 'operator', verification: 'verified' };
const owner: AccessPrincipal = { kind: 'user', userId: 'default', role: 'owner', sessionId: 's', verification: 'verified' };
const member: AccessPrincipal = { kind: 'user', userId: 'u2', role: 'member', sessionId: 's2', verification: 'verified' };
const ownerThrough = (appId: string): AccessPrincipal => ({ ...owner, through: { appId, instanceId: `${appId}-1` } } as AccessPrincipal);

const instances: Record<string, { appId: string; instanceId: string; sandbox?: string; owner?: string }> = {
  'com.aura.nexus-1': { appId: NEXUS, instanceId: 'com.aura.nexus-1', sandbox: 'container' },
  'com.other.app-1': { appId: 'com.other.app', instanceId: 'com.other.app-1', sandbox: 'container' },
  'com.aura.terminal-1': { appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-1', sandbox: 'container', owner: 'default' },
  'com.aura.settings-1': { appId: 'com.aura.settings', instanceId: 'com.aura.settings-1', sandbox: 'container' },
};
const makeMgr = (scopes: Record<string, string>) => ({
  tokens: { hasNonce: () => false, verify: () => null },
  getInstance: (id: string) => instances[id],
  getInstancesByApp: (appId: string) => Object.values(instances).filter((i) => i.appId === appId),
  getAllInstances: () => Object.values(instances),
  getManifest: (id: string) => (scopes[id] ? { scopeId: scopes[id] } : undefined),
  isTrustedSystemCopy: (id: string) => scopes[id] === 'system',
  registry: { getById: (id: string) => (scopes[id] ? {} : undefined) },
}) as unknown as ObserverManager;
const SYSTEM = { [NEXUS]: 'system', 'com.other.app': 'user', 'com.aura.terminal': 'system', 'com.aura.settings': 'system' };
const mgr = makeMgr(SYSTEM);
/** `aura dev clone` of the store: same id, user scope, no system copy active. */
const cloneMgr = makeMgr({ ...SYSTEM, [NEXUS]: 'user' });

const authorizer = new Authorizer({
  grants: { get: async () => null } as never,
  declared: () => [],
  appBinding: async (id: string) => ({ scope: SYSTEM[id as keyof typeof SYSTEM], installationId: 'inst-1' }),
});

function deps(mode: string, who: { principal: AccessPrincipal; via: AccessVia }, m: ObserverManager = mgr): GateDeps {
  return {
    authorizer,
    ownerAgent: (p) => isTrustedOwnerAgent(p, m as never),
    mgr: () => m,
    services: () => null,
    redisReady: () => false,
    internalSecret: () => 'internal-secret',
    instanceOwner: (id) => instances[id]?.owner ?? null,
    principal: async () => ({ principal: who.principal as never, via: who.via }),
    mode: () => mode,
  };
}

interface Call { method?: string; path: string; route: string; params?: Record<string, string>; body?: unknown }
function ctx(c: Call) {
  const url = new URL(c.path, 'http://shell');
  const request = new Request(url, {
    method: c.method ?? 'GET',
    headers: c.body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(c.body !== undefined ? { body: JSON.stringify(c.body) } : {}),
  });
  return { request, url, routePattern: c.route, params: c.params ?? {}, clientAddress: undefined };
}

function viaOf(p: AccessPrincipal): AccessVia {
  if (p.kind === 'anonymous') return 'none';
  if (p.kind === 'operator') return 'operator-ticket';
  if (p.kind === 'user') return ('through' in p && p.through) ? 'gateway' : 'login-session';
  return 'instance-token';
}

async function gate(mode: string, principal: AccessPrincipal, call: Call, via: AccessVia = viaOf(principal), m: ObserverManager = mgr): Promise<string> {
  const r = await accessGate(ctx(call), deps(mode, { principal, via }, m));
  if (!r.refused) return 'pass';
  const body = await r.refused.json() as { error: string };
  return `${r.refused.status} ${body.error}`;
}

const MODES = ['off', 'report', 'enforce'] as const;
const CATALOG = { path: '/api/nexus', route: '/api/nexus' };
const REFRESH = { path: '/api/nexus?refresh=1', route: '/api/nexus' };

// ── the route manifest ──────────────────────────────────────────────────────

test('manifest: GET /api/nexus is the owner or the Nexus system copy itself, held in every mode; ?refresh=1 is the owner\'s', () => {
  const r = M.routes['/api/nexus']?.methods?.GET;
  assert.ok(r);
  assert.deepEqual([...r.allow], ['own-instance', 'owner']);
  assert.equal(r.target, 'app');
  assert.equal(r.systemApp, NEXUS, 'own-instance means exactly the Nexus system copy');
  assert.equal(r.guard, 'rule');
  assert.equal(r.delegable, undefined, 'never reachable by a delegated call');
  const v = M.routes['/api/nexus']?.variants?.find((x) => x.id === 'refresh');
  assert.ok(v);
  assert.deepEqual([...v.rule.allow], ['owner']);
  assert.equal(v.rule.guard, 'rule');
  const picked = candidateRules(M, { route: '/api/nexus', handlers: ['GET'] }, 'GET', { query: new URLSearchParams('refresh=1'), namespace: null, params: {} });
  assert.deepEqual(picked.map((c) => c.variant), ['refresh']);
  // The other store routes keep the owner's rules (unchanged by RP35-P1).
  assert.deepEqual([...effectiveRule(M, { route: '/api/nexus/status', handlers: ['GET'] }, 'GET')!.allow], ['owner']);
  assert.deepEqual([...effectiveRule(M, { route: '/api/nexus/installed', handlers: ['GET'] }, 'GET')!.allow], ['owner']);
});

// ── the access gate (what the report counts and enforce answers) ────────────

test('RP35-P1: the Nexus SSR fetch by its own instance token is a scoped catalog read, allowed in every mode (no wrong-principal)', async () => {
  for (const mode of MODES) {
    assert.equal(await gate(mode, inst(NEXUS), CATALOG), 'pass', `${mode} nexus instance token`);
    assert.equal(await gate(mode, owner, CATALOG), 'pass', `${mode} owner`);
    assert.equal(await gate(mode, ownerThrough(NEXUS), CATALOG), 'pass', `${mode} owner through Nexus (D45)`);
    assert.equal(await gate(mode, operator, CATALOG), 'pass', `${mode} operator`);
    assert.equal(await gate(mode, inst('com.aura.terminal'), CATALOG), 'pass', `${mode} owner agent (D29)`);
  }
});

test('RP35-P1: the decision the access report records is allow own-instance, never the owner level', async () => {
  const d = createDecide({ authorizer, ownerAgent: (p) => isTrustedOwnerAgent(p, mgr as never) });
  const rule = M.routes['/api/nexus']!.methods!.GET!;
  const snapshot = { method: 'GET', pathname: '/api/nexus', search: '', routePattern: '/api/nexus', params: {} } as never;
  for (const strict of [false, true]) {
    const r = await decideRule(d, mgr, rule, null, { snapshot, principal: inst(NEXUS), via: 'instance-token', surface: 'api', subject: '/api/nexus', method: 'GET', strict });
    assert.deepEqual(r, { outcome: 'allow', reason: 'own-instance' }, `strict=${strict}`);
  }
});

test('RP35-P1: every other app, a member, a clone and a non-token Nexus caller are refused in every mode (fail closed)', async () => {
  for (const mode of MODES) {
    assert.equal(await gate(mode, inst('com.other.app'), CATALOG), '403 access-denied', `${mode} another app`);
    assert.equal(await gate(mode, inst('com.aura.settings'), CATALOG), '403 access-denied', `${mode} Settings is not the store`);
    assert.equal(await gate(mode, member, CATALOG), '403 access-denied', `${mode} member`);
    assert.equal(await gate(mode, anon, CATALOG), '401 unauthenticated', `${mode} anonymous`);
    assert.equal(await gate(mode, inst(NEXUS), CATALOG, 'instance-token', cloneMgr), '403 access-denied', `${mode} a same-id clone`);
  }
});

test('RP35-P1: forcing a refresh stays the owner\'s, in every mode', async () => {
  for (const mode of MODES) {
    assert.equal(await gate(mode, inst(NEXUS), REFRESH), '403 access-denied', `${mode} nexus instance token`);
    assert.equal(await gate(mode, inst('com.other.app'), REFRESH), '403 access-denied', `${mode} another app`);
    assert.equal(await gate(mode, owner, REFRESH), 'pass', `${mode} owner`);
    assert.equal(await gate(mode, ownerThrough(NEXUS), REFRESH), 'pass', `${mode} owner through Nexus`);
  }
});

test('RP35-P1: private store data and every store mutation still need the owner (enforce)', async () => {
  const owned: Call[] = [
    { path: '/api/nexus/status', route: '/api/nexus/status' },
    { path: '/api/nexus/installed', route: '/api/nexus/installed' },
    { path: '/api/nexus/sources', route: '/api/nexus/sources' },
    { path: '/api/nexus/search?q=x', route: '/api/nexus/search' },
    { method: 'POST', path: '/api/nexus/install', route: '/api/nexus/install', body: { ref: 'io.x.y' } },
    { method: 'POST', path: '/api/nexus/update/io.x.y', route: '/api/nexus/update/[id]', params: { id: 'io.x.y' }, body: {} },
    { method: 'POST', path: '/api/nexus/uninstall/io.x.y', route: '/api/nexus/uninstall/[id]', params: { id: 'io.x.y' }, body: {} },
    { method: 'POST', path: '/api/nexus/publish', route: '/api/nexus/publish', body: {} },
    { method: 'POST', path: '/api/nexus/sources', route: '/api/nexus/sources', body: {} },
  ];
  for (const call of owned) {
    const label = `${call.method ?? 'GET'} ${call.route}`;
    assert.equal(await gate('enforce', inst(NEXUS), call), '403 access-denied', `${label}: the Nexus token alone`);
    assert.equal(await gate('enforce', inst('com.other.app'), call), '403 access-denied', `${label}: another app`);
    assert.equal(await gate('enforce', owner, call), 'pass', `${label}: owner`);
  }
});

// ── the handler's own check and the data classes ────────────────────────────

const access = (principal: AccessPrincipal, via: AccessVia = viaOf(principal)): VerifiedIdentity => ({ principal, via } as VerifiedIdentity);

test('catalogViewOf: owner level reads everything, the Nexus system token the catalog view, anyone else is refused', () => {
  const view = (a: VerifiedIdentity | null, m: ObserverManager = mgr) => {
    const r = catalogViewOf(a, m as never);
    return 'view' in r ? r.view : r.status;
  };
  assert.equal(view(access(owner)), 'owner');
  assert.equal(view(access(operator)), 'owner');
  assert.equal(view(access(ownerThrough(NEXUS))), 'owner', 'the owner\'s SSR claim (D45)');
  assert.equal(view(access(inst('com.aura.terminal'))), 'owner', 'trusted owner agent (D29)');
  assert.equal(view(access(inst(NEXUS))), 'catalog');
  assert.equal(view(access(inst(NEXUS), 'gateway')), 403, 'not by its own instance token');
  assert.equal(view(access(inst(NEXUS, 'com.aura.nexus-1', { sidecar: 'x' } as never))), 403, 'a sidecar token');
  assert.equal(view(access(inst(NEXUS, 'com.aura.nexus-1', { delegation: { provider: 'p' } } as never))), 403, 'a delegated call');
  assert.equal(view(access(inst(NEXUS)), cloneMgr), 403, 'a same-id clone');
  assert.equal(view(access(inst('com.other.app'))), 403);
  assert.equal(view(access(member)), 403);
  assert.equal(view(access(anon, 'none')), 401);
  assert.equal(view(null), 401, 'no verdict: fail closed');
});

const entry = (id: string, sourceName: string, categories: string[] = []) => ({
  id, name: id, sourceName, sourceKind: sourceName === 'seed' ? 'seed' : 'oci', categories,
  install: { status: 'installed' }, installed: true, installedVersion: '1.0.0', installing: false,
});
const cat = {
  schema: 1,
  apps: [entry('io.pub.a', 'public', ['tools']), entry('io.priv.b', 'corp', ['secret-cat']), entry('io.seed.c', 'seed')],
  featured: ['io.pub.a', 'io.priv.b'],
  categories: [{ slug: 'tools', label: 'Tools' }, { slug: 'secret-cat', label: 'Secret' }, { slug: 'games', label: 'Games' }],
  sources: [
    { name: 'public', kind: 'oci', ok: false, apps: 1, error: 'dial tcp 10.0.0.5:443: timeout (using stale cache)', fetchedAt: 1000, stale: true },
    { name: 'corp', kind: 'oci', ok: true, apps: 1, fetchedAt: 500 },
  ],
  syncedAt: 500,
  stale: true,
} as unknown as Catalog;

test('publicSourceNames: an allowlist of sources read with no credential at all', () => {
  const auth = { type: 'basic', username: 'u', secret: 'NEXUS_SRC_CORP_PASSWORD' };
  const pub = publicSourceNames({ schema: 1, sources: [
    { name: 'public', kind: 'oci', url: 'https://reg.example', priority: 0 },
    { name: 'bare-host', kind: 'oci', url: 'reg2.example:5000', priority: 0 },
    { name: 'corp', kind: 'oci', url: 'https://reg.corp', priority: 1, auth },
    { name: 'corp-twin', kind: 'oci', url: 'https://reg.corp/other', priority: 1 },
    { name: 'oci-cred', kind: 'oci', url: 'https://u:p@reg3.example', priority: 1 },
    { name: 'official', kind: 'git-index', url: OFFICIAL_INDEX_URL, priority: 2 },
    { name: 'yaml', kind: 'git-index', url: 'https://idx.example/store/index.yaml', priority: 2 },
    { name: 'yaml-cred', kind: 'git-index', url: 'https://user:tok@idx.example/index.yaml', priority: 2 },
    { name: 'cloned', kind: 'git-index', url: 'https://git.example/team/index.git', priority: 2 },
    { name: 'ssh', kind: 'git-index', url: 'git@git.example:team/index.git', priority: 2 },
    { name: 'gitapp', kind: 'git-app', url: 'https://git.example/team/app.git', priority: 3 },
  ] } as never);
  assert.deepEqual([...pub].sort(), ['bare-host', 'official', 'public', 'yaml'].sort());
});

test('generalCatalog: no install state, only public sources and the seed, no source error; categories and freshness from them only', () => {
  const out = generalCatalog(cat, new Set(['public']));
  assert.equal(out.access, 'catalog');
  assert.deepEqual(out.apps.map((a) => a.id), ['io.pub.a', 'io.seed.c']);
  for (const a of out.apps) for (const f of ['install', 'installed', 'installedVersion', 'installing']) assert.ok(!(f in a), `${a.id} ${f}`);
  assert.deepEqual(out.featured, ['io.pub.a']);
  assert.deepEqual(out.categories.map((c) => c.slug), ['tools'], 'no category only a private app (or nobody) uses');
  assert.deepEqual(out.sources, [{ name: 'public', kind: 'oci', ok: false, apps: 1, fetchedAt: 1000, stale: true }]);
  assert.equal(out.syncedAt, 1000, 'not the private source\'s sync time');
  assert.equal(out.stale, true);
  assert.equal(JSON.stringify(out).includes('10.0.0.5'), false, 'no source error text');
  assert.equal(JSON.stringify(out).includes('corp'), false);
  // An owner's private source named "seed" is not the bundled seed.
  const named = generalCatalog({ ...cat, apps: [...cat.apps, entry('io.priv.seedname', 'x')].map((a) => (a.id === 'io.priv.seedname' ? { ...a, sourceName: 'seed', sourceKind: 'oci' } : a)) } as Catalog, new Set(['public']));
  assert.equal(named.apps.some((a) => a.id === 'io.priv.seedname'), false);
  const none = generalCatalog(cat, new Set());
  assert.deepEqual(none.apps.map((a) => a.id), ['io.seed.c']);
  assert.deepEqual([none.sources, none.syncedAt, none.stale], [[], undefined, undefined]);
});

test('paging: absent is the whole list; limit/offset page it; bad values are refused', () => {
  assert.equal(pageOf(new URL('http://s/api/nexus')), null);
  assert.deepEqual(pageOf(new URL('http://s/api/nexus?limit=2')), { offset: 0, limit: 2 });
  assert.ok('error' in (pageOf(new URL('http://s/api/nexus?limit=0')) as object));
  assert.ok('error' in (pageOf(new URL('http://s/api/nexus?limit=501')) as object));
  assert.ok('error' in (pageOf(new URL('http://s/api/nexus?offset=-1')) as object));
  const doc = { apps: [1, 2, 3] };
  assert.equal(paged(doc, null), doc);
  assert.deepEqual(paged(doc, { offset: 0, limit: 2 }), { apps: [1, 2], page: { offset: 0, limit: 2, total: 3, next: 2 } });
  assert.deepEqual(paged(doc, { offset: 2, limit: 2 }), { apps: [3], page: { offset: 2, limit: 2, total: 3, next: null } });
});
