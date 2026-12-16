/**
 * The security options registry (D64): every security switch of AuraOS,
 * declared once, with its default, where its value comes from and what a
 * change needs. Settings, the API (`/api/admin/security-options`), the CLI
 * (`aura admin security`), the docs page "Security options" and the
 * diagnostics all read this list; none keeps its own.
 *
 * Sources:
 *   policy    writable here: one MAC-sealed, owner-only record in the private
 *             `user:` namespace (SecurityPolicyStore). A change needs the
 *             owner's `change` approval.
 *   env       set on the host (compose / .env), read where it always was;
 *             a restart applies it. Read-only here.
 *   record    its own sealed record and route (the password policy); listed
 *             here, changed where it always was.
 *   file      its own switch file under the data dir and its own route
 *             (system mode, shell mode); an `env` variable wins over it.
 *             Listed here, changed where it always was.
 *   reserved  declared for the future; not yet available.
 *   fixed     an invariant (D117 class `invariant`): documented and tested,
 *             never toggled; no value is stored anywhere and nothing writes it.
 *
 * An `envOverride` wins over the policy record, except for an option with
 * `envStricterOnly` (access-enforce, lifecycle-strict, system-mode): there the host variable may only make
 * the value stricter (later in `order`), never weaker.
 *
 * D117, the Central Security Registry: this list is it (the evolution of the
 * D64 registry, no second store). Every entry has a `class`:
 *   control        a security boundary the owner may deliberately relax or tighten
 *   deployment     decided by the host operator at install or deploy time; read-only here
 *   invariant      always enforced, never a switch (`source: 'fixed'`)
 *   domain-policy  authoritative configuration owned by a domain service; indexed
 *                  here (`index`), never copied
 * (`operational` settings are not registry entries; the class exists for the
 * few legacy rows that are.) `secure` is the Zero Trust baseline, `order` runs
 * weakest to strictest, `failClosed` is what a missing-after-setup, tampered or
 * unreadable configuration means (Q3; applied from D117.5/D117.9), and
 * `openByDecision` names the owner decision behind an intentionally open
 * default (Q1). Ids are stable: never renamed or reused; a rename only adds
 * `aliases`. Enforcement points carry `// @security-control <id>`, unit tests
 * `// @security-test <id>`; `tools/security-check.mjs` (check `controls`) links them.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GRANT_KEY_DOC, PASSWORD_POLICY_KEY } from '../auth/keys.js';
import { APP_INSTALLATION_KEY_DOC, APP_MANIFEST_HOSTS_KEY } from '../app-hosts/keys.js';
import { ENABLED_KEY } from '../catalog/keys.js';
import { CONTEXT_PROTECTED_KEYS_INVARIANT, CONTEXT_PROTECTED_KEYS } from './contracts.js';

export type SecurityOptionSource = 'policy' | 'env' | 'record' | 'file' | 'reserved' | 'fixed'
  /** D117: host-decided, read-only here; the value comes from `probe` (R4, D117.9). */
  | 'deployment';
/** D117 (Central Security Registry): the class of an entry; absent = `control`. */
export type SecurityEntryClass = 'control' | 'deployment' | 'invariant' | 'domain-policy' | 'operational';
/** D117 (Q9/Q11): where a value may be set. Reserved: the alpha accepts only `['system']`. */
export type SecurityScope = 'system' | 'user' | 'group' | 'installation' | 'session' | 'interface';
export type SecurityOptionType = 'boolean' | 'enum' | 'list' | 'record';
export type SecurityOptionValue = boolean | string | readonly string[] | null;

export interface SecurityOption {
  id: string;
  /** D117: absent = `control` (a switch); `invariant` entries are `fixed`, never writable. */
  class?: SecurityEntryClass;
  title: string;
  /** Plain words: what it protects, what on and off (or each value) do. */
  description: string;
  type: SecurityOptionType;
  /** For `enum`. */
  values?: readonly string[];
  default: SecurityOptionValue;
  source: SecurityOptionSource;
  /** `env` options: the variable. Policy options: a host variable that wins, if any. */
  env?: string;
  /** `record` options: the record that holds it. */
  record?: string;
  /** `file` options: the switch file, relative to the data dir (`AURA_DATA_DIR`, /data). */
  file?: string;
  /**
   * `policy` enums (and, D117.10, the `file` option system-mode) whose `order` runs weakest to strictest: the host variable
   * (`env`) applies only when it is stricter than the stored value; a weaker
   * or unknown one is ignored (`envIgnored`). The sealed record is the
   * authority, so nothing on the host can quietly weaken it.
   */
  envStricterOnly?: true;
  /** D117: former ids of this entry; an id is never reused or renamed in place. */
  aliases?: readonly string[];
  /** D117: the owner decisions behind it, e.g. `['D63', 'D117']`. */
  decisions?: readonly string[];
  /** D117: the Zero Trust baseline; an effective value other than this is weakened. */
  secure?: SecurityOptionValue;
  /** D117: enums, weakest to strictest (an env value may only move right: `envStricterOnly`). */
  order?: readonly string[];
  /**
   * D117 (Q3): the value a missing-after-setup, tampered or unreadable
   * configuration means. Absent: the last of `order`, else `secure`
   * (`failClosedValue`). Applied for every entry from D117.5/D117.9.
   */
  failClosed?: SecurityOptionValue;
  /**
   * D117: the fail-closed value is not the registry's: the owning domain derives it from its own
   * authoritative configuration (infra-proxy: D94, owner OD3). `failClosedValue` is then null and
   * `failClosedPolicy` leaves the entry to the domain.
   */
  failClosedFrom?: { decision: string; service: string; rule: string };
  /** D117 (Q1): an intentionally open default, with the owner decision behind it. */
  openByDecision?: { decision: string; reason: string };
  /** D117: plain words: what a weaker value opens. */
  weakens?: string;
  /** D117: entries this one needs, and why. */
  dependsOn?: readonly { id: string; requires?: SecurityOptionValue; why: string }[];
  /** D117: `deployment` entries: the diagnose check that reads the value really in effect. */
  probe?: string;
  /** D117: `domain-policy` entries: the domain service that owns the records (its read-only index route from beta.1). */
  index?: { service: string; route?: string };
  /** D117, RESERVED: the alpha accepts only `['system']` (beta.1 adds user and installation scopes). */
  scopes?: readonly SecurityScope[];
  /** D117 (Q11), RESERVED: typed `never` in the alpha; a reader that meets an unknown lock treats the entry as locked. */
  lockedBy?: never;
  /**
   * `policy` options set per user too (D116 WP-S S4): the record may also hold `<id>@<userId>`, which wins
   * over `<id>` for that user (`securityPolicyValueFor`). Set with `aura admin security set <id>@<userId> <value>`.
   */
  perUser?: true;
  /** A change takes effect only after `aura restart os`. */
  restartRequired: boolean;
  /**
   * The approval level a write needs (D9): `fresh` (the password). The one
   * exception is the shell mode's one click (`session`, D57).
   */
  change: 'fresh' | 'session';
  /** For display. */
  since: string;
  phase: string;
}

/** The writable option behind D63: fresh confirmations over plain HTTP. */
export const FRESH_AUTH_REQUIRE_HTTPS = 'fresh-auth-require-https';
/**
 * D112 P5: the switch of the per-app interface grant mechanism. On (default)
 * turns on the mechanism, never a permission. Off suspends every
 * `interface.use` grant at once (new requests refused, delegated operations
 * and open sessions end) without deleting any; on again restores only grants
 * that are still valid (approved, unexpired, not revoked, bindings current).
 */
export const INTERFACE_GRANTS_OPTION = 'interface-grants';

/**
 * D117.10 (owner Q13, RQ12): the ONLY restrictions Developer Mode relaxes, documented here once
 * (the system-mode route's approval, `aura mode`, the docs page "Developer Mode" and diagnose read
 * this list). Every other boundary holds in Developer Mode exactly as in Normal mode
 * (`DEVELOPER_MODE_KEEPS`); a new relaxation is a registry change with its owner decision, never a
 * `systemMode` check added at an enforcement point.
 */
export const DEVELOPER_MODE_RELAXATIONS: readonly { id: string; what: string }[] = Object.freeze([
  { id: 'source-from-checkout', what: 'AuraOS runs from its /workspace git checkout, which the owner may change (Normal: the read-only release).' },
  { id: 'workspace-mount', what: '`aura mount workspace`: the owner\'s System Terminal can mount the checkout writable.' },
  { id: 'cross-uid-source-mounts', what: 'An app\'s source may be mounted writable into another app\'s uid (idmapped; RQ12). Leaving Developer Mode makes those mounts read-only again.' },
  { id: 'dev-rebuild-restart', what: '`aura dev rebuild` and `aura dev restart` rebuild and restart AuraOS from the checkout.' },
  { id: 'ff-only-update', what: 'Updates fast-forward the checkout (git fetch + fast-forward merge) instead of switching to a signed release.' },
]);
/** D117.10: the boundaries Developer Mode never touches (shown beside the relaxations; tested in dev-mode-boundaries). */
export const DEVELOPER_MODE_KEEPS: readonly string[] = Object.freeze([
  'access enforcement (the route access manifest) and authentication',
  'approvals and password (fresh) confirmations',
  'grants (permissions, tools, interfaces, Context keys)',
  'Private Home and jump isolation',
  'app identities (each app\'s own uid, run-as, the installation seal)',
  'the security options and their sealed record',
]);

/** The access mode (D36): a policy option since the 2026-11-30 access-enforcement incident. */
export const ACCESS_ENFORCE_OPTION = 'access-enforce';

export { CONTEXT_PROTECTED_KEYS_INVARIANT, CONTEXT_PROTECTED_KEYS, isProtectedContextKey } from './contracts.js';
/** D116 WP-S (owner S4, S5): detachable sessions. */
export const SESSION_DETACH_TTL = 'session-detach-ttl';
export const SESSION_DETACH_MAX = 'session-detach-max';
export const SESSION_DETACH_RING = 'session-detach-ring';

/** The host switch behind the proot runtime (`AURA_USE_PROOT`, D92). */
export const PROOT_HOST = 'proot-host';

/** Phase 6 Stage 1b (D71, owner answer c): the release update options; stream U reads them. */
export const UPDATE_CHANNEL = 'update-channel';
export const SECURITY_UPDATE_POLICY = 'security-update-policy';
export const RELEASE_AUTO_UPDATE = 'release-auto-update';
/** D141: the ASI provider boundary (reserved: only the built-in provider, which integrates nothing). */
export const ASI_PROVIDER_OPTION = 'asi-provider';
/** D141: the ANDI bridge between the Shell and a native desktop host (reserved: off). */
export const ANDI_BRIDGE_OPTION = 'andi-bridge';
export const RELEASE_TRUSTED_KEYS = 'release-trusted-keys';
/** D94 infrastructure switches (IC-6; the config itself is /data/aura/infra/config.yaml). */
export const INFRA_PUBLIC_FALLBACK = 'infra-public-fallback';
export const INFRA_PROXY = 'infra-proxy';
export const INFRA_INHERIT = 'infra-inherit';
export const INFRA_PUBLIC_ROOTS = 'infra-public-roots';
export const INFRA_CREDENTIAL_GRANTS = 'infra-credential-grants';

