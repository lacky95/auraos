/**
 * The supervisor module (D97 Phase 8, sector Execution): the services,
 * autostart, refill and reconciler-timer region of AppManager.ts, moved by
 * stream D3 (ServiceSupervisor.ts behind the contract in types.ts). Not
 * exported from the core barrel.
 */
export * from './types.js';
import type { ServiceSupervisor, SupervisorPorts } from './types.js';

export type CreateServiceSupervisor = (ports: SupervisorPorts) => ServiceSupervisor;

export { createServiceSupervisor } from './ServiceSupervisor.js';
