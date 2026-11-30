/**
 * The activities module (D97 Phase 8, sector Execution; stream D1): the
 * activities region of AppManager.ts lives in `ActivityService.ts` behind the
 * frozen contract (`types.ts`), with the intent resolver (`IntentResolver.ts`).
 * Not exported from the core barrel yet (the barrel still names
 * `app-manager/IntentResolver.ts`, a forwarder until the lead's hunk).
 */
export * from './types.js';
import type { ActivityPorts } from './types.js';
import { createActivityService, type ActivityModule } from './ActivityService.js';

/** Builds the activity service over its ports (called by `bootSystem()`, D7; the facade's constructor until then). */
export type CreateActivityService = (ports: ActivityPorts) => ActivityModule;
export { createActivityService, type ActivityModule };
export {
  INTENT_FLAGS, IntentError, IntentResolver, intentPayload, parseIntentRejection, scoreFilter,
  type Intent, type IntentFilterDecl, type IntentFlag, type IntentMatch, type IntentPayload, type IntentRejection,
} from './IntentResolver.js';
