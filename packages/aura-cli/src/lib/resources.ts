/**
 * Resource registry behind the kubectl-style verbs (`aura get <res>`,
 * `aura describe <res> <name>`, `aura api-resources`, completion).
 *
 * One `ResourceDef` per kind: its names (canonical plural first, then short
 * names), how to list it, which columns a table shows, and which verbs accept
 * it. The verbs themselves stay thin — anything that mutates is delegated to
 * the existing commands (see commands/verbs.ts), so this file only READS.
 */
import { sidecarWorkloadName } from '@aura/core';
import { api } from './client.js';
import { color, stateColor, uptime } from './format.js';
import { fetchState, isCapInstalled, loadRegistry, loadState } from './registry.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ─── API shapes (one copy, shared by every resource) ────────────────────────

export interface InstanceDto {
  instanceId: string;
  appId: string;
  state: string;
  port: number | null;
  pid?: number | null;
  startedAt?: string | null;
  inPool?: boolean;
  /** A preview of a patch workspace (Track P, `aura dev patch preview`). */
  preview?: { workspace: string; startedAt: string };
  /** The runtime id it latched (display only: gate on `runtime.capabilities`). */
  sandbox?: string;
  /** Its runtime and effective capabilities (5b G); null before a start. */
  runtime?: InstanceRuntimeDto | null;
  /** How the start passed the lifecycle checks (core `LifecycleStatus`); absent when not measured. */
  lifecycle?: { identity: string; guard: string };
}

/** The instance view's runtime (5b G, `/api/apps`): the capabilities are the effective ones. */
export interface InstanceRuntimeDto { id: string; source?: string; capabilities: Record<string, unknown> }

/**
 * Can this instance take cross-app mounts? Its runtime's `mounts` capability
 * (5b G), never its runtime id. An instance whose runtime is not known yet is
 * left to the server, which refuses with `capability-missing`.
 */
export function canMount(i: { runtime?: InstanceRuntimeDto | null }): boolean {
  return i.runtime?.capabilities['mounts'] !== false;
}

export interface ActivityDto {
  activityId: string;
  parentInstanceId: string;
  appId: string;
  path: string;
  title?: string;
}

export interface AppDto {
  manifest: {
    id: string;
    name: string;
    version: string;
    instanceMode?: string;
    activityMode?: string;
    backgroundService?: boolean;
    componentType?: 'activity' | 'service';
    sandbox?: string;
    tools?: string[];
    permissions?: string[];
    /** The app contract it was built for (D48); absent before the contract. */
    auraContract?: number;
  };
  enabled?: boolean;
  /** D17: an app with setup/profiles: every permission its authorization reads now, with its origin (`manifest`, `profile:<id>`). */
  effectivePermissions?: Array<{ permission: string; origin: string }>;
  /** D48: the refusal message of an app built for a newer Aura contract (never started); null otherwise. */
  incompatible?: string | null;
  instances: InstanceDto[];
  activities: ActivityDto[];
  /** How the app starts next time (`prod` / `dev: changed` …) — `GET /api/apps/serve`; only on `get apps`. */
  serve?: string;
  /**
   * D108: the operational state of an app that declares setup or profiles
   * (`ready`, `setup-required`, `blocked` …, `unknown` when the engine can't
   * say). Absent for every other app: ready by derivation.
   */
  setupState?: string;
}

/** `GET /api/instances/:id/sidecars` items (core `SidecarInfo` + usage). */
export interface SidecarDto {
  /** Backend-unique id — the container name for the container backend. */
  id: string;
  /** `aura.service` label; empty for raw containers that only carry `aura.parent`. */
  service: string;
  parentInstanceId: string;
  appId: string;
  backend: string;
  state: string;
  image?: string;
  createdAt?: string;
  managedBy?: 'os' | 'app';
  template?: string;
  usage?: { memBytes: number | null; cpuPct: number | null } | null;
}

export interface MountDto {
  id: string;
  instanceId: string;
  targetAppId: string;
  kind: string;
  mode: string;
  containerPath: string;
  origin?: string;
}

export interface PortDto {
  id: string;
  kind: string;
  ownerInstanceId: string;
  sourceAppId: string;
  sourcePort: number;
  port: number;
  bindAddr?: string;
  sticky: boolean;
}

// ─── Shared fetchers ────────────────────────────────────────────────────────

export async function fetchApps(): Promise<AppDto[]> {
  return api.get<AppDto[]>('/api/apps');
}

export function allInstances(apps: AppDto[]): InstanceDto[] {
  return apps.flatMap((a) => a.instances);
}

