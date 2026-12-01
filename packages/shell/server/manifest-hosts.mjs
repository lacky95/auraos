/**
 * Manifest `hosts[]` (D11): extra named endpoints of an app, such as its
 * sidecar's UI, beside the app's generated App Host. One label per slot, the
 * D19 scheme of the generated names: `{name}` for slot 1, `{name}x{N}` for
 * slot N, so each instance gets its own origin.
 *
 * A manifest host is never the app: it has no `/_aura/os` gateway, no
 * runtime script, no app cookie and no owner claim. A browser signs in to it
 * only through a handoff code the owning instance's own page asks for
 * (`/api/app-hosts/host-handoff`), bound to that host, instance and the
 * owner's session (app-host-auth.mjs `host` claim). The router
 * (./app-hosts.mjs) serves it; the issuing route asks the same reading here,
 * so a code is only ever minted for a label the router reads as that host.
 *
 * `apps` is the shell's app list (`[{ manifest, instances }]`), whose
 * `hosts[]` are the accepted ones (core ManifestHostGuard). Plain ESM: the
 * router loads it beside the Astro build.
 */
import { MAX_APP_HOST_SLOT, appHostNameForSlot } from '@aura/core/host-rules';

const SLOT_RE = /^[1-9]\d{0,2}$/;

/** Every reading of `label` as a manifest host of one of `apps`: `[{ app, host, slot }]`. */
export function manifestHostReadings(apps, label) {
  const out = [];
  for (const app of apps ?? []) {
    for (const host of app?.manifest?.hosts ?? []) {
      if (typeof host?.name !== 'string') continue;
      if (host.name === label) {
        out.push({ app, host, slot: 1 });
        continue;
      }
      if (!label.startsWith(`${host.name}x`)) continue;
      const n = label.slice(host.name.length + 1);
      if (SLOT_RE.test(n) && Number(n) >= 2 && Number(n) <= MAX_APP_HOST_SLOT) out.push({ app, host, slot: Number(n) });
    }
  }
  return out;
}

/** The one reading of `label`, or null: none, or more than one (fail closed). */
export function resolveManifestHost(apps, label) {
  const found = manifestHostReadings(apps, label);
  return found.length === 1 ? found[0] : null;
}

/**
 * The roles of a live login session that may sign in to a manifest host:
 * the owner only, for the alpha (owner 2026-11-29). The role is the session
 * record's (the App Host `sessionLive` answer, C2; I.2 members are a role of
 * the same mechanism), never a cookie field, and every check asks this one
 * policy: the issuing route (`/api/app-hosts/host-handoff`, refusal
 * `manifest-host-owner-only`) and the router on every request and upgrade.
 * Member support later adds `member` here; the member's own-instance rule
 * (hostGate) already applies to manifest hosts.
 */
export const MANIFEST_HOST_SIGN_IN_ROLES = Object.freeze(['owner']);

/** Whether a live session of `role` may sign in to, and use, a manifest host. */
export function manifestHostSignInAllowed(role) {
  return typeof role === 'string' && MANIFEST_HOST_SIGN_IN_ROLES.includes(role);
}

/** The label of manifest host `name` for `slot`, or null when it can't be one. */
export function manifestHostLabel(name, slot) {
  try { return appHostNameForSlot(name, slot); } catch { return null; }
}

/**
 * The active registry record and slot `slotNo` of `appId` that a live
 * instance holds (`isLive(instanceId)`), or null: none, or more than one.
 */
export async function manifestHostSlot(registry, appId, slotNo, isLive) {
  const found = [];
  for (const record of await registry.listForApp(appId)) {
    if (record.state !== 'active') continue;
    for (const slot of record.slots ?? []) {
      if (slot.slot === slotNo && slot.instanceId && isLive(slot.instanceId)) found.push({ record, slot });
    }
  }
  return found.length === 1 ? found[0] : null;
}
