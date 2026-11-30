/**
 * The catalog's refusal of a disabled app (its enable state), shared by every
 * launch path: the lifecycle's `start` and the supervisor's `startService`
 * (moved from `AppManager.ts` by stream D3).
 */
import { AuraError } from '../errors/auraError.js';

/** A disabled app refuses launches: 409 `app-disabled` with the way to enable it (D105 Pass B, review row 24). */
export function appDisabledError(appId: string): AuraError {
  return new AuraError(409, {
    error: 'app-disabled', category: 'conflict', target: appId,
    message: `App ${appId} is disabled.`,
    hint: `Enable it from Settings → Apps or run \`aura enable app ${appId}\`.`,
  });
}
