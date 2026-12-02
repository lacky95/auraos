/**
 * Aura Context — the OS-wide env-var / secret manager.
 *
 * The **System Context** (`context:system:<KEY>`) is read by the OS/master.
 * An app gets a key only when it declares it (manifest `context[]`) AND the
 * owner granted it (`context.read:<KEY>`, Phase 5 stream C, Q7): the rule is
 * context/grantedContext.ts, for the spawn env and `osClient.context.get`
 * alike. Personal keys live in the user's vault (CredentialVault, D56).
 *
 * Each entry has a **kind** and an **inject** target set:
 *   • kind `variable` — non-sensitive config; value shown/editable in the UI
 *     and returned by the list API.
 *   • kind `secret`   — sensitive; value NEVER returned by the API, masked in
 *     the UI.
 *   • inject `env`    — may reach an app as `-e KEY=VALUE` at spawn, when the
 *     app declares and holds it (respawn to change).
 *   • inject `file`   — materialised to `/run/context/<KEY>` for the AuraOS
 *     shells only (the master; `ensureMasterAccess`). No app mounts it.
 * An entry may target env, file, both or neither. Values are sealed
 * (AES-256-GCM) at rest so nothing sits plaintext in the Valkey AOF/RDB.
 *
 * Two representations, kept in lock-step by `set`/`del`:
 *   • Valkey (`context:system:<KEY>`) — source of truth: `{ kind, sealed, inject }`.
 *   • Files (`<dataDir>/context/system/<KEY>`) — plaintext, materialised
 *     atomically, ONLY for entries whose inject set contains `file`. The
 *     master's `/run/context` points here (a value change reaches its next
 *     shell without a restart).
 *
 * Access is server-internal only. The public `/api/kv/...` proxy rejects the
 * `context:*` namespace; callers go through `/api/os/context`.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultKv, type KvClient, type KvNamespace } from '@aura/kv-store';
import { OsEventBus } from '../ipc/OsEventBus.js';
import {
  contextKeyCustody, ensureMasterKey, hasSealedContext, open, reinitializeContextKey, seal, type ContextKeyCustody,
} from './seal.js';

/** KV namespace for the v1 global context. */
const SYSTEM_NS: KvNamespace = 'context:system';

/** Context keys are env-var names: uppercase, digits, underscore. */
const KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

export type ContextKind = 'secret' | 'variable';
export type InjectTarget = 'env' | 'file';
const ALL_TARGETS: readonly InjectTarget[] = ['env', 'file'];

/** Shape stored inside the KvValue.value for each context entry. */
interface StoredContext {
  kind: ContextKind;
  /** base64( iv | tag | ciphertext ) of the plaintext value. */
  sealed: string;
  /** Where the value is injected — non-empty subset of `env` / `file`. */
  inject: InjectTarget[];
}

export interface ContextEntry {
  key: string;
  kind: ContextKind;
  inject: InjectTarget[];
  updatedAt: number;
  /** Plaintext for `variable`; `null` for `secret` (never disclosed). */
  value: string | null;
}

/**
 * Normalise an arbitrary inject value to a valid, deduped set.
 *
 * An EMPTY array is meaningful and is preserved: "sealed in the KV, injected
 * nowhere" — an OS-only credential (a GitHub token used to open a store pull
 * request, say): no env even for an app that declares and holds it, no file.
 *
 * A NON-array (legacy rows written before `inject` existed) still defaults to
 * every target, so existing entries keep behaving exactly as before.
 */
export function normaliseInject(raw: unknown): InjectTarget[] {
  if (!Array.isArray(raw)) return [...ALL_TARGETS];
  return ALL_TARGETS.filter((t) => raw.includes(t));
}

export class ContextStore {
  private readonly dataDir: string;
  /** The master's `/run/context` (File-injected entries; no app mounts it). */
  readonly systemDir: string;

  constructor(dataDir: string = process.env['AURA_DATA_DIR'] ?? '/data') {
    this.dataDir = dataDir;
    this.systemDir = join(dataDir, 'context', 'system');
  }

