/**
 * The desktop's launch of an app with activities (`window.auraLaunchApp`,
 * pages/index.astro): which instance hosts the new window, and the order
 * start → activity, so a window exists only once its instance started.
 *
 *   - an instance is reused only when it can host a window: never a warm-pool
 *     member (it is claimed through /start), never one whose start was refused
 *     or failed (`error`) or that is going away (core `canHostActivity`);
 *   - nothing reusable: `POST /api/apps/<id>/start?notify=refusal`; a refusal
 *     ends the launch there (the kernel's toast says why, lib/startRefusal.ts),
 *     and no activity is opened;
 *   - a reused instance that the kernel says can no longer host one
 *     (`instance-not-running`, it failed meanwhile) is replaced by one start.
 *
 * Browser-safe (no core import): the transport is handed in.
 */

export interface LaunchInstance { instanceId: string; state: string; inPool?: boolean }

export type StartResult =
  | { ok: true; instanceId: string; state: string }
  | { ok: false; status: number; code?: string; message: string };

export type OpenResult<A> =
  | { ok: true; activityId: string; activity: A }
  | { ok: false; status: number; code?: string; message: string };

export interface LaunchIo<A> {
  /** The app's instances (GET /api/apps); not asked when a new instance is wanted. */
  instances(): Promise<readonly LaunchInstance[]>;
  start(): Promise<StartResult>;
  openActivity(instanceId: string): Promise<OpenResult<A>>;
}

export type LaunchOutcome<A> =
  | { ok: true; instanceId: string; instanceState: string; activityId: string; activity: A }
  | { ok: false; stage: 'start' | 'activity'; status: number; code?: string; message: string };

/** Mirrors core `canHostActivity` (types/lifecycle.ts); the browser can't import core. */
const NO_ACTIVITY_STATES = new Set(['error', 'destroying', 'destroyed']);

export function canHostActivity(state: string): boolean {
  return !NO_ACTIVITY_STATES.has(state);
}

/** The instance a new window goes to, or null (start one). */
export function reusableInstance(instances: readonly LaunchInstance[]): LaunchInstance | null {
  return instances.find((i) => !i.inPool && typeof i.instanceId === 'string' && i.instanceId !== '' && canHostActivity(i.state)) ?? null;
}

export async function launchActivity<A>(wantNewInstance: boolean, io: LaunchIo<A>): Promise<LaunchOutcome<A>> {
  let target = wantNewInstance ? null : reusableInstance(await io.instances());
  let started = false;
  for (;;) {
    if (!target) {
      const s = await io.start();
      if (!s.ok) return { ok: false, stage: 'start', status: s.status, ...(s.code ? { code: s.code } : {}), message: s.message };
      if (!s.instanceId) return { ok: false, stage: 'start', status: 500, message: 'the start answered without an instance id' };
      target = { instanceId: s.instanceId, state: s.state };
      started = true;
    }
    const a = await io.openActivity(target.instanceId);
    if (a.ok) return { ok: true, instanceId: target.instanceId, instanceState: target.state, activityId: a.activityId, activity: a.activity };
    // A reused instance that failed meanwhile: start once instead.
    if (!started && a.code === 'instance-not-running') { target = null; continue; }
    return { ok: false, stage: 'activity', status: a.status, ...(a.code ? { code: a.code } : {}), message: a.message };
  }
}

/** An error answer's code and sentence (AuraErrorBody, or the old `{error: message}`). */
export async function errorOf(res: { status: number; text(): Promise<string> }): Promise<{ status: number; code?: string; message: string }> {
  const text = await res.text().catch(() => '');
  try {
    const b = JSON.parse(text) as { error?: unknown; message?: unknown };
    const message = typeof b.message === 'string' ? b.message : typeof b.error === 'string' ? b.error : text;
    const code = typeof b.error === 'string' && /^[a-z][a-z0-9-]*$/.test(b.error) ? b.error : undefined;
    return { status: res.status, ...(code ? { code } : {}), message };
  } catch {
    return { status: res.status, message: text || `HTTP ${res.status}` };
  }
}
