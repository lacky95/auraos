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
 * Imports no other core module at runtime except the permission registry
 * (capabilities/permissionDefinitions.ts, a declared contract leaf).
 */
import {
  PRIVILEGED_PERMISSIONS, INSTALL_RISK_PERMISSIONS, isPrivilegedPermission,
  KV_OS_WRITE_PERMISSION_RE, CREDENTIAL_READ_PERMISSION_RE, HOME_PRIVATE_PERMISSION_RE, CONTEXT_READ_PERMISSION_RE,
  HOME_INHERIT_SIDECAR_PERMISSION_RE, CONTEXT_KEY_GRANT_PERMISSION_RE, INTERFACE_USE_PERMISSION_RE,
} from '../capabilities/permissionDefinitions.js';

/**
 * The privileged permissions and their families are DEFINED in the canonical
 * permission registry (capabilities/permissionDefinitions.ts, D129, D9 batch K):
 * class `privileged`, `owner-grant` or `app-access`. Re-exported here so every
 * approval path keeps reading one place.
 */
export {
  PRIVILEGED_PERMISSIONS, INSTALL_RISK_PERMISSIONS, isPrivilegedPermission,
  KV_OS_WRITE_PERMISSION_RE, CREDENTIAL_READ_PERMISSION_RE, HOME_PRIVATE_PERMISSION_RE, CONTEXT_READ_PERMISSION_RE,
  HOME_INHERIT_SIDECAR_PERMISSION_RE, CONTEXT_KEY_GRANT_PERMISSION_RE, INTERFACE_USE_PERMISSION_RE,
};

// ── high-risk approval items (5-main item 3, D9, D139) ───────────────────────

/** Tools that hand over the host or every tool: docker, every tool (`*`), all except the named ones (`#`). */
export const HIGH_RISK_TOOLS = ['docker', '*', '#'] as const;
/* Manifest permissions the install review names as high-risk (beyond the GrantStore-privileged ones):
   `INSTALL_RISK_PERMISSIONS`, the registry's class `install-approved` (imported above). */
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
