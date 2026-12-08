/**
 * `aura jump` argument semantics (D116 §2, owner spec; J1–J7): one jump model for the master and app targets.
 *
 *   aura jump master                      the owner's user session on the master: your identity, your Private Home
 *   aura jump <app>                       your identity, --home private (default) | app | ephemeral (D67, D79)
 *   aura jump <target> --root             Linux root inside the target, your Private Home (idmapped); fresh approval
 *   aura jump <target> --root --root-home Linux root inside the target, HOME /root (no Private Home); fresh approval
 *   aura jump -m                          = aura jump master --root --root-home (through the kernel, fresh approval)
 *   --network none|outbound|host          the master's network (owner 2026-12-01 §1): outbound (default; the reach of
 *                                         your own Terminal). The kernel refuses none (isolated; until the
 *                                         session-bound kernel IPC path, core sessionNetwork) and host (until the
 *                                         master's protected services are secured). Never implied by --root.
 *
 * Invalid combinations are refused here, before anything is asked or opened. `--root` changes the identity only;
 * the HOME selection stays independent (`--root-home`). Root sessions never detach and never enter a sidecar.
 */
import type { HomeMode } from './exec-client.js';

export const MASTER_TARGET = 'master';

export type NetworkMode = 'none' | 'outbound' | 'host';
export const NETWORK_MODES: readonly NetworkMode[] = ['none', 'outbound', 'host'];

export interface JumpOpts { home?: HomeMode; sidecar?: string; detach?: boolean; master?: boolean; root?: boolean; rootHome?: boolean; network?: string }

export type JumpPlan =
  | { kind: 'picker'; detach: boolean }
  | { kind: 'sidecar'; target: string | undefined; sidecar: string }
  /** `root`: the root HOME the approval is asked for (`private` = the Private Home idmapped, `root` = /root). */
  | { kind: 'session'; target: string; home?: HomeMode; detach: boolean; root?: 'private' | 'root'; network?: NetworkMode };

/** The plan for `aura jump [target] [opts]`, or the refusal message for an invalid combination. */
export function jumpPlan(target: string | undefined, o: JumpOpts): JumpPlan | { error: string } {
  const p = plan(target, o);
  if ('error' in p || o.network === undefined) return p;
  if (!(NETWORK_MODES as readonly string[]).includes(o.network)) return { error: `--network must be one of ${NETWORK_MODES.join(', ')}` };
  if (p.kind !== 'session' || p.target !== MASTER_TARGET) return { error: '--network applies to the master only (aura jump master|-m --network none|outbound|host)' };
  return { ...p, network: o.network as NetworkMode };
}

function plan(target: string | undefined, o: JumpOpts): JumpPlan | { error: string } {
  if (o.rootHome && !o.root && !o.master) return { error: '--root-home is only valid together with --root' };
  if (o.master) {
    if (target && target !== MASTER_TARGET) return { error: '-m is `aura jump master --root --root-home`: it takes no other target' };
    if (o.detach) return { error: '--detach is for a session inside an app (not a sidecar or the master)' };
    if (o.home || o.sidecar) return { error: '-m is `aura jump master --root --root-home`: --home and --sidecar do not apply' };
    return { kind: 'session', target: MASTER_TARGET, detach: false, root: 'root' };
  }
  if (o.root) {
    if (o.home) return { error: '--root keeps its HOME selection separate: your Private Home (default) or /root with --root-home; --home does not apply' };
    if (o.sidecar) return { error: '--root does not apply to a sidecar (a sidecar session has the image\'s own user)' };
    if (o.detach) return { error: 'a root session is never detachable: it ends with this terminal' };
    if (!target) return { error: 'aura jump --root needs a target: aura jump <app|instance|master> --root [--root-home]' };
    return { kind: 'session', target, detach: false, root: o.rootHome ? 'root' : 'private' };
  }
  if (o.sidecar) {
    if (o.home) return { error: '--home does not apply to a sidecar: a sidecar session has the image\'s own user and home' };
    if (o.detach) return { error: '--detach is for a session inside an app (not a sidecar or the master)' };
    if (target === MASTER_TARGET) return { error: 'the master has no sidecars' };
    return { kind: 'sidecar', target, sidecar: o.sidecar };
  }
  if (target === MASTER_TARGET) {
    if (o.detach) return { error: '--detach is for a session inside an app (not a sidecar or the master)' };
    if (o.home && o.home !== 'private') return { error: 'a master session has your Private Home (--home private)' };
    return { kind: 'session', target, detach: false };
  }
  if (!target) return { kind: 'picker', detach: !!o.detach };
  return { kind: 'session', target, ...(o.home ? { home: o.home } : {}), detach: !!o.detach };
}
