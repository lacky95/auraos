// D164: /api/os/system-name, the readable name of this Aura.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { systemNameRequest, type SystemNameDeps } from '../src/lib/systemName.ts';

const SYS = '6f1c0c2e-3b1a-4e55-9d2b-0a1b2c3d4e5f';
function deps(principal: unknown) {
  let name: string | null = 'lunar-rover';
  const audits: Array<{ by: { kind: string }; action: string; detail?: Record<string, unknown> }> = [];
  const d: SystemNameDeps = {
    resolve: async () => ({ principal, via: 'login-session' }) as never,
    get: () => name, pick: () => (name = 'azure-lynx'), release: () => { name = null; },
    set: (n) => { if (n !== 'golden-dune') return false; name = n as string; return true; },
    systemId: () => SYS, audit: async (e) => audits.push(e as never),
  };
  return { d, audits };
}
const owner = { kind: 'user', userId: 'u1', role: 'owner', sessionId: 'sess-secret-id' };
const req = (method: string, body?: string) => new Request('http://shell.test/api/os/system-name', { method, ...(body === undefined ? {} : { body }) });

test('read, pick, set and release; every change is audited with the old and new name', async () => {
  const { d, audits } = deps(owner);
  const ask = async (m: string, b?: string) => (await (await systemNameRequest(req(m, b), d)).json()) as { name: string | null; systemId: string };
  assert.deepEqual(await ask('GET'), { name: 'lunar-rover', systemId: SYS });
  assert.equal(audits.length, 0);
  assert.equal((await ask('POST')).name, 'azure-lynx');
  assert.equal((await ask('PUT', '{"name":"golden-dune"}')).name, 'golden-dune');
  assert.equal((await ask('DELETE')).name, null);
  assert.deepEqual(audits.map((a) => [a.by.kind, a.action, a.detail]), [
    ['user', 'system.name-changed', { previous: 'lunar-rover', name: 'azure-lynx' }],
    ['user', 'system.name-changed', { previous: 'azure-lynx', name: 'golden-dune' }],
    ['user', 'system.name-changed', { previous: 'golden-dune', name: null }],
  ]);
});

test('a name outside the lists or a broken body is refused, unchanged and unaudited', async () => {
  const { d, audits } = deps(owner);
  for (const b of ['{"name":"blue-lake"}', '{}', 'null', '{', '']) assert.equal((await systemNameRequest(req('PUT', b), d)).status, 400, b);
  assert.equal(d.get(), 'lunar-rover');
  assert.equal(audits.length, 0);
});

test('a change by an agent in the Terminal is not recorded as the owner', async () => {
  const { d, audits } = deps({ kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-1' });
  await systemNameRequest(req('POST'), d);
  assert.equal(audits[0]!.by.kind, 'system');
  assert.equal(audits[0]!.detail!['through'], 'com.aura.terminal');
});

test('HEAD and any other method only read: no new name, no audit entry', async () => {
  const { d, audits } = deps(owner);
  assert.equal((await systemNameRequest(req('HEAD'), d)).status, 200);
  assert.equal((await systemNameRequest(req('PATCH', '{}'), d)).status, 405);
  assert.equal(d.get(), 'lunar-rover');
  assert.equal(audits.length, 0);
});
