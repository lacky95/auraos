// /api/admin/manifest-edit writes the grant to the copy the owner approved, from what is on disk after the
// approval: an uninstall, a new copy or another edit may have come in while the owner decided.
//
//   node tools/run-tests.mjs --only=shell
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '@aura/core';
import type { ApprovalClaim, ApprovalRecord, ApprovalRequest, ApprovalResult } from '@aura/core';
import type { OwnerActionDeps } from '../src/lib/approvals/admin.ts';
import type { CallerPrincipal } from '../src/lib/access/identify.ts';
import { postManifestEdit } from '../src/pages/api/admin/manifest-edit.ts';

const G = globalThis as unknown as Record<string, unknown>;
const MANAGER = '__aura_app_manager__';
const AUTH_SERVICES = '__auraAuthServices';
const saved = { manager: G[MANAGER], auth: G[AUTH_SERVICES] };
const APP = 'com.example.notes';
const OPERATOR = { kind: 'operator', verification: 'verified' } as CallerPrincipal;
const TERMINAL = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-1', userId: 'default', verification: 'verified' } as CallerPrincipal;
const DECIDER = { kind: 'user', userId: 'default', sessionId: 'sess-desk-0001', fresh: true } as const;

const roots: string[] = [];
let root: string;
let overlays: string;
let installations: Map<string, string>;
let audited: Array<{ action: string; outcome?: string }>;
let records: Map<string, ApprovalRecord>;
const NOW = 1_800_000_000_000;
const step = (id: string, event: core.ApprovalEvent): ApprovalResult => {
  const r = records.get(id);
  if (!r) return { ok: false, reason: 'not-found' };
  const t = core.transitionApproval(r, event, NOW);
  if (t.ok) records.set(id, t.record);
  return t;
};
const store = {
  create: async (request: ApprovalRequest) => {
    const record = core.newApprovalRecord(request, core.newApprovalId(), NOW);
    records.set(record.id, record);
    return { ok: true, record };
  },
  get: async (id: string) => records.get(id) ?? null,
  listPending: async () => [...records.values()].filter((r) => r.state === 'pending'),
  consume: async (id: string, claim: ApprovalClaim) => step(id, { type: 'consume', claim }),
  isBlocked: async () => false,
};

const dir = (scope: string) => join(root, scope, 'apps', APP);
/** Install (or, with null, remove) the copy in a scope, as another installation each time. */
function copy(scope: string, installation: string | null) {
  rmSync(dir(scope), { recursive: true, force: true });
  installations.delete(scope);
  if (!installation) return;
  mkdirSync(dir(scope), { recursive: true });
  writeFileSync(join(dir(scope), 'app.manifest.json'), JSON.stringify({ id: APP, name: 'Notes', version: '1.0.0', permissions: ['apps.read'] }));
  installations.set(scope, installation);
}
const visible = () => ['user', 'global', 'system'].find((s) => installations.has(s));
const overlay = (scope: core.ScopeId) => core.readManifestOverlay(overlays, scope, APP);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'manifest-edit-copy-'));
  roots.push(root);
  overlays = core.releasePaths.layout(root).overlayApps;
  installations = new Map(); audited = []; records = new Map();
  copy('global', 'inst-global');
  G[AUTH_SERVICES] = { version: Number.MAX_SAFE_INTEGER, audit: { record: async (e: { action: string; outcome?: string }) => { audited.push(e); } } };
  G[MANAGER] = {
    registry: { getScopeId: () => visible(), getAppDir: () => dir(visible() ?? 'system') },
    installationIdOf: async (_id: string, scope: string) => installations.get(scope) ?? null,
    getDataDir: () => root, reloadManifest: () => {}, getInstancesByApp: () => [], refreshInstanceTools: () => [],
    effectiveManifest: () => undefined, permissions: { hasPermission: () => true },
  };
});
after(() => {
  G[MANAGER] = saved.manager; G[AUTH_SERVICES] = saved.auth;
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** One edit; `meanwhile` runs while the request waits for the owner. */
async function edit(action: string, permission: string, o: { caller?: CallerPrincipal; approval?: string; meanwhile?: () => void } = {}) {
  const deps = (): OwnerActionDeps => ({
    approvals: { store: store as never, appName: () => 'Terminal', audit: async () => {}, tickets: { peek: async () => null, claim: async () => null } },
    authenticate: async () => { o.meanwhile?.(); return o.caller ?? OPERATOR; },
    shellOwner: async () => ({ error: 'no', status: 403 }),
  });
  const res = await postManifestEdit({
    request: new Request('http://shell/api/admin/manifest-edit', {
      method: 'POST', headers: o.approval ? { 'x-aura-approval': o.approval } : {}, body: JSON.stringify({ appId: APP, action, permission }),
    }),
  } as never, deps);
  return { status: res.status, body: await res.json() as Record<string, any> };
}

test('the app is removed while the owner decides: refused, no orphan grant is left', async () => {
  const r = await edit('add-permission', 'apps.mount', { meanwhile: () => copy('global', null) });
  assert.deepEqual([r.status, r.body.error], [409, 'changed-since-approval']);
  assert.equal(overlay('global'), null);
  assert.equal(overlay('system'), null);
  assert.deepEqual(audited.map((e) => [e.action, e.outcome]), [['manifest.add-permission', 'denied']]);
});

test('another copy is the visible one, or another installation took the place: refused, neither gets the grant', async () => {
  for (const meanwhile of [() => copy('user', 'inst-user'), () => { copy('user', null); copy('global', 'inst-global-2'); }]) {
    const r = await edit('add-permission', 'apps.mount', { meanwhile });
    assert.deepEqual([r.status, r.body.error], [409, 'changed-since-approval']);
    assert.deepEqual([overlay('user'), overlay('global')], [null, null]);
  }
});

test('an edit written while the owner decides on another one is kept', async () => {
  const r = await edit('add-permission', 'apps.mount', {
    meanwhile: () => core.writeManifestOverlay(overlays, 'global', APP, { v: 1, permissions: { add: [], remove: ['apps.read'] } }),
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.permissions, ['apps.mount']);
  assert.deepEqual(overlay('global'), { v: 1, permissions: { add: ['apps.mount'], remove: ['apps.read'] } }, 'the revoke of the other edit stays');
});

test('a grant approval names the scope and the installation: it does not work for a copy that landed since', async () => {
  const asked = await edit('add-permission', 'apps.mount', { caller: TERMINAL });
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  const [record] = [...records.values()];
  assert.equal(record!.payloadHash, core.payloadHash({
    appId: APP, scope: 'global', installationId: 'inst-global', action: 'add-permission', permission: 'apps.mount',
  }));
  assert.match(JSON.stringify(asked.body.display), /global scope/, 'the owner sees which copy');
  assert.ok(step(record!.id, { type: 'approve', by: DECIDER }).ok);

  copy('user', 'inst-user');
  const other = await edit('add-permission', 'apps.mount', { caller: TERMINAL, approval: record!.id });
  assert.notEqual(other.status, 200, JSON.stringify(other.body));
  assert.deepEqual([overlay('user'), overlay('global')], [null, null]);

  copy('user', null);
  const own = await edit('add-permission', 'apps.mount', { caller: TERMINAL, approval: record!.id });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.deepEqual(overlay('global'), { v: 1, permissions: { add: ['apps.mount'], remove: [] } });
});
