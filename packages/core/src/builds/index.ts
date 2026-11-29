/**
 * The builds module (D97 Phase 8, sector System Management). Stage 0: the
 * frozen contract and the factory signature only; stream D4 moves the build
 * and tools region of AppManager.ts and its files here. Not exported from the
 * core barrel yet.
 */
export * from './types.js';
import type { BuildPorts, BuildService } from './types.js';

export type CreateBuildService = (ports: BuildPorts) => BuildService;
