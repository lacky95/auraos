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
 *
 * Replay (8.SR L-B): each write also carries a generation, bound into a second
 * MAC (`gmac`), and raises a high-water mark on the data volume beside
 * identity.key (`sealed-generations/`, never Valkey), like the installation
 * seals. A stored record below its mark, or one without a generation once a
 * mark exists, is refused like a tampered one: a Valkey writer can no longer
 * put back an older, once valid record. Rollback compatibility: the record
 * keeps its R3 shape (`v: 1`, `values`, `mac` over the value alone), so an
 * older release reads it and ignores the rest. What the protection covers:
 * the time a release that keeps generations runs. While an older release runs
 * (a rollback) nothing is replay-protected; when a generation-keeping kernel
 * boots after it, the boot starts a new mark epoch (`noteSealEpoch`: the last
 * boot's status.json was written by a kernel without generations), and the
 * records that older release left are adopted instead of refused. A data
 * restore (Q35) restores the marks with the kv (the release snapshot takes
 * `sealed-generations/`). Like the init marker it guards against a Valkey-only
 * writer, not against the shell's own uid (which can also write the marks).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

/** The generation marks' directory: on the data volume beside identity.key (`<data>/aura/secrets/sealed-generations`). */
export const SEALED_GENERATIONS_DIR = 'sealed-generations';
export const sealedGenerationsDir = (identityKeyFile: string): string => join(dirname(identityKeyFile), SEALED_GENERATIONS_DIR);

/** A mark that cannot be read (garbled, unreadable): the record is not trusted (fail closed). */
export class SealGenerationError extends Error {}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/**
 * The high-water marks of the sealed records (8.SR L-B), one file per Valkey key, plus the mark
 * epoch (`epoch`): a mark set in an older epoch no longer refuses a record without a generation
 * (an older release ran since and wrote it). Marks only move up; writes are atomic.
 */
export class SealGenerations {
  constructor(readonly dir: string) {}

  private file(key: string): string {
    const name = key.replace(/[^A-Za-z0-9._-]/g, (c) => `+${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
    if (!name || name.length > 240 || name.startsWith('.')) throw new SealGenerationError(`not a sealed record key: ${JSON.stringify(key)}`);
    return join(this.dir, `${name}.gen`);
  }

  private readFile(file: string): string | null {
    try { return readFileSync(file, 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new SealGenerationError(`${file}: ${(err as Error).message}`);
    }
  }

  private writeFile(file: string, text: string): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, file);
  }

  /** The current mark epoch (0 when none was started). */
  epoch(): number {
    const text = this.readFile(join(this.dir, 'epoch'));
    if (text === null) return 0;
    const e = Number(text.trim());
    if (!isCount(e)) throw new SealGenerationError('garbled sealed-record mark epoch');
    return e;
  }

  /** Start a new epoch (an older kernel ran since the marks were set). Returns it. */
  bumpEpoch(): number {
    const next = this.epoch() + 1;
    this.writeFile(join(this.dir, 'epoch'), `${next}\n`);
    return next;
  }

  /** The mark of `key`, or null when there is none. */
  read(key: string): { generation: number; epoch: number } | null {
    const text = this.readFile(this.file(key));
    if (text === null) return null;
    let o: { g?: unknown; e?: unknown };
    try { o = JSON.parse(text) as typeof o; } catch { throw new SealGenerationError(`garbled sealed-record mark for ${key}`); }
    if (!isCount(o.g) || o.g < 1 || !isCount(o.e)) throw new SealGenerationError(`garbled sealed-record mark for ${key}`);
    return { generation: o.g, epoch: o.e };
  }

  /** Raise the mark of `key` to `generation` in the current epoch (never lowers it within an epoch). */
  advance(key: string, generation: number): void {
    const epoch = this.epoch();
    const cur = this.read(key);
    if (cur && cur.epoch === epoch && cur.generation >= generation) return;
    this.writeFile(this.file(key), `${JSON.stringify({ g: Math.max(generation, cur?.generation ?? 0), e: epoch })}\n`);
  }
}

/**
 * At boot, before this kernel writes its own status.json (bootstrap): when the last boot's status was
 * written by a kernel that does not keep sealed-record generations (`sealGenerations` absent, an older
 * release), start a new mark epoch, so the records it wrote are adopted, not refused as replays.
 */
export function noteSealEpoch(identityKeyFile: string, previousBoot: { sealGenerations?: unknown } | null): boolean {
  if (!previousBoot || previousBoot.sealGenerations === 1) return false;
  new SealGenerations(sealedGenerationsDir(identityKeyFile)).bumpEpoch();
  return true;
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
  /** The generation marks (8.SR L-B); default `sealedGenerationsDir(identityKeyFile)`. */
  generationsDir?: string;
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

  constructor(private readonly opts: SealedPolicyRecordOptions<T>) {
    this.generations = new SealGenerations(opts.generationsDir ?? sealedGenerationsDir(opts.identityKeyFile));
  }

  private mac(value: T): Buffer {
    return sealedMac(this.opts.identityKeyFile, this.opts.purpose, this.opts.canonical(value));
  }

  private readonly generations: SealGenerations;

  /** The bytes the generation MAC covers: the value's canonical bytes bound to the key and the generation. */
  private gmac(value: T, generation: number): Buffer {
    return sealedMac(this.opts.identityKeyFile, this.opts.purpose, JSON.stringify(['sealed-generation', this.opts.key, generation, this.opts.canonical(value)]));
  }

  /** The R3 shape (v, values, mac) plus the generation and its MAC: an older release reads it unchanged. */
  private seal(value: T, generation: number): string {
    return JSON.stringify({ v: 1, values: value, mac: this.mac(value).toString('base64url'), generation, gmac: this.gmac(value, generation).toString('base64url') });
  }

  /** The stored value if the MACs hold and it is not a replay, else why not. Reports a bad record once. */
  private unseal(raw: string): { value: T } | { problem: 'tampered' | 'unreadable' } {
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      const value = o['v'] === 1 ? this.opts.parse(o['values']) : null;
      if (value === null || typeof o['mac'] !== 'string') throw new Error('shape');
      const given = Buffer.from(o['mac'], 'base64url');
      const want = this.mac(value);
      if (given.length !== want.length || !timingSafeEqual(given, want)) throw new Error('mac');
      const mark = this.generations.read(this.opts.key);
      const adopting = mark === null || mark.epoch < this.generations.epoch();
      if (o['generation'] === undefined && o['gmac'] === undefined) {
        // No generation: written before marks existed, or by an older release (a new epoch since); else a stripped or replayed record.
        if (!adopting) throw new Error('replayed');
        return { value };
      }
      const g = o['generation'];
      if (!isCount(g) || g < 1 || typeof o['gmac'] !== 'string') throw new Error('shape');
      const ggiven = Buffer.from(o['gmac'], 'base64url');
      const gwant = this.gmac(value, g);
      if (ggiven.length !== gwant.length || !timingSafeEqual(ggiven, gwant)) throw new Error('gmac');
      if (mark !== null && !adopting && g < mark.generation) throw new Error('replayed');
      return { value };
    } catch (err) {
      if (err instanceof IdentityKeyError || err instanceof SealGenerationError) return { problem: 'unreadable' };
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
    // The next generation: above the mark and above the stored record's own (an adopted one may be ahead).
    const mark = this.generations.read(this.opts.key);
    let storedGen = 0;
    try { const g = stored ? (JSON.parse(stored) as { generation?: unknown }).generation : 0; if (isCount(g)) storedGen = g; } catch { /* a bad record: the mark decides */ }
    const generation = Math.max(mark?.generation ?? 0, storedGen) + 1;
    const r = this.opts.redis();
    const written = stored
      ? (await r.eval(SET_IF_UNCHANGED, 1, this.opts.key, stored, this.seal(next, generation))) === 1
      : (await r.set(this.opts.key, this.seal(next, generation), 'NX')) === 'OK';
    if (written) {
      this.reportedTamper = null;
      // The record first, then the mark: a crash between leaves the record above its mark (still valid).
      try { this.generations.advance(this.opts.key, generation); } catch (err) {
        console.warn(`[sealed] ${this.opts.key}: the generation mark was not raised (replay protection lags for this record): ${(err as Error).message}`);
      }
    }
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
