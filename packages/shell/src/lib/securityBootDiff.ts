/**
 * D117.9 / RQ7 (owner: option a, a minimal audit event in R4): at every boot, the effective value of
 * every control and deployment entry of the Central Security Registry is compared with the one the
 * previous boot recorded; a difference is written to the audit (`security.effective-changed`: ids,
 * from, to, where the value comes from, which ones are now weakened). The 2026-11-30 incident was
 * exactly an unaudited host-side change (an override file). The snapshot holds option values only
 * (never a secret): `<data>/aura/security/effective-state.json`, owned by this file.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as core from '@aura/core';
import { deploymentProbes } from './deploymentProbes.ts';

export const EFFECTIVE_STATE_FILE = 'aura/security/effective-state.json';
export const EFFECTIVE_AUDIT_ACTIONS = { changed: 'security.effective-changed', recorded: 'security.effective-recorded' } as const;

export interface EffectiveEntry { value: core.SecurityOptionValue; source: string; weakened?: true }
export type EffectiveState = Record<string, EffectiveEntry>;
export interface EffectiveChange { id: string; from: core.SecurityOptionValue | undefined; to: core.SecurityOptionValue | undefined; source: string }

/** The controls and deployment entries as they run now. */
export function effectiveState(options: readonly core.EffectiveSecurityOption[]): EffectiveState {
  const out: EffectiveState = {};
  for (const o of options) {
    const cls = core.securityEntryClass(o);
    if ((cls !== 'control' && cls !== 'deployment') || o.source === 'reserved') continue;
    out[o.id] = { value: o.value, source: o.effectiveSource, ...(o.weakened ? { weakened: true as const } : {}) };
  }
  return out;
}

/** What differs between two boots (an entry added or removed counts). */
export function effectiveDiff(prev: EffectiveState, cur: EffectiveState): EffectiveChange[] {
  const ids = [...new Set([...Object.keys(prev), ...Object.keys(cur)])].sort();
  const same = (a?: EffectiveEntry, b?: EffectiveEntry) => JSON.stringify(a?.value ?? null) === JSON.stringify(b?.value ?? null) && !!a === !!b;
  return ids.filter((id) => !same(prev[id], cur[id]))
    .map((id) => ({ id, from: prev[id]?.value, to: cur[id]?.value, source: cur[id]?.source ?? 'removed' }));
}

/** The boot hook: compare, audit a difference (or the first baseline), keep the new snapshot. Never throws. */
export async function auditEffectiveSecurityState(deps: {
  dataDir: string; env?: Record<string, string | undefined>;
  read?: () => Promise<core.SecurityPolicyRead>; probes?: () => Promise<Record<string, core.SecurityOptionValue>>;
  audit?: (entry: { action: string; detail: Record<string, unknown> }) => Promise<void>;
}): Promise<EffectiveChange[] | null> {
  try {
    const read = deps.read ? await deps.read() : await core.getAuthServices().securityPolicy.state();
    const probes = deps.probes ? await deps.probes() : await deploymentProbes({ dataDir: deps.dataDir });
    const cur = effectiveState(core.resolveSecurityOptions(read.policy, deps.env ?? process.env, undefined,
      { probes, ...(core.isPolicyFailedClosed(read.state) ? { failedClosed: read.state } : {}) }));
    const file = join(deps.dataDir, EFFECTIVE_STATE_FILE);
    let prev: EffectiveState | null = null;
    try { prev = JSON.parse(readFileSync(file, 'utf8')) as EffectiveState; } catch { prev = null; }
    const audit = deps.audit ?? ((e) => core.getAuthServices().audit.record({ by: { kind: 'system' }, target: 'security:effective', outcome: 'ok', ...e }));
    const changes = prev ? effectiveDiff(prev, cur) : [];
    if (!prev) await audit({ action: EFFECTIVE_AUDIT_ACTIONS.recorded, detail: { entries: Object.keys(cur).length, weakened: Object.keys(cur).filter((id) => cur[id]!.weakened) } });
    else if (changes.length) {
      await audit({ action: EFFECTIVE_AUDIT_ACTIONS.changed, detail: { changed: changes, weakened: changes.filter((c) => cur[c.id]?.weakened).map((c) => c.id) } });
      console.warn(`[security] effective security state changed since the last boot: ${changes.map((c) => c.id).join(', ')} (audited)`);
    }
    if (!prev || changes.length) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.tmp`, JSON.stringify(cur, null, 1), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    }
    return changes;
  } catch (err) {
    console.warn(`[security] boot-time effective-state check failed (retried at the next boot): ${(err as Error).message}`);
    return null;
  }
}
