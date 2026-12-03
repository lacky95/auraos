/**
 * The remote runtime module (ARI §4.1 "a provider elsewhere"; ADR 0053/0058
 * of the native host): a runtime whose instances a provider outside the
 * kernel executes. Provider-neutral: no platform, toolkit or provider name.
 *
 * - A provider dials in over one persistent connection (`RemoteConnection`,
 *   carried by the server layer as a WebSocket, `protocol.ts`), authenticates
 *   with its enrolled Ed25519 key (a fresh signed challenge on every connect;
 *   the first connect redeems a one-time host-operator code) and registers
 *   as the runtime it names. Each enrolled runtime is one `RuntimeModule`,
 *   registered at boot from its enrollment record (and at enrollment), so an
 *   app naming it resolves to "unavailable" while its provider is away (fail
 *   closed), never to "not installed".
 * - The kernel forwards ARI calls as plain data (spawn, stop, forceKill,
 *   lifecycle hooks, removeAllOf). The synchronous members are answered from
 *   a MIRROR of the provider's instances: `isRunning` (alive or unknown),
 *   `forceKill` (queued while disconnected), `getActivePids` ([]), `getPort`,
 *   `getHost` and `endpoint` (none: a remote instance has no port the kernel
 *   dials). Host pids never enter the kernel; `spawn` answers `pid: null`.
 * - Instances survive a kernel restart and a disconnect
 *   (`survivesShellRestart`): the mirror is persisted, so adoption at boot
 *   lists them even before the provider is back. While disconnected health is
 *   `unavailable` and instances are unknown, not exited. On (re)connect the
 *   provider's `state` reconciles: a mirrored instance it does not list has
 *   exited (code null); one it lists that the kernel does not know is
 *   stopped (never adopted without the kernel's record, D89).
 * - G1: exits reach the kernel only through `onExit`, and only unexpected
 *   ones: an instance the kernel stops or kills is forgotten silently, as
 *   the built-in runners do.
 *
 * - Catalog (wire feature `catalog`, catalog.ts; ADR 0052 of the native
 *   host): a provider may publish the apps it offers. Each complete snapshot
 *   is validated and projected through the whitelist and handed to the
 *   composition point (`deps.catalog`), which puts it into the AppRegistry
 *   as provided manifests. While the provider is away its entries stay
 *   (the runtime reports `unavailable`, starts are refused) for a grace
 *   period (CATALOG_GRACE_MS), then they are withdrawn; the last snapshot is
 *   persisted so a kernel restart keeps them for that grace period too.
 *
 * State owned here: `<dataDir>/aura/runtimes/remote/<runtime>/` —
 * `provider.json` (the enrollment: public key, namespace, declared
 * descriptor and capabilities; 0600; deleting it revokes the provider at the
 * next start), `instances.json` (the mirror) and `catalog.json` (the last
 * accepted catalog snapshot, validated entries, 0600).
 */
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppManifest } from '../../types/manifest.js';
import type { InstanceSpawnContext, SandboxRunner } from '../../app-manager/SandboxRunner.js';
import type { RuntimeAdoption, RuntimeHealth, RuntimeModule, RuntimeSurvivor } from '../ari.js';
import type { RuntimeCapabilities } from '../types.js';
import {
  enrollSubject, parseProviderMessage, REMOTE_CATALOG_MAX_ENTRIES, REMOTE_FEATURES, REMOTE_PROTOCOL_VERSION, signedMessage,
  type KernelMessage, type RemoteDeclaredCapabilities, type RemoteDescriptor, type RemoteHealth, type RemoteInstance, type RemoteMethod,
} from './protocol.js';
import { CATALOG_GRACE_MS, parseCatalogEntry, projectCatalog, type RemoteCatalogEntry } from './catalog.js';

export * from './protocol.js';
export * from './catalog.js';

/** One provider connection as the server layer hands it in (a WebSocket, in tests a pair of queues). */
export interface RemoteConnection {
  send(text: string): void;
  close(code: number, reason: string): void;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: () => void): void;
}

export interface RemoteEnrollment {
  runtime: string;
  /** Raw Ed25519 public key, base64. */
  key: string;
  namespace: string;
  descriptor: RemoteDescriptor;
  capabilities: RemoteDeclaredCapabilities;
  enrolledAt: string;
}

