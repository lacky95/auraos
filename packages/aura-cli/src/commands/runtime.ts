/**
 * `aura runtime` (Phase 5 stream R, ARI §5.1, D75): the runtimes apps run
 * in, the Runtime Settings and the per-installation overrides. Shell route:
 * `/api/admin/runtimes/**` (shell lib/runtimes.ts). Reads answer directly;
 * every change is the owner's with the password (`fresh`): from the System
 * Terminal the owner confirms it in the desktop, on the host it acts
 * directly. A change applies to the next start of an app.
 *
 *   aura runtime ls                         the runtimes: version, enabled, default, health, instances
 *   aura runtime show <id>                  version, ARI, health checks, every capability (and the
 *                                           feature view when the shell serves it), settings (with
 *                                           their schema), apps on it, instances on older settings
 *   aura runtime set <id> <key>=<value>…    change settings (validated against the schema)
 *   aura runtime enable|disable <id>        disable: --stop-instances when instances run
 *   aura runtime default [<id>]             show or set the default for apps that name none
 *   aura runtime check <id> [--app <app>] [--need jump,mount,closed]   would it run there? (read-only)
 *   aura runtime override ls|rm <app>       the overrides (migration or owner); rm: next start without it
 *   aura runtime override set <app> <runtime> [k=v…]   the owner's override (ARI-3), capability-checked
 *   aura runtime migrate [--adopt-default <app> | --keep <app> <runtime>]   the open D75 decisions
 *   aura runtime migrate --report [-o json] the D75 report, read-only: the dry-run classification,
 *                                           the recorded state and what a start does now
 *   aura runtime ownership [-o json]        D121: owned / foreign / ambiguous resources per runtime,
 *                                           collisions and the duplicate-identity / scope guard (read-only)
 *   aura runtime adopt --preview <ref…> | --legacy [-o json]   the read-only adopt plan (D-6, D-4);
 *                                           `--apply <plan-id>` is refused until Phase 8 stream 8.O
 *   aura runtime gc --dry-run [-o json]     the runtime GC plan (D-10), read-only; `--apply <plan-id>` runs
 *                                           exactly that plan (owner, fresh; D124 runtime.gc.run)
 *   aura runtime migration [-o json]        D121 O11: the D-4 switch journals with their acceptance report;
 *                                           `--accept <id> --report <digest> --decide <ref>=adopt|manual-removal`
 *                                           the owner's explicit acceptance (fresh; D124 runtime.migration.accept)
 */
import type { Command } from 'commander';
import { api, type ShellError } from '../lib/client.js';
import { color, fail, ok, table } from '../lib/format.js';

const ROUTE = '/api/admin/runtimes';

type SettingsField = { type: string; title: string; description?: string; default?: unknown; enum?: string[] };
/**
 * A feature of the derived feature view (D100 §12; the K addendum serves it):
 * feasibility only. Capabilities and permissions stay the one authorization
 * gate; both must hold.
 */
export interface FeatureView {
  id: string; support: 'supported' | 'conditional' | 'unsupported';
  applyMode?: 'live' | 'restart-required' | 'recreate-required'; constraints?: Record<string, string | number | boolean>;
}
export interface RuntimeView {
  id: string; title: string; description: string; builtIn: boolean; alwaysEnabled: boolean; enabled: boolean; isDefault: boolean;
  version?: string; ari?: number; settingsVersion?: number;
  settingsSchema: { properties: Record<string, SettingsField> };
  settings: Record<string, unknown>;
  capabilities: Record<string, unknown>;
  features?: FeatureView[];
  health: { status: 'ok' | 'degraded' | 'unavailable'; detail?: string; checks?: Array<{ id: string; ok: boolean; detail?: string }> };
  /** The host switches the module reads (display only). */
  hostSwitches?: Record<string, string | null>;
  instances: Array<{ instanceId: string; appId: string; state: string; source?: string; restartToApply?: boolean }>;
  restartToApply?: number;
}
export interface InstallationView {
  appId: string; installationId: string | null; sandbox: 'explicit' | 'omitted';
  runtime: string | null; source: string | null; needs?: string[]; override?: boolean;
  error?: { code: string; message: string; category?: string; missing?: string[]; suggest?: string[] };
}
export interface MigrationReportView {
  d75: string | null;
  env: { useProotEnv?: string; rootfsPresent: boolean };
  installations: Array<{
    appId: string; installationId: string | null; sandbox: string; legacy: string; decision: string; reason: string;
    override: OverrideView | null; pending: PendingView | null;
    current: { runtime: string | null; source: string | null; error?: { code: string; message: string; category?: string } };
  }>;
  reports: Array<{ file: string; recordedAt: string | null; installations: number; counts: Record<string, number>; error?: string }>;
  /** The feature view of the runtimes in use (absent from an older shell). */
  features?: Record<string, FeatureView[]>;
}
export interface OverrideView { installationId: string; appId?: string; runtime: string; source: string; legacy?: string; recordedAt: string; settings?: Record<string, unknown> }
export interface PendingView { installationId: string; appId: string; legacy: string; reason: string; sandbox: string; recordedAt: string }
export interface RuntimesState {
  default: string; trusted: boolean; useProotEnv: string | null;
  runtimes: RuntimeView[]; installations: InstallationView[]; overrides: OverrideView[]; pending: PendingView[];
  migration: { d75: string | null };
}

/** Human labels for the capability table (Settings shows the same). */
export const CAPABILITY_LABELS: Record<string, string> = {
  isolation: 'Isolation',
  network: 'Network',
  appHome: 'App Home',
  privateHomeSession: 'Private Home in jump',
  sessionExec: 'Isolated jump session',
  identity: 'Per-app identities',
  readOnlyBinds: 'Read-only binds (closed apps)',
  hostFilesystem: 'Host filesystem',
  mounts: 'Cross-app mounts',
  idmappedMounts: 'Writable cross-uid mounts',
  portExpose: 'Port expose',
  sidecars: 'Sidecars',
  warmPool: 'Warm pool',
  survivesShellRestart: 'Survives a shell restart',
  usage: 'Usage metering',
  gpu: 'GPU',
  userNamespaces: 'Nested sandboxes (user namespaces)',
};

