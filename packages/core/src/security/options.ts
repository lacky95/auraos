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
 * `envStricterOnly` (access-enforce): there the host variable may only make
 * the value stricter (later in `values`), never weaker.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type SecurityOptionSource = 'policy' | 'env' | 'record' | 'file' | 'reserved' | 'fixed';
/** D117 (Central Security Registry): the class of an entry; absent = `control`. */
export type SecurityEntryClass = 'control' | 'invariant';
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
   * `policy` enums whose `values` run weakest to strictest: the host variable
   * (`env`) applies only when it is stricter than the stored value; a weaker
   * or unknown one is ignored (`envIgnored`). The sealed record is the
   * authority, so nothing on the host can quietly weaken it.
   */
  envStricterOnly?: true;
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

/** The access mode (D36): a policy option since the 2026-11-30 access-enforcement incident. */
export const ACCESS_ENFORCE_OPTION = 'access-enforce';

/**
 * D120 invariant: the Context key names a per-installation Context key grant
 * (`context.key:<KEY|PREFIX_*>`) never reaches. A wildcard never matches one,
 * and neither an exact grant nor a wildcard selector may name one: the
 * kernel's own env (`AURA_*`, `APP_*`, `OS_API_BASE`, the identity and the
 * process env a spawn sets) and loader/runtime hooks (`LD_*`, `NODE_OPTIONS`,
 * …). An entry ending in `_` is a prefix, every other entry one exact name.
 */
export const CONTEXT_PROTECTED_KEYS_INVARIANT = 'inv.context-protected-keys';
export const CONTEXT_PROTECTED_KEYS: readonly string[] = Object.freeze([
  'AURA_', 'APP_', 'LD_', 'DOCKER_',
  'OS_API_BASE', 'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'HOSTNAME', 'PWD', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL',
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_ENV', 'PORT', 'TMPDIR',
]);

/** Whether a Context key name is protected (D120, `inv.context-protected-keys`). */
export function isProtectedContextKey(key: string): boolean {
  return CONTEXT_PROTECTED_KEYS.some((p) => (p.endsWith('_') ? key.startsWith(p) : key === p));
}

/** The host switch behind the proot runtime (`AURA_USE_PROOT`, D92). */
export const PROOT_HOST = 'proot-host';

