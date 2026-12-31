import { TERMINAL_APP_ID } from '../../../server/session-hosts.mjs';
import { ROUTE_METHODS } from './types.ts';
import type { AccessLevel, AccessRule, AccessTarget, RouteAccessManifest, RouteMethod } from './types.ts';

/**
 * Who may call each `/api` route (Q27, Q28). Data only: see types.ts.
 *
 * A route's effective rule is its method entry here, else the baseline of its
 * group; a route with neither is refused in `enforce` (deny by default). The
 * policy is Open (D26): verified callers keep today's workflows, anonymous
 * ones lose them. `public` is for health, setup, login and their static
 * assets, and nothing else. test/route-access-manifest.test.ts holds that
 * allowlist and fails on any route or method this file doesn't account for.
 *
 * `decision` marks a rule that needs an answer before it can be enforced. The
 * phase is the one that has to give it: 1 identity, 2 App Hosts, 5 runtime
 * boundaries. A rule whose question was answered carries the answer as its
 * `note`. `guard` marks the check a route made itself before Phase 3, which
 * the middleware now applies in every access mode (D36).
 */

const rule = (
  allow: readonly AccessLevel[],
  target: AccessTarget,
  extra: Omit<AccessRule, 'allow' | 'target'> = {},
): AccessRule => ({ allow, target, ...extra });

const decide = (phase: number, note: string) => ({ ambiguous: true, decision: { phase, note } }) as const;
const why = (note: string) => ({ note }) as const;
/**
 * D112 (P2): the rules a provider acting for a consumer under an interface
 * grant may take the `owner` level on (decide.ts (b)), on a target that is
 * not protected. Data only; every rule without it is closed to delegated
 * calls. test/route-access-manifest.test.ts pins the list.
 */
const DELEGABLE = { delegable: true } as const;
/**
 * The routes that manage the security switches themselves (access-enforcement
 * incident, owner 2026-11-30): approvals and the owner's password and account.
 * Their rule applies in every access mode (`guard`, D36), so turning the
 * policy to report or off never opens the way to change it back or around it.
 * The security options routes are `ownerManages`, guarded already.
 */
const SWITCH_GUARD = { guard: 'rule' } as const;
/** A GET whose handler changes state: its host CLI ticket is no read in the audit (core STATEFUL_GET_ROUTES). */
const STATEFUL_GET = { statefulGet: true } as const;

const on = (methods: readonly RouteMethod[], r: AccessRule): Partial<Record<RouteMethod, AccessRule>> =>
  Object.fromEntries(methods.map((m) => [m, r]));

const OWNER = ['owner'] as const;
const INSTANCE = ['own-instance', 'owner'] as const;
const APP_PERMISSION = ['app-permission', 'owner'] as const;
/** `app-permission` without permissions: any verified app instance or API key (Open, D26). */
const VERIFIED = ['app-permission', 'owner'] as const;
/**
 * The owner's management routes (D50; before Phase 3 `requireAdmin`, then
 * the shared admin session): the owner (the desktop, Settings through D45,
 * the host operator's ticket) or the System Terminal by its own token, which
 * asks the owner's approval for each call. The handler decides which of
 * them acts directly (lib/approvals/admin.ts `ownerAction`). Every other app
 * is refused, in every mode.
 */
const OWNER_MANAGES = { systemApp: TERMINAL_APP_ID, guard: 'rule' } as const;

/** The built-in app store (core NEXUS_APP_ID; this file imports no core at runtime). */
const NEXUS_APP_ID = 'com.aura.nexus';

// ── shared open questions ───────────────────────────────────────────────────

const SYSTEM_APP_CALLER = why(
  'The owner: the desktop, the CLI and agents through a trusted owner agent (D29), and apps only as the owner through a trusted UI (D45). Other apps get no system setting.');

const STATIC_CANDIDATE = decide(1,
  'Public only if the login or setup page needs it. <link>, <img> and <use> send no bearer token, so otherwise it needs a session cookie or App Host handoff.');

const SIDECAR_OWNER_PATH = why(
  'Only the instance itself, by its own token (was sidecarGate, every mode). No owner path in the alpha: the owner reaches sidecars through the app (`aura exec`, `aura jump`).');

const SIDECAR_READ = why(
  'The instance itself and the owner (`aura get sidecars` from the trusted Terminal, D29). Anonymous callers no longer.');

const NOTIFICATION_READ = why(
  'The owner (the desktop login, whose client session keeps its lock view; the owner through Settings, D45), and any verified app or API key: own items, others only with the notifications.read grant the route checks.');

const NOTIFICATION_USER_OP = why(
  'The owner, whose screen must be unlocked (the route checks its client session), and verified senders on their own items. Anonymous callers no longer.');

const CUSTOM_INTERFACE_WRITE = why(
  'The owner, or an app holding system.kv.os.interfaces.write (was checkCustomWrite on the Referer; now the verified app, in every mode). Undeclared stops counting in enforce.');

const DATA_ACCESS = why(
  'The owner reaches any provider (the desktop, the CLI); an app needs the provider entry\'s permission unless it is the provider. Was the Referer check; now the verified app, in every mode. Auto-grants stop counting in enforce.');

const CONTEXT_Q31 = decide(5,
  'Holds secrets and is never public. The Settings app manages it from an app context today; Q31 gives other apps only keys approved per instance.');

const PROXY_ACCESS = why(
  'D89 B6: the owner, and any app instance by its own token (the agent clients\' MCP entries the home seed writes send `Bearer ${AURA_INSTANCE_TOKEN}` by reference, B5; the Terminal\'s session calls and session hooks send it too). An address is no caller any more (D28 removed), and a gateway call or an API key stays refused. An owner agent\'s upstream (Terminal, aurashelld) takes the owner only (decide.ts), and a Terminal instance only its own user (D69). D112: an app instance by its own token holding an interface grant (interface.use:<provider>/<name>, approved by the owner) reaches exactly that interface\'s declared address of a protected provider that offers it for delegation, over GET, POST or DELETE; the proxy then checks each MCP message against the granted tools. D113: any app may mark an http/mcp interface `access: grant` (it is then reached only that way; the app\'s other `open` interfaces keep their exact addresses open), and the Terminal\'s and the Console\'s MCP are grantable too (owner decision B; their PTY, sessions and other routes stay owner-only). A forwarder\'s onward call carrying the relay note of a call it serves under a grant (`relay-delegation`) reaches only another grant interface, and only when both grants count (decide.ts, interfaceGrants.ts `chainGrantCheck`).');

/** D89 B6: the credentials a machine call through /api/proxy may present (no gateway claim, no API key); D113 F8: a forwarder's relay note, for a grant chain only (decide.ts). */
const PROXY_CREDENTIALS = ['login-session', 'operator-ticket', 'instance-token', 'relay-delegation'] as const;

/** I.2 (D82): a member opens and uses its own instance of an app the owner granted it (`app.use`). */
const MEMBER_USES_APP = ['app.use:<installationId>'] as const;

/**
 * I.2 (D82): the accounts of this Aura are the host operator's, from the host
 * CLI only (`aura admin user …`, a one-time operator ticket per request). Not
 * the desktop, not an app, not an approval: decided in every access mode.
 */
const HOST_OPERATOR_ONLY = (note: string) => rule(OWNER, 'system', { credentials: ['operator-ticket'], guard: 'rule', ...why(note) });

const OVERLAY_ACCESS = rule(APP_PERMISSION, 'app', {
  permissions: ['shell.overlays'], guard: 'rule',
  ...why('An app instance holding shell.overlays (requested and granted by the owner) on its own overlays, or the owner\'s desktop that draws them (owner, 2026-12-23).'),
});

const STORAGE_ACCESS = why(
  'Only app <id> (and the owner), and only while the app declares storage.read / storage.write. The value is the caller\'s user\'s (D46), from the verified principal.');

// ── group baselines ─────────────────────────────────────────────────────────

const groups: RouteAccessManifest['groups'] = {
  activities:    rule(INSTANCE, 'activity'),
  admin:         rule(OWNER, 'system'),
  approvals:     rule(OWNER, 'session'),
  credentials:   rule(INSTANCE, 'system'),
  apps:          rule(OWNER, 'app'),
  auth:          rule(OWNER, 'session'),
  data:          rule(['app-permission'], 'data-provider'),
  flights:       rule(OWNER, 'system'),
  hosts:         rule(OWNER, 'system'),
  instances:     rule(INSTANCE, 'instance'),
  intents:       rule(INSTANCE, 'app'),
  interfaces:    rule(['own-instance'], 'interface'),
  kv:            rule([], 'kv-entry'),    // deny until refined
  nexus:         rule(OWNER, 'system'),
  notifications: rule(APP_PERMISSION, 'notification', { permissions: ['system.notifications'] }),
  os:            rule(OWNER, 'system'),
  // App overlays (owner, 2026-12-23: the Shell Overlay API): an app holding shell.overlays (requested and owner-granted),
  // or the owner's desktop that draws them. Every mode (D36): the permission is new and has no auto-grant path.
  overlays:      rule(APP_PERMISSION, 'app', { permissions: ['shell.overlays'], guard: 'rule' }),
  proxy:         rule(OWNER, 'proxy-upstream'),
  scopes:        rule(OWNER, 'system'),
  // D108: an app's own setup values, by its instance token (/api/setup/self).
  setup:         rule(['own-instance'], 'system', { credentials: ['instance-token'] }),
  // The owner's System Terminal, for apps the owner granted (D25, D29).
  terminal:      rule(APP_PERMISSION, 'app', { permissions: ['terminal.embed'] }),
  user:          rule(OWNER, 'system'),
};