  /**
   * The master key, resolved on use (D117.2): an unusable key refuses Context
   * (`context-key-unavailable`) without failing the OS, and a key is
   * generated only on a fresh install with no sealed Context (Q8).
   */
  private key(kv: KvClient): Promise<Buffer> {
    return ensureMasterKey(this.dataDir, () => hasSealedContext(kv));
  }

  static isValidKey(key: string): boolean {
    return KEY_PATTERN.test(key);
  }

  private static assertKey(key: string): void {
    if (!KEY_PATTERN.test(key)) {
      throw new Error(`invalid context key '${key}' — must match ${KEY_PATTERN.source}`);
    }
  }

  /**
   * Decode a raw stored value into `{ kind, inject, plaintext }`. Tolerates the
   * legacy shapes: a bare sealed string (pre-`kind`), or an object without
   * `inject` (pre-`inject`) — both default to a `secret` injected everywhere.
   */
  private decode(raw: unknown, key: Buffer): { kind: ContextKind; inject: InjectTarget[]; plaintext: string } | null {
    if (raw == null) return null;
    if (typeof raw === 'string') {
      return { kind: 'secret', inject: [...ALL_TARGETS], plaintext: open(raw, key) };
    }
    const s = raw as Partial<StoredContext>;
    if (typeof s.sealed === 'string') {
      return {
        kind: s.kind === 'variable' ? 'variable' : 'secret',
        inject: normaliseInject(s.inject),
        plaintext: open(s.sealed, key),
      };
    }
    return null;
  }

  /** Ensure the master's file dir exists. Idempotent. */
  ensureDir(): void {
    mkdirSync(this.systemDir, { recursive: true });
  }

  /**
   * Make File-injected context available INSIDE the master (shell) container
   * at `/run/context` (the `file` target is the AuraOS shells' only). Two best-effort steps
   * (each wrapped in try/catch — a non-root master or a pre-existing mount just
   * skips):
   *   1. Symlink `/run/context` → the live system dir, so `cat /run/context/<KEY>`
   *      works in the master and reflects changes instantly (no restart).
   *   2. Drop `/etc/profile.d/aura-context.sh`, which exports `<KEY>=<value>`
   *      from those files. Login shells source profile.d; non-login interactive
   *      shells (`docker exec bash`, `aura exec master -- bash -i`) source `/etc/bash.bashrc`
   *      instead, so we also add a guarded line there. Either way a freshly
   *      opened master shell has `$<KEY>` set (already-open shells pick it up on
   *      next shell). A real env var can't change in the running master process
   *      itself without a restart, so this is the no-restart equivalent.
   * Only File-injected entries appear (they're the only ones with files).
   */
  ensureMasterAccess(): void {
    try {
      if (!existsSync('/run/context')) symlinkSync(this.systemDir, '/run/context');
    } catch { /* not permitted / already a mount — skip */ }
    try {
      const snippet =
        '# AuraOS Context — auto-export File-injected context into shells.\n' +
        'if [ -d /run/context ]; then\n' +
        '  for _f in /run/context/*; do\n' +
        '    [ -f "$_f" ] || continue\n' +
        '    _k=$(basename "$_f")\n' +
        '    case "$_k" in *.*) continue;; esac\n' +
        '    export "$_k"="$(cat "$_f")"\n' +
        '  done\n' +
        '  unset _f _k\n' +
        'fi\n';
      writeFileSync('/etc/profile.d/aura-context.sh', snippet, { mode: 0o644 });
    } catch { /* not permitted — skip */ }
    // Non-login interactive shells (docker exec / aura exec master) source
    // /etc/bash.bashrc, NOT profile.d — hook it too, guarded against dupes.
    try {
      const marker = '# aura-context (auto)';
      let cur = '';
      try { cur = readFileSync('/etc/bash.bashrc', 'utf-8'); } catch { /* file absent */ }
      if (!cur.includes(marker)) {
        appendFileSync(
          '/etc/bash.bashrc',
          `\n${marker}\n[ -f /etc/profile.d/aura-context.sh ] && . /etc/profile.d/aura-context.sh\n`,
        );
      }
    } catch { /* not permitted — skip */ }
  }

