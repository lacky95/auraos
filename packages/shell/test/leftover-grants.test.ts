// A clone or scaffold that lands where a copy was deleted by hand does not get that copy's grants, and ends only the
// revokes of what its own approval listed (lib/approvals/appCreate.ts landSettingsOverlay). Nexus installs: core settings-overlay.test.mjs.
//
//   node tools/run-tests.mjs --only=shell
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '@aura/core';
import { operatorRequestSubject } from '@aura/core/setup-tickets';
import { POST as clone } from '../src/pages/api/admin/clone-app.ts';
import { POST as scaffold } from '../src/pages/api/admin/scaffold.ts';

const G = globalThis as unknown as Record<string, unknown>;
const MANAGER = '__aura_app_manager__';
const AUTH_SERVICES = '__auraAuthServices';
const saved = { manager: G[MANAGER], auth: G[AUTH_SERVICES] };
const root = mkdtempSync(join(tmpdir(), 'leftover-grants-'));
after(() => { G[MANAGER] = saved.manager; G[AUTH_SERVICES] = saved.auth; rmSync(root, { recursive: true, force: true }); });

const GRANTS: core.ManifestOverlay = { v: 1, tools: { add: ['git'], remove: ['rg', 'jq'] }, permissions: { add: ['apps.mount'], remove: ['apps.read', 'apps.port'] } };
/** Declares two of the four revoked items; the others are what only a setup profile adds. */
const manifest = (id: string) => JSON.stringify({ id, name: 'App', version: '1.0.0', tools: ['rg'], permissions: ['apps.read'] });
const LEFT = { v: 1, tools: { add: [], remove: ['jq'] }, permissions: { add: [], remove: ['apps.port'] } };

for (const [name, route, body] of [
  ['clone-app', clone, (id: string) => ({ sourceAppId: 'com.example.source', targetAppId: id })],
  ['scaffold', scaffold, (id: string) => ({ appId: id, scope: 'user', files: [{ relPath: 'app.manifest.json', content: manifest(id) }] })],
] as const) {
  test(`${name}: on an empty target the scope's leftover grants, and the revokes the approval listed, are gone before the app is registered; the other revokes and another scope's stay`, async () => {
    const id = `com.example.${name.replace('-', '')}`;
    const dir = (scope: string, app: string) => join(root, scope, 'apps', app);
    mkdirSync(dir('global', 'com.example.source'), { recursive: true });
    writeFileSync(join(dir('global', 'com.example.source'), 'app.manifest.json'), manifest('com.example.source'));
    mkdirSync(join(root, 'user', 'apps'), { recursive: true });
    const overlays = core.releasePaths.layout(root).overlayApps;
    for (const scope of ['global', 'user'] as const) core.writeManifestOverlay(overlays, scope, id, GRANTS);
    let atRegistration: unknown = 'never registered';
    G[AUTH_SERVICES] = {
      version: Number.MAX_SAFE_INTEGER, apiKeys: { verify: async () => null }, audit: { record: async () => {} },
      setupTickets: { peek: async () => ({ subject: operatorRequestSubject('POST', `/api/admin/${name}`) }) },
    };
    G[MANAGER] = {
      registry: { getScopeId: (a: string) => (a === 'com.example.source' ? 'global' : undefined), getById: (a: string) => (a === 'com.example.source' ? { id: a, scopeId: 'global' } : undefined), getAppDir: (a: string) => dir('global', a) },
      getScopeDefinitions: () => [['system', 0], ['global', 1], ['user', 2]].map(([s, priority]) => (
        { id: s, priority, immutable: s === 'system', appsDir: join(root, String(s), 'apps'), dataDir: join(root, String(s)) })),
      getDataDir: () => root, getInstancesByApp: () => [],
      reloadScopedApp: (a: string) => { atRegistration = core.readManifestOverlay(overlays, 'user', a); },
      syncAppHost: async () => null,
    };
    const send = async () => await route({ request: new Request(`http://x/api/admin/${name}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-aura-operator': 'AAAAA-AAAAA-AAAAA-AAAAA' }, body: JSON.stringify(body(id)),
    }) } as never) as Response;
    // The scope's directory out of sight: not "no copy", so nothing is dropped and nothing lands.
    rmSync(join(root, 'user', 'apps'), { recursive: true });
    const refused = await send();
    assert.equal(refused.status, 500);
    assert.match((await refused.json() as { message: string }).message, /cannot tell whether the user scope holds/);
    assert.deepEqual([core.readManifestOverlay(overlays, 'user', id), existsSync(dir('user', id)), atRegistration], [GRANTS, false, 'never registered']);
    mkdirSync(join(root, 'user', 'apps'));

    const res = await send();
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(existsSync(join(dir('user', id), 'app.manifest.json')));
    assert.deepEqual(atRegistration, LEFT);
    assert.deepEqual(core.readManifestOverlay(overlays, 'global', id), GRANTS);
  });
}
