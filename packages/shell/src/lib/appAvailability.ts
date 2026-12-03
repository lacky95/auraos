/**
 * Whether the catalog should show an app as startable now (ADR 0052/0078 of
 * the native host), so an app that can't start says why in the Launcher
 * instead of failing silently on click:
 *
 *   needs-owner-approval  it runs on a runtime that runs every workload as its
 *                         host account and the owner has not approved that for
 *                         this installation (`aura admin apps host-account <app>`)
 *   unavailable           its runtime can't run it now (provider away, runtime
 *                         unknown or disabled, the app does not declare what
 *                         the runtime needs); the message says which
 *   ready                 nothing known stands in the way
 *
 * Only apps where this can differ are checked (a declared `hostAccount`, a
 * provided manifest or a runtime entry); for every other app the answer is
 * null and costs nothing. The start path decides again (identity/
 * hostAccount.ts in spawnContext): this is a display hint, never a gate.
 */
import * as core from '@aura/core';

export type AppAvailability =
  | { status: 'ready' }
  | { status: 'needs-owner-approval'; message: string }
  | { status: 'unavailable'; message: string };

type Manifest = core.AppManifest & { scopeId?: string; providedBy?: string };

export interface AvailabilityDeps {
  resolveRuntime(appId: string, manifest: core.AppManifest): Promise<{ runtime: string; capabilities: { identity: string } }>;
  installation(appId: string, scope: string): Promise<core.AppInstallation | null>;
}

export function liveAvailabilityDeps(): AvailabilityDeps {
  const mgr = core.getAppManager();
  return {
    resolveRuntime: (appId, manifest) => mgr.resolveRuntime(appId, manifest),
    installation: async (appId, scope) => {
      try { return await core.getAppHostServices().registry.findInstallation(appId, scope); } catch { return null; }
    },
  };
}

/** Whether `m` is one whose availability can differ from "ready" (cheap filter). */
export function availabilityApplies(m: Manifest): boolean {
  return !!(m.hostAccount || m.providedBy || m.runtimeEntry);
}

export async function appAvailability(m: Manifest, deps: AvailabilityDeps): Promise<AppAvailability | null> {
  if (!availabilityApplies(m)) return null;
  let runtime: { runtime: string; capabilities: { identity: string } };
  try { runtime = await deps.resolveRuntime(m.id, m); } catch (err) {
    return { status: 'unavailable', message: (err as Error).message || 'its runtime is not available' };
  }
  const inst = m.scopeId ? await deps.installation(m.id, m.scopeId) : null;
  const d = core.hostAccountDecision(m.id, { id: runtime.runtime, identity: runtime.capabilities.identity }, m, inst,
    { approvedRoot: inst?.runAs === 'root' && !!inst.execution });
  if (d.kind !== 'refused') return { status: 'ready' };
  if (d.reason === 'not-approved') {
    return { status: 'needs-owner-approval', message: `Needs owner approval: it runs as the host account of runtime ${runtime.runtime}. The owner approves it with \`aura admin apps host-account ${m.id}\`.` };
  }
  return { status: 'unavailable', message: d.message };
}

/** Availability for every applicable manifest, by app id (the others are absent). */
export async function availabilityOf(manifests: readonly Manifest[], deps: AvailabilityDeps = liveAvailabilityDeps()): Promise<Map<string, AppAvailability>> {
  const out = new Map<string, AppAvailability>();
  await Promise.all(manifests.filter(availabilityApplies).map(async (m) => {
    const a = await appAvailability(m, deps).catch(() => null);
    if (a) out.set(m.id, a);
  }));
  return out;
}
