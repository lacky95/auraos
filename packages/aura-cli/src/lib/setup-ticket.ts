/**
 * One-time owner setup, password-reset and operator codes. A host command
 * only: the ticket is a file in the master container and no HTTP endpoint
 * mints one.
 */
// The file-only entry: the package root would bundle Valkey and the server runtime.
import { createSetupTicket } from '@aura/core/setup-tickets';
import { hostShellCommand } from '@aura/core/runtime-master';
import { inSandbox } from './identity.js';

export type SetupTicketInput =
  | { purpose: 'setup' | 'reset'; username?: string; userId?: string }
  /** The host operator's word on one exact `subject` (D18): `approve:<id>`, `<action>:<payloadHash>`, … */
  | { purpose: 'operator'; subject: string };
export type CreateSetupTicket = (
  dataDir: string,
  input: SetupTicketInput,
) => { code: string; expiresAt: number } | Promise<{ code: string; expiresAt: number }>;

export class SetupCodeRefused extends Error {}

export async function issueSetupCode(
  input: SetupTicketInput,
  create: CreateSetupTicket = createSetupTicket,
): Promise<{ code: string; expiresAt: number }> {
  if (inSandbox()) {
    throw new SetupCodeRefused(`this is a host command. Run it from the host: ${hostShellCommand('aura <command>')}`);
  }
  return create(process.env['AURA_DATA_DIR'] ?? '/data', input);
}
