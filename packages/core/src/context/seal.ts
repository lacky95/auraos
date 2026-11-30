/**
 * Envelope encryption for Aura Context values.
 *
 * Context values (tokens / secrets) are sealed with AES-256-GCM before they
 * are written to Valkey, so the append-only file / RDB snapshot on disk never
 * holds plaintext credentials. The materialised `/run/context/<KEY>` files
 * that mount into app containers ARE plaintext by necessity (the app has to
 * read them) — encryption only protects the at-rest Valkey store.
 *
 * Key resolution (see `resolveMasterKey`):
 *   1. `AURA_CONTEXT_KEY` env — base64 of exactly 32 bytes. Use this in prod.
 *   2. The key file `<dataDir>/context/.masterkey` (mode 0600), generated
 *      once on a fresh install (`ensureMasterKey`).
 *
 * D117.2 (owner Q8, `inv.context-key-never-regenerated`): a key is NEVER
 * generated over existing ciphertext. The fingerprint file
 * `<dataDir>/context/.masterkey.fpr` (a SHA-256 fingerprint, never the key)
 * records that a key exists; it is written the first time a key is used
 * (existing installs included). A missing, corrupt or different key while the
 * fingerprint exists, or while sealed Context is in Valkey, refuses Context
 * with `context-key-unavailable` (D105): a diagnostic warning, never a new
 * key. Recovery: restore the key file or `AURA_CONTEXT_KEY` (host), or the
 * owner's fresh-approved re-initialization (`reinitializeContextKey`), which
 * archives the unreadable ciphertext and never deletes it.
 *
 * Sealed format: base64( iv[12] | tag[16] | ciphertext ).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuraError } from '../errors/auraError.js';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;

/** Why Context's master key is not usable (`context-key-unavailable`). */
export type ContextKeyProblem =
  /** No key, and a fingerprint or sealed Context shows one existed. */
  | 'missing'
  /** The key file is not base64 of 32 bytes (or AURA_CONTEXT_KEY is not). */
  | 'corrupt'
  /** A key is present but it is not the one the fingerprint records. */
  | 'mismatch'
  /** Whether sealed Context exists could not be read (Valkey), so no key is generated. */
  | 'unverifiable';

/** The D105 code of a refused Context (Q8). */
export const CONTEXT_KEY_UNAVAILABLE = 'context-key-unavailable';

export class ContextKeyError extends AuraError {
  constructor(readonly problem: ContextKeyProblem) {
    super(503, {
      error: CONTEXT_KEY_UNAVAILABLE, category: 'unavailable',
      message: problem === 'unverifiable'
        ? 'Aura Context is unavailable: its master key is missing and whether sealed values exist could not be checked, so no new key is made.'
        : `Aura Context is unavailable: its master key is ${problem === 'mismatch' ? 'not the one its values were sealed with' : problem}. `
          + 'A new key is never made over existing sealed values.',
      hint: 'Restore the key (the host operator: the Context key file or AURA_CONTEXT_KEY), or re-initialize Context with '
        + '`aura admin context-key reinit` (your password; the unreadable values are archived, never deleted).',
    });
  }
}

export const masterKeyFile = (dataDir: string): string => join(dataDir, 'context', '.masterkey');
export const masterKeyFingerprintFile = (dataDir: string): string => join(dataDir, 'context', '.masterkey.fpr');

/** A non-secret fingerprint of a key (what the `.fpr` file and diagnose compare). */
export const keyFingerprint = (key: Buffer): string =>
  createHash('sha256').update('aura-context-master-key/v1\0').update(key).digest('hex').slice(0, 32);

/** Cached per process (and data dir) so we don't hit the filesystem on every seal/open. */
let cached: { dataDir: string; key: Buffer } | null = null;

/** Tests only: forget the cached key. */
export function resetMasterKeyCacheForTests(): void { cached = null; }

const readFingerprint = (dataDir: string): string | null => {
  try { return readFileSync(masterKeyFingerprintFile(dataDir), 'utf-8').trim() || null; } catch { return null; }
};

function writeFingerprint(dataDir: string, key: Buffer): void {
  mkdirSync(join(dataDir, 'context'), { recursive: true });
  writeFileSync(masterKeyFingerprintFile(dataDir), `${keyFingerprint(key)}\n`, { mode: 0o600 });
}

/** The key as configured (env, else file), or why there is none usable. Never generates. */
function configuredKey(dataDir: string): Buffer | ContextKeyProblem {
  const fromEnv = process.env['AURA_CONTEXT_KEY'];
  if (fromEnv) {
    const buf = Buffer.from(fromEnv, 'base64');
    return buf.length === 32 ? buf : 'corrupt';
  }
  const keyPath = masterKeyFile(dataDir);
  if (!existsSync(keyPath)) return 'missing';
  let text: string;
  try { text = readFileSync(keyPath, 'utf-8').trim(); } catch { return 'corrupt'; }
  const buf = Buffer.from(text, 'base64');
  return buf.length === 32 ? buf : 'corrupt';
}

/**
 * The 32-byte master key: `AURA_CONTEXT_KEY`, else the key file. Checked
 * against the fingerprint; the first use records the fingerprint (existing
 * installs). Never generates a key: a missing one throws `ContextKeyError`
 * (`ensureMasterKey` makes one on a fresh install only).
 */
