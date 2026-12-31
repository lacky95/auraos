import type { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { registerAdminHomes } from './admin-homes.js';
import { registerAdminUsers } from './admin-users.js';
import { registerAdminUserId } from './admin-user-id.js';
import { registerAdminApps } from './admin-apps.js';
import { registerAdminOverlay } from './admin-overlay.js';
import { api, type ShellError } from '../lib/client.js';
import { shellFetch } from '../lib/identity.js';
import { buildSystemDecisionPayload, describeDecision, releaseBody } from '../lib/system-decision.js';
import { color, fail, info, ok, table, warn } from '../lib/format.js';

/**
 * `aura admin …` — the owner's management commands: grants, the audit trail,
 * the access report, releasing system modals (D50).
 *
 * There is no admin login: the shared admin credential is gone. In the
 * System Terminal each call asks the owner, who approves it in the desktop
 * (one click; the password for privileged grants); the CLI waits and retries
 * (lib/client.ts). On the host (`aura admin …` in the shell container)
 * the operator acts directly. Every change is audited with the owner or the
 * operator who decided.
 */

const FEATURES: Record<string, string> = {
  locked: 'notifications.locked',
  popup: 'notifications.popup',
  read: 'notifications.read',
  systemModal: 'notifications.systemModal',
  systemmodal: 'notifications.systemModal',
  'notifications.systemModal': 'notifications.systemModal',
  'notifications.locked': 'notifications.locked',
  'notifications.popup': 'notifications.popup',
  'notifications.read': 'notifications.read',
};

/** Deprecated names (phase 6 rename desktopModal → systemModal): still accepted, with a warning. */
const DEPRECATED_FEATURES: Record<string, string> = {
  desktopModal: 'notifications.systemModal',
  desktopmodal: 'notifications.systemModal',
  'notifications.desktopModal': 'notifications.systemModal',
};

/** The owner's Terminal grants (D25, 5.16; D115 the filesystem API), by their full name. */
const TERMINAL_GRANTS: readonly string[] = [
  'terminal.embed', 'terminal.sessions.list', 'terminal.screen.read', 'terminal.sessions.input',
  'terminal.fs.read', 'terminal.fs.write', 'terminal.fs.move', 'terminal.fs.delete',
];

/**
 * Flights (owner, 2026-12-23): `shell.flight`, by its full name. `system.overlay`
 * is its old name, accepted with a warning for one release (remove it with
 * core's LEGACY_MANIFEST_PERMISSIONS entry).
 */
const FLIGHT_GRANT = 'shell.flight';
const DEPRECATED_GRANTS: Record<string, string> = { 'system.overlay': FLIGHT_GRANT };
/** App overlays (owner, 2026-12-23: the Shell Overlay API), by their full name like flights. */
const OVERLAYS_GRANT = 'shell.overlays';

export function notifPermission(name: string): string {
  const old = DEPRECATED_FEATURES[name];
  if (old) {
    process.stderr.write(`warning: '${name}' is deprecated — use 'systemModal' (notifications.systemModal)\n`);
    return old;
  }
  const renamed = DEPRECATED_GRANTS[name];
  if (renamed) {
    process.stderr.write(`warning: '${name}' is deprecated: use '${renamed}'\n`);
    return renamed;
  }
  // App access (D104) goes by its full name, with --target.
  if (name === 'apps.view' || name === 'apps.embed') return name;
  if (name === 'apps.interact') fail(`'${name}' is not available yet: only apps.view and apps.embed can be granted (D104)`);
  // The owner's Terminal grants (D25), flights and overlays go by their full name.
  if (TERMINAL_GRANTS.includes(name) || name === FLIGHT_GRANT || name === OVERLAYS_GRANT) return name;
  // Writing an OS-wide KV topic (system.kv.os.<topic>.write) also goes by its full name.
  if (/^system\.kv\.os\.[A-Za-z0-9_-]{1,128}\.write$/.test(name)) return name;
  // A system Context key (Phase 5 stream C): context.read:<KEY>, for an app that declares it in context[].
  if (/^context\.read:[A-Z_][A-Z0-9_]{0,127}$/.test(name)) return name;
  // B12b: a root installation's inheritHome sidecar template gets the app's home: home.inherit.sidecar:<template>.
  if (/^home\.inherit\.sidecar:[a-z][a-z0-9-]{0,47}$/.test(name)) return name;
  const p = FEATURES[name];
  if (!p) fail(`unknown notification permission '${name}': use locked | popup | read | systemModal, or ${TERMINAL_GRANTS.join(' | ')} | ${FLIGHT_GRANT} | ${OVERLAYS_GRANT} | system.kv.os.<topic>.write | context.read:<KEY> | home.inherit.sidecar:<template>`);
  return p!;
}

/** `read` grants (phase 5): which senders, and whether secret items count. */
export interface ReadGrantOpts {
  scope?: string;
  includeSecret?: boolean;
  /** apps.view / apps.embed (D104): the target app. */
  target?: string;
}

interface GrantsDto {
  privileged: string[];
  appAccess?: Array<{ consumer: string; permission: string; target: string; grantedAt: number; state: 'active' | 'stale' | 'refused'; hint?: string }>;
  apps: Array<{ appId: string; name?: string; scope: string | null; sends: boolean; requested: string[]; granted: string[]; effective: string[]; read?: { label: string } }>;
  grants: Array<{ subject: { kind: string; id: string }; permission: string; appScope?: string; grantedAt: number }>;
}

export async function fetchNotifPerms(): Promise<GrantsDto> {
  return api.get<GrantsDto>('/api/admin/grants');
}

export async function grantNotif(verb: 'grant' | 'revoke', appId: string, features: string[], readOpts: ReadGrantOpts = {}): Promise<void> {
  if (features.length === 0) fail(`aura ${verb} notif-perms <app> <locked|popup|read...>`);
  for (const f of features) {
    const permission = notifPermission(f);
    if (permission === 'apps.view' || permission === 'apps.embed' || readOpts.target) {
      await grantAppAccess(verb, appId, permission, readOpts.target);
      continue;
    }
    if (verb === 'grant') {
      const isRead = permission === 'notifications.read';
      if (isRead && !readOpts.scope) {
        fail('read needs --scope: app:<appId>, sender:<senderKey> (comma-separated) or all — e.g. aura grant nperm com.example.x read --scope app:com.example.y');
      }
      if (!isRead && (readOpts.scope || readOpts.includeSecret)) warn(`--scope / --include-secret only apply to read (ignored for ${f})`);
      const r = await api.post<{ changed: boolean; warnings?: string[]; record: { appScope?: string; read?: { includeSecret: boolean } } }>(
        '/api/admin/grants', {
          subjectKind: 'app', subjectId: appId, permission,
          ...(isRead ? { readScope: readOpts.scope, includeSecret: readOpts.includeSecret === true } : {}),
        });
      const what = isRead ? ` (read ${readOpts.scope}${readOpts.includeSecret ? ', secret included' : ''})` : '';
      if (r.changed) ok(`granted ${color.bold(permission)} to ${color.bold(appId)}${what}${r.record.appScope ? color.dim(` (scope ${r.record.appScope})`) : ''}`);
      else info(`${appId} already has ${permission}`);
      for (const w of r.warnings ?? []) warn(w);
    } else {
      const r = await api.del<{ changed: boolean }>(
        `/api/admin/grants?subjectKind=app&subjectId=${encodeURIComponent(appId)}&permission=${encodeURIComponent(permission)}`);
      if (r.changed) ok(`revoked ${color.bold(permission)} from ${color.bold(appId)}`);
      else info(`${appId} had no grant of ${permission}`);
    }
  }
}

/**
 * App access (D104): apps.view (one app may read one target app) and
 * apps.embed (one app may show one target app framed in its page); revoking
 * without a target drops every target.
 */
async function grantAppAccess(verb: 'grant' | 'revoke', appId: string, permission: string, target: string | undefined): Promise<void> {
  if (permission !== 'apps.view' && permission !== 'apps.embed') fail(`--target applies to apps.view and apps.embed only, not '${permission}'`);
  if (verb === 'grant') {
    if (!target) fail(`${permission} is granted for one target app: aura grant perms ${appId} ${permission} --target <app id>`);
    const r = await api.post<{ warnings?: string[] }>('/api/admin/grants', { subjectKind: 'app', subjectId: appId, permission, target });
    ok(`granted ${color.bold(permission)} to ${color.bold(appId)} for ${color.bold(target!)} (${permission === 'apps.view' ? 'reads only' : 'framed in its page'})`);
    for (const w of r.warnings ?? []) warn(w);
    return;
  }
  const q = `subjectKind=app&subjectId=${encodeURIComponent(appId)}&permission=${encodeURIComponent(permission)}${target ? `&target=${encodeURIComponent(target)}` : ''}`;
  const r = await api.del<{ changed: boolean }>(`/api/admin/grants?${q}`);
  if (r.changed) ok(`revoked ${color.bold(permission)} from ${color.bold(appId)}${target ? ` for ${target}` : ' for every app'}; its open ${permission === 'apps.view' ? 'reads end' : 'frames and their sockets close'} now`);
  else info(`${appId} had no ${permission} grant${target ? ` for ${target}` : ''}`);
}

/**
 * D120: Context key grants for one app installation and one user
 * (`context.key:<KEY|PREFIX_*>`). A wildcard is `existing` (the keys that
 * match now, listed in the approval) unless `--future` (also keys created
 * later). The owner approves each grant with the password; nothing here
 * prints or reads a value.
 */
export const CONTEXT_SELECTOR_RE = /^(?:[A-Z_][A-Z0-9_]{0,127}|[A-Z][A-Z0-9_]{1,62}_\*|\*)$/;

export interface ContextGrantOpts { user?: string; future?: boolean; restart?: boolean }

interface ContextGrantsView {
  grants: Array<{ appId: string; installationId: string | null; userId: string; selector: string; mode: string; keys?: string[]; grantedAt: number; counts: boolean }>;
  instances: Array<{ instanceId: string; appId: string; userId: string; keys: string[]; revoked: string[] }>;
  suggestions: Array<{ appId: string; userId: string; key: string; from: string; command: string }>;
}

export async function fetchContextGrants(): Promise<ContextGrantsView> {
  return api.get<ContextGrantsView>('/api/admin/grants?view=context');
}

export async function grantContextKeys(appId: string, selectors: string[], opts: ContextGrantOpts = {}): Promise<void> {
  if (!appId || selectors.length === 0) fail('aura grant ctx <app> <KEY|PREFIX_*|"*">... [--future] [--user <id>]');
  for (const sel of selectors) {
    if (!CONTEXT_SELECTOR_RE.test(sel)) fail(`'${sel}' is not a Context key, a PREFIX_* wildcard or * (uppercase, digits, _)`);
    const wildcard = sel === '*' || sel.endsWith('_*');
    if (!wildcard && opts.future) warn(`--future only applies to a wildcard (ignored for ${sel})`);
    const r = await api.post<{ changed: boolean; record: { installationId?: string; context?: { mode: string; keys?: string[] } }; matching: Array<{ key: string; source: string; injected: boolean }> }>(
      '/api/admin/grants', {
        subjectKind: 'app', subjectId: appId, permission: `context.key:${sel}`,
        ...(opts.user ? { userId: opts.user } : {}),
        ...(wildcard ? { mode: opts.future ? 'future' : 'existing' } : {}),
      });
    const mode = r.record.context?.mode ?? 'exact';
    const what = `${color.bold(sel)} → ${color.bold(appId)}${color.dim(` (installation ${r.record.installationId ?? '?'}, user ${opts.user ?? 'owner'}, ${mode})`)}`;
    if (r.changed) ok(`granted ${what}`); else info(`already granted: ${what}`);
    for (const k of r.matching ?? []) console.log(`  ${k.key}  ${color.dim(k.source === 'vault' ? 'vault' : k.injected ? 'system' : 'system, not injected (no env target)')}`);
    info('takes effect at the next start of the app\'s instances');
  }
}

export async function revokeContextKeys(appId: string, selectors: string[], opts: ContextGrantOpts = {}, restart?: (instanceId: string) => Promise<void>): Promise<void> {
  if (!appId || selectors.length === 0) fail('aura revoke ctx <app> <KEY|PREFIX_*|"*">... [--user <id>] [--restart]');
  const stale = new Map<string, string[]>();
  for (const sel of selectors) {
    if (!CONTEXT_SELECTOR_RE.test(sel)) fail(`'${sel}' is not a Context key, a PREFIX_* wildcard or *`);
    const q = `subjectKind=app&subjectId=${encodeURIComponent(appId)}&permission=${encodeURIComponent(`context.key:${sel}`)}${opts.user ? `&userId=${encodeURIComponent(opts.user)}` : ''}`;
    const r = await api.del<{ changed: boolean; restartRequired?: Array<{ instanceId: string; revoked: string[] }> }>(`/api/admin/grants?${q}`);
    if (r.changed) ok(`revoked ${color.bold(sel)} from ${color.bold(appId)}`); else info(`${appId} had no Context key grant ${sel}`);
    for (const i of r.restartRequired ?? []) stale.set(i.instanceId, i.revoked);
  }
  if (stale.size === 0) return;
  warn('credentials revoked — restart required: these running instances still hold the value(s):');
  for (const [id, keys] of stale) console.log(`  ${id}  ${color.dim(keys.join(', '))}`);
  if (!opts.restart || !restart) {
    info(`restart them when it suits you (a Terminal restart ends its sessions): ${[...stale.keys()].map((id) => `aura restart inst ${id}`).join('; ')}  (or rerun with --restart)`);
    return;
  }
  for (const id of stale.keys()) await restart(id);
}

export function fmtTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');
}

