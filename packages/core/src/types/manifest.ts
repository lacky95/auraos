import { HOST_NAME_RE, RESERVED_HOST_NAMES, isValidHostName } from './hostRules.js';
import { z } from 'zod';
import { ZOD3 } from './zodCompat.js';
import {
  EnvValueSchema, HomeEnvironmentsSchema, ProfileDeclarationSchema, SetupDeclarationSchema, SIDECAR_HOMES, setupManifestIssues,
} from './setupManifest.js';

/**
 * Permission strings. Accepts built-in well-known values (storage.read, etc.) AND
 * dynamic content-provider permissions in the form `data:<authority>:<perm-name>`.
 * Validation is permissive (just a string) — semantic checks live in PermissionManager.
 */
export const BUILTIN_PERMISSIONS = [
  'storage.read',
  'storage.write',
  'network.internet',
  'network.local',
  /**
   * Send notifications (POST /api/notifications with the instance token).
   * ENFORCED: declaring it is enough.
   */
  'system.notifications',
  /**
   * Request Locked notifications (the user can't dismiss them). Privileged:
   * takes effect only once an admin grants it (`aura grant notif-perms <app> locked`
   * or Settings → Notifications & access). Without the grant a Locked request
   * is downgraded to Simple with a warning.
   */
  'notifications.locked',
  /**
   * Request dialogue pop-ups. Privileged like `notifications.locked`; without
   * the grant `popup` is turned off with a warning.
   */
  'notifications.popup',
  /**
   * Request read access to OTHER senders' notifications (phase 5). Every app
   * reads its own anyway. Privileged: an admin grants it with an explicit
   * scope (apps / senders / all; secret items only with includeSecret) —
   * `aura grant nperm <app> read --scope app:<id>|sender:<key>|all`.
   */
  'notifications.read',
  /**
   * Request system modals (phase 6): `scope:'system'` +
   * `blocking:true` blocks the whole Aura shell until answered. Privileged:
   * off until an admin grants it (`aura grant nperm <app> systemModal`);
   * without it the request is downgraded with a warning. The app stays the
   * sender ("Requested by <App>"), and the user can always force-hide it.
   */
  'notifications.systemModal',
  /** Deprecated (phase 6 rename): the old name of `notifications.systemModal`; still accepted. */
  'notifications.desktopModal',
  /**
   * Embed the owner's System Terminal (D25, 5.16): create Terminal sessions
   * (OPEN_TERMINAL `background`), show the ones it created in its own iframe
   * (`/api/terminal/embed`) and close them. Privileged: takes effect only once
   * the owner grants it (`aura grant notif-perms <app> terminal.embed`), and
   * revoking it ends every session grant at once. Never typing or running a
   * command (the OPEN_TERMINAL `command` extra stays the Terminal's own).
   */
  'terminal.embed',
  /** List the metadata of every Terminal session (`/api/terminal/sessions`). Privileged like `terminal.embed`. */
  'terminal.sessions.list',
  /**
   * Programmatic screen access to the owner's Terminal (5.16), together with
   * `terminal.sessions.list`: what a listed session's screen shows, as derived
   * facts (`/api/terminal/sessions/screen`: a program says it is busy), never
   * the rows. Privileged like `terminal.embed`.
   */
  'terminal.screen.read',
  /**
   * Programmatic input into the owner's Terminal (5.16), together with
   * `terminal.sessions.list`: type text and send keys into a listed session
   * (`POST /api/terminal/sessions/input`). It acts as the owner, so every
   * call is audited. Privileged like `terminal.embed`.
   */
  'terminal.sessions.input',
  /**
   * The Terminal filesystem API (D115, `POST /api/terminal/sessions/fs`):
   * list, stat and read files in a listed Terminal session, together with
   * `terminal.sessions.list` (the write, move and delete grants follow).
   * Ops run as the session's user in the session's own
   * environment. A read needs no approval and reaches everything that user
   * can read in their home, including their agents' and tools' credential
   * files; kernel pseudo-filesystems (/proc, /sys, …) are never reached
   * (`pseudo-filesystem`). Privileged like `terminal.embed`; every destructive op also
   * needs the owner's approval, once per op. Independent of input, screen
   * and embed. Not a filesystem boundary: an app that also holds
   * `terminal.sessions.input`, or any program in the session, can do the
   * same through the shell.
   */
  'terminal.fs.read',
  /** Create and edit files and make folders in a listed Terminal session (D115), with `terminal.sessions.list`. Privileged. */
  'terminal.fs.write',
  /** Rename and move within one filesystem in a listed Terminal session (D115), with `terminal.sessions.list`. Privileged. */
  'terminal.fs.move',
  /**
   * Delete, and every destructive class (replace, truncate, a replacing move) in a listed Terminal
   * session (D115), with `terminal.sessions.list`. Privileged; each such op also needs the owner's approval.
   */
  'terminal.fs.delete',
  /**
   * Ask the owner to confirm an action in the shell's own dialog
   * (`osClient.user.confirm`, D49). The app gets back only whether the owner
   * confirmed and a single-use approval id; never a password. ENFORCED:
   * declaring it is enough.
   */
  'user.confirm',
  /**
   * Ask the owner for a credential in the shell's own dialog
   * (`osClient.credentials.request`, D56). The app gets back a handle, never
   * the value; reading the value is a separate grant the owner gives with
   * a fresh approval. ENFORCED: declaring it is enough.
   */
  'credentials.request',
  'system.clipboard',
  /**
   * Open free-flight activities (flights): floating windows above every
   * workspace that can perch on a screen edge (`presentation: 'flight'`,
   * `osClient.flight.open`, the window's take-off button). Privileged:
   * declaring it only requests it; it takes effect once the owner grants it
   * (`aura grant notif-perms <app> shell.flight` or Settings, Notifications
   * & access). ENFORCED. Was `system.overlay`, which is still read as this
   * name for one release (`LEGACY_MANIFEST_PERMISSIONS`, owner 2026-12-23).
   */
  'shell.flight',
  /**
   * Draw overlays over the desktop through the shell (the Shell Overlay API,
   * owner 2026-12-23): highlights, spotlights, arrows, popovers, banners and
   * custom boxes, attached to the public shell anchors or a rect, with
   * native, sanitized HTML or sandboxed frame content
   * (`osClient.shell.overlays`, `/api/overlays`). The shell draws them,
   * attributed to the app, below every security, system and lock surface.
   * Privileged: declaring it only requests it; it takes effect once the owner
   * grants it (`aura grant notif-perms <app> shell.overlays`). ENFORCED.
   * It grants no flight, DOM, introspection or interaction right; the later
   * `shell.anchors.read`, `shell.introspection.read` and `shell.interaction`
   * are reserved names, not permissions yet.
   */
  'shell.overlays',
  'system.theme.broadcast',
  'ipc.broadcast',
  /**
   * Mount another app's source (and optionally its /data) into this app's
   * sandbox via `POST /api/instances/:id/mounts`. ENFORCED for real — see
   * `ENFORCED` in PermissionManager — an app without it gets a 403, it is NOT
   * auto-granted like the other MVP permissions.
   */
  'apps.mount',
  /**
   * Expose another app's TCP port onto this app's loopback, or publish this
   * app's port on the host, via `POST /api/instances/:id/ports`. ENFORCED —
   * an app without it gets a 403.
   */
  'apps.port',
  /**
   * Read ANOTHER app's pages and read-only API for the user (D104, app
   * composition), from this app's server: `osClient.apps.view(...)`. Declaring
   * it only REQUESTS it: the owner grants it per target app (one click in the
   * AuraOS dialog, or `aura grant perms <app> apps.view --target <target>`).
   * GET/HEAD only, no socket; never a system app, an owner agent or an app
   * that shows Terminal sessions. A target may refuse (`composition.view`).
   */
  'apps.view',
  /**
   * Show ANOTHER app's UI framed in this app's page, where the user works in
   * it as in its own window (D104, app composition): `osClient.apps.embed(...)`
   * from the page. Declaring it only REQUESTS it: the owner grants it per
   * target app (one click). The target must opt in (`composition.embed:
   * "allow"`); never a system app, an owner agent or an app that shows
   * Terminal sessions. This app never reaches the frame's DOM or credentials.
   */
  'apps.embed',
  /**
   * Have the OS start sidecar containers for this app from its `services[]`
   * templates (`POST /api/instances/:id/sidecars`, `osSidecars()` in the
   * SDK), plus list / delete / exec / logs on them. No docker tool needed.
   * ENFORCED.
   */
  'sidecars.spawn',
  /** Spawn an OS sidecar from an image that is NOT a `services[]` template. ENFORCED. */
  'sidecars.anyImage',
  /**
   * OS sidecars with `privileged`, `capabilities`, `devices` or `publish` —
   * also when the template declares them. ENFORCED.
   */
  'sidecars.privileged',
  /**
   * Manage cross-app mounts of this app's OWN sidecars at runtime
   * (`/api/instances/:id/sidecars/:name/mounts`). Needs `apps.mount` too: a
   * sidecar can never see an app its app couldn't. ENFORCED.
   */
  'sidecars.mounts',
  /**
   * Grant / revoke tools of this app's OWN sidecars at runtime
   * (`/api/instances/:id/sidecars/:name/tools`). A sidecar still gets at most
   * the app's own `tools[]`. Template `services[].tools` need nothing extra.
   * ENFORCED.
   */
  'sidecars.tools',
  /**
   * Let this app's OS sidecars (those with `inheritIdentity`) manage EVERY OS
   * sidecar of their instance. Without it a sidecar may only manage the
   * sidecars it spawned itself (and theirs). The app itself is never limited.
   * ENFORCED.
   */
  'sidecars.manageAll',
] as const;