/** What the transport hands in with a connection (the server layer owns the operator tickets). */
export interface RemoteAcceptOptions {
  /** Spends a host-operator code for exactly `subject`; true only when it was valid, unspent and for that subject. */
  claimOperatorCode(code: string, subject: string): Promise<boolean>;
}

export interface RemoteHubDeps {
  /** `<dataDir>/aura/runtimes/remote` */
  dir: string;
  /** Adds a runtime module to the kernel's registry (a refusal throws). */
  register(module: RuntimeModule): void;
  /** Reported only: enrollment, refusals, connects. */
  audit?(action: string, runtime: string, outcome: 'ok' | 'failed', detail: Record<string, string | number | boolean>): void;
  log?(level: 'info' | 'warn', message: string): void;
  /** Per call (default 30 s). */
  callTimeoutMs?: number;
  /** Until the provider's `auth` (default 10 s). */
  handshakeTimeoutMs?: number;
  /**
   * A runtime's catalog changed: the projected manifests (raw, for the
   * AppRegistry to parse), or null when they are withdrawn (grace period over).
   * Called at construction for a persisted catalog too.
   */
  catalog?(runtime: string, manifests: Record<string, unknown>[] | null): void;
  /** How long a disconnected provider's catalog stays (default CATALOG_GRACE_MS). */
  catalogGraceMs?: number;
}

const RUNTIME_DIR = /^[a-z][a-z0-9-]{1,31}$/;
const CALL_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;

function writePrivate(file: string, data: unknown): void {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  try { chmodSync(tmp, 0o600); renameSync(tmp, file); } catch (err) { rmSync(tmp, { force: true }); throw err; }
}

function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, 'utf-8')); } catch { return null; }
}

/** Whether `sig` is `key`'s Ed25519 signature over `message` (all base64; never throws). */
export function verifySignature(keyB64: string, message: string, sigB64: string): boolean {
  try {
    const raw = Buffer.from(keyB64, 'base64');
    if (raw.length !== 32) return false;
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
    const sig = Buffer.from(sigB64, 'base64');
    return sig.length === 64 && verify(null, Buffer.from(message, 'utf-8'), key, sig);
  } catch {
    return false;
  }
}

/** The capabilities of a remote runtime: the provider's declared few, everything else fixed (honest groups). */
export function remoteCapabilities(declared: RemoteDeclaredCapabilities): RuntimeCapabilities {
  return {
    isolation: declared.isolation, network: 'remote', appHome: false, privateHomeSession: false, sessionExec: false,
    identity: declared.identity, readOnlyBinds: declared.readOnlyBinds, hostFilesystem: false, mounts: false,
    idmappedMounts: false, portExpose: false, sidecars: false, warmPool: false, survivesShellRestart: true, usage: false, gpu: false,
  };
}

interface Pending { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }

/** A refusal from the provider or the transport, with a stable code. */
export class RemoteCallError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'RemoteCallError'; }
}

/**
 * One enrolled remote runtime: the module the registry holds, its mirror,
 * and its (at most one) live provider connection.
 */
