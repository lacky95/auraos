/**
 * The sessions module (D97 Phase 8, sector Execution). Stage 0: the frozen
 * contract and the factory signature only; stream D6 moves the execution
 * context region of AppManager.ts and its files here verbatim. Not exported
 * from the core barrel yet.
 */
export * from './types.js';
import type { ExecutionContexts, RunAsOwnership, SessionPorts } from './types.js';

export type CreateExecutionContexts = (ports: SessionPorts) => ExecutionContexts & RunAsOwnership;