export const SECURITY_OPTIONS: readonly SecurityOption[] = Object.freeze([
  {
    id: INTERFACE_GRANTS_OPTION,
    // D117 (merge of R3 + R1.1): the switch of the D112 mechanism. Off is the Zero Trust baseline (no delegated
    // access at all) and what an unreadable policy means; on is the owner's D112 P5 default, which grants nothing by
    // itself (every grant needs the owner's fresh approval).
    class: 'control', decisions: ['D112', 'D117'], secure: false, failClosed: false,
    openByDecision: { decision: 'D112', reason: 'P5: on is the mechanism, not a permission: an app may only ask, and every grant needs the owner\'s password approval.' },
    weakens: 'Apps may ask the owner for a protected interface of another app (each grant is approved with the password, with tools and expiry).',
    title: 'Interface grants for protected app interfaces',
    description: 'On (default): an app can ask for one protected interface of another app (e.g. the Aura Shell MCP), and you '
      + 'approve it with your password, choosing the tools and the expiry. Turning it on grants nothing by itself. Off: every '
      + 'such grant is suspended at once (new requests are refused, delegated calls and open connections end); the grants are '
      + 'kept, and turning it on again restores only those that are still valid. Settings → Users & Identities → Interface grants.',
    type: 'boolean', default: true, source: 'policy', restartRequired: false, change: 'fresh',
    since: '2026-11-29', phase: '5 (D112)',
  },
  {
    id: FRESH_AUTH_REQUIRE_HTTPS,
    class: 'control', decisions: ['D63', 'D117'], secure: true, failClosed: true,
    openByDecision: { decision: 'D63', reason: 'HTTP private-network installs are the normal alpha setup; the owner wants this door open by default.' },
    weakens: 'A password confirmation crosses plain HTTP unencrypted.',
    title: 'Require HTTPS for password confirmations',
    description: 'Off (default): a password confirmation ("fresh" approval) works in the AuraOS desktop dialog over plain HTTP too, '
      + 'and the password then crosses the network unencrypted. On: it needs HTTPS, or the host command `aura approve <id>`. '
      + 'Turn it on if AuraOS is reachable from networks you do not trust.',
    type: 'boolean', default: false, source: 'policy', restartRequired: false, change: 'fresh',
    since: '2026-11-26', phase: '3a (D63)',
  },
  {
    id: 'password-policy',
    class: 'domain-policy', decisions: ['D64'],
    weakens: 'Weaker rules allow weaker new passwords; the built-in rules are the floor.',
    title: 'Password policy',
    description: 'The rules for new and changed passwords: minimum length, character types, different from the username. '
      + 'Existing passwords stay valid. Changed in Settings → Users & Identities → Global.',
    type: 'record', default: null, source: 'record', record: PASSWORD_POLICY_KEY, restartRequired: false, change: 'fresh',
    since: '2026-11-24', phase: '3a',
  },
  {
    id: ACCESS_ENFORCE_OPTION,
    class: 'control', decisions: ['D36', 'D117'], order: ['off', 'report', 'enforce'], secure: 'enforce', failClosed: 'enforce',
    weakens: 'report and off turn the access policy\'s authorization off for every signed-in caller and app token.',
    title: 'Access enforcement',
    description: 'What the route access manifest does. enforce (default): what the manifest denies is refused. '
      + 'report: every decision is counted in `aura admin access-report`, nothing is refused because of it. off: no access '
      + 'report either. report and off turn the access policy\'s authorization off for everyone (any signed-in caller or app '
      + 'token reaches routes without their own check); authentication stays: anonymous callers are refused outside the '
      + 'public routes in every mode. The desktop, `aura status` and the diagnostics warn while it is not enforce. Fail-closed: '
      + 'only your sealed report or off choice weakens it, and that choice persists across restarts and updates; everything '
      + 'else (no record, a damaged or unreadable record, an unknown value) is enforce, and an update, a restart or a '
      + 'recreated container never weakens it by itself. The host variable AURA_ACCESS_ENFORCE may only make it stricter. App Host gateway calls '
      + 'and the security, approval and password routes are protected in every mode. `aura admin security set access-enforce`.',
    type: 'enum', values: ['off', 'report', 'enforce'], default: 'enforce', source: 'policy', env: 'AURA_ACCESS_ENFORCE',
    envStricterOnly: true, restartRequired: false, change: 'fresh',
    since: '2026-11-24', phase: '3a; owner policy, fail-closed, since the 2026-11-30 hotfix',
  },
  {
    id: 'lifecycle-strict',
    // D117.11 (owner Q14, RQ8): a policy option since R4; strict is the default for new installs. An existing install
    // gets its value recorded once (SecurityPolicyStore.decideLifecycleStrict): strict only when readiness is green
    // (or the host had chosen strict), else a recorded, audited warn that the weakened view shows.
    class: 'control', decisions: ['D117', 'Q14', 'RQ8'], order: ['warn', 'strict'], secure: 'strict', failClosed: 'strict',
    weakens: 'An app whose lifecycle checks fail still starts.',
    title: 'Lifecycle checks',
    description: 'How an app start treats a failed lifecycle check (the health answer\'s identity, the lifecycle token guard). '
      + 'strict (default): the start is refused. warn: the app starts and the finding is reported. An installation from '
      + 'before R4 keeps warn, recorded and shown as weakened, until its apps pass (diagnose lifecycle-strict-ready); '
      + 'then `aura admin security set lifecycle-strict strict`. The host variable AURA_LIFECYCLE_STRICT may only make '
      + 'it stricter. Applies to the next start of an app.',
    type: 'enum', values: ['warn', 'strict'], default: 'strict', source: 'policy', env: 'AURA_LIFECYCLE_STRICT',
    envStricterOnly: true, restartRequired: false, change: 'fresh', since: '2026-11-25', phase: '3b; policy, strict by default since R4 (D117.11)',
  },
  {
    id: 'relay-strict',
    class: 'control', decisions: ['D89'], order: ['warn', 'strict'], secure: 'strict', failClosed: 'strict',
    weakens: 'A call from the shell\'s address without a valid relay claim is served.',
    title: 'Shell relay claim',
    description: 'How the Terminal and aurashelld treat a call from the shell\'s address without a valid relay claim '
      + '(x-aura-relay, signed per app start; D28/D89 B4). strict (default since 5-main): it is refused; the address '
      + 'alone never proves the shell relayed it. warn: it is served and reported in the app\'s log (the 5-pre2 '
      + 'migration period; a rollback aid only). Applies to app starts after the change.',
    type: 'enum', values: ['warn', 'strict'], default: 'strict', source: 'env', env: 'AURA_RELAY_STRICT',
    restartRequired: true, change: 'fresh', since: '2026-11-26', phase: '5-pre2 (D89 B4), strict by default in 5-main',
  },
  {
    id: 'terminal-root-transition',
    class: 'control', order: ['deploy', 'off'], secure: 'off', failClosed: 'off',
    weakens: 'The owner\'s System Terminal may start as root during the 5-main migration window.',
    title: 'Terminal root transition (5-main deploy only)',
    description: 'The one migration exception of stream T. deploy: while the 5-main deploy migrates the owner\'s Private '
      + 'Home to uid 1000, the owner\'s System Terminal may still start as root if that home is still root\'s. Honoured '
      + 'only for a root-owned switch file written less than 6 hours ago, and never for a member. off (default, and once '
      + 'the window has passed): a Terminal whose user\'s home is not theirs yet does not start (no root fallback); '
      + 'run `aura admin homes ownership --dry-run`, then `--apply <digest>` (from the host if need be).',
    type: 'enum', values: ['off', 'deploy'], default: 'off', source: 'file', file: 'aura/terminal-root-transition',
    restartRequired: false, change: 'fresh', since: '2026-11-26', phase: '5-main (stream T)',
  },
  {
    id: 'host-policy',
    class: 'control', order: ['report', 'enforce'], secure: 'enforce', failClosed: 'enforce',
    weakens: 'A malformed or unlisted Host is served (DNS rebinding).',
    title: 'Host check',
    description: 'Which addresses the shell answers on (DNS rebinding protection). enforce (default): a malformed address, '
      + 'or a custom domain not in AURA_DESKTOP_HOSTS, is refused. report: it is served and logged.',
    type: 'enum', values: ['enforce', 'report'], default: 'enforce', source: 'env', env: 'AURA_HOST_POLICY',
    restartRequired: true, change: 'fresh', since: '2026-11-22', phase: '2',
  },
  {
    id: 'desktop-hosts',
    class: 'deployment', secure: [], failClosed: [],
    weakens: 'The listed custom domains and their App Hosts are served.',
    title: 'Custom desktop domains',
    description: 'Custom domains this AuraOS is opened at (comma-separated); their App Hosts follow. '
      + 'IP addresses, localhost and nip.io names need no entry. Empty (default): no custom domain is served.',
    type: 'list', default: [], source: 'env', env: 'AURA_DESKTOP_HOSTS',
    restartRequired: true, change: 'fresh', since: '2026-11-22', phase: '2',
  },
  {
    id: 'trusted-proxies',
    class: 'deployment', secure: [], failClosed: [],
    weakens: 'X-Forwarded-* headers from the listed peers count.',
    title: 'Trusted proxies',
    description: 'Peer addresses whose X-Forwarded-Proto, -Host and -For headers count (a TLS proxy in front of AuraOS). '
      + 'Empty (default): nobody is trusted, so a request counts as HTTPS only when it really is.',
    type: 'list', default: [], source: 'env', env: 'AURA_TRUSTED_PROXIES',
    restartRequired: true, change: 'fresh', since: '2026-11-22', phase: '2',
  },
  {
    id: 'system-mode',
    class: 'control', decisions: ['D60', 'D117'], order: ['developer', 'normal'], secure: 'normal', failClosed: 'normal',
    weakens: 'Developer Mode relaxes only its documented development restrictions (DEVELOPER_MODE_RELAXATIONS, Q13): source from the /workspace checkout, `aura mount workspace`, writable cross-uid source mounts, `aura dev rebuild|restart`, the fast-forward update.',
    title: 'System mode',
    description: 'developer: AuraOS runs from its /workspace checkout, `aura mount workspace` and '
      + '`aura dev rebuild|restart` work, and the desktop shows the "Developer mode" badge. normal: those are refused '
      + '(the locked release comes with Phase 6). Turning it on needs the password; turning it off '
      + 'lists what differs from the release first. Settings → System, or `aura mode`. Default normal (Phase 6): '
      + 'an install whose /workspace is a git checkout gets developer written at boot, so existing installs keep it (D60). '
      + 'AURA_SYSTEM_MODE on the host may only make it stricter (normal), never turn Developer Mode on (D117.10). '
      + 'Developer Mode relaxes only its documented development restrictions; access enforcement, approvals, grants, '
      + 'Private Home and jump isolation and app identities hold in both modes (Q13).',
    type: 'enum', values: ['normal', 'developer'], default: 'normal', source: 'file', file: 'aura/system-mode',
    // D117.10 (Q4, Q13): the host variable may only tighten it (normal over a developer file), never turn Developer Mode on.
    env: 'AURA_SYSTEM_MODE', envStricterOnly: true, restartRequired: false, change: 'fresh', since: '2026-11-25', phase: '4 (D60)',
  },
  {
    id: 'shell-mode',
    class: 'control', decisions: ['D57'], order: ['dev', 'prod'], secure: 'prod', failClosed: 'prod',
    weakens: 'The shell runs a dev server from source.',
    title: 'Shell mode',
    description: 'dev (default): the shell runs `astro dev` from source (Vite, HMR). prod: the shell\'s production build '
      + '(packages/shell/server.mjs), no dev server. Takes effect on the next `aura restart os`. `aura shell mode`; '
      + 'one approval click (D57). The env wins over the file; dev only from a valid value or when neither exists. '
      + 'An unknown env or file value, or an empty or unreadable switch file, fails closed to prod (logged by os/boot.sh).',
    type: 'enum', values: ['dev', 'prod'], default: 'dev', source: 'file', file: 'aura/shell-mode',
    env: 'AURA_SHELL_MODE', restartRequired: true, change: 'session', since: '2026-10-30', phase: 'early',
  },
  {
    id: 'composition',
    class: 'deployment', decisions: ['D76'], secure: 'desktop', failClosed: 'desktop',
    title: 'Build composition',
    description: 'desktop (default): the server layer plus the Web Shell (desktop pages, client bundle). server: the same '
      + 'kernel, API, App Hosts and WS proxy with no Web Shell (Headless, D76); Web Shell boot hooks (desktop session '
      + 'restore, free-flight windows) do not run. The env wins over the file; read by os/boot.sh at build and at boot (a prod build of the other composition is rebuilt); shown in /data/aura/boot/status.json.',
    type: 'enum', values: ['server', 'desktop'], default: 'desktop', source: 'file', file: 'aura/composition',
    env: 'AURA_COMPOSITION', restartRequired: true, change: 'fresh', since: '2026-11-27', phase: '6 (D76)',
  },
  {
    id: 'runtimes',
    class: 'domain-policy', decisions: ['Q1 ARI'],
    weakens: 'More enabled runtimes or overrides widen where apps may run.',
    title: 'App runtimes',
    description: 'Which runtimes apps may run in (container, PRoot), the default for apps that name none, each runtime\'s '
      + 'settings, and the per-installation overrides (ARI). A change applies to the next start of an app; an unknown or '
      + 'disabled runtime is refused, never replaced. Changed in Settings → Runtimes or with `aura runtime` '
      + '(Phase 5, the runtime release).',
    type: 'record', default: null, source: 'record', record: 'user:policy:runtimes', restartRequired: false, change: 'fresh',
    since: '2026-11-26', phase: '5 (ARI, Q1)',
  },
  {
    id: 'app-run-as',
    class: 'domain-policy', decisions: ['P5-3', 'Q7'],
    weakens: 'root: the installation\'s processes run as root (legacy installations, a visible per-installation exception).',
    title: 'App identity (runAs, per installation)',
    description: 'How an installed app\'s processes run. app: as the installation\'s own app identity (uid 200000+), with no '
      + 'capabilities and no-new-privileges; its data is owned by that identity and its source stays root-owned. root: as before. '
      + 'Installations recorded before 5-apps run as root; new installations start as app (built-in apps stay root until the owner '
      + 'flips them). A failed app start is never retried as root. Sealed per installation (R4, inv.runas-sealed): a missing, '
      + 'tampered or replayed seal refuses the start. Changed per app with `aura admin apps run-as <app> app|root`; '
      + '`aura admin apps privileges` is the review (Phase 5, P5-3).',
    type: 'record', default: null, source: 'record', record: `${APP_INSTALLATION_KEY_DOC} runAs`, restartRequired: false, change: 'fresh',
    since: '2026-11-26', phase: '5 (P5-3)',
  },
  {
    id: 'app-root-execution',
    class: 'control', order: ['approve', 'refuse'], secure: 'approve', failClosed: 'refuse',
    weakens: 'approve lets the owner approve an app\'s root request (approval-gated, so not counted as weakened; RQ11).',
    title: 'Root execution requests of apps',
    description: 'An app may REQUEST root in its manifest (`execution: { runAs: "root", reason }`). approve (default): you can '
      + 'approve a request at install or update with your password (the high-risk section of the dialog), or later with '
      + '`aura admin apps run-as <app> root`; the approval is bound to that installation and that exact config, and an update '
      + 'that introduces or expands it asks again. Approved root is runtime root only: no capability, no-new-privileges, no '
      + 'Docker socket, no host access. refuse: no root request runs; such an app is installed but does not start. Either way an '
      + 'app whose request is not approved does not start (never a silent escalation). Legacy root installations (before 5-apps) '
      + 'are not affected (owner decision 5-main item 3).',
    type: 'enum', values: ['approve', 'refuse'], default: 'approve', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-26', phase: '5 (5-main, root requests)',
  },
  {
    id: 'app-private-home',
    // D117 registry class (R3→phase8 merge): fail closed = no app with a Private Home (`off`), the stricter value.
    class: 'control', order: ['grant', 'off'], secure: 'grant', failClosed: 'off',
    title: 'Apps with your Private Home',
    description: 'Whether an app may run with a user\'s Private Home (D107, through an app\'s setup: home environment "private"). '
      + 'grant (default): only with that user\'s own explicit, revocable grant for that app installation (`home.private`, and '
      + '`home.private.sidecar:<name>` per sidecar), approved with the password; the app then runs as that user, never as root, '
      + 'never in PRoot, and never while one of its sidecars listens on the shared app network. Revoking the grant stops the app '
      + 'and its sidecars and marks its setup blocked; it never falls back to the App Home by itself. off: no app runs with a '
      + 'Private Home; such a setup is blocked with this option named (D108).',
    type: 'enum', values: ['off', 'grant'], default: 'grant', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-27', phase: '7c (D108 P9, D107-a owner subset)',
  },
  {
    id: PROOT_HOST,
    class: 'deployment', decisions: ['D75', 'D92'], secure: false, failClosed: false,
    weakens: 'The proot runtime runs apps; the shell needs seccomp unconfined and SYS_PTRACE (deploy.shell-hardening).',
    title: 'PRoot on this host',
    description: 'Whether the proot runtime can run apps at all, a deployment decision (D117.7, RQ3): the Normal layout takes it '
      + 'from the install (install.sh --proot; compose.env AURA_PROOT_HOST, off for a new install, an older install keeps the '
      + 'PRoot it had, recorded), the Developer layout from its checkout\'s gitignored .env (same AURA_PROOT_HOST, required by '
      + 'docker-compose.yml; os/developer-env.sh, install.sh --developer --proot). true: PRoot apps run wrapped in PRoot '
      + 'under their own app identity, with a narrowed view (no /workspace beyond the shared packages, no /run/context, no '
      + 'socket, their App Home, their own /tmp). Unset or false (default): the proot runtime is unavailable and a PRoot app '
      + 'start fails closed; PRoot never runs an app unwrapped in the AuraOS container (D75, D92).',
    type: 'boolean', default: false, source: 'env', env: 'AURA_USE_PROOT', restartRequired: true, change: 'fresh',
    since: '2026-11-26', phase: '5 (R2, D92)',
  },
  {
    id: 'runtime-install',
    class: 'control', secure: 'built-in-only',
    title: 'Installable runtimes',
    description: 'Runtime modules beyond the built-in container and PRoot: a Nexus package of kind runtime, run out of '
      + 'process as a driver that speaks ARI, signed, installed and enabled by the owner at fresh. Not yet available: only '
      + 'the built-in runtimes exist, and a module whose ARI is newer than this AuraOS is refused (ARI §4.1-4.3, ARI-2).',
    type: 'enum', values: ['built-in-only'], default: 'built-in-only', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-11-26', phase: 'later (ARI §4.1)',
  },
  {
    id: 'aura-root',
    class: 'control', decisions: ['D55', 'D117'], order: ['enabled', 'disabled'], secure: 'disabled', failClosed: 'disabled',
    openByDecision: { decision: 'D55', reason: 'In-OS break glass with a password approval, a banner and audit; recovery otherwise needs the host operator.' },
    weakens: 'The owner can open a master root session with the Docker socket, or a root jump into an app, after a password approval.',
    title: 'Root sessions (`aura master`, alias `aura root`; `aura jump --root`)',
    description: 'enabled (default): the owner can open a master root session (`aura master`, its deprecated alias `aura root`, '
      + 'in their own Terminal): root, HOME /root on the master operator home, no Private Home, the Docker socket in that '
      + 'session only; and root jumps (`aura jump <target> --root [--root-home]`, `aura jump -m`; D116): root inside the target, '
      + 'never the socket; each after a password approval, audited. It is the `root-option-enabled` prerequisite of the ARI '
      + 'feature sessions.identity.root. disabled: all of them are refused (a Zero Trust installation turns it off; recovery '
      + 'is `docker exec` on the host); a session already open stays until it ends (`aura master end`).',
    type: 'enum', values: ['enabled', 'disabled'], default: 'enabled', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-26', phase: '5 (D55, P5-4)',
  },
  {
    id: SESSION_DETACH_TTL,
    class: 'control', decisions: ['D116'], order: ['unlimited', '30d', '7d', '24h', '8h', '1h'], secure: '24h', failClosed: '24h',
    weakens: 'A detached session with no client attached keeps its processes running longer (unlimited: until it exits or is ended).',
    title: 'Detached session idle time',
    description: 'How long a detachable session (`aura jump --detach`) keeps running with no client attached before it '
      + 'is ended with every process in it (reason ttl). 24h (default); unlimited keeps it until it exits, is ended, '
      + 'or its app, the session broker or the host stops (long-running agent work). Per user: '
      + '`aura admin security set session-detach-ttl@<userId> unlimited` overrides it for that user only. It never lifts '
      + 'the session-count limit or the output buffer. Root sessions are never detachable.',
    type: 'enum', values: ['1h', '8h', '24h', '7d', '30d', 'unlimited'], default: '24h', source: 'policy', perUser: true,
    restartRequired: false, change: 'fresh', since: '2026-11-30', phase: 'D116 WP-S (S4)',
  },
  {
    id: SESSION_DETACH_MAX,
    class: 'control', decisions: ['D116'], order: ['64', '32', '16', '8', '4', '1'], secure: '16', failClosed: '16',
    weakens: 'One user may keep more detachable sessions (and their processes) open at the same time.',
    title: 'Detachable sessions per user',
    description: 'How many detachable sessions one user may have open at the same time (attached or not); one more is '
      + 'refused (session-limit) until one ends. 16 (default). Enforced atomically, whatever the idle time.',
    type: 'enum', values: ['1', '4', '8', '16', '32', '64'], default: '16', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-30', phase: 'D116 WP-S (S5)',
  },
  {
    id: SESSION_DETACH_RING,
    class: 'control', decisions: ['D116'], order: ['4m', '1m', '256k', '64k'], secure: '256k', failClosed: '256k',
    weakens: 'More of a detached session\'s output is held in the session broker\'s memory.',
    title: 'Detached session output buffer',
    description: 'How much of a detached session\'s output is kept for the next attach; older output is dropped and the '
      + 'attaching client is told how much. 256k (default). Full history needs tmux inside the session.',
    type: 'enum', values: ['64k', '256k', '1m', '4m'], default: '256k', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-30', phase: 'D116 WP-S (S5)',
  },
  {
    id: UPDATE_CHANNEL,
    class: 'control', decisions: ['D71'], order: ['main', 'signed'], secure: 'signed', failClosed: 'signed',
    weakens: 'Unsigned development revisions are installed.',
    title: 'Update channel',
    description: 'Where release updates come from. signed (default): signed release tags only; a missing, invalid or '
      + 'untrusted signature is refused, and an update never falls back to an unsigned revision. main: the unsigned '
      + 'development head; its releases are shown as unsigned and a security-update claim in them is ignored. Switching '
      + 'to main needs your password and is its own decision, never a side effect of an update. install.sh records the '
      + 'channel it installed from; release updates read this option (Phase 6, stream U).',
    type: 'enum', values: ['signed', 'main'], default: 'signed', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-27', phase: '6 (D71, Stage 1b)',
  },
  {
    id: SECURITY_UPDATE_POLICY,
    class: 'control', decisions: ['D71'], order: ['hold', 'follow-signed'], secure: 'follow-signed', failClosed: 'follow-signed',
    weakens: 'A signed security update is treated like any other update.',
    title: 'Signed security updates',
    description: 'What a signed release flagged as a security update does. follow-signed (default): it is flagged in the '
      + 'update dialog and, with system patches (Phase 7), installed without a patch that no longer applies. hold: it is '
      + 'treated like any other update (your audited override). Only signed releases can flag a security update.',
    type: 'enum', values: ['follow-signed', 'hold'], default: 'follow-signed', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-27', phase: '6 (D71, Stage 1b)',
  },
  {
    id: RELEASE_AUTO_UPDATE,
    class: 'control', decisions: ['D71'], secure: 'off',
    title: 'Unattended release updates',
    description: 'Installing release updates without the owner. Not yet available: in the alpha every release update is '
      + 'started and approved by the owner.',
    type: 'enum', values: ['off'], default: 'off', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-11-27', phase: 'later (D71)',
  },
  {
    id: RELEASE_TRUSTED_KEYS,
    class: 'domain-policy', decisions: ['D71'],
    weakens: 'An added key can sign releases this AuraOS installs.',
    title: 'Trusted release keys',
    description: 'Release signing keys the host operator added beyond the keys the running release ships '
      + '(os/release-keys/): a replacement for a lost or compromised key, or an internal signer. Public keys only '
      + '(*.pub, revoked.txt) in /data/aura/release/trusted-keys/; every change needs your password or the host and is '
      + 'audited. A revoked key is never trusted again.',
    type: 'record', default: null, source: 'record', record: 'aura/release/trusted-keys', restartRequired: false,
    change: 'fresh', since: '2026-11-27', phase: '6 (D71, Stage 1b)',
  },
  {
    id: INFRA_PUBLIC_FALLBACK,
    class: 'control', decisions: ['D94'], order: ['allow', 'deny'], secure: 'deny', failClosed: 'deny',
    openByDecision: { decision: 'D94', reason: 'No infrastructure config means today\'s behaviour: what the config does not cover goes public.' },
    weakens: 'Operations the infrastructure config does not cover reach public endpoints.',
    title: 'Public fallback of the infrastructure config',
    description: 'Whether AuraOS may still reach public endpoints when an infrastructure configuration names internal '
      + 'mirrors (D94). allow (default): what the config does not cover goes to the public default. deny: AuraOS-run '
      + 'operations use only the configured endpoints; the default Nexus store index, a capability download from a public '
      + 'URL and the updater\'s compose download are refused with a diagnostic, and install.sh refuses a build input that '
      + 'would go public. Seeded once from the install config\'s policy block (host operator, audited).',
    type: 'enum', values: ['allow', 'deny'], default: 'allow', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-27', phase: '6 (D94 IC-6)',
  },
  {
    id: INFRA_PROXY,
    class: 'control', decisions: ['D94', 'D117'], order: ['off', 'configured'],
    failClosedFrom: {
      decision: 'D117 OD3', service: 'infra (D94, infra/validated.ts)',
      rule: 'the intact current infrastructure config, else the last known valid one (sealed), never weaker; off if there never was one',
    },
    title: 'Corporate proxy',
    description: 'off (default): no proxy policy. configured: a proxy is set in the infrastructure config and AuraOS, the '
      + 'builders and apps (without credentials) use it; the doctor reports a mismatch between this option and the config. '
      + 'enforced (beta, BT-I): network-level enforcement. Seeded once from the install config\'s policy block.',
    type: 'enum', values: ['off', 'configured'], default: 'off', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-27', phase: '6 (D94 IC-6)',
  },
  {
    id: INFRA_INHERIT,
    // D117 owner decision 2026-12-01 (A): a control (an owner switch in the sealed policy record), not domain-policy.
    class: 'control', decisions: ['D94', 'D117'], order: ['none', 'defaults'], secure: 'defaults', failClosed: 'defaults',
    weakens: 'none: apps and sidecars start without the configured proxy, NO_PROXY, corporate CA bundle and registry pointers, '
      + 'so they reach the network outside the infrastructure config.',
    title: 'Apps inherit the infrastructure defaults',
    description: 'defaults (default): every app and sidecar gets the non-secret infrastructure settings with no manifest '
      + 'change: the CA bundle, the proxy without credentials, NO_PROXY and the registry pointers (read-only under '
      + '/etc/aura/infra). none: apps get nothing (an app then reaches the network as without a config). Credentials never '
      + 'reach an app either way (O4). Applies at an instance\'s next start.',
    type: 'enum', values: ['defaults', 'none'], default: 'defaults', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-27', phase: '6 (D94 IC-6)',
  },
  {
    id: INFRA_PUBLIC_ROOTS,
    // D117 owner decision 2026-12-01 (A): a control, the owner's key of the D94 two-key rule (the config's
    // trust.publicRoots is the other). Failed closed it is keep: a damaged record is never the owner's replace.
    class: 'control', decisions: ['D94', 'D117'], order: ['replace', 'keep'], secure: 'keep', failClosed: 'keep',
    weakens: 'replace: only the corporate CAs are trusted (public roots dropped); valid only when the infrastructure config '
      + 'says replace as well.',
    title: 'Public certificate roots',
    description: 'keep (default): the corporate CAs are added to the public roots. replace: only the corporate CAs are '
      + 'trusted; the infrastructure config must say trust.publicRoots: replace as well (both are needed: an explicit '
      + 'choice, never a side effect of a config apply). A mismatch is reported by the doctor and the boot status.',
    type: 'enum', values: ['keep', 'replace'], default: 'keep', source: 'policy',
    restartRequired: true, change: 'fresh', since: '2026-11-27', phase: '6 (D94 IC-6)',
  },
  {
    id: INFRA_CREDENTIAL_GRANTS,
    class: 'domain-policy', decisions: ['D94'], secure: 'none',
    title: 'Infrastructure credentials for apps',
    description: 'Granting an app or a user an infrastructure credential (proxy, registry, client certificate). Not yet '
      + 'available: in the alpha only the installer, the system builders and the updater use them; apps never do.',
    type: 'enum', values: ['none'], default: 'none', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-11-27', phase: 'beta (BT-I)',
  },
  {
    id: CONTEXT_PROTECTED_KEYS_INVARIANT,
    decisions: ['D120'],
    class: 'invariant',
    title: 'Protected Context keys (never granted per installation)',
    description: 'A Context key grant for one app installation (`aura grant ctx <app> <KEY|PREFIX_*>`, D120) never reaches '
      + 'these names: a wildcard never matches them and no grant may name them. Prefixes (ending in _) and names: '
      + `${CONTEXT_PROTECTED_KEYS.join(', ')}. They are the kernel's own env, the identity and the process env of a start, `
      + 'and loader hooks; the spawn sets them itself. An invariant: listed here, never toggled.',
    type: 'list', default: CONTEXT_PROTECTED_KEYS, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-11-30', phase: 'alpha (D120)',
  },
  {
    id: 'deploy.port-binding', class: 'deployment', decisions: ['D117 Q12', 'RQ4'],
    order: ['unknown', 'all-interfaces', 'address', 'loopback'], secure: 'loopback', failClosed: 'loopback',
    weakens: 'The shell\'s port answers on every interface (or the binding was never recorded).',
    title: 'Port binding of the shell',
    description: 'Where the shell\'s port 3000 is published, as the install recorded it (AURA_BIND: Normal layout '
      + 'aura/release/compose.env, Developer layout the checkout\'s .env; D117.6). loopback: this host only; address: one '
      + 'interface; all-interfaces: every network the host is on (pre-D117.6 installs, recorded as such); unknown: nothing '
      + 'recorded. Chosen at install (install.sh --bind); an unparsable bind refuses the install or update.',
    type: 'enum', values: ['unknown', 'all-interfaces', 'address', 'loopback'], default: 'unknown', source: 'deployment',
    probe: 'recorded AURA_BIND', restartRequired: true, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9)',
  },
  {
    id: 'deploy.shell-hardening', class: 'deployment', decisions: ['D75', 'D117 RQ3'],
    order: ['proot-relaxed', 'hardened'], secure: 'hardened', failClosed: 'hardened',
    weakens: 'The shell container runs with SYS_PTRACE and seccomp unconfined (needed by PRoot).',
    title: 'Shell container hardening',
    description: 'hardened: the shell runs with Docker\'s default seccomp profile and no SYS_PTRACE (PRoot off, '
      + 'docker-compose.no-proot.yml). proot-relaxed: PRoot is on for this host (proot-host), so the shell runs with '
      + 'SYS_PTRACE and seccomp unconfined; also shown when nothing was recorded. Chosen at install (install.sh --proot).',
    type: 'enum', values: ['proot-relaxed', 'hardened'], default: 'proot-relaxed', source: 'deployment',
    probe: 'recorded AURA_PROOT_HOST (else the shell\'s AURA_USE_PROOT)', restartRequired: true, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9)',
  },
  {
    id: 'deploy.compose-files', class: 'deployment', decisions: ['D117 X1'], secure: [], failClosed: [],
    weakens: 'A compose file AuraOS does not ship takes part in the deploy and may change any setting of the shell.',
    title: 'Extra compose files',
    description: 'The compose files of this deploy that AuraOS does not ship (an override file, the path of the '
      + '2026-11-30 access-enforcement incident). Normal layout: none (release-ctl picks the files). Developer layout: '
      + 'COMPOSE_FILE in the checkout\'s .env, or docker-compose.override.yml, which compose loads by itself. Empty: none.',
    type: 'list', default: [], source: 'deployment',
    probe: 'recorded COMPOSE_FILE / override file', restartRequired: true, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9)',
  },
  {
    id: 'deploy.context-key-origin', class: 'deployment', decisions: ['D117 Q8'],
    order: ['env', 'file', 'none'], secure: 'file', failClosed: 'file',
    weakens: 'env: the Context master key is in the shell\'s environment (visible to docker inspect and the shell\'s processes).',
    title: 'Context master key origin',
    description: 'Where the Context master key comes from (never the key): file (default: <data>/context/.masterkey, '
      + 'mode 600), env (AURA_CONTEXT_KEY on the host), none (no Context sealed yet). `aura admin context-key` shows its custody.',
    type: 'enum', values: ['env', 'file', 'none'], default: 'file', source: 'deployment',
    probe: 'context key custody', restartRequired: true, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9)',
  },
  {
    id: 'system-connections-require-https', class: 'control', decisions: ['D117 Q9'], secure: true,
    title: 'HTTPS for connections between AuraOS systems',
    description: 'A connection to another AuraOS system (multi-system, D85) only over verified HTTPS. Not yet '
      + 'available: there are no system connections in the alpha; reserved so the id is stable.',
    type: 'boolean', default: true, source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'later (D85)',
  },
  {
    id: 'inv.context-key-never-regenerated', class: 'invariant', decisions: ['D117 Q8'],
    title: 'Context master key: never regenerated over existing data',
    description: 'A new Context master key is made only on a fresh install with no sealed Context. A missing, corrupt or '
      + 'different key while a key fingerprint or sealed values exist refuses Context (context-key-unavailable) with a '
      + 'warning in diagnose; nothing is overwritten. Recovery: the host operator restores the key (the key file or '
      + 'AURA_CONTEXT_KEY), or the owner re-initializes Context with the password (`aura admin context-key reinit`), '
      + 'which archives the unreadable values and never deletes them. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-11-30', phase: 'alpha (D117.2)',
  },
  {
    id: 'inv.tool-grants-enforced', class: 'invariant', decisions: ['D117 Q7'],
    title: 'Tool grants are enforced, or no tools are given',
    description: 'An app gets exactly the tools it was granted, hardlinked into its own allowlist (/aura/my-tools). '
      + 'The whole toolchain is never mounted instead: when the data volume cannot hardlink, or the toolchain mirror is '
      + 'not ready, a start with tool grants is refused (tool-allowlist-unenforceable) with a warning, and nothing it '
      + 'could still run is left behind. No silent fallback, on new and existing installs. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-11-30', phase: 'alpha (D117.3)',
  },
  {
    id: 'inv.security-state-not-app-readable', class: 'invariant', decisions: ['D117 OD4'],
    title: 'Security state is not app-readable',
    description: 'An app reads only the os keys named for it: the desktop preferences (theme, keymap, clock format, '
      + 'locale, time zone). Security configuration and state (lock screen, notification settings, app enablement, '
      + 'Nexus sources, sidecar limits) and every unknown os key are refused (403, os-key-not-readable). The few '
      + 'system-app exceptions are per key and only for the active system copy (Settings, the shell-control MCP), '
      + 'until those apps get dedicated routes. The owner reads every key. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-11-30', phase: 'alpha (D117.4)',
  },
  {
    id: 'inv.runas-sealed', class: 'invariant', decisions: ['D117 R4', 'P5-3'],
    title: 'An app\'s execution identity is sealed, never defaulted to root',
    description: 'Each installation\'s execution identity (runAs, its approved root request and its type review) is sealed '
      + 'on its record with the system identity key, at a generation only moving up. A missing, tampered (e.g. a Valkey write '
      + 'app -> root), replayed or unverifiable seal refuses the start (app-identity-unsealed), never runs it as root, and is '
      + 'audited; the owner confirms the identity with `aura admin apps run-as <app> app|root` (password), which re-seals it. '
      + 'The R4 migration seals only explicit, valid identities. Built-in system apps: their trusted shipped manifest declares '
      + 'the identity (systemIdentity, system-only), sealed once for a verified system installation; none declared refuses the '
      + 'start; a later release\'s different declaration never changes a seal (identity-transition-required; the owner\'s run-as '
      + 'is the transition). '
      + 'An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117, owner runAs sealing)',
  },
  {
    id: 'inv.ordinary-session-no-app-credential', class: 'invariant', decisions: ['D116 R-A', 'D79', 'D117'],
    title: 'An ordinary jump never gets the app\'s credential',
    description: 'An ordinary session in an app (`aura jump <app>`, --home private or ephemeral) runs as its user\'s own uid '
      + 'and group, never the app\'s, with an environment the kernel builds afresh: it never holds the app instance\'s '
      + 'credential (AURA_INSTANCE_TOKEN) or the app\'s granted Context values, and cannot read the app processes\' '
      + 'environment (another uid). Acting as the app is only the explicit --home app session (D79), a documented alpha '
      + 'limitation (owner decision R-A: authorized and audited with the initiating user; removed in beta by session-bound '
      + 'credentials). An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'alpha (D116 R-A, D117)',
  },
  {
    id: 'inv.private-home-no-root-writes', class: 'invariant', decisions: ['D116 D-2 A', 'D116 §5.2', 'owner 2026-12-02 §4'],
    title: 'No root session writes root-owned files into a Private Home',
    description: 'An approved root tab (`aura master`, alias `aura root`) has HOME /root and no Private Home: /home is an '
      + 'empty read-only tmpfs in it, so it can neither read nor write your home. Root with your Private Home is only '
      + '`aura jump … --root` with an idmapped mount (files stay yours on disk; refused without idmapping, never a chown). '
      + 'A Terminal whose ordinary sessions run as uid 0 (a legacy instance without the session launcher) is listed by the '
      + 'privilege review and warned at adoption: restart it. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (owner 2026-12-02 §4, D116)',
  },
  // D131 (owner OD-2): the transitional alpha system delegations. Explicit, narrow to their existing purpose,
  // visible here and in the docs ("System delegations (alpha)"), audited with the real caller, revocable;
  // never widened, never a model for a new one. Mandatory beta work: replace each with explicitly scoped
  // authorization in the central permission architecture (D129/D130), keeping the legitimate workflows.
  {
    id: 'inv.delegation.owner-ui', class: 'invariant', decisions: ['D131', 'D45'],
    title: 'System delegation (alpha): the owner acts through the trusted system UIs',
    description: 'The owner\'s desktop session acts through the active system copy of Settings, Nexus and the System '
      + 'Terminal only, and only for the API groups and routes fixed per app (gateway-identity OWNER_UI_APPS; never the '
      + 'auth group, never configurable). A same-id copy in global or user scope never qualifies. The caller stays the '
      + 'owner\'s session with the app named beside it (audit detail `through`); an owner management change (D50) through '
      + 'an app still needs the owner\'s approval. Revoked with the owner\'s session (sign out). Transitional (D131): beta replaces it with '
      + 'explicitly scoped grants. A delegation: listed here, never widened.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'alpha (D131); beta replacement mandatory',
  },
  {
    id: 'inv.delegation.owner-agent', class: 'invariant', decisions: ['D131', 'D29'],
    title: 'System delegation (alpha): the owner\'s System Terminal is the owner\'s agent',
    description: 'The owner\'s own instance of the active system copy of the System Terminal (and the shell-control MCP '
      + 'only on a call the shell relays for the owner, D112 P2) gets the owner level with its own instance token '
      + '(identify isTrustedOwnerAgent): never a sidecar, a pool member, a member\'s Terminal, a clone or another app. '
      + 'Its shells inherit that token (AURA_INSTANCE_TOKEN, for the aura CLI and agents) and the Context keys granted '
      + 'to the Terminal; an ordinary jump never does (inv.ordinary-session-no-app-credential). The caller stays the '
      + 'Terminal instance (access report, audit requester); owner management routes still need the owner\'s approval. '
      + 'Revoked by stopping the instance (its token dies with it). Transitional (D131): beta replaces it with a scoped '
      + 'agent identity and session-bound credentials. A delegation: listed here, never widened.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'alpha (D131); beta replacement mandatory',
  },
  {
    id: 'inv.delegation.owner-api-key', class: 'invariant', decisions: ['D131', 'D50'],
    title: 'System delegation (alpha): an API key acts for the owner',
    description: 'An owner-issued API key (aura_k1_…) acts for the owner\'s user (decide actingUser): user-scoped data and '
      + 'attribution are the owner\'s. Its authority is only its scopes (the notification scopes) and the privileged '
      + 'permissions the owner granted to that key; never the owner level, never admin.*. The caller stays the key '
      + '(principal apiKey with its id; records name the owner who created it). Revoked in Settings or with DELETE '
      + '/api/admin/api-keys (refused at once, its grants dropped). Transitional (D131): beta gives keys their own '
      + 'scoped subject. A delegation: listed here, never widened.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'alpha (D131); beta replacement mandatory',
  },
  // D117.9 controls coverage (R4): boundaries every security-regression check of auraos-e2e proves, named here so
  // each check names its registry id (no exemptions). They describe and pin what the code already does.
  {
    id: 'inv.approval-integrity', class: 'invariant', decisions: ['D9', 'D17', 'D18', 'D45', 'D102', 'Q23'],
    title: 'Owner approvals: decided by the owner only, bound to the request, used once',
    description: 'Only the owner in the shell\'s own document (or the host operator with a one-time code) approves, denies '
      + 'or holds a request; an app, an agent, an instance token, an API key or a UI command (sendKey, focus moves while '
      + 'the dialog is open, D17) never does, and a missing client never auto-approves. An approval binds the hash of the '
      + 'exact payload (anything not in it is not approved), is consumed once, and expires; Later (hold) never approves, '
      + 'cannot be repeated to push the deadline, is not offered for a forced request, and its notice approves nothing. A '
      + 'secret typed into a held dialog goes only to the owner\'s vault, never onto the record. An invariant: listed '
      + 'here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.privileged-change-approved', class: 'invariant', decisions: ['D9', 'D31', 'D50', 'D109'],
    title: 'Privileged changes from a sandbox need the owner\'s approval of exactly that change',
    description: 'From any app instance (the CLI and agents in a Terminal included) an install, update, code activation, '
      + 'app creation, capability or base-package install and an admin maintenance change pass only on a consumed owner '
      + 'approval of exactly that payload, or the host operator\'s code for it (the one gate: actionGate / ownerAction). '
      + 'Their inputs are names from a trusted source (the capability registry, Debian package names), never a client '
      + 'definition or shell text; the change is audited with the owner and the requester. An invariant: listed here, '
      + 'never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.identity-by-token', class: 'invariant', decisions: ['D28', 'D88 S1', 'D89 B6'],
    title: 'Callers are identified by their credential, never by their network address',
    description: 'Every caller resolves to the principal its verified credential names: the owner\'s login session, an '
      + 'instance token, an API key or the operator\'s ticket (resolvePrincipal). A peer address is only reported '
      + '(token-address mismatches are counted), never an identity. No container the OS creates can open raw sockets '
      + '(--cap-drop NET_RAW unless a reviewed privileged sidecar asks), so addresses cannot be forged on the app network '
      + 'either. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.credentials-stay-in-shell', class: 'invariant', decisions: ['D50', 'D89'],
    title: 'AuraOS credentials go only to the shell, never to an app or a foreign host',
    description: 'The shell strips its own credentials (login cookies, instance tokens, API keys, approval and operator '
      + 'headers) from every request it forwards to an app (/api/proxy HTTP and WebSocket, app hosts), so an app never '
      + 'receives its caller\'s token. The aura CLI sends an instance token or operator ticket only to the shell\'s '
      + 'origin the runner injected, never to another URL, and a credentialed request never follows a redirect. An '
      + 'invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.proxy-path-plain', class: 'invariant', decisions: ['D89', 'H1'],
    title: 'The app proxy forwards only the path its access rules judged',
    description: 'A path below /api/proxy/ with a `.` or `..` segment or an encoded dot, slash or backslash is refused '
      + '(400) on the HTTP route and the WebSocket upgrade, so the upstream never resolves it to another route than the '
      + 'one the access decision was made for. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.refusal-no-leak', class: 'invariant', decisions: ['D105'],
    title: 'Refusals explain themselves without leaking',
    description: 'An access refusal is one structured body (code, reason, message, the missing permission and its holder '
      + 'where the reader may know them) built from the decision, never changing it. It carries no credential, token, env '
      + 'value or host path, nothing about another app or the owner\'s agents to an app, one class for every '
      + 'unauthenticated failure, and a grant hint only where something can be granted. An invariant: listed here, never '
      + 'toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.payload-code-isolated', class: 'invariant', decisions: ['P5-3', 'D106', 'AF1', 'Phase 7b'],
    title: 'App and patch payload code never runs in the shell',
    description: 'Install scripts, dependency installs and builds of a store app, a scaffold or a patch series run only '
      + 'in a throwaway builder with every resource limit and no home, Context, instance token, Docker socket, /data '
      + 'beyond its staging or network; refused, never run, without one. A scaffold or store payload that could steer the '
      + 'install or git (lifecycle scripts, a pnpmfile, a foreign .npmrc, .git, non-registry dependencies) is refused '
      + 'before anything is written, and scaffold installs run unprivileged without scripts. An unapproved patch series '
      + 'is only validated, offline and apart from the approved builds\' store. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.secrets-not-exported', class: 'invariant', decisions: ['L5', 'D105', 'D96 RC6'],
    title: 'Secrets never land where others read them',
    description: 'A granted Context value, an instance token or a sidecar\'s env reaches docker only in a private env '
      + 'file (removed when the call returns), never on the command line. A registry login reaches oras only as a '
      + 'temporary config file that is deleted, never as argv, a stored docker login or a log line. A publish never '
      + 'sends an app\'s runtime data or credentials (instance data, sidecar volumes, secrets, credential-shaped config): '
      + 'they are withheld, and a tracked one refuses the publish. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.shell-private-state', class: 'invariant', decisions: ['R2', 'D70', 'Track P'],
    title: 'The shell\'s key store and built-in app source are not writable or readable by others',
    description: 'The shell\'s key store <data>/aura/secrets is root\'s, 0700, its files 0600 (an open mode is repaired '
      + 'at the next start); DAC is the boundary for a PRoot tracee and any other uid. Built-in (system-scope) app '
      + 'source is bound read-only into a Terminal and can never be opened for writing. An invariant: listed here, never '
      + 'toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.setup-fail-closed', class: 'invariant', decisions: ['D108'],
    title: 'An app whose setup is not ready never starts',
    description: 'An app that declares setup or profiles starts only when its setup state is ready with the validated '
      + 'configuration digest (the start gate on every start path); otherwise 409 needs-setup with a D105 body, and '
      + 'without a setup engine setup-unsupported. An unmet requirement, a missing grant, an unknown profile, an invalid '
      + 'field or a failed hook leaves no effective configuration: never a fallback home, network, limit or root. An '
      + 'invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.setup-requests-never-grant', class: 'invariant', decisions: ['D108', 'D102'],
    title: 'App setup requests never grant, and carry secrets only as handles',
    description: 'A setup proposal or profile only adds requests: privileges are granted by the install approval or one '
      + 'app.setup.apply approval bound to the grant and configuration digests, never skipped. Secrets are vault handles, '
      + 'never a value in a record, digest, log, error body or CLI output; an app reads only its own values. The setup '
      + 'API answers the owner, the owner through Settings and the System Terminal only. An invariant: listed here, never '
      + 'toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.terminal-network-private', class: 'invariant', decisions: ['D58', 'D23', 'D89 B8'],
    title: 'A Terminal\'s servers are reachable only on its user\'s private network',
    description: 'Each user\'s System Terminal sits on an internal per-user network that holds only the shell and that '
      + 'user\'s Terminals, plus the app network for its default route. Its own servers (PTY, MCP, session control) '
      + 'listen only on the private address, so an ordinary app cannot reach them. An invariant: listed here, never '
      + 'toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.console-logs-owner-only', class: 'invariant', decisions: ['IR-3', 'D89 B4'],
    title: 'The Console\'s collected logs are the owner\'s',
    description: 'The Console app collects the console output of the owner\'s shell and app iframes. Its routes, MCP and '
      + 'live socket take the owner level only (the owner, the System Terminal); the shell signs each call it relays and '
      + 'the Console answers nothing else (an app by its token, directly on aura-net, or anonymous is refused). The one '
      + 'exception (owner 2026-12-02 decision B): its logs MCP (access: grant) through an interface grant the owner '
      + 'approved with the password, for the tools ticked (inv.interface-access-grant). An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.terminal-per-identity', class: 'invariant', decisions: ['D82', 'D69', 'Finding A'],
    title: 'Each account\'s Terminal is its own',
    description: 'A user\'s Terminal runs as that user\'s identity; a pooled member is handed out only to a claimer of '
      + 'the identity it was started with (a misfit is replaced, never handed out), and a failing refill backs off. A '
      + 'member account is provisioned on the host only, holds only the grants given to it explicitly, never gets '
      + 'another user\'s single-instance app, and disabling it ends its interactive sessions and deletes nothing. An '
      + 'invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.terminal-session-hooks', class: 'invariant', decisions: ['D69', 'D89', 'D96 RC1'],
    title: 'Terminal session events need the session\'s hook token',
    description: 'A session event is accepted only with the hook token of the session it names (an HMAC per session, '
      + 'only in that session\'s environment), never by address or label, so neither another app nor another session '
      + 'can post for it. The Terminal never rewrites a user-owned hook script or agent settings file (D96 RC1). An '
      + 'invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 (D117.9 controls coverage)',
  },
  {
    id: 'inv.interface-access-grant', class: 'invariant', decisions: ['D112', 'D113 Q2', 'owner 2026-12-02 SMG', 'owner 2026-12-02 decision B'],
    title: 'An access: grant interface is reached only through an owner-approved interface grant',
    description: 'Any app may mark an http/mcp interface access: grant (manifest or runtime registration; default open, as '
      + 'before). Another app then reaches it only with a live interface.use grant the owner approved with the password '
      + '(exact address, the ticked tools, expiry, revocable; tools/list filtered, every tools/call checked, audited), and '
      + 'the app\'s other upstream paths only at the exact address of an open interface. A runtime registration is never '
      + 'less strict than what the app declares, and an app holding an interface grant registers its runtime interfaces '
      + 'as grant (it may expose granted tools). The Terminal\'s and the Console\'s MCP are grantable this way; their PTY, '
      + 'sessions and other routes stay owner-only. An invariant: listed here, never toggled (the interface-grants switch '
      + 'suspends every grant).',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 RC3 candidate (D113)',
  },
  {
    id: 'inv.interface-relay-mandatory', class: 'invariant', decisions: ['D113 Q13', 'D89 B4'],
    title: 'Every call to an access: grant interface carries the shell\'s signed claim',
    description: 'The shell relays a call to an access: grant interface only with its relay claim, signed with the '
      + 'instance\'s per-start key; for a granted call the claim names the consumer app, its instance and the grant '
      + '(and, on a delegation chain, the original caller), so the provider knows its caller. No claim can be signed: '
      + 'the call is not forwarded. Providers check it (app-sdk grantedRelayServes); the direct address is not handed out. '
      + 'An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 RC3 candidate (D113)',
  },
  {
    id: 'inv.interface-delegation-chain', class: 'invariant', decisions: ['D113 F8', 'D112 P2'],
    title: 'A forwarded granted call gets the intersection of both grants',
    description: 'An app that forwards a call it serves under a grant (with the relay note, app-sdk onBehalfOfHeaders) '
      + 'reaches another app\'s access: grant interface only while the original caller holds a live grant to the '
      + 'forwarder\'s interface for that tool and the forwarder holds a live grant to the target, whose tools bound what '
      + 'passes; audited with both. Without the original caller\'s grant the call is refused; a relay note never reaches '
      + 'an open upstream. Limit: a forwarder using its own external credentials or files is trusted code. An invariant: '
      + 'listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 RC3 candidate (D113)',
  },
  {
    id: 'inv.interface-grant-release', class: 'invariant', decisions: ['owner 2026-12-02 SMG track 2 decision 2', 'D112'],
    title: 'An app releases only its own interface grants',
    description: 'An app may give up its own interface grant (DELETE /api/interfaces/grants?appId=&name=, SDK '
      + 'interfaces.release): the subject is the verified calling app and the user its instance acts for, never a '
      + 'parameter (a for parameter is refused, a sidecar never), and only the calling installation\'s record. It is '
      + 'idempotent (nothing to release answers the same, whatever other apps hold), audited (interface.grant-released, '
      + 'the app as actor), and ends open MCP sessions and streams on the grant at once, like the owner\'s revoke. It '
      + 'only removes: no escalation, no transfer. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 RC3 candidate (D113)',
  },
  {
    id: 'inv.consumes-declaration-only', class: 'invariant', decisions: ['owner 2026-12-02 consumes semantics', 'D112'],
    title: 'consumes[] declares intent; it never authorizes',
    description: 'consumes[] (an entry, or "*" for every provider) is a declaration: it feeds the resolution report, '
      + 'the undeclared signal and one precondition of an interface grant (the grant is suspended while undeclared). It '
      + 'never grants discovery (open to every verified app anyway), a tool, a call or a grant: an access: grant interface '
      + 'still needs the owner-approved grant of exactly that provider, interface and ticked tools (password, expiry, '
      + 'revocable, delegation.never, Terminal/Console rules). "*" is shown in the install, update and patch review, and '
      + 'adding it is an approval-relevant change. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'R4 RC3 candidate (consumes wildcard)',
  },
  {
    id: 'inv.native-interfaces-fail-closed', class: 'invariant', decisions: ['D141'],
    title: 'System and native-desktop interfaces fail closed',
    description: 'ASI (the Aura System Interface, core) and ANDI (the Aura Native Desktop Interface, the Shell) report '
      + 'every capability nobody provides as unavailable, and refuse an unknown, unavailable or conditional capability '
      + 'on call. Discovery never authorizes: an ASI call is decided by the Authorizer, where no app or API-key '
      + 'permission exists for it in this release; a provider cannot change a capability\'s access or scope, and ASI '
      + 'executes no system-changing (control) capability. Nothing activates native execution or system control '
      + 'silently. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-10', phase: 'alpha (D141)',
  },
  {
    id: 'asi-provider',
    class: 'control', decisions: ['D141'], secure: 'built-in-only',
    title: 'System interface providers (ASI)',
    description: 'Providers that integrate the host operating system behind ASI (capability discovery, host information, later '
      + 'more). Not yet available: only the built-in provider runs, and it reports every capability unavailable; another '
      + 'provider is refused (asi-provider-not-allowed).',
    type: 'enum', values: ['built-in-only'], default: 'built-in-only', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-12-10', phase: 'later (D141, beta/native track)',
  },
  {
    id: 'andi-bridge',
    class: 'control', decisions: ['D141'], secure: 'off',
    title: 'Native desktop bridge (ANDI)',
    description: 'The bridge between the Shell and a native desktop host for session, presentation, input focus and appearance '
      + 'hints. Not yet available: the Shell uses only the built-in provider, which reports every capability unavailable.',
    type: 'enum', values: ['off'], default: 'off', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-12-10', phase: 'later (D141, beta/native track)',
  },
  {
    id: 'native-host-bridge',
    class: 'control', decisions: ['D141'], secure: 'off',
    title: 'Native host query bridge',
    description: 'A host-injected page bridge through which the Shell would call general native host functions. Not available '
      + 'and not part of the Alpha. One exception exists, listed separately as native-surface-relay: under the Android '
      + '(Capacitor) host prototype the Shell page calls that host\'s AuraBrowser surface plugin (open, close, setBounds, '
      + 'navigate, goBack, goForward, reload, setZoom, getState, setVisible) on behalf of app windows. In a plain browser '
      + 'no host function exists. App code never reaches the host directly.',
    type: 'enum', values: ['off'], default: 'off', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-12-10', phase: 'later (D141, beta/native track)',
  },
  {
    id: 'native-surface-relay',
    class: 'control', decisions: ['D141', 'D150'], secure: 'permission',
    title: 'Native surface relay (osClient.surface)',
    description: 'Under a native host (the Android host prototype; Electron has no equivalent yet) the Shell relays an app '
      + 'window\'s aura.surface.* messages to the host\'s AuraBrowser plugin, which paints a top-level native WebView over '
      + 'that window. In a plain browser nothing is relayed: no host plugin exists. The relay accepts only the exact App '
      + 'Host frame of a window; it namespaces the app\'s surface id by that window, so a window can never address, '
      + 'replace, command or read another window\'s surface; attaching needs the declared permission native.surface '
      + '(the Webviewer declares it); open and navigate take http(s) URLs only (parsed); each command\'s native options '
      + 'are built from a fixed allowlist, so no extra payload field reaches the host. Not yet a switch: permission is '
      + 'the only value in this release. The host side (the out-of-repo plugin\'s own URL checks, where its bridge is '
      + 'injected, its origin allowlist) is a prerequisite of any native-host distribution (CA-1/CA-2).',
    type: 'enum', values: ['permission'], default: 'permission', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-12-16', phase: 'later (D141, beta/native track; K-4)',
  },
  {
    id: 'remote-provider-enrollment',
    class: 'control', decisions: ['D141'], secure: 'off',
    title: 'Remote runtime and system provider enrollment',
    description: 'Providers on another machine that dial in and enroll (keys, one-time codes). Not yet available: every runtime and '
      + 'system provider runs in this installation.',
    type: 'enum', values: ['off'], default: 'off', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-12-10', phase: 'later (D141, beta/native track)',
  },
  {
    id: 'host-account-identity',
    class: 'control', decisions: ['D141'], secure: 'off',
    title: 'Workloads under a host account',
    description: 'Running an app as an account of the host instead of its own app identity and App Home. Not yet available: every '
      + 'app runs under its sealed execution identity; enabling this needs its own owner security decision.',
    type: 'enum', values: ['off'], default: 'off', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-12-10', phase: 'later (D141, beta/native track)',
  },
  {
    id: 'native-app-launch',
    class: 'control', decisions: ['D141'], secure: 'off',
    title: 'Unconfined native applications',
    description: 'Launching a host application named in a manifest outside any sandbox. Not yet available: no manifest field starts '
      + 'a host application.',
    type: 'enum', values: ['off'], default: 'off', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-12-10', phase: 'later (D141, beta/native track)',
  },
  {
    id: 'decision-tickets',
    class: 'control', decisions: ['D141'], secure: 'off',
    title: 'Decision tickets',
    description: 'Short-lived tickets that would carry an authorization decision from the kernel to a native host. Not yet '
      + 'available: authorization stays with the Authorizer and the access decision; no ticket is issued.',
    type: 'enum', values: ['off'], default: 'off', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-12-10', phase: 'later (D141, beta/native track)',
  },
  {
    id: 'test-fault-points',
    class: 'deployment', decisions: ['Q23'], secure: [], failClosed: [],
    title: 'Test crash points',
    description: 'For the end-to-end crash tests on a test VM only: the activation steps (installer:after-stage, '
      + 'installer:after-carry, installer:after-exchange, installer:after-record) at which the shell kills itself, as a power '
      + 'cut would, to prove the boot recovery. Empty (default): none. Armed only by a root-owned, not group- or '
      + 'world-writable file that a test installation honours (AURA_TEST_FAULTS=1 in its environment, set by the e2e tool on a '
      + 'test VM; the release compose never passes it), or by AURA_TEST_FAULT under NODE_ENV=test; never set it on a real '
      + 'installation.',
    type: 'list', default: [], source: 'file', file: 'aura/test-faults', env: 'AURA_TEST_FAULT', restartRequired: false, change: 'fresh',
    since: '2026-11-27', phase: '7a (Q23)',
  },
  {
    id: 'access-profile',
    class: 'control', decisions: ['D92', 'D117'], secure: 'zero-trust',
    title: 'Access profile',
    description: 'Zero Trust is the rule (D117 supersedes D26\'s "default open"): every boundary is closed unless an '
      + 'owner decision keeps a default open, and each such default is listed and visible (open by decision). open '
      + 'names that set of listed open defaults; zero-trust closes them too. Not yet available as a switch: a later '
      + 'profile preset over this registry (D92).',
    type: 'enum', values: ['open', 'zero-trust'], default: 'open', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-11-26', phase: 'later',
  },
  {
    id: 'nexus.sources', class: 'domain-policy', decisions: ['D117'], index: { service: 'NexusManager (nexus)' },
    title: 'Nexus sources and registries',
    description: 'The sources and registries Nexus installs apps from, and their credentials. The shipped sources are the default; a source change is the owner\'s, and an invalid record is refused, not ignored. Changed with `aura nexus source` or in Settings. Listed here; the domain service owns the records (D117: indexed, never copied).',
    type: 'record', default: null, source: 'record', record: 'os:nexus/sources', restartRequired: false, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.1); index provider beta.1',
  },
  {
    id: 'grants.app', class: 'domain-policy', decisions: ['D117'], index: { service: 'GrantStore (auth)' },
    title: 'App permission grants',
    description: 'The permissions each app installation holds. A missing grant denies. Changed with `aura grant|revoke perms` or in Settings. Listed here; the domain service owns the records (D117: indexed, never copied).',
    type: 'record', default: null, source: 'record', record: GRANT_KEY_DOC, restartRequired: false, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.1); index provider beta.1',
  },
  {
    id: 'grants.tools', class: 'domain-policy', decisions: ['D117'], index: { service: 'capability service (capabilities)' },
    title: 'Tool grants',
    description: 'The shared CLI tools each app may use, provisioned as its allowlist (/aura/my-tools). Changed with `aura grant|revoke caps`. Listed here; the domain service owns the records (D117: indexed, never copied).',
    type: 'record', default: null, source: 'record', record: 'capability tool grants', restartRequired: false, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.1); index provider beta.1',
  },
  {
    id: 'mounts', class: 'domain-policy', decisions: ['D117'], index: { service: 'MountManager (app-manager)' },
    title: 'App mounts',
    description: 'Live mounts of one app\'s files into another: read-only unless granted writable, container sandboxes and the apps.mount permission only. Changed with `aura mount`. Listed here; the domain service owns the records (D117: indexed, never copied).',
    type: 'record', default: null, source: 'record', record: 'mount records', restartRequired: false, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.1); index provider beta.1',
  },
  {
    id: 'terminal.type-review', class: 'domain-policy', decisions: ['D117', 'D29'], index: { service: 'app installations (app-hosts)', route: '/api/admin/apps/type-review' },
    secure: true,
    openByDecision: { decision: 'D29', reason: 'RQ13 (owner): off by default and listed; the owner can turn it on per installation.' },
    weakens: 'Agents type into the Terminal (type_text) without the human review dialog by default.',
    title: 'Terminal type review',
    description: 'Per installation of the System Terminal: whether type_text asks a human to review the text first (the review '
      + 'dialog by default, its tools listed). Owner-only at fresh, never by the Terminal or its agents: `aura admin app '
      + 'set-type-review <app> on|off` (future permission app.type-review.set, D124). The kernel hands it to the start '
      + '(AURA_TERM_TYPE_REVIEW=1) after every value the app or its user controls; an invalid stored value means on. Off by '
      + 'default. Listed here; the installation record owns it (D117: indexed, never copied). Applies at the next start.',
    type: 'record', default: null, source: 'record', record: `${APP_INSTALLATION_KEY_DOC} typeReview`, restartRequired: true, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.8)',
  },
  {
    id: 'grants.context', class: 'domain-policy', decisions: ['D117'], index: { service: 'ContextStore and CredentialVault (context)' },
    title: 'Context grants',
    description: 'Which Context keys, secrets and credentials each installation may read (context.read, context.key). Changed with `aura grant ctx` or in Settings. Listed here; the domain service owns the records (D117: indexed, never copied).',
    type: 'record', default: null, source: 'record', record: 'grant: context.read, context.key', restartRequired: false, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.1); index provider beta.1',
  },
  {
    id: 'grants.home-private', class: 'domain-policy', decisions: ['D117'], index: { service: 'HomeResolver (homes)' },
    title: 'Private Home access',
    description: 'Which apps may mount a user\'s Private Home (home.private). Changed per app with the owner\'s approval. Listed here; the domain service owns the records (D117: indexed, never copied).',
    type: 'record', default: null, source: 'record', record: 'grant: home.private', restartRequired: false, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.1); index provider beta.1',
  },
  {
    id: 'runtimes.overrides', class: 'domain-policy', decisions: ['D117'], index: { service: 'ARI runtimes (runtimes)' },
    title: 'Per-installation runtime overrides',
    description: 'The runtime one installation runs in when it differs from the default (part of the runtimes record). Changed with `aura runtime` or in Settings. Listed here; the domain service owns the records (D117: indexed, never copied).',
    type: 'record', default: null, source: 'record', record: 'user:policy:runtimes overrides', restartRequired: false, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.1); index provider beta.1',
  },
  {
    id: 'apphost.manifest-hosts', class: 'domain-policy', decisions: ['D117'], index: { service: 'AppHostRegistry (app-hosts)' },
    title: 'Manifest App Host names',
    description: 'The App Host names apps declare in their manifest and the owner accepted. Changed by the app\'s install or update approval. Listed here; the domain service owns the records (D117: indexed, never copied).',
    type: 'record', default: null, source: 'record', record: APP_MANIFEST_HOSTS_KEY, restartRequired: false, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.1); index provider beta.1',
  },
  {
    id: 'apps.enabled', class: 'domain-policy', decisions: ['D117'], index: { service: 'AppManager (app-manager)' },
    title: 'Enabled apps',
    description: 'Which installed apps are enabled. Changed with `aura enable|disable app` or in Settings. Listed here; the domain service owns the records (D117: indexed, never copied).',
    type: 'record', default: null, source: 'record', record: `${ENABLED_KEY.ns}:${ENABLED_KEY.key}`, restartRequired: false, change: 'fresh',
    since: '2026-11-30', phase: 'alpha (D117.1); index provider beta.1',
  },
].map((o) => Object.freeze(o as SecurityOption)));