// ── reusable refinements ────────────────────────────────────────────────────

/** The owner, or the System Terminal asking for the owner's approval (D29, D31). */
const TERMINAL_ASKS = rule(INSTANCE, 'app', { systemApp: TERMINAL_APP_ID });

/** D108 setup reads (state, profiles, plan, values): the owner, and the System Terminal (the CLI) by its own token. */
const SETUP_READ = rule(INSTANCE, 'app', { systemApp: TERMINAL_APP_ID, guard: 'rule' });
/** D108 setup changes: the same callers; the handler asks the owner's approval where privileges grow. */
const SETUP_CHANGE = rule(INSTANCE, 'app', { systemApp: TERMINAL_APP_ID, guard: 'rule' });

/** A Terminal's session events (D29): the owner, the System Terminal, an app holding the list grant. */
const TERMINAL_EVENTS = rule(APP_PERMISSION, 'app', { permissions: ['terminal.sessions.list'], guard: 'rule' });

const staticAsset = { methods: on(['GET'], rule(['public', 'owner'], 'system', STATIC_CANDIDATE)) };

/** Was sidecarGate: the instance's own token, its app's permissions, in every mode. */
const sidecar = (permissions: readonly string[]) =>
  rule(['own-instance'], 'sidecar', {
    targetPermissions: permissions, credentials: ['instance-token'], guard: 'rule', ...SIDECAR_OWNER_PATH,
  });

const notificationRead = rule(VERIFIED, 'notification', NOTIFICATION_READ);
const notificationUserOp = rule(VERIFIED, 'notification', NOTIFICATION_USER_OP);

const customInterfaceWrite = rule(APP_PERMISSION, 'interface', {
  permissions: ['system.kv.os.interfaces.write'],
  guard: 'app-callers',
  ...CUSTOM_INTERFACE_WRITE,
});

const dataRead = rule(APP_PERMISSION, 'data-provider', {
  permissions: ['data:<authority>:<readPermission>'], guard: 'app-callers', ...DATA_ACCESS,
});
const dataWrite = rule(APP_PERMISSION, 'data-provider', {
  permissions: ['data:<authority>:<writePermission>'], guard: 'app-callers', ...DATA_ACCESS,
});

/** Was `requireAdmin` in the route, then the shared admin session. */
const ownerManages = (note: string) => rule(INSTANCE, 'app', { ...OWNER_MANAGES, ...why(note) });

// ── per-route refinements ───────────────────────────────────────────────────

