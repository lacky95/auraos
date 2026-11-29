/**
 * The supervisor module (D97 Phase 8, sector Execution). Stage 0: the frozen
 * contract and the factory signature only; stream D3 moves the services,
 * autostart, refill and reconciler-timer regions of AppManager.ts here. Not
 * exported from the core barrel yet.
 */
export * from './types.js';
import type { ServiceSupervisor, SupervisorPorts } from './types.js';

export type CreateServiceSupervisor = (ports: SupervisorPorts) => ServiceSupervisor;
