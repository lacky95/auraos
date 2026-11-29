/**
 * The activities module (D97 Phase 8, sector Execution). Stage 0: the frozen
 * contract and the factory signature only; stream D1 adds the implementation
 * (moved from AppManager.ts with `IntentResolver.ts`). Not exported from the
 * core barrel yet.
 */
export * from './types.js';
import type { ActivityPorts, ActivityService } from './types.js';

/** Builds the activity service over its ports (called by `bootSystem()`, D7). */
export type CreateActivityService = (ports: ActivityPorts) => ActivityService;