/** Instances that actually serve something (no warm-pool spares, no dead ones). */
export function liveInstances(apps: AppDto[]): InstanceDto[] {
  return allInstances(apps).filter((i) => !i.inPool && ['resumed', 'paused', 'started', 'created'].includes(i.state));
}

/**
 * The sidecar ID users type: the declared service name, or the container name
 * for raw siblings that carry no `aura.service` label (e.g. containers a
 * sidecar spawned itself). Unique within its instance.
 */
export function sidecarId(s: SidecarDto): string {
  return s.service || s.id;
}

/**
 * Does `token` name this sidecar? Accepts the ID or the container name. (D121 O6: the container name is scoped,
 * `aura-<scope>-<inst>--<ID>`; matching the network alias `aura-<inst>--<ID>` returns with the core barrel's
 * `sidecarWorkloadName` = names.ts `sidecarAlias`, a lead hunk.)
 */
export function sidecarMatches(s: SidecarDto, token: string): boolean {
  return sidecarId(s) === token || s.id === token || token === sidecarWorkloadName(s.parentInstanceId, sidecarId(s));
}

export async function fetchSidecars(instanceId: string): Promise<SidecarDto[]> {
  // usage=0: the list view needs no `docker stats` round-trip. Older shells
  // ignore the flag and return the usage payload, which carries the same items.
  const res = await api.get<{ sidecars: SidecarDto[] }>(
    `/api/instances/${encodeURIComponent(instanceId)}/sidecars?usage=0`,
  );
  return res.sidecars ?? [];
}

// ─── Resource definitions ───────────────────────────────────────────────────

export interface Ctx {
  /** `-a, --app` filter. */
  app?: string;
  /** `-i, --instance` scope. */
  instance?: string;
}

export interface Column<T> {
  header: string;
  value: (o: T) => string;
  /** Only shown with `-o wide`. */
  wide?: boolean;
}

export interface ResourceDef<T = any> {
  /** Canonical plural, e.g. `instances`. */
  name: string;
  /** Singular + short names, e.g. `['instance', 'inst']`. */
  aliases: string[];
  description: string;
  /** Verbs that accept this resource (for help + api-resources + completion). */
  verbs: string[];
  /** Flags `get` honours for this resource. */
  scopes?: Array<'app' | 'instance'>;
  nameOf: (o: T) => string;
  list: (ctx: Ctx) => Promise<T[]>;
  columns: Column<T>[];
  /** SSE-driven `get -w` is supported (state lives in the app registry). */
  watchable?: boolean;
}

/** The SETUP cell of `get apps`: ready green, a state that keeps the app from starting red, `-` without setup. */
export function setupStateCell(state: string | undefined): string {
  if (state === undefined) return '-';
  if (state === 'ready') return color.green(state);
  if (state === 'blocked' || state === 'setup-failed' || state === 'repair-required' || state === 'unknown') return color.red(state);
  return color.yellow(state);
}

const apps: ResourceDef<AppDto> = {
  name: 'apps',
  aliases: ['app'],
  description: 'Installed apps (manifest + instance count)',
  verbs: ['get', 'describe', 'run', 'start', 'stop', 'restart', 'build', 'delete', 'install', 'enable', 'disable'],
  nameOf: (a) => a.manifest.id,
  list: async () => {
    const [all, serve] = await Promise.all([
      fetchApps(),
      // Older shells have no serve endpoint: the column then shows '?'.
      api.get<{ apps: Array<{ appId: string; label: string }> }>('/api/apps/serve').catch(() => null),
    ]);
    const labels = new Map(serve?.apps.map((s) => [s.appId, s.label]) ?? []);
    return all.map((a) => ({ ...a, serve: labels.get(a.manifest.id) ?? '?' }));
  },
  watchable: true,
  columns: [
    { header: 'ID', value: (a) => a.manifest.id },
    { header: 'NAME', value: (a) => a.manifest.name },
    { header: 'VERSION', value: (a) => a.manifest.version },
    { header: 'INSTANCES', value: (a) => String(a.instances.length) },
    { header: 'SERVE', value: (a) => (a.serve === 'prod' ? color.green('prod') : a.serve ?? '?') },
    // D108: the operational state of an app with setup or profiles; `-` for an app without (ready by derivation).
    { header: 'SETUP', value: (a) => setupStateCell(a.setupState) },
    { header: 'MODE', value: (a) => `${a.manifest.instanceMode ?? '-'}/${a.manifest.activityMode ?? '-'}`, wide: true },
    { header: 'SANDBOX', value: (a) => a.manifest.sandbox ?? 'proot', wide: true },
    { header: 'BG', value: (a) => (a.manifest.backgroundService ? 'yes' : '-'), wide: true },
    // The app contract the app was built for (D48): `-` before the contract.
    { header: 'CONTRACT', value: (a) => (a.manifest.auraContract ? String(a.manifest.auraContract) : '-'), wide: true },
    // D48: an app built for a newer Aura contract is never started, whatever its enable flag.
    { header: 'EN', value: (a) => (a.incompatible ? color.red('incompatible') : a.enabled === false ? color.red('off') : color.green('on')) },
  ],
};

