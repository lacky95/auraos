/**
 * The remote ARI provider wire (ADR 0053/0058 of the native host; ARI §4.1
 * "a provider elsewhere"): a contract leaf, plain data only.
 *
 * A remote provider dials in to the kernel's local endpoint over ONE
 * persistent connection (the server layer carries it as a WebSocket,
 * subprotocol `aura.ari.remote.v1`, one JSON object per text frame) and
 * registers as the runtime it names. The kernel forwards ARI calls to it as
 * data and keeps a mirror of its instances for the synchronous ARI members
 * (remote/index.ts). Nothing here names a provider, a platform or a toolkit.
 *
 * Handshake, in order (any violation: `error` and close):
 *   provider → hello {v, runtime, namespace, key, descriptor, capabilities}
 *   kernel   → challenge {nonce, enrolled}
 *   provider → auth {sig, enrollCode?}     sig = Ed25519 over `signedMessage(runtime, nonce)`
 *   kernel   → ready {runtime, features}
 *   provider → state {instances, health}   (first frame after ready)
 * Then: kernel → call {id, method, params}; provider → result {id, ok, value | error};
 * provider → exit {instanceId, code} | health {health} | state {…} at any time.
 *
 * Catalog (feature `catalog`, additive; ADR 0052 of the native host): a
 * provider whose `ready` lists the feature may publish the apps it offers,
 * `catalog {gen, part, last, entries}`, after its first `state` and again on
 * every change. One snapshot is every frame of one `gen` (strictly
 * increasing per connection), parts 0, 1, … in order, applied on `last`; it
 * replaces the previous one. Entries are untrusted: the kernel projects them
 * through a whitelist (catalog.ts). A provider never sends it to a kernel
 * that did not list the feature.
 *
 * Enrollment (ADR 0058): an unenrolled key is accepted once, with a one-time
 * host-operator code minted for subject `enrollSubject(runtime)`
 * (`aura runtime enroll-code <runtime>`, inside the master container). The
 * durable public key then answers a fresh challenge on every reconnect.
 */

export const REMOTE_PROTOCOL_VERSION = 1;
export const REMOTE_SUBPROTOCOL = 'aura.ari.remote.v1';
/** The kernel endpoint path (server layer). */
export const REMOTE_PATH = '/api/os/runtimes/remote';
/** Largest frame either side sends. */
export const REMOTE_MAX_FRAME = 1024 * 1024;

/** The operator-ticket subject that enrolls a provider for runtime `runtime`. */
export function enrollSubject(runtime: string): string {
  return `runtime.enroll:${runtime}`;
}

/** The bytes a provider signs to answer a challenge (UTF-8). */
export function signedMessage(runtime: string, nonce: string): string {
  return `aura-ari-remote-v1\n${runtime}\n${nonce}`;
}

/** A provider namespace: the app ids it may run start with `<namespace>.`. */
export const REMOTE_NAMESPACE_PATTERN = /^[a-z][a-z0-9]*$/;

/** What a provider declares about itself (stored at enrollment, refreshed by each hello). */
export interface RemoteDescriptor { title: string; description: string; version: string }

/**
 * The capabilities a provider declares. Everything else is fixed by the
 * remote module (no host filesystem, no sessions, sidecars, mounts, ports,
 * pool or usage; instances survive a kernel restart), so a provider cannot
 * claim a group the module does not implement.
 */
export interface RemoteDeclaredCapabilities {
  isolation: 'none' | 'ptrace' | 'namespace' | 'vm' | 'remote';
  /** `host-account`: the provider runs every workload as its own host account (ADR 0078); never a per-app identity. */
  identity: 'none' | 'emulated' | 'enforced' | 'host-account';
  readOnlyBinds: boolean;
}

/** An instance as the provider reports it: opaque ref, token nonce; never a pid or host path. */
export interface RemoteInstance {
  instanceId: string;
  appId: string;
  ref: string;
  tokenNonce: string;
  owner?: string;
}

export interface RemoteHealth {
  status: 'ok' | 'degraded' | 'unavailable';
  checks: Array<{ id: string; ok: boolean; detail?: string }>;
}

/** What this kernel's `ready` lists: the optional wire features it accepts. */
export const REMOTE_FEATURES = ['catalog'] as const;
/** Most entries one catalog snapshot may hold (all parts together). */
export const REMOTE_CATALOG_MAX_ENTRIES = 1024;

/**
 * `lifecycle` params: `{ instanceId, hook, body }`, `body` the app hook's
 * body as plain data, unchanged (`onActivityCreate`: `{ activityId, data?,
 * userId?, intent?, restore?, presentation?, presents? }`, types/activity.ts).
 * A provider that starts one workload per activity starts none when
 * `body.presents` is `'existing-window'`: the activity is opened for a window
 * the instance already has (additive; an older provider ignores it).
 */
export type RemoteMethod = 'spawn' | 'stop' | 'forceKill' | 'lifecycle' | 'removeAllOf';

export type ProviderMessage =
  | { op: 'hello'; v: number; runtime: string; namespace: string; key: string; descriptor: RemoteDescriptor; capabilities: RemoteDeclaredCapabilities }
  | { op: 'auth'; sig: string; enrollCode?: string }
  | { op: 'state'; instances: RemoteInstance[]; health: RemoteHealth }
  | { op: 'result'; id: number; ok: true; value: unknown }
  | { op: 'result'; id: number; ok: false; error: { code: string; message: string } }
  | { op: 'exit'; instanceId: string; code: number | null }
  | { op: 'health'; health: RemoteHealth }
  /** `entries` are raw: validated and projected by catalog.ts. */
  | { op: 'catalog'; gen: number; part: number; last: boolean; entries: unknown[] };

