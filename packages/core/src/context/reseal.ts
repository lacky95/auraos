/**
 * D47 `aura system reidentify` (Q-P8-5): every sealed Context value re-sealed
 * with the next master key. Runs on the raw Valkey keys of the Context
 * namespaces (`context:system`, `context:app:<appId>`, the vaults
 * `context:user:<userId>`), never through `/api/os/context`.
 *
 * A value opens with the current key, or already with the next one (an
 * interrupted run), or with neither: then it is left as it is (it was
 * unreadable on this system before, and stays so). Plaintext never leaves
 * this function; the result is counts.
 */
import type { Redis } from '@aura/kv-store';
import { open, seal } from './seal.js';

const SET_IF_UNCHANGED = `if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2]) return 1 end return 0`;

/** The namespaces whose entries carry a sealed value (VolumeStore's `context:volumes` holds none). */
const SEALED_KEY = /^context:(?:system|app:[^:]+|user:[^:]+):[A-Za-z0-9_]+$/;

export interface ResealCounts {
  /** Opened with the current key (or already sealed with the next one) and sealed with the next one. */
  resealed: number;
  /** Opened with neither key: kept as it is. */
  unopened: number;
}

/** The sealed string of a stored entry and how to put a new one in its place, or null when it holds none. */
function sealedOf(entry: { value?: unknown }): { sealed: string; replace: (s: string) => unknown } | null {
  const v = entry.value;
  // A bare sealed string is the legacy (pre-`kind`) shape ContextStore still reads.
  if (typeof v === 'string') return { sealed: v, replace: (s) => ({ ...entry, value: s }) };
  if (v && typeof v === 'object' && typeof (v as { sealed?: unknown }).sealed === 'string') {
    return { sealed: (v as { sealed: string }).sealed, replace: (s) => ({ ...entry, value: { ...(v as object), sealed: s } }) };
  }
  return null;
}

function opens(sealed: string, key: Buffer | null): string | null {
  if (!key) return null;
  try { return open(sealed, key); } catch { return null; }
}

/** Re-seal every Context value from `current` (null: no key, nothing opens) to `next`. */
export async function resealContextValues(redis: Redis, current: Buffer | null, next: Buffer): Promise<ResealCounts> {
  const counts: ResealCounts = { resealed: 0, unopened: 0 };
  const keys = new Set<string>();
  let cursor = '0';
  do {
    const [n, batch] = await redis.scan(cursor, 'MATCH', 'context:*', 'COUNT', 500);
    cursor = n;
    for (const k of batch) if (SEALED_KEY.test(k)) keys.add(k);
  } while (cursor !== '0');
  for (const key of [...keys].sort()) {
    const raw = await redis.get(key);
    if (!raw) continue;
    let entry: { value?: unknown };
    try { entry = JSON.parse(raw) as { value?: unknown }; } catch { continue; }
    const found = entry && typeof entry === 'object' ? sealedOf(entry) : null;
    if (!found) continue;
    const plain = opens(found.sealed, current);
    if (plain === null) {
      if (opens(found.sealed, next) !== null) counts.resealed++;
      else counts.unopened++;
      continue;
    }
    const written = JSON.stringify(found.replace(seal(plain, next)));
    if ((await redis.eval(SET_IF_UNCHANGED, 1, key, raw, written)) !== 1) throw new Error(`${key} changed during the re-seal`);
    counts.resealed++;
  }
  return counts;
}
