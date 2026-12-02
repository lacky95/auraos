/**
 * One sealed owner record in Valkey's private `user:` namespace (which
 * `/api/kv` cannot reach): the value with a MAC from a purpose-bound subkey of
 * identity.key, written by compare-and-set. A Valkey writer can delete the
 * record but cannot forge or change it.
 *
 * Shared by the security options (`user:policy:security`), the Runtime
 * Settings (`user:policy:runtimes`, ARI §9.7), the app setup records (`app:config:*`, D108, one
 * instance per key) and the last valid D94 config (`user:policy:infra-validated`, D117 OD3): the seal, the MAC check, the
 * report-once of a bad record and the compare-and-set live here once (D36).
 * What the value is, and the defaults a missing or bad record means, are the
 * caller's.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Redis } from '@aura/kv-store';
import { deriveIdentitySubkey, IdentityKeyError } from '../auth/identityKey.js';

const SET_IF_UNCHANGED = `if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2]) return 1 end return 0`;
const DEL_IF_UNCHANGED = `if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) return 1 end return 0`;

export type SealedRecordPurpose = 'security-policy' | 'runtime-policy' | 'app-config' | 'infra-validated'
  /** D117 R4 (owner: runAs sealing): the execution identity sealed on each installation record. */
  | 'installation-execution';

/**
 * The MAC of `bytes` under the purpose-bound identity.key subkey: the one seal every sealed record uses
 * (this class; a seal carried inside another record, `installationSeal.ts`). Throws IdentityKeyError
 * when identity.key is unusable.
 */
export function sealedMac(identityKeyFile: string, purpose: SealedRecordPurpose, bytes: string): Buffer {
  return createHmac('sha256', deriveIdentitySubkey(identityKeyFile, purpose)).update(bytes).digest();
}

/** Constant-time comparison of a stored base64url MAC with the one `bytes` must have. */
export function sealedMacMatches(identityKeyFile: string, purpose: SealedRecordPurpose, bytes: string, mac: unknown): boolean {
  if (typeof mac !== 'string') return false;
  const given = Buffer.from(mac, 'base64url');
  const want = sealedMac(identityKeyFile, purpose, bytes);
  return given.length === want.length && timingSafeEqual(given, want);
}

export interface SealedPolicyRecordOptions<T> {
  /** The Valkey key, in a namespace `/api/kv` cannot reach (`user:`, `app:config:`). */
  key: string;
  /** The identity.key subkey the MAC uses: a MAC of one record never passes for another. */
  purpose: SealedRecordPurpose;
  identityKeyFile: string;
  redis: () => Redis;
  /** The value from the stored JSON, or null when it is not a valid one. */
  parse(raw: unknown): T | null;
  /** The bytes the MAC covers: equal values give equal bytes (sort keys). */
  canonical(value: T): string;
  /** The stored record failed its MAC or its shape. Reported once per stored record. */
  onTampered?: () => void;
}

/** A read: the trusted value (null when missing or bad) and the stored bytes for a compare-and-set. */
export interface SealedRead<T> {
  value: T | null;
  stored: string | null;
  /** Why a stored record gave no value: its MAC or shape failed, or identity.key is unusable (D117.5). */
  problem?: 'tampered' | 'unreadable';
}

export class SealedPolicyRecord<T> {
  private reportedTamper: string | null = null;

  constructor(private readonly opts: SealedPolicyRecordOptions<T>) {}

  private mac(value: T): Buffer {
    return sealedMac(this.opts.identityKeyFile, this.opts.purpose, this.opts.canonical(value));
  }

  private seal(value: T): string {
    return JSON.stringify({ v: 1, values: value, mac: this.mac(value).toString('base64url') });
  }

