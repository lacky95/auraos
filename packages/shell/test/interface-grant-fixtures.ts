// D112 WP2 test fixtures: a small live system for the interface-grant tests
// (interface-grant-decide, interface-grant-onward). Not a test file itself.
import { Authorizer } from '@aura/core';
import type { AccessPrincipal, GrantRecord, InstancePrincipal } from '@aura/core';
import type { GateDeps } from '../src/lib/access/enforce.ts';
import { isTrustedOwnerAgent } from '../src/lib/access/identify.ts';
import { interfaceGrantForInput, openInterfaceAt, protectedProvider, type InterfaceGrantDeps } from '../src/lib/access/interfaceGrants.ts';
import type { ObserverManager } from '../src/lib/access/observer.ts';
import type { AccessVia } from '../src/lib/access/types.ts';

export const SHELL = 'com.aura.aurashelld';
export const ADDRESS = '/api/mcp/shell';
export const PERMISSION = 'interface.use:com.aura.aurashelld/shell';
export const CONSUMER = 'io.lakner.chatgpt';

/** A small live system: aurashelld (system, offers `shell` for delegation), the Terminal, the consumer and a bystander app. */
export function world() {
  const manifests: Record<string, Record<string, unknown>> = {
    [SHELL]: { id: SHELL, provides: [{ name: 'shell', kind: 'http/mcp', address: ADDRESS, delegation: { never: ['stop_process'] } }], consumes: [] },
    'com.aura.terminal': { id: 'com.aura.terminal', provides: [{ name: 'terminal', kind: 'http/mcp', address: '/mcp/terminal' }], consumes: [] },
    [CONSUMER]: { id: CONSUMER, provides: [], consumes: [{ name: 'shell', kind: 'http/mcp', appId: SHELL }, { name: 'terminal', kind: 'http/mcp', appId: 'com.aura.terminal' }] },
    'com.other.app': { id: 'com.other.app', provides: [], consumes: [{ name: 'shell', kind: 'http/mcp', appId: SHELL }] },
    // IR-3: the Console (the owner's collected logs) is a protected target like the owner agents.
    'com.aura.console': { id: 'com.aura.console', provides: [], consumes: [] },
  };
  const scopes: Record<string, string> = { [SHELL]: 'system', 'com.aura.terminal': 'system', [CONSUMER]: 'user', 'com.other.app': 'user', 'com.aura.console': 'system' };
  const installations: Record<string, string | null> = { [SHELL]: 'inst-p1', 'com.aura.terminal': 'inst-t1', [CONSUMER]: 'inst-c1', 'com.other.app': 'inst-o1', 'com.aura.console': 'inst-k1' };
  const instances: Record<string, { appId: string; instanceId: string; owner?: string; inPool?: boolean; sandbox?: string }> = {
    [`${SHELL}-1`]: { appId: SHELL, instanceId: `${SHELL}-1`, owner: 'default', sandbox: 'container' },
    'com.aura.terminal-1': { appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-1', owner: 'default', sandbox: 'container' },
    [`${CONSUMER}-1`]: { appId: CONSUMER, instanceId: `${CONSUMER}-1`, owner: 'default', sandbox: 'container' },
    [`${CONSUMER}-2`]: { appId: CONSUMER, instanceId: `${CONSUMER}-2`, owner: 'member1', sandbox: 'container' },
    'com.other.app-1': { appId: 'com.other.app', instanceId: 'com.other.app-1', owner: 'default', sandbox: 'container' },
  };
  const records = new Map<string, GrantRecord>();
  const keyOf = (subject: string, permission: string, user: string) => `${subject}|${permission}|${user}`;
  const grant = (over: Partial<GrantRecord> = {}, subject = CONSUMER, user = 'default') => {
    const rec = {
      subject: { kind: 'app', id: subject }, permission: PERMISSION, scope: { kind: 'user', id: user },
      appScope: scopes[subject], installationId: installations[subject],
      interface: { provider: SHELL, name: 'shell', kind: 'http/mcp', providerInstallationId: 'inst-p1' },
      tools: ['focus_window', 'list_windows', 'stop_process'], expiresAt: null, approval: 'ap-1',
      grantedAt: 1, grantedBy: { kind: 'user', id: 'default' },
      ...over,
    } as unknown as GrantRecord;
    records.set(keyOf(subject, rec.permission, user), rec);
    return rec;
  };
  const state = { enabled: true, now: 1_000_000, relayKeys: {} as Record<string, Buffer> };
  /** D113: runtime registrations (POST /api/interfaces), as the registry lists them. */
  const runtime: Array<{ appId: string; name: string; kind: string; address: string; access?: string; source: 'runtime' }> = [];
  const mgr = {
    interfaces: { list: (f: { appId?: string } = {}) => runtime.filter((r) => !f.appId || r.appId === f.appId) },
    tokens: { hasNonce: () => false, verify: () => null },
    getInstance: (id: string) => instances[id],
    getInstancesByApp: (appId: string) => Object.values(instances).filter((i) => i.appId === appId),
    getAllInstances: () => Object.values(instances),
    getManifest: (id: string) => manifests[id],
    getManifests: () => Object.values(manifests) as Array<{ id: string }>,
    getActivity: (id: string) => (id === 'act-term' ? { appId: 'com.aura.terminal', parentInstanceId: 'com.aura.terminal-1' }
      : id === 'act-other' ? { appId: 'com.other.app', parentInstanceId: 'com.other.app-1' } : undefined),
    isTrustedSystemCopy: (id: string) => scopes[id] === 'system',
    appGrantBinding: async (id: string) => ({ scope: scopes[id], installationId: installations[id] ?? null }),
    installationIdOf: async (id: string) => installations[id] ?? null,
    relayKey: (id: string) => state.relayKeys[id] ?? null,
    registry: { getById: (id: string) => manifests[id], getScopeId: (id: string) => scopes[id] },
  };
  const grantDeps: InterfaceGrantDeps = {
    now: () => state.now,
    enabled: async () => state.enabled,
    grants: { get: async (s, permission, scope) => records.get(keyOf(s.id, permission, (scope as { id: string }).id)) ?? null },
    mgr: mgr as unknown as InterfaceGrantDeps['mgr'],
  };
  const declared: Record<string, string[]> = { [CONSUMER]: ['system.notifications'], 'com.other.app': [], [SHELL]: ['system.notifications'], 'com.aura.terminal': [], 'com.aura.console': [] };
  const authorizer = new Authorizer({
    grants: { get: async () => null } as never,
    declared: (id: string) => declared[id],
    appBinding: async (id: string) => ({ scope: scopes[id], installationId: installations[id] ?? null }),
  });
  return { manifests, scopes, installations, instances, records, grant, state, mgr, grantDeps, authorizer, runtime };
}

export type World = ReturnType<typeof world>;

export const instancePrincipal = (appId: string, instanceId: string, extra: Partial<InstancePrincipal> = {}): InstancePrincipal =>
  ({ kind: 'instance', appId, instanceId, userId: 'default', verification: 'verified', ...extra });

export function gateDeps(w: World, who: { principal: AccessPrincipal; via: AccessVia; relayedFor?: 'owner' }): GateDeps {
  return {
    authorizer: w.authorizer,
    ownerAgent: (p, opts) => isTrustedOwnerAgent(p, w.mgr as never, opts),
    interfaceGrant: (input) => interfaceGrantForInput(input, w.grantDeps),
    trustedProvider: (appId) => appId === SHELL && w.scopes[appId] === 'system',
    protectedProvider: (appId) => protectedProvider(appId, w.mgr),
    openInterface: (appId, path) => openInterfaceAt(appId, path, w.mgr),
    mgr: () => w.mgr as unknown as ObserverManager,
    services: () => null,
    redisReady: () => false,
    internalSecret: () => 'secret',
    principal: async () => ({ principal: who.principal as never, via: who.via, ...(who.relayedFor ? { relayedFor: who.relayedFor } : {}) }),
    mode: () => 'enforce',
  };
}

export function ctx(path: string, route: string, params: Record<string, string> = {}, method = 'POST') {
  const url = new URL(path, 'http://shell');
  return { request: new Request(url, { method }), url, routePattern: route, params, clientAddress: undefined };
}
