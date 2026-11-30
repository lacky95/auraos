/**
 * The sessions module (D97 Phase 8, sector Execution): the execution context
 * region of AppManager.ts and its files, moved verbatim by stream D6
 * (ExecutionContexts.ts behind the frozen contract in types.ts). The module
 * itself is not exported from the core barrel (ExecBridge.ts and rootTabs.ts
 * are, as before the move).
 */
export * from './types.js';
import type { ExecutionContexts, RunAsOwnership, SessionPorts } from './types.js';

export type CreateExecutionContexts = (ports: SessionPorts) => ExecutionContexts & RunAsOwnership;

export { createExecutionContexts, seedPrivateHome } from './ExecutionContexts.js';
export { ExecBridge, ExecBridgeError, type ExecSession, type SessionCaller, type SessionContext, type SessionSpec } from './ExecBridge.js';
export { SessionBroker, stageSessionEnter } from './SessionBroker.js';
export { RootGrants } from './rootTabs.js';