/**
 * Capabilities a request can need (core `RUNTIME_BOOLEAN_CAPABILITIES` minus
 * the two that are facts, never needs): `false` means such a request fails
 * closed, never a weaker substitute.
 */
const NEVER_NEEDED = new Set(['survivesShellRestart', 'usage']);

/** A capability value for people: booleans as yes/no, with the fail-closed note. */
export function capabilityText(key: string, v: unknown): string {
  if (v === true) return 'yes';
  if (v === false) return NEVER_NEEDED.has(key) ? 'no' : 'no, fails closed';
  return String(v);
}

/** A feature row for people (D100 §12): support, how a change applies, constraints. Advisory is never shown as enforced. */
export function featureText(f: FeatureView): string {
  const c = Object.entries(f.constraints ?? {}).map(([k, v]) => `${k}: ${String(v)}`);
  return [f.support, ...(f.applyMode ? [f.applyMode] : []), ...c].join(', ');
}

/**
 * What kind of "no" a refusal is (D100 §17), from its standard `category`
 * when the shell sends one, else from the code: not authorized, not
 * supported, temporarily failed, restart required, not yet applied.
 */
export function refusalKind(b: { category?: string; error?: string; code?: string }): string | null {
  // The kernel sends kebab-case (`unsupported-feature`); D100 names them UNSUPPORTED_FEATURE.
  const c = (b.category ?? '').toUpperCase().replace(/-/g, '_');
  if (c === 'PERMISSION_DENIED') return 'not authorized';
  if (c === 'UNSUPPORTED_FEATURE' || c === 'UNSUPPORTED_OPERATION') return 'not supported';
  if (c === 'RUNTIME_UNAVAILABLE' || c === 'OPERATION_TIMEOUT' || c === 'RESOURCE_EXHAUSTED' || c === 'CONFLICT') return 'temporarily failed';
  if (c === 'RESTART_REQUIRED' || c === 'RECREATE_REQUIRED') return 'restart required';
  if (c === 'PROVISIONING_FAILED' || c === 'ENFORCEMENT_FAILED') return 'not applied';
  const code = b.code ?? b.error;
  if (code === 'capability-missing' || code === 'runtime-not-installed' || code === 'runtime-disabled') return 'not supported';
  if (code === 'owner-required' || code === 'cancelled' || code === 'unauthenticated') return 'not authorized';
  if (code === 'conflict') return 'temporarily failed';
  return null;
}

/** `key=value` arguments to a settings object; values stay strings (the schema parses them). */
export function parseAssignments(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of args) {
    const i = a.indexOf('=');
    if (i <= 0) throw new Error(`expected <key>=<value>, got: ${a}`);
    out[a.slice(0, i)] = a.slice(i + 1);
  }
  return out;
}

export function runtimeRows(s: RuntimesState): Array<Record<string, string>> {
  return s.runtimes.map((r) => ({
    RUNTIME: r.id,
    VERSION: r.version ?? '-',
    ENABLED: r.enabled ? color.green('yes') : color.yellow('no'),
    DEFAULT: r.isDefault ? color.bold('*') : '',
    HEALTH: r.health.status === 'ok' ? 'ok' : color.yellow('unavailable'),
    APPS: String(s.installations.filter((i) => i.runtime === r.id && !i.error).length),
    INSTANCES: String(r.instances.length),
    TITLE: r.title,
  }));
}

function refusal(err: unknown): string {
  const body = (err as ShellError).body;
  if (body) {
    try {
      const b = JSON.parse(body) as { message?: string; error?: string; category?: string; code?: string };
      const kind = refusalKind(b);
      return `${b.message ?? b.error ?? body}${kind ? ` (${kind})` : ''}`;
    } catch { return body; }
  }
  return (err as Error).message;
}

async function state(): Promise<RuntimesState> {
  return api.get<RuntimesState>(ROUTE);
}

function runtimeOf(s: RuntimesState, id: string): RuntimeView {
  const r = s.runtimes.find((x) => x.id === id);
  if (!r) fail(`runtime ${id} is not installed. Installed: ${s.runtimes.map((x) => x.id).join(', ')}`);
  return r;
}

async function ls(json: boolean): Promise<void> {
  const s = await state();
  if (json) { console.log(JSON.stringify(s, null, 2)); return; }
  console.log(table(runtimeRows(s)));
  if (!s.trusted) console.log(color.dim('\nRuntime Settings: built-in defaults (nothing stored yet).'));
  if (s.overrides.length) console.log(`\n${s.overrides.length} override(s): aura runtime override ls`);
  if (s.pending.length) {
    console.log(color.yellow(`\n${s.pending.length} app(s) wait for a runtime migration decision and do not start: aura runtime migrate`));
  }
}

