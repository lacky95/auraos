// POST /api/app-hosts/host-handoff (D11): who may get a manifest host sign-in. The route runs against fakes of
// the AppManager, the App Host services and the auth singletons; the caller is a signed gateway claim, as the
// router sends it from an app's own App Host page.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { GATEWAY_IDENTITY_HEADER } from '@aura/core/host-rules';
import { createAppHostAuth } from '../server/app-host-auth.mjs';
import { signGatewayClaim } from '../server/gateway-identity.mjs';
import { POST } from '../src/pages/api/app-hosts/host-handoff.ts';

const PATH = '/api/app-hosts/host-handoff';
const BASE = 'desk.example';
const INSTALL = '33333333-3333-4333-8333-333333333333';
const APP = 'io.acme.board';
const OTHER = 'io.acme.other';

const slotOf = (slot: number, label: string, instanceId: string | null) => ({ slot, label, instanceId, assignedAt: 1 });
let slots: any[];
const record = () => ({ installationId: INSTALL, appId: APP, instanceScope: { kind: 'user', userId: 'default' }, baseName: 'board1234', state: 'active', slots, createdAt: 1 });
let extraLabels: Record<string, unknown>;
let liveSessions: Set<string>;
/** The session record's role per sid (default the owner): what the real sessionLive answers. */
let roles: Record<string, string>;
const manifests: Record<string, any> = {
  [APP]: { id: APP, hosts: [{ name: 'board', service: 'worker' }] },
  [OTHER]: { id: OTHER, hosts: [{ name: 'otherhost', service: 'worker' }] },
};
const instances: Record<string, any> = {
  [APP]: { instanceId: APP, appId: APP },
  [`${APP}-2`]: { instanceId: `${APP}-2`, appId: APP },
};

const g = globalThis as Record<string | symbol, unknown>;
g.__aura_app_manager__ = {
  getInstance: (id: string) => instances[id],
  getManifest: (id: string) => manifests[id],
  getManifests: () => Object.values(manifests),
};
const auth = createAppHostAuth({ secret: Buffer.alloc(32, 3) });
g[Symbol.for('aura.appHosts.auth')] = auth;
g[Symbol.for('aura.appHosts.services')] = {
  registry: {
    resolveLabel: async (label: string) => {
      if (extraLabels[label]) return extraLabels[label];
      const slot = slots.find((s) => s.label === label);
      return slot ? { status: 'active', record: record(), slot } : { status: 'unknown' };
    },
  },
  sessionLive: async (sid: string) => (liveSessions.has(sid) ? { role: roles[sid] ?? 'owner' } : false),
};

beforeEach(() => {
  slots = [slotOf(1, 'board1234', APP), slotOf(2, 'board1234x2', `${APP}-2`)];
  extraLabels = {};
  liveSessions = new Set(['sess-1']);
  roles = {};
});

function claim(over: Record<string, unknown> = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return {
    v: 1, appId: APP, installationId: INSTALL, instanceId: APP, label: 'board1234', slot: 1,
    origin: `http://board1234--${BASE}`, userId: 'default', sid: 'sess-1', method: 'POST', path: PATH,
    iat, exp: iat + 30, ...over,
  };
}

async function call(body: unknown, c: Record<string, unknown> | null = claim()) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  // Some cases sign a deliberately incomplete claim.
  if (c) headers[GATEWAY_IDENTITY_HEADER] = signGatewayClaim(c as never);
  const request = new Request(`http://127.0.0.1:3000${PATH}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const res = await (POST as any)({ request });
  return { status: res.status as number, json: await res.json().catch(() => null) as any };
}

test('the app page gets a one-time URL for its own host, slot 1', async () => {
  const r = await call({ name: 'board', path: '/s/r1' });
  assert.equal(r.status, 200);
  assert.equal(r.json.origin, `http://board--${BASE}`);
  const u = new URL(r.json.url);
  assert.equal(u.pathname, '/_aura/handoff');
  assert.equal(u.searchParams.get('next'), '/s/r1');
  const entry = auth.consumeCode(u.searchParams.get('code'), { aud: `http://board--${BASE}`, label: 'board' });
  assert.deepEqual(
    [entry?.claim.host, entry?.claim.slot, entry?.claim.sid, entry?.claim.installationId],
    [{ name: 'board', instanceId: APP }, 1, 'sess-1', INSTALL],
  );
});

test('slot 2 gets the slot-2 host, bound to its own instance', async () => {
  const r = await call({ name: 'board', path: '/' }, claim({ instanceId: `${APP}-2`, label: 'board1234x2', slot: 2, origin: `http://board1234x2--${BASE}` }));
  assert.equal(r.status, 200);
  assert.equal(r.json.origin, `http://boardx2--${BASE}`);
  const code = new URL(r.json.url).searchParams.get('code');
  assert.equal(auth.consumeCode(code, { aud: `http://boardx2--${BASE}`, label: 'boardx2' })?.claim.host?.instanceId, `${APP}-2`);
});

test('another app\'s host name is not declared by the caller', async () => {
  assert.equal((await call({ name: 'otherhost', path: '/' })).status, 404);
  assert.equal((await call({ name: 'nothing', path: '/' })).status, 404);
});

test('a claim whose slot the registry no longer gives this instance is refused', async () => {
  slots = [slotOf(1, 'board1234', `${APP}-2`)];
  assert.equal((await call({ name: 'board', path: '/' })).status, 409);
  // A claim naming another installation for the label.
  slots = [slotOf(1, 'board1234', APP)];
  assert.equal((await call({ name: 'board', path: '/' }, claim({ installationId: '44444444-4444-4444-8444-444444444444' }))).status, 409);
});

test('an ended owner session gets no sign-in', async () => {
  liveSessions.clear();
  assert.equal((await call({ name: 'board', path: '/' })).status, 401);
});

test('no gateway claim, a forged or another route\'s claim: refused', async () => {
  assert.equal((await call({ name: 'board', path: '/' }, null)).status, 403);
  assert.equal((await call({ name: 'board', path: '/' }, claim({ path: '/api/apps' }))).status, 403);
  assert.equal((await call({ name: 'board', path: '/' }, claim({ instanceId: 'io.acme.gone' }))).status, 403);
  assert.equal((await call({ name: 'board', path: '/' }, claim({ sid: undefined }))).status, 403);
});

test('an off-site or reserved return path is refused', async () => {
  for (const path of ['//evil.example/', 'https://evil.example/', '/_aura/os/api/apps', 'x']) {
    assert.equal((await call({ name: 'board', path })).status, 400, path);
  }
});

test('a host label a registry label holds is refused', async () => {
  extraLabels.board = { status: 'active', record: { ...record(), appId: OTHER }, slot: slotOf(1, 'board', 'io.acme.other') };
  assert.equal((await call({ name: 'board', path: '/' })).status, 409);
});

test('owner only for the alpha: a member\'s live session is refused with manifest-host-owner-only', async () => {
  roles['sess-m'] = 'member';
  liveSessions.add('sess-m');
  const r = await call({ name: 'board', path: '/' }, claim({ userId: 'member-1', sid: 'sess-m' }));
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'manifest-host-owner-only');
  // The role is the session record's, never a claim field.
  const forged = await call({ name: 'board', path: '/' }, claim({ userId: 'member-1', sid: 'sess-m', role: 'owner' }));
  assert.deepEqual([forged.status, forged.json.error], [403, 'manifest-host-owner-only']);
  // The owner's session on the same host is served.
  assert.equal((await call({ name: 'board', path: '/' })).status, 200);
});