/** A user id as a per-user policy key names it (`<id>@<userId>`). */
const PER_USER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** An option by id; `<id>@<userId>` names a `perUser` option's value for one user. */
export const securityOption = (id: string): SecurityOption | undefined => {
  const at = id.indexOf('@');
  if (at < 0) return SECURITY_OPTIONS.find((o) => o.id === id);
  const base = SECURITY_OPTIONS.find((o) => o.id === id.slice(0, at));
  return base?.perUser && PER_USER_ID.test(id.slice(at + 1)) ? base : undefined;
};

/** D117: stable control ids (`deploy.*`, `inv.*`, `<domain>.*`; the existing unprefixed ids stay). */
export const SECURITY_CONTROL_ID = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/;

/** D117: an entry's class; absent means `control` (back-compat). */
export const securityEntryClass = (o: SecurityOption): SecurityEntryClass => o.class ?? 'control';

/** D117: an enum's values, weakest to strictest (`order`, else `values`). */
export const securityOrder = (o: SecurityOption): readonly string[] => o.order ?? o.values ?? [];

/** D117 (Q3): the value a missing-after-setup, tampered or unreadable configuration means. */
export function failClosedValue(o: SecurityOption): SecurityOptionValue {
  if (o.failClosedFrom) return null;
  if (o.failClosed !== undefined) return o.failClosed;
  if (o.order?.length) return o.order[o.order.length - 1]!;
  return o.secure !== undefined ? o.secure : o.default;
}

