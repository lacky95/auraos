/** Types of session-hosts.mjs: the shell's dependency-free copy of the system app ids (equal to core system/systemApps.ts, test/session-hosts.test.ts). */
export const TERMINAL_APP_ID: string;
export const SESSION_HOST_APPS: ReadonlySet<string>;
export const AURASHELLD_APP_ID: string;
export const SETTINGS_APP_ID: string;
export const OWNER_AGENT_APPS: ReadonlySet<string>;
export const CONSOLE_APP_ID: string;
export const OWNER_UPSTREAM_APPS: ReadonlySet<string>;
export function isInstanceIdOf(instanceId: string, appId: string): boolean;
