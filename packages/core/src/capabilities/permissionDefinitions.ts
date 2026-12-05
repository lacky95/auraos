/**
 * The canonical permission definition registry (D129, ARCH-REVIEW B5, D9
 * batch K): every permission AuraOS knows, as data, in one place. It
 * DEFINES permissions and their metadata; it never grants one (defined ≠
 * requested ≠ granted ≠ effective, D129).
 *
 * Everything else derives from it:
 *   - manifest validation: `BUILTIN_PERMISSIONS`, `isKnownPermission`,
 *     `closestPermission` (D105 Pass B, `aura dev validate`, manifest edits)
 *   - the manifest gate: `PermissionManager.hasPermission` and
 *     `ENFORCED_PERMISSIONS` (permissions/PermissionManager.ts)
 *   - the owner's grants: `PRIVILEGED_PERMISSIONS` and the `*_PERMISSION_RE`
 *     families (auth/privileged.ts), `GRANTABLE_PERMISSIONS`, the legacy
 *     aliases and retired names (auth/GrantStore.ts)
 *   - app composition: `APP_ACCESS_PERMISSIONS` (auth/appAccess.ts)
 *   - the install review's high-risk names: `INSTALL_RISK_PERMISSIONS`
 *     (auth/privileged.ts, D139)
 *   - the docs: apps/com.aura.docs/scripts/gen-reference.mjs reads this file
 *
 * The decision (`declarationDecision`) is the declaration half of
 * `Authorizer.authorize`; the Authorizer adds the owner's grant for the
 * grant-bearing classes, and `PermissionManager.hasPermission` answers only
 * the classes a declaration alone decides. There is no auto-grant: a name
 * this registry does not define is refused on every path (D117: no silent
 * fallbacks), and so is a defined one the app does not declare.
 *
 * Leaf contract (dep-check `contract-leaf`): no runtime imports, plain data
 * plus pure functions, so manifest validation (Foundation), auth, the shell
 * and the docs generator can all read it. Only erasable TypeScript syntax:
 * the docs generator loads it with Node's type stripping, without a build.
 */
import type { AuraErrorBody } from '../errors/contracts.js';

/**
 * How a permission is authorized.
 *
 *   declared          declaring it in `permissions[]` is enough
 *   install-approved  declaring it is enough to hold it; the install, update
 *                     and admin reviews name it as high-risk and ask the
 *                     owner's password (D9, D139)
 *   privileged        `permissions[]` only REQUESTS it: it counts with the
 *                     owner's GrantStore grant
 *   owner-grant       only the owner's grant (setup, admin, approvals): an
 *                     app does not declare it in `permissions[]`
 *   app-access        D104: requested in `permissions[]`, granted per target app
 *   user-grant        I.2: a user's own app permission, held by a `user` subject only
 */
export type PermissionClass = 'declared' | 'install-approved' | 'privileged' | 'owner-grant' | 'app-access' | 'user-grant';

/** The classes a declaration alone decides (`PermissionManager.hasPermission` answers these). */
export const DECLARATION_CLASSES: readonly PermissionClass[] = Object.freeze(['declared', 'install-approved']);
/** The classes that count only with the owner's grant (GrantStore). */
export const GRANT_CLASSES: readonly PermissionClass[] = Object.freeze(['privileged', 'owner-grant', 'app-access']);

/** One named permission. */
export interface PermissionDefinition {
  readonly id: string;
  readonly class: PermissionClass;
  /** What it gates and how it is granted: the docs page's words. */
  readonly docs: string;
  /** Deprecated: the current name. Accepted in `permissions[]` and by the grant routes as that name. */
  readonly aliasOf?: string;
}

/** A family of permissions with one name pattern (one grant per key, topic, installation, …). */
export interface PermissionFamilyDefinition {
  /** The exported constant the pattern is published as (auth/privileged.ts, GrantStore.ts). */
  readonly name: string;
  readonly pattern: RegExp;
  /** The names as people write them, e.g. `context.read:<KEY>`. */
  readonly display: string;
  readonly class: PermissionClass;
  /** Whether an app may write it in `permissions[]` (the manifest's families, `isKnownPermission`). */
  readonly declarable: boolean;
  readonly docs: string;
}

// ── named permissions (the order is the docs page's and `aura app perm`'s) ───