interface InstanceRow extends InstanceDto { activities: number }

const instances: ResourceDef<InstanceRow> = {
  name: 'instances',
  aliases: ['instance', 'inst'],
  description: 'Running app instances (sandboxes); subresource: sidecars',
  verbs: ['get', 'describe', 'start', 'stop', 'restart', 'kill', 'pause', 'resume', 'open', 'exec', 'logs'],
  scopes: ['app'],
  nameOf: (i) => i.instanceId,
  watchable: true,
  list: async (ctx) => {
    const all = await fetchApps();
    return all
      .filter((a) => !ctx.app || a.manifest.id === ctx.app)
      .flatMap((a) => a.instances.map((i) => ({
        ...i,
        activities: a.activities.filter((x) => x.parentInstanceId === i.instanceId).length,
      })));
  },
  columns: [
    { header: 'INSTANCE', value: (i) => (i.preview ? `${i.instanceId} ${color.yellow('Preview')}` : i.instanceId) },
    { header: 'APP', value: (i) => i.appId },
    { header: 'STATE', value: (i) => stateColor(i.state) },
    { header: 'PORT', value: (i) => i.port?.toString() ?? '-' },
    { header: 'ACTIVITIES', value: (i) => String(i.activities) },
    { header: 'SANDBOX', value: (i) => i.sandbox ?? '-', wide: true },
    { header: 'PID', value: (i) => i.pid?.toString() ?? '-', wide: true },
    { header: 'POOL', value: (i) => (i.inPool ? 'yes' : '-'), wide: true },
    // Lifecycle checks of this start: the health identity class and the
    // runtime check of the health guard (the lifecycle-strict security option).
    { header: 'HEALTH-ID', value: (i) => i.lifecycle?.identity ?? '-', wide: true },
    { header: 'LC-GUARD', value: (i) => i.lifecycle?.guard ?? '-', wide: true },
    { header: 'UPTIME', value: (i) => uptime(i.startedAt) },
  ],
};

const sidecars: ResourceDef<SidecarDto> = {
  name: 'sidecars',
  aliases: ['sidecar', 'sc'],
  description: 'Containers an instance runs next to itself (databases, agents, …)',
  verbs: ['get', 'describe', 'delete'],
  scopes: ['app', 'instance'],
  nameOf: (s) => sidecarId(s),
  watchable: true,
  list: async (ctx) => {
    const all = await fetchApps();
    let ids: string[];
    if (ctx.instance) ids = [ctx.instance];
    else ids = allInstances(all).filter((i) => !ctx.app || i.appId === ctx.app).map((i) => i.instanceId);
    const out: SidecarDto[] = [];
    for (const id of ids) {
      try { out.push(...await fetchSidecars(id)); }
      catch (err) { if (ctx.instance) throw err; /* instance vanished mid-loop */ }
    }
    return out;
  },
  columns: [
    { header: 'ID', value: (s) => sidecarId(s) },
    { header: 'INSTANCE', value: (s) => s.parentInstanceId },
    { header: 'STATE', value: (s) => sidecarState(s.state) },
    { header: 'MANAGED', value: (s) => s.managedBy ?? 'app' },
    { header: 'IMAGE', value: (s) => s.image ?? '-' },
    { header: 'CONTAINER', value: (s) => s.id, wide: true },
    { header: 'TEMPLATE', value: (s) => s.template ?? '-', wide: true },
    { header: 'AGE', value: (s) => uptime(s.createdAt) },
  ],
};

function sidecarState(state: string): string {
  if (state === 'running') return color.green(state);
  if (state === 'starting') return color.yellow(state);
  if (state === 'error') return color.red(state);
  return color.dim(state);
}

const activities: ResourceDef<ActivityDto> = {
  name: 'activities',
  aliases: ['activity', 'act'],
  description: 'Open UI screens (windows) of running instances',
  verbs: ['get', 'open', 'delete'],
  scopes: ['app', 'instance'],
  nameOf: (a) => a.activityId,
  watchable: true,
  list: async (ctx) => {
    if (ctx.instance) {
      return api.get<ActivityDto[]>(`/api/instances/${encodeURIComponent(ctx.instance)}/activities`);
    }
    const all = await fetchApps();
    return all.flatMap((a) => a.activities).filter((a) => !ctx.app || a.appId === ctx.app);
  },
  columns: [
    { header: 'ACTIVITY', value: (a) => a.activityId },
    { header: 'INSTANCE', value: (a) => a.parentInstanceId },
    { header: 'APP', value: (a) => a.appId },
    { header: 'PATH', value: (a) => a.path },
    { header: 'TITLE', value: (a) => a.title ?? '-' },
  ],
};

