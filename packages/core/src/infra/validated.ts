/**
 * D117 OD3 (owner): `infra-proxy` is derived from the D94 infrastructure configuration when the
 * security policy can't be trusted (failed closed or unreadable). D94 stays the one source; D117
 * keeps no fallback value of its own.
 *
 *   - The current render (`generated/current`) counts only when it is intact: its dir name is the
 *     digest of what it holds (os/infra/render.mjs `verifyRendered`).
 *   - The last known valid config is integrity-protected: `user:policy:infra-validated`, sealed
 *     with a MAC from identity.key (SealedPolicyRecord), holds the digest of the last intact render
 *     the kernel applied and whether it configured a proxy. It is written at boot and by every
 *     apply, never from a damaged render.
 *   - Current missing, invalid or tampered: the last valid config and the previous intact render
 *     (kept for rollback) decide, never weaker (`configured` if any of them had a proxy).
 *   - No valid config ever: `off`.
 * Missing, invalid and tampered states are reported (`integrity`, the doctor), never repaired here.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Redis } from '@aura/kv-store';
import { SealedPolicyRecord } from '../security/SealedPolicyRecord.js';
import { loadOsInfra } from './osInfra.js';
import { dataRootOf } from './propagate.js';
import { INFRA_DIR } from './types.js';

export const INFRA_VALIDATED_KEY = 'user:policy:infra-validated';

/** The last intact render the kernel applied: its digest and whether it configured a proxy. */
export interface InfraValidated { digest: string; proxy: boolean }

/** The current render: `none` (no config), `ok`, or why it is not usable. */
export type InfraIntegrity = 'none' | 'ok' | 'missing' | 'invalid' | 'tampered';

export interface DerivedInfraProxy {
  proxy: 'off' | 'configured';
  /** What decided it. */
  source: 'current' | 'last-validated' | 'previous' | 'none';
  integrity: InfraIntegrity;
  /** The sealed last-valid record: `unavailable` when Valkey or the record can't be read. */
  record: 'ok' | 'missing' | 'tampered' | 'unreadable' | 'unavailable';
}

type Verified = { ok: true; digest: string; env: Record<string, string> } | { ok: false; problem: 'missing' | 'invalid' | 'tampered' };

const parse = (raw: unknown): InfraValidated | null => {
  const o = raw as Partial<InfraValidated> | null;
  return o && typeof o.digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(o.digest) && typeof o.proxy === 'boolean'
    ? { digest: o.digest, proxy: o.proxy } : null;
};

/** The sealed record (one per kernel; the composition root builds it). */
export function infraValidatedRecord(opts: { identityKeyFile: string; redis: () => Redis; onTampered?: () => void }): SealedPolicyRecord<InfraValidated> {
  return new SealedPolicyRecord<InfraValidated>({
    key: INFRA_VALIDATED_KEY, purpose: 'infra-validated', identityKeyFile: opts.identityKeyFile, redis: opts.redis,
    parse, canonical: (v) => JSON.stringify([INFRA_VALIDATED_KEY, 1, v.digest, v.proxy]),
    ...(opts.onTampered ? { onTampered: opts.onTampered } : {}),
  });
}

const hasProxy = (env: Record<string, string>): boolean => !!(env['HTTP_PROXY'] || env['HTTPS_PROXY']);

/** The current render's integrity and the other intact renders kept beside it. */
export async function inspectRenderedInfra(dataDir?: string): Promise<{ integrity: InfraIntegrity; current: InfraValidated | null; previous: InfraValidated[] }> {
  const render = (await loadOsInfra()).render as {
    verifyRendered(dir: string): Verified; renderedDirs(dir: string): string[]; currentOf(gen: string): string | null;
  };
  const dir = join(dataRootOf(dataDir), INFRA_DIR);
  const cur = render.currentOf(join(dir, 'generated'));
  const dirs = render.renderedDirs(dir);
  const previous: InfraValidated[] = [];
  for (const d of dirs) {
    if (cur && d.endsWith(`/${cur}`)) continue;
    const v = render.verifyRendered(d);
    if (v.ok) previous.push({ digest: v.digest, proxy: hasProxy(v.env) });
  }
  if (!cur) {
    // No `current`: no config, unless a stored config or a kept render says one was rendered.
    const had = existsSync(join(dir, 'config.yaml')) || dirs.length > 0;
    return { integrity: had ? 'missing' : 'none', current: null, previous };
  }
  if (!/^[0-9a-f]{64}$/.test(cur)) return { integrity: 'tampered', current: null, previous };
  const v = render.verifyRendered(join(dir, 'generated', cur));
  return v.ok
    ? { integrity: 'ok', current: { digest: v.digest, proxy: hasProxy(v.env) }, previous }
    : { integrity: v.problem, current: null, previous };
}

/**
 * Seal the current render as the last known valid config, if it is intact (boot, every apply).
 * A damaged or missing render changes nothing. Returns what is sealed now, or null.
 */
export async function noteValidatedInfra(record: Pick<SealedPolicyRecord<InfraValidated>, 'read' | 'compareAndSet'>, dataDir?: string): Promise<InfraValidated | null> {
  const r = await inspectRenderedInfra(dataDir);
  if (!r.current) return null;
  const stored = await record.read();
  if (stored.value && stored.value.digest === r.current.digest && stored.value.proxy === r.current.proxy) return stored.value;
  return (await record.compareAndSet(stored.stored, r.current)) ? r.current : null;
}

/** OD3: the infra-proxy value D94 gives when the security policy can't be trusted. */
// @security-control infra-proxy
export async function derivedInfraProxy(opts: { dataDir?: string; record?: Pick<SealedPolicyRecord<InfraValidated>, 'read'> | null } = {}): Promise<DerivedInfraProxy> {
  let rendered: Awaited<ReturnType<typeof inspectRenderedInfra>>;
  try {
    rendered = await inspectRenderedInfra(opts.dataDir);
  } catch {
    rendered = { integrity: 'missing', current: null, previous: [] }; // os/infra unreadable: no current to trust.
  }
  let record: DerivedInfraProxy['record'] = 'unavailable';
  let lastValid: InfraValidated | null = null;
  if (opts.record) {
    try {
      const r = await opts.record.read();
      lastValid = r.value;
      record = r.value ? 'ok' : r.problem ?? 'missing';
    } catch { /* Valkey down: the renders alone decide */ }
  }
  if (rendered.current) return { proxy: rendered.current.proxy ? 'configured' : 'off', source: 'current', integrity: rendered.integrity, record };
  if (lastValid?.proxy) return { proxy: 'configured', source: 'last-validated', integrity: rendered.integrity, record };
  if (rendered.previous.some((p) => p.proxy)) return { proxy: 'configured', source: 'previous', integrity: rendered.integrity, record };
  if (lastValid) return { proxy: 'off', source: 'last-validated', integrity: rendered.integrity, record };
  if (rendered.previous.length) return { proxy: 'off', source: 'previous', integrity: rendered.integrity, record };
  return { proxy: 'off', source: 'none', integrity: rendered.integrity, record };
}