/**
 * Every named permission. An app declares them in `permissions[]`
 * (`BUILTIN_PERMISSIONS` is exactly this list's ids).
 */
export const PERMISSION_DEFINITIONS = [
  { id: 'storage.read', class: 'declared', docs: 'Read your app\'s values with `osClient.storage` (per user by default, `.shared` for all users).' },
  { id: 'storage.write', class: 'declared', docs: 'Write your app\'s values with `osClient.storage`.' },
  { id: 'network.internet', class: 'declared', docs: 'Declares that the app reaches the internet. Informational in the alpha: no check reads it.' },
  { id: 'network.local', class: 'declared', docs: 'Declares that the app reaches the local network. Informational in the alpha: no check reads it.' },
  {
    id: 'system.notifications', class: 'declared',
    docs: 'Send notifications (POST /api/notifications with the instance token). Declaring it is enough.',
  },
  {
    id: 'notifications.locked', class: 'privileged',
    docs: 'Request Locked notifications (the user can\'t dismiss them). Privileged: takes effect only once an admin grants it '
      + '(`aura grant notif-perms <app> locked` or Settings → Notifications & access). Without the grant a Locked request '
      + 'is downgraded to Simple with a warning.',
  },
  {
    id: 'notifications.popup', class: 'privileged',
    docs: 'Request dialogue pop-ups. Privileged like `notifications.locked`; without the grant `popup` is turned off with a warning.',
  },
  {
    id: 'notifications.read', class: 'privileged',
    docs: 'Request read access to OTHER senders\' notifications (phase 5). Every app reads its own anyway. Privileged: an admin '
      + 'grants it with an explicit scope (apps / senders / all; secret items only with includeSecret) — '
      + '`aura grant nperm <app> read --scope app:<id>|sender:<key>|all`.',
  },
  {
    id: 'notifications.systemModal', class: 'privileged',
    docs: 'Request system modals (phase 6): `scope:\'system\'` + `blocking:true` blocks the whole Aura shell until answered. '
      + 'Privileged: off until an admin grants it (`aura grant nperm <app> systemModal`); without it the request is downgraded '
      + 'with a warning. The app stays the sender ("Requested by <App>"), and the user can always force-hide it.',
  },
  {
    id: 'notifications.desktopModal', class: 'privileged', aliasOf: 'notifications.systemModal',
    docs: 'Deprecated (phase 6 rename): the old name of `notifications.systemModal`; still accepted.',
  },
  {
    id: 'terminal.embed', class: 'privileged',
    docs: 'Embed the owner\'s System Terminal (D25, 5.16): create Terminal sessions (OPEN_TERMINAL `background`), show the ones '
      + 'it created in its own iframe (`/api/terminal/embed`) and close them. Privileged: takes effect only once the owner grants it '
      + '(`aura grant notif-perms <app> terminal.embed`), and revoking it ends every session grant at once. Never typing or running '
      + 'a command (the OPEN_TERMINAL `command` extra stays the Terminal\'s own).',
  },
  {
    id: 'terminal.sessions.list', class: 'privileged',
    docs: 'List the metadata of every Terminal session (`/api/terminal/sessions`). Privileged like `terminal.embed`.',
  },
  {
    id: 'terminal.screen.read', class: 'privileged',
    docs: 'Programmatic screen access to the owner\'s Terminal (5.16), together with `terminal.sessions.list`: what a listed '
      + 'session\'s screen shows, as derived facts (`/api/terminal/sessions/screen`: a program says it is busy), never the rows. '
      + 'Privileged like `terminal.embed`.',
  },
  {
    id: 'terminal.sessions.input', class: 'privileged',
    docs: 'Programmatic input into the owner\'s Terminal (5.16), together with `terminal.sessions.list`: type text and send keys '
      + 'into a listed session (`POST /api/terminal/sessions/input`). It acts as the owner, so every call is audited. Privileged '
      + 'like `terminal.embed`.',
  },
  {
    id: 'terminal.fs.read', class: 'privileged',
    docs: 'The Terminal filesystem API (D115, `POST /api/terminal/sessions/fs`): list, stat and read files in a listed Terminal '
      + 'session, together with `terminal.sessions.list` (the write, move and delete grants follow). Ops run as the session\'s '
      + 'user in the session\'s own environment. A read needs no approval and reaches everything that user can read in their '
      + 'home, including their agents\' and tools\' credential files; kernel pseudo-filesystems (/proc, /sys, …) are never '
      + 'reached (`pseudo-filesystem`). Privileged like `terminal.embed`; every destructive op also needs the owner\'s '
      + 'approval, once per op. Independent of input, screen and embed. Not a filesystem boundary: an app that also holds '
      + '`terminal.sessions.input`, or any program in the session, can do the same through the shell.',
  },
  {
    id: 'terminal.fs.write', class: 'privileged',
    docs: 'Create and edit files and make folders in a listed Terminal session (D115), with `terminal.sessions.list`. Privileged.',
  },
  {
    id: 'terminal.fs.move', class: 'privileged',
    docs: 'Rename and move within one filesystem in a listed Terminal session (D115), with `terminal.sessions.list`. Privileged.',
  },
  {
    id: 'terminal.fs.delete', class: 'privileged',
    docs: 'Delete, and every destructive class (replace, truncate, a replacing move) in a listed Terminal session (D115), with '
      + '`terminal.sessions.list`. Privileged; each such op also needs the owner\'s approval.',
  },
  {
    id: 'user.confirm', class: 'declared',
    docs: 'Ask the owner to confirm an action in the shell\'s own dialog (`osClient.user.confirm`, D49). The app gets back only '
      + 'whether the owner confirmed and a single-use approval id; never a password. Declaring it is enough.',
  },
  {
    id: 'credentials.request', class: 'declared',
    docs: 'Ask the owner for a credential in the shell\'s own dialog (`osClient.credentials.request`, D56). The app gets back a '
      + 'handle, never the value; reading the value is a separate grant the owner gives with a fresh approval. Declaring it is enough.',
  },
  { id: 'system.clipboard', class: 'declared', docs: 'Clipboard access through the OS. Declaring it is enough.' },
  { id: 'system.overlay', class: 'declared', docs: 'Open free-flight activities (`presentation: flight`, manifest `flight`).' },
  { id: 'system.theme.broadcast', class: 'declared', docs: 'Broadcast theme changes to the OS. Declaring it is enough.' },
  { id: 'ipc.broadcast', class: 'declared', docs: 'Broadcast on the OS event bus. Declaring it is enough.' },
  {
    id: 'apps.mount', class: 'install-approved',
    docs: 'Mount another app\'s source (and optionally its /data) into this app\'s sandbox via `POST /api/instances/:id/mounts`. '
      + 'An app without it gets a 403. High-risk: the install review asks the owner\'s password.',
  },
  {
    id: 'apps.port', class: 'install-approved',
    docs: 'Expose another app\'s TCP port onto this app\'s loopback, or publish this app\'s port on the host, via '
      + '`POST /api/instances/:id/ports`. An app without it gets a 403. High-risk: the install review asks the owner\'s password.',
  },
  {
    id: 'apps.view', class: 'app-access',
    docs: 'Read ANOTHER app\'s pages and read-only API for the user (D104, app composition), from this app\'s server: '
      + '`osClient.apps.view(...)`. Declaring it only REQUESTS it: the owner grants it per target app (one click in the AuraOS '
      + 'dialog, or `aura grant perms <app> apps.view --target <target>`). GET/HEAD only, no socket; never a system app, an owner '
      + 'agent or an app that shows Terminal sessions. A target may refuse (`composition.view`).',
  },
  {
    id: 'apps.embed', class: 'app-access',
    docs: 'Show ANOTHER app\'s UI framed in this app\'s page, where the user works in it as in its own window (D104, app '
      + 'composition): `osClient.apps.embed(...)` from the page. Declaring it only REQUESTS it: the owner grants it per target app '
      + '(one click). The target must opt in (`composition.embed: "allow"`); never a system app, an owner agent or an app that '
      + 'shows Terminal sessions. This app never reaches the frame\'s DOM or credentials.',
  },
  {
    id: 'sidecars.spawn', class: 'declared',
    docs: 'Have the OS start sidecar containers for this app from its `services[]` templates (`POST /api/instances/:id/sidecars`, '
      + '`osSidecars()` in the SDK), plus list / delete / exec / logs on them. No docker tool needed.',
  },
  {
    id: 'sidecars.anyImage', class: 'install-approved',
    docs: 'Spawn an OS sidecar from an image that is NOT a `services[]` template. High-risk: the install review asks the owner\'s password.',
  },
  {
    id: 'sidecars.privileged', class: 'install-approved',
    docs: 'OS sidecars with `privileged`, `capabilities`, `devices` or `publish` — also when the template declares them. '
      + 'High-risk: the install review asks the owner\'s password.',
  },
  {
    id: 'sidecars.mounts', class: 'install-approved',
    docs: 'Manage cross-app mounts of this app\'s OWN sidecars at runtime (`/api/instances/:id/sidecars/:name/mounts`). Needs '
      + '`apps.mount` too: a sidecar can never see an app its app couldn\'t. High-risk: the install review asks the owner\'s password.',
  },
  {
    id: 'sidecars.tools', class: 'declared',
    docs: 'Grant / revoke tools of this app\'s OWN sidecars at runtime (`/api/instances/:id/sidecars/:name/tools`). A sidecar '
      + 'still gets at most the app\'s own `tools[]`. Template `services[].tools` need nothing extra.',
  },
  {
    id: 'sidecars.manageAll', class: 'declared',
    docs: 'Let this app\'s OS sidecars (those with `inheritIdentity`) manage EVERY OS sidecar of their instance. Without it a '
      + 'sidecar may only manage the sidecars it spawned itself (and theirs). The app itself is never limited.',
  },
] as const satisfies readonly PermissionDefinition[];