/** D117: an id or alias the registry knows (for `@security-control` annotations). */
export function knownSecurityControlId(id: string): boolean {
  return SECURITY_OPTIONS.some((o) => o.id === id || (o.aliases ?? []).includes(id));
}

/** The ids a policy record may hold. */
export const POLICY_OPTION_IDS: readonly string[] = SECURITY_OPTIONS.filter((o) => o.source === 'policy').map((o) => o.id);

/** The stored values of the `policy` options; a missing id is its default. */
export type SecurityPolicy = Record<string, boolean | string>;

/** A valid value of a `policy` option from untrusted input, or undefined. */
export function parseOptionValue(option: SecurityOption, raw: unknown): boolean | string | undefined {
  if (option.type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') {
      const v = raw.trim().toLowerCase();
      if (['true', 'on', '1', 'yes'].includes(v)) return true;
      if (['false', 'off', '0', 'no'].includes(v)) return false;
    }
    return undefined;
  }
  // `aura admin security set <id> off|on` sends a boolean: an enum with an `off`/`on` value takes it.
  if (option.type === 'enum' && typeof raw === 'boolean') {
    const v = raw ? 'on' : 'off';
    return option.values?.includes(v) ? v : undefined;
  }
  if (option.type === 'enum' && typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    return option.values?.includes(v) ? v : undefined;
  }
  return undefined;
}