  /** The stored value if the MAC holds, else why not. Reports a bad record once. */
  private unseal(raw: string): { value: T } | { problem: 'tampered' | 'unreadable' } {
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      const value = o['v'] === 1 ? this.opts.parse(o['values']) : null;
      if (value === null || typeof o['mac'] !== 'string') throw new Error('shape');
      const given = Buffer.from(o['mac'], 'base64url');
      const want = this.mac(value);
      if (given.length !== want.length || !timingSafeEqual(given, want)) throw new Error('mac');
      return { value };
    } catch (err) {
      if (err instanceof IdentityKeyError) return { problem: 'unreadable' };
      const digest = createHash('sha256').update(raw).digest('hex');
      if (digest !== this.reportedTamper) {
        this.reportedTamper = digest;
        this.opts.onTampered?.();
      }
      return { problem: 'tampered' };
    }
  }

  /** The trusted value and the stored bytes. A Valkey error throws. */
  async read(): Promise<SealedRead<T>> {
    const stored = await this.opts.redis().get(this.opts.key);
    if (!stored) return { value: null, stored };
    const v = this.unseal(stored);
    return 'problem' in v ? { value: null, stored, problem: v.problem } : { value: v.value, stored };
  }

  /** Throws before a write when identity.key is unusable. */
  assertKey(): void {
    deriveIdentitySubkey(this.opts.identityKeyFile, this.opts.purpose);
  }

  /**
   * Write `next` only if the record still holds `stored` (null: only if there
   * is none). False when someone else changed it meanwhile.
   */
  async compareAndSet(stored: string | null, next: T): Promise<boolean> {
    this.assertKey();
    const r = this.opts.redis();
    const written = stored
      ? (await r.eval(SET_IF_UNCHANGED, 1, this.opts.key, stored, this.seal(next))) === 1
      : (await r.set(this.opts.key, this.seal(next), 'NX')) === 'OK';
    if (written) this.reportedTamper = null;
    return written;
  }

  /**
   * D47 reidentify: re-seal the stored record under `nextIdentityKeyFile`
   * (compare-and-set). Only a record that verifies with this record's key,
   * or already with the next one (an interrupted run), counts as rekeyed;
   * one that verifies with neither keeps its stored MAC and stays untrusted.
   */
  async rekey(nextIdentityKeyFile: string): Promise<'rekeyed' | 'unverified' | 'missing'> {
    const { value, stored } = await this.read();
    if (!stored) return 'missing';
    const { onTampered: _quiet, ...opts } = this.opts;
    const next = new SealedPolicyRecord<T>({ ...opts, identityKeyFile: nextIdentityKeyFile });
    if (value === null) return (await next.read()).value !== null ? 'rekeyed' : 'unverified';
    if (!(await next.compareAndSet(stored, value))) throw new Error(`${this.opts.key} changed during the rekey`);
    return 'rekeyed';
  }

  /** Delete the record only if it still holds `stored`. False when it changed meanwhile. */
  async compareAndDelete(stored: string): Promise<boolean> {
    const deleted = (await this.opts.redis().eval(DEL_IF_UNCHANGED, 1, this.opts.key, stored)) === 1;
    if (deleted) this.reportedTamper = null;
    return deleted;
  }

  /**
   * D117.5 recovery: keep the stored bytes in `dir` (never deleted, checked
   * after writing), then write `next` by compare-and-set. `written` is false
   * when someone else changed the record meanwhile.
   */
  async quarantineAndReplace(stored: string | null, next: T, dir: string, now: number): Promise<{ written: boolean; quarantined: string | null }> {
    this.assertKey();
    let quarantined: string | null = null;
    if (stored) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const digest = createHash('sha256').update(stored).digest('hex').slice(0, 16);
      quarantined = join(dir, `${now}-${digest}.json`);
      writeFileSync(quarantined, stored, { mode: 0o600, flag: 'wx' });
      if (readFileSync(quarantined, 'utf8') !== stored) throw new Error('quarantine copy differs');
    }
    return { written: await this.compareAndSet(stored, next), quarantined };
  }
}

/**
 * D117.5 (RQ1): a sealed record's initialization marker, on the host's data
 * volume beside identity.key, never in Valkey: after it exists a missing
 * record is failed closed, so deleting the record never makes it look fresh.
 */
export const initMarker = {
  exists: (file: string): boolean => existsSync(file),
  /** False when another writer created it first (concurrent initialization): exactly one marker, never rewritten. */
  write(file: string, key: string, source: string, at: number): boolean {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, `${JSON.stringify({ v: 1, key, source, at })}\n`, { mode: 0o600, flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  },
};