interface CapRow { name: string; source: string; installed: boolean; declaredBy: string[] }

const capabilities: ResourceDef<CapRow> = {
  name: 'capabilities',
  aliases: ['capability', 'caps', 'cap'],
  description: 'Shareable CLI tools from the registry (granted per app via tools[])',
  verbs: ['get', 'describe', 'install', 'delete', 'grant', 'revoke'],
  scopes: ['app'],
  nameOf: (c) => c.name,
  list: async (ctx) => {
    const reg = loadRegistry();
    // The shell is the state writer; the local file can be stale inside a PRoot.
    const state = await fetchState();
    const manifests = (await fetchApps()).map((a) => a.manifest);
    return Object.entries(reg.capabilities)
      .map(([name, entry]) => {
        const installed = isCapInstalled(state, name, entry);
        const declaredBy = manifests
          .filter((m) => Array.isArray(m.tools) && (m.tools.includes(name) || (installed && m.tools.includes('*'))))
          .map((m) => m.id);
        return { name, source: entry.source, installed, declaredBy };
      })
      .filter((c) => !ctx.app || c.declaredBy.includes(ctx.app));
  },
  columns: [
    { header: 'NAME', value: (c) => c.name },
    { header: 'SOURCE', value: (c) => c.source },
    { header: 'INSTALLED', value: (c) => (c.installed ? color.green('✓') : color.dim('✗')) },
    { header: 'APPS', value: (c) => String(c.declaredBy.length) },
    { header: 'DECLARED-BY', value: (c) => (c.declaredBy.length ? c.declaredBy.join(',') : color.dim('-')), wide: true },
  ],
};

interface ServiceRow { name: string; source: string; installed: boolean; running: boolean; pid: number | null; port: number | null }

const SERVICES_DIR = '/data/aura/state/services';

const services: ResourceDef<ServiceRow> = {
  name: 'services',
  aliases: ['service', 'svc'],
  description: 'Long-running daemons on the master (sshd, code-server, …)',
  verbs: ['get', 'describe', 'start', 'stop', 'restart', 'install', 'delete', 'logs'],
  nameOf: (s) => s.name,
  list: async () => {
    const reg = loadRegistry();
    const state = loadState();
    return Object.entries(reg.services).map(([name, entry]) => {
      let pid: number | null = null;
      const pf = join(SERVICES_DIR, `${name}.pid`);
      if (existsSync(pf)) {
        const n = Number(readFileSync(pf, 'utf-8').trim());
        if (Number.isFinite(n)) {
          try { process.kill(n, 0); pid = n; } catch { /* stale pid file */ }
        }
      }
      return {
        name,
        source: entry.source,
        installed: state.services[name]?.installed === true,
        running: pid !== null,
        pid,
        port: entry.port ?? null,
      };
    });
  },
  columns: [
    { header: 'NAME', value: (s) => s.name },
    { header: 'SOURCE', value: (s) => s.source },
    { header: 'INSTALLED', value: (s) => (s.installed ? color.green('✓') : color.dim('✗')) },
    { header: 'RUNNING', value: (s) => (s.running ? color.green('✓') : color.dim('✗')) },
    { header: 'PID', value: (s) => s.pid?.toString() ?? '-', wide: true },
    { header: 'PORT', value: (s) => s.port?.toString() ?? '-' },
  ],
};

const mounts: ResourceDef<MountDto> = {
  name: 'mounts',
  aliases: ['mount'],
  description: 'Cross-app mounts into a container instance (`aura mount`)',
  verbs: ['get', 'delete'],
  scopes: ['app', 'instance'],
  nameOf: (m) => m.id,
  list: async (ctx) => {
    let ids: string[];
    if (ctx.instance) ids = [ctx.instance];
    else {
      const all = await fetchApps();
      ids = liveInstances(all)
        .filter((i) => canMount(i) && (!ctx.app || i.appId === ctx.app))
        .map((i) => i.instanceId);
    }
    const out: MountDto[] = [];
    for (const id of ids) {
      try {
        // includeSidecars: the instance's OS sidecars' mounts too — their
        // INSTANCE column reads `<instance>--<sidecar>`. Older shells ignore it.
        const res = await api.get<{ mounts: MountDto[]; sidecarMounts?: Array<{ mounts: MountDto[] }> }>(
          `/api/instances/${encodeURIComponent(id)}/mounts?includeSidecars=1`,
        );
        out.push(...(res.mounts ?? []), ...(res.sidecarMounts ?? []).flatMap((g) => g.mounts));
      } catch (err) { if (ctx.instance) throw err; }
    }
    return out;
  },
  columns: [
    { header: 'INSTANCE', value: (m) => m.instanceId },
    { header: 'TARGET', value: (m) => m.id },
    { header: 'KIND', value: (m) => m.kind },
    { header: 'MODE', value: (m) => (m.mode === 'rw' ? color.yellow('rw') : 'ro') },
    { header: 'PATH', value: (m) => m.containerPath },
    { header: 'ORIGIN', value: (m) => (m.origin === 'inherited' ? color.dim('inherited') : m.origin ?? '-') },
  ],
};

