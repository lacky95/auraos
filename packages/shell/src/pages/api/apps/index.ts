import type { APIRoute } from 'astro';
import { getAppManager, operationalBlock, permissionOrigins, type SetupErrorBody } from '@aura/core';
import { jsonResponse, publicInstance } from '../../../lib/appResponse.js';
import { setupStates } from '../../../lib/setup/service.ts';
import { delegatedAppsListing, isDelegated } from '../../../lib/access/interfaceGrants.ts';

/**
 * Returns every installed app with its manifest, running instances and
 * any open activities (flat lists; the UI does the nesting).
 * No health probe — frequent endpoint.
 *
 * D108: an app that declares setup or profiles carries `setupState`, its
 * operational state (`unknown` when the setup engine can't say); every other
 * app is `ready` by derivation and its entry is unchanged (no field).
 * D17: such an app also carries `effectivePermissions`, every permission its
 * authorization reads now with its origin (`manifest`, `profile:<id>`): a
 * profile's additions appear once the setup that approved them is ready.
 *
 * D112: for a provider acting for an app under an interface grant, the
 * shell's own wiring (upstream and sidecar hosts) is left out and protected
 * apps' instances and windows are marked `protected: true`; their names and
 * titles stay visible (owner amendment P3/P4: discovery is not authorization;
 * control stays refused). interfaceGrants.ts `delegatedAppsListing`.
 */
export const GET: APIRoute = async ({ locals }) => {
  const mgr = getAppManager();
  const manifests = mgr.getManifests();
  // D15/D15b amendment: a blocked app carries its persisted reason (`setupBlocked`, names only).
  const blocked = new Map<string, SetupErrorBody>();
  const profiles = new Map<string, string | null>();
  const setup = await setupStates(manifests, undefined, blocked, profiles);
  const effectivePermissions = (id: string, manifest: (typeof manifests)[number]) => {
    try { return permissionOrigins(manifest, mgr.effectiveManifest(id), profiles.get(id) ?? null); } catch { return permissionOrigins(manifest, manifest, null); }
  };
  const apps = manifests.map((manifest) => ({
    manifest,
    // Surface the enable flag alongside the manifest so the shell + CLI can
    // filter (Dock, Launcher, `aura app list`) without a second round-trip
    // to /api/admin/apps/enabled. Default is true for any app missing from
    // the KV state map.
    enabled:    mgr.isEnabled(manifest.id),
    // The start gate (D48 newer Aura contract, D108 setup/profiles): listed, never started. Its message, else null.
    incompatible: operationalBlock(manifest)?.message ?? null,
    ...(setup.has(manifest.id) ? { setupState: setup.get(manifest.id), effectivePermissions: effectivePermissions(manifest.id, manifest) } : {}),
    ...(blocked.has(manifest.id) ? { setupBlocked: blocked.get(manifest.id) } : {}),
    // `sidecarCount` comes from the reconciler's cache — no backend call, so
    // this stays cheap. Details + usage: /api/instances/<id>/sidecars.
    instances:  mgr.getInstancesByApp(manifest.id).map((inst) => ({
      ...publicInstance(inst, mgr),
      sidecarCount: mgr.getSidecars(inst.instanceId).length,
      // Where the shell dials the instance (AppManager.getUpstreamUrl): the WS
      // proxy and the App Host router read it here instead of guessing (a
      // System Terminal listens only on its private network, D58). Null when
      // its runner no longer tracks it. The owner and the shell read this list.
      upstreamHost: mgr.getUpstreamUrl(inst.instanceId)?.host ?? null,
      // D11 manifest hosts (server/app-hosts.mjs): the runtime's network model (`bridge`: its
      // own namespace, any port in it) and where each running OS sidecar is reached.
      upstreamNetwork: mgr.instanceCapabilities(inst.instanceId)?.network ?? null,
      sidecarHosts: Object.fromEntries(mgr.getSidecars(inst.instanceId).filter((s) => s.managedBy === 'os').map((s) => [s.service, s.id])),
    })),
    activities: mgr.getActivitiesByApp(manifest.id),
  }));
  return jsonResponse(isDelegated(locals?.access?.principal) ? delegatedAppsListing(apps) : apps);
};