export function registerAdmin(program: Command): void {
  const admin = program
    .command('admin')
    .description("The owner's management: grants, the audit trail, the access report. From the System Terminal each call waits for the owner's approval in the desktop; on the host it runs directly.");

  admin
    .command('grants')
    .description('Privileged permissions per app: requested (manifest) vs granted (owner) vs effective.')
    .action(async () => {
      const d = await fetchNotifPerms();
      if (d.appAccess?.length) {
        console.log(table(d.appAccess.map((g) => ({
          APP: g.consumer, ACCESS: g.permission, TARGET: g.target, SINCE: fmtTime(g.grantedAt),
          STATE: g.state === 'active' ? g.state
            : g.state === 'refused' ? color.yellow(`refused by the target${g.hint ? `: ${g.hint}` : ''}`)
              : color.yellow('stale (reinstalled: grant again)'),
        }))));
        console.log('');
      }
      if (d.apps.length === 0) { info('no app sends or requests notification permissions'); return; }
      console.log(table(d.apps.map((a) => ({
        APP: a.appId,
        SCOPE: a.scope ?? '-',
        SENDS: a.sends ? 'yes' : color.dim('no'),
        REQUESTED: a.requested.map((p) => p.replace('notifications.', '')).join(',') || color.dim('-'),
        GRANTED: a.granted.map((p) => p.replace('notifications.', '')).join(',') || color.dim('-'),
        EFFECTIVE: a.effective.map((p) => p.replace('notifications.', '')).join(',') || color.dim('-'),
        READS: a.read?.label ?? color.dim('-'),
      }))));
    });

  admin
    .command('grant <app> <features...>')
    .description("Grant privileged notification features (locked | popup | read | systemModal), or a system Context key (context.read:<KEY>), to an app. The app must also request them in its manifest (a Context key: in context[]). read = other senders' notifications, scoped with --scope.")
    .option('--scope <scope>', 'read: app:<appId>, sender:<senderKey> (comma-separated) or all')
    .option('--include-secret', 'read: secret notifications too (default: not)')
    .option('--target <app>', 'apps.view: the app it may read (D104)')
    .action((app: string, features: string[], opts: { scope?: string; includeSecret?: boolean; target?: string }) => grantNotif('grant', app, features, opts));

  admin
    .command('revoke <app> <features...>')
    .description('Revoke privileged notification features (locked | popup | read | systemModal). Takes effect at once; revoking systemModal releases that app\'s blocking modals.')
    .option('--target <app>', 'apps.view: only this target (default: every target)')
    .action((app: string, features: string[], opts: { target?: string }) => grantNotif('revoke', app, features, { target: opts.target }));

  registerAdminDev(admin);
  registerAdminNotif(admin);

  admin
    .command('release-mounts')
    .description('Before this installation is removed (a wipe, an uninstall of AuraOS): detach every cross-app bind under the mount roots and verify none remains. Run it while the shell is up, before its containers and volume are removed; never for a restart (running apps lose their mounts, and the shell makes none again until it restarts). Fails, naming them, when binds survive: do not remove the volume then. It covers only the binds under aura/mounts and the legacy .mnt roots: the host-side check for mounts under the volume before removing it stays authoritative. From the System Terminal it needs the owner\'s password.')
    .action(async () => {
      let r: { released: string[] };
      try {
        r = await api.post<{ released: string[] }>('/api/admin/release-mounts', {});
      } catch (err) {
        // 409 mount-release-incomplete: name every surviving bind (the shell lists them as data, never in its sentence).
        const e = err as ShellError;
        const survivors = e.status === 409 && e.data?.error === 'mount-release-incomplete' && Array.isArray(e.data.survivors)
          ? (e.data.survivors as unknown[]).filter((x): x is string => typeof x === 'string') : null;
        if (survivors) fail([`${e.data?.message ?? 'binds remain under the mount roots'}`, ...survivors.map((m) => `  ${m}`)].join('\n'), e.exitCode ?? 1);
        throw err;
      }
      ok(r.released.length ? `released ${r.released.length} bind(s); none remain` : 'no binds under the mount roots');
    });

  admin
    .command('access-report')
    .description('What the access policy decided, per route and caller. wouldEnforce marks what AURA_ACCESS_ENFORCE=enforce would refuse.')
    .option('--days <n>', 'days to show, newest first (1-14)', '1')
    .option('-o, --output <format>', 'json')
    .action(async (opts: { days: string; output?: string }) => {
      const days = Number(opts.days);
      if (!Number.isInteger(days) || days < 1 || days > 14) fail('--days must be a whole number from 1 to 14');
      let report: unknown;
      try {
        report = await api.get<unknown>(`/api/admin/access-report?days=${days}`);
      } catch (err) {
        const e = err as Error & { status?: number };
        if (e.status === 404) fail('this shell has no access report yet.');
        fail(e.message);
        return;
      }
      if (opts.output === 'json') { console.log(JSON.stringify(report, null, 2)); return; }
      printAccessReport(report);
    });

  admin
    .command('contract-report')
    .description('The app contract (D48) per app: the contract it was built for, what it declares, undeclared use (source scan and access-report signals), raw Context reads. --datadir adds the writes outside each app\'s data directory.')
    .option('--datadir', 'also list writes outside dataDir (install folder, container layer, home mount)')
    .option('-o, --output <format>', 'json')
    .action(async (opts: { datadir?: boolean; output?: string }) => {
      let report: unknown;
      try {
        report = await api.get<unknown>(`/api/admin/contract-report${opts.datadir ? '?datadir=1' : ''}`);
      } catch (err) {
        const e = err as Error & { status?: number };
        if (e.status === 404) fail('this shell has no contract report yet.');
        fail(e.message);
        return;
      }
      if (opts.output === 'json') { console.log(JSON.stringify(report, null, 2)); return; }
      printContractReport(report);
    });

  admin
    .command('audit')
    .description('The audit trail, newest first: who (the owner or the host operator) changed what.')
    .option('-n, --limit <n>', 'entries', '30')
    .option('--stream <name>', 'admin (default: changes) or interface (calls through interface grants)')
    .option('--consumer <app>', 'interface: only calls of this app')
    .option('--provider <app>', 'interface: only calls to this provider (<app> or <app>/<interface>)')
    .option('--tool <name>', 'interface: only calls of this tool')
    .option('--action <names>', 'only entries with this action (comma list), searched through the whole trail')
    .option('--actor <who>', 'only entries of this actor (user:<id>, operator, system), searched through the whole trail')
    .option('--before <id>', 'older entries: start before this entry id')
    .action(auditCmd);

  registerAdminSecurity(admin);
  registerAdminContextKey(admin);
  registerAdminInfra(admin);
  registerAdminHomes(admin);
  registerAdminUsers(admin);
  registerAdminUserId(admin);
  registerAdminApps(admin);
  registerAdminOverlay(admin);
}