const ports: ResourceDef<PortDto> = {
  name: 'ports',
  aliases: ['port'],
  description: 'Port exposes into another app or onto the host (`aura port`)',
  verbs: ['get', 'delete'],
  scopes: ['app', 'instance'],
  nameOf: (p) => p.id,
  list: async (ctx) => {
    const all = await fetchApps();
    const owners = liveInstances(all)
      .filter((i) => (!ctx.instance || i.instanceId === ctx.instance) && (!ctx.app || i.appId === ctx.app));
    const out: Array<PortDto & { ownerAppId?: string }> = [];
    for (const inst of owners) {
      try {
        const res = await api.get<{ ports: PortDto[] }>(`/api/instances/${encodeURIComponent(inst.instanceId)}/ports`);
        out.push(...(res.ports ?? []));
      } catch { /* vanished mid-loop */ }
    }
    return out;
  },
  columns: [
    { header: 'OWNER', value: (p) => p.ownerInstanceId },
    { header: 'ID', value: (p) => p.id },
    { header: 'KIND', value: (p) => p.kind },
    { header: 'SOURCE', value: (p) => `${p.sourceAppId}:${p.sourcePort}` },
    { header: 'LISTEN', value: (p) => (p.kind === 'host' ? `host ${p.bindAddr}:${p.port}` : `target 127.0.0.1:${p.port}`) },
    { header: 'STICKY', value: (p) => (p.sticky ? 'yes' : '') },
  ],
};

interface HostDto {
  id: string; appId: string; name: string; target: string; port: number | null;
  status: 'live' | 'catalog'; url: string | null; reason?: string;
}

const hosts: ResourceDef<HostDto> = {
  name: 'hosts',
  aliases: ['host'],
  description: 'App hosts: apps served at their own host name {name}--{desktop host}',
  verbs: ['get'],
  scopes: ['app'],
  nameOf: (h) => h.name,
  list: async (ctx) => {
    const res = await api.get<{ hosts: HostDto[] }>(
      ctx.app ? `/api/apps/${encodeURIComponent(ctx.app)}/hosts` : '/api/hosts');
    return res.hosts ?? [];
  },
  columns: [
    { header: 'NAME', value: (h) => h.name },
    { header: 'APP', value: (h) => h.appId },
    { header: 'TARGET', value: (h) => (h.port != null ? `${h.target}:${h.port}` : h.target) },
    { header: 'STATUS', value: (h) => h.status },
    // The CLI reaches the shell by its container name, which has no label to
    // prepend; the browser's URL is `{name}--{the host you open AuraOS at}`.
    { header: 'URL', value: (h) => h.url ?? `${h.name}--<desktop host>` },
  ],
};

/** `GET /api/interfaces` items (core `InterfaceView`): the authoritative list of what apps provide. */
interface InterfaceDto {
  id: string; appId: string; name: string; kind: string; version?: string; address: string;
  description?: string; status: string; url?: string;
}

/**
 * The Interface Registry (D96: the one source of interface information).
 * Generic access to any entry, whatever the client: `$OS_API_BASE` + `url`,
 * with `Authorization: Bearer $AURA_INSTANCE_TOKEN` (the caller's session
 * credential, never written into a file).
 */
const interfaces: ResourceDef<InterfaceDto> = {
  name: 'interfaces',
  aliases: ['interface', 'iface'],
  description: 'Interface Registry: MCP servers, REST/HTTP and WebSocket endpoints apps provide (URL relative to $OS_API_BASE)',
  // grant / revoke: an app's use of another app's protected interface (D112, commands/interface-grant.ts).
  verbs: ['get', 'grant', 'revoke'],
  scopes: ['app'],
  nameOf: (i) => i.id,
  list: async (ctx) => {
    const q = new URLSearchParams({ consumers: '0', ...(ctx.app ? { appId: ctx.app } : {}) });
    const res = await api.get<{ interfaces: InterfaceDto[] }>(`/api/interfaces?${q}`);
    return res.interfaces ?? [];
  },
  columns: [
    { header: 'ID', value: (i) => i.id },
    { header: 'KIND', value: (i) => i.kind },
    { header: 'STATUS', value: (i) => (i.status === 'live' ? color.green('live') : i.status === 'down' ? color.yellow('down') : color.dim(i.status)) },
    { header: 'URL', value: (i) => i.url ?? color.dim('-') },
    { header: 'VERSION', value: (i) => i.version ?? '-', wide: true },
    { header: 'DESCRIPTION', value: (i) => i.description ?? '', wide: true },
  ],
};