export class RemoteRuntime {
  readonly module: RuntimeModule;
  private enrollment: RemoteEnrollment;
  private conn: RemoteConnection | null = null;
  private providerHealth: RemoteHealth | null = null;
  /** instanceId → the provider's report (alive, or unknown while disconnected). */
  private readonly mirror = new Map<string, RemoteInstance>();
  private readonly exits = new Map<string, Array<(code: number | null) => void>>();
  /** Calls to send once the provider is back (stop/forceKill while disconnected). */
  private readonly queued: Array<{ method: RemoteMethod; params: Record<string, unknown> }> = [];
  private readonly pending = new Map<number, Pending>();
  private seq = 0;
  /** The catalog snapshot being received (parts so far), and the last applied gen of this connection. */
  private catalogPart: { gen: number; next: number; entries: unknown[] } | null = null;
  private catalogGen = 0;
  /** Validated entries of the catalog in effect (null: none published). */
  private catalogEntries: RemoteCatalogEntry[] | null = null;
  private catalogTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly hub: RemoteHubDeps, enrollment: RemoteEnrollment) {
    this.enrollment = enrollment;
    for (const i of this.loadMirror()) this.mirror.set(i.instanceId, i);
    // A persisted catalog: in the catalog again, for the grace period, until the provider is back.
    const saved = this.loadCatalog();
    if (saved) {
      this.catalogEntries = saved;
      this.publishCatalog();
      this.startCatalogGrace();
    }
    const self = this;
    const descriptor = {
      id: enrollment.runtime, version: enrollment.descriptor.version, ari: 1,
      title: enrollment.descriptor.title, description: enrollment.descriptor.description,
      builtIn: false,
      // The host operator's enrollment is the decision to run it (ADR 0058); revoking it removes the runtime.
      alwaysEnabled: true,
      settingsSchema: { type: 'object' as const, properties: {} }, settingsVersion: 1,
    };
    const runner: SandboxRunner = {
      capabilities: () => self.capabilities(),
      // A4: no host filesystem, so the kernel never provisions a tools dir here.
      toolsDir: () => '',
      provisionToolsDir: () => '',
      clearToolsDir: () => {},
      spawn: (instanceId, appId, _port, manifest, ctx) => self.spawn(instanceId, appId, manifest, ctx),
      kill: (instanceId) => self.stop(instanceId),
      forceKill: (instanceId) => self.forceKill(instanceId),
      callLifecycle: async (instanceId, hook, opts) => { await self.call('lifecycle', { instanceId, hook, body: opts?.reason ? { reason: opts.reason } : null }); },
      callOptionalLifecycle: (instanceId, hook, body) => self.call('lifecycle', { instanceId, hook, body: body ?? null }).catch((err: Error) => {
        self.log('warn', `${instanceId}: ${hook} failed: ${err.message}`);
        return null;
      }),
      lifecycleStatus: () => null,
      getPort: () => null,
      getHost: () => null,
      isRunning: (instanceId) => self.mirror.has(instanceId),
      getActivePids: () => [],
      onExit: (instanceId, cb) => { self.exits.set(instanceId, [...(self.exits.get(instanceId) ?? []), cb]); },
    };
    const adoption: RuntimeAdoption = {
      // Never null: the persisted mirror is the kernel's record even while the provider is away (unknown, not exited).
      list: async () => [...this.mirror.values()].map((i): RuntimeSurvivor => ({
        instanceId: i.instanceId, appId: i.appId, port: 0, ref: i.ref, tokenNonce: i.tokenNonce, ...(i.owner ? { owner: i.owner } : {}),
      })),
      adopt: () => ({ pid: null }),
      measure: async () => null,
      removeAllOf: async (appId) => {
        for (const i of [...this.mirror.values()]) if (i.appId === appId) this.forceKill(i.instanceId);
        await this.call('removeAllOf', { appId }).catch(() => undefined);
      },
    };
    this.module = {
      descriptor, runner, adoption,
      capabilities: () => self.capabilities(),
      health: () => self.health(),
      endpoint: () => null,
    };
  }

  get id(): string { return this.enrollment.runtime; }
  get connected(): boolean { return this.conn !== null; }
  get namespace(): string { return this.enrollment.namespace; }

  capabilities(): RuntimeCapabilities { return remoteCapabilities(this.enrollment.capabilities); }

  health(): RuntimeHealth {
    if (!this.conn) return { status: 'unavailable', checks: [{ id: 'connection', ok: false, detail: `the provider of runtime ${this.id} is not connected` }] };
    const h = this.providerHealth ?? { status: 'unavailable' as const, checks: [{ id: 'state', ok: false, detail: 'the provider has not reported its state yet' }] };
    return { status: h.status, checks: [{ id: 'connection', ok: true }, ...h.checks.map((c) => ({ ...c }))] };
  }

  // ── instances ──────────────────────────────────────────────────────────────

  private async spawn(instanceId: string, appId: string, manifest: AppManifest, ctx: InstanceSpawnContext): Promise<null> {
    if (!ctx?.instanceToken?.token || !ctx.instanceToken.nonce) throw new RemoteCallError('bad-request', 'no workload token: refused (D89)');
    if (!appId.startsWith(`${this.namespace}.`)) {
      throw new RemoteCallError('namespace', `runtime ${this.id} runs only apps in its namespace ${this.namespace}.* (not ${appId})`);
    }
    if (!this.conn) throw new RemoteCallError('unavailable', `the provider of runtime ${this.id} is not connected`);
    await this.call('spawn', {
      instanceId, appId, manifest: JSON.parse(JSON.stringify(manifest)) as unknown,
      ...(ctx.owner ? { owner: ctx.owner } : {}),
      instanceToken: { token: ctx.instanceToken.token, nonce: ctx.instanceToken.nonce },
      env: { ...(ctx.env ?? {}) },
    });
    this.mirror.set(instanceId, { instanceId, appId, ref: `remote:${this.id}`, tokenNonce: ctx.instanceToken.nonce, ...(ctx.owner ? { owner: ctx.owner } : {}) });
    this.saveMirror();
    return null;
  }

  private async stop(instanceId: string): Promise<void> {
    if (!this.mirror.has(instanceId)) return;
    // Intended: the provider's exit for it is no crash report.
    this.exits.delete(instanceId);
    if (this.conn) {
      try { await this.call('stop', { instanceId }); } catch (err) {
        this.log('warn', `${instanceId}: stop failed (${(err as Error).message}); killing it`);
        this.forceKill(instanceId);
        return;
      }
    } else {
      this.queued.push({ method: 'stop', params: { instanceId } });
    }
    this.ended(instanceId);
  }

  private forceKill(instanceId: string): boolean {
    if (!this.mirror.has(instanceId)) return false;
    this.ended(instanceId);
    if (this.conn) this.call('forceKill', { instanceId }).catch(() => undefined);
    else this.queued.push({ method: 'forceKill', params: { instanceId } });
    return true;
  }

  /**
   * The kernel ended the instance itself (stop, forceKill): forgotten without
   * an exit report, like the built-in runners (an intended kill is no crash;
   * AppManager ends the record). A later `exit` from the provider is ignored.
   */
  private ended(instanceId: string): void {
    this.exits.delete(instanceId);
    if (this.mirror.delete(instanceId)) this.saveMirror();
  }

  /** The instance is gone: drop it from the mirror and report it once (G1: through onExit only). */
  private exited(instanceId: string, code: number | null): void {
    if (!this.mirror.delete(instanceId)) return;
    this.saveMirror();
    const cbs = this.exits.get(instanceId) ?? [];
    this.exits.delete(instanceId);
    for (const cb of cbs) { try { cb(code); } catch { /* the kernel's handler */ } }
  }

  private call(method: RemoteMethod, params: Record<string, unknown>): Promise<unknown> {
    const conn = this.conn;
    if (!conn) return Promise.reject(new RemoteCallError('unavailable', `the provider of runtime ${this.id} is not connected`));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RemoteCallError('timeout', `${method}: no answer from the provider of runtime ${this.id}`));
      }, this.hub.callTimeoutMs ?? CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.send(conn, { op: 'call', id, method, params });
    });
  }

  // ── the connection ───────────────────────────────────────────────────────────

  private send(conn: RemoteConnection, m: KernelMessage): void {
    try { conn.send(JSON.stringify(m)); } catch { /* closing */ }
  }

  /** An authenticated provider for this runtime: it replaces the previous connection. */
  attach(conn: RemoteConnection, hello: { descriptor: RemoteDescriptor; capabilities: RemoteDeclaredCapabilities }): void {
    const previous = this.conn;
    if (previous) {
      this.detach(previous, 'replaced');
      this.send(previous, { op: 'error', code: 'replaced', message: 'a newer provider connection replaced this one' });
      try { previous.close(4003, 'replaced'); } catch { /* gone */ }
    }
    // The descriptor and capabilities as the provider declares them now (a provider update): recorded, used by new starts.
    if (JSON.stringify(hello.descriptor) !== JSON.stringify(this.enrollment.descriptor)
      || JSON.stringify(hello.capabilities) !== JSON.stringify(this.enrollment.capabilities)) {
      this.enrollment = { ...this.enrollment, descriptor: { ...hello.descriptor }, capabilities: { ...hello.capabilities } };
      Object.assign(this.module.descriptor, { version: hello.descriptor.version, title: hello.descriptor.title, description: hello.descriptor.description });
      this.saveEnrollment();
    }
    this.conn = conn;
    this.providerHealth = null;
    this.catalogPart = null;
    this.catalogGen = 0;
    this.stopCatalogGrace();
    let stated = false;
    conn.onMessage((text) => {
      if (this.conn !== conn) return;
      const m = parseProviderMessage(text);
      if (!m || (!stated && m.op !== 'state')) {
        this.send(conn, { op: 'error', code: 'bad-request', message: stated ? 'not a valid provider message' : 'the first message after ready must be state' });
        try { conn.close(4000, 'bad-request'); } catch { /* gone */ }
        this.detach(conn, 'bad message');
        return;
      }
      switch (m.op) {
        case 'state': stated = true; this.reconcile(m.instances, m.health); break;
        case 'health': this.providerHealth = m.health; break;
        case 'exit': this.exited(m.instanceId, m.code); break;
        case 'catalog': this.catalogFrame(m); break;
        case 'result': {
          const p = this.pending.get(m.id);
          if (!p) break;
          this.pending.delete(m.id);
          clearTimeout(p.timer);
          if (m.ok) p.resolve(m.value);
          else p.reject(new RemoteCallError(m.error.code, m.error.message));
          break;
        }
        default: break;
      }
    });
    conn.onClose(() => this.detach(conn, 'closed'));
    this.log('info', `provider of runtime ${this.id} connected`);
  }

  private detach(conn: RemoteConnection, why: string): void {
    if (this.conn !== conn) return;
    this.conn = null;
    this.providerHealth = null;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new RemoteCallError('unavailable', `the provider of runtime ${this.id} went away`));
      this.pending.delete(id);
    }
    this.catalogPart = null;
    // Instances stay: unknown, not exited, until the provider is back.
    this.log('info', `provider of runtime ${this.id} disconnected (${why}); ${this.mirror.size} instance(s) unknown until it is back`);
    // So do its catalog entries, for the grace period.
    if (this.catalogEntries) this.startCatalogGrace();
  }

  // ── catalog ─────────────────────────────────────────────────────────────────

  /** One catalog frame: parts collected in order, the snapshot applied on `last`. A broken sequence is dropped, never half-applied. */
  private catalogFrame(m: { gen: number; part: number; last: boolean; entries: unknown[] }): void {
    if (m.gen <= this.catalogGen) { this.log('warn', `runtime ${this.id}: catalog gen ${m.gen} is not newer than ${this.catalogGen}: ignored`); return; }
    if (m.part === 0) this.catalogPart = { gen: m.gen, next: 0, entries: [] };
    const p = this.catalogPart;
    if (!p || p.gen !== m.gen || p.next !== m.part) {
      this.log('warn', `runtime ${this.id}: catalog gen ${m.gen} part ${m.part} out of order: snapshot dropped`);
      this.catalogPart = null;
      return;
    }
    p.entries.push(...m.entries);
    p.next++;
    if (p.entries.length > REMOTE_CATALOG_MAX_ENTRIES) {
      this.log('warn', `runtime ${this.id}: catalog gen ${m.gen} has more than ${REMOTE_CATALOG_MAX_ENTRIES} entries: snapshot dropped`);
      this.catalogPart = null;
      return;
    }
    if (!m.last) return;
    this.catalogPart = null;
    this.catalogGen = m.gen;
    const valid: RemoteCatalogEntry[] = [];
    const refused: string[] = [];
    const seen = new Set<string>();
    for (const raw of p.entries) {
      const r = parseCatalogEntry(raw, this.namespace);
      if ('error' in r) refused.push(r.error);
      else if (seen.has(r.entry.id)) refused.push(`${r.entry.id}: duplicate id`);
      else { seen.add(r.entry.id); valid.push(r.entry); }
    }
    if (refused.length) this.log('warn', `runtime ${this.id}: ${refused.length} catalog entr${refused.length === 1 ? 'y' : 'ies'} refused: ${refused.slice(0, 5).join('; ')}`);
    this.catalogEntries = valid;
    this.saveCatalog();
    this.publishCatalog();
    this.log('info', `runtime ${this.id}: catalog gen ${m.gen}: ${valid.length} app(s)`);
  }

  /** The catalog in effect as raw manifests, to the composition point. */
  private publishCatalog(): void {
    if (!this.hub.catalog) return;
    const manifests = this.catalogEntries ? projectCatalog(this.catalogEntries, this.id, this.namespace).manifests : null;
    try { this.hub.catalog(this.id, manifests); } catch (err) {
      this.log('warn', `runtime ${this.id}: the catalog could not be applied: ${(err as Error).message}`);
    }
  }

  private startCatalogGrace(): void {
    this.stopCatalogGrace();
    const ms = this.hub.catalogGraceMs ?? CATALOG_GRACE_MS;
    this.catalogTimer = setTimeout(() => {
      this.catalogTimer = null;
      if (this.conn || !this.catalogEntries) return;
      this.log('info', `runtime ${this.id}: provider away for ${Math.round(ms / 1000)} s: its ${this.catalogEntries.length} catalog app(s) are withdrawn`);
      this.catalogEntries = null;
      rmSync(join(this.dir, 'catalog.json'), { force: true });
      this.publishCatalog();
    }, ms);
    this.catalogTimer.unref?.();
  }

  private stopCatalogGrace(): void {
    if (this.catalogTimer) clearTimeout(this.catalogTimer);
    this.catalogTimer = null;
  }

  /** The validated entries of the catalog in effect (null: none); for diagnostics and tests. */
  catalog(): RemoteCatalogEntry[] | null {
    return this.catalogEntries ? this.catalogEntries.map((e) => ({ ...e })) : null;
  }

  /** The provider's full instance list: adopt what both know, end what it lost, stop what the kernel never started. */
  private reconcile(instances: RemoteInstance[], health: RemoteHealth): void {
    this.providerHealth = health;
    const listed = new Map(instances.map((i) => [i.instanceId, i]));
    for (const id of [...this.mirror.keys()]) {
      const mine = this.mirror.get(id)!;
      const theirs = listed.get(id);
      // Same instance only with the same workload token (D89): a recycled id of another start is not it.
      if (!theirs || theirs.tokenNonce !== mine.tokenNonce || theirs.appId !== mine.appId) this.exited(id, null);
      else if (theirs.ref !== mine.ref) { this.mirror.set(id, { ...mine, ref: theirs.ref }); this.saveMirror(); }
    }
    for (const i of instances) {
      if (this.mirror.has(i.instanceId)) continue;
      this.log('warn', `provider of runtime ${this.id} runs ${i.instanceId}, which this kernel did not start: stopping it`);
      this.call('stop', { instanceId: i.instanceId }).catch(() => undefined);
    }
    for (const q of this.queued.splice(0)) this.call(q.method, q.params).catch(() => undefined);
  }

  private log(level: 'info' | 'warn', message: string): void {
    (this.hub.log ?? ((l, msg) => (l === 'warn' ? console.warn : console.log)(`[runtime:remote] ${msg}`)))(level, message);
  }

  // ── persistence ───────────────────────────────────────────────────────────────

  private get dir(): string { return join(this.hub.dir, this.id); }

  private loadMirror(): RemoteInstance[] {
    const v = readJson(join(this.dir, 'instances.json')) as { instances?: unknown } | null;
    if (!v || !Array.isArray(v.instances)) return [];
    return v.instances.filter((i): i is RemoteInstance => !!i && typeof i === 'object'
      && typeof (i as RemoteInstance).instanceId === 'string' && typeof (i as RemoteInstance).appId === 'string'
      && typeof (i as RemoteInstance).ref === 'string' && typeof (i as RemoteInstance).tokenNonce === 'string');
  }

  private saveMirror(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writePrivate(join(this.dir, 'instances.json'), { v: 1, instances: [...this.mirror.values()] });
    } catch (err) {
      this.log('warn', `runtime ${this.id}: the instance record could not be written: ${(err as Error).message}`);
    }
  }

  private loadCatalog(): RemoteCatalogEntry[] | null {
    const v = readJson(join(this.dir, 'catalog.json')) as { entries?: unknown } | null;
    if (!v || !Array.isArray(v.entries)) return null;
    // Re-validated: the file is ours, but the whitelist may have changed since.
    return v.entries.flatMap((e) => { const r = parseCatalogEntry(e, this.namespace); return 'entry' in r ? [r.entry] : []; });
  }

  private saveCatalog(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writePrivate(join(this.dir, 'catalog.json'), { v: 1, entries: this.catalogEntries ?? [] });
    } catch (err) {
      this.log('warn', `runtime ${this.id}: the catalog could not be written: ${(err as Error).message}`);
    }
  }

  saveEnrollment(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writePrivate(join(this.dir, 'provider.json'), this.enrollment);
  }

  /** Replaces the enrolled key (a re-enrollment by the operator). */
  rekey(key: string, namespace: string): void {
    this.enrollment = { ...this.enrollment, key, namespace, enrolledAt: new Date().toISOString() };
    this.saveEnrollment();
  }

  keyMatches(key: string): boolean { return this.enrollment.key === key; }
  get key(): string { return this.enrollment.key; }
}

