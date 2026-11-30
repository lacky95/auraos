/**
 * The built-in system apps the kernel and the shell name (philosophy audit
 * N2, #9; 5b): each id once, here. System-app identity is legitimate; a copy
 * of the id in another file is not. Everything else (which routes a system
 * app may call, what its instances are) is decided where it is enforced, by
 * these names. A contract leaf (Foundation): no imports. Published as
 * `@aura/core/system-apps` for the shell's plain-ESM server files.
 */

/** The System Terminal (D25, D58, D69). */
export const TERMINAL_APP_ID = 'com.aura.terminal';
/** The shell's own agent daemon. */
export const AURASHELLD_APP_ID = 'com.aura.aurashelld';
export const SETTINGS_APP_ID = 'com.aura.settings';
export const NEXUS_APP_ID = 'com.aura.nexus';

/**
 * D69 (stream T): the apps whose instances are each ONE user's session host.
 * Longer term a manifest field; for now this one list (no framework).
 */
export const SESSION_HOST_APP_IDS: ReadonlySet<string> = new Set([TERMINAL_APP_ID]);

/** Apps that act for a user as the owner's agents (the shell relays their calls, D89 B4). */
export const OWNER_AGENT_APP_IDS: ReadonlySet<string> = new Set([TERMINAL_APP_ID, AURASHELLD_APP_ID]);

/** The Console app (log collector of the owner's shell and app iframes). */
export const CONSOLE_APP_ID = 'com.aura.console';
/** Apps whose server only the owner level reaches through the shell, relay-claimed (IR-3: the Console's logs). */
export const OWNER_UPSTREAM_APP_IDS: ReadonlySet<string> = new Set([...OWNER_AGENT_APP_IDS, CONSOLE_APP_ID]);

/**
 * Whether an instance id is one of `appId`'s instances: the app id itself or
 * `<appId>-<n>` (the kernel's naming). The one place outside AppManager that
 * reads the format.
 */
export function isInstanceIdOf(instanceId: string, appId: string): boolean {
  return instanceId === appId || instanceId.startsWith(`${appId}-`);
}