interface AuditEntryDto { id?: string; at: number; actor: string; action: string; target?: string; outcome: string; detail?: Record<string, unknown> }
interface AuditRetentionDto { key: string; cap: number; written: number; retained: number; trimmed: number; oldest: string | null }

export interface AuditOpts { limit: string; stream?: string; consumer?: string; provider?: string; tool?: string; action?: string; actor?: string; before?: string }

/** Whether an interface-call entry matches the filters (consumer, provider or provider/interface, tool). */
export function auditMatches(e: AuditEntryDto, o: Pick<AuditOpts, 'consumer' | 'provider' | 'tool'>): boolean {
  const x = e.detail ?? {};
  return (!o.consumer || x['consumer'] === o.consumer)
    && (!o.provider || x['provider'] === o.provider || `${String(x['provider'])}/${String(x['interface'])}` === o.provider)
    && (!o.tool || x['tool'] === o.tool);
}

/**
 * `aura admin audit` (D112 9 A: two streams). `admin`: the owner's changes.
 * `interface`: every call and refusal through an interface grant, never its
 * arguments or results; the filters apply to the entries read (`-n`, up to
 * 1000; `--before` pages back), and the retention line says how many the cap
 * trimmed. `--action` / `--actor` (any stream) are searched by the shell
 * through everything the stream holds. Same API and view as Settings → Notifications & access → Audit.
 */