export function resolveMasterKey(dataDir: string): Buffer {
  if (cached && cached.dataDir === dataDir) return cached.key;
  const key = configuredKey(dataDir);
  if (typeof key === 'string') throw new ContextKeyError(key);
  // @security-control inv.context-key-never-regenerated
  const recorded = readFingerprint(dataDir);
  if (recorded && recorded !== keyFingerprint(key)) throw new ContextKeyError('mismatch');
  if (!recorded) writeFingerprint(dataDir, key);
  cached = { dataDir, key };
  return key;
}

/**
 * The master key, generated only on a fresh install: no key, no fingerprint
 * and no sealed Context (`hasCiphertext`). If that cannot be read, nothing is
 * generated (`unverifiable`). Any other problem is thrown as is.
 */
export async function ensureMasterKey(dataDir: string, hasCiphertext: () => Promise<boolean>): Promise<Buffer> {
  try {
    return resolveMasterKey(dataDir);
  } catch (err) {
    if (!(err instanceof ContextKeyError) || err.problem !== 'missing' || process.env['AURA_CONTEXT_KEY']) throw err;
    if (readFingerprint(dataDir)) throw err;
    let sealed: boolean;
    try { sealed = await hasCiphertext(); } catch { throw new ContextKeyError('unverifiable'); }
    if (sealed) throw err;
    // Another process may have made it meanwhile: never overwrite a key file.
    if (existsSync(masterKeyFile(dataDir))) return resolveMasterKey(dataDir);
    const key = randomBytes(32);
    mkdirSync(join(dataDir, 'context'), { recursive: true });
    writeFileSync(masterKeyFile(dataDir), key.toString('base64'), { mode: 0o600, flag: 'wx' });
    console.warn('[context] AURA_CONTEXT_KEY not set: generated the Context master key file for this fresh install. '
      + 'Set AURA_CONTEXT_KEY (base64 of 32 bytes) to keep the key apart from the data volume.');
    return resolveMasterKey(dataDir);
  }
}

/**
 * Whether Valkey holds sealed Context (system, per-app or a user's vault):
 * then a missing master key is never replaced by a new one (Q8).
 */
export async function hasSealedContext(kv: { scan(match: string, opts?: { limit?: number }): Promise<string[]> }): Promise<boolean> {
  for (const match of ['context:system:*', 'context:app:*', 'context:user:*']) {
    if ((await kv.scan(match, { limit: 1 })).length) return true;
  }
  return false;
}

/** Where the key comes from and whether it is usable (diagnose, `aura status`): never the value. */
export interface ContextKeyCustody {
  origin: 'env' | 'file' | 'none';
  /** The fingerprint file exists (a key was in use). */
  fingerprinted: boolean;
  /** null when usable. */
  problem: ContextKeyProblem | null;
  /** The key file's mode, e.g. `600` (file origin only). */
  fileMode?: string;
}

export function contextKeyCustody(dataDir: string): ContextKeyCustody {
  const origin = process.env['AURA_CONTEXT_KEY'] ? 'env' : existsSync(masterKeyFile(dataDir)) ? 'file' : 'none';
  const recorded = readFingerprint(dataDir);
  const key = configuredKey(dataDir);
  const problem: ContextKeyProblem | null = typeof key === 'string'
    ? (key === 'missing' && !recorded ? null : key)
    : (recorded && recorded !== keyFingerprint(key) ? 'mismatch' : null);
  let fileMode: string | undefined;
  if (origin === 'file') { try { fileMode = (statSync(masterKeyFile(dataDir)).mode & 0o777).toString(8); } catch { /* none */ } }
  return { origin, fingerprinted: !!recorded, problem, ...(fileMode ? { fileMode } : {}) };
}

/**
 * The owner's fresh-approved recovery (Q8): the sealed values the lost key
 * can no longer open are written to `archive` (the caller's: an archive file
 * under the data dir) and only then removed from Valkey; a new key file and
 * fingerprint replace the old ones, which are kept beside the archive. Never
 * for a usable key. Returns the number of values archived.
 */
export async function reinitializeContextKey(
  dataDir: string,
  sealed: { collect(): Promise<Record<string, unknown>>; remove(keys: readonly string[]): Promise<void> },
  now = Date.now(),
): Promise<{ archived: number; archiveDir: string }> {
  if (process.env['AURA_CONTEXT_KEY']) throw new ContextKeyError('mismatch');
  if (contextKeyCustody(dataDir).problem === null && existsSync(masterKeyFile(dataDir))) {
    throw new AuraError(409, { error: 'context-key-usable', category: 'conflict',
      message: 'The Context master key is usable: there is nothing to re-initialize.' });
  }
  const archiveDir = join(dataDir, 'context', 'archive', `reinit-${now}`);
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  const values = await sealed.collect();
  writeFileSync(join(archiveDir, 'sealed.json'), `${JSON.stringify(values)}\n`, { mode: 0o600, flag: 'wx' });
  for (const f of [masterKeyFile(dataDir), masterKeyFingerprintFile(dataDir)]) {
    if (existsSync(f)) renameSync(f, join(archiveDir, f.endsWith('.fpr') ? 'masterkey.fpr' : 'masterkey'));
  }
  await sealed.remove(Object.keys(values));
  cached = null;
  const key = randomBytes(32);
  writeFileSync(masterKeyFile(dataDir), key.toString('base64'), { mode: 0o600, flag: 'wx' });
  writeFingerprint(dataDir, key);
  return { archived: Object.keys(values).length, archiveDir };
}

export function seal(plaintext: string, key: Buffer): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString('base64');
}

export function open(sealed: string, key: Buffer): string {
  const raw = Buffer.from(sealed, 'base64');
  const iv = raw.subarray(0, IV_LEN);
  const tag = raw.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ct = raw.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf-8');
}