/**
 * Reserved permission namespaces (interface registry review R10, D98/D99):
 * no permission in them exists yet, and none is implied by a wildcard, a
 * role or a broad grant. `system.provider.*` is for the app-provided system
 * services (BT-S): providing or replacing the Interface Registry, the Event
 * System or the Scheduler is declared and activated by the owner through its
 * own mechanism, never by holding a permission named here. Catalogue only:
 * nothing enforces it in this release.
 */
export const RESERVED_PERMISSION_NAMESPACES: readonly string[] = Object.freeze(['system.provider.']);

/**
 * The permission families an app may declare besides the built-in names: a
 * content provider's `data:<authority>:<perm>` and the per-key grants (the
 * same forms `auth/GrantStore.ts` checks: `context.read:<KEY>`,
 * `credential.read:<NAME>`, `system.kv.os.<topic>.write`).
 */
const PERMISSION_FAMILIES: readonly RegExp[] = [
  /^data:[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+:[A-Za-z0-9._-]+$/,
  /^context\.read:[A-Z_][A-Z0-9_]{0,127}$/,
  /^credential\.read:[A-Z_][A-Z0-9_]{0,63}$/,
  /^system\.kv\.os\.[A-Za-z0-9_-]{1,128}\.write$/,
];

/**
 * Whether AuraOS knows this permission (D105 Pass B, the catalogue check of
 * `aura dev validate`, the contract report and `aura grant perms`).
 * `permissions[]` stays a free string: an unknown name is a warning, since
 * it grants nothing, never a refusal.
 */
export function isKnownPermission(p: string): boolean {
  return (BUILTIN_PERMISSIONS as readonly string[]).includes(p) || PERMISSION_FAMILIES.some((re) => re.test(p));
}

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

export const PermissionSchema = z.string();
export type Permission = z.infer<typeof PermissionSchema>;

/**
 * Renamed manifest permissions: old name to current name (owner,
 * 2026-12-23: `system.overlay` became `shell.flight`). A manifest that still
 * declares an old name is read with the current one (`permissions` below;
 * AppRegistry warns once per app), and GrantStore accepts and migrates the
 * old name too (`LEGACY_PERMISSION_ALIASES`). There is one definition, the
 * current name; the old one is an input alias only.
 * Remove `system.overlay` here in the release after the one that ships the rename.
 */
export const LEGACY_MANIFEST_PERMISSIONS: Readonly<Record<string, string>> = Object.freeze({
  'system.overlay': 'shell.flight',
});

/** A manifest's permissions[] with every old name replaced by its current one (deduplicated, order kept). */
export function normalizeManifestPermissions<T>(raw: T): T | string[] {
  if (!Array.isArray(raw)) return raw;
  const out: string[] = [];
  for (const p of raw) {
    const name = typeof p === 'string' ? LEGACY_MANIFEST_PERMISSIONS[p] ?? p : p;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** The old permission names a raw manifest still declares (for the deprecation warning). */
export function legacyManifestPermissions(raw: unknown): string[] {
  const perms = (raw as { permissions?: unknown } | null)?.permissions;
  return Array.isArray(perms) ? perms.filter((p): p is string => typeof p === 'string' && p in LEGACY_MANIFEST_PERMISSIONS) : [];
}

const DataProviderEntrySchema = z.object({
  /** Path served by the app's Astro server, e.g. "/api/data/settings". Must start with /api/data/ . */
  path: z.string().regex(/^\/api\/data(\/|$)/, { message: 'Provider path must start with /api/data/' }),
  /** Required permission for GET/HEAD requests. Omit for public read. */
  readPermission: z.string().optional(),
  /** Required permission for PUT/POST/PATCH/DELETE requests. Omit for public write. */
  writePermission: z.string().optional(),
});

export const DataProviderSchema = z.object({
  /** Namespace under which this app's data is reachable via /api/data/<authority>/... — usually the appId. */
  authority: z.string().regex(/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/),
  providers: z.array(DataProviderEntrySchema).default([]),
});

export type DataProviderEntry = z.infer<typeof DataProviderEntrySchema>;
export type DataProvider      = z.infer<typeof DataProviderSchema>;

/**
 * Interface Registry — the transports the OS can currently describe.
 *
 * A kind is `transport/protocol`: the transport says how to dial it, the
 * protocol what you speak once connected. `http/mcp` is streamable-HTTP MCP,
 * `http/mcp-sse` the legacy SSE flavour; `os/*` kinds ride OS services rather
 * than a socket of their own.
 *
 * `stream` (Valkey streams) is deliberately absent: every kind listed here has
 * a transport that already exists, so declaring one is never a promise the OS
 * can't keep. Adding a kind later is an additive change to this enum.
 */
export const INTERFACE_KINDS = [
  'http/rest', 'http/raw', 'http/mcp', 'http/mcp-sse',
  // An app host (manifest `hosts[]`): its address is the host NAME, not a
  // path, and it is never declared in `provides` — the registry derives it.
  'http/host',
  'ws/raw', 'ws/acp', 'ws/cdp',
  'os/event', 'os/kv',
] as const;

/** Pre-`transport/protocol` names. Still accepted everywhere a kind is read. */
export const LEGACY_KIND_ALIASES: Readonly<Record<string, (typeof INTERFACE_KINDS)[number]>> = {
  rest: 'http/rest', http: 'http/raw', mcp: 'http/mcp', ws: 'ws/raw',
  acp: 'ws/acp', event: 'os/event', kv: 'os/kv',
};

/** Map a legacy kind name to its canonical form; anything else passes through. */
export function normalizeKind<T>(kind: T): T | (typeof INTERFACE_KINDS)[number] {
  return typeof kind === 'string' && kind in LEGACY_KIND_ALIASES ? LEGACY_KIND_ALIASES[kind]! : kind;
}

export const InterfaceKindSchema = z.preprocess(normalizeKind, z.enum(INTERFACE_KINDS));

export function kindTransport(kind: string): 'http' | 'ws' | 'os' {
  return String(normalizeKind(kind)).split('/')[0] as 'http' | 'ws' | 'os';
}

export function kindProtocol(kind: string): string {
  return String(normalizeKind(kind)).split('/')[1] ?? '';
}

/** Interface names are app-local; the globally unique ref is `<appId>/<name>`. */
const INTERFACE_NAME_RE = /^[a-z][a-z0-9-]*$/;
/** An MCP tool name (MCP spec): as auth GrantStore `INTERFACE_TOOL_RE`. */
const INTERFACE_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/** `provides[].access` (D113 Q2(b)): `open` (default) or `grant` (only through an `interface.use` grant). */
export const INTERFACE_ACCESS = ['open', 'grant'] as const;
export type InterfaceAccess = typeof INTERFACE_ACCESS[number];

/**
 * The declared access of a provided interface: `grant` only when it says so;
 * else `open` (the default, as before). What the registry shows. The shell's
 * gate adds one back-compat rule the registry can't know (shell
 * interfaceGrants.ts `isGrantInterface`): `delegation` on a trusted system
 * copy's interface makes it `grant` too (owner 2026-12-02 §2); on any other
 * app it is ignored, as before. The built-in apps state `access: grant`
 * explicitly, so the registry and the gate agree.
 */
export function interfaceAccess(i: { access?: string | undefined }): InterfaceAccess {
  return i.access === 'grant' ? 'grant' : 'open';
}

/**
 * Whether registering `next` at runtime would make an interface less strict
 * than what the app already declares (D113 Q2(b): a runtime registration can
 * never be less strict than the manifest): an `open` path-kind interface at
 * an address one of `existing` (the manifest's or an earlier runtime entry)
 * serves as `grant`.
 */
export function interfaceAccessDowngrade(
  next: { kind: string; address: string; access?: string | undefined },
  existing: ReadonlyArray<{ kind: string; address: string; access?: string | undefined; delegation?: unknown }>,
): boolean {
  if (interfaceAccess(next) === 'grant') return false;
  return existing.some((e) => (interfaceAccess(e) === 'grant' || e.delegation !== undefined) && e.address === next.address);
}

/** Kinds whose `address` is a path on the providing app's own server: every http and ws kind but `http/host`. */
export const INTERFACE_PATH_KINDS = new Set<string>(INTERFACE_KINDS.filter((k) => kindTransport(k) !== 'os' && k !== 'http/host'));

export const ProvidedInterfaceSchema = z.object({
  /** App-local, kebab-case. Unique within the app (enforced on the manifest). */
  name: z.string().regex(INTERFACE_NAME_RE, {
    message: 'Interface name must be kebab-case: e.g. transcribe, mcp-tools',
  }),
  kind: InterfaceKindSchema,
  /**
   * Where it lives. Semantics are per-kind, and the OS NEVER rewrites this —
   * it only prefixes path kinds with the instance's proxy base when handing
   * out a live address:
   *   http/* | ws/* → path on the app's own server, must start with '/'
   *                   (`ws/acp` is JSON-RPC Agent Client Protocol over
   *                   WebSocket, NDJSON frames; proxied like any ws)
   *   os/event      → OsEventBus topic (or glob), e.g. `whisper:transcript.*`
   *   os/kv         → KV namespace/key prefix, e.g. `app/com.aura.whisper/jobs`
   */
  address: z.string().min(1),
  /** Free-form contract version. Consumers may pin it; the OS never interprets it. */
  version: z.string().default('1'),
  description: z.string().optional(),
  /** Pointer to a schema doc (app-relative path or URL). Descriptive only. */
  schema: z.string().optional(),
  /**
   * Advisory only: surfaced in discovery and the Settings panel, never
   * enforced, and it grants nothing. A protected interface is reached through
   * an `interface.use` grant (D112, `delegation` below), not through this.
   */
  permission: z.string().optional(),
  /**
   * D112: this interface may be granted to other apps (`interface.use`), on
   * the owner's password approval with an explicit tool list. Only on
   * `http/mcp`. Present means the provider attests that it answers only calls
   * the shell relays and carries the shell's relay note on every onward OS
   * call it makes for such a caller (app-sdk `relay-context`). Absent (the
   * default): never grantable, whatever else the manifest says.
   * On a trusted system copy it also makes the app a protected provider (owner
   * 2026-12-02 §2): its upstream then takes no other app's bare instance token
   * on any path, only the owner, the user's own use, its own instance, or a
   * grant for exactly this address.
   *   never  tools no grant may include (enforced at request, approval and
   *          runtime); a provider can only restrict, never widen, the
   *          kernel's rules
   */
  delegation: z.object({
    never: z.array(z.string().regex(INTERFACE_TOOL_NAME_RE, { message: 'a tool name is 1–128 letters, digits, _ - or .' })).default([]),
  }).strict().optional(),
  /**
   * Who may call it (D113 Q2(b), owner 2026-12-02 "SMG"): `open` (the default,
   * as before: any verified app) or `grant` (another app only through an
   * owner-approved `interface.use` grant, D112: exact tools, expiry,
   * revocable). Any app may protect its own interfaces; only `http/mcp` in v1
   * (a grant is a tool allowlist). The shell then relays every call with its
   * signed claim naming the caller (`g`: consumer and grant), and refuses
   * other apps' bare tokens on the app's upstream except the exact addresses
   * of its `open` interfaces. `delegation` on a trusted system copy implies
   * `grant` (the shell's gate); `delegation` with `access: open` is refused. A runtime
   * registration is never less strict than the manifest
   * (`interfaceAccessDowngrade`). See `interfaceAccess`.
   */
  access: z.enum(INTERFACE_ACCESS).optional(),
}).refine(
  (i) => i.delegation === undefined || i.kind === 'http/mcp',
  { message: 'delegation is only for http/mcp interfaces (tool allowlists are MCP only)', path: ['delegation'] },
).refine(
  (i) => i.access !== 'grant' || i.kind === 'http/mcp',
  { message: 'access: grant is only for http/mcp interfaces in v1 (a grant is an MCP tool allowlist)', path: ['access'] },
).refine(
  (i) => !(i.delegation !== undefined && i.access === 'open'),
  { message: 'an interface offered for delegation is never open: drop access, or set it to grant', path: ['access'] },
).refine(
  (i) => i.kind !== 'http/host',
  { message: "http/host is not declared in provides — declare the app host in the manifest's hosts[]", path: ['kind'] },
).refine(
  (i) => (INTERFACE_PATH_KINDS.has(i.kind) ? i.address.startsWith('/') : !i.address.startsWith('/')),
  {
    message: "http/* and ws/* addresses must start with '/' (a path on the app's server); os/event and os/kv addresses must not",
    path: ['address'],
  },
);

/**
 * A user-registered interface that lives outside AuraOS — e.g. a remote MCP
 * server. Unlike app interfaces its address is a full URL, dialed as-is.
 * `os/*` kinds are excluded: they only exist inside the OS.
 */
export const CustomInterfaceSchema = z.object({
  name: z.string().regex(INTERFACE_NAME_RE, {
    message: 'Interface name must be kebab-case: e.g. remote-mcp',
  }),
  kind: InterfaceKindSchema,
  address: z.string().url(),
  version: z.string().default('1'),
  description: z.string().optional(),
  schema: z.string().optional(),
}).refine(
  (i) => {
    const t = kindTransport(i.kind);
    if (t === 'http') return /^https?:\/\//.test(i.address);
    if (t === 'ws')   return /^wss?:\/\//.test(i.address);
    return false;
  },
  { message: 'http/* kinds need an http(s):// URL, ws/* kinds a ws(s):// URL; os/* kinds cannot be custom', path: ['address'] },
);

export type CustomInterface = z.infer<typeof CustomInterfaceSchema>;

const ConsumedInterfaceSchema = z.object({
  /** Name of the interface this app wants, matched against providers' `name`. */
  name: z.string().regex(INTERFACE_NAME_RE),
  kind: InterfaceKindSchema,
  /** Pin to one provider app. Omit to accept any app providing this kind + name. */
  appId: z.string().regex(/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/).optional(),
  /** Accepted contract version, exact compare. Omit to accept any — no ranges in v1. */
  version: z.string().optional(),
  /** false ⇒ the app degrades gracefully without it. Drives the panel's danger styling. */
  required: z.boolean().default(true),
  description: z.string().optional(),
});

export type InterfaceKind     = z.infer<typeof InterfaceKindSchema>;
export type ProvidedInterface = z.infer<typeof ProvidedInterfaceSchema>;
export type ConsumedInterface = z.infer<typeof ConsumedInterfaceSchema>;

/**
 * `consumes: ["*"]` (owner 2026-12-02): the app declares interest in every
 * provider; it may discover them all and ask for access. A declaration only:
 * it never authorizes a call (an access: grant interface still needs an
 * owner-approved grant of the exact provider, interface and tools).
 */
export const CONSUMES_ALL = '*';
export type ConsumesEntry = ConsumedInterface | typeof CONSUMES_ALL;

/**
 * One `consumes[]` entry: `"*"`, or an interface object parsed exactly as
 * before (its issues reported as they were, so a bad entry still reads
 * "Expected object, received string", not a union's "Invalid input").
 */
const ConsumesEntrySchema = z.unknown().transform((v, ctx): ConsumesEntry => {
  if (v === CONSUMES_ALL) return CONSUMES_ALL;
  try {
    // `reportInput`: the outer error map names the received type from it (safeParse3: zod 3's messages).
    return ConsumedInterfaceSchema.parse(v, { ...ZOD3, reportInput: true });
  } catch (err) {
    if (!(err instanceof z.ZodError)) throw err;
    // Without the message: the outer parse words it with its own error map, exactly as before.
    for (const { message: _message, ...issue } of err.issues) ctx.addIssue(issue as Parameters<typeof ctx.addIssue>[0] & object);
    return z.NEVER;
  }
});

/** Whether `consumes[]` holds the wildcard `"*"`. */
export const consumesAll = (consumes: readonly ConsumesEntry[] | undefined): boolean =>
  (consumes ?? []).includes(CONSUMES_ALL);

/** The interface entries of `consumes[]` (the wildcard left out). */
export const consumedInterfaces = (consumes: readonly ConsumesEntry[] | undefined): ConsumedInterface[] =>
  (consumes ?? []).filter((c): c is ConsumedInterface => c !== CONSUMES_ALL);

/**
 * One app host: this app (or one of its sidecars) served at the root of its
 * own host name `{name}--{desktop host}` (app-hosts/appHosts.ts). For UIs
 * that must own an origin root — root-absolute URLs built at runtime, their
 * own page proxy — instead of living under `/api/proxy/<id>/`.
 */
export const AppHostSchema = z.object({
  /** The label before `--`: letters and digits, unique across installed apps. */
  name: z.string().refine(isValidHostName, {
    message: `host name must match ${HOST_NAME_RE.source} (letters and digits, no hyphens) and not be one of: ${[...RESERVED_HOST_NAMES].join(', ')}`,
  }),
  /** A `services[]` template; the router targets the sidecar spawned from it. Omitted = the app's own server. */
  service: z.string().optional(),
  /** Port on the target. Default: the template's `port`, or the app's own port. */
  port: z.number().int().min(1).max(65535).optional(),
  description: z.string().optional(),
});
export type AppHost = z.infer<typeof AppHostSchema>;

/** A path inside the app dir: relative, no `..`, no leading `/` (build.release). */
const appRelativePath = z.string().min(1).refine(
  (p) => !p.startsWith('/') && !p.split('/').includes('..') && !p.includes('\0'),
  'must be a path inside the app dir (relative, no "..")',
);

/**
 * What other apps may do with this app (D104, app composition). `view`:
 * whether an app granted `apps.view` may read this app's pages and read-only
 * API for the user (`allow`, the default) or not (`deny`). Requests that do
 * come carry `x-aura-access: view` (and `x-aura-access-by: <app id>`), so the
 * app's own server can refuse single routes.
 *
 * `embed`: whether an app granted `apps.embed` may show this app's UI framed
 * in its page (`allow`) or not (`deny`, the default: an app is never framed
 * by another app unless it opts in, because a frame exposes its UI to
 * clickjacking). Framed requests carry `x-aura-access: embed`.
 */
export const CompositionSchema = z.object({
  view: z.enum(['allow', 'deny']).optional(),
  embed: z.enum(['allow', 'deny']).optional(),
});

/** The system-only execution identity declaration of a built-in system app (`AppManifest.systemIdentity`, D117 R4). */
export const SystemIdentitySchema = z.strictObject({
  runAs: z.enum(['root', 'app'], { error: () => "systemIdentity.runAs: 'root' or 'app'" }),
  reason: z.string().trim().min(1, { message: 'systemIdentity.reason: say why the app runs as this identity' }).max(300),
});

export const AppManifestSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/, {
    message: 'App ID must be reverse-domain notation: com.example.app',
  }),
  /**
   * Which logical app artifact this is — a UUID, generated once when an
   * independent app is created (`aura dev new`). It stays the same across
   * versions, publishes and registries; a clone or fork gets a new one
   * (`aura dev clone`). `id` is how the app is addressed locally (unique per
   * installation, may differ per registry); `originId` is what the store
   * matches to recognise the same app elsewhere — a claim, not proof of
   * publisher or code. Optional for apps created before it existed
   * (`aura dev origin --assign` fills it in). See core AppIdentity.ts.
   */
  // guid: any 8-4-4-4-12 hex id, as zod 3's uuid check took it (zod 4's .uuid() is RFC 9562 only).
  originId: z.string().guid({ message: 'originId must be a UUID' }).optional(),
  /**
   * Component archetype — direct counterpart of Android's component model:
   *   'activity' (default) → user-facing app. Spawn lazily on launch, lifecycle
   *      includes onActivityCreate/onActivityDestroy, attaches to the UI shell.
   *   'service'            → headless backend. Spawn at OS init (and respawn on
   *      crash via the reconciler). Lifecycle truncates to onCreate/onStart/
   *      onResume — no activities, no shell slot, no "+ activity" affordance.
   *      activityMode MUST be 'none' (Zod refine below).
   */
  componentType: z.enum(['activity', 'service']).default('activity'),
  name: z.string().min(1).max(64),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  description: z.string().max(256).optional(),
  /**
   * Short letter glyph (1-3 uppercase characters) used by launcher, dock,
   * and Process Manager when no real icon exists. The shell scales the
   * font-size based on length so 1-char ("C"), 2-char ("CT"), and 3-char
   * ("SET") glyphs all fit the same 48×48 tile.
   * Falls back to `name.charAt(0).toUpperCase()` when omitted.
   */
  icon: z.string().min(1).max(3).optional(),
  entrypoint: z.string().default('entrypoint.sh'),
  serverPort: z.number().int().min(1024).max(65535).optional(),
  /**
   * Always-on port exposes, applied at instance start (gated by `apps.port`).
   *   exposes:     pull a source app's port onto THIS app's loopback.
   *   hostPublish: publish one of THIS app's ports on the host — 127.0.0.1
   *                only (a manifest cannot open 0.0.0.0; that is CLI-only).
   */
  ports: z.object({
    exposes: z.array(z.object({
      sourceApp: z.string(),
      sourcePort: z.number().int().min(1).max(65535),
      port: z.number().int().min(1).max(65535).optional(),
    })).optional(),
    hostPublish: z.array(z.object({
      port: z.number().int().min(1).max(65535),
      hostPort: z.number().int().min(1).max(65535).optional(),
    })).optional(),
  }).optional(),
  /**
   * Which runtime the OS spawns this app under.
   *   'astro' (default) → the historical path. The OS synthesises an
   *                       `astro dev` entrypoint if the app doesn't ship one,
   *                       and `auraAppIntegration()` adds identity headers
   *                       and the `/api/lifecycle/health` route. The shell
   *                       proxy injects `<base href>`, rewrites href/src,
   *                       and stamps OS meta tags + relays.
   *   'raw'             → no Astro wrapper. The runner spawns
   *                       `manifest.entrypoint` directly; the app is
   *                       responsible for binding to `$APP_PORT` (or
   *                       `serverPort` when set) and serving the lifecycle
   *                       endpoints. The shell proxy switches its inject
   *                       defaults to pass-through (overridable per app via
   *                       the `proxy` block below).
   */
  runtime: z.enum(['astro', 'raw']).default('astro'),
  /**
   * How an Astro app without its own entrypoint is served (app-manager
   * appBuild.ts). Unset: from its production build when the build matches
   * the sources, else `astro dev` — except apps whose astro.config hooks into
   * the dev server (WebSockets, proxies), which stay on dev.
   *   'auto' → also for such apps: the app ships a `server.mjs` that does the
   *            same in production (started instead of dist/server/entry.mjs).
   *   'dev'  → always `astro dev`.
   */
  serve: z.enum(['auto', 'dev']).optional(),
  /**
   * Build settings.
   *   ignore   globs (relative to the app dir) that are not sources, so
   *            changing them does not mark the build stale.
   *   release  how the app builds into a read-only AuraOS release tree
   *            (Phase 6 release builder, os/release/build-apps.mjs), for apps
   *            the Astro rule (appBuild.ts prodCapability) does not cover:
   *            `command` = argv run once in `cwd` (relative to the app dir) at
   *            release build time, no shell, NODE_ENV=production, no network;
   *            `outputs` = paths it must produce. `{}` = the app runs from its
   *            sources as is (nothing to build). After the build the tree is
   *            read-only: the app must not write into its own dir at runtime.
   */
  build: z.object({
    ignore: z.array(z.string()).optional(),
    release: z.object({
      command: z.array(z.string().min(1)).min(1).optional(),
      cwd: appRelativePath.optional(),
      outputs: z.array(appRelativePath).optional(),
    }).optional(),
  }).optional(),
  /**
   * What `/_aura/runtime.js` installs in the app's pages on its App Host, and
   * which paths of a service the machine proxy (`/api/proxy/<id>/`) exposes.
   * Defaults come from `resolveProxyConfig(manifest)`. Any field set here wins.
   *
   * - `injectMeta`, `injectConsoleRelay`, `injectKeyForwarder`, `injectIdentityScript`: each toggles
   *     the named part of the runtime. Defaults on; opt out per app.
   * - `injectInputCompat`: on touch-capable browsers (a phone in DeX, touchscreen laptops), replays
   *     mouse gestures as touch events on elements that listen only for touch, so widgets whose
   *     libraries pick touch *instead of* mouse still react to clicks; and, where the WebView drops
   *     mouse hover (Aura EXP in DeX), dispatches a mousemove at a click's position before the
   *     mousedown so position-tracking libraries (Guacamole's Mouse) don't act at the last hovered
   *     point. Defaults on; opt out per app.
   * - `injectEventSourceMux`: routes the page's same-origin EventSource streams over one WebSocket
   *     so they don't hold the browser's 6 HTTP/1.1 connections per host. Defaults on; opt out per app.
   */
  proxy: z.object({
    injectMeta:           z.boolean().optional(),
    injectConsoleRelay:   z.boolean().optional(),
    injectKeyForwarder:   z.boolean().optional(),
    injectIdentityScript: z.boolean().optional(),
    injectInputCompat:    z.boolean().optional(),
    injectEventSourceMux: z.boolean().optional(),
    /**
     * Service apps (componentType='service') are normally restricted to
     * /api/* and /_aura_* — the proxy 403s every other path with
     * "service-has-no-ui". Set to true when a service legitimately
     * serves a non-/api/ protocol surface that external tools speak directly
     * — e.g. com.aura.registry serves /v2/ for OCI Distribution clients
     * (`oras`, `docker push`, Aura's own Nexus). The service still has no UI;
     * this just opens the protocol path through the proxy.
     */
    exposeAllPaths:       z.boolean().optional(),
  }).optional(),
  permissions: z.preprocess(normalizeManifestPermissions, z.array(PermissionSchema)).default([]),
  tools: z.array(z.string()).default([]),
  /**
   * The app contract this app was built for (D48, `AURA_CONTRACT` in the SDK
   * and in core's contract/appContract.ts). Absent: built before the contract.
   * AuraOS reports it per app (`aura get apps -o wide`, the contract report);
   * AuraOS refuses a newer major with a clear message (contract/types.ts).
   */
  auraContract: z.number().int().min(1).optional(),
  /**
   * D108 app setup (types/setupManifest.ts): typed fields (the one field
   * model, config/schema.ts), requirements, init and readiness. Optional;
   * an app without it has no setup record and launches exactly as before.
   * Until the setup engine gates starts, an app declaring it (or `profiles`)
   * is refused at install and never started (contract/types.ts
   * `operationalBlock`), instead of running unconfigured.
   */
  setup: SetupDeclarationSchema.optional(),
  /**
   * D108 operating profiles: overlays on an allowlist of keys (decision 4).
   * Optional and independent of `setup`; no default profile is required.
   */
  profiles: z.array(ProfileDeclarationSchema).min(1).optional(),
  /**
   * D107: which home environments the app supports (`app` always; `private`
   * = the user's Private Home). A declaration, never a grant: the user's
   * `home.private` grant authorizes it, the setup record selects it.
   */
  homeEnvironments: HomeEnvironmentsSchema.optional(),
  /**
   * The Aura Context keys this app reads with `osClient.context.get(key)`
   * (D48). Only these are handed to it; reading another key is refused and
   * shows in the access report. Env-var names, like the Context keys.
   */
  context: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/, { message: 'context[] entries are Context keys: env-var names (A-Z, 0-9, _)' })).default([]),
  rootfsMode: z.enum(['shared', 'isolated']).default('shared'),
  category: z.enum(['system', 'productivity', 'media', 'communication', 'utility', 'game', 'developer']).default('utility'),
  /** Instance policy: 'single' = at most one running BACKEND process, 'multi' = multiple concurrent processes allowed. */
  instanceMode: z.enum(['single', 'multi']).default('single'),
  /** Optional hard cap on concurrent instances when instanceMode='multi'. 0 = unlimited. */
  maxInstances: z.number().int().min(0).default(0),
  /**
   * Number of pre-spawned, idle instances the AppManager keeps in a "warm pool".
   * When the user clicks Launch, an already-resumed instance from the pool is
   * handed over (sub-100ms) instead of paying the full astro-dev cold-start
   * (~3s+ per app). The AppManager spawns a refill in the background.
   * 0 = no pool (default, behaviour unchanged). Capped at 8 to prevent
   * runaway RAM use from a misconfigured manifest.
   */
  warmPool: z.number().int().min(0).max(8).default(0),
  /**
   * Activity policy: 'none' = each window has its own backend instance,
   * 'multi' = one backend instance can host multiple concurrent activities (UI screens, tabs).
   * Analogous to Android's per-app Activity stack.
   */
  activityMode: z.enum(['none', 'multi']).default('none'),
  /** Cap on concurrent activities per instance. 0 = unlimited. */
  maxActivitiesPerInstance: z.number().int().min(0).default(0),
  /**
   * When true, the AppManager starts this app at OS init — before any user
   * launch — so its content providers / services are available immediately.
   * Default false: app spawns lazily on first launch.
   *
   * Differs from componentType='service' in that an autoStart app can still
   * have a UI activity (e.g. Settings). componentType='service' is for
   * headless backends; autoStart is for "needs to be ready before someone
   * clicks anything".
   */
  autoStart: z.boolean().default(false),
  /**
   * Mark an app as critical OS infrastructure (e.g. the local OCI registry).
   * Critical apps cannot be disabled via Settings / `aura disable app` —
   * AppManager.setEnabled(id, false) throws — because disabling them would
   * break dependent functionality (Nexus install/publish, in the registry
   * case). They're still subject to normal lifecycle / stop / restart;
   * `critical: true` only guards the explicit user-facing disable path.
   *
   * Default false. Apps the user installs themselves should never set this;
   * it's reserved for OS-supplied apps that other parts of the system
   * implicitly depend on.
   */
  critical: z.boolean().default(false),
  /**
   * Ignored (Q17). It used to opt an app out of the PRoot wrapping, which ran
   * it unwrapped in the AuraOS container. It stays parseable so old manifests
   * load, and nothing reads it: an app picks its runtime with `sandbox` only.
   * An installation that relied on it before the runtime release is reported
   * by the D75 migration as `master-direct` and waits for the owner's
   * decision (runtimes/migrateLegacy.ts).
   */
  useProot: z.boolean().default(true),
  /**
   * The runtime that hosts this app's instances (ARI §9.2): a runtime id, not
   * a closed pair. Built in:
   *   'container' → each instance in its own Docker container (the default,
   *                 Q18): real PID/net/mount namespaces, enforced read-only
   *                 binds, sidecars, cross-app mounts.
   *   'proot'     → a ptrace sandbox in the AuraOS container: cheap, weak
   *                 isolation, no enforced read-only binds (closed apps
   *                 cannot run on it, ARI-4).
   *
   * Omitted: the Runtime Settings default (Settings → Runtimes, `aura
   * runtime default`); no schema default, so the omission stays visible
   * after parsing (§11.2). An unknown or disabled id is refused when the
   * app starts, not when it parses, and never replaced by another runtime
   * (Q17). The owner can override it per installation (Runtime Settings).
   */
  sandbox: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/, {
    message: 'sandbox must be a runtime id (lowercase letters, digits and dashes)',
  }).optional(),
  /**
   * Where the app's App Home lives (D65, Q21/D72): `global`, one App Home
   * for every user of the installation, or `user`, one per user. The kernel
   * Home Resolver mounts it at /home/aura (homes/HomeResolver.ts). Changing
   * it never merges, copies or deletes a home: both can coexist (D65 §14).
   */
  environmentScope: z.enum(['global', 'user']).default('global'),
  /**
   * A REQUEST for privileged execution (owner decision 2026-11-26, 5-main
   * item 3; identity/execution.ts): `{ runAs: 'root', reason }` asks for the
   * app process to run as uid 0. Never a grant: only the owner's explicit
   * approval at `fresh` (the install or update approval, or `aura admin apps
   * run-as <app> root`) grants it, bound to this exact config; without it the
   * app is installed but does not start. Runtime root only: still no
   * capability (`--cap-drop ALL`), no-new-privileges, no Docker socket, no
   * device, no host access, so the block takes no other key. PRoot refuses
   * root. `reason` is the author's own words, shown labelled as such.
   */
  execution: z.strictObject({
    runAs: z.literal('root', { error: () => "execution.runAs: only 'root' can be requested (no request runs the app as its own app identity)" }),
    reason: z.string().trim().min(1, { message: 'execution.reason: say why the app needs root' }).max(300),
  }, { error: (iss) => (iss.code === 'unrecognized_keys' ? 'execution: only runAs and reason. Root never implies privileged mode, capabilities, devices, the Docker socket or host access; those have their own mechanisms (services[] templates with sidecars.privileged)' : undefined) }).optional(),
  /**
   * SYSTEM-ONLY (owner decision 2026-12-02 §1, D117 R4; `security/systemIdentity.ts`): the execution
   * identity a built-in system app shipped with AuraOS runs as, declared explicitly (`root` only where
   * it is required today). Honoured only for a verified system installation (scope and source
   * `system`) and sealed once by the R4 migration; a later release's different value never changes a
   * seal (reported `identity-transition-required`; the owner's `aura admin apps run-as` is the
   * transition). Any other app declaring it is refused (`system-identity-not-allowed`): ordinary apps
   * ask for root with `execution` instead. A built-in app without it does not start (no root default).
   */
  systemIdentity: SystemIdentitySchema.optional(),
  /**
   * What happens when the user clicks the app icon while at least one instance is already running.
   * Only meaningful for apps where BOTH instanceMode='multi' AND activityMode='multi'.
   * 'new-instance' → always spawn a new backend process (activities opened explicitly via "+ NEW WINDOW")
   * 'new-activity' → attach a new activity to the first existing instance
   */
  defaultLaunch: z.enum(['new-instance', 'new-activity']).default('new-instance'),
  /**
   * Service-Charakter: wenn true, läuft die Backend-Instance weiter wenn die letzte Activity geschlossen wird.
   * Beispiel: Music Player im Hintergrund. Nutzer muss explizit APP CLOSE drücken um Backend zu beenden.
   */
  backgroundService: z.boolean().default(false),
  /**
   * The app hosts live sessions (shells, agent sessions) that a restart would
   * end: a new build of it (`aura build app --restart`, the pass after an OS
   * Update or Rebuild) does not restart its running instances. They switch to
   * the build on their next start (shell lib/appBuilds.ts).
   */
  keepRunningOnBuild: z.boolean().default(false),
  viewConfig: z.object({
    defaultWidth: z.number().int().min(320).default(800),
    defaultHeight: z.number().int().min(240).default(600),
    resizable: z.boolean().default(true),
  // prefault: an absent block is parsed as {}, so it gets the defaults above
  // (zod 4's .default({}) would return the {} as it is).
  }).prefault({}),
  /**
   * Free-flight activities (`presentation: 'flight'`). Opening one needs the
   * `shell.flight` permission, declared and granted by the owner. `maxPerApp`
   * caps live flights across all instances of the app; sizes are the
   * defaults for a flight that names none.
   */
  flight: z.object({
    maxPerApp: z.number().int().min(1).max(8).default(1),
    /** How a new flight shows up ('free' floating panel or 'edge' drawer). */
    defaultMode: z.enum(['free', 'edge']).optional(),
    /** Modes the user may switch between (default: both). */
    modes: z.array(z.enum(['free', 'edge'])).min(1).optional(),
    /** Default edge-drawer size: length along the edge ('full' = whole edge) × depth. */
    edgeSize: z.object({ length: z.union([z.number().int().min(120), z.literal('full')]), depth: z.number().int().min(120) }).optional(),
    defaultSize: z.object({ w: z.number().int().min(120), h: z.number().int().min(80) }).optional(),
    minSize: z.object({ w: z.number().int().min(80), h: z.number().int().min(60) }).optional(),
  }).optional(),
  lifecycleBasePath: z.string().default('/api/lifecycle'),
  /**
   * The app's preferred layout-strategy id. Free-form string so third-party
   * layout packs declared via `intentFilters`-style discovery (Phase 6 of
   * the workspace plan) can be picked. `'any'` means "no preference — the
   * workspace's current strategy stands". The shell validates the value
   * against `layoutRegistry.has(id)` at consumption time and falls back to
   * the workspace default on miss.
   *
   * The previous enum (`'fullscreen' | 'tiling' | 'windowed' | 'any'`) is
   * still accepted byte-identical — those ids are seeded in the default
   * registry.
   */
  preferredLayout: z.string().default('any'),
  /**
   * Per-app keymap action declarations. Each entry surfaces a remappable
   * shortcut in the OS Settings → Keyboard panel and becomes a registry
   * action with id `app.<manifest.id>.<entry.id>`. Apps register handlers
   * at runtime via `osClient.keymap.on(entry.id, handler)`.
   *
   * Apps cannot self-claim OS-scope ids — Zod pins `scope` to `'app'`. The
   * `defaultCombo` is canonicalised by the KeymapRegistry on load.
   */
  keymapActions: z.array(z.object({
    id:           z.string().regex(/^[a-z][a-z0-9.-]*$/, { message: "keymapActions[].id must be kebab/dot-case lowercase" }),
    label:        z.string().min(1).max(64),
    description:  z.string().optional(),
    category:     z.string().default('App'),
    defaultCombo: z.string().nullable().default(null),
    scope:        z.enum(['app']).default('app'),
  })).default([]),
  theme: z.object({
    mode: z.enum(['os-components', 'custom']).default('os-components'),
    accentColor: z.string().optional(),
  }).prefault({}), // as viewConfig
  /**
   * How the app participates in the OS theming pipeline (Theme Manager v2).
   *   'inherit'  → default. Proxy auto-injects `<link rel="stylesheet" href="/api/os/theme.css">`.
   *                App uses `var(--aura-color-*)`; light/dark + theme flow through automatically.
   *   'themed'   → app supplies its own palettes but adapts to the OS's (framework, themeId, mode).
   *                Proxy injects framework + theme-id + color-mode `<meta>` tags; no theme.css link.
   *                App reads the meta tags and picks a matching stylesheet; falls back to its default.
   *   'override' → app owns its palette entirely. Proxy injects only color-mode meta as a hint.
   *                Use sparingly — photo editors, accessibility tools, brand-locked experiences.
   *                ProcessManager surfaces a chip so users see why this app looks different.
   */
  themeStrategy: z.enum(['inherit', 'themed', 'override']).default('inherit'),
  /**
   * Optional content-provider declaration. Apps that expose structured data
   * to OTHER apps register paths here. The OS routes `/api/data/<authority>/...`
   * requests through this declaration and enforces permissions.
   */
  dataProvider: DataProviderSchema.optional(),
  /**
   * Android `<intent-filter>` equivalent. Each entry declares ONE filter that
   * makes this app a candidate handler for matching intents. The OS picks
   * the highest-scored candidate (mime specificity beats wildcard; priority
   * breaks ties) and routes via `startIntent`. Apps without filters can
   * still be launched directly via `start()` + `openActivity()`, or receive
   * an explicit intent (`intent.appId` set), which bypasses filters.
   *
   * The intent (incl. `extras`) reaches every handler: activityMode='multi'
   * apps via `onActivityCreate` (`data` = extras, plus `intent`), all others
   * — activityMode='none' apps and services — via the `onIntent` lifecycle
   * hook, also when already running. See `types/activity.ts`.
   */
  intentFilters: z.array(z.object({
    /** Canonical action, namespaced. e.g. `aura.intent.action.VIEW`. */
    action:     z.string().min(1),
    /** Optional category labels (intersected w/ intent's). e.g. `aura.intent.category.DEFAULT`. */
    category:   z.array(z.string()).default([]),
    /** Acceptable MIME types. `image/*` and `*\/*` count as wildcards in scoring. */
    dataMime:   z.array(z.string()).default([]),
    /** Acceptable URI schemes, e.g. `aura`, `http`, `https`. */
    dataScheme: z.array(z.string()).default([]),
    /** Manual tie-breaker — higher wins. Default 0. */
    priority:   z.number().int().default(0),
  })).default([]),

  /**
   * Interfaces this app OFFERS to others — the Interface Registry's catalog
   * layer. Declared here means "this app CAN provide it": the entry survives
   * the app being stopped (the manifest on disk is the source of truth), which
   * is what lets a consumer discover a provider that isn't running yet.
   * Materialised as a live, dialable address whenever an instance is up.
   */
  provides: z.array(ProvidedInterfaceSchema).default([]),
  /**
   * Interfaces this app NEEDS. Purely declarative — the OS never injects
   * anything. It drives the resolution report (satisfied / unmet), which is
   * how you find out WHY a composition doesn't work. Declaration, never
   * authorization: `"*"` declares every provider (CONSUMES_ALL).
   */
  consumes: z.array(ConsumesEntrySchema).default([]),
  /**
   * App hosts: the app or a sidecar served at the root of its own host name,
   * `{name}--{desktop host}` (see AppHostSchema). Only declared targets are
   * reachable; the Interface Registry lists each as an `http/host` entry.
   */
  hosts: z.array(AppHostSchema).default([]),
  /** Delegated access by other apps (D104): see `CompositionSchema`. */
  composition: CompositionSchema.optional(),
  /**
   * Where the app's source is developed — opt-in, for apps others may work
   * on. Bundles never ship `.git`; this (plus the release commit Nexus records
   * at publish, see nexus/AppSource.ts) is what lets `aura dev checkout` turn
   * an installed copy into a git checkout. Not the same as `publish.repo`,
   * which is where a git publish pushes releases to.
   *   • `url`    — `gitlab.com/<owner>/<repo>`, an https URL, or `git@host:owner/repo`.
   *   • `branch` — the development branch (default: the repo's default branch).
   *   • `commit` — the commit this copy was built from. Publish fills in
   *                `branch` + `commit` in the RELEASED manifest (never the
   *                source tree), so leave it empty (`""`) in the repo.
   */
  repository: z.object({
    url:    z.string().min(1),
    branch: z.string().min(1).optional(),
    commit: z.string().regex(/^([0-9a-f]{7,64})?$/, { message: 'commit must be a git commit hash (or "")' }).optional(),
  }).optional(),
  /**
   * Who may change the installed copy's source (Track P). `defaultMode` is
   * the release's default for every installation; the owner's choice per
   * installation is the install record's `sourceMode` (nexus/AppSource.ts
   * `effectiveSourceMode`).
   *   • `closed` — the source is read-only to agents and other apps
   *                (`aura mount` read-only, `--wr` refused); changes go
   *                through a patch workspace and an approved activation.
   *   • `open`   — a writable developer checkout, after the owner's approval
   *                (`aura dev open`).
   * An app built here (`aura dev new`, no install record) is its author's
   * own checkout and is always open.
   */
  source: z.object({
    defaultMode: z.enum(['closed', 'open']).default('closed'),
  }).optional(),
  /**
   * Optional Nexus publish metadata. Drives `aura nexus publish` — none of
   * these are runtime fields, they just steer the publisher when an author
   * runs the command without flags.
   *   • `repo`     — `github.com/<user>/<repo>` for git publish.
   *   • `registry` — `ghcr.io/<user>/<repo>` for OCI publish.
   *   • `channels` — channel labels the publisher will tag against (in
   *                  addition to `<version>` and `latest`).
   *   • `ignore`  — extra paths excluded from the publish tarball/work-tree.
   *                  Defaults strip the usual build artefacts.
   */
  publish: z.object({
    repo:     z.string().optional(),
    registry: z.string().optional(),
    channels: z.array(z.string()).default(['stable']),
    ignore:   z.array(z.string()).default([
      'node_modules', '.next', 'dist', '.astro', '.turbo', '.cache',
    ]),
  }).optional(),
  /**
   * Optional storefront metadata. Surfaces in the Nexus app store's browse +
   * detail views. On OCI publish these fields are embedded into the artifact's
   * manifest annotations (`app.aura.*` + OCI standard keys) so the store can
   * read them back from `oras manifest fetch` without pulling the bundle.
   * None are runtime fields — the OS ignores them at spawn time.
   *   • `publisher`       — author/vendor label ("Aura Labs").
   *   • `homepage`        — project/marketing URL.
   *   • `license`         — SPDX id or short label ("MIT", "Proprietary").
   *   • `tags`            — free-form search keywords.
   *   • `longDescription` — multi-paragraph body for the detail page. Plain text.
   *   • `screenshots`     — https URLs, or image files relative to the app
   *                          directory (`store/shot1.png`). On OCI publish files
   *                          are uploaded into the registry (the app's listing,
   *                          nexus/OciListing.ts); the git store takes URLs or
   *                          `aura nexus app screenshots add`.
   */
  store: z.object({
    publisher:       z.string().max(64).optional(),
    homepage:        z.string().url().optional(),
    license:         z.string().max(32).optional(),
    tags:            z.array(z.string().max(24)).max(16).default([]),
    longDescription: z.string().max(4096).optional(),
    screenshots:     z.array(z.string().min(1).refine(
      (s) => /^https:\/\//i.test(s) || (!/^[a-z][a-z0-9+.-]*:/i.test(s) && !s.startsWith('/') && !s.split(/[\\/]/).includes('..')),
      { message: 'screenshot must be an https URL or an image path inside the app (no leading /, no ..)' },
    )).max(8).default([]),
  }).optional(),
  /**
   * Free-form, app-defined metadata. The OS stores it and returns it verbatim
   * via /api/apps, but never interprets it — for app-to-app markers/config that
   * are NOT part of the platform contract. Values are `unknown`, so nothing
   * inside is stripped on parse.
   */
  metadata: z.record(z.string(), z.unknown()).optional(),
  /**
   * Cross-app dependencies. Declared by author, enforced at install time
   * (the Nexus installer warns / refuses if a required dep is missing).
   * v1: the installer warns + lists missing deps; v2 auto-installs them
   * recursively. `version` is a semver range parsed by the resolver.
   */
  dependencies: z.array(z.object({
    id:      z.string().regex(/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/),
    version: z.string(),
  })).default([]),
  /**
   * Sibling RUNTIME services this app brings up as its own environment —
   * a declarative form of the "spawn a foreign Docker image as a sibling
   * container and proxy it" pattern (com.aura.whisper, com.aura.hermes).
   *
   * Each entry is one Docker image the app runs alongside itself on the
   * shared `aura-net` network. The @aura/app-sdk `createSidecars(...)` helper
   * consumes this array to ensure/teardown the containers and reverse-proxy
   * one of them as the app's UI — so a bring-your-own-runtime app no longer
   * hand-rolls `docker run`, naming, DNS, volumes, health, and teardown.
   *
   * Two ways to run them, both `sandbox: 'container'`:
   *   • OS-managed (official): entries are TEMPLATES the OS starts on request
   *     (`osSidecars().spawn({ template })`, permission `sidecars.spawn`) —
   *     no docker tool in the app. See SidecarManager / sidecar-spec.ts.
   *   • App-managed: the SDK runs docker itself, which needs `tools`
   *     including `"docker"` (the OS only binds the socket for those apps).
   * Either way sibling containers are named `aura-<instanceId>--<name>` and
   * labelled `aura.parent=<instanceId>` so the OS can reap them.
   *
   * All fields beyond the original set are optional, so manifests written for
   * the SDK path parse unchanged.
   */
  services: z.array(z.object({
    /** Service id; becomes the container suffix `aura-<instanceId>--<name>`. */
    name:  z.string().regex(/^[a-z][a-z0-9-]*$/, { message: 'service.name must be kebab-case lowercase' }),
    /** Docker image reference to run (e.g. `nousresearch/hermes-agent:latest`). */
    image: z.string().min(1),
    /** Command/args appended after the image (overrides/sets the image CMD). */
    command: z.array(z.string()).default([]),
    /** Pre-pull the image at install time (Nexus) instead of first boot. */
    prePull: z.boolean().default(false),
    /** Port inside the service to reverse-proxy / health-check. */
    port: z.number().int().min(1).max(65535).optional(),
    /** When true, this service's `port` is what the app window renders. */
    proxyDashboard: z.boolean().default(false),
    /**
     * Extra env passed to the service container (`-e KEY=VALUE`). A value is
     * a literal or a D108 reference resolved at spawn (`{ fromSetup, map? }`,
     * `{ fromSecret }`; types/setupManifest.ts), never a template string.
     */
    env: z.record(z.string(), EnvValueSchema).default({}),
    /** Named volumes mounted into the service; volume = `aura-<appId>-<name>`. */
    volumes: z.array(z.object({
      name:   z.string().regex(/^[a-z][a-z0-9-]*$/),
      target: z.string().min(1),
      /** OS sidecars: one dir per TEMPLATE shared by every sidecar spawned from it (default: per sidecar). */
      shared: z.boolean().optional(),
      /** SDK path only: explicit external volume. The OS refuses it (it would escape the app's area). */
      volume: z.string().optional(),
      /** SDK path only: explicit volume subpath. The OS refuses it, as above. */
      subpath: z.string().optional(),
    })).default([]),
    /** Names of env vars the sidecar inherits (from OS Context for OS sidecars). Missing names are skipped. */
    envInherit: z.array(z.string()).optional(),
    /** Sidecar gets the app's identity + OS URL (+ its own token for OS sidecars). */
    inheritIdentity: z.boolean().optional(),
    /** `AURA_PERMISSIONS` = the app's permissions[]. */
    inheritPermissions: z.boolean().optional(),
    /** The app's granted tools at /aura/my-tools. */
    inheritTools: z.boolean().optional(),
    /**
     * OS sidecars: tools of THIS sidecar at /aura/my-tools (its own allowlist
     * dir, not the app's). A subset of the app's `tools[]` — `*` / `#` are
     * allowed and the OS intersects the list with the app's grant, so a
     * sidecar never holds a tool its app doesn't. `[]` = own dir, filled at
     * runtime (`osSidecars().tools(name).grant(…)`, permission
     * `sidecars.tools`). Exclusive with `inheritTools`. The SDK docker path
     * ignores it.
     */
    tools: z.array(z.string()).optional(),
    /**
     * The app's own App Home at /home/aura (D65: the installation's, never a
     * user's Private Home) plus `HOME=/home/aura`. The app process already
     * has it, so a sidecar inheriting it doesn't exceed its app — no extra
     * permission.
     */
    inheritHome: z.boolean().optional(),
    /**
     * D107 §4: the sidecar's home. `none`; `app` (= `inheritHome: true`, the
     * alias); `owner-environment`: the same home and identity as the app
     * process (the Private Home under the user's uid when the instance is
     * `private`, which needs the grant `home.private.sidecar:<name>`).
     */
    home: z.enum(SIDECAR_HOMES).optional(),
    /** The app's cross-app mounts at /mnt/aura (live). */
    inheritMounts: z.boolean().optional(),
    /**
     * OS sidecars (D107, ARI `network.isolation`): `instance` puts the
     * sidecar on its instance's own network only (the app's container, its
     * isolated siblings and the shell reach it; no other app does), `shared`
     * on the shared app network. Default: `instance` for a sidecar that
     * inherits the app's home (it holds the app's credentials), else
     * `shared`. Mandatory: a runtime that can't isolate refuses the sidecar.
     */
    network: z.enum(['instance', 'shared']).optional(),
    /**
     * The sidecar runs a nested sandbox (user namespaces, e.g. bwrap):
     * the runtime must declare `userNamespaces`, else the app is refused
     * (capability-missing). Never granted by weakening the container.
     */
    userNamespaces: z.boolean().optional(),
    /** The host docker socket — host root. Only if the app itself holds the docker tool. */
    inheritDockerSocket: z.boolean().optional(),
    /** `--cap-add` (OS sidecars: needs `sidecars.privileged`). */
    capabilities: z.array(z.string()).optional(),
    /** `--device` (OS sidecars: needs `sidecars.privileged`). */
    devices: z.array(z.string()).optional(),
    /** `--privileged` (OS sidecars: needs `sidecars.privileged`). */
    privileged: z.boolean().optional(),
    /** Host port publishing `-p host:container` (OS sidecars: needs `sidecars.privileged`). */
    publish: z.array(z.object({
      host:      z.number().int().min(1).max(65535),
      container: z.number().int().min(1).max(65535),
    })).optional(),
    /** `--user`. */
    user: z.string().optional(),
    /** `--workdir`. */
    workdir: z.string().optional(),
    /** Resource limits (`--memory`, `--cpus`). */
    limits: z.object({
      memory: z.string().regex(/^\d+[bkmg]?$/i).optional(),
      cpus:   z.number().positive().optional(),
    }).optional(),
    /** OS sidecars: one-shot init run (same image, volumes, env) before the first start; replaces the SDK's `onSeed`. */
    seed: z.object({ command: z.array(z.string()).min(1) }).optional(),
    /** DNS servers for the service container (app containers get none by default). */
    dns: z.array(z.string()).default([]),
    /** Docker restart policy for the service. */
    restart: z.enum(['no', 'on-failure', 'always', 'unless-stopped']).default('unless-stopped'),
    /**
     * Keep this sidecar running across a RESTART (or crash) of the instance:
     * the OS parks it (label `aura.keep-restart=1`) and the restarted instance
     * adopts it; an explicit stop/kill still removes it at once, and it is
     * reaped if the instance isn't back within the grace. App-managed (SDK
     * docker mode) sidecars only for now. See app-manager/sidecarParking.ts.
     */
    keepAcrossRestart: z.boolean().optional(),
    /** Optional readiness probe used to gate `proxyDashboard` traffic. */
    readiness: z.object({
      path:      z.string().default('/'),
      timeoutMs: z.number().int().min(1000).default(600_000),
    }).optional(),
  })).default([]),
}).refine(
  (m) => m.componentType !== 'service' || m.activityMode === 'none',
  { message: "componentType: 'service' requires activityMode: 'none' — services cannot host activities", path: ['componentType'] },
).refine(
  // The registry's unique ref is `<appId>/<name>`, so a duplicate name inside
  // one app would make resolution ambiguous with no way to express which was
  // meant. Caught here rather than at registration, where it would be silent.
  (m) => new Set(m.provides.map((p) => p.name)).size === m.provides.length,
  { message: 'provides[].name must be unique within an app', path: ['provides'] },
).refine(
  (m) => new Set(m.hosts.map((h) => h.name)).size === m.hosts.length,
  { message: 'hosts[].name must be unique within an app', path: ['hosts'] },
).refine(
  // The registry lists hosts beside provides under the same `<appId>/<name>` ref.
  (m) => m.hosts.every((h) => !m.provides.some((p) => p.name === h.name)),
  { message: 'a hosts[].name must not repeat a provides[].name', path: ['hosts'] },
).refine(
  (m) => m.hosts.every((h) => !h.service || m.services.some((s) => s.name === h.service)),
  { message: 'hosts[].service must name a services[] template of this manifest', path: ['hosts'] },
).refine(
  // A sidecar has no port to fall back on but its template's.
  (m) => m.hosts.every((h) => !h.service || h.port != null || m.services.find((s) => s.name === h.service)?.port != null),
  { message: 'hosts[].port is required when its service template declares no port', path: ['hosts'] },
).refine(
  // R2: PRoot runs an app only under its own app identity (a root tracee reaches the master).
  (m) => !(m.execution && m.sandbox === 'proot'),
  { message: 'execution.runAs root can\'t run on the proot runtime (it runs apps only under their own app identity): use sandbox container', path: ['execution'] },
).superRefine((m, ctx) => {
  // D108: profiles, fields, `when` and env references must agree (types/setupManifest.ts).
  for (const i of setupManifestIssues(m)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: i.path, message: i.message });
});

