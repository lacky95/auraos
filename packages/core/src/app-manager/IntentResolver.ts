/**
 * Moved to `activities/IntentResolver.ts` (Phase 8 D1). This forwarder keeps
 * the core barrel's `export * from './app-manager/IntentResolver.js'` working
 * until the lead applies the barrel hunk (a hot file); then it is deleted.
 */
export {
  INTENT_FLAGS, IntentError, IntentResolver, intentPayload, parseIntentRejection, scoreFilter,
  type Intent, type IntentFilterDecl, type IntentFlag, type IntentMatch, type IntentPayload, type IntentRejection,
} from '../activities/index.js';