async function auditCmd(opts: AuditOpts): Promise<void> {
  const stream = opts.stream ?? 'admin';
  if (stream !== 'admin' && stream !== 'interface' && stream !== 'interface-refusals') fail('--stream is admin, interface or interface-refusals');
  if (stream === 'admin' && (opts.consumer || opts.provider || opts.tool)) fail('--consumer / --provider / --tool apply to --stream interface');
  const q = new URLSearchParams({ limit: opts.limit });
  if (stream !== 'admin') q.set('stream', stream);
  if (opts.before) q.set('before', opts.before);
  // Server-side: matches from the whole trail, not only the newest -n entries.
  if (opts.action) q.set('action', opts.action);
  if (opts.actor) q.set('actor', opts.actor);
  const r = await api.get<{ entries: AuditEntryDto[]; retention?: AuditRetentionDto; unwritten?: number }>(`/api/admin/audit?${q}`);
  const entries = stream === 'admin' ? r.entries : r.entries.filter((e) => auditMatches(e, opts));
  if (entries.length === 0) info(r.entries.length ? `none of the ${r.entries.length} entries read matches` : 'no audit entries');
  else if (stream === 'admin') {
    console.log(table(entries.map((e) => ({
      TIME: fmtTime(e.at),
      ACTOR: e.actor,
      ACTION: e.action,
      TARGET: e.target ?? '-',
      OUTCOME: e.outcome === 'ok' ? e.outcome : color.yellow(e.outcome),
      DETAIL: e.detail ? JSON.stringify(e.detail) : '',
    }))));
  } else {
    const s = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '-');
    console.log(table(entries.map((e) => {
      const x = e.detail ?? {};
      // F6: a refusal entry aggregates identical refusals of one window (`count`, `firstAt`..`lastAt`).
      const times = typeof x['count'] === 'number' && x['count'] > 1 ? ` ×${s(x['count'])}` : '';
      const result = e.action === 'interface.refused' ? `refused${x['reason'] ? `: ${s(x['reason'])}` : ''}${times}` : `${s(x['result'] ?? e.outcome)}${x['status'] ? ` (${s(x['status'])})` : ''}`;
      return {
        TIME: fmtTime(e.at),
        ACTION: e.action,
        CONSUMER: s(x['consumer']),
        INTERFACE: `${s(x['provider'])}/${s(x['interface'])}`,
        TOOL: s(x['tool']),
        USER: s(x['user']),
        RESULT: x['result'] === 'allowed' ? result : color.yellow(result),
      };
    })));
  }
  const ret = r.retention;
  if (ret) {
    info(color.dim(`kept ${ret.retained} of at most ${ret.cap} · written ${ret.written} · trimmed ${ret.trimmed}${r.unwritten ? ` · ${r.unwritten} not written since the last start` : ''}`));
  } else if (stream === 'admin') {
    info(color.dim('keeps about the newest 10000 changes'));
  }
  const last = r.entries.at(-1)?.id;
  if (last && r.entries.length >= Number(opts.limit)) info(color.dim(`older: aura admin audit${stream === 'admin' ? '' : ` --stream ${stream}`} -n ${opts.limit} --before ${last}`));
}

interface SecurityOptionDto {
  id: string; title: string; description: string; type: string; values?: string[];
  default: unknown; value: unknown; source: string; effectiveSource: string; env?: string;
  writable: boolean; restartRequired: boolean; phase: string; invalidEnv?: boolean; envIgnored?: boolean;
  weakened?: boolean; configured?: unknown;
}

const showValue = (v: unknown): string =>
  v === true ? 'on' : v === false ? 'off' : Array.isArray(v) ? (v.join(',') || '-') : v === null || v === undefined ? '-' : String(v);

/**
 * `aura admin security [list] | set <id> <value>`: the security options
 * registry (D64). A change is the owner's with the password (`fresh`): from
 * the System Terminal it waits for the owner's approval; on the host the
 * operator acts directly. Options set on the host (env) are shown, not set.
 */