async function show(id: string): Promise<void> {
  const s = await state();
  const r = runtimeOf(s, id);
  console.log(`${color.bold(r.title)} (${r.id})${r.isDefault ? color.dim('  · the default') : ''}`);
  console.log(color.dim(r.description));
  console.log(`version:   ${r.version ?? '-'}  ${color.dim(`ARI ${r.ari ?? '-'} · settings v${r.settingsVersion ?? '-'}`)}`);
  console.log(`enabled:   ${r.enabled ? color.green('yes') : color.yellow('no')}${r.alwaysEnabled ? color.dim(' (always)') : ''}`);
  console.log(`health:    ${r.health.status === 'ok' ? 'ok' : color.yellow(`${r.health.status}${r.health.detail ? `: ${r.health.detail}` : ''}`)}`);
  for (const c of r.health.checks ?? []) console.log(`  ${c.ok ? color.green('ok ') : color.yellow('no ')} ${c.id}${c.detail ? color.dim(`  ${c.detail}`) : ''}`);
  for (const [k, v] of Object.entries(r.hostSwitches ?? {})) console.log(`${k}: ${v ?? color.dim('(unset)')} ${color.dim('(on the container, read-only)')}`);
  console.log('\ncapabilities:');
  for (const [k, v] of Object.entries(r.capabilities)) console.log(`  ${(CAPABILITY_LABELS[k] ?? k).padEnd(30)} ${capabilityText(k, v)}`);
  if (r.features?.length) {
    console.log(`\nfeatures ${color.dim('(feasibility; capabilities and permissions still decide)')}:`);
    for (const f of r.features) console.log(`  ${f.id.padEnd(30)} ${f.support === 'supported' ? featureText(f) : color.yellow(featureText(f))}`);
  }
  const fields = Object.entries(r.settingsSchema.properties);
  console.log('\nsettings:');
  if (!fields.length) console.log(color.dim('  (none)'));
  for (const [k, f] of fields) {
    console.log(`  ${k} = ${JSON.stringify(r.settings[k] ?? null)}${f.enum ? color.dim(`  (${f.enum.join(' | ')})`) : ''}`);
    if (f.description) console.log(color.dim(`      ${f.description}`));
  }
  const apps = s.installations.filter((i) => i.runtime === r.id);
  console.log('\napps:');
  if (!apps.length) console.log(color.dim('  (none)'));
  for (const a of apps) {
    const needs = a.needs?.length ? color.dim(`  needs ${a.needs.join(', ')}`) : '';
    console.log(`  ${a.appId.padEnd(36)} ${a.error ? color.yellow(a.error.message) : color.dim(a.source ?? '')}${needs}`);
  }
  if (r.instances.length) console.log(`\ninstances: ${r.instances.map((i) => `${i.instanceId}${i.restartToApply ? color.yellow(' (restart to apply)') : ''}`).join(', ')}`);
  if (r.restartToApply) console.log(color.yellow(`${r.restartToApply} instance(s) run on older settings or another runtime: restart them to apply.`));
}

/** An app id or an installation id to the override or decision it names. */
function byApp<T extends { installationId: string; appId?: string }>(list: T[], ref: string): T | undefined {
  return list.find((o) => o.installationId === ref || o.appId === ref);
}

async function change<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (err) { fail(`${what}: ${refusal(err)}`); }
}

/** The report's rows for people: legacy vs now, and why (the recorded override, the open decision, the source). */
export function reportRows(r: MigrationReportView): Array<Record<string, string>> {
  return r.installations.map((i) => ({
    APP: i.appId,
    SANDBOX: i.sandbox,
    BEFORE: i.legacy,
    D75: i.decision,
    RECORDED: i.pending ? `decision open (${i.pending.reason})` : i.override ? `${i.override.source} → ${i.override.runtime}` : '-',
    NOW: i.current.error
      ? color.yellow(`${i.current.runtime ?? '?'}: ${i.current.error.code}${refusalKind(i.current.error) ? ` (${refusalKind(i.current.error)})` : ''}`)
      : `${i.current.runtime} (${i.current.source})`,
  }));
}

async function report(json: boolean): Promise<void> {
  const r = await api.get<MigrationReportView>(`${ROUTE}/migration`);
  if (json) { console.log(JSON.stringify(r, null, 2)); return; }
  console.log(r.d75 ? `Runtime migration (D75) recorded ${r.d75}.` : color.yellow('Runtime migration (D75) not recorded yet: this is a dry run.'));
  console.log(color.dim(`AURA_USE_PROOT=${r.env.useProotEnv ?? '(unset)'}, PRoot rootfs ${r.env.rootfsPresent ? 'present' : 'missing'}; read-only, nothing is written.`));
  if (r.installations.length) console.log(`\n${table(reportRows(r))}`);
  console.log('\nrecorded reports:');
  if (!r.reports.length) console.log(color.dim('  (none)'));
  for (const f of r.reports) {
    console.log(`  ${f.file}  ${f.error ? color.yellow(`unreadable: ${f.error}`) : `${f.installations} installation(s): ${f.counts['unchanged'] ?? 0} unchanged, ${f.counts['override'] ?? 0} kept, ${f.counts['incompatible'] ?? 0} decision needed`}`);
  }
  // D100 §12: the feasibility of the runtimes in use (capabilities and permissions still decide).
  for (const [id, fs] of Object.entries(r.features ?? {})) {
    const limited = fs.filter((f) => f.support !== 'supported');
    console.log(`\n${id} features: ${limited.length ? limited.map((f) => `${f.id} ${featureText(f)}`).join('; ') : 'all supported'}`);
  }
  const open = r.installations.filter((i) => i.pending).length;
  if (open) console.log(color.yellow(`\n${open} decision(s) open: aura runtime migrate`));
}

// ── D121 runtime resource ownership (O9/O10 skeleton) ──────────────────────

interface OwnershipResourceView { ref: string; kind: string; kindKnown: boolean; name: string; class: string; reason: string; systemId?: string; state?: string }
interface OwnershipReportView {
  runtime: string; systemId: string; scope?: string; basis: string; counts: Record<string, number>;
  resources: OwnershipResourceView[]; collisions: Array<{ resource: OwnershipResourceView; detail: string }>;
  guard: GuardView;
}
/** The O4 guard as the kernel reports it; `scope` (R-4 B): the failed deployment witnesses, when any. */
interface GuardView {
  state: string; conflicts: OwnershipResourceView[]; selfUnknown?: boolean;
  scope?: { expected: string; declared: string | null; failures: Array<{ witness: string; detail: string }> };
}
interface Unavailable { runtime: string; error: string; message: string }
interface AdoptPlanView {
  planId: string; runtime: string; guard: string; adoptable: number; notFound: string[];
  items: Array<{ ref: string; name: string; kind: string; current: { class: string; reason: string; systemId?: string }; evidence: string[]; dependencies: string[]; change: string; refusal?: { code: string; message: string } }>;
}
interface GcPlanView {
  planId: string; runtime: string; guard: string; skipped: { foreign: number; ambiguous: number };
  items: Array<{ ref: string; name: string; kind: string; reason: string }>; protected: Array<{ ref: string; name: string; kind: string; reason: string }>;
}
interface InventoryView {
  v: 1; inventoryId: string; runtime: string; systemId: string; scope?: string; basis: 'kernel' | 'offline';
  guard: OwnershipReportView['guard']; counts: Record<string, number>; claim: AdoptPlanView;
  unreferenced: Array<{ ref: string; name: string; kind: string; reason: string; state?: string; why: string }>;
  owned: Array<{ ref: string; name: string; kind: string; logical?: string; state?: string }>;
  collisions: Array<{ resource: OwnershipResourceView; detail: string }>;
  foreign: Array<{ ref: string; name: string; kind: string; systemId?: string; state?: string }>;
  gc: GcPlanView; evidence: { instances: number; users: number; sources: Record<string, number> };
}
const isUnavailable = (x: object): x is Unavailable => 'error' in x;
const shortRef = (ref: string) => ref.replace(/^(\w+):([0-9a-f]{12})[0-9a-f]{52}$/, '$1:$2');
const classText = (c: string) => (c === 'owned' ? color.green(c) : c === 'foreign' ? c : color.yellow(c));
const guardText = (g: string) => (g === 'ok' ? 'ok' : color.yellow(g));

