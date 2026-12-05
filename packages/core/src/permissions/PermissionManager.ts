import type { AppRegistry } from '../catalog/index.js';
import {
  ENFORCED_PERMISSIONS, declarationDecision, logPermissionRefusal, unknownPermissionError,
} from '../capabilities/permissionDefinitions.js';

/**
 * Every permission AuraOS defines is enforced: the list is
 * `BUILTIN_PERMISSIONS` of the canonical permission registry
 * (capabilities/permissionDefinitions.ts, D129). The MVP auto-grant is gone
 * (D9 batch K, ARCH-REVIEW B5, D117 "no silent fallbacks").
 */
export { ENFORCED_PERMISSIONS };

/**
 * The manifest gate: whether an app's `permissions[]` alone allow a
 * permission. Same decision as `Authorizer.authorize` for an instance of the
 * app (one semantics, `declarationDecision`), minus the grant lookup:
 *   - `system` (shell-internal, in-process) → allowed
 *   - a name the registry does not define → denied, logged as a structured
 *     D105 refusal
 *   - defined, not declared → denied (no auto-grant)
 *   - declared, and its class is decided by the declaration (`declared`,
 *     `install-approved`) → allowed
 *   - declared, but its class needs the owner's grant (`privileged`,
 *     `owner-grant`, `app-access`) or is a user's (`user-grant`) → denied:
 *     a declaration only requests it; ask the Authorizer, which reads the grant
 */
export class PermissionManager {
  /** `getById`: the app's manifest as its authorization reads it (AppManager `effectiveManifest`, D108). */
  constructor(private readonly registry: Pick<AppRegistry, 'getById'>) {}

  hasPermission(sourceAppId: string | 'system', permission: string): boolean {
    if (sourceAppId === 'system') return true;

    const manifest = this.registry.getById(sourceAppId);
    const d = declarationDecision(manifest?.permissions, permission);
    switch (d.outcome) {
      case 'declared':
        return true;
      case 'unknown':
        logPermissionRefusal({ ...unknownPermissionError(permission, sourceAppId), subject: sourceAppId });
        return false;
      case 'undeclared':
        logPermissionRefusal({
          error: 'access-denied', reason: 'missing-permission', category: 'missing-declaration', holder: 'caller',
          permission: d.permission, manifestField: 'permissions[]', subject: sourceAppId,
          message: `${sourceAppId} does not declare '${d.permission}' in app.manifest.json permissions[]`,
          hint: `aura grant perms ${sourceAppId} ${d.permission}`,
        });
        return false;
      default:
        logPermissionRefusal({
          error: 'access-denied', reason: 'missing-permission', category: 'missing-permission', holder: 'owner-grant',
          permission: d.permission, subject: sourceAppId,
          message: `'${d.permission}' (${d.class}) is not decided by a declaration: the Authorizer checks the owner's grant`,
        });
        return false;
    }
  }
}