type Def = typeof PERMISSION_DEFINITIONS[number];
/** The ids of the named permissions of these classes (aliases excluded), with their literal types. */
type IdsOf<C extends PermissionClass> = Exclude<Extract<Def, { class: C }>, { aliasOf: string }>['id'];
function idsOf<C extends PermissionClass>(...classes: C[]): readonly IdsOf<C>[] {
  return Object.freeze(PERMISSION_DEFINITIONS
    .filter((d) => (classes as readonly string[]).includes(d.class) && !('aliasOf' in d))
    .map((d) => d.id as IdsOf<C>));
}

// ── families ─────────────────────────────────────────────────────────────────

/** `data:<authority>:<perm>`: a content provider's read or write permission (manifest `dataProvider`). */
export const DATA_PROVIDER_PERMISSION_RE = /^data:[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+:[A-Za-z0-9._-]+$/;
/** `context.read:<KEY>` (stream C, Q7): GrantStore.ts `contextReadPermission`. */
export const CONTEXT_READ_PERMISSION_RE = /^context\.read:[A-Z_][A-Z0-9_]{0,127}$/;
/** `credential.read:<NAME>` (D56): GrantStore.ts `credentialReadPermission`. */
export const CREDENTIAL_READ_PERMISSION_RE = /^credential\.read:[A-Z_][A-Z0-9_]{0,63}$/;
/**
 * Writing an OS-wide KV topic (`/api/kv/os/<topic>`: the theme, keymap, lock
 * screen, notification settings, ...): one family of privileged permissions,
 * one per topic. Declaring it only requests it; the owner grants it. The
 * owner acting through system Settings (D45) is the owner and needs none.
 */
export const KV_OS_WRITE_PERMISSION_RE = /^system\.kv\.os\.[A-Za-z0-9_-]{1,128}\.write$/;
/** `home.private` / `home.private.sidecar:<name>` (D107-a, D108 P9): GrantStore.ts. */
export const HOME_PRIVATE_PERMISSION_RE = /^home\.private(\.sidecar:[a-z][a-z0-9-]{0,47})?$/;
/** `home.inherit.sidecar:<template>` (B12b): GrantStore.ts `homeInheritSidecarPermission`. */
export const HOME_INHERIT_SIDECAR_PERMISSION_RE = /^home\.inherit\.sidecar:[a-z][a-z0-9-]{0,47}$/;
/** `context.key:<selector>` (D120): GrantStore.ts `contextKeyGrantPermission`. */
export const CONTEXT_KEY_GRANT_PERMISSION_RE = /^context\.key:(?:[A-Z_][A-Z0-9_]{0,127}|[A-Z][A-Z0-9_]{1,62}_\*)$/;
/** `interface.use:<provider>/<interface>` (D112): GrantStore.ts `interfaceUsePermission`. */
export const INTERFACE_USE_PERMISSION_RE = /^interface\.use:([a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+)\/([a-z][a-z0-9-]{0,127})$/;
/**
 * A user's app permissions (I.2, C7): `app.use:<installationId>` and
 * `app.jump:<installationId>`, granted to a `user` subject only. Same pattern
 * as `credential.read:<NAME>`: one grant per installation.
 */
export const USER_APP_PERMISSION_RE = /^app\.(use|jump):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Every permission family (the order is the docs page's). */
export const PERMISSION_FAMILY_DEFINITIONS: readonly PermissionFamilyDefinition[] = Object.freeze([
  {
    name: 'DATA_PROVIDER_PERMISSION_RE', pattern: DATA_PROVIDER_PERMISSION_RE, display: 'data:<authority>:<permission>',
    class: 'declared', declarable: true,
    docs: 'A content provider\'s read or write permission (`dataProvider[].readPermission` / `writePermission`), declared by the reading or writing app.',
  },
  {
    name: 'CONTEXT_READ_PERMISSION_RE', pattern: CONTEXT_READ_PERMISSION_RE, display: 'context.read:<KEY>',
    class: 'privileged', declarable: true,
    docs: 'A key of the system Context reaching an app (stream C): one grant per app and key, OS-wide, given by the owner\'s install or update approval or directly. It counts only while the app also declares the key in `context[]`.',
  },
  {
    name: 'CREDENTIAL_READ_PERMISSION_RE', pattern: CREDENTIAL_READ_PERMISSION_RE, display: 'credential.read:<NAME>',
    class: 'privileged', declarable: true,
    docs: 'Reading the raw value of a credential in a user\'s vault (D56): one grant per app, credential and user, given on the owner\'s fresh approval. A handle alone never reads a value.',
  },
  {
    name: 'KV_OS_WRITE_PERMISSION_RE', pattern: KV_OS_WRITE_PERMISSION_RE, display: 'system.kv.os.<topic>.write',
    class: 'privileged', declarable: true,
    docs: 'Writing an OS-wide KV topic (`/api/kv/os/<topic>`: the theme, keymap, lock screen, notification settings, ...): one per topic. Declaring it only requests it; the owner grants it.',
  },
  {
    name: 'HOME_PRIVATE_PERMISSION_RE', pattern: HOME_PRIVATE_PERMISSION_RE, display: 'home.private, home.private.sidecar:<name>',
    class: 'owner-grant', declarable: false,
    docs: 'A user\'s Private Home for an app (D107-a, D108 P9): per user, pinned to the installation, given only on that user\'s forced and fresh setup approval.',
  },
  {
    name: 'HOME_INHERIT_SIDECAR_PERMISSION_RE', pattern: HOME_INHERIT_SIDECAR_PERMISSION_RE, display: 'home.inherit.sidecar:<template>',
    class: 'owner-grant', declarable: false,
    docs: 'A root installation\'s sidecar template gets the app\'s home (B12b): one grant per app and template, given by the owner only.',
  },
  {
    name: 'CONTEXT_KEY_GRANT_PERMISSION_RE', pattern: CONTEXT_KEY_GRANT_PERMISSION_RE, display: 'context.key:<KEY>, context.key:<PREFIX>_*',
    class: 'owner-grant', declarable: false,
    docs: 'A Context key (or every key of a prefix) for one app installation and one user (D120), given only on the owner\'s fresh approval; protected keys are never matched.',
  },
  {
    name: 'INTERFACE_USE_PERMISSION_RE', pattern: INTERFACE_USE_PERMISSION_RE, display: 'interface.use:<provider>/<interface>',
    class: 'owner-grant', declarable: false,
    docs: 'An app\'s use of one protected interface of another app (D112): per consumer, provider interface and user, with the approved tools and an expiry, given only on the owner\'s fresh approval.',
  },
  {
    name: 'USER_APP_PERMISSION_RE', pattern: USER_APP_PERMISSION_RE, display: 'app.use:<installationId>, app.jump:<installationId>',
    class: 'user-grant', declarable: false,
    docs: 'A user\'s app permissions (I.2, C7): open and start, or jump into, the user\'s own instance of one installation; granted to a user only.',
  },
]);

// ── reserved and retired names ───────────────────────────────────────────────

/**
 * Reserved permission namespaces (interface registry review R10, D98/D99):
 * no permission in them exists yet, and none is implied by a wildcard, a
 * role or a broad grant. `system.provider.*` is for the app-provided system
 * services (BT-S): providing or replacing the Interface Registry, the Event
 * System or the Scheduler is declared and activated by the owner through its
 * own mechanism, never by holding a permission named here.
 */
export const RESERVED_PERMISSION_NAMESPACES: readonly string[] = Object.freeze(['system.provider.']);
/** Named by a decision, not defined yet (D104 `apps.interact`): refused like any unknown name, with a hint. */
export const RESERVED_PERMISSIONS: readonly string[] = Object.freeze(['apps.interact']);
/**
 * Retired permission names: the feature they granted is gone, so a stored
 * grant of one grants nothing and GrantStore `migrateLegacy()` removes it once
 * (with an audit entry). The value says why.
 */
export const RETIRED_PERMISSIONS: Readonly<Record<string, string>> = Object.freeze({
  'terminal.agent.transcript.read': 'D96 RC1: the Terminal transcript route is removed',
});

// ── the derived lists ────────────────────────────────────────────────────────

/** Every named permission an app may declare in `permissions[]`. */
export const BUILTIN_PERMISSIONS = Object.freeze(PERMISSION_DEFINITIONS.map((d) => d.id)) as readonly Def['id'][];
/** Permissions that only take effect when the owner grants them (GrantStore). */
export const PRIVILEGED_PERMISSIONS = idsOf('privileged');
/** D104 app access levels that can be granted today. */
export const APP_ACCESS_PERMISSIONS = idsOf('app-access');
/** Declared permissions the install review names as high-risk (beyond the GrantStore-privileged ones). */
export const INSTALL_RISK_PERMISSIONS = idsOf('install-approved');
/**
 * Every named permission is enforced: undeclared means denied (no MVP
 * auto-grant since D9 batch K). Kept as a name for its callers; it is
 * `BUILTIN_PERMISSIONS`.
 */
export const ENFORCED_PERMISSIONS: readonly string[] = BUILTIN_PERMISSIONS;
/** Deprecated permission names → their current name. */
export const LEGACY_PERMISSION_ALIASES: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  PERMISSION_DEFINITIONS.flatMap((d) => ('aliasOf' in d ? [[d.id, d.aliasOf]] : [])),
));

/** The current name of a (possibly deprecated) permission. */
export function canonicalPermission(p: string): string {
  return LEGACY_PERMISSION_ALIASES[p] ?? p;
}

const BY_ID: ReadonlyMap<string, PermissionDefinition> = new Map(PERMISSION_DEFINITIONS.map((d) => [d.id, d as PermissionDefinition]));

/** What the registry says about one name: its class, and the definition or family it comes from. */
export interface PermissionLookup {
  permission: string;
  class: PermissionClass;
  declarable: boolean;
  definition?: PermissionDefinition;
  family?: PermissionFamilyDefinition;
}

/** The registry entry of `p` (a named permission first, then a family), or null for a name AuraOS does not define. */
export function lookupPermission(p: string): PermissionLookup | null {
  if (typeof p !== 'string') return null;
  const d = BY_ID.get(p);
  if (d) return { permission: p, class: d.class, declarable: true, definition: d };
  const f = PERMISSION_FAMILY_DEFINITIONS.find((x) => x.pattern.test(p));
  return f ? { permission: p, class: f.class, declarable: f.declarable, family: f } : null;
}

/** The class of `p`, or null when AuraOS does not define it. */
export const permissionClass = (p: string): PermissionClass | null => lookupPermission(p)?.class ?? null;

/** Whether AuraOS defines `p` in any class (the authorization paths refuse every other name). */
export const isDefinedPermission = (p: string): boolean => lookupPermission(p) !== null;

/**
 * Whether an app may declare `p` in `permissions[]` and AuraOS knows it (D105
 * Pass B: the catalogue check of `aura dev validate`, the contract report,
 * manifest edits). An unknown name grants nothing.
 */
export function isKnownPermission(p: string): boolean {
  return lookupPermission(p)?.declarable === true;
}

/** A permission only the owner grants (GrantStore accepts it; it counts only as a grant). */
export function isPrivilegedPermission(p: string): boolean {
  const c = lookupPermission(p);
  if (!c || c.definition?.aliasOf) return false;
  return c.class === 'privileged' || c.class === 'owner-grant' || c.class === 'app-access';
}

/** A D104 app access level that can be granted today. */
export function isAppAccessPermission(p: string): boolean {
  return (APP_ACCESS_PERMISSIONS as readonly string[]).includes(p);
}

// ── the declaration decision (one semantics for the gate and the Authorizer) ──

/**
 * What an app's `permissions[]` say about `permission`:
 *
 *   unknown      AuraOS defines no such permission: refused on every path
 *   undeclared   defined, not declared: refused (no auto-grant)
 *   declared     declared, and a declaration alone decides its class
 *   needs-grant  declared, and its class counts only with the owner's grant
 *                (the Authorizer checks the grant; the manifest gate refuses)
 *   not-declarable  a user's or owner-only grant: never decided by `permissions[]`
 *
 * `legacy` names the deprecated alias the app declared instead (it counts).
 * `declared` undefined: the app is unknown (nothing declared).
 */
export type DeclarationOutcome = 'unknown' | 'undeclared' | 'declared' | 'needs-grant' | 'not-declarable';
export interface DeclarationDecision {
  outcome: DeclarationOutcome;
  /** The permission as decided (its current name). */
  permission: string;
  class?: PermissionClass;
  legacy?: string;
}

export function declarationDecision(declared: readonly string[] | undefined, permission: string): DeclarationDecision {
  const p = canonicalPermission(permission);
  const c = lookupPermission(p);
  if (!c) return { outcome: 'unknown', permission: p };
  if (c.class === 'user-grant') return { outcome: 'not-declarable', permission: p, class: c.class };
  const list = declared ?? [];
  const legacy = list.find((x) => x !== p && canonicalPermission(x) === p);
  const has = list.includes(p) || !!legacy;
  const base = { permission: p, class: c.class, ...(legacy ? { legacy } : {}) };
  if (!has) return { outcome: 'undeclared', ...base };
  return { outcome: (DECLARATION_CLASSES as readonly string[]).includes(c.class) ? 'declared' : 'needs-grant', ...base };
}

// ── near misses and the structured refusal (D105) ────────────────────────────

/** The built-in permission an unknown name most likely means (at most two edits away), or null. */
export function closestPermission(p: string): string | null {
  return closestName(p, BUILTIN_PERMISSIONS);
}

/** The candidate a mistyped name most likely means (at most `max` edits away, ties: the first), or null. */
export function closestName(name: string, candidates: Iterable<string>, max = 2): string | null {
  let best: { name: string; d: number } | null = null;
  for (const c of candidates) {
    const d = editDistance(name, c, max);
    if (d <= max && (!best || d < best.d)) best = { name: c, d };
  }
  return best?.name ?? null;
}

/** Levenshtein distance, cut off above `max` (returns max + 1). */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** Where the docs list every permission. */
export const PERMISSIONS_DOCS = '/docs/reference/permissions';

/**
 * The structured refusal (D105, errors/contracts.ts) for a name AuraOS does
 * not define: nobody can grant it, so it carries no grant command, only the
 * near miss when there is one.
 */
export function unknownPermissionError(permission: string, subject?: string): AuraErrorBody {
  const p = String(permission);
  const near = closestPermission(p);
  const reserved = RESERVED_PERMISSIONS.includes(p) || RESERVED_PERMISSION_NAMESPACES.some((ns) => p.startsWith(ns));
  return {
    error: 'access-denied',
    reason: 'unknown-permission',
    category: 'not-grantable',
    permission: p,
    message: `'${p}' is not a permission AuraOS defines${reserved ? ' (reserved, not available yet)' : Object.prototype.hasOwnProperty.call(RETIRED_PERMISSIONS, p) ? ' (retired)' : ''}`
      + `${subject ? `: refused for ${subject}` : ''}; it is never granted.`,
    docs: PERMISSIONS_DOCS,
    ...(near ? { suggest: [near], hint: `did you mean '${near}'?` } : {}),
  };
}

/** Logs a permission refusal as one structured line (D105): `[Permission] DENY {json}`. */
export function logPermissionRefusal(body: AuraErrorBody & { subject?: string }): void {
  console.warn(`[Permission] DENY ${JSON.stringify(body)}`);
}