export const SECURITY_OPTIONS: readonly SecurityOption[] = Object.freeze([
  {
    id: INTERFACE_GRANTS_OPTION,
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
    title: 'Require HTTPS for password confirmations',
    description: 'Off (default): a password confirmation ("fresh" approval) works in the AuraOS desktop dialog over plain HTTP too, '
      + 'and the password then crosses the network unencrypted. On: it needs HTTPS, or the host command `aura approve <id>`. '
      + 'Turn it on if AuraOS is reachable from networks you do not trust.',
    type: 'boolean', default: false, source: 'policy', restartRequired: false, change: 'fresh',
    since: '2026-11-26', phase: '3a (D63)',
  },
  {
    id: 'password-policy',
    title: 'Password policy',
    description: 'The rules for new and changed passwords: minimum length, character types, different from the username. '
      + 'Existing passwords stay valid. Changed in Settings → Users & Identities → Global.',
    type: 'record', default: null, source: 'record', record: 'user:policy:password', restartRequired: false, change: 'fresh',
    since: '2026-11-24', phase: '3a',
  },
  {
    id: ACCESS_ENFORCE_OPTION,
    title: 'Access enforcement',
    description: 'What the route access manifest does. enforce (default): what the manifest denies is refused. '
      + 'report: every decision is counted in `aura admin access-report`, nothing is refused because of it. off: no access '
      + 'report either. report and off turn the access policy\'s authorization off for everyone (any signed-in caller or app '
      + 'token reaches routes without their own check); authentication stays: anonymous callers are refused outside the '
      + 'public routes in every mode. The desktop, `aura status` and the diagnostics warn while it is not enforce. Fail-closed: no or a damaged record, an update, a restart or a recreated '
      + 'container is enforce. The host variable AURA_ACCESS_ENFORCE may only make it stricter. App Host gateway calls '
      + 'and the security, approval and password routes are protected in every mode. `aura admin security set access-enforce`.',
    type: 'enum', values: ['off', 'report', 'enforce'], default: 'enforce', source: 'policy', env: 'AURA_ACCESS_ENFORCE',
    envStricterOnly: true, restartRequired: false, change: 'fresh',
    since: '2026-11-24', phase: '3a; owner policy, fail-closed, since the 2026-11-30 hotfix',
  },
  {
    id: 'lifecycle-strict',
    title: 'Lifecycle checks',
    description: 'How an app start treats a failed lifecycle check (health endpoint guard, declared hooks). '
      + 'warn (default): the app starts and the finding is reported. strict: the start is refused.',
    type: 'enum', values: ['warn', 'strict'], default: 'warn', source: 'env', env: 'AURA_LIFECYCLE_STRICT',
    restartRequired: true, change: 'fresh', since: '2026-11-25', phase: '3b',
  },
  {
    id: 'relay-strict',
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
    title: 'Host check',
    description: 'Which addresses the shell answers on (DNS rebinding protection). enforce (default): a malformed address, '
      + 'or a custom domain not in AURA_DESKTOP_HOSTS, is refused. report: it is served and logged.',
    type: 'enum', values: ['enforce', 'report'], default: 'enforce', source: 'env', env: 'AURA_HOST_POLICY',
    restartRequired: true, change: 'fresh', since: '2026-11-22', phase: '2',
  },
  {
    id: 'desktop-hosts',
    title: 'Custom desktop domains',
    description: 'Custom domains this AuraOS is opened at (comma-separated); their App Hosts follow. '
      + 'IP addresses, localhost and nip.io names need no entry. Empty (default): no custom domain is served.',
    type: 'list', default: [], source: 'env', env: 'AURA_DESKTOP_HOSTS',
    restartRequired: true, change: 'fresh', since: '2026-11-22', phase: '2',
  },
  {
    id: 'trusted-proxies',
    title: 'Trusted proxies',
    description: 'Peer addresses whose X-Forwarded-Proto, -Host and -For headers count (a TLS proxy in front of AuraOS). '
      + 'Empty (default): nobody is trusted, so a request counts as HTTPS only when it really is.',
    type: 'list', default: [], source: 'env', env: 'AURA_TRUSTED_PROXIES',
    restartRequired: true, change: 'fresh', since: '2026-11-22', phase: '2',
  },
  {
    id: 'system-mode',
    title: 'System mode',
    description: 'developer (default until Phase 6): AuraOS runs from its /workspace checkout, `aura mount workspace` and '
      + '`aura dev rebuild|restart` work, and the desktop shows the "Developer mode" badge. normal: those are refused '
      + '(recorded and shown; the locked release comes with Phase 6). Turning it on needs the password; turning it off '
      + 'lists what differs from the release first. Settings → System, or `aura mode`.',
    type: 'enum', values: ['normal', 'developer'], default: 'developer', source: 'file', file: 'aura/system-mode',
    env: 'AURA_SYSTEM_MODE', restartRequired: false, change: 'fresh', since: '2026-11-25', phase: '4 (D60)',
  },
  {
    id: 'shell-mode',
    title: 'Shell mode',
    description: 'dev (default): the shell runs `astro dev` from source (Vite, HMR). prod: the shell\'s production build '
      + '(packages/shell/server.mjs), no dev server. Takes effect on the next `aura restart os`. `aura shell mode`; '
      + 'one approval click (D57).',
    type: 'enum', values: ['dev', 'prod'], default: 'dev', source: 'file', file: 'aura/shell-mode',
    env: 'AURA_SHELL_MODE', restartRequired: true, change: 'session', since: '2026-10-30', phase: 'early',
  },
  {
    id: 'runtimes',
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
    title: 'App identity (runAs, per installation)',
    description: 'How an installed app\'s processes run. app: as the installation\'s own app identity (uid 200000+), with no '
      + 'capabilities and no-new-privileges; its data is owned by that identity and its source stays root-owned. root: as before. '
      + 'Installations recorded before 5-apps run as root; new installations start as app (built-in apps stay root until the owner '
      + 'flips them). A failed app start is never retried as root. Changed per app with `aura admin apps run-as <app> app|root`; '
      + '`aura admin apps privileges` is the review (Phase 5, P5-3).',
    type: 'record', default: null, source: 'record', record: 'apphost:install:<installationId> runAs', restartRequired: false, change: 'fresh',
    since: '2026-11-26', phase: '5 (P5-3)',
  },
  {
    id: 'app-root-execution',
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
    id: PROOT_HOST,
    title: 'PRoot on this host',
    description: 'Whether the proot runtime can run apps at all. true (set in docker-compose): PRoot apps run wrapped in PRoot '
      + 'under their own app identity, with a narrowed view (no /workspace beyond the shared packages, no /run/context, no '
      + 'socket, their App Home, their own /tmp). Unset or false (default): the proot runtime is unavailable and a PRoot app '
      + 'start fails closed; PRoot never runs an app unwrapped in the AuraOS container (D75, D92).',
    type: 'boolean', default: false, source: 'env', env: 'AURA_USE_PROOT', restartRequired: true, change: 'fresh',
    since: '2026-11-26', phase: '5 (R2, D92)',
  },
  {
    id: 'runtime-install',
    title: 'Installable runtimes',
    description: 'Runtime modules beyond the built-in container and PRoot: a Nexus package of kind runtime, run out of '
      + 'process as a driver that speaks ARI, signed, installed and enabled by the owner at fresh. Not yet available: only '
      + 'the built-in runtimes exist, and a module whose ARI is newer than this AuraOS is refused (ARI §4.1-4.3, ARI-2).',
    type: 'enum', values: ['built-in-only'], default: 'built-in-only', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-11-26', phase: 'later (ARI §4.1)',
  },
  {
    id: 'aura-root',
    title: 'Root tab (`aura root`)',
    description: 'enabled (default): the owner can open a dedicated root tab (`aura root` in their own Terminal) with the '
      + 'Docker socket in that tab\'s session only, after a password approval, audited. disabled: `aura root` is refused '
      + '(a Zero Trust installation turns it off); a tab already open stays until it ends (`aura root end`).',
    type: 'enum', values: ['enabled', 'disabled'], default: 'enabled', source: 'policy',
    restartRequired: false, change: 'fresh', since: '2026-11-26', phase: '5 (D55, P5-4)',
  },
  {
    id: CONTEXT_PROTECTED_KEYS_INVARIANT,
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
    id: 'inv.interface-access-grant', class: 'invariant',
    title: 'An access: grant interface is reached only through an owner-approved interface grant',
    description: 'Any app may mark an http/mcp interface access: grant (manifest or runtime registration; default open, as '
      + 'before). Another app then reaches it only with a live interface.use grant the owner approved with the password '
      + '(exact address, the ticked tools, expiry, revocable; tools/list filtered, every tools/call checked, audited), and '
      + 'the app\'s other upstream paths only at the exact address of an open interface. A runtime registration is never '
      + 'less strict than what the app declares, and an app holding an interface grant registers its runtime interfaces '
      + 'as grant (it may expose granted tools). The Terminal\'s and the Console\'s MCP are grantable this way (owner '
      + 'decision B); their PTY, sessions and other routes stay owner-only. An invariant: listed here, never toggled (the '
      + 'interface-grants switch suspends every grant).',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'hotfix (D113)',
  },
  {
    id: 'inv.interface-relay-mandatory', class: 'invariant',
    title: 'Every call to an access: grant interface carries the shell\'s signed claim',
    description: 'The shell relays a call to an access: grant interface only with its relay claim, signed with the '
      + 'instance\'s per-start key; for a granted call the claim names the consumer app, its instance and the grant '
      + '(and, on a delegation chain, the original caller), so the provider knows its caller. No claim can be signed: '
      + 'the call is not forwarded. Providers check it (app-sdk grantedRelayServes); the direct address is not handed out. '
      + 'An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'hotfix (D113)',
  },
  {
    id: 'inv.interface-delegation-chain', class: 'invariant',
    title: 'A forwarded granted call gets the intersection of both grants',
    description: 'An app that forwards a call it serves under a grant (with the relay note, app-sdk onBehalfOfHeaders) '
      + 'reaches another app\'s access: grant interface only while the original caller holds a live grant to the '
      + 'forwarder\'s interface for that tool and the forwarder holds a live grant to the target, whose tools bound what '
      + 'passes; audited with both. Without the original caller\'s grant the call is refused; a relay note never reaches '
      + 'an open upstream. Limit: a forwarder using its own external credentials or files is trusted code. An invariant: '
      + 'listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'hotfix (D113)',
  },
  {
    id: 'inv.interface-grant-release', class: 'invariant',
    title: 'An app releases only its own interface grants',
    description: 'An app may give up its own interface grant (DELETE /api/interfaces/grants?appId=&name=, SDK '
      + 'interfaces.release): the subject is the verified calling app and the user its instance acts for, never a '
      + 'parameter (a for parameter is refused, a sidecar never), and only the calling installation\'s record. It is '
      + 'idempotent (nothing to release answers the same, whatever other apps hold), audited (interface.grant-released, '
      + 'the app as actor), and ends open MCP sessions and streams on the grant at once, like the owner\'s revoke. It '
      + 'only removes: no escalation, no transfer. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'hotfix (SMG track 2 decision 2)',
  },
  {
    id: 'inv.consumes-declaration-only', class: 'invariant',
    title: 'consumes[] declares intent; it never authorizes',
    description: 'consumes[] (an entry, or "*" for every provider) is a declaration: it feeds the resolution report, '
      + 'the undeclared signal and one precondition of an interface grant (the grant is suspended while undeclared). It '
      + 'never grants discovery (open to every verified app anyway), a tool, a call or a grant: an access: grant interface '
      + 'still needs the owner-approved grant of exactly that provider, interface and ticked tools (password, expiry, '
      + 'revocable, delegation.never, Terminal/Console rules). "*" is shown in the install, update and patch review, and '
      + 'adding it is an approval-relevant change. An invariant: listed here, never toggled.',
    type: 'boolean', default: true, source: 'fixed',
    restartRequired: false, change: 'fresh', since: '2026-12-02', phase: 'hotfix (consumes wildcard)',
  },
  {
    id: 'access-profile',
    title: 'Access profile',
    description: 'Open (the alpha) or Zero Trust (every app call needs an explicit grant). Not yet available: '
      + 'a future installer option (5.11).',
    type: 'enum', values: ['open', 'zero-trust'], default: 'open', source: 'reserved',
    restartRequired: false, change: 'fresh', since: '2026-11-26', phase: 'later',
  },
].map((o) => Object.freeze(o as SecurityOption)));