function registerAdminSecurity(admin: Command): void {
  const security = admin
    .command('security')
    .description('Security options (D64): every security switch, its value and where it comes from. `set` changes a writable one.');

  security
    .command('list', { isDefault: true })
    .alias('options')
    .description('Every security option: value, source (default, policy, env), and what it does.')
    .option('-o, --output <fmt>', 'json for the full records')
    .option('--weakened', 'only the options weaker than their secure baseline (D117.9); open-by-decision defaults are listed after them')
    .action(async (opts: { output?: string; weakened?: boolean }) => {
      const r = await api.get<{ options: SecurityOptionDto[]; policy?: { state: string; recovery?: string }; runtimes?: { state: string; recovery?: string }; openByDecision?: string[] }>('/api/admin/security-options');
      const { policy, runtimes } = r;
      const options = opts.weakened ? r.options.filter((o) => o.weakened) : r.options;
      if (opts.output === 'json') { console.log(JSON.stringify(options, null, 2)); return; }
      // D117.5: a failed-closed configuration says so first, with its recovery.
      if (policy?.recovery) warn(policy.recovery);
      if (runtimes?.recovery) warn(runtimes.recovery);
      console.log(table(options.map((o) => ({
        ID: o.id,
        VALUE: o.invalidEnv ? color.yellow(`${showValue(o.value)} (invalid env)`)
          : o.envIgnored ? color.yellow(`${showValue(o.value)} (${o.env} ignored: may only make it stricter)`)
          : o.id === 'access-enforce' && o.value !== 'enforce' ? color.red(`${showValue(o.value)} (NOT ENFORCED)`)
          : o.weakened ? color.yellow(`${showValue(o.value)} (weakened)`)
          : showValue(o.value),
        SOURCE: o.effectiveSource,
        SET: o.writable ? 'aura admin security set' : o.source === 'deployment' ? color.dim('install/deploy (host)') : o.source === 'file' ? color.dim('own setting') : o.env ? `${o.env} on the host` : o.source === 'reserved' ? color.dim('not yet available') : color.dim('own setting'),
        TITLE: o.title,
      }))));
      if (opts.weakened) {
        if (!options.length) info('no option is weaker than its secure baseline');
        if (r.openByDecision?.length) info(color.dim(`open by an owner decision (listed, not weakened): ${r.openByDecision.join(', ')}`));
      }
    });

  security
    .command('set <id> <value>')
    .description('Set a writable security option, e.g. `set fresh-auth-require-https on`. Needs the owner\'s password in the desktop, or run it on the host.')
    .action(async (id: string, value: string) => {
      const v = value === 'on' || value === 'true' ? true : value === 'off' || value === 'false' ? false : value;
      const r = await api.put<{ changed: boolean; option: SecurityOptionDto }>('/api/admin/security-options', { id, value: v });
      if (r.changed) ok(`${color.bold(r.option.id)} = ${showValue(r.option.value)}`);
      else info(`${r.option.id} is already ${showValue(r.option.value)}`);
    });

  security
    .command('reset [id]')
    .description('Reset a security option to its default (removed from the security configuration), every option with --all, or set every option to its secure baseline with --secure (D117.9). Needs the owner\'s password, or run it on the host. Audited per option.')
    .option('--all', 'every security option back to its default')
    .option('--secure', 'every security option at its secure (Zero Trust) baseline, open-by-decision ones too')
    .action(async (id: string | undefined, opts: { all?: boolean; secure?: boolean }) => {
      const forms = [id !== undefined, !!opts.all, !!opts.secure].filter(Boolean).length;
      if (forms !== 1) fail('name exactly one of: <id>, --all, --secure');
      const r = await api.del<{ changed: boolean; changes: Array<{ id: string; previous: unknown; value: unknown }> }>(id !== undefined
        ? `/api/admin/security-options/${encodeURIComponent(id)}`
        : `/api/admin/security-options?to=${opts.secure ? 'secure' : 'default'}`);
      if (!r.changed) { info(id !== undefined ? `${id} is already at its default` : 'nothing changed'); return; }
      for (const c of r.changes) ok(`${color.bold(c.id)}: ${showValue(c.previous)} → ${showValue(c.value)}`);
    });

  security
    .command('reconfirm')
    .description('Recovery only (D117.5): when the security configuration or the Runtime Settings are missing, tampered or unreadable, keep the damaged record for review and write the fail-closed values. Never changes a valid configuration. Needs the owner\'s password, or the host operator on the host.')
    .requiredOption('--reason <text>', 'why (audited with the recovery)')
    .action(async (opts: { reason: string }) => {
      let r: { ok: boolean; previous: string; runtimes?: { previous: string }; untrustedHints?: { note: string; values: Array<{ id: string; value: unknown }> } };
      try {
        r = await api.post('/api/admin/security-options/reconfirm', { reason: opts.reason });
      } catch (err) {
        // Idempotent: a valid configuration has nothing to recover (it is never touched).
        if ((err as ShellError).status === 409 && (err as ShellError).data?.error === 'policy-usable') {
          info('the security configuration is valid: nothing to reconfirm');
          return;
        }
        throw err;
      }
      ok(`security configuration reconfirmed (was ${r.previous}${r.runtimes ? `; Runtime Settings were ${r.runtimes.previous}` : ''}); the damaged record is kept for review`);
      warn('Set any permissive option again on purpose: aura admin security set <id> <value> (aura runtime for runtimes).');
      // reconfirm-quarantine-hint: the damaged record's values, untrusted, never restored automatically.
      if (r.untrustedHints?.values.length) {
        warn(`UNTRUSTED hint: ${r.untrustedHints.note}`);
        for (const h of r.untrustedHints.values) info(`  ${color.yellow('untrusted')} ${h.id} = ${showValue(h.value)}   (aura admin security set ${h.id} ${showValue(h.value)})`);
      }
    });
}

/**
 * `aura admin context-key [status] | reinit` (D117.2, owner Q8): the Context
 * master key's custody (never the key), and the owner's re-initialization
 * for an unusable key: the sealed values are archived, never deleted.
 */
