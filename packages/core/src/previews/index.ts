/**
 * The previews module (D97 Phase 8, sector Execution). Stage 0: the frozen
 * contract and the factory signature only; stream D3 moves the preview region
 * of AppManager.ts and `app-manager/preview.ts` here. Not exported from the
 * core barrel yet.
 */
export * from './types.js';
import type { PreviewPorts, PreviewService } from './types.js';

export type CreatePreviewService = (ports: PreviewPorts) => PreviewService;