/**
 * The guard's detail lines: each conflicting resource and, for a scope mismatch (R-4 B), both scopes, each
 * failed witness and the redeclare commands (the same as the D105 `runtime-scope-mismatch` hint).
 */
export function guardLines(g: GuardView): string[] {
  const out = g.conflicts.map((c) => color.yellow(`  conflict: ${c.name} (${shortRef(c.ref)}, ${c.class}/${c.reason})`));
  if (g.scope) {
    out.push(color.yellow(`  scope mismatch: the deployment declares scope ${g.scope.declared ?? 'unknown'}, this systemId derives scope ${g.scope.expected}`));
    for (const f of g.scope.failures) out.push(color.yellow(`    ${f.witness}: ${f.detail}`));
    out.push(color.dim('  fix: redeclare the deployment from system.json, then start the shell again: Normal `AURA_APP_DATA_VOLUME=<data volume> release-ctl.sh env --redeclare --confirm redeclare`, '
      + 'Developer `os/install/identity-env.sh --redeclare-from --volume <data volume>` (its own checkout); never on the original installation'));
  }
  return out;
}

async function ownership(json: boolean, o: OfflineOpts = {}): Promise<void> {
  if (o.offline) {
    const inv = await offlineInventory(o);
    if (json) { console.log(JSON.stringify(inv, null, 2)); return; }
    printInventory(inv);
    return;
  }
  const r = await api.get<{ runtimes: Array<OwnershipReportView | Unavailable> }>(`${ROUTE}/ownership`);
  if (json) { console.log(JSON.stringify(r, null, 2)); return; }
  for (const rep of r.runtimes) {
    if (isUnavailable(rep)) { console.log(color.yellow(`${rep.runtime}: ${rep.message}`)); process.exitCode = 1; continue; }
    console.log(color.bold(`${rep.runtime}`) + color.dim(` (systemId ${rep.systemId}${rep.scope ? `, scope ${rep.scope}` : ''}, by ${rep.basis})`));
    console.log(`  owned ${rep.counts['owned'] ?? 0}, foreign ${rep.counts['foreign'] ?? 0}, ambiguous ${rep.counts['ambiguous'] ?? 0}; guard ${guardText(rep.guard.state)}${rep.guard.selfUnknown ? color.dim(' (own shell not identified)') : ''}`);
    for (const l of guardLines(rep.guard)) console.log(l);
    for (const c of rep.collisions) console.log(color.yellow(`  collision: ${c.detail}`));
    if (rep.resources.length) {
      console.log(table(rep.resources.map((x) => ({
        CLASS: classText(x.class), KIND: x.kindKnown ? x.kind : `${x.kind}?`, NAME: x.name, STATE: x.state ?? '-', REASON: x.reason, REF: shortRef(x.ref),
      }))).split('\n').map((l) => `  ${l}`).join('\n'));
    }
  }
  console.log(color.dim('\nForeign resources are informational; foreign and ambiguous ones are never touched. Claim own legacy resources with: aura runtime adopt --legacy --preview'));
}

// ── The D-4 claim inventory (O9/O11 stage 1) ──

interface OfflineOpts { offline?: boolean; data?: string }

/**
 * `--offline`: the inventory computed right here, without a shell, from a one-off container on the
 * installation's data volume (the new release's ctl container: `/data` read-only, the Docker socket
 * for reads). The CLI loads the container runtime's resolver from this release's core.
 */
async function offlineInventory(o: OfflineOpts): Promise<InventoryView> {
  const dataDir = o.data ?? process.env['AURA_DATA_DIR'] ?? '/data';
  const core = await import('@aura/core') as unknown as { offlineInventory?: (dir: string) => InventoryView };
  if (typeof core.offlineInventory !== 'function') fail('this release has no offline ownership inventory (D121 O9)');
  try { return core.offlineInventory(dataDir); }
  catch (err) {
    const e = err as { code?: string; message?: string; hint?: string };
    fail(`offline inventory of ${dataDir}: ${e.code ? `${e.code}: ` : ''}${e.message ?? String(err)}${e.hint ? ` (${e.hint})` : ''}`);
  }
}

const countsText = (c: Record<string, number>) => `owned ${c['owned'] ?? 0}, foreign ${c['foreign'] ?? 0}, ambiguous ${c['ambiguous'] ?? 0}`;
const indent = (t: string) => t.split('\n').map((l) => `  ${l}`).join('\n');

function printGc(p: GcPlanView): void {
  console.log(color.bold(`GC dry run`) + color.dim(` (plan ${p.planId}, guard ${p.guard}): ${p.items.length} would be deleted, ${p.protected.length} kept; never collected: foreign ${p.skipped.foreign}, ambiguous ${p.skipped.ambiguous}`));
  if (p.items.length) console.log(indent(table(p.items.map((i) => ({ NAME: i.name, KIND: i.kind, WHY: i.reason, REF: shortRef(i.ref) })))));
  if (p.items.length && p.guard === 'ok') console.log(color.dim(`  run it: aura runtime gc --apply ${p.planId} --runtime ${p.runtime}`));
  const kept: Record<string, number> = {};
  for (const i of p.protected) kept[i.reason] = (kept[i.reason] ?? 0) + 1;
  if (p.protected.length) console.log(color.dim(`  kept: ${Object.entries(kept).map(([k, n]) => `${k} ${n}`).join(', ')}`));
}