function registerAdminContextKey(admin: Command): void {
  const ck = admin
    .command('context-key')
    .description('The Context master key (D117.2): where it comes from and whether it is usable; `reinit` replaces an unusable one.');

  ck.command('status', { isDefault: true })
    .description('Origin (env, file), fingerprint and problem of the Context master key. Never the key.')
    .option('-o, --output <fmt>', 'json for the record')
    .action(async (opts: { output?: string }) => {
      const r = await api.get<{ custody: { origin: string; fingerprinted: boolean; problem: string | null; fileMode?: string } }>('/api/admin/context-key');
      if (opts.output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
      const { custody } = r;
      console.log(`  Origin:       ${custody.origin}${custody.fileMode ? color.dim(` (mode ${custody.fileMode})`) : ''}`);
      console.log(`  Fingerprint:  ${custody.fingerprinted ? 'recorded' : color.dim('none yet')}`);
      console.log(`  State:        ${custody.problem ? color.red(`UNAVAILABLE (${custody.problem}): Context is refused`) : color.green('usable')}`);
    });

  ck.command('reinit')
    .description('Re-initialize Context with a new key when the old one is lost. Needs the owner\'s password; the unreadable values are archived under the data volume, never deleted, and have to be set again.')
    .action(async () => {
      const r = await api.post<{ ok: boolean; archived: number }>('/api/admin/context-key/reinit', {});
      ok(`Context re-initialized with a new master key; ${r.archived} sealed value(s) archived.`);
      warn('Set the archived secrets, variables and credentials again.');
    });
}

interface InfraShowDto {
  configured: boolean; text: string | null; configDigest: string | null; renderDigest: string | null;
  warnings: Array<{ path: string; message: string }>;
  credentials: Array<{ ref: string; path: string; hosts: string[]; status: 'ok' | 'missing' }>;
}
interface InfraValidationDto { configDigest: string; warnings: Array<{ path: string; message: string }>; diff: string[]; changed: boolean }
interface InfraApplyDto { changed: boolean; configDigest: string; renderDigest: string | null; restartRequired: boolean; issues: string[]; diff: string[] }

interface InfraDoctorDto {
  configured: boolean; ok: boolean; digest: string | null;
  checks: Array<{ id: string; status: 'ok' | 'warn' | 'fail' | 'skip'; message: string }>;
}

/**
 * `aura admin infra show|validate|diff|apply|credential|doctor` (D94 IC-1,
 * IC-7, O9). `doctor`: the infrastructure configuration checked against the
 * running system. Categories and plain words only, never
 * a value; exits 1 when a check fails. On the host:
 * `aura exec master -- aura admin infra doctor`.
 */
function registerAdminInfra(admin: Command): void {
  const infra = admin
    .command('infra')
    .description('Infrastructure configuration (D94): proxy, CAs, mirrors and registries for corporate networks.');
  const bodyOf = (file: string): { config: string; files: Record<string, string> } => {
    // The config and the public files it names (CA and client certificates), relative to the config.
    const config = readFileSync(file, 'utf8');
    const files: Record<string, string> = {};
    for (const m of config.matchAll(/\bfile:\s*["']?([^"',}\s]+)/g)) {
      const rel = m[1]!;
      if (isAbsolute(rel)) { fail(`${rel}: use a path relative to the config file`); process.exit(64); }
      files[rel] = readFileSync(resolve(dirname(file), rel), 'utf8');
    }
    return { config, files };
  };
  const printIssues = (r: { warnings?: Array<{ path: string; message: string }> }) => {
    for (const w of r.warnings ?? []) warn(`${w.path}: ${w.message}`);
  };
  infra
    .command('show')
    .description('The stored infrastructure config (references only, never a credential) and the state of each credential.')
    .option('-o, --output <fmt>', 'json for the full record')
    .action(async (opts: { output?: string }) => {
      const r = await api.get<InfraShowDto>('/api/admin/infra');
      if (opts.output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
      if (!r.configured) { info('no infrastructure configuration: AuraOS uses the public defaults'); return; }
      process.stdout.write(r.text ?? '');
      info(`config ${r.configDigest?.slice(0, 19)}…, render ${r.renderDigest ? `${r.renderDigest.slice(0, 19)}…` : 'none'}`);
      printIssues(r);
      if (r.credentials.length) console.log(table(r.credentials.map((c) => ({ REF: c.ref, USED_FOR: c.path, HOSTS: c.hosts.join(','), STATE: c.status === 'ok' ? color.green('ok') : color.red('missing') }))));
    });
  infra
    .command('validate')
    .description('Check an infrastructure config file (schema, no secrets, no TLS weakening, certificates); writes nothing.')
    .requiredOption('-f, --file <file>', 'the config (YAML)')
    .action(async (opts: { file: string }) => {
      const r = await api.post<InfraValidationDto>('/api/admin/infra/validate', bodyOf(opts.file));
      printIssues(r);
      ok(`valid: config ${r.configDigest.slice(0, 19)}…${r.changed ? '' : ' (the same as the stored one)'}`);
    });
  infra
    .command('diff')
    .description('What applying a config file would change in the stored one.')
    .requiredOption('-f, --file <file>', 'the config (YAML)')
    .action(async (opts: { file: string }) => {
      const r = await api.post<InfraValidationDto>('/api/admin/infra/validate', bodyOf(opts.file));
      if (!r.diff.length) { info('no change'); return; }
      for (const l of r.diff) console.log(l.startsWith('+') ? color.green(l) : color.red(l));
    });
  infra
    .command('apply')
    .description('Apply a config file: validated, stored (the previous kept), rendered, reloaded in the running shell. Needs the owner\'s password; on the host the operator applies directly.')
    .requiredOption('-f, --file <file>', 'the config (YAML)')
    .action(async (opts: { file: string }) => {
      const r = await api.put<InfraApplyDto>('/api/admin/infra', bodyOf(opts.file));
      if (!r.changed) { info('no change: the stored config is the same'); return; }
      ok(`applied: config ${r.configDigest.slice(0, 19)}…, render ${r.renderDigest ? `${r.renderDigest.slice(0, 19)}…` : 'none'}`);
      for (const i of r.issues) warn(i);
      if (r.restartRequired) warn('the shell needs `aura restart os` for part of it (see above)');
      info('running apps get the new settings at their next start');
    });
  const cred = infra.command('credential').description('The credentials behind system:INFRA_<NAME> references (sealed; never readable).');
  cred
    .command('set <name>')
    .description('Set or rotate a credential: --user with the password on stdin, or --key-file for a client certificate\'s PEM key.')
    .option('--user <user>', 'username (Basic auth); the password is read from stdin')
    .option('--key-file <file>', 'a PEM private key (a client certificate, mTLS)')
    .action(async (name: string, opts: { user?: string; keyFile?: string }) => {
      if (!!opts.user === !!opts.keyFile) { fail('give --user (password on stdin) or --key-file'); process.exit(64); }
      const body = opts.keyFile
        ? { kind: 'private-key', pem: readFileSync(opts.keyFile, 'utf8') }
        : { kind: 'basic', user: opts.user, password: readFileSync(0, 'utf8').replace(/\r?\n$/, '') };
      const r = await api.put<{ key: string; hosts: string[] }>(`/api/admin/infra/credentials/${encodeURIComponent(name)}`, body);
      ok(`${r.key} set, bound to ${r.hosts.join(', ')}`);
    });
  cred
    .command('rm <name>')
    .description('Remove a credential (builds that need it are refused until it is set again).')
    .action(async (name: string) => {
      const r = await api.del<{ removed: boolean }>(`/api/admin/infra/credentials/${encodeURIComponent(name)}`);
      if (r.removed) ok(`${name} removed`); else info(`${name} was not set`);
    });
  infra
    .command('doctor')
    .description('Check the infrastructure config, its render, certificates, the infra-* security options and the configured endpoints.')
    .option('--offline', 'skip the network probes (proxy, registries)')
    .option('-o, --output <fmt>', 'json for the full report')
    .action(async (opts: { offline?: boolean; output?: string }) => {
      const r = await api.get<InfraDoctorDto>(`/api/admin/infra/doctor${opts.offline ? '?offline=1' : ''}`);
      if (opts.output === 'json') { console.log(JSON.stringify(r, null, 2)); if (!r.ok) process.exitCode = 1; return; }
      const mark = { ok: color.green('ok'), warn: color.yellow('warn'), fail: color.red('FAIL'), skip: color.dim('skip') } as const;
      console.log(table(r.checks.map((c) => ({ CHECK: c.id, STATUS: mark[c.status], DETAIL: c.message }))));
      if (!r.configured) info('no infrastructure configuration: AuraOS uses the public defaults');
      else if (r.ok) ok(`infrastructure ${r.digest ? r.digest.slice(0, 19) : ''} ok`);
      else { warn('infrastructure: some checks failed (see above)'); process.exitCode = 1; }
    });
}

const REPORT_COLUMNS = ['surface', 'subject', 'method', 'variant', 'principal', 'appId', 'decision', 'reason', 'status', 'via', 'wouldEnforce', 'count'];

interface AccessReportBody {
  days: Array<{ day: string; rows: Array<Record<string, unknown>>; counters: Record<string, number> }>;
  samples: Array<Record<string, string>>;
  pending: { keys: number; events: number; meta: Record<string, number> } | null;
}

function isAccessReport(v: unknown): v is AccessReportBody {
  const r = v as Partial<AccessReportBody> | null;
  return !!r && Array.isArray(r.days) && Array.isArray(r.samples)
    && r.days.every((d) => !!d && typeof d.day === 'string' && Array.isArray(d.rows) && !!d.counters && typeof d.counters === 'object');
}

/** The shape of GET /api/admin/access-report: days of rows, samples, pending. */
export function printAccessReport(report: unknown): void {
  if (!isAccessReport(report)) { console.log(JSON.stringify(report, null, 2)); return; }
  const cell = (v: unknown): string => (v === null || v === undefined ? '-' : String(v));
  const rowsOf = (rows: Array<Record<string, unknown>>, columns: string[]) =>
    rows.map((row) => Object.fromEntries(columns.map((c) => [c, cell(row[c])])));
  for (const d of report.days) {
    console.log(`\n${color.bold(d.day)}`);
    if (d.rows.length === 0) info('no events');
    else console.log(table(rowsOf(d.rows, REPORT_COLUMNS), REPORT_COLUMNS));
    const counters = Object.entries(d.counters);
    if (counters.length) console.log(`counters: ${counters.map(([k, n]) => `${k}=${n}`).join(' ')}`);
  }
  console.log(`\n${color.bold('would-deny samples')}`);
  if (report.samples.length === 0) info('none');
  else {
    const columns = [...new Set(report.samples.flatMap((row) => Object.keys(row)))];
    console.log(table(rowsOf(report.samples, columns), columns));
  }
  if (report.pending) console.log(`\npending flush: ${report.pending.events} event(s) in ${report.pending.keys} key(s)`);
}

interface ContractReportBody {
  contract: number;
  summary: Record<string, number>;
  /** Why the `incompatible` apps are refused (shells before owner decision 11 send none). */
  incompatibleBy?: { contract: number; setup: number };
  apps: Array<{
    appId: string; scope: string;
    contract: { version: number | null; status: string };
    findings: Array<{ code: string; message: string }>;
    source: Array<{ file: string; line: number; code: string; message: string }>;
    signals: Record<string, number>;
    readsRawContext: boolean;
    /** The start gate's refusal code, when AuraOS never starts the app. */
    blocked?: string;
    dataDir?: { outside: boolean; home: string; installFolder: { writes: string[] }; containerLayer: Array<{ instanceId: string; writes?: string[]; error?: string }> };
  }>;
}

/** GET /api/admin/contract-report as a table plus the details per app. */
export function printContractReport(report: unknown): void {
  const r = report as Partial<ContractReportBody> | null;
  if (!r || !Array.isArray(r.apps) || typeof r.contract !== 'number') { console.log(JSON.stringify(report, null, 2)); return; }
  const withDataDir = r.apps.some((a) => a.dataDir);
  console.log(table(r.apps.map((a) => ({
    APP: a.appId,
    SCOPE: a.scope,
    CONTRACT: a.blocked === 'setup-unsupported' ? color.red(`${a.contract.version ?? 'none'} incompatible (setup)`)
      : a.contract.version === null ? color.yellow('none') : a.contract.status === 'current' ? String(a.contract.version) : color.red(`${a.contract.version} incompatible`),
    FINDINGS: String(a.findings.length + a.source.length),
    'RAW-CONTEXT': a.readsRawContext ? color.yellow('yes') : '-',
    SIGNALS: Object.entries(a.signals).map(([k, n]) => `${k}=${n}`).join(' ') || '-',
    ...(withDataDir ? { 'OUTSIDE-DATADIR': a.dataDir?.outside ? color.yellow('yes') : '-' } : {}),
  }))));
  for (const a of r.apps) {
    const lines = [
      ...a.findings.map((f) => `manifest: ${f.message}`),
      ...a.source.map((f) => `${f.file}:${f.line}: ${f.message}`),
      ...(a.dataDir?.installFolder.writes.length ? [`writes in its install folder: ${a.dataDir.installFolder.writes.join(', ')}`] : []),
      ...(a.dataDir?.containerLayer ?? []).flatMap((c) => (c.writes?.length ? [`${c.instanceId} wrote outside its mounts: ${c.writes.join(', ')}`] : c.error ? [`${c.instanceId}: ${c.error}`] : [])),
    ];
    if (lines.length === 0) continue;
    console.log(`\n${color.bold(a.appId)}`);
    for (const l of lines) console.log(`  ${l}`);
  }
  const by = r.incompatibleBy && r.incompatibleBy.contract + r.incompatibleBy.setup > 0
    ? ` (incompatible: contract=${r.incompatibleBy.contract} setup=${r.incompatibleBy.setup})` : '';
  console.log(`\ncontract ${r.contract}: ${Object.entries(r.summary ?? {}).map(([k, n]) => `${k}=${n}`).join(' ')}${by}`);
}

// ─── aura admin notif … ─────────────────────────────────────────────────────

export function registerAdminNotif(admin: Command): void {
  const notif = admin.command('notif').description("The owner's actions on notifications.");
  notif
    .command('release [id]')
    .description("Stop app system modals from blocking the shell (escape hatch): one by id, or every active one of --app. They stay as normal dialogues; the sender sees reason 'admin-released'. AuraOS decisions cannot be released.")
    .option('--app <appId>', 'every active system modal of this app')
    .action(async (id: string | undefined, opts: { app?: string }) => {
      let body: { id: string } | { appId: string };
      try { body = releaseBody(id, opts); } catch (err) { fail((err as Error).message); return; }
      const r = await api.post<{ released: string[] }>('/api/admin/notifications/release', body);
      if (r.released.length) ok(`released ${r.released.length} system modal(s): ${r.released.join(', ')}`);
      else info('nothing was blocking');
    });
}

// ─── aura admin dev … (DEV-only test hooks) ─────────────────────────────────

export function registerAdminDev(admin: Command): void {
  const dev = admin
    .command('dev')
    .description("DEV-only test hooks (dev shell only, the owner's, audited).");
  dev
    .command('system-decision')
    .description('Show an AuraOS system decision: a desktop-wide modal (scope system) that BLOCKS THE WHOLE DESKTOP until answered. Dev shell only; created as AuraOS, audited as dev.systemDecision.')
    .option('--title <t>', 'title')
    .option('--text <x>', 'text')
    .option('--priority <p>', 'low | medium | high (default) | urgent')
    .option('--inputs [labels]', 'add inputs: comma-separated labels (default: one "Reason")')
    .option('--options [labels]', 'add a choice: comma-separated labels (default: Allow, Deny, Ask me later); > 4 → a radio list')
    .option('--cancel-label <l>', 'text of the Cancel button')
    .option('--submit-label <l>', 'text of the Submit button')
    .option('--json <payload>', 'a full notification input as JSON (the flags above override it); type / scope are forced')
    .option('--wait [seconds]', 'wait for the answer and print it (default 300 s)')
    .option('-o, --output <fmt>', 'json: print the raw responses')
    .action(async (opts: {
      title?: string; text?: string; priority?: string; inputs?: boolean | string; options?: boolean | string;
      cancelLabel?: string; submitLabel?: string; json?: string; wait?: boolean | string; output?: string;
    }) => {
      let payload: Record<string, unknown>;
      try { payload = buildSystemDecisionPayload(opts); } catch (err) { fail((err as Error).message); return; }
      let r: { notification: { id: string; title: string }; warnings?: Array<{ message: string }> };
      try {
        r = await api.post('/api/admin/dev/system-decision', { payload });
      } catch (err) {
        const e = err as Error & { status?: number };
        if (e.status === 404 || /404/.test(e.message)) {
          fail('refused: the system-decision hook exists only on the DEV shell (astro dev). Production shells have no way to create a system decision from outside AuraOS.');
        }
        fail(e.message);
        return;
      }
      if (opts.output === 'json') console.log(JSON.stringify(r, null, 2));
      else {
        ok(`system decision ${color.bold(r.notification.id)} "${r.notification.title}" — it blocks the desktop until answered`);
        for (const w of r.warnings ?? []) warn(w.message);
      }
      process.stdout.write(`${r.notification.id}\n`);
      if (opts.wait === undefined || opts.wait === false) return;
      const total = opts.wait === true ? 300 : Number(opts.wait);
      if (!Number.isFinite(total) || total <= 0) fail('--wait takes a number of seconds');
      const deadline = Date.now() + total * 1000;
      info(`waiting up to ${total} s for the answer…`);
      for (;;) {
        const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        const t = Math.min(25, left);
        // The host operator reads every notification; in a sandbox, the app's own view.
        const res = await shellFetch(`/api/notifications/${encodeURIComponent(r.notification.id)}?waitFor=resolved&timeout=${t}`, { intent: 'self' })
          .catch((err: Error) => fail(`cannot reach the shell: ${err.message}`));
        const n = await (res as Response).json() as { state: string; outcome?: string; answer?: unknown; removedReason?: string; error?: string };
        if (!(res as Response).ok) fail(`waiting failed: ${(res as Response).status} ${n.error ?? ''}`);
        if (n.state !== 'active') {
          if (opts.output === 'json') console.log(JSON.stringify(n, null, 2));
          ok(`answer: ${describeDecision(n)}`);
          return;
        }
        if (Date.now() >= deadline) { warn(`still pending after ${total} s (${r.notification.id})`); return; }
      }
    });
}

// ─── aura apikey ────────────────────────────────────────────────────────────

const SCOPE_ALIASES: Record<string, string> = {
  send: 'system.notifications', notifications: 'system.notifications', 'system.notifications': 'system.notifications',
  locked: 'notifications.locked', 'notifications.locked': 'notifications.locked',
  popup: 'notifications.popup', 'notifications.popup': 'notifications.popup',
};

export function registerApiKey(program: Command): void {
  const key = program
    .command('apikey')
    .description("API keys for external REST callers (the owner's; creating one needs the password). A key authenticates as `Authorization: Bearer aura_k1_…`.");

  key
    .command('create <name>')
    .description('Create a key. The secret is shown ONCE. Scopes: send (default), locked, popup.')
    .option('-s, --scope <scope...>', 'send | locked | popup (repeatable)', ['send'])
    .action(async (name: string, opts: { scope: string[] }) => {
      const scopes = [...new Set(opts.scope.map((s) => {
        const v = SCOPE_ALIASES[s];
        if (!v) fail(`unknown scope '${s}' — use send | locked | popup`);
        return v!;
      }))];
      const r = await api.post<{ key: string; apiKey: { id: string; name: string; scopes: string[] } }>('/api/admin/api-keys', { name, scopes });
      ok(`created API key ${color.bold(r.apiKey.id)} (${r.apiKey.name}) — scopes ${r.apiKey.scopes.join(', ')}`);
      warn('The key is shown only now. Store it somewhere safe:');
      process.stdout.write(`${r.key}\n`);
    });

  key
    .command('ls')
    .alias('list')
    .description('List keys (never secrets).')
    .action(async () => {
      const { keys } = await api.get<{ keys: Array<{ id: string; name: string; scopes: string[]; createdAt: number; lastUsedAt?: number; revokedAt?: number }> }>('/api/admin/api-keys');
      if (keys.length === 0) { info('no API keys'); return; }
      console.log(table(keys.map((k) => ({
        ID: k.id,
        NAME: k.name,
        SCOPES: k.scopes.join(','),
        CREATED: fmtTime(k.createdAt),
        'LAST-USED': k.lastUsedAt ? fmtTime(k.lastUsedAt) : color.dim('never'),
        STATE: k.revokedAt ? color.dim('revoked') : color.green('active'),
      }))));
    });

  key
    .command('revoke <id>')
    .description('Revoke a key: it gets 401 at once.')
    .action(async (id: string) => {
      const r = await api.del<{ apiKey: { id: string; name: string } }>(`/api/admin/api-keys?id=${encodeURIComponent(id)}`);
      ok(`revoked API key ${color.bold(r.apiKey.id)} (${r.apiKey.name})`);
    });
}