interface ScopeRow { id: string; appsDir: string; dataDir: string; immutable: boolean; appCount: number; gitRepo: string | null }

const scopes: ResourceDef<ScopeRow> = {
  name: 'scopes',
  aliases: ['scope'],
  description: 'App installation scopes (system / global / user)',
  verbs: ['get'],
  nameOf: (s) => s.id,
  list: async () => api.get<ScopeRow[]>('/api/scopes'),
  columns: [
    { header: 'SCOPE', value: (s) => s.id },
    { header: 'APPS', value: (s) => String(s.appCount) },
    { header: 'IMMUTABLE', value: (s) => (s.immutable ? 'yes' : 'no') },
    { header: 'APPS-DIR', value: (s) => s.appsDir },
    { header: 'DATA-DIR', value: (s) => s.dataDir, wide: true },
    { header: 'GIT', value: (s) => s.gitRepo ?? '—' },
  ],
};

interface ThemeRow { id: string; name: string; tone?: string; active: string }

const themes: ResourceDef<ThemeRow> = {
  name: 'themes',
  aliases: ['theme'],
  description: 'Theme presets; ACTIVE marks the dark/light slot in use',
  verbs: ['get', 'set'],
  nameOf: (t) => t.id,
  list: async () => {
    const data = await api.get<{ themes: Array<{ id: string; name: string; tone?: string }> }>('/api/os/themes');
    const cur = await api
      .get<{ value?: { themeIdDark?: string; themeIdLight?: string } }>('/api/kv/os/theme')
      .catch(() => null);
    return (data.themes ?? []).map((t) => ({
      ...t,
      active: [t.id === cur?.value?.themeIdDark ? 'dark' : '', t.id === cur?.value?.themeIdLight ? 'light' : '']
        .filter(Boolean).join(','),
    }));
  },
  columns: [
    { header: 'ID', value: (t) => t.id },
    { header: 'NAME', value: (t) => t.name },
    { header: 'TONE', value: (t) => t.tone ?? '-' },
    { header: 'ACTIVE', value: (t) => (t.active ? color.green(t.active) : '') },
  ],
};

/**
 * D17: one app's effective permissions. `permissions` is every permission
 * its authorization reads now (the manifest's `permissions[]`, plus what an
 * applied operating profile added once its setup is ready); `declared` the
 * manifest's own; `origins` where each one comes from.
 */
export interface PermRow { app: string; permissions: string[]; declared: string[]; origins: Record<string, string> }

/** The perms row of an app (D17): the effective list with origins when the shell sends it, else the manifest's. */
export function permRowOf(a: Pick<AppDto, 'manifest' | 'effectivePermissions'>): PermRow {
  const declared = a.manifest.permissions ?? [];
  const eff = a.effectivePermissions ?? declared.map((permission) => ({ permission, origin: 'manifest' }));
  return { app: a.manifest.id, permissions: eff.map((e) => e.permission), declared: [...declared], origins: Object.fromEntries(eff.map((e) => [e.permission, e.origin])) };
}

const permText = (p: PermRow): string => (p.permissions.length
  ? p.permissions.map((x) => (p.origins[x] && p.origins[x] !== 'manifest' ? `${x} ${color.dim(`(${p.origins[x]})`)}` : x)).join(', ')
  : color.dim('(none)'));

const permissions: ResourceDef<PermRow> = {
  name: 'permissions',
  aliases: ['permission', 'perms', 'perm'],
  description: "Apps' effective permissions: manifest permissions[] plus what an applied profile added (origin shown)",
  verbs: ['get', 'grant', 'revoke'],
  scopes: ['app'],
  nameOf: (p) => p.app,
  list: async (ctx) => (await fetchApps())
    .filter((a) => !ctx.app || a.manifest.id === ctx.app)
    .map(permRowOf)
    .sort((a, b) => a.app.localeCompare(b.app)),
  columns: [
    { header: 'APP', value: (p) => p.app },
    { header: 'PERMISSIONS', value: permText },
  ],
};

interface NotifPermRow { app: string; scope: string | null; sends: boolean; requested: string[]; granted: string[]; effective: string[]; reads?: string }

