/**
 * D80 Option A (owner decision 2026-12-07): the notices of the switch between Developer and Normal mode.
 *
 * Leaving the Developer layout (`aura mode normal --convert`, the enforced Normal layout) restarts, through the
 * regular lifecycle, every app and session that runs with Developer-layout mounts (the checkout, a writable
 * system app source), and everything that runs in the kernel's own process space restarts with the kernel. The
 * notices state that scope as it is NOW, from the running workloads' real mounts (core
 * `lifecycle.modeSwitchRestartScope()`), never a blanket text. No host reboot is involved.
 *
 * Turning Developer Mode off in a checkout install (`aura mode normal` without --convert, Settings' TURN OFF;
 * owner D80/D57 Option A, 2026-12-07) restarts, through the lifecycle, every app and session with a WRITABLE
 * checkout mount: its code is then mounted read-only. The installation stays a checkout install (no conversion).
 */
import type * as core from '@aura/core';

type Scope = core.ModeSwitchScope;
type Entry = core.ModeSwitchScopeEntry;

/** Computes the scope; null when it cannot be read (the notices then say so, never "nothing"). */
export async function readRestartScope(mgr: () => Pick<core.AppManager, 'lifecycle'>): Promise<Scope | null> {
  try { return await mgr().lifecycle.modeSwitchRestartScope(); } catch { return null; }
}

const label = (e: Entry): string => {
  const what = e.kind === 'session' ? `${e.instanceId} (a Terminal: its sessions end)`
    : e.kind === 'preview' ? `${e.instanceId} (a preview: stopped, start it again)`
    : e.kind === 'service' ? `${e.instanceId} (a service)`
    : e.instanceId;
  return e.writable ? `${what}, writable checkout mount` : what;
};

/** The scope as lines: sessions first (they lose their state), then apps, then what restarts with the kernel. */
export function scopeLines(scope: Scope | null): string[] {
  if (!scope) return ['The running apps could not be listed: every app and Terminal session may restart.'];
  const dev = scope.entries.filter((e) => e.reason === 'developer-mounts');
  const kern = scope.entries.filter((e) => e.reason === 'kernel-restart');
  const sessions = dev.filter((e) => e.kind === 'session');
  const others = dev.filter((e) => e.kind !== 'session');
  const out: string[] = [];
  if (sessions.length) out.push(`Terminal sessions that end and restart (${sessions.length}): ${sessions.map(label).join('; ')}.`);
  if (others.length) out.push(`Apps that restart (${others.length}): ${others.map(label).join('; ')}.`);
  if (kern.length) out.push(`Restart with AuraOS itself (${kern.length}): ${kern.map(label).join('; ')}.`);
  if (!out.length) out.push('No app or Terminal session runs with Developer mounts right now: nothing else restarts.');
  if (!scope.complete) out.push('One runtime could not be listed: more may restart.');
  return out;
}

/** The scope of turning Developer Mode off in a checkout install: only workloads with a writable checkout mount. */
export function checkoutScope(scope: Scope | null): Scope | null {
  return scope ? { complete: scope.complete, entries: scope.entries.filter((e) => e.reason === 'developer-mounts' && e.writable) } : null;
}

/** Before Developer Mode is turned on. */
export function enableNotice(scope: Scope | null): string[] {
  return [
    'Returning to Normal mode later (Settings TURN OFF, aura mode normal, or aura mode normal --convert) restarts every app and Terminal session that runs with Developer mounts then, through their normal lifecycle, with read-only code (no host reboot; app data is kept).',
    `Today that would be: ${scopeLines(scope).join(' ')}`,
  ];
}

/** At the switch-back (Developer -> Normal), and in its confirmation. `convert`: the enforced Normal layout. */
export function switchBackNotice(scope: Scope | null, convert: boolean): string[] {
  if (convert) {
    return [
      'AuraOS restarts from the release. Then these restart through their normal lifecycle with read-only release mounts (no host reboot; app data is kept):',
      ...scopeLines(scope),
      'The switch is reported successful only when no Developer mount is left; otherwise AuraOS goes back to the Developer layout with its data.',
    ];
  }
  return [
    'This checkout install stays a checkout install. Every app and Terminal session with a writable checkout mount restarts through its normal lifecycle with its code read-only (no host reboot; app data and the checkout are kept):',
    ...scopeLines(checkoutScope(scope)),
    'Developer Mode is reported off only when no writable checkout mount is left; otherwise it stays on and the error says what to do.',
  ];
}