/** The policy values from a stored record: known ids with valid values only. */
export function parseSecurityPolicy(input: unknown): SecurityPolicy | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out: SecurityPolicy = {};
  for (const [id, raw] of Object.entries(input as Record<string, unknown>)) {
    const option = securityOption(id);
    if (!option || option.source !== 'policy') return null;
    const v = parseOptionValue(option, raw);
    if (v === undefined) return null;
    out[id] = v;
  }
  return out;
}

/**
 * An `env` value as its read point parses it: unset or empty is the default;
 * an enum is trimmed and lowercased, anything unknown is the default.
 */
export function envOptionValue(option: SecurityOption, raw: string | undefined): { value: SecurityOptionValue; valid: boolean } {
  const text = (raw ?? '').trim();
  if (option.type === 'list') {
    return { value: text.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean), valid: true };
  }
  if (text === '') return { value: option.default, valid: true };
  if (option.type === 'enum') {
    const v = text.toLowerCase();
    return option.values?.includes(v) ? { value: v, valid: true } : { value: option.default, valid: false };
  }
  if (option.type === 'boolean') {
    const v = parseOptionValue(option, text);
    return v === undefined ? { value: option.default, valid: false } : { value: v, valid: true };
  }
  return { value: option.default, valid: true };
}

/** The value of one `env` option in this process. */
export function securityEnvValue(id: string, env: Record<string, string | undefined> = process.env): SecurityOptionValue {
  const option = securityOption(id);
  if (!option?.env) throw new Error(`not an env security option: ${id}`);
  return envOptionValue(option, env[option.env]).value;
}