/** The inventory for people: what would be claimed (with evidence), what stays untouched and why, what GC would delete. */
export function printInventory(inv: InventoryView): void {
  const src = Object.entries(inv.evidence.sources).map(([k, n]) => `${k} ${n}`).join(', ');
  console.log(color.bold(inv.runtime) + color.dim(` systemId ${inv.systemId}${inv.scope ? `, scope ${inv.scope}` : ''}; inventory ${inv.inventoryId} (${inv.basis})`));
  console.log(`  ${countsText(inv.counts)}; guard ${guardText(inv.guard.state)}`);
  console.log(color.dim(`  evidence: ${inv.evidence.instances} instance record(s)${src ? ` (${src})` : ''}, ${inv.evidence.users} user(s)`));
  for (const l of guardLines(inv.guard)) console.log(l);
  for (const c of inv.collisions) console.log(color.yellow(`  collision: ${c.detail}`));
  const claim = inv.claim;
  const adoptable = claim.items.filter((i) => !i.refusal);
  const refused = claim.items.filter((i) => i.refusal && i.refusal.code !== 'no-evidence');
  console.log(color.bold(`\nClaim`) + color.dim(` (adopt --legacy, plan ${claim.planId}): ${adoptable.length} of ${claim.items.length} ambiguous resource(s) would become this installation's`));
  if (adoptable.length) {
    console.log(indent(table(adoptable.map((i) => ({ NAME: i.name, KIND: i.kind, NOW: i.current.reason, CHANGE: i.change, EVIDENCE: i.evidence.join(', '), REF: shortRef(i.ref) })))));
  }
  if (refused.length) {
    console.log(color.yellow(`  refused (${refused.length}):`));
    console.log(indent(table(refused.map((i) => ({ NAME: i.name, KIND: i.kind, CODE: i.refusal!.code, WHY: i.refusal!.message, REF: shortRef(i.ref) })))));
  }
  console.log(color.bold(`\nAmbiguous, not referenced`) + color.dim(` (${inv.unreferenced.length}): never touched; you decide per item (adopt it, or remove it outside Aura)`));
  if (inv.unreferenced.length) console.log(indent(table(inv.unreferenced.map((u) => ({ NAME: u.name, KIND: u.kind, STATE: u.state ?? '-', REASON: u.reason, REF: shortRef(u.ref) })))));
  if (inv.foreign.length) {
    console.log(color.bold(`\nForeign`) + color.dim(` (${inv.foreign.length}, informational, never touched)`));
    console.log(indent(table(inv.foreign.map((f) => ({ NAME: f.name, KIND: f.kind, SYSTEM: f.systemId ?? '-', STATE: f.state ?? '-' })))));
  }
  console.log('');
  printGc(inv.gc);
}