  /** Every decoded entry (server-internal — carries plaintext). */
  private async resolveAll(): Promise<Array<{ key: string; kind: ContextKind; inject: InjectTarget[]; plaintext: string; updatedAt: number }>> {
    const kv = defaultKv();
    try {
      const keys = await kv.list(SYSTEM_NS, { limit: 1000 });
      const master = keys.length ? await this.key(kv) : null;
      const out: Array<{ key: string; kind: ContextKind; inject: InjectTarget[]; plaintext: string; updatedAt: number }> = [];
      for (const key of keys) {
        const entry = await kv.get(SYSTEM_NS, key);
        const dec = this.decode(entry?.value, master!);
        if (dec) out.push({ key, ...dec, updatedAt: entry?.updatedAt ?? 0 });
      }
      return out;
    } finally {
      await kv.close().catch(() => undefined);
    }
  }

  /**
   * All entries with kind + inject + timestamp. `variable` values are included;
   * `secret` values are always `null` (never disclosed).
   */
  async list(): Promise<ContextEntry[]> {
    const all = await this.resolveAll();
    return all
      .map((e) => ({
        key: e.key,
        kind: e.kind,
        inject: e.inject,
        updatedAt: e.updatedAt,
        value: e.kind === 'variable' ? e.plaintext : null,
      }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  /** Decrypt a single value regardless of kind. Server-internal callers only. */
  async get(key: string): Promise<string | null> {
    ContextStore.assertKey(key);
    const kv = defaultKv();
    try {
      const entry = await kv.get(SYSTEM_NS, key);
      if (entry?.value == null) return null;
      return this.decode(entry.value, await this.key(kv))?.plaintext ?? null;
    } finally {
      await kv.close().catch(() => undefined);
    }
  }

  /** Upsert: seal into Valkey with its kind + inject targets, sync the file, broadcast. */
  async set(
    key: string,
    value: string,
    kind: ContextKind = 'secret',
    inject: InjectTarget[] = [...ALL_TARGETS],
  ): Promise<ContextEntry> {
    ContextStore.assertKey(key);
    const targets = normaliseInject(inject);
    const kv = defaultKv();
    try {
      const payload: StoredContext = { kind, sealed: seal(value, await this.key(kv)), inject: targets };
      const stored = await kv.set(SYSTEM_NS, key, payload);
      // Only materialise a file when `file` is a target; otherwise make sure a
      // stale file from a previous config is removed (e.g. toggled to env-only).
      if (targets.includes('file')) this.writeFile(key, value);
      else this.removeFile(key);
      OsEventBus.emit('context:changed', { scope: 'system', key, deleted: false });
      return { key, kind, inject: targets, updatedAt: stored.updatedAt, value: kind === 'variable' ? value : null };
    } finally {
      await kv.close().catch(() => undefined);
    }
  }

  /** Remove from Valkey + unlink the file + broadcast. */
  async del(key: string): Promise<boolean> {
    ContextStore.assertKey(key);
    const kv = defaultKv();
    try {
      const removed = await kv.del(SYSTEM_NS, key);
      if (removed) {
        this.removeFile(key);
        OsEventBus.emit('context:changed', { scope: 'system', key, deleted: true });
      }
      return removed;
    } finally {
      await kv.close().catch(() => undefined);
    }
  }

  /**
   * Decrypted `KEY → value` map of the given keys whose inject set contains
   * `env`: the system part of an app's spawn env (context/grantedContext.ts
   * decides which keys: declared AND granted, Q7). Read live from Valkey on
   * every spawn, so a respawned app gets current values. Never every key.
   */
  async resolveEnv(keys: readonly string[]): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    if (keys.length === 0) return env;
    const kv = defaultKv();
    try {
      for (const key of new Set(keys)) {
        if (!KEY_PATTERN.test(key)) continue;
        const raw = (await kv.get(SYSTEM_NS, key))?.value;
        if (raw == null) continue;
        const dec = this.decode(raw, await this.key(kv));
        if (dec?.inject.includes('env')) env[key] = dec.plaintext;
      }
      return env;
    } finally {
      await kv.close().catch(() => undefined);
    }
  }

  /**
   * Rebuild the whole `system/` dir from Valkey. Called once at OS boot so the
   * master's files exist. Writes files ONLY for entries whose
   * inject set contains `file`, and prunes every other file (deleted keys or
   * entries toggled to env-only).
   */
  async materializeAll(): Promise<void> {
    this.ensureDir();
    this.ensureMasterAccess();
    const all = await this.resolveAll();
    const fileEntries = all.filter((e) => e.inject.includes('file'));
    const want = new Set(fileEntries.map((e) => e.key));
    let existing: string[] = [];
    try { existing = readdirSync(this.systemDir); } catch { /* just created */ }
    for (const name of existing) {
      if (!want.has(name)) {
        try { rmSync(join(this.systemDir, name), { force: true }); } catch { /* ignore */ }
      }
    }
    for (const e of fileEntries) this.writeFile(e.key, e.plaintext);
  }

  /** Atomic write (tmp + rename) so a reader never sees a half-written file. */
  private writeFile(key: string, value: string): void {
    this.ensureDir();
    const dest = join(this.systemDir, key);
    const tmp = `${dest}.tmp`;
    writeFileSync(tmp, value, { mode: 0o600 });
    renameSync(tmp, dest);
  }

  private removeFile(key: string): void {
    try { rmSync(join(this.systemDir, key), { force: true }); } catch { /* already gone */ }
  }
}

/** The sealed namespaces (system, per-app, the users' vaults); `context:volumes` holds no ciphertext. */
const SEALED_MATCHES = ['context:system:*', 'context:app:*', 'context:user:*'];
/** A raw KV key `<namespace>:<key>`: Context keys and credential names never hold a colon. */
const splitRaw = (raw: string): [string, string] => [raw.slice(0, raw.lastIndexOf(':')), raw.slice(raw.lastIndexOf(':') + 1)];

/**
 * D117.2 (Q8): the owner's re-initialization of Context with a new master
 * key, for an unusable key only (`reinitializeContextKey`): every sealed
 * value is archived under `<dataDir>/context/archive/` before it leaves
 * Valkey; nothing is deleted. The caller has the owner's fresh approval.
 */
export function reinitializeContext(dataDir: string = process.env['AURA_DATA_DIR'] ?? '/data'): Promise<{ archived: number; archiveDir: string }> {
  return reinitializeContextKey(dataDir, {
    async collect() {
      const kv = defaultKv();
      try {
        const out: Record<string, unknown> = {};
        for (const match of SEALED_MATCHES) {
          for (const raw of await kv.scan(match)) out[raw] = (await kv.get(...splitRaw(raw)))?.value ?? null;
        }
        return out;
      } finally { await kv.close().catch(() => undefined); }
    },
    async remove(keys) {
      const kv = defaultKv();
      try { for (const raw of keys) await kv.del(...splitRaw(raw)); } finally { await kv.close().catch(() => undefined); }
    },
  });
}

/**
 * The key custody (`contextKeyCustody`) plus Valkey: no key and no
 * fingerprint while sealed values exist is `missing` too (an install from
 * before D117.2 that lost its key file). For diagnose and `aura status`.
 */
export async function contextKeyStatus(dataDir: string = process.env['AURA_DATA_DIR'] ?? '/data'): Promise<ContextKeyCustody> {
  const custody = contextKeyCustody(dataDir);
  if (custody.problem !== null || custody.origin !== 'none') return custody;
  let kv: KvClient | null = null;
  try {
    kv = defaultKv();
    return (await hasSealedContext(kv)) ? { ...custody, problem: 'missing' } : custody;
  } catch {
    return { ...custody, problem: 'unverifiable' };
  } finally { await kv?.close().catch(() => undefined); }
}
