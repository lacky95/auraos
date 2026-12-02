import * as core from '@aura/core';
import { CustomInterfaceSchema, safeParse3, type AppManager, type CustomInterface } from '@aura/core';

/**
 * User-registered (custom) interfaces: the kernel owns `os/interfaces`
 * (core interfaces/custom.ts); a write goes through the kernel's custom store
 * (R1: the facade's `saveCustomInterfaces`), which refreshes the registry's
 * custom layer. The shell never writes the registry.
 */
export const loadCustomInterfaces = core.loadCustomInterfaces;

export function saveCustomInterfaces(mgr: AppManager, entries: CustomInterface[]): Promise<void> {
  return mgr.saveCustomInterfaces(entries);
}

/** Validate a request body; returns the entry or a user-facing error. */
export function parseCustomInterface(body: unknown): { ok: true; value: CustomInterface } | { ok: false; error: string } {
  const p = safeParse3(CustomInterfaceSchema, body);
  if (p.success) return { ok: true, value: p.data };
  const first = p.issues[0];
  return { ok: false, error: `invalid interface: ${first?.path.join('.') || 'body'} — ${first?.message ?? 'invalid'}` };
}

/**
 * Writes need the same permission a direct KV write to `os/interfaces` would
 * (routeManifest.ts, `/api/interfaces/custom`, applied by the middleware).
 */
export const CUSTOM_INTERFACES_WRITE_PERMISSION = 'system.kv.os.interfaces.write';