const short = (ps: string[]) => (ps.length ? ps.map((p) => p.replace('notifications.', '')).join(',') : color.dim('-'));

/**
 * Privileged notification permissions (locked, popup, read, systemModal): the manifest
 * requests, the owner grants. Reading is an owner view too (D50: from a sandbox,
 * one click in the desktop).
 */
const notifPerms: ResourceDef<NotifPermRow> = {
  name: 'notif-perms',
  aliases: ['notif-perm', 'nperm'],
  description: 'Privileged notification permissions: requested (manifest) vs granted (owner)',
  verbs: ['get', 'grant', 'revoke'],
  scopes: ['app'],
  nameOf: (p) => p.app,
  list: async (ctx) => {
    const d = await api.get<{ apps: Array<{ appId: string; scope: string | null; sends: boolean; requested: string[]; granted: string[]; effective: string[]; read?: { label: string } }> }>('/api/admin/grants');
    return d.apps
      .filter((a) => !ctx.app || a.appId === ctx.app)
      .map((a) => ({ app: a.appId, scope: a.scope, sends: a.sends, requested: a.requested, granted: a.granted, effective: a.effective, ...(a.read ? { reads: a.read.label } : {}) }));
  },
  columns: [
    { header: 'APP', value: (p) => p.app },
    { header: 'SENDS', value: (p) => (p.sends ? 'yes' : color.dim('no')) },
    { header: 'REQUESTED', value: (p) => short(p.requested) },
    { header: 'GRANTED', value: (p) => short(p.granted) },
    { header: 'EFFECTIVE', value: (p) => short(p.effective) },
    { header: 'READS', value: (p) => p.reads ?? color.dim('-') },
    { header: 'SCOPE', value: (p) => p.scope ?? '-', wide: true },
  ],
};

/** One grant the owner gave (GET /api/admin/grants): a privileged permission, or an interface grant (D112). */
export interface GrantRow {
  subject: string;
  permission: string;
  /** `os`, or `user:<id>` (an interface grant is one user's). */
  scope: string;
  /** Interface grants: the kernel's verdict (active, suspended, expired, undeclared, …); others: active. */
  status: string;
  tools?: string[];
  expiresAt?: number | null;
  grantedAt: number;
  lastUsedAt?: number;
}

interface GrantRecordDto { subject: { kind: string; id: string }; permission: string; scope?: { kind: string; id?: string }; grantedAt: number }
interface InterfaceGrantDto { appId: string; permission: string; userId: string; status: string; tools: string[]; effectiveTools: string[]; expiresAt: number | null; grantedAt: number; lastUsedAt?: number }

const scopeText = (s: GrantRecordDto['scope']): string => (!s || s.kind === 'os' ? 'os' : `${s.kind}:${s.id ?? ''}`);
const when = (ms: number | null | undefined): string => (typeof ms === 'number' ? new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '');

/**
 * Every grant the owner gave: privileged permissions (notification, Context,
 * credential, …) and interface grants with their tools, expiry and status,
 * expired and suspended ones included. Read-only: change them with
 * `aura grant|revoke`, Settings → Users & Identities, or `aura secret rm`.
 */
const grants: ResourceDef<GrantRow> = {
  name: 'grants',
  aliases: ['grant'],
  description: 'Grants the owner gave: privileged permissions and interface grants (tools, expiry, status)',
  verbs: ['get'],
  scopes: ['app'],
  nameOf: (g) => g.subject.replace(/^app:/, ''),
  list: async (ctx) => {
    const d = await api.get<{ grants?: GrantRecordDto[]; interfaceGrants?: InterfaceGrantDto[] }>('/api/admin/grants');
    const rows: GrantRow[] = [
      ...(d.grants ?? []).filter((g) => !g.permission.startsWith('interface.use:')).map((g) => ({
        subject: `${g.subject.kind}:${g.subject.id}`, permission: g.permission, scope: scopeText(g.scope), status: 'active', grantedAt: g.grantedAt,
      })),
      ...(d.interfaceGrants ?? []).map((g) => ({
        subject: `app:${g.appId}`, permission: g.permission, scope: `user:${g.userId}`, status: g.status,
        tools: g.status === 'active' ? g.effectiveTools : g.tools, expiresAt: g.expiresAt, grantedAt: g.grantedAt,
        ...(g.lastUsedAt !== undefined ? { lastUsedAt: g.lastUsedAt } : {}),
      })),
    ];
    return rows
      .filter((g) => !ctx.app || g.subject === `app:${ctx.app}`)
      .sort((a, b) => a.subject.localeCompare(b.subject) || a.permission.localeCompare(b.permission));
  },
  columns: [
    { header: 'SUBJECT', value: (g) => g.subject },
    { header: 'PERMISSION', value: (g) => g.permission },
    { header: 'STATUS', value: (g) => (g.status === 'active' ? color.green('active') : color.yellow(g.status)) },
    { header: 'EXPIRES', value: (g) => (g.expiresAt === undefined ? color.dim('-') : g.expiresAt === null ? 'never' : when(g.expiresAt)) },
    { header: 'TOOLS', value: (g) => (g.tools ? g.tools.join(',') : color.dim('-')) },
    { header: 'SCOPE', value: (g) => g.scope, wide: true },
    { header: 'GRANTED', value: (g) => when(g.grantedAt), wide: true },
    { header: 'LAST-USED', value: (g) => when(g.lastUsedAt) || color.dim('-'), wide: true },
  ],
};