function readEnrollment(file: string, runtime: string): RemoteEnrollment | null {
  const e = readJson(file) as Partial<RemoteEnrollment> | null;
  if (!e || e.runtime !== runtime || typeof e.key !== 'string' || typeof e.namespace !== 'string') return null;
  const d = e.descriptor, c = e.capabilities;
  if (!d || typeof d.title !== 'string' || typeof d.version !== 'string' || typeof d.description !== 'string') return null;
  if (!c || typeof c.isolation !== 'string' || typeof c.identity !== 'string' || typeof c.readOnlyBinds !== 'boolean') return null;
  return { runtime, key: e.key, namespace: e.namespace, descriptor: d, capabilities: c, enrolledAt: String(e.enrolledAt ?? '') };
}

/**
 * Every enrolled remote runtime and the handshake of new provider
 * connections. The composition point creates one and hands it the registry
 * and the operator-code check; the server layer hands it each connection.
 */
export class RemoteRuntimeHub {
  private readonly runtimes = new Map<string, RemoteRuntime>();

  constructor(private readonly deps: RemoteHubDeps) {
    let names: string[] = [];
    try { names = readdirSync(deps.dir); } catch { /* none enrolled */ }
    for (const name of names.sort()) {
      if (!RUNTIME_DIR.test(name)) continue;
      const e = readEnrollment(join(deps.dir, name, 'provider.json'), name);
      if (!e) continue;
      this.add(e);
    }
  }