export type AppManifest = z.infer<typeof AppManifestSchema>;

/** An app's `proxy` settings with every default filled in (`resolveProxyConfig`). */
export interface ProxyConfig {
  injectMeta:           boolean;
  injectConsoleRelay:   boolean;
  injectKeyForwarder:   boolean;
  injectIdentityScript: boolean;
  injectInputCompat:    boolean;
  injectEventSourceMux: boolean;
  exposeAllPaths:       boolean;
}

/** The app's `proxy` settings, defaults filled in. Any field set on `manifest.proxy` wins. */
export function resolveProxyConfig(manifest: AppManifest): ProxyConfig {
  const p = manifest.proxy ?? {};
  return {
    injectMeta:           p.injectMeta           ?? true,
    injectConsoleRelay:   p.injectConsoleRelay   ?? true,
    injectKeyForwarder:   p.injectKeyForwarder   ?? true,
    injectIdentityScript: p.injectIdentityScript ?? true,
    injectInputCompat:    p.injectInputCompat    ?? true,
    injectEventSourceMux: p.injectEventSourceMux ?? true,
    exposeAllPaths:       p.exposeAllPaths       ?? false,
  };
}

/** The upstream path of a lifecycle hook. The machine proxy strips its prefix, so every app serves these at the root. */
export function lifecyclePath(hook: string): string {
  return `/api/lifecycle/${hook}`;
}
