/**
 * The identity key on disk — file operations only (no Valkey).
 *
 *   <dataDir>/aura/secrets/identity.key   0600, master container only
 *
 * It signs password sessions and MACs the user record, so a Valkey writer can
 * neither forge a session nor swap a password hash. Recovery never needs it:
 * the host operator's one-time tickets (`aura user reset-password`) are files
 * in the same directory.
 *
 * A malformed file is an error and is never overwritten. Password login fails
 * closed until the operator moves it aside and runs a password reset.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { ensurePrivateDir } from '../system/privateDir.js';
import { dirname, join } from 'node:path';

const IDENTITY_KEY_PATTERN = /^aura_identity_[A-Za-z0-9_-]{43}$/;

/** Operator-facing. Never contains key material. */
export class IdentityKeyError extends Error {
  constructor(detail: 'malformed' | 'unreadable') {
    super(`identity.key is ${detail}: password login is disabled; the host operator still works. `
      + 'Move the file aside, then run `aura user reset-password <username>` on the host.');
    this.name = 'IdentityKeyError';
  }
}

export type IdentityKeyStatus = 'ok' | 'missing' | 'malformed';

export function defaultIdentityKeyFile(dataDir: string = process.env['AURA_DATA_DIR'] ?? '/data'): string {
  return join(dataDir, 'aura', 'secrets', 'identity.key');
}

function readIdentityKey(keyFile: string): string | null {
  let raw: string;
  try { raw = readFileSync(keyFile, 'utf-8').trim(); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new IdentityKeyError('unreadable');
  }
  if (!IDENTITY_KEY_PATTERN.test(raw)) throw new IdentityKeyError('malformed');
  return raw;
}

/** For status reporting. Never creates the file and never throws. */
export function identityKeyStatus(keyFile: string): IdentityKeyStatus {
  try { return readIdentityKey(keyFile) ? 'ok' : 'missing'; }
  catch { return 'malformed'; }
}

/** The key, created atomically if missing. Concurrent creators agree on one key. */
export function ensureIdentityKey(keyFile: string): string {
  const existing = readIdentityKey(keyFile);
  if (existing) return existing;
  const tmp = `${keyFile}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    ensurePrivateDir(dirname(keyFile));
    writeFileSync(tmp, `aura_identity_${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    // link() fails if the target exists, unlike rename(): the first writer wins.
    try { linkSync(tmp, keyFile); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  } catch {
    throw new IdentityKeyError('unreadable');
  } finally {
    rmSync(tmp, { force: true });
  }
  const key = readIdentityKey(keyFile);
  if (!key) throw new IdentityKeyError('unreadable');
  return key;
}

/** A purpose-bound subkey, so a session MAC can never pass as a record MAC. */
export function deriveIdentitySubkey(keyFile: string, purpose: 'login-session' | 'user-record' | 'password-policy' | 'security-policy' | 'runtime-policy' | 'capability-registry' | 'app-config' | 'infra-validated' | 'installation-execution' | 'user-home' | 'owner-index' | 'user-alias'): Buffer {
  return createHmac('sha256', ensureIdentityKey(keyFile)).update(`aura-identity/v1/${purpose}`).digest();
}

/**
 * D47 `aura system reidentify` (Q-P8-5): the next identity.key is made beside
 * the current one (`identity.key.next`, by `ensureIdentityKey`, so an
 * interrupted run finds and reuses it), the records the key MACs are
 * re-sealed under it, and only then does it replace the current file.
 */
export const nextIdentityKeyFile = (keyFile: string): string => `${keyFile}.next`;

/** Replace identity.key with the staged next key. Throws (nothing changed) when the staged key is missing or malformed. */
export function commitIdentityKey(keyFile: string): void {
  const next = nextIdentityKeyFile(keyFile);
  if (!readIdentityKey(next)) throw new IdentityKeyError('unreadable');
  renameSync(next, keyFile);
}

/** What re-sealing one kind of record under the next identity.key did. Counts only. */
export interface RekeyCounts {
  /** Verified with the current key (or already sealed with the next one) and sealed with the next one. */
  rekeyed: number;
  /** Did not verify: the stored MAC is kept, the record stays untrusted (never laundered). */
  unverified: number;
}