export interface EffectiveSecurityOption extends SecurityOption {
  value: SecurityOptionValue;
  /** `default`, `policy`, `env AURA_X`, `record user:policy:…`, `file /data/aura/…` or `reserved`. */
  effectiveSource: string;
  writable: boolean;
  /** An env value that is not one of `values`: the default applies (its read point logs it). */
  invalidEnv?: true;
  /** `envStricterOnly`: a host value that was not applied (weaker than the stored value, or unknown). */
  envIgnored?: true;
  /** D117.9: what the host holds when it is not what runs (an invalid env value, or one ignored as weaker). */
  configured?: SecurityOptionValue;
  /** D117.9: the effective value is weaker than `secure` (and not an open-by-decision default; `isWeakened`). */
  weakened?: true;
  /** D117 (Q3): the configuration was missing after setup, tampered or unreadable, so `failClosed` runs. */
  failedClosed?: 'missing' | 'tampered' | 'unreadable';
}

/** A `file` option's switch file, or null when it is missing or unreadable. */
export type SecurityOptionFileReader = (file: string) => string | null;

const readDataFile: SecurityOptionFileReader = (file) => {
  try { return readFileSync(join(process.env['AURA_DATA_DIR'] ?? '/data', file), 'utf8'); } catch { return null; }
};

