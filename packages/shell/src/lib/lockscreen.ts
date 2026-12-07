import { defaultKv } from '@aura/kv-store';
import { emitKvChanged } from '@aura/core';

/**
 * The lock screen's arm/dismiss stamps (D9 S2: the one writer of `os:lockscreen` for the shell's
 * lock and unlock routes). The record also holds the overlay's appearance (text, position, clock,
 * zoom), which a stamp keeps. The shell's LockScreenOverlay polls the key and listens for the
 * kvChanged event.
 */
export type LockscreenKv = Pick<ReturnType<typeof defaultKv>, 'getValue' | 'set' | 'close'>;

export async function stampLockscreen(
  field: 'lockAt' | 'unlockAt',
  deps: { kv?: () => LockscreenKv; now?: () => number; emit?: typeof emitKvChanged } = {},
): Promise<Record<string, unknown> & { lockAt?: number; unlockAt?: number }> {
  const c = (deps.kv ?? defaultKv)();
  try {
    const current = (await c.getValue<Record<string, unknown>>('os', 'lockscreen')) ?? {};
    const value = { ...current, [field]: (deps.now ?? Date.now)() };
    await c.set('os', 'lockscreen', value);
    (deps.emit ?? emitKvChanged)({ namespace: 'os', key: 'lockscreen', value });
    return value;
  } finally {
    await c.close().catch(() => undefined);
  }
}
