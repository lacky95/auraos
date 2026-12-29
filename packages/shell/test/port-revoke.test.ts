// Revoking apps.port closes what the app has open now, for each instance; what could not be closed is in
// the answer (the CLI warns with it).
//
//   node tools/run-tests.mjs --only=shell
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operatorRequestSubject } from '@aura/core/setup-tickets';
import { POST } from '../src/pages/api/admin/manifest-edit.ts';

const G = globalThis as unknown as Record<string, unknown>;
const MANAGER = '__aura_app_manager__';
const AUTH_SERVICES = '__auraAuthServices';
const saved = { [MANAGER]: G[MANAGER], [AUTH_SERVICES]: G[AUTH_SERVICES] };
const root = mkdtempSync(join(tmpdir(), 'aura-port-revoke-'));
after(() => { Object.assign(G, saved); rmSync(root, { recursive: true, force: true }); });

const APP = 'com.acme.ports';
let closed: string[] = [];
let fails = false;
let reloadFails = false;
G[AUTH_SERVICES] = {
  version: Number.MAX_SAFE_INTEGER, apiKeys: { verify: async () => null }, audit: { record: async () => {} },
  setupTickets: { peek: async () => ({ subject: operatorRequestSubject('POST', '/api/admin/manifest-edit') }) },
};
G[MANAGER] = {
  registry: { getScopeId: () => 'user', getAppDir: () => join(root, APP) },
  installationIdOf: async () => 'i-1',
  getDataDir: () => join(root, 'data'), reloadManifest: () => { if (reloadFails) throw new Error('no reload'); },
  getInstancesByApp: () => [{ instanceId: `${APP}-1` }, { instanceId: `${APP}-2` }],
  effectiveManifest: () => undefined, permissions: { hasPermission: () => true },
  portExpose: { revoke: (id: string) => { if (fails && id.endsWith('-1')) throw new Error(`still open on ${id}: into-1: docker says no`); closed.push(id); } },
};

async function edit(action: string, permission: string): Promise<Record<string, unknown>> {
  closed = [];
  const res = await POST({ request: new Request('http://x/api/admin/manifest-edit', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-aura-operator': 'AAAAA-AAAAA-AAAAA-AAAAA' },
    body: JSON.stringify({ appId: APP, action, permission }),
  }) } as never) as Response;
  const body = await res.json() as Record<string, unknown>;
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

test('removing apps.port closes the exposures of every instance, also when the reload fails; a failure is told', async () => {
  mkdirSync(join(root, APP), { recursive: true });
  writeFileSync(join(root, APP, 'app.manifest.json'), JSON.stringify({ id: APP, name: 'Ports', version: '1.0.0', permissions: ['apps.port', 'apps.read'] }));
  await edit('remove-permission', 'apps.read');
  assert.deepEqual(closed, [], 'another permission leaves them');

  reloadFails = fails = true;
  const failed = await edit('remove-permission', 'apps.port');
  assert.deepEqual([failed['changed'], failed['reloaded']], [true, false]);
  assert.deepEqual(closed, [`${APP}-2`], 'one that fails does not keep the others open');
  assert.deepEqual(failed['portsStillOpen'], [`still open on ${APP}-1: into-1: docker says no`]);

  reloadFails = fails = false;
  const again = await edit('remove-permission', 'apps.port');
  assert.equal(again['changed'], false, 'already revoked');
  assert.deepEqual(closed, [`${APP}-1`, `${APP}-2`], 'the same revoke again closes what was left');
  assert.equal('portsStillOpen' in again, false);

  await edit('add-permission', 'apps.port');
  assert.deepEqual(closed, []);
});