  private add(e: RemoteEnrollment): RemoteRuntime | null {
    const r = new RemoteRuntime(this.deps, e);
    try { this.deps.register(r.module); } catch (err) {
      this.deps.audit?.('runtime.remote.refused', e.runtime, 'failed', { reason: (err as Error).message });
      (this.deps.log ?? ((_l, m) => console.warn(`[runtime:remote] ${m}`)))('warn', `runtime ${e.runtime} not registered: ${(err as Error).message}`);
      return null;
    }
    this.runtimes.set(e.runtime, r);
    return r;
  }

  get(runtime: string): RemoteRuntime | undefined { return this.runtimes.get(runtime); }
  list(): RemoteRuntime[] { return [...this.runtimes.values()]; }

  /** A new provider connection: runs the handshake, then hands it to its runtime. Never throws. */
  accept(conn: RemoteConnection, opts: RemoteAcceptOptions): void {
    const send = (m: KernelMessage) => { try { conn.send(JSON.stringify(m)); } catch { /* gone */ } };
    let done = false;
    const refuse = (code: KernelMessage extends infer K ? K extends { op: 'error'; code: infer C } ? C : never : never, message: string, runtime = '?') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      send({ op: 'error', code, message });
      try { conn.close(4001, code); } catch { /* gone */ }
      this.deps.audit?.('runtime.remote.refused', runtime, 'failed', { code, message });
    };
    const timer = setTimeout(() => refuse('bad-request', 'handshake timed out'), this.deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
    timer.unref?.();
    let hello: Extract<ReturnType<typeof parseProviderMessage>, { op: 'hello' }> | null = null;
    let nonce = '';
    let busy = false;
    conn.onClose(() => { if (!done) { done = true; clearTimeout(timer); } });
    conn.onMessage((text) => {
      if (done || busy) return;
      const m = parseProviderMessage(text);
      if (!hello) {
        if (!m || m.op !== 'hello') return refuse('bad-request', 'the first message must be hello');
        if (m.v !== REMOTE_PROTOCOL_VERSION) return refuse('unsupported-version', `this kernel speaks remote protocol ${REMOTE_PROTOCOL_VERSION}`, m.runtime);
        hello = m;
        nonce = randomBytes(32).toString('base64');
        send({ op: 'challenge', nonce, enrolled: this.runtimes.get(m.runtime)?.keyMatches(m.key) === true });
        return;
      }
      if (!m || m.op !== 'auth') return refuse('bad-request', 'expected auth', hello.runtime);
      const h = hello;
      if (!verifySignature(h.key, signedMessage(h.runtime, nonce), m.sig)) return refuse('unauthorized', 'the challenge signature does not verify', h.runtime);
      const existing = this.runtimes.get(h.runtime);
      if (existing?.keyMatches(h.key)) return this.ready(conn, existing, h, () => { done = true; clearTimeout(timer); });
      if (!m.enrollCode) return refuse('unauthorized', `this key is not enrolled for runtime ${h.runtime}: enroll it with a host operator code (aura runtime enroll-code ${h.runtime})`, h.runtime);
      busy = true;
      void opts.claimOperatorCode(m.enrollCode, enrollSubject(h.runtime)).then((ok) => {
        busy = false;
        if (done) return;
        if (!ok) return refuse('enrollment-refused', `the operator code is not valid for runtime ${h.runtime} (wrong, used, expired or for another subject)`, h.runtime);
        let r = existing;
        if (r) {
          r.rekey(h.key, h.namespace);
        } else {
          const e: RemoteEnrollment = {
            runtime: h.runtime, key: h.key, namespace: h.namespace, descriptor: h.descriptor, capabilities: h.capabilities,
            enrolledAt: new Date().toISOString(),
          };
          const created = new RemoteRuntime(this.deps, e);
          try { created.saveEnrollment(); } catch (err) { return refuse('enrollment-refused', `the enrollment could not be stored: ${(err as Error).message}`, h.runtime); }
          rmSync(join(this.deps.dir, h.runtime, 'instances.json'), { force: true });
          try { this.deps.register(created.module); } catch (err) {
            rmSync(join(this.deps.dir, h.runtime), { recursive: true, force: true });
            return refuse('enrollment-refused', `runtime ${h.runtime} cannot be registered: ${(err as Error).message}`, h.runtime);
          }
          this.runtimes.set(h.runtime, created);
          r = created;
        }
        this.deps.audit?.('runtime.remote.enrolled', h.runtime, 'ok', { namespace: h.namespace, rekeyed: Boolean(existing) });
        this.ready(conn, r, h, () => { done = true; clearTimeout(timer); });
      }, (err: Error) => { busy = false; refuse('enrollment-refused', `the operator code could not be checked: ${err.message}`, h.runtime); });
    });
  }

