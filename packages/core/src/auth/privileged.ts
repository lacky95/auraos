/**
 * Which grants need the owner's password, in one place (contract leaf,
 * dep-check `contract-leaf`): the GrantStore-privileged permissions
 * (`isPrivilegedPermission`) and the high-risk items of an approval
 * (`isHighRiskTool`, `isHighRiskPermission`, owner decision 5-main item 3,
 * D9, D139). Every approval that can add one of these items asks `fresh`:
 * the install review (shell lib/approvals/display.ts `installRisks`), the
 * owner's admin grant and manifest edit (shell lib/approvals/admin.ts
 * `grantLevel` / `manifestEditLevel`) and the setup approval (setup/contracts.ts
 * `setupApplyClass`, which also makes it forced). A Context key is always
 * high-risk (it hands over a secret). The wizard's preview (@aura/ui
 * setup/approvalSummary.ts) keeps a twin, held equal by the shell test
 * `setup-approval-display`.
 *
 * Imports no other core module at runtime except `auth/appAccess.ts` (a leaf
 * of the same module).
 */
import { isAppAccessPermission } from './appAccess.js';

/**
 * Permissions that only take effect when the owner grants them.
 * `notifications.read` (phase 5) additionally carries a read scope
 * (`GrantRecord.read`): which senders, and whether secret items count.
 */
export const PRIVILEGED_PERMISSIONS = [
  'notifications.locked', 'notifications.popup', 'notifications.read', 'notifications.systemModal',
  // The owner's System Terminal (D25, D29, 5.16). `terminal.embed`: create
  // Terminal sessions and show and close the ones it created (each is also
  // granted per session). `terminal.sessions.list`: read every session's metadata.
  // `terminal.screen.read`: programmatic screen access (5.16), with the list
  // grant: whether a listed session's program says it is busy.
  // `terminal.sessions.input`: programmatic input (5.16), with the list grant:
  // type text and keys into a listed session, as the owner.
  'terminal.embed', 'terminal.sessions.list', 'terminal.screen.read',
  'terminal.sessions.input',
  // The Terminal filesystem API (D115, sessions/fsContracts.ts TERMINAL_FS_PERMISSIONS), each
  // with the list grant: read (list, stat, read), write (create, edit, mkdir), move, and delete
  // (delete and every destructive class: replace, truncate, a replacing move). Independent of
  // input, screen and embed. Destructive ops also need the owner's approval each time.
  'terminal.fs.read', 'terminal.fs.write', 'terminal.fs.move', 'terminal.fs.delete',
  // Flights: floating windows above every workspace (owner, 2026-12-23). Was
  // `system.overlay`, declared but never checked; apps that declared it at the
  // rename keep it through the boot migration (catalog AppCatalog `migrateFlightGrants`).
  'shell.flight',
  // App overlays over the desktop (owner, 2026-12-23: the Shell Overlay API,
  // shell lib/overlays/service.ts). No migration: the permission is new.
  'shell.overlays',
] as const;

/**
 * Writing an OS-wide KV topic (`/api/kv/os/<topic>`: the theme, keymap, lock
 * screen, notification settings, ...): one family of privileged permissions,
 * one per topic. Declaring it only requests it; the owner grants it. The
 * owner acting through system Settings (D45) is the owner and needs none.
 */
export const KV_OS_WRITE_PERMISSION_RE = /^system\.kv\.os\.[A-Za-z0-9_-]{1,128}\.write$/;
/** `credential.read:<NAME>` (D56): GrantStore.ts `credentialReadPermission`. */
export const CREDENTIAL_READ_PERMISSION_RE = /^credential\.read:[A-Z_][A-Z0-9_]{0,63}$/;
/** `home.private` / `home.private.sidecar:<name>` (D107-a, D108 P9): GrantStore.ts. */
export const HOME_PRIVATE_PERMISSION_RE = /^home\.private(\.sidecar:[a-z][a-z0-9-]{0,47})?$/;
/** `context.read:<KEY>` (stream C, Q7): GrantStore.ts `contextReadPermission`. */
export const CONTEXT_READ_PERMISSION_RE = /^context\.read:[A-Z_][A-Z0-9_]{0,127}$/;
/** `home.inherit.sidecar:<template>` (B12b): GrantStore.ts `homeInheritSidecarPermission`. */
export const HOME_INHERIT_SIDECAR_PERMISSION_RE = /^home\.inherit\.sidecar:[a-z][a-z0-9-]{0,47}$/;
/** `context.key:<selector>` (D120): GrantStore.ts `contextKeyGrantPermission`. */
export const CONTEXT_KEY_GRANT_PERMISSION_RE = /^context\.key:(?:[A-Z_][A-Z0-9_]{0,127}|[A-Z][A-Z0-9_]{1,62}_\*|\*)$/;
/** `interface.use:<provider>/<interface>` (D112): GrantStore.ts `interfaceUsePermission`. */
export const INTERFACE_USE_PERMISSION_RE = /^interface\.use:([a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+)\/([a-z][a-z0-9-]{0,127})$/;

/** A permission only the owner grants (GrantStore accepts it; it counts only as a grant). */
export function isPrivilegedPermission(p: string): boolean {
  return (PRIVILEGED_PERMISSIONS as readonly string[]).includes(p) || KV_OS_WRITE_PERMISSION_RE.test(p)
    || CREDENTIAL_READ_PERMISSION_RE.test(p) || CONTEXT_READ_PERMISSION_RE.test(p) || HOME_PRIVATE_PERMISSION_RE.test(p)
    || HOME_INHERIT_SIDECAR_PERMISSION_RE.test(p)
    || isAppAccessPermission(p) || CONTEXT_KEY_GRANT_PERMISSION_RE.test(p)
    || INTERFACE_USE_PERMISSION_RE.test(p);
}

// ── high-risk approval items (5-main item 3, D9, D139) ───────────────────────

/** Tools that hand over the host or every tool: docker, every tool (`*`), all except the named ones (`#`). */
export const HIGH_RISK_TOOLS = ['docker', '*', '#'] as const;
/** Manifest permissions the install review names as high-risk (beyond the GrantStore-privileged ones). */
export const INSTALL_RISK_PERMISSIONS = ['sidecars.privileged', 'sidecars.anyImage', 'apps.mount', 'sidecars.mounts', 'apps.port'] as const;
/** Permission families the install review names as high-risk: the owner's Terminal, notifications beyond its own, OS-wide KV. */
export const INSTALL_RISK_PERMISSION_PREFIXES = ['terminal.', 'notifications.', 'system.kv.os.'] as const;

/** A tool whose grant needs the password (D9). */
export const isHighRiskTool = (tool: string): boolean => (HIGH_RISK_TOOLS as readonly string[]).includes(tool);

/** A permission the install review lists as high-risk (shell `installRisks`). */
export function isInstallRiskPermission(p: string): boolean {
  return (INSTALL_RISK_PERMISSIONS as readonly string[]).includes(p) || INSTALL_RISK_PERMISSION_PREFIXES.some((x) => p.startsWith(x));
}

/** A permission whose grant or approval needs the password anywhere: install-risk or GrantStore-privileged. */
export const isHighRiskPermission = (p: string): boolean => isInstallRiskPermission(p) || isPrivilegedPermission(p);