/**
 * Every option's effective value and where it comes from. A host variable
 * wins; then the policy record or the switch file; then the default.
 */
export function resolveSecurityOptions(
  policy: SecurityPolicy,
  env: Record<string, string | undefined> = process.env,
  readFile: SecurityOptionFileReader = readDataFile,
  opts: { failedClosed?: 'missing' | 'tampered' | 'unreadable'; probes?: Readonly<Record<string, SecurityOptionValue>> } = {},
): EffectiveSecurityOption[] {
  const resolved = resolveEach(policy, env, readFile, opts.probes ?? {});
  if (!opts.failedClosed) return resolved;
  // D117.5: the policy record is missing after setup, tampered or unreadable; `policy` holds the fail-closed values.
  const why = opts.failedClosed;
  return resolved.map((o) => (o.source === 'policy' && o.effectiveSource === 'policy'
    ? { ...o, effectiveSource: `failed-closed (${why})`, failedClosed: why } : o));
}

const sameValue = (a: SecurityOptionValue | undefined, b: SecurityOptionValue | undefined): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * D117.9 (the weakened view, RQ11): the effective value of a control or deployment entry is
 * weaker than its `secure` baseline. Not weakened: an entry without `secure` (domain policy,
 * invariants, operational), a reserved one, and an open-by-decision entry at its listed default
 * (the owner decision keeps it open; it is listed as such). An approval-gated value is its
 * `secure` itself (`app-root-execution` approve, RQ11).
 */
