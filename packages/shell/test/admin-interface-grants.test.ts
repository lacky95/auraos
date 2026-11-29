// D112 WP5: the owner's view of interface grants in GET /api/admin/grants
// (Settings, `aura get grants`): every record with the kernel's own verdict,
// suspended and expired included; narrowing removes tools, never adds.
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import { interfaceGrantRows, narrowedTools, type InterfaceGrantRowDeps } from '../src/pages/api/admin/grants.ts';
import { interfaceGrantFacts, type InterfaceGrantDeps } from '../src/lib/access/interfaceGrants.ts';

const NOW = 1_900_000_000_000;
const PERM = core.interfaceUsePermission('com.aura.aurashelld', 'shell');

function rec(over: Partial<core.GrantRecord> = {}): core.GrantRecord {
  return {
    subject: { kind: 'app', id: 'io.example.chat' },
    permission: PERM,
    scope: { kind: 'user', id: 'default' },
    appScope: 'user',
    installationId: 'ins-consumer',
    grantedAt: NOW - 1000,
    grantedBy: { kind: 'user', userId: 'default' } as never,
    interface: { provider: 'com.aura.aurashelld', name: 'shell', kind: 'http/mcp', providerInstallationId: 'ins-provider' },
    tools: ['focus_window', 'start_app', 'stop_process'],
    expiresAt: NOW + 60_000,
    approval: 'apr_x',
    ...over,
  };
}

type Over = { enabled?: boolean; consumes?: boolean; never?: string[]; delegable?: boolean; providerIns?: string | null; trusted?: boolean };

/** The rows read the kernel's own facts builder; only the app manager underneath is faked. */
function deps(over: Over = {}): InterfaceGrantRowDeps {
  const { enabled = true, consumes = true, never = ['stop_process'], delegable = true, providerIns = 'ins-provider', trusted = true } = over;
  const manifest = (id: string) => id === 'io.example.chat'
    ? { name: 'Chat', consumes: consumes ? [{ name: 'shell', kind: 'http/mcp', appId: 'com.aura.aurashelld' }] : [] }
    : id === 'com.aura.aurashelld'
      ? { name: 'Aura Shell', provides: [{ name: 'shell', kind: 'http/mcp', address: '/api/mcp/shell', ...(delegable ? { delegation: { never } } : {}) }] }
      : null;
  const kernel: InterfaceGrantDeps = {
    now: () => NOW,
    enabled: async () => enabled,
    grants: null,
    mgr: {
      getManifest: manifest,
      isTrustedSystemCopy: (id) => trusted && id === 'com.aura.aurashelld',
      appGrantBinding: async (id) => (id === 'io.example.chat' ? { scope: 'user', installationId: 'ins-consumer' } : { scope: 'system', installationId: providerIns }),
      installationIdOf: async (id) => (id === 'io.example.chat' ? 'ins-consumer' : providerIns),
      getInstance: () => undefined,
    },
  };
  return { manifest, facts: (c, p, n) => interfaceGrantFacts(c, p, n, kernel) };
}

test('an active grant: effective tools leave out the provider\'s never-delegable ones', async () => {
  const [row] = await interfaceGrantRows([rec()], deps());
  assert.equal(row!.status, 'active');
  assert.deepEqual(row!.tools, ['focus_window', 'start_app', 'stop_process']);
  assert.deepEqual(row!.effectiveTools, ['focus_window', 'start_app']);
  assert.equal(row!.appName, 'Chat');
  assert.equal(row!.providerName, 'Aura Shell');
  assert.equal(row!.interface, 'shell');
  assert.equal(row!.userId, 'default');
  assert.equal(row!.expiresAt, NOW + 60_000);
});

test('each inactive state is reported, never as active, with no effective tools', async () => {
  const cases: Array<[string, core.GrantRecord, InterfaceGrantRowDeps]> = [
    ['suspended', rec(), deps({ enabled: false })],
    ['expired', rec({ expiresAt: NOW - 1 }), deps()],
    ['consumer-changed', rec({ installationId: 'ins-old' }), deps()],
    ['provider-changed', rec(), deps({ providerIns: 'ins-new' })],
    ['provider-changed', rec(), deps({ providerIns: null })],
    ['not-delegable', rec(), deps({ delegable: false })],
    ['not-delegable', rec(), deps({ trusted: false })],
    ['undeclared', rec(), deps({ consumes: false })],
    ['no-tools', rec({ tools: ['stop_process'] }), deps()],
  ];
  for (const [want, r, d] of cases) {
    const [row] = await interfaceGrantRows([r], d);
    assert.equal(row!.status, want, want);
    assert.deepEqual(row!.effectiveTools, [], want);
  }
});

test('unreadable facts are reported as unavailable, never as active', async () => {
  const [row] = await interfaceGrantRows([rec()], { manifest: () => null, facts: async () => null });
  assert.equal(row!.status, 'unavailable');
  assert.deepEqual(row!.effectiveTools, []);
  const [thrown] = await interfaceGrantRows([rec()], { manifest: () => null, facts: async () => { throw new Error('down'); } });
  assert.equal(thrown!.status, 'unavailable');
});

test('Never is expiresAt null; other permissions and non-user scopes are not rows', async () => {
  const rows = await interfaceGrantRows([
    rec({ expiresAt: null }),
    { ...rec(), permission: 'notifications.popup', scope: { kind: 'os' } } as core.GrantRecord,
    { ...rec(), scope: { kind: 'os' } } as core.GrantRecord,
  ], deps());
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.expiresAt, null);
  assert.equal(rows[0]!.status, 'active');
});

test('narrowing only removes tools the grant has; the last tool means revoke', () => {
  assert.deepEqual(narrowedTools(['a', 'b', 'c'], ['b']), ['a', 'c']);
  assert.deepEqual(narrowedTools(['a'], ['a']), []);
  assert.ok('error' in (narrowedTools(['a', 'b'], ['x']) as object), 'an unknown tool is refused (nothing is added)');
  assert.ok('error' in (narrowedTools(['a', 'b'], []) as object));
});
