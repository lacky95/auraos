/**
 * Who may read a KV namespace: `os` only through the key allowlist below
 * (`osKvReadAllowed`), `app/<id>` only by that app. The KV route and the app
 * event views both ask here, so a value can't reach a caller over the event
 * stream that the route would refuse.
 */
export const kvReadAllowed = (namespace: string, callerAppId: string): boolean =>
  namespace === 'os' || namespace === `app/${callerAppId}`;

/**
 * D117.4 (owner OD4, X16 `inv.security-state-not-app-readable`): the `os`
 * keys an app may read, one by one. Security configuration and state (the
 * lock screen, notification settings, app enablement, Nexus sources, sidecar
 * limits, …) and every key not named here are not app-readable. The owner
 * (also acting through an app, D45) and the trusted owner agents (D29) read
 * every key; that is the route's caller check, not this list.
 */
export const OS_KV_APP_READ_KEYS: ReadonlySet<string> = new Set(['theme', 'keymap', 'clockFormat', 'locale', 'timeZone']);

/**
 * D117.4 (OD4): narrow exceptions, per key, for the active system copy of an
 * app (AppManager `isTrustedSystemCopy`), never by id alone and never a
 * wildcard. Each goes away when the app gets a dedicated route for it.
 */
export const OS_KV_SYSTEM_APP_READ_KEYS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  // Settings shows and edits these pages (General, Lock screen, Access, Workspaces, Activities).
  'com.aura.settings': new Set(['lockscreen', 'notifications', 'workspaces', 'lastWindow', 'restoreSession', 'lazyActivities', 'frontendLog']),
  // The owner's shell-control MCP (shell-api.ts) reads the lock screen and the workspaces.
  'com.aura.aurashelld': new Set(['lockscreen', 'workspaces']),
});

/** D117.4: whether an app (not the owner) may read `os:<key>`. `systemCopy`: the caller is the app's active system copy. */
// @security-control inv.security-state-not-app-readable
export const osKvReadAllowed = (key: string, callerAppId: string, systemCopy: boolean): boolean =>
  OS_KV_APP_READ_KEYS.has(key) || (systemCopy && (OS_KV_SYSTEM_APP_READ_KEYS[callerAppId]?.has(key) ?? false));

/**
 * The `os` keys whose changes an app's event view carries (`kv:changed`):
 * the desktop preferences an app follows to look and behave like the rest of
 * the OS. An allowlist, so a new `os` key (the lock screen, workspaces and
 * their windows, notification settings, Nexus sources, ...) stays out of
 * every app's stream until it is added here.
 */
export const OS_KV_EVENT_KEYS: ReadonlySet<string> = new Set(['theme', 'keymap', 'clockFormat', 'locale', 'timeZone']);

/** Whether an app's event view carries `kv:changed` for this key. */
export const kvEventAllowed = (namespace: string, key: unknown, callerAppId: string): boolean =>
  namespace === 'os'
    ? typeof key === 'string' && OS_KV_EVENT_KEYS.has(key)
    : kvReadAllowed(namespace, callerAppId);
