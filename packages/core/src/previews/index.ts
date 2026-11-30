/**
 * The previews module (D97 Phase 8, sector Execution): the preview region of
 * AppManager.ts (PreviewService.ts) and `preview.ts`, moved by stream D3
 * behind the contract in types.ts. Not exported from the core barrel (the
 * barrel names `preview.ts`, as before the move).
 */
export * from './types.js';
import type { PreviewPorts, PreviewService } from './types.js';

export type CreatePreviewService = (ports: PreviewPorts) => PreviewService;

export { createPreviewService } from './PreviewService.js';
export { PREVIEW_IDLE_MS, previewTitle } from './preview.js';
