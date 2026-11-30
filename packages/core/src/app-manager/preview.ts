/**
 * Moved to `previews/preview.ts` (stream D3). This re-export keeps the core
 * barrel's `export * from './app-manager/preview.js'` line working until the
 * lead retargets it (hot file `src/index.ts`); delete it with that hunk.
 */
export { PREVIEW_IDLE_MS, previewTitle } from '../previews/index.js';
