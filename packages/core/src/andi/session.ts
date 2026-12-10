/**
 * ANDI module `session` (ANDI 1): non-sensitive facts about the one graphical
 * session a provider serves. Public through `andi.ts` only.
 */
import type { AndiOperationRow, AndiTarget } from './core.js';

/** Capability keys of this module, in display order. */
export const ANDI_SESSION_CAPABILITIES = ['session.info'] as const;

/** Operations of this module. */
export const ANDI_SESSION_OPERATIONS = [
  { operation: 'session.info', since: 1, capability: 'session.info' },
] as const satisfies readonly AndiOperationRow[];

export interface AndiOutput {
  name: string;
  /** Pixels in the output's current mode. */
  width: number;
  height: number;
  scale: number;
}

/** Response to `session.info`: non-sensitive facts about the graphical session. */
export interface AndiSessionInfo {
  target: AndiTarget;
  /** e.g. `wayland`. */
  sessionType: string;
  seat: string;
  sessionId: string;
  outputs: AndiOutput[];
}