interface CtxGrantRow { app: string; user: string; selector: string; mode: string; keys: string; installation: string; counts: boolean; status: string }

/**
 * D120: Context key grants per installation and user (metadata only, never a
 * value), the running instances that still hold a revoked key, and the
 * migration suggestions (a declared-key grant the manifest no longer declares).
 */
const ctxGrants: ResourceDef<CtxGrantRow> = {
  name: 'ctx-grants',
  aliases: ['ctx-grant', 'ctx', 'context-grants'],
  description: 'Context key grants per app installation and user (exact or PREFIX_*); restart-required instances; migration suggestions',
  verbs: ['get', 'grant', 'revoke'],
  scopes: ['app'],
  nameOf: (r) => `${r.app}:${r.selector}`,
  list: async (ctx) => {
    const d = await api.get<{
      grants: Array<{ appId: string; installationId: string | null; userId: string; selector: string; mode: string; keys?: string[]; counts: boolean }>;
      instances: Array<{ instanceId: string; appId: string; userId: string; keys: string[]; revoked: string[] }>;
      suggestions: Array<{ appId: string; userId: string; key: string; command: string }>;
    }>('/api/admin/grants?view=context');
    const mine = <T extends { appId: string }>(xs: T[]) => xs.filter((x) => !ctx.app || x.appId === ctx.app);
    return [
      ...mine(d.grants).map((g) => ({
        app: g.appId, user: g.userId, selector: g.selector, mode: g.mode, keys: g.keys?.join(',') ?? (g.mode === 'future' ? '(all matching)' : g.selector),
        installation: g.installationId ?? '-', counts: g.counts, status: g.counts ? 'granted' : 'inactive (other installation)',
      })),
      ...mine(d.instances).filter((i) => i.revoked.length).map((i) => ({
        app: i.appId, user: i.userId, selector: i.instanceId, mode: '-', keys: i.revoked.join(','), installation: '-', counts: false,
        status: `credentials revoked — restart required (aura restart inst ${i.instanceId})`,
      })),
      ...mine(d.suggestions).map((x) => ({
        app: x.appId, user: x.userId, selector: x.key, mode: '-', keys: x.key, installation: '-', counts: false,
        status: `suggested (manifest no longer declares it): ${x.command}`,
      })),
    ];
  },
  columns: [
    { header: 'APP', value: (r) => r.app },
    { header: 'USER', value: (r) => r.user },
    { header: 'KEY', value: (r) => r.selector },
    { header: 'MODE', value: (r) => r.mode },
    { header: 'KEYS', value: (r) => r.keys },
    { header: 'STATUS', value: (r) => (r.counts ? color.green(r.status) : color.dim(r.status)) },
    { header: 'INSTALLATION', value: (r) => r.installation, wide: true },
  ],
};

/** Display order for help, api-resources and completion. */
export const RESOURCES: ResourceDef[] = [
  apps, instances, sidecars, activities, capabilities, services, mounts, ports, hosts, interfaces, scopes, themes, permissions, notifPerms, grants, ctxGrants,
];

/** Look a resource up by any of its names (`inst`, `instance`, `instances`). */
export function findResource(token: string): ResourceDef | undefined {
  const t = token.toLowerCase();
  return RESOURCES.find((r) => r.name === t || r.aliases.includes(t));
}

/** `apps (app)`-style label used in help text. */
export function resourceLabel(r: ResourceDef): string {
  return `${r.name} (${r.aliases.join(', ')})`;
}

/** Resources a verb accepts, by their shortest name, for usage lines. */
export function resourcesFor(verb: string): string[] {
  return RESOURCES.filter((r) => r.verbs.includes(verb)).map((r) => shortName(r));
}

export function shortName(r: ResourceDef): string {
  return [r.name, ...r.aliases].reduce((a, b) => (b.length < a.length ? b : a));
}