export const securityOption = (id: string): SecurityOption | undefined => SECURITY_OPTIONS.find((o) => o.id === id);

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
): EffectiveSecurityOption[] {
  return SECURITY_OPTIONS.map((o) => {
    const writable = o.source === 'policy';
    if (o.envStricterOnly) return stricterOnly(o, policy, env, writable);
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
): EffectiveSecurityOption {
  const values = o.values ?? [];
  const stored = policy[o.id];
  const base = stored !== undefined && values.includes(stored as string)
    ? { ...o, value: stored as string, effectiveSource: 'policy', writable }
    : { ...o, value: o.default, effectiveSource: 'default', writable };
  const raw = (o.env ? env[o.env] ?? '' : '').trim();
  if (raw === '') return base;
  const v = raw.toLowerCase();
  if (!values.includes(v)) return { ...base, invalidEnv: true, envIgnored: true };
  if (values.indexOf(v) > values.indexOf(base.value as string)) return { ...o, value: v, effectiveSource: `env ${o.env}`, writable };
  return values.indexOf(v) < values.indexOf(base.value as string) ? { ...base, envIgnored: true } : base;
}

/** The effective value of one `policy` option (a host variable wins; `envStricterOnly`: only when stricter). */
export function securityPolicyValue(
  policy: SecurityPolicy, id: string, env: Record<string, string | undefined> = process.env,
): SecurityOptionValue {
  const found = resolveSecurityOptions(policy, env).find((o) => o.id === id);
  if (!found) throw new Error(`unknown security option: ${id}`);
  return found.value;
}