export type KernelMessage =
  | { op: 'challenge'; nonce: string; enrolled: boolean }
  | { op: 'ready'; runtime: string; features: string[] }
  | { op: 'call'; id: number; method: RemoteMethod; params: Record<string, unknown> }
  | { op: 'error'; code: RemoteErrorCode; message: string };

export type RemoteErrorCode = 'bad-request' | 'unauthorized' | 'enrollment-refused' | 'replaced' | 'unsupported-version';

const ID = /^[A-Za-z0-9_.:#-]{1,200}$/;
const RUNTIME = /^[a-z][a-z0-9-]{1,31}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const str = (v: unknown, max = 500): v is string => typeof v === 'string' && v.length <= max;

function health(v: unknown): RemoteHealth | null {
  const h = v as Partial<RemoteHealth> | null;
  if (!h || typeof h !== 'object' || !['ok', 'degraded', 'unavailable'].includes(h.status as string) || !Array.isArray(h.checks)) return null;
  const checks: RemoteHealth['checks'] = [];
  for (const c of h.checks.slice(0, 32)) {
    if (!c || typeof c !== 'object' || !str(c.id, 64) || typeof c.ok !== 'boolean') return null;
    checks.push({ id: c.id, ok: c.ok, ...(str(c.detail) ? { detail: c.detail } : {}) });
  }
  return { status: h.status as RemoteHealth['status'], checks };
}

function instance(v: unknown): RemoteInstance | null {
  const i = v as Partial<RemoteInstance> | null;
  if (!i || typeof i !== 'object' || !str(i.instanceId) || !ID.test(i.instanceId) || !str(i.appId) || !ID.test(i.appId)) return null;
  if (!str(i.ref, 200) || !str(i.tokenNonce, 200) || !i.tokenNonce) return null;
  if (i.owner !== undefined && !str(i.owner, 64)) return null;
  return { instanceId: i.instanceId, appId: i.appId, ref: i.ref, tokenNonce: i.tokenNonce, ...(i.owner ? { owner: i.owner } : {}) };
}

/**
 * A provider frame, validated into plain data, or null (the kernel then
 * refuses with `bad-request`). Unknown fields are dropped.
 */
export function parseProviderMessage(text: string): ProviderMessage | null {
  if (text.length > REMOTE_MAX_FRAME) return null;
  let m: Record<string, unknown>;
  try { m = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  switch (m['op']) {
    case 'hello': {
      const d = m['descriptor'] as Partial<RemoteDescriptor> | undefined;
      const c = m['capabilities'] as Partial<RemoteDeclaredCapabilities> | undefined;
      if (typeof m['v'] !== 'number' || !str(m['runtime'], 32) || !RUNTIME.test(m['runtime'])) return null;
      if (!str(m['namespace'], 32) || !REMOTE_NAMESPACE_PATTERN.test(m['namespace'])) return null;
      if (!str(m['key'], 64) || !B64.test(m['key'])) return null;
      if (!d || !str(d.title, 64) || !str(d.description, 500) || !str(d.version, 64)) return null;
      if (!c || !['none', 'ptrace', 'namespace', 'vm', 'remote'].includes(c.isolation as string)
        || !['none', 'emulated', 'enforced', 'host-account'].includes(c.identity as string) || typeof c.readOnlyBinds !== 'boolean') return null;
      return {
        op: 'hello', v: m['v'], runtime: m['runtime'], namespace: m['namespace'], key: m['key'],
        descriptor: { title: d.title, description: d.description, version: d.version },
        capabilities: { isolation: c.isolation!, identity: c.identity!, readOnlyBinds: c.readOnlyBinds },
      };
    }
    case 'auth':
      if (!str(m['sig'], 128) || !B64.test(m['sig'])) return null;
      if (m['enrollCode'] !== undefined && !str(m['enrollCode'], 64)) return null;
      return { op: 'auth', sig: m['sig'], ...(typeof m['enrollCode'] === 'string' ? { enrollCode: m['enrollCode'] } : {}) };
    case 'state': {
      const h = health(m['health']);
      if (!h || !Array.isArray(m['instances']) || m['instances'].length > 4096) return null;
      const instances: RemoteInstance[] = [];
      for (const x of m['instances']) { const i = instance(x); if (!i) return null; instances.push(i); }
      return { op: 'state', instances, health: h };
    }
    case 'result': {
      if (!Number.isInteger(m['id'])) return null;
      if (m['ok'] === true) return { op: 'result', id: m['id'] as number, ok: true, value: m['value'] ?? null };
      const e = m['error'] as { code?: unknown; message?: unknown } | undefined;
      if (m['ok'] !== false || !e || !str(e.code, 64) || !str(e.message, 2000)) return null;
      return { op: 'result', id: m['id'] as number, ok: false, error: { code: e.code, message: e.message } };
    }
    case 'exit':
      if (!str(m['instanceId']) || !ID.test(m['instanceId'])) return null;
      if (m['code'] !== null && !Number.isInteger(m['code'])) return null;
      return { op: 'exit', instanceId: m['instanceId'], code: m['code'] as number | null };
    case 'health': {
      const h = health(m['health']);
      return h ? { op: 'health', health: h } : null;
    }
    case 'catalog': {
      const { gen, part, last, entries } = m as { gen?: unknown; part?: unknown; last?: unknown; entries?: unknown };
      if (!Number.isSafeInteger(gen) || (gen as number) < 1 || !Number.isSafeInteger(part) || (part as number) < 0) return null;
      if (typeof last !== 'boolean' || !Array.isArray(entries) || entries.length > REMOTE_CATALOG_MAX_ENTRIES) return null;
      return { op: 'catalog', gen: gen as number, part: part as number, last, entries };
    }
    default:
      return null;
  }
}