  private ready(conn: RemoteConnection, r: RemoteRuntime, hello: { runtime: string; namespace: string; descriptor: RemoteDescriptor; capabilities: RemoteDeclaredCapabilities }, finish: () => void): void {
    finish();
    if (hello.namespace !== r.namespace) {
      try { conn.send(JSON.stringify({ op: 'error', code: 'unauthorized', message: `runtime ${r.id} is enrolled for namespace ${r.namespace}` })); conn.close(4001, 'unauthorized'); } catch { /* gone */ }
      return;
    }
    // Attached first: the provider's `state` may follow `ready` at once.
    r.attach(conn, hello);
    try { conn.send(JSON.stringify({ op: 'ready', runtime: r.id, features: [...REMOTE_FEATURES] })); } catch { /* its close detaches it */ }
    this.deps.audit?.('runtime.remote.connected', r.id, 'ok', {});
  }
}

/** The default directory of the remote runtimes' state. */
export function defaultRemoteRuntimeDir(dataDir: string): string {
  return join(dataDir, 'aura', 'runtimes', 'remote');
}

/** Whether any remote runtime is enrolled (cheap; for diagnostics). */
export function hasRemoteEnrollments(dir: string): boolean {
  return existsSync(dir) && readdirSync(dir).some((n) => RUNTIME_DIR.test(n) && existsSync(join(dir, n, 'provider.json')));
}