export function isWeakened(o: SecurityOption, value: SecurityOptionValue): boolean {
  const cls = securityEntryClass(o);
  if ((cls !== 'control' && cls !== 'deployment') || o.secure === undefined || o.source === 'reserved' || o.source === 'fixed') return false;
  if (value === null && o.source === 'deployment') return false;
  if (sameValue(value, o.secure)) return false;
  if (o.openByDecision && sameValue(value, o.default)) return false;
  // An ordered enum stricter than `secure` is not weaker.
  const order = securityOrder(o);
  if (order.length && typeof value === 'string' && typeof o.secure === 'string' && order.indexOf(value) > order.indexOf(o.secure)) return false;
  return true;
}

/** D117.9: `weakened` and `configured` on one resolved entry. */
function withView(o: EffectiveSecurityOption, env: Record<string, string | undefined>): EffectiveSecurityOption {
  const raw = o.env ? (env[o.env] ?? '').trim() : '';
  // What the host holds but does not run (an invalid or a weaker-only env value).
  const configured = (o.invalidEnv || o.envIgnored) && raw !== '' ? { configured: raw } : {};
  return { ...o, ...configured, ...(isWeakened(o, o.value) ? { weakened: true as const } : {}) };
}

function resolveEach(
  policy: SecurityPolicy, env: Record<string, string | undefined>, readFile: SecurityOptionFileReader,
  probes: Readonly<Record<string, SecurityOptionValue>>,
): EffectiveSecurityOption[] {
  return resolveRaw(policy, env, readFile, probes).map((o) => withView(o, env));
}

function resolveRaw(
  policy: SecurityPolicy, env: Record<string, string | undefined>, readFile: SecurityOptionFileReader,
  probes: Readonly<Record<string, SecurityOptionValue>>,
): EffectiveSecurityOption[] {
  return SECURITY_OPTIONS.map((o) => {
    // D117.9: a deployment entry's value is what its probe read (security/deployment.ts); none given: unknown (null).
    if (o.source === 'deployment') {
      const v = probes[o.id];
      return v === undefined ? { ...o, value: null, effectiveSource: 'probe unavailable', writable: false }
        : { ...o, value: v, effectiveSource: `probe ${o.probe ?? o.id}`, writable: false };
    }
    const writable = o.source === 'policy';
    if (o.envStricterOnly) return stricterOnly(o, policy, env, writable, readFile);
    if (o.env && (env[o.env] ?? '').trim() !== '') {
      const { value, valid } = envOptionValue(o, env[o.env]);
      return { ...o, value, effectiveSource: `env ${o.env}`, writable, ...(valid ? {} : { invalidEnv: true as const }) };
    }
    if (o.source === 'policy' && policy[o.id] !== undefined) {
      return { ...o, value: policy[o.id]!, effectiveSource: 'policy', writable };
    }
    if (o.source === 'record') return { ...o, value: o.default, effectiveSource: `record ${o.record}`, writable };
    if (o.source === 'file' && o.file) {
      const v = (readFile(o.file) ?? '').trim();
      if (o.values?.includes(v)) return { ...o, value: v, effectiveSource: `file /data/${o.file}`, writable };
    }
    if (o.source === 'reserved') return { ...o, value: o.default, effectiveSource: 'reserved', writable };
    if (o.source === 'fixed') return { ...o, value: o.default, effectiveSource: 'fixed', writable };
    return { ...o, value: o.default, effectiveSource: 'default', writable };
  });
}

/** A policy option whose host variable may only tighten it (`envStricterOnly`). */
function stricterOnly(
  o: SecurityOption, policy: SecurityPolicy, env: Record<string, string | undefined>, writable: boolean,
  readFile: SecurityOptionFileReader,
): EffectiveSecurityOption {
  const values = securityOrder(o);
  // The stored value: the sealed policy record, or (D117.10, system-mode) the switch file.
  const fileValue = o.source === 'file' && o.file ? (readFile(o.file) ?? '').trim() : undefined;
  const stored = o.source === 'file' ? fileValue : policy[o.id];
  const base = stored !== undefined && values.includes(stored as string)
    ? { ...o, value: stored as string, effectiveSource: o.source === 'file' ? `file /data/${o.file}` : 'policy', writable }
    : { ...o, value: o.default, effectiveSource: 'default', writable };
  const raw = (o.env ? env[o.env] ?? '' : '').trim();
  if (raw === '') return base;
  const v = raw.toLowerCase();
  if (!values.includes(v)) return { ...base, invalidEnv: true, envIgnored: true };
  if (values.indexOf(v) > values.indexOf(base.value as string)) return { ...o, value: v, effectiveSource: `env ${o.env}`, writable };
  return values.indexOf(v) < values.indexOf(base.value as string) ? { ...base, envIgnored: true } : base;
}

/** A `perUser` option's value for one user: their own `<id>@<userId>` if set and valid, else the option's value. */
export function securityPolicyValueFor(
  policy: SecurityPolicy, id: string, userId: string | undefined, env: Record<string, string | undefined> = process.env,
): SecurityOptionValue {
  const option = securityOption(id);
  if (option?.perUser && userId) {
    const own = parseOptionValue(option, policy[`${id}@${userId}`]);
    if (own !== undefined) return own;
  }
  return securityPolicyValue(policy, id, env);
}

/** The effective value of one `policy` option (a host variable wins; `envStricterOnly`: only when stricter). */
export function securityPolicyValue(
  policy: SecurityPolicy, id: string, env: Record<string, string | undefined> = process.env,
): SecurityOptionValue {
  const found = resolveSecurityOptions(policy, env).find((o) => o.id === id);
  if (!found) throw new Error(`unknown security option: ${id}`);
  return found.value;
}
