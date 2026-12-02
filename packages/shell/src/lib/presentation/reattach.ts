/**
 * Which native windows to launch, adopt or close (pure; used by
 * nativePresentation.ts on every sync).
 *
 * Native windows outlive the Shell page: on `presentation.subscribe` the
 * provider first replays a `mapped` event for every surface it still has, so
 * after a reload the Shell knows which activity ids are already on screen.
 *   - a native activity whose id is mapped is ADOPTED (no second launch),
 *     even when its own start failed or was impossible (started elsewhere);
 *   - a native activity that is neither launched, mapped nor failed is LAUNCHED
 *     (or reported not running when no launcher exists);
 *   - a window the Shell launched or adopted whose activity view is gone, and
 *     a mapped window whose activity does not exist any more (closed while no
 *     Shell was running), is CLOSED, once (`closing` until its `unmapped`).
 * A mapped id whose activity exists but is not (yet) known as native, e.g.
 * while the app's manifest is still being looked up, is left alone.
 */
export interface ReattachState {
  /** Ids this Shell launched or adopted. */
  launched: ReadonlySet<string>;
  /** Ids whose start failed or was impossible (not retried while their view exists). */
  failed: ReadonlySet<string>;
  /** Ids the provider reports mapped (replayed or live). */
  mapped: ReadonlySet<string>;
  /** Ids a close was sent for, until their `unmapped` arrives. */
  closing: ReadonlySet<string>;
}

export interface ReattachPlan {
  launch: string[];
  adopt: string[];
  close: string[];
}

/**
 * `nativeIds`: activity ids of the native views the desktop has now.
 * `activityExists(id)`: the desktop has a view for that activity id at all.
 */
export function planSync(nativeIds: readonly string[], activityExists: (id: string) => boolean, s: ReattachState): ReattachPlan {
  const plan: ReattachPlan = { launch: [], adopt: [], close: [] };
  const wanted = new Set(nativeIds);
  for (const id of wanted) {
    if (s.launched.has(id) || s.closing.has(id)) continue;
    if (s.mapped.has(id)) plan.adopt.push(id);        // also after a failed or impossible start
    else if (!s.failed.has(id)) plan.launch.push(id);
  }
  for (const id of s.launched) if (!wanted.has(id) && !s.closing.has(id)) plan.close.push(id);
  for (const id of s.mapped) {
    if (wanted.has(id) || s.launched.has(id) || s.closing.has(id) || activityExists(id)) continue;
    plan.close.push(id);
  }
  return plan;
}