const routes: RouteAccessManifest['routes'] = {
  // Login and setup (Q27).
  '/api/admin/first-boot': {
    methods: {
      GET: rule(['public'], 'system'),
      POST: rule(OWNER, 'system', decide(1,
        'Starts the base image build. Decide whether setup needs an anonymous retry before the first owner exists; after setup it stays owner-only.')),
    },
    // The build transcript is not setup status.
    variants: [{ id: 'build-log', methods: ['GET'], match: { on: 'query', name: 'log' }, rule: rule(OWNER, 'system') }],
  },
  '/api/admin/access-report': { methods: { GET: ownerManages('The access report names apps and callers.') } },
  '/api/admin/contract-report': { methods: { GET: ownerManages('The app contract report (D48) names apps, their declarations and where they write: an owner view.') } },
  '/api/admin/onboarding': {
    methods: {
      GET: rule(OWNER, 'system', decide(1, 'Reports setupDoneAt. Decide whether the setup page reads it before login or uses first-boot status instead.')),
      POST: ownerManages('Resets onboarding and the first-boot card.'),
    },
  },
  // The owner's management routes in every mode (D50): grants, keys and the
  // audit trail, and changes to what code runs under an app id.
  '/api/admin/grants': {
    methods: on(['GET', 'POST', 'DELETE'], ownerManages('Privileged permission grants: the owner decides; a grant needs the password.')),
  },
  '/api/admin/api-keys': {
    methods: on(['GET', 'POST', 'DELETE'], ownerManages('API keys: the owner decides; creating one needs the password.')),
  },
  '/api/admin/audit': { methods: { GET: ownerManages('The audit trail: an owner view.') } },
  '/api/admin/infra': {
    methods: {
      GET: ownerManages('The infrastructure configuration (D94 IC-1): references only, never a credential. An owner view.'),
      PUT: ownerManages('Applies an infrastructure configuration (D94 IC-1): the owner decides with the password (fresh, bound to the config digest); the operator directly. Audited.'),
    },
  },
  '/api/admin/infra/validate': {
    methods: { POST: ownerManages('Checks an infrastructure configuration and diffs it against the stored one (D94 IC-1); writes nothing.') },
  },
  '/api/admin/infra/credentials/[name]': {
    methods: on(['PUT', 'DELETE'], ownerManages('Sets or removes an infrastructure credential (D94 IC-1): fresh, sealed, never readable, audited by name.')),
  },
  '/api/admin/infra/doctor': {
    methods: { GET: ownerManages('The infrastructure doctor (D94 IC-7): checks the config, its render, the certificates and the configured endpoints; categories only, never a value. An owner view.') },
  },
  '/api/admin/security-options': {
    methods: {
      GET: ownerManages('The security options registry (D64): every switch, its value and source. An owner view.'),
      PUT: ownerManages('Sets a writable security option (D64): the owner decides with the password (fresh); the operator directly.'),
      DELETE: ownerManages('Resets every security option to its default, or (?to=secure) to its secure baseline (D117.9): the owner decides with the password (fresh); the operator directly. Audited per option.'),
    },
  },
  '/api/admin/security-options/[id]': {
    methods: { DELETE: ownerManages('Resets one security option to its default (D117.9): removed from the sealed record; the owner decides with the password (fresh); the operator directly. Audited.') },
  },
  '/api/admin/context-key': {
    methods: { GET: ownerManages('The Context master key custody (D117.2): origin, fingerprint, problem; never the key. An owner view.') },
  },
  '/api/admin/context-key/reinit': {
    methods: { POST: ownerManages('Re-initializes Context with a new master key for an unusable key (D117.2, Q8): the owner decides with the password; the unreadable values are archived, never deleted.') },
  },
  '/api/admin/security-options/reconfirm': {
    methods: { POST: ownerManages('Reconfirms a missing, tampered or unreadable security configuration (D117.5): the owner decides with the password (fresh); the operator directly. Writes the fail-closed values; nothing becomes permissive by itself.') },
  },
  '/api/admin/manifest-edit': {
    methods: { POST: ownerManages('Edits an app\'s permissions and tools: the owner decides.') },
  },
  '/api/admin/overlay': {
    methods: {
      GET: ownerManages('The settings overlay migration report (Phase 6 O): local grant edits of tracked manifests and the registry. An owner view.'),
      POST: ownerManages('Moves local grant edits into the settings overlay (Phase 6 O), exactly the reviewed report: the owner decides.'),
    },
  },
  '/api/admin/notifications/release': {
    methods: { POST: ownerManages('Releases blocking system modals: the owner decides.') },
  },
  '/api/admin/dev/system-decision': {
    methods: { POST: ownerManages('A dev hook that raises a system decision: the owner decides.') },
  },
  '/api/admin/app-origin': {
    variants: [{
      id: 'reassign',
      methods: ['POST'],
      match: { on: 'body', field: 'mode', equals: 'reassign', read: true },
      rule: ownerManages('Gives an app another identity: the owner decides. Assigning a missing one needs nobody.'),
    }],
  },
  // D109 AF2: every new app (`aura dev new`, `aura dev clone`) is the owner's decision (`app.create`, forced),
  // every overwrite too (`admin.change`); the routes ask through ownerAction on the facts of the manifest they
  // write. Every other app is refused, in every mode.
  '/api/admin/clone-app': {
    methods: { POST: ownerManages('Creates an app as a copy of another, or overwrites one: the owner decides every new app (app.create, D109 AF2) and every overwrite. A dry run writes nothing and asks nobody.') },
  },
  '/api/admin/scaffold': {
    methods: { POST: ownerManages('Creates a new app from a template, or overwrites one: the owner decides every new app (app.create, D109 AF2) and every overwrite.') },
  },
  // M2, D60: restarting, updating and switching how the OS runs, in every mode. The owner and the
  // operator act directly; Settings and `aura` in the System Terminal ask the owner (ownerAction).
  '/api/admin/self-update': {
    methods: {
      GET: rule(OWNER, 'system', { ...why('Status, job and preflight; it rewrites the job file, so its operator ticket is no read.'), ...STATEFUL_GET }),
      POST: ownerManages('Updates, rebuilds or restarts the OS: the owner decides (a dry run changes nothing).'),
    },
  },
  '/api/admin/restart': { methods: { POST: ownerManages('Restarts the OS: the owner decides.') } },
  '/api/admin/soft-restart': { methods: { POST: ownerManages('Stops every app and the app manager: the owner decides.') } },
  // Phase 6 U: locked releases of a Normal-mode install (lib/release/releaseAdmin.ts). Developer Mode answers 409.
  '/api/admin/release': {
    methods: { GET: rule(OWNER, 'system', why('The current and previous release, channel, provenance, the held state and the last jobs (D29: the trusted Terminal too).')) },
  },
  '/api/admin/release/build': {
    methods: { POST: ownerManages('Builds a release from the update channel: the owner decides (one click); the running release is untouched.') },
  },
  '/api/admin/release/lines': {
    methods: { GET: rule(OWNER, 'system', why('The release lines (`aura update --list`): reads the recorded release source over the network into a throwaway repository; it changes nothing here, and an update reads the source again.')) },
  },
  '/api/admin/release/update': {
    methods: { POST: ownerManages('`aura update`: the approval system.release.activate on the exact version, commit and line (fresh for another line), then the build and the switch.') },
  },
  '/api/admin/release/activate': {
    methods: { POST: ownerManages('Switches to a built release: the approval system.release.activate (forced) on the release binding, recomputed after it.') },
  },
  '/api/admin/release/rollback': {
    methods: { POST: ownerManages('Back to the previous release at fresh; restoring its data snapshot is a separate explicit choice (Q35); never past a resolved critical fix.') },
  },
  '/api/admin/release/accept-writes': {
    methods: { POST: ownerManages('The updater\'s operator ticket once the release is healthy; the handler refuses everyone else, except the owner at fresh after an abandoned activation.') },
  },
  '/api/admin/release/jobs/[id]': {
    methods: { GET: rule(OWNER, 'system', why('One build or activation job checklist.')) },
  },
  // 5-main (P2, the SF-2 report): maintenance changes that took no approval. The owner and the operator
  // act directly; `aura` in the System Terminal asks for one click (lib/approvals/maintenance.ts).
  '/api/admin/cap-doctor': {
    methods: {
      GET: rule(OWNER, 'system', { ...why('`aura cap doctor`: a health report (D29: the trusted Terminal too); its probe starts a short-lived sandbox, so its operator ticket is no read.'), ...STATEFUL_GET }),
      POST: ownerManages('`aura cap doctor --fix` re-stages toolchain libraries and refreshes running apps: the owner decides.'),
    },
  },
  '/api/admin/app-checkout': {
    methods: {
      GET: rule(OWNER, 'system', why('`aura dev checkout --dry-run`: where an app\'s source would come from; changes nothing.')),
      POST: ownerManages('`aura dev checkout` makes an installed app a git working tree: the `aura dev open` rules (no system app, a closed install opened first), then the owner\'s password (fresh), bound to the installation.'),
    },
  },
  '/api/admin/cap-refresh': { methods: { POST: ownerManages('Re-applies an app\'s granted tools to its running instances: the owner decides.') } },
  '/api/admin/reap-orphans': { methods: { POST: ownerManages('Kills app processes no instance tracks (a dry run lists them): the owner decides.') } },
  '/api/admin/release-mounts': { methods: { POST: ownerManages('Detaches every cross-app bind and verifies none remains, before the installation is removed (never on a restart): the owner decides.') } },
  '/api/admin/install-aura-shim': { methods: { POST: ownerManages('Replaces the toolchain\'s aura CLI with its wrapper script: the owner decides.') } },
  '/api/admin/shell-mode': {
    methods: {
      GET: rule(OWNER, 'system', { guard: 'rule' }),
      PUT: ownerManages('How the shell runs (dev or prod) from the next boot: the owner decides.'),
    },
  },
  // D60: the system mode. Turning Developer Mode on needs the password (or the host operator);
  // reading it is the owner's, the System Terminal included (D29).
  '/api/admin/system-mode': {
    methods: {
      GET: rule(OWNER, 'system', { guard: 'rule' }),
      PUT: ownerManages('Developer Mode on needs the owner\'s password; off runs the clean-tree flow.'),
      POST: ownerManages('Saves the Developer Mode changes as patch files: the owner decides.'),
    },
  },
  // Phase 7b (D68): system patches. Reading the state is the owner's (the Terminal included, D29);
  // drafting (start, save, validate) is the owner's own Terminal; disable is one click, enable and
  // activate need the password (lib/systemPatches.ts, ownerAction).
  '/api/admin/system-patches': {
    methods: {
      GET: rule(OWNER, 'system', { guard: 'rule' }),
      POST: ownerManages('System patches: drafting in the owner\'s Terminal; enable and activate need the owner\'s password (D68).'),
    },
  },
  '/api/admin/dev/restart': {
    methods: { POST: ownerManages('`aura dev rebuild|restart`, Developer Mode only: the owner decides.') },
  },
  // Phase 5 stream R: the runtimes and the Runtime Settings (ARI §9.7, D75). Reads are the owner's,
  // the trusted Terminal included (D29: `aura runtime ls`, the `dev new` wizard, diagnose); nothing in
  // them is secret. Every change is the owner's at `fresh` (lib/runtimes.ts).
  '/api/admin/runtimes': {
    methods: { GET: rule(OWNER, 'system', why('The runtimes, their settings and each installation\'s resolution: an owner view (D29: the trusted Terminal too).')) },
  },
  '/api/admin/runtimes/check': {
    methods: { POST: rule(OWNER, 'system', why('A read-only capability dry run (diagnose, `aura runtime check`): changes nothing.')) },
  },
  '/api/admin/runtimes/default': {
    methods: { PUT: ownerManages('The default runtime for apps that name none: the owner decides with the password (fresh).') },
  },
  '/api/admin/runtimes/[id]/settings': {
    methods: { PUT: ownerManages('A runtime\'s settings: the owner decides with the password (fresh).') },
  },
  '/api/admin/runtimes/[id]/enable': {
    methods: { POST: ownerManages('Enables a runtime: the owner decides with the password (fresh).') },
  },
  '/api/admin/runtimes/[id]/disable': {
    methods: { POST: ownerManages('Disables a runtime (and stops its instances when asked): the owner decides with the password (fresh).') },
  },
  '/api/admin/runtimes/overrides/[installationId]': {
    methods: {
      PUT: ownerManages('Sets an installation\'s runtime override (ARI-3), capability-checked: the owner decides with the password (fresh).'),
      DELETE: ownerManages('Removes a runtime override (D75 step 6): the owner decides with the password (fresh).'),
    },
  },
  '/api/admin/runtimes/migration': {
    methods: { GET: rule(OWNER, 'system', why('The D75 runtime migration report (`aura runtime migrate --report`): read-only, an owner view.')) },
  },
  '/api/admin/runtimes/migrate': {
    methods: { POST: ownerManages('A D75 runtime migration decision: the owner decides with the password (fresh).') },
  },
  // D121 O9/O10: runtime resource ownership. The report and the adopt preview are reads; adopt apply is refused
  // until its milestone; GC runs are the owner's at `fresh`, bound to the plan id.
  '/api/admin/runtimes/ownership': {
    methods: { GET: rule(OWNER, 'system', why('Owned / foreign / ambiguous runtime resources (`aura runtime ownership`): read-only, an owner view.')) },
  },
  '/api/admin/runtimes/ownership/adopt': {
    methods: { POST: rule(OWNER, 'system', why('The adopt preview (`aura runtime adopt --preview`): read-only; apply is refused until 8.O.')) },
  },
  // The run itself: ownerAction (D124 `runtime.gc.run`, fresh), the owner's or the System Terminal's with the owner's approval.
  // O11: the switch journals + acceptance report (GET, read) and the owner's explicit acceptance (POST: ownerAction,
  // D124 `runtime.migration.accept`, fresh; bound to journal, report digest and the per-item decisions).
  '/api/admin/runtimes/ownership/migration': {
    methods: {
      GET: rule(OWNER, 'system', why('The D-4 switch journals with their acceptance report (`aura runtime migration`): read-only, an owner view.')),
      POST: ownerManages('The owner accepts exactly one D-4 migration report (fresh; permission runtime.migration.accept); never inferred.'),
    },
  },
  '/api/admin/runtimes/ownership/gc': {
    methods: { POST: ownerManages('The runtime GC dry run (`aura runtime gc --dry-run`, read-only) and the owner\'s run of exactly a previewed plan (fresh; permission runtime.gc.run).') },
  },
  // D29: the owner's trusted terminal acts for the owner, so `aura enable|disable app` works from it.
  '/api/admin/apps/enabled': {
    methods: on(['GET', 'POST'], rule(OWNER, 'system', why('The owner: the desktop, Settings (D45) and `aura enable|disable app` from the trusted Terminal (D29).'))),
  },

  // Owner login (D6, D37), always on.
  // `setup` also takes the reset path: both need a one-time host code (D8).
  '/api/app-hosts/handoff': {
    methods: { POST: rule(OWNER, 'session', { memberPermissions: [], ...why(
      'The owner\'s desktop; a member\'s (I.2, D82) only into an instance of its own whose app it holds app.use:<installationId> for, which the handler checks (the body names the instance).') }) },
  },
  // D11: an instance's page signs the browser in to one of its own manifest hosts.
  // The route binds the code to that host, the caller's slot and instance and its owner session.
  '/api/app-hosts/host-handoff': {
    methods: { POST: rule(['own-instance'], 'system', { credentials: ['gateway'], guard: 'rule', ...why(
      'Only an app\'s own App Host page, through its gateway (a verified instance acting in the owner\'s live session): the code is for the caller\'s own declared host and slot, never another app\'s.') }) },
  },
  // D104 `apps.view`: an app's own server (its instance token) asks for a view
  // handoff to another app; the handler checks the manifest, the target and
  // the owner's grant (202 needs-approval until then), and says what is missing.
  '/api/app-hosts/view': {
    methods: {
      POST: rule(INSTANCE, 'system', { guard: 'rule', ...why(
        'An app\'s own server asks to read another app for its user (D104, lib/appView.ts): the handler admits only an instance token (never a page, the gateway or the owner\'s login) and checks the declared apps.view, a normal target app and the owner\'s per-target grant, refusing with a hint for each.') }),
    },
  },
  // D104 `apps.embed`: an app's PAGE (its App Host gateway) asks for an embed
  // handoff to another app; the handler checks the gateway claim and the live
  // login session, the manifest, the target's opt-in and the owner's grant
  // (202 needs-approval until then), and says what is missing.
  '/api/app-hosts/embed': {
    methods: {
      POST: rule(APP_PERMISSION, 'app', { guard: 'rule', ...why(
        'An app\'s page asks to show another app framed for its user (D104, lib/appView.ts): the handler admits only the App Host gateway (never a server token or the owner\'s login) and checks the declared apps.embed, a normal target app that opts in (composition.embed) and the owner\'s per-target grant, refusing with a hint for each.') }),
    },
  },
  '/api/auth/status': { methods: { GET: rule(['public'], 'system') } },
  '/api/auth/setup': { methods: { POST: rule(['public'], 'system') } },
  '/api/auth/login': { methods: { POST: rule(['public'], 'session') } },
  '/api/auth/logout': {
    methods: { POST: rule(OWNER, 'session', { memberPermissions: [], ...why(
      'The signed-in user (a member too, I.2): it ends the caller\'s own session. An expired session needs no logout: its cookie is worthless, and the next sign-in replaces it.') }) },
  },
  '/api/auth/session': {
    methods: { GET: rule(OWNER, 'session', { memberPermissions: [], ...why(
      'The signed-in user (a member too, I.2): its own session only. A visitor without a session gets 401 in enforce, which says the same as authenticated:false.') }) },
  },
  // Settings → Users & Identities. A password is typed only into the shell's
  // own dialog, so those two stay on target `session`, which no app reaches
  // for the owner (gatewayCaller.ts). Settings reads the account and signs out
  // other sessions through the gateway (D45, OWNER_UI_APPS).
  '/api/auth/password-policy': {
    methods: { GET: rule(['public'], 'system'), PUT: rule(OWNER, 'session', SWITCH_GUARD) },
  },
  '/api/auth/password': { methods: { POST: rule(OWNER, 'session', SWITCH_GUARD) } },
  '/api/auth/account': { methods: { GET: rule(OWNER, 'system', SWITCH_GUARD) } },
  '/api/auth/username': {
    methods: { POST: rule(['own-instance', 'owner'], 'session', { ...SWITCH_GUARD, memberPermissions: [], ...why(
      'D116 Q4: a user renames their own account with their password: from the shell\'s own dialog (Settings → Account) or their own System Terminal (aura user rename). Any other instance is refused in the handler; members too (their own account only).') }) },
  },
  '/api/auth/sessions/revoke-others': { methods: { POST: rule(OWNER, 'system', SWITCH_GUARD) } },
  // D116 WP-S: a user's detachable sessions. The handler (lib/sessionsApi.ts) lets in only the user's own login or
  // the user's own System Terminal (its owner), and S1: only the owner lists (`?all=1`) or ends another user's.
  '/api/sessions': {
    methods: on(['GET', 'HEAD'], rule(['own-instance', 'owner'], 'session', { memberPermissions: [], ...why(
      'D116 WP-S: your own detachable sessions (aura session ls), from your login or your own System Terminal; the owner may list every user\'s (S1). Any other instance is refused in the handler.') })),
  },
  '/api/sessions/[sessionId]': {
    methods: { DELETE: rule(['own-instance', 'owner'], 'session', { memberPermissions: [], ...why(
      'D116 WP-S: end one of your detachable sessions (aura session end); the owner ends anyone\'s (S1). Another user\'s session answers 404 like a missing one. Any other instance is refused in the handler.') }) },
  },
  // D116 §2.3/§2.4/§3 (J1–J7): the approval of one root jump. D124 future permission id `session.root.open`
  // (Alpha: the owner, fresh; decided in ownerAction, lib/rootSessions.ts).
  '/api/sessions/root': {
    methods: { POST: ownerManages('A single-use grant for one root jump (`aura jump <target> --root [--root-home]`, `aura jump -m`; D124 future permission session.root.open): refused before anything is asked unless the target\'s runtime can run it (ARI sessions.identity.root and its prerequisites); approved with the password (fresh), bound to target, HOME, runtime configuration and a pre-made session id; never the Docker socket. Audited root.granted.') },
  },
  '/api/auth/whoami': {
    methods: { GET: rule(['own-instance', 'app-permission', 'owner'], 'session', { memberPermissions: [], ...why(
      'Reflects only the caller: any verified one, API keys and members too. An anonymous caller gets 401 in enforce, which `aura whoami` reports as rejected.') }) },
  },

  // D46: who the caller acts for. Reflects only the caller, like whoami, but
  // on target `system` so the owner reads it through Settings too (D45).
  '/api/user/me': {
    methods: { GET: rule(['own-instance', 'app-permission', 'owner'], 'system', why(
      'Any verified caller: its own user and the profile fields it may read (the registry filters per app). Anonymous callers get 401.')) },
  },
  '/api/user/me/permissions': {
    methods: { GET: rule(['own-instance', 'app-permission', 'owner'], 'system', why(
      'D48 `osClient.permissions`: any verified caller asks which permissions its own app holds; reflects only the caller.')) },
  },
  '/api/user/me/profile': {
    methods: { PATCH: rule(OWNER, 'system', why(
      'The user changes their own profile: the desktop login or Settings (D45). The handler refuses every app and agent.')) },
  },

  // Static candidates for the login page; everything else in `os` stays owner.
  '/api/os/theme.css': staticAsset,
  '/api/os/icons.svg': staticAsset,
  '/api/os/icons/[name].svg': staticAsset,

  // Reached only through the App Host gateway, which names the instance.
  '/api/os/app-runtime.js': { methods: on(['GET'], rule(['own-instance'], 'system')) },

  '/api/os/about': {
    methods: {
      GET: rule(OWNER, 'system', why(
        'Discloses host, git and session details: the owner (the About dialog, Settings through D45). SelfUpdater\'s health probe uses the public /api/auth/status.')),
    },
  },
  '/api/os/context': {
    methods: {
      GET: rule(OWNER, 'system', CONTEXT_Q31),
      // Writes need a fresh owner approval (5.10), which the handler consumes.
      ...on(['POST', 'PUT'], rule(OWNER, 'system', { freshAuth: true, ...CONTEXT_Q31 })),
    },
  },
  '/api/os/context/[key]': {
    methods: {
      // D48 `osClient.context.get`: the app's own server, by its instance
      // token, and only the keys its manifest declares (the handler checks).
      GET: rule(['own-instance'], 'system', { credentials: ['instance-token'], ...why(
        'An app instance reads a Context key its manifest declares in context[], with its own instance token (lib/appContract.ts). Never a page, never the owner: the Context API discloses no secret otherwise. Phase 5 swaps the backend for per-app granted Context.') }),
      DELETE: rule(OWNER, 'system', { freshAuth: true, ...decide(5, 'Holds secrets and is never public. Settle with the Q31 migration of /api/os/context.') }),
    },
  },
  '/api/os/volumes': { methods: on(['GET', 'POST'], rule(OWNER, 'system', SYSTEM_APP_CALLER)) },
  '/api/os/volumes/[name]': { methods: { DELETE: rule(OWNER, 'system', SYSTEM_APP_CALLER) } },
  // The non-secret theme catalogue, read by the SDK's listThemes().
  '/api/os/themes': { methods: { GET: rule(INSTANCE, 'system') } },
  '/api/os/layouts': { methods: { GET: rule(OWNER, 'system', { ...SYSTEM_APP_CALLER, ...DELEGABLE }) } },
  '/api/os/keymap': { methods: { GET: rule(OWNER, 'system', SYSTEM_APP_CALLER) } },
  // D164: the readable system name, a label that grants and addresses nothing.
  '/api/os/system-name': { methods: on(['GET', 'POST', 'PUT', 'DELETE'], rule(OWNER, 'system', SYSTEM_APP_CALLER)) },
  '/api/os/ui/command': {
    methods: { POST: rule(OWNER, 'system', { ...DELEGABLE, ...why('Drives the browser UI: the owner, and agents through a trusted owner agent (the Terminal, the shell MCP, D29). Other apps none. D112: a provider acting for an app under an interface grant runs only the delegable actions, never on a protected app\'s window (the route, the broker\'s constraint and the desktop\'s needView); it sees protected windows\' names and titles, marked protected (discovery is not authorization).') }) },
  },
  '/api/os/lock': { methods: { POST: rule(OWNER, 'system', { ...SYSTEM_APP_CALLER, ...DELEGABLE }) } },
  '/api/os/unlock': {
    methods: { POST: rule(OWNER, 'system', why('The signed-in owner unlocks a screen; unlocking is not authentication, so the login is what counts.')) },
  },
  '/api/os/clients': {
    methods: { POST: rule(OWNER, 'client-session', why(
      'The signed-in owner\'s desktop tab. The login and setup pages need none (AuthLayout has no ClientSession), and the desktop renders only for the signed-in owner (D6), so no tab registers before login.')) },
  },
  '/api/os/clients/[sid]/[action]': { methods: { POST: rule(OWNER, 'client-session') } },

  // Owner approvals (5.10). The group baseline is the owner's own desktop
  // (target `session`, which no app reaches for the owner). The handlers do
  // the rest: a requester polls only its own request, only the owner's shell
  // document (or the host operator's code) decides, the requester consumes.
  '/api/approvals': {
    methods: {
      GET: rule(OWNER, 'session', SWITCH_GUARD),
      POST: rule(APP_PERMISSION, 'app', { permissions: ['user.confirm'], ...SWITCH_GUARD }),
    },
  },
  '/api/approvals/[id]': { methods: { GET: rule(INSTANCE, 'system', SWITCH_GUARD) } },
  '/api/approvals/[id]/[decision]': { methods: { POST: rule(INSTANCE, 'session', SWITCH_GUARD) } },
  '/api/approvals/blocked/[appId]': { methods: { DELETE: rule(OWNER, 'session', SWITCH_GUARD) } },

  // Credentials (D56, lib/credentials.ts). Asking needs the declared
  // permission; collecting is the requester's own approval; the value goes
  // only to the consuming app's server by its token, and only with the
  // owner's `credential.read:<NAME>` grant, which the handler checks.
  '/api/credentials/requests': {
    methods: { POST: rule(APP_PERMISSION, 'app', { permissions: ['credentials.request'] }) },
  },
  '/api/credentials/requests/[id]': { methods: { POST: rule(INSTANCE, 'system') } },
  '/api/credentials/[handle]': {
    methods: {
      GET: rule(['own-instance'], 'system', { credentials: ['instance-token'], ...why(
        'The consuming app\'s own server reads a credential it holds a handle to, with its instance token and the owner\'s credential.read:<NAME> grant for its user (lib/credentials.ts). Never a page, never another user\'s handle.') }),
    },
  },
  // Phase 5 stream I: the read-only identity and home reports (moved from `reserved`).
  '/api/admin/identity/ownership-report': { methods: { GET: ownerManages('The dry-run ownership report (P5-2, D70): paths, owners and counts; read-only, an owner view.') } },
  '/api/admin/identity/check': { methods: { GET: ownerManages('The identity registry and account invariants (D70, D83), by id only: an owner view.') } },
  // Phase 5 stream A (P5-3): the privilege review and the per-installation runAs flip.
  '/api/admin/identity/privilege-review': { methods: { GET: ownerManages('The app privilege review (P5-3): runAs, app identities and elevated needs; read-only, an owner view.') } },
  // Stream J.6 (P5-4, D55): the root tab's single-use grant (fresh approval), the open tabs, End.
  // D116 D-2 A: `aura master` (alias `aura root`): HOME /root on the master operator home, no Private Home.
  // D124: future permission id `system.master-session.open` (Alpha: the owner, fresh; the grant decides here, in ownerAction).
  '/api/admin/root': {
    methods: {
      GET: ownerManages('The open root tabs (`aura root`): never persisted; an owner view.'),
      POST: ownerManages('A single-use grant for a master root session (`aura master`, alias `aura root`; D124 future permission system.master-session.open) in the owner\'s own System Terminal: HOME /root on the master operator home, no Private Home; approved with the password (fresh); refused while the `aura-root` switch is disabled. Audited root.granted.'),
      DELETE: ownerManages('Ends the root tabs of an instance (End): the session hangs up, the socket goes with its namespace.'),
    },
  },
  // D116 M2: the owner's user-id migration (`aura admin user-id`). D124 future permission ids
  // system.user-id.migrate|rollback|finalize (Alpha: the owner, fresh; decided in ownerAction).
  '/api/admin/identity/user-id': { methods: { GET: ownerManages('The read-only dry-run report of the owner\'s user-id migration (default -> UUIDv7): key families, storage, blockers, digest; the armed run and journals (step states only). An owner view.') } },
  '/api/admin/identity/user-id/migrate': {
    methods: { POST: ownerManages('Arms the reviewed user-id migration report (its digest) and runs it in a soft restart: every app stops, every session is signed out (D124 future permission system.user-id.migrate; the owner, fresh). Journaled, audited.') },
  },
  '/api/admin/identity/user-id/rollback': {
    methods: { POST: ownerManages('The exact rollback of an unfinalized user-id migration journal, in a soft restart (D124 future permission system.user-id.rollback; the owner, fresh). Audited.') },
  },
  '/api/admin/identity/user-id/finalize': {
    methods: {
      GET: ownerManages('The finalization report of a user-id migration journal (read-only checks): an owner view.'),
      POST: ownerManages('`aura admin user-id finalize`: deletes the parked old keys once every check holds; ends the rollback window (D124 future permission system.user-id.finalize; the owner, fresh; never automatic). Audited.'),
    },
  },
  '/api/admin/apps/run-as': {
    methods: { POST: ownerManages('Flips how an installation\'s processes run (app identity or root): the owner decides with the password (fresh).') },
  },
  '/api/admin/apps/execution-seal': {
    methods: {
      GET: { ...ownerManages('D117 R4: the read-only seal report of every installation (sealed, unsealed, tampered/replayed/unreadable), the declared identity of built-in apps and identity-transition-required, and which starts are refused; an owner view.'), permission: 'app.execution-seal.report' },
    },
  },
  '/api/admin/apps/type-review': {
    methods: {
      POST: { ...ownerManages('D117.8: an installation\'s type-review setting (on|off): the owner decides with the password (fresh); the System Terminal and its agents only ask. Audited app.type-review-changed.'), permission: 'app.type-review.set' },
    },
  },
  '/api/admin/homes/plan': { methods: { GET: ownerManages('The Home Resolver in report mode: each instance\'s home today against the Phase 5 target; an owner view.') } },
  '/api/admin/homes/import-report': { methods: { GET: ownerManages('The home import report (Q15): which dot-dirs each app may want; paths and sizes only, an owner view.') } },
  // Phase 5 stream H: the home operations. Every change is the owner's at `fresh` (lib/homesAdmin.ts).
  '/api/admin/identity/ownership-apply': {
    methods: { POST: ownerManages('Applies the reviewed dry-run ownership report (P5-2, D70) for its digest, journaled: the owner decides with the password (fresh).') },
  },
  '/api/admin/identity/ownership-revert': {
    methods: { POST: ownerManages('Stream T, the 5-main deploy\'s recovery: restores one ownership-apply journal exactly (previous owner and mode); the owner decides with the password (fresh).') },
  },
  '/api/admin/homes/import': {
    methods: { POST: ownerManages('Copies named paths from the owner\'s Private Home into an App Home (Q15): a dry run is an owner view, the copy the owner\'s decision (fresh).') },
  },
  '/api/admin/homes/reset': {
    methods: { POST: ownerManages('Resets an App Home (D65): the owner decides with the password (fresh).') },
  },
  // Stream I.2 part 2 (D82): member accounts, host only.
  '/api/admin/users': {
    methods: {
      GET: HOST_OPERATOR_ONLY('`aura admin user ls`: id, username, role, status, uid, created; never a hash.'),
      POST: HOST_OPERATOR_ONLY('`aura admin user add`: a member account without a password; the CLI prints its one-time enrolment code.'),
    },
  },
  '/api/admin/users/[id]': {
    methods: { POST: HOST_OPERATOR_ONLY('`aura admin user disable|enable`: status, sign-out everywhere, the user\'s Terminals and jump sessions end; nothing is deleted.') },
  },
  '/api/admin/users/[id]/grants': {
    methods: { POST: HOST_OPERATOR_ONLY('`aura admin user grant|revoke <user> use|jump <app>`: a member\'s app.use / app.jump grant, audited.') },
  },
  '/api/admin/credentials': { methods: { GET: ownerManages('The owner\'s personal vault (D56): names, consumers, last use; never a value.') } },
  '/api/admin/credentials/[name]': { methods: { DELETE: ownerManages('Revoking a secret or one app\'s access to it (D56), through the owner\'s approval.') } },

  // Instances: the URL names the target, so the check is on that instance.
  // `targetPermissions` here were the routes' own hasPermission checks: every mode.
  '/api/instances/[instanceId]/ports': {
    methods: { POST: rule(INSTANCE, 'instance', { targetPermissions: ['apps.port'], guard: 'target-permissions' }) },
    variants: [
      {
        id: 'into',
        methods: ['POST'],
        match: { on: 'body', field: 'kind', equals: 'into', read: true },
        rule: rule(INSTANCE, 'instance-pair', {
          targetPermissions: ['apps.port'],
          guard: 'target-permissions',
          ...why('The target instance itself or the owner, and the target app holds apps.port. The source app\'s consent is a Zero Trust grant (Phase 5).'),
        }),
      },
      {
        id: 'host',
        methods: ['POST'],
        match: { on: 'body', field: 'kind', equals: 'host', read: true },
        rule: rule(OWNER, 'instance', {
          targetPermissions: ['apps.port'],
          guard: 'target-permissions',
          ...why('Publishing on the host (bindAddr may be 0.0.0.0) is the owner\'s call: `aura port expose` from the trusted Terminal.'),
        }),
      },
    ],
  },
  '/api/instances/[instanceId]/ports/[portId]': {
    methods: { DELETE: rule(INSTANCE, 'instance', { targetPermissions: ['apps.port'], guard: 'target-permissions' }) },
  },
  '/api/instances/[instanceId]/mounts': {
    methods: { POST: rule(INSTANCE, 'instance-pair', { targetPermissions: ['apps.mount'], guard: 'target-permissions' }) },
    variants: [{
      id: 'read-write',
      methods: ['POST'],
      match: { on: 'body', field: 'mode', equals: 'rw', read: true },
      rule: rule(OWNER, 'instance-pair', {
        targetPermissions: ['apps.mount'],
        guard: 'target-permissions',
        ...why('Q30: write access to another app\'s files is the owner\'s call (`aura mount add --wr` from the trusted Terminal); an app asking for it gets an approval once stream B\'s flow covers mounts.'),
      }),
    }, {
      id: 'workspace',
      methods: ['POST'],
      match: { on: 'body', field: 'kind', equals: 'workspace', read: true },
      rule: rule(INSTANCE, 'app', {
        systemApp: TERMINAL_APP_ID, guard: 'rule',
        ...why('D60 `aura mount workspace`: the System Terminal mounts the AuraOS checkout into itself, in Developer Mode only, with the owner\'s click. The route refuses every other caller and target.'),
      }),
    }],
  },
  // Track P: the source view and patch workspace land in the calling instance
  // only (its own token, or the owner), like `aura mount`.
  '/api/instances/[instanceId]/app-source': {
    methods: on(['GET', 'POST'], rule(INSTANCE, 'instance', {
      targetPermissions: ['apps.mount'], guard: 'target-permissions',
      ...why('Track P: an agent finds an app\'s source. Read-only for a closed install; writable only for an open one and only in the owner\'s Terminal (the handler).'),
    })),
  },
  '/api/instances/[instanceId]/app-workspace/clean': {
    methods: { POST: rule(INSTANCE, 'instance', {
      targetPermissions: ['apps.mount'], guard: 'target-permissions',
      ...why('Track P: deletes the caller\'s own old patch workspaces of one app (never the one bound in the caller); the owner or the instance itself.'),
    }) },
  },
  '/api/instances/[instanceId]/mounts/[mountId]': {
    methods: { DELETE: rule(INSTANCE, 'instance', { targetPermissions: ['apps.mount'], guard: 'target-permissions' }) },
  },
  // Phase 5 streams X and J: `aura exec` and `aura logs` through the shell (the
  // WS session is the `exec-bridge` surface). `guard: 'rule'`: refused in every
  // mode, since exec enters the running app environment.
  '/api/instances/[instanceId]/exec': {
    methods: { POST: rule(INSTANCE, 'instance', { guard: 'rule', ...why(
      'The owner (the CLI through the trusted Terminal, D29, or the host operator) or the instance itself by its own token. A non-interactive session in the running app environment (J, D74): `home` private|ephemeral as the user, app as the app identity (the instance itself: app only); `sidecar` in the body is the owner\'s only (the handler). Audited as instance.exec.') }) },
  },
  '/api/instances/[instanceId]/runtime': {
    methods: { GET: rule(INSTANCE, 'instance', { guard: 'rule', ...why(
      'The owner or the instance itself: where it runs (its runtime, the source of that choice, the runtime\'s features), for `aura info` (5b, D100 §7). Nothing secret.') }) },
  },
  '/api/instances/[instanceId]/logs': {
    methods: { GET: rule(INSTANCE, 'instance', { guard: 'rule', ...why(
      'The owner or the instance itself: the app\'s own output (engine log, or the PRoot ring). `sidecar` is the owner\'s only (the handler). Audited as instance.logs.') }) },
  },
  '/api/instances/[instanceId]/sidecars': {
    methods: {
      GET: rule(INSTANCE, 'instance', SIDECAR_READ),
      POST: sidecar(['sidecars.spawn']),
    },
    variants: [
      { id: 'managed-view', methods: ['GET'], match: { on: 'query', name: 'view', equals: 'managed' }, rule: sidecar(['sidecars.spawn']) },
      { id: 'with-tools', methods: ['POST'], match: { on: 'body', field: 'tools', read: true }, rule: sidecar(['sidecars.spawn', 'sidecars.tools']) },
    ],
  },
  '/api/instances/[instanceId]/sidecars/[name]': {
    methods: on(['GET', 'DELETE'], sidecar(['sidecars.spawn'])),
  },
  '/api/instances/[instanceId]/sidecars/[name]/exec': {
    methods: { POST: sidecar(['sidecars.spawn']) },
  },
  '/api/instances/[instanceId]/sidecars/[name]/logs': {
    methods: { GET: sidecar(['sidecars.spawn']) },
  },
  '/api/instances/[instanceId]/sidecars/[name]/mounts': {
    methods: {
      GET: sidecar(['sidecars.spawn']),
      POST: sidecar(['sidecars.mounts', 'apps.mount']),
    },
  },
  '/api/instances/[instanceId]/sidecars/[name]/mounts/[mountId]': {
    methods: { DELETE: sidecar(['sidecars.mounts', 'apps.mount']) },
  },
  '/api/instances/[instanceId]/sidecars/[name]/tools': {
    methods: {
      GET: rule(INSTANCE, 'sidecar', SIDECAR_READ),
      POST: sidecar(['sidecars.tools']),
      DELETE: sidecar(['sidecars.tools']),
    },
  },

  // Flights (owner, 2026-12-23): a window becomes a flight, or a flight opens, only for an app holding
  // shell.flight (requested AND granted by the owner), whoever asks: the app itself or the owner's
  // take-off button. Every mode, like AppManager's own check. The other transitions act on a flight that exists.
  '/api/instances/[instanceId]/activities': {
    variants: [{
      id: 'flight',
      methods: ['POST'],
      match: { on: 'body', field: 'presentation', equals: 'flight', read: true },
      rule: rule(INSTANCE, 'instance', {
        targetPermissions: ['shell.flight'],
        guard: 'target-permissions',
        ...why('The instance itself or the owner, and the app holds shell.flight (the owner\'s grant; was the unenforced system.overlay).'),
      }),
    }],
  },
  '/api/activities/[activityId]/flight/[action]': {
    variants: [{
      id: 'takeoff',
      methods: ['POST'],
      match: { on: 'param', name: 'action', equals: 'takeoff' },
      rule: rule(INSTANCE, 'activity', {
        targetPermissions: ['shell.flight'],
        guard: 'target-permissions',
        ...why('The window\'s own instance or the owner, and the window\'s app holds shell.flight (the owner\'s grant).'),
      }),
    }],
  },

  // D112: closing a window may be done for an app under an interface grant (never a protected app's: decide.ts).
  '/api/activities/[activityId]/close': {
    methods: { POST: rule(INSTANCE, 'activity', { ...DELEGABLE, ...why(
      'The window\'s own instance, or the owner (the group baseline). D112: a provider acting for an app under an interface grant closes a window that is not a protected app\'s, by the kernel\'s own activity record.') }) },
  },

  // Apps.
  '/api/apps': {
    methods: {
      GET: rule(OWNER, 'app', { ...DELEGABLE, ...why(
        'The owner (the CLI through the trusted Terminal). The WS proxy\'s and App Host router\'s loopback lookups carry the internal label (observer.ts INTERNAL_CALLS), which the gate lets through as the shell. D112: a provider acting for an app under an interface grant gets the list without the shell\'s wiring, protected apps\' instances and windows marked protected (names and titles visible).') }),
    },
  },
  '/api/apps/[id]/instances': {
    methods: { GET: rule(OWNER, 'app') },
    variants: [{
      // D29: TerminalX finds the Terminal instances whose sessions the owner let it list.
      // D69: a Terminal instance finds its user's others (the session router); the route lists the caller's user's only.
      id: 'terminal-instances',
      methods: ['GET'],
      match: { on: 'param', name: 'id', equals: TERMINAL_APP_ID },
      rule: rule(['own-instance', 'app-permission', 'owner'], 'app', { permissions: ['terminal.sessions.list'] }),
    }],
  },
  // M2: in every mode, since the route gives a caller with no app identity the whole stream.
  '/api/apps/events': {
    methods: {
      GET: rule(INSTANCE, 'system', { guard: 'rule', ...why(
        'The owner gets the whole stream; an app instance its own per-caller view (lib/access/gatewayEvents.ts), on the gateway and off it.') }),
    },
  },

  // OPEN_TERMINAL `background` and `sessionId` need the embed grants, and no
  // app names a system app or owner UI as the target: the route decides those
  // on the parsed intent (start.ts, server/terminal-embed.mjs,
  // lib/intentTarget.ts).
  // M2: in every mode, since the route checks an explicit target only for a verified app.
  '/api/intents/start': {
    methods: {
      POST: rule(INSTANCE, 'system', { guard: 'rule', ...why(
        'The owner and any verified app instance: apps open each other through intents (TerminalX\'s OPEN_TERMINAL embed, D25; Webviewer\'s VIEW of an App Host address, lib/appHostIntent.ts). An owner grant for a trusted terminal (D24) is Phase 5.') }),
    },
    variants: [{
      // Types a line and presses Enter as the owner (5.16). Matched on any
      // action: the extra is refused however the intent names its target.
      // In every mode (the route refuses it too), so the gate reads the body
      // and the report counts the rule the gate settled, not both.
      id: 'terminal-command',
      methods: ['POST'],
      match: { on: 'body', field: 'extras.command', read: true },
      rule: rule(INSTANCE, 'app', { systemApp: TERMINAL_APP_ID, guard: 'rule' }),
    }],
  },

  '/api/scopes': { methods: { GET: rule(OWNER, 'system', SYSTEM_APP_CALLER) } },

  // Each route also checks the one session against its own grant (server/terminal-embed.mjs).
  '/api/terminal/embed': {
    methods: { POST: rule(APP_PERMISSION, 'app', { permissions: ['terminal.embed'] }) },
  },
  // The owner, from the Shell's own dialog (the route checks the exact Origin and owner session).
  '/api/terminal/share': { methods: { POST: rule(OWNER, 'system') } },
  // The System Terminal reports an ended session; the route checks it is the session's own instance.
  '/api/terminal/sessions/ended': {
    methods: { POST: rule(INSTANCE, 'app', { systemApp: TERMINAL_APP_ID }) },
  },
  // Programmatic screen access (5.16): both grants; derived facts only (lib/terminalScreen.ts).
  // New in Phase 3, so held to its rule in every mode (L1).
  '/api/terminal/sessions/screen': {
    methods: { GET: rule(APP_PERMISSION, 'app', { permissions: ['terminal.sessions.list', 'terminal.screen.read'], guard: 'rule' }) },
  },
  // Programmatic input (5.16): both grants; forwarded to the Terminal, audited (lib/terminalInput.ts).
  // New, so held to its rule in every mode.
  '/api/terminal/sessions/input': {
    methods: { POST: rule(APP_PERMISSION, 'app', { permissions: ['terminal.sessions.list', 'terminal.sessions.input'], guard: 'rule' }) },
  },
  // The Terminal filesystem API (D115), its one gate: the list grant here; the route checks the op's own
  // terminal.fs.* grants (core fsPermissionsFor), D69, the session, the context and, for every destructive
  // op, the owner's terminal.fs.change approval (lib/terminalFs.ts). New, so held to its rule in every mode.
  '/api/terminal/sessions/fs': {
    methods: { POST: rule(APP_PERMISSION, 'app', { permissions: ['terminal.sessions.list'], guard: 'rule' }) },
  },
  // The sessions' events (an opaque relay from programs in them, lib/terminalEvents.ts).
  // New in Phase 3, so held to its rule in every mode (`guard: 'rule'`).
  '/api/terminal/sessions/events': { methods: { GET: TERMINAL_EVENTS } },
  // M2: in every mode, since the route lists and closes any session for a caller with no app identity.
  '/api/terminal/sessions': {
    methods: {
      GET: rule(APP_PERMISSION, 'app', { permissions: ['terminal.sessions.list'], guard: 'rule' }),
      DELETE: rule(APP_PERMISSION, 'app', { permissions: ['terminal.embed'], guard: 'rule' }),
    },
  },

  // Installing code (D31): the owner (through Nexus), or a Terminal agent or
  // the CLI in the System Terminal, which asks and waits. The handler installs
  // only with the owner's approval of the exact artifact, scope and
  // permissions, consumed once (lib/approvals/nexus.ts).
  '/api/nexus/install': { methods: { POST: TERMINAL_ASKS } },
  // RP35-P1 (owner 2026-12-21): the store catalog. The owner (the desktop, Nexus through D45, the CLI through
  // the trusted Terminal) reads all of it; the Nexus app's own system copy, by its own instance token (its page
  // rendered without the owner's SSR claim), reads the general catalog only: the handler answers it the
  // `catalog` view (public sources, no install state, no source error; lib/nexusCatalogView.ts). Forcing every
  // source to re-fetch (`?refresh=1`) is the owner's. Held to its rule in every mode; the handler repeats it.
  '/api/nexus': {
    methods: {
      GET: rule(INSTANCE, 'app', { systemApp: NEXUS_APP_ID, guard: 'rule', ...why(
        'The owner reads the whole catalog with install states; the Nexus system copy by its own instance token reads the general catalog only (a scoped service read, never the owner). Every other app is refused, in every mode.') }),
    },
    variants: [{ id: 'refresh', methods: ['GET'], match: { on: 'query', name: 'refresh', equals: '1' }, rule: rule(OWNER, 'system', { guard: 'rule', ...why('Forcing every store source to re-fetch is the owner\'s action.') }) }],
  },
  // Track P: installing a patched tree and opening an app's source are the
  // owner's decision (D9); the System Terminal asks for each.
  '/api/apps/[id]/activate': { methods: { POST: TERMINAL_ASKS } },
  // I.2 (D82): a member starts (or gets) its own instance of an app it holds app.use for.
  '/api/apps/[id]/start': {
    methods: { POST: rule(OWNER, 'app', { memberPermissions: MEMBER_USES_APP, ...DELEGABLE, ...why(
      'The owner (the desktop, the CLI through the trusted Terminal, D29); a member only with app.use:<installationId> of that app, for an instance of its own (the route starts it for the verified user; D82).') }) },
  },
  // Track P: a preview runs the caller's own workspace as a separate instance
  // (nothing installed, no approval); the owner or the System Terminal.
  '/api/apps/[id]/preview': { methods: { POST: TERMINAL_ASKS, DELETE: TERMINAL_ASKS } },
  '/api/apps/[id]/source-mode': { methods: { POST: TERMINAL_ASKS } },
  '/api/nexus/update/[id]': { methods: { POST: TERMINAL_ASKS } },

  // D108 app setup (setup/contracts.ts; lib/setup). Reads: the owner (the
  // desktop wizard, Settings through D45, the CLI through the trusted
  // Terminal). Changes: the owner or the System Terminal, which asks: a
  // privilege-adding apply creates the owner's `app.setup.apply` approval
  // (D102, never bypassable, an agent gets 202/on hold); a plain-value change
  // needs none. Every other app is refused, in every mode.
  '/api/apps/[id]/setup': { methods: { GET: SETUP_READ } },
  '/api/apps/[id]/setup/profiles': { methods: { GET: SETUP_READ } },
  '/api/apps/[id]/setup/plan': { methods: { GET: SETUP_READ, POST: SETUP_READ } },
  '/api/apps/[id]/setup/values': { methods: { GET: SETUP_READ, PUT: SETUP_CHANGE } },
  '/api/apps/[id]/setup/apply': { methods: { POST: SETUP_CHANGE } },
  '/api/apps/[id]/setup/resume': { methods: { POST: SETUP_CHANGE } },
  '/api/apps/[id]/setup/repair': { methods: { POST: SETUP_CHANGE } },
  '/api/apps/[id]/setup/reconfigure': { methods: { POST: SETUP_CHANGE } },
  // The owner's secret hand-off (D56): the handles this app holds (no value), and `ask`, which creates the
  // owner's credential.store request for one secret field (the value is typed into the shell's dialog only).
  '/api/apps/[id]/setup/secrets': { methods: { GET: SETUP_READ } },
  '/api/apps/[id]/setup/secrets/[field]': { methods: { POST: SETUP_CHANGE } },
  // D108 P8: the change plan (read-only), the last applied configuration and its restore (decision 13),
  // and the acting user's own Private Home grants and their revocation (lib/setup/api.ts).
  '/api/apps/[id]/setup/change': { methods: { POST: SETUP_READ } },
  '/api/apps/[id]/setup/restore': { methods: { GET: SETUP_READ, POST: SETUP_CHANGE } },
  '/api/apps/[id]/setup/home-private': { methods: { GET: SETUP_READ, DELETE: SETUP_CHANGE } },
  // D108 value delivery: the app's own server reads its own effective setup
  // values by its instance token (SDK osClient.setup.config()); never a page,
  // never another installation's or user's values; secrets as handles only.
  '/api/setup/self': {
    methods: {
      GET: rule(['own-instance'], 'system', { credentials: ['instance-token'], guard: 'rule', ...why(
        'The calling app instance reads its own installation\'s effective setup values (D108 P4) with its instance token; secrets arrive as D56 handles, read with credentials.get.') }),
    },
  },

  '/api/nexus/assets/[source]/[appId]/[digest]': {
    methods: {
      GET: rule(OWNER, 'system', decide(2, 'Loaded by <img>, which sends no bearer token. Needs a cookie or App Host handoff for the owner.')),
    },
  },

  // Notifications: what a caller sees depends on who it is (see the routes).
  '/api/notifications': {
    methods: {
      GET: notificationRead,
      POST: rule(APP_PERMISSION, 'notification', { permissions: ['system.notifications'] }),
      DELETE: notificationUserOp,
    },
  },
  '/api/notifications/[id]': {
    methods: { GET: notificationRead, PATCH: notificationUserOp, DELETE: notificationUserOp },
  },
  '/api/notifications/[id]/[action]': { methods: { POST: notificationUserOp } },
  '/api/notifications/history': { methods: { DELETE: notificationUserOp } },
  '/api/notifications/stream': { methods: { GET: notificationRead } },

  // App overlays (owner, 2026-12-23; lib/overlays/service.ts). The owner of an overlay is the verified instance;
  // the handlers answer another app's overlay with 404. The desktop (the owner) reads what it draws, dismisses
  // any overlay and reports interactions; an app never reports interactions with its own overlay.
  '/api/overlays': { methods: on(['GET', 'POST', 'DELETE'], OVERLAY_ACCESS) },
  '/api/overlays/[id]': { methods: on(['GET', 'PATCH', 'DELETE'], OVERLAY_ACCESS) },
  '/api/overlays/[id]/interact': {
    methods: { POST: rule(OWNER, 'system', { guard: 'rule', ...why('The desktop that draws the overlay reports what the user did; the app only reads it.') }) },
  },
  '/api/overlays/stream': { methods: { GET: OVERLAY_ACCESS } },

  // Interfaces: identity is self-asserted today (see lib/access/identify.ts).
  '/api/interfaces': {
    methods: {
      GET: rule(VERIFIED, 'interface', {
        ...why('The registry lists what apps declare: the owner and any verified app (the documented Terminal tour sends `Authorization: Bearer $AURA_INSTANCE_TOKEN`; D89 B6: no address caller). Anonymous no longer.'),
      }),
      POST: rule(['own-instance'], 'interface', { guard: 'rule', ...why('Registers for the calling instance itself, verified (was a self-asserted hint, every mode).') }),
    },
  },
  '/api/interfaces/[name]': {
    methods: { DELETE: rule(['own-instance'], 'interface', { guard: 'rule', ...why('Unregisters the calling instance\'s own entry, verified (was a self-asserted hint, every mode).') }) },
  },
  '/api/interfaces/custom': { methods: { POST: customInterfaceWrite } },
  '/api/interfaces/custom/[name]': { methods: { PUT: customInterfaceWrite, DELETE: customInterfaceWrite } },
  // D112 interface grants (lib/interfaceGrants.ts; added by WP4). The consumer app asks, collects and reads its own
  // grant from its own instance (server token, or its page through the gateway), never a sidecar; the System Terminal's
  // CLI names the consumer with `for`. The handler checks all of it; the owner approves in the shell's dialog.
  '/api/interfaces/grants': {
    methods: {
      GET: rule(INSTANCE, 'system', { credentials: ['instance-token', 'gateway'], ...why('The calling app\'s own interface grant (D112): state, tools, expiry; another app only for the owner\'s System Terminal CLI (`for`).') }),
      DELETE: rule(INSTANCE, 'system', { credentials: ['instance-token', 'gateway'], ...why('The calling app releases its OWN interface grant (owner 2026-12-02 SMG track 2 decision 2): the subject is the verified caller, never a parameter (`for` refused); idempotent; audited; open sessions on it end like an owner revoke. Only ever removes.') }),
    },
  },
  '/api/interfaces/grants/requests': {
    methods: { POST: rule(INSTANCE, 'system', { credentials: ['instance-token', 'gateway'], ...why('An app asks the owner for one interface of another app (D112): a fresh `interface.grant` approval; it must declare it in consumes[]. Never a sidecar; never a token in the answer.') }) },
  },
  '/api/interfaces/grants/requests/[id]': {
    methods: { POST: rule(INSTANCE, 'system', { credentials: ['instance-token', 'gateway'], ...why('The requester collects its own approved interface grant (D112): tools and expiry, never a token.') }) },
  },

  // Catch-alls: `ALL` handlers, so every method is listed.
  '/api/kv/[...path]': {
    // The route's own checks applied to app callers (an app named by its
    // Referer, which no longer counts): `guard: 'app-callers'`, every mode.
    methods: on(ROUTE_METHODS, rule([], 'kv-entry', { guard: 'app-callers' })),
    variants: [
      {
        id: 'os-read',
        methods: ['GET', 'HEAD'],
        match: { on: 'namespace', namespace: 'os' },
        rule: rule(INSTANCE, 'kv-entry', { ...DELEGABLE, ...why(
          'The owner and any app instance (theme, keymap, workspaces). Secrets live under /api/os/context, never here; the os event view is a key allowlist (gatewayEvents.ts).') }),
      },
      {
        id: 'os-write',
        methods: ['POST', 'PUT', 'DELETE'],
        match: { on: 'namespace', namespace: 'os' },
        rule: rule(APP_PERMISSION, 'kv-entry', {
          permissions: ['system.kv.os.<topic>.write'],
          guard: 'app-callers',
          ...why('The owner (also through Settings, D45, and the trusted owner agents, D29), or an app holding system.kv.os.<topic>.write. A caller without a credential is no longer `system` in enforce.'),
        }),
      },
      // D46: per-user app storage (and `?shared=1`), enforced by the app's own
      // manifest declaration (Phase 3a's model: declared, not auto-granted, in enforce).
      {
        id: 'app-read',
        methods: ['GET', 'HEAD'],
        match: { on: 'namespace', namespace: 'app' },
        rule: rule(INSTANCE, 'app', { guard: 'app-callers', targetPermissions: ['storage.read'], ...STORAGE_ACCESS }),
      },
      {
        id: 'app-write',
        methods: ['POST', 'PUT', 'DELETE'],
        match: { on: 'namespace', namespace: 'app' },
        rule: rule(INSTANCE, 'app', { guard: 'app-callers', targetPermissions: ['storage.write'], ...STORAGE_ACCESS }),
      },
    ],
  },
  '/api/data/[authority]/[...path]': {
    methods: {
      ...on(['GET', 'HEAD'], dataRead),
      ...on(['POST', 'PUT', 'PATCH', 'DELETE'], dataWrite),
      ...on(['OPTIONS', 'OTHER'], rule([], 'data-provider', why(
        'Denied: no provider needs them (none in the access reports), and the handler would forward them under the write permission.'))),
    },
  },
  '/api/proxy/[id]/[...path]': {
    methods: on(ROUTE_METHODS, rule(VERIFIED, 'proxy-upstream', { credentials: PROXY_CREDENTIALS, memberPermissions: MEMBER_USES_APP, ...PROXY_ACCESS })),
  },
};

// ── reserved: routes declared ahead of their stream, denied until it implements them ────
// (Phase 5 Stage 1: each stream moved its row into `routes`; Phase 6 U moved the release rows.)

const reserved: RouteAccessManifest['reserved'] = {};

export const ROUTE_ACCESS_MANIFEST: RouteAccessManifest = {
  groups,
  routes,
  reserved,
  nonRoutes: {},
};