async function adopt(o: { preview?: boolean; legacy?: boolean; apply?: string; runtime?: string; output: string } & OfflineOpts, refs: string[]): Promise<void> {
  if (o.apply) {
    await change('adopt', () => api.post(`${ROUTE}/ownership/adopt`, { apply: o.apply }));
    return;
  }
  if (!o.preview) fail('aura runtime adopt --preview <ref…> | --legacy   (apply: --apply <plan-id>)');
  if (!refs.length && !o.legacy) fail('name the resource refs (aura runtime ownership) or --legacy');
  if (o.offline) {
    if (!o.legacy || refs.length) fail('--offline takes --legacy only (the D-4 inventory)');
    const inv = await offlineInventory(o);
    if (o.output === 'json') console.log(JSON.stringify(inv, null, 2)); else printInventory(inv);
    return;
  }
  const r = await change('adopt preview', () => api.post<{ plans: Array<AdoptPlanView | Unavailable>; inventories?: InventoryView[] }>(`${ROUTE}/ownership/adopt`, {
    preview: { ...(refs.length ? { refs } : {}), ...(o.legacy ? { legacy: true } : {}), ...(o.runtime ? { runtime: o.runtime } : {}) },
  }));
  if (o.output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
  if (r.inventories?.length) {
    for (const inv of r.inventories) printInventory(inv);
    for (const p of r.plans) if (isUnavailable(p)) { console.log(color.yellow(`${p.runtime}: ${p.message}`)); process.exitCode = 1; }
    console.log(color.dim('\nA preview changes nothing.'));
    return;
  }
  for (const p of r.plans) {
    if (isUnavailable(p)) { console.log(color.yellow(`${p.runtime}: ${p.message}`)); process.exitCode = 1; continue; }
    if (!p.items.length && !p.notFound.length) continue;
    console.log(color.bold(p.runtime) + color.dim(` plan ${p.planId}, guard ${p.guard}: ${p.adoptable} adoptable of ${p.items.length}`));
    if (p.items.length) {
      console.log(table(p.items.map((i) => ({
        NAME: i.name, KIND: i.kind, NOW: `${i.current.class}/${i.current.reason}`, CHANGE: i.change,
        EVIDENCE: i.evidence.join(', ') || '-', RESULT: i.refusal ? color.yellow(`${i.refusal.code}: ${i.refusal.message}`) : 'adopt',
      }))));
    }
    for (const n of p.notFound) console.log(color.yellow(`  not found: ${n}`));
  }
  console.log(color.dim('\nA preview changes nothing. Applying a plan (owner approval bound to the plan id) lands with Phase 8 stream 8.O.'));
}

interface GcResultView {
  planId: string; runtime: string; cause: string; refused?: { code: string; message: string };
  items: Array<{ ref: string; name: string; kind: string; reason: string; result: string; detail?: string }>;
}

async function gc(o: { dryRun?: boolean; apply?: string; runtime?: string; output: string } & OfflineOpts): Promise<void> {
  if (!o.dryRun) {
    if (o.offline) fail('--offline is read-only: aura runtime gc --dry-run --offline');
    if (!o.apply) fail('aura runtime gc --dry-run shows the plan; aura runtime gc --apply <plan-id> runs exactly that plan (owner, fresh)');
    const r = await change('gc', () => api.post<{ results: GcResultView[] }>(`${ROUTE}/ownership/gc`, { planId: o.apply, ...(o.runtime ? { runtime: o.runtime } : {}) }));
    if (o.output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
    for (const res of r.results) {
      if (res.refused) { console.log(color.yellow(`${res.runtime}: ${res.refused.code}: ${res.refused.message}`)); process.exitCode = 1; continue; }
      console.log(color.bold(res.runtime) + color.dim(` plan ${res.planId}: ${res.items.filter((i) => i.result === 'deleted').length} deleted`));
      if (res.items.length) console.log(indent(table(res.items.map((i) => ({ NAME: i.name, KIND: i.kind, WHY: i.reason, RESULT: i.result, DETAIL: i.detail ?? '-' })))));
      if (res.items.some((i) => i.result === 'failed')) process.exitCode = 1;
    }
    return;
  }
  if (o.offline) {
    const inv = await offlineInventory(o);
    if (o.output === 'json') console.log(JSON.stringify({ plans: [inv.gc] }, null, 2)); else printGc(inv.gc);
    return;
  }
  const r = await change('gc --dry-run', () => api.post<{ plans: Array<GcPlanView | Unavailable> }>(`${ROUTE}/ownership/gc`, { dryRun: true, ...(o.runtime ? { runtime: o.runtime } : {}) }));
  if (o.output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
  for (const p of r.plans) {
    if (isUnavailable(p)) { console.log(color.yellow(`${p.runtime}: ${p.message}`)); process.exitCode = 1; continue; }
    console.log(color.bold(p.runtime) + color.dim(` plan ${p.planId}, guard ${p.guard}: ${p.items.length} to collect, ${p.protected.length} kept; never collected: foreign ${p.skipped.foreign}, ambiguous ${p.skipped.ambiguous}`));
    if (p.items.length) console.log(table(p.items.map((i) => ({ NAME: i.name, KIND: i.kind, WHY: i.reason, REF: shortRef(i.ref) }))));
  }
  console.log(color.dim('\nA dry run changes nothing; persistent volumes, images, foreign and ambiguous resources are never collected.'));
}

interface MigrationView {
  journalId: string; state: string; planDigest: string; steps: string[];
  report: { reportDigest: string; ok: boolean; generatedAt: string; checks: Array<{ id: string; ok: boolean; detail: string }>;
    ambiguous: Array<{ ref: string; name: string; kind: string; reason: string; why: string }> } | null;
  acceptance: { acceptedAt: string; actor: string; reportDigest: string; decisions: Record<string, string> } | null;
}

async function migration(o: { accept?: string; report?: string; decide?: string[]; output: string }): Promise<void> {
  if (o.accept) {
    if (!o.report) fail('--accept <journal-id> needs --report <digest>: the exact report you reviewed (aura runtime migration)');
    const decisions: Record<string, string> = {};
    for (const d of o.decide ?? []) {
      const m = /^(.+)=(adopt|manual-removal)$/.exec(d);
      if (!m) fail(`--decide ${d}: expected <ref>=adopt or <ref>=manual-removal`);
      decisions[m![1]!] = m![2]!;
    }
    const r = await change('migration --accept', () => api.post<{ acceptance: { acceptedAt: string; reportDigest: string } }>(`${ROUTE}/ownership/migration`, { journalId: o.accept, reportDigest: o.report, decisions }));
    if (o.output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
    ok(`migration ${o.accept} accepted (report ${r.acceptance.reportDigest.slice(0, 12)}, ${r.acceptance.acceptedAt}); the switch job's finalize may now end the rollback window`);
    return;
  }
  const r = await change('migration', () => api.get<{ runtimes: Array<{ runtime: string; migrations: MigrationView[] } | Unavailable> }>(`${ROUTE}/ownership/migration`));
  if (o.output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
  for (const rt of r.runtimes) {
    if (isUnavailable(rt)) { console.log(color.yellow(`${rt.runtime}: ${rt.message}`)); process.exitCode = 1; continue; }
    if (!rt.migrations.length) { console.log(color.dim(`${rt.runtime}: no runtime migration on this installation`)); continue; }
    for (const m of rt.migrations) {
      console.log(color.bold(`${rt.runtime} ${m.journalId}`) + color.dim(` ${m.state}: ${m.steps.join(', ')}`));
      if (!m.report) { console.log(color.dim('  no acceptance report yet (release-ctl.sh migrate-d121 <release> report --id ' + m.journalId + ')')); continue; }
      console.log(indent(table(m.report.checks.map((c) => ({ CHECK: c.id, OK: c.ok ? 'yes' : 'NO', DETAIL: c.detail })))));
      if (m.report.ambiguous.length) {
        console.log('  Ambiguous resources (never touched; decide each):');
        console.log(indent(table(m.report.ambiguous.map((a) => ({ REF: shortRef(a.ref), NAME: a.name, KIND: a.kind, REASON: a.reason, WHY: a.why })))));
      }
      if (m.acceptance) console.log(color.green(`  accepted ${m.acceptance.acceptedAt} by ${m.acceptance.actor} (report ${m.acceptance.reportDigest.slice(0, 12)})`));
      else if (m.report.ok && m.state === 'applied') {
        console.log(color.dim(`  accept it: aura runtime migration --accept ${m.journalId} --report ${m.report.reportDigest}${m.report.ambiguous.map((a) => ` --decide ${a.ref}=<adopt|manual-removal>`).join('')}`));
      }
    }
  }
}

export function registerRuntime(program: Command): void {
  const rt = program
    .command('runtime')
    .description('The runtimes apps run in (container, PRoot), the default for apps that name none, their settings and the per-installation overrides.')
    .addHelpText('after', [
      '',
      'Changes need your password (the desktop asks; on the host they act directly) and apply to the next start of an app.',
      'Settings → Runtimes shows the same.',
      '',
      'Examples:',
      '  aura runtime ls',
      '  aura runtime show proot',
      '  aura runtime default container',
      '  aura runtime check proot --app io.example.notes',
      '  aura runtime override set io.example.notes container',
      '  aura runtime migrate --report',
      '  aura runtime migrate --adopt-default io.example.old',
      '  aura runtime ownership',
      '  aura runtime adopt --legacy --preview',
      '  aura runtime gc --dry-run',
      '  aura runtime migration',
    ].join('\n'));

  rt.command('ls').description('List the runtimes: enabled, default, health, apps and instances.')
    .option('-o, --output <fmt>', 'table | json', 'table')
    .action(async (o: { output: string }) => ls(o.output === 'json'));

  rt.command('show <id>').description('One runtime: version, ARI, health checks, capabilities, settings (with their schema), the apps on it and instances to restart.')
    .action(async (id: string) => show(id));

  rt.command('set <id> <assignments...>').description('Change a runtime\'s settings: <key>=<value> (validated against its schema).')
    .action(async (id: string, assignments: string[]) => {
      let settings: Record<string, string>;
      try { settings = parseAssignments(assignments); } catch (err) { fail((err as Error).message); }
      const r = await change('set', () => api.put<{ changed: boolean; settings: Record<string, unknown> }>(`${ROUTE}/${encodeURIComponent(id)}/settings`, { settings }));
      ok(r.changed ? `${id}: ${JSON.stringify(r.settings)} (applies to new starts)` : `${id}: unchanged`);
    });

  rt.command('enable <id>').description('Enable a runtime.')
    .action(async (id: string) => {
      const r = await change('enable', () => api.post<{ changed: boolean }>(`${ROUTE}/${encodeURIComponent(id)}/enable`));
      ok(r.changed ? `${id} enabled` : `${id} was enabled`);
    });

  rt.command('disable <id>').description('Disable a runtime. Apps on it stay installed and fail to start with "runtime disabled"; nothing moves.')
    .option('--stop-instances', 'Also stop the instances running on it (otherwise refused while any run)')
    .action(async (id: string, o: { stopInstances?: boolean }) => {
      const r = await change('disable', () => api.post<{ changed: boolean; stopped?: string[] }>(`${ROUTE}/${encodeURIComponent(id)}/disable`, { stopInstances: Boolean(o.stopInstances) }));
      ok(`${id} ${r.changed ? 'disabled' : 'was disabled'}${r.stopped?.length ? `; stopped ${r.stopped.join(', ')}` : ''}`);
    });

  rt.command('default [id]').description('Show the default runtime, or set it (it must be enabled).')
    .action(async (id?: string) => {
      if (!id) { console.log((await state()).default); return; }
      const r = await change('default', () => api.put<{ changed: boolean; default: string }>(`${ROUTE}/default`, { runtime: id }));
      ok(r.changed ? `default runtime: ${r.default} (apps that name none start on it from their next start)` : `default runtime is ${r.default}`);
    });

  rt.command('check <id>').description('Would it run there? A read-only capability check: an app\'s needs and/or named needs.')
    .option('--app <appId>', 'What this app\'s manifest needs')
    .option('--need <list>', 'jump, home-private|app|ephemeral, mount, idmap-mount, closed, sidecars, port-expose, host-filesystem or capability names (comma-separated)')
    .option('-o, --output <fmt>', 'text | json', 'text')
    .action(async (id: string, o: { app?: string; need?: string; output: string }) => {
      const needs = o.need ? o.need.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const r = await change('check', () => api.post<{ ok: boolean; missing: string[]; suggest?: string[]; unavailable?: string; enabled: boolean }>(`${ROUTE}/check`, {
        runtime: id, ...(o.app ? { appId: o.app } : {}), needs,
      }));
      if (o.output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
      if (r.ok) { ok(`${id}: yes`); return; }
      const why = [
        ...(r.missing.length ? [`capability-missing: ${r.missing.map((m) => CAPABILITY_LABELS[m] ?? m).join(', ')}`] : []),
        // D73: named only, never picked.
        ...(r.missing.length && r.suggest ? [r.suggest.length ? `it could run on: ${r.suggest.join(', ')}` : 'no installed runtime can run it'] : []),
        ...(!r.enabled ? ['disabled'] : []),
        ...(r.unavailable ? [`unavailable: ${r.unavailable}`] : []),
      ];
      console.log(`${color.yellow('no')}: ${why.join('; ')}`);
      process.exitCode = 1;
    });

  const ov = rt.command('override').description('Per-installation runtime overrides (D75 migration or the owner\'s).');
  ov.command('ls').description('List the overrides.').action(async () => {
    const s = await state();
    if (!s.overrides.length) { console.log(color.dim('(no overrides)')); return; }
    console.log(table(s.overrides.map((o) => ({
      APP: o.appId ?? '-', RUNTIME: `${o.runtime}${o.settings?.['placement'] ? `/${String(o.settings['placement'])}` : ''}`,
      SOURCE: o.source, LEGACY: o.legacy ?? '-', SINCE: o.recordedAt.slice(0, 10), INSTALLATION: o.installationId,
    }))));
  });
  ov.command('set <app> <runtime> [assignments...]')
    .description('Run one installation on <runtime> (ARI-3): wins over its manifest and the default. Capability-checked now and at every start; settings as <key>=<value>.')
    .action(async (ref: string, runtime: string, assignments: string[] = []) => {
      let settings: Record<string, string> | undefined;
      try { settings = assignments.length ? parseAssignments(assignments) : undefined; } catch (err) { fail((err as Error).message); }
      const s = await state();
      const inst = s.installations.find((i) => i.appId === ref || i.installationId === ref);
      if (!inst) fail(`unknown app: ${ref}`);
      if (!inst.installationId) fail(`${inst.appId} has no recorded installation yet; try again shortly`);
      const before = s.overrides.find((o) => o.installationId === inst.installationId);
      const r = await change('override set', () => api.put<{ changed: boolean; override: OverrideView }>(
        `${ROUTE}/overrides/${encodeURIComponent(inst.installationId!)}`,
        { runtime, ...(settings ? { settings } : {}), expected: before?.runtime ?? null },
      ));
      ok(r.changed ? `${inst.appId} runs on ${runtime} from its next start (owner override; installation, data and permissions unchanged)` : `${inst.appId} already has this override`);
    });
  ov.command('rm <app>').description('Remove an app\'s override (app id or installation id): its next start follows its manifest or the default.')
    .action(async (ref: string) => {
      const s = await state();
      const o = byApp(s.overrides, ref);
      if (!o) fail(`no runtime override for ${ref}`);
      await change('override rm', () => api.del(`${ROUTE}/overrides/${encodeURIComponent(o.installationId)}`));
      ok(`removed the ${o.source} override of ${o.appId ?? o.installationId} (${o.runtime}); applies at its next start`);
    });

  const offlineOpts = (c: Command): Command => c
    .option('--offline', 'Without a shell: read the runtime and the persisted state under --data directly (the D-4 inventory from the release ctl container; read-only)')
    .option('--data <dir>', 'With --offline: the installation\'s data dir (default $AURA_DATA_DIR, else /data)');

  offlineOpts(rt.command('ownership').description('D121: the runtime resources each runtime sees, classified owned / foreign / ambiguous by their ownership metadata (never by name); collisions and the duplicate-identity guard. Read-only.')
    .option('-o, --output <fmt>', 'table | json', 'table'))
    .action(async (o: { output: string } & OfflineOpts) => ownership(o.output === 'json', o));

  offlineOpts(rt.command('adopt [refs...]').description('D121: make foreign or ambiguous resources this installation\'s. --preview shows the plan (evidence, dependencies, changes; read-only); applying it needs owner approval bound to the plan id.')
    .option('--preview', 'Show the plan only (read-only)')
    .option('--legacy', 'Every unlabelled Aura-shaped resource, with the evidence from this installation\'s state (the D-4 claim)')
    .option('--apply <plan-id>', 'Apply a previewed plan (lands with Phase 8 stream 8.O; refused until then)')
    .option('--runtime <id>', 'Only this runtime')
    .option('-o, --output <fmt>', 'table | json', 'table'))
    .action(async (refs: string[], o: { preview?: boolean; legacy?: boolean; apply?: string; runtime?: string; output: string } & OfflineOpts) => adopt(o, refs ?? []));

  offlineOpts(rt.command('gc').description('D121: collect this installation\'s runtime resources nothing requires (exited workloads, orphaned sidecars, unused instance networks, failed build temps). Never volumes, images, foreign or ambiguous resources.')
    .option('--dry-run', 'Show what would be collected (read-only)')
    .option('--apply <plan-id>', 'Collect exactly the plan the dry run showed (owner approval, fresh; a changed state refuses)')
    .option('--runtime <id>', 'Only this runtime')
    .option('-o, --output <fmt>', 'table | json', 'table'))
    .action(async (o: { dryRun?: boolean; apply?: string; runtime?: string; output: string } & OfflineOpts) => gc(o));

  rt.command('migration').description('D121: the runtime migration of this installation onto its own scoped resources (journal, acceptance report); --accept is your explicit acceptance of exactly one report. Nothing is accepted otherwise.')
    .option('--accept <journal-id>', 'Accept this migration (owner approval, fresh); afterwards there is no rollback to the legacy installation')
    .option('--report <digest>', 'With --accept: the report digest you reviewed')
    .option('--decide <ref=decision...>', 'With --accept: for every ambiguous resource, adopt or manual-removal')
    .option('-o, --output <fmt>', 'table | json', 'table')
    .action(async (o: { accept?: string; report?: string; decide?: string[]; output: string }) => migration(o));

  rt.command('migrate').description('The open runtime migration decisions (D75): apps that do not start until you decide.')
    .option('--adopt-default <app>', 'Run the app on the default runtime (recommended)')
    .option('--keep <app>', 'Keep the app on a runtime it can run on securely (open apps only); give the runtime as the argument')
    .option('--report', 'The migration report, read-only: what each installation ran on before the runtime release, what is recorded and what a start does now')
    .option('-o, --output <fmt>', 'With --report: table | json', 'table')
    .argument('[runtime]', 'With --keep: the runtime (e.g. proot)')
    .action(async (runtime: string | undefined, o: { adoptDefault?: string; keep?: string; report?: boolean; output: string }) => {
      if (o.report) {
        if (o.adoptDefault || o.keep) fail('--report changes nothing; use it alone');
        await report(o.output === 'json');
        return;
      }
      if (o.adoptDefault && o.keep) fail('either --adopt-default or --keep');
      if (o.adoptDefault || o.keep) {
        const appId = (o.adoptDefault ?? o.keep)!;
        if (o.keep && !runtime) fail('--keep <app> <runtime>, e.g. --keep io.example.app proot');
        const r = await change('migrate', () => api.post<{ runtime: string }>(`${ROUTE}/migrate`, {
          appId, decision: o.keep ? 'keep' : 'adopt-default', ...(o.keep ? { runtime } : {}),
        }));
        ok(`${appId} runs on ${r.runtime} from its next start (installation, data and permissions unchanged)`);
        return;
      }
      const s = await state();
      if (!s.pending.length) { ok(s.migration.d75 ? `no decision open (migration recorded ${s.migration.d75.slice(0, 10)})` : 'no decision open'); return; }
      console.log(table(s.pending.map((p) => ({ APP: p.appId, LEGACY: p.legacy, REASON: p.reason, SANDBOX: p.sandbox }))));
      console.log('\nDecide each (they do not start until then):');
      for (const p of s.pending) {
        console.log(`  aura runtime migrate --adopt-default ${p.appId}     ${color.dim('# container, recommended')}`);
        if (p.reason === 'master-direct') console.log(`  aura runtime migrate --keep ${p.appId} proot      ${color.dim('# open apps only')}`);
      }
    });
}
