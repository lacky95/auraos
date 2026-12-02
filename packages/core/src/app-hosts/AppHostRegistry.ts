/**
 * AppHostRegistry: the authority for App Host names (Valkey, private).
 *
 *   apphost:install:<installationId>           STRING JSON AppInstallation
 *   apphost:bind:<scope>:<userId>:<appId>      STRING the app's current installationId
 *   apphost:app:<appId>                        SET    every installationId the app has had
 *   apphost:hosts:<installationId>             HASH   instance scope -> JSON AppHostRecord
 *   apphost:label:<label>                      STRING JSON owner, or a permanent tombstone
 *   apphost:frame:<appId>                      STRING `host` (absent means `proxy`)
 *   apphost:manifest-hosts                     SET    `<appId>|<name>` accepted manifest hosts
 *   apphost:embed:<targetInst>:<consumerInst>  STRING the embed label of that pair (D104 apps.embed)
 *   apphost:embeds:<installationId>            SET    every embed label the installation is part of
 *                                              (as target or consumer), retired with it
 *
 * `apphost:` is not a KvClient namespace, so `/api/kv` can't read or write it
 * (the same protection as `grant:` and `apikey:`).
 *
 * Every mutation reads, decides in TypeScript, then commits through one Lua
 * compare-and-set over all the keys it depends on, retrying on a lost race. A
 * label key is only ever created or turned into a tombstone, never deleted, so
 * a retired name can't be allocated again.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { ExecutionApproval } from '../identity/execution.js';
import type { Redis } from '@aura/kv-store';
import type {
  AllocateAppHostInput, AppHostEmbedBinding, AppHostLabelTombstone, AppHostRecord, AppHostRegistry, AppHostResolution,
  AppHostSlotAssignment, AppInstallation, AppInstanceScope, AppRunAsMigration, AppSourceFingerprint, ReactivateAppHostInput,
} from './contracts.js';
import {
  MAX_APP_HOST_SLOT, appHostNameForSlot, isValidHostName, proposeAppHostName,
} from '../types/hostRules.js';
import { ownerUserId } from '../auth/owner.js';
import { OPERATIONAL_STATES, SETUP_STEPS, type InstallationSetupSummary } from '../setup/contracts.js';
import { APP_MANIFEST_HOSTS_KEY } from './keys.js';

export const APP_HOST_PREFIX = 'apphost:';

const installKey = (id: string) => `apphost:install:${id}`;
const bindKey = (appId: string, scope: string, userId: string) => `apphost:bind:${scope}:${userId}:${appId}`;
const appKey = (appId: string) => `apphost:app:${appId}`;
const hostsKey = (id: string) => `apphost:hosts:${id}`;
const labelKey = (label: string) => `apphost:label:${label}`;
const MANIFEST_HOSTS_KEY = APP_MANIFEST_HOSTS_KEY;
const embedKey = (target: string, consumer: string) => `apphost:embed:${target}:${consumer}`;
const embedsKey = (id: string) => `apphost:embeds:${id}`;

/** Hex characters of an embed label after its `e`: 21 characters, well inside the 31 of a host name. */
const EMBED_HASH_LENGTH = 20;

/**
 * The embed label proposed for a pair (D104 apps.embed): `e` + 20 hex of a
 * hash of both installation ids and a fresh random salt per mint. Bounded (21
 * characters, so `{label}--{first desktop label}` stays within 63 wherever a
 * generated name does), letters and digits only (nip.io), never `x<digits>`
 * at the end (no slot label shape), unguessable.
 *
 * Why it never runs out: labels are never reused, and a pair mints a new one
 * after every revoke and re-grant. A per-pair counter would walk into its own
 * tombstones and exhaust a fixed number of attempts; a random salt draws from
 * 2^80 names each time, so a collision with any existing label (expected
 * after ~2^40 labels) is a retry, and `MAX_NAME_ATTEMPTS` consecutive ones
 * are not a realistic event.
 */
export function proposeEmbedHostName(targetInstallationId: string, consumerInstallationId: string, salt: string): string {
  const h = createHash('sha256').update(`aura-embed-label\0${targetInstallationId}\0${consumerInstallationId}\0${salt}`).digest('hex');
  return `e${h.slice(0, EMBED_HASH_LENGTH)}`;
}

const MAX_COMMIT_ATTEMPTS = 256;
/** Proposal retries: the installation id supplies at most 25 suffixes. */
const MAX_NAME_ATTEMPTS = 26;

const SETUP_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SETUP_KEYS = new Set(['state', 'profile', 'configDigest', 'grantDigest', 'step', 'attempt', 'approvalId', 'updatedAt', 'error']);

/** A setup summary as setup/contracts.ts declares it (`ready` always carries its digests). */
function validSetupSummary(s: InstallationSetupSummary): boolean {
  const digest = (d: unknown) => d === null || (typeof d === 'string' && SETUP_DIGEST_RE.test(d));
  return !!s && typeof s === 'object' && Object.keys(s).every((k) => SETUP_KEYS.has(k))
    && (OPERATIONAL_STATES as readonly string[]).includes(s.state)
    && (s.profile === null || (typeof s.profile === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(s.profile)))
    && digest(s.configDigest) && digest(s.grantDigest)
    && (s.state !== 'ready' || (s.configDigest !== null && s.grantDigest !== null))
    && (s.step === null || (SETUP_STEPS as readonly string[]).includes(s.step))
    && Number.isSafeInteger(s.attempt) && s.attempt >= 0
    && (s.approvalId === undefined || (typeof s.approvalId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s.approvalId)))
    && typeof s.updatedAt === 'string' && !Number.isNaN(Date.parse(s.updatedAt))
    && (s.error === undefined || (typeof s.error === 'object' && s.error !== null && typeof s.error.error === 'string'));
}

/** Equal summaries, whatever their key order. */
function sameSetupSummary(a: InstallationSetupSummary | null | undefined, b: InstallationSetupSummary | null | undefined): boolean {
  const canon = (v: unknown): string => (v && typeof v === 'object' && !Array.isArray(v)
    ? `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`
    : JSON.stringify(v ?? null));
  return canon(a ?? null) === canon(b ?? null);
}

export function instanceScopeKey(scope: AppInstanceScope): string {
  return scope.kind === 'shared' ? 'shared' : `user:${scope.userId}`;
}

/**
 * The same place, ignoring the version a ref pins: `#ref`, `@sha256:…`, and an
 * image `:tag`. The `@` of an scp-style git URL (`git@host:org/repo`) is part
 * of the place, and only image refs have a tag.
 */
export function sameAppSource(a: AppSourceFingerprint, b: AppSourceFingerprint): boolean {
  const place = (s: AppSourceFingerprint) => {
    const ref = s.ref.trim().replace(/#.*$/, '').replace(/@sha256:[0-9a-f]+$/i, '');
    const name = s.kind === 'oci' || s.kind === 'index' ? ref.replace(/(\/[^/:]+):[^/:]+$/, '$1') : ref;
    return name.replace(/\/+$/, '');
  };
  return a.kind === b.kind && place(a) === place(b);
}

/** A restore that the saved installation record does not support. */
export class AppHostRestoreError extends Error {
  constructor(public readonly code: 'origin-mismatch' | 'source-changed' | 'not-reserved' | 'bound-elsewhere', message: string) {
    super(message);
    this.name = 'AppHostRestoreError';
  }
}

interface Guard { key: string; field?: string; expect: string | null }
type Write =
  | { op: 'set'; key: string; value: string }
  | { op: 'del'; key: string }
  | { op: 'hset'; key: string; field: string; value: string }
  | { op: 'hdel'; key: string; field: string }
  | { op: 'sadd'; key: string; value: string };

/** Checks every guard, then applies every write, as one atomic step. */
const COMMIT = `
local spec = cjson.decode(ARGV[1])
for _, g in ipairs(spec.guards) do
  local cur
  if g.f then cur = redis.call('HGET', KEYS[g.k], g.f) else cur = redis.call('GET', KEYS[g.k]) end
  if g.v == cjson.null then
    if cur then return 0 end
  elseif cur ~= g.v then
    return 0
  end
end
for _, w in ipairs(spec.writes) do
  if w.o == 'set' then redis.call('SET', KEYS[w.k], w.v)
  elseif w.o == 'del' then redis.call('DEL', KEYS[w.k])
  elseif w.o == 'hset' then redis.call('HSET', KEYS[w.k], w.f, w.v)
  elseif w.o == 'hdel' then redis.call('HDEL', KEYS[w.k], w.f)
  elseif w.o == 'sadd' then redis.call('SADD', KEYS[w.k], w.v)
  end
end
return 1
`;

type StoredLabel =
  | { installationId: string; scopeKey: string; slot: number }
  /** An embed label: the target's slot-1 record in `scopeKey`, framed for one consumer. */
  | { embed: AppHostEmbedBinding; scopeKey: string }
  | { tombstone: AppHostLabelTombstone };

/**
 * D117 R4: the execution seal port (security/installationSeal.ts `ExecutionSealPort`), handed in by
 * the composition root. Structural, so app-hosts imports nothing of security at runtime.
 */
export interface InstallationSealPort {
  seal(rec: AppInstallation): NonNullable<AppInstallation['executionSeal']>;
  verify(rec: AppInstallation): { ok: boolean };
  committed(rec: AppInstallation): void;
}

export interface AppHostRegistryOpts {
  /** D117 R4: seal runAs/execution/typeReview with every write of them (absent: tests and tools write no seal). */
  executionSeal?: InstallationSealPort;
  /** Names manifests hold: a generated name must never equal one. */
  reservedNames?: () => Iterable<string>;
  now?: () => number;
  /** The random salt of an embed label proposal (tests pin it); default a fresh UUID. */
  embedSalt?: () => string;
}

export interface NewInstallationInput {
  appId: string;
  originId: string | null;
  scope: string;
  userId?: string;
  source: AppSourceFingerprint;
  /** The installation this one takes the app's binding from. */
  replaces?: string;
  /** How its app processes run (P5-3); see `newInstallationRunAs`. Absent: not recorded (never root: its start is refused until sealed, D117 R4). */
  runAs?: 'root' | 'app';
}

/** The contract plus the installation records the app lifecycle needs. */
export interface AppHostStore extends AppHostRegistry {
  getInstallation(installationId: string): Promise<AppInstallation | null>;
  findInstallation(appId: string, scope: string, userId?: string): Promise<AppInstallation | null>;
  listInstallations(appId: string): Promise<AppInstallation[]>;
  /** Creates the app's installation, or returns the one already bound. */
  createInstallation(input: NewInstallationInput): Promise<AppInstallation>;
  updateInstallation(installationId: string, patch: { originId?: string | null; source?: AppSourceFingerprint }): Promise<AppInstallation>;
  /**
   * The owner's runAs flip of one installation (P5-3), compare-and-set.
   * `expect` is the runAs the caller decided on (absent counts as `root`):
   * a changed record is refused (`{ ok: false }`), never overwritten.
   * `execution` (only with `root`): the approved privileged execution config
   * it records; `app`, or `root` without it, removes any (identity/execution.ts).
   */
  setRunAs(
    installationId: string, runAs: 'root' | 'app', expect?: 'root' | 'app', execution?: ExecutionApproval,
    migrated?: { journal: string | null },
  ): Promise<{ ok: boolean; installation: AppInstallation | null }>;
  /**
   * Marks (or, with null, clears) a run-as migration in progress
   * (identity/runAsOwnership.ts), compare-and-set on `expect` (the runAs it
   * migrates from). Marking fails while another one is pending.
   * `setRunAs(…, migrated)` clears it with the flip.
   */
  setRunAsMigration(installationId: string, expect: 'root' | 'app', migration: AppRunAsMigration | null): Promise<{ ok: boolean; installation: AppInstallation | null }>;
  /**
   * D108: replace (or, with null, remove) the setup summary of an active
   * installation, compare-and-set on `expect` (the summary the caller
   * decided on; null: none). A changed summary is refused (`{ ok: false }`),
   * never overwritten. Shape only: the transitions are setup/state.ts's.
   */
  setSetup(installationId: string, expect: InstallationSetupSummary | null, next: InstallationSetupSummary | null): Promise<{ ok: boolean; installation: AppInstallation | null }>;
  /**
   * D117.8: the owner's type-review setting of one installation, compare-and-set on the record
   * (`off` removes the field: absent = off). The caller has passed the owner gate (fresh).
   */
  setTypeReview(installationId: string, on: boolean): Promise<{ ok: boolean; installation: AppInstallation | null }>;
  /**
   * D117 R4 migration: seal an UNSEALED record's current execution identity, compare-and-set, only
   * when it still is exactly `expect` (the inventory's to-seal row). Never re-seals a record that
   * holds a seal (a tampered or replayed one stays refused until the owner's run-as).
   */
  /**
   * `adopt` (D117 R4, a verified system installation from before 5-apps): the record has no runAs and
   * gets `expect.runAs` (its shipped declaration) with the seal, in the same compare-and-set.
   */
  sealExecution(installationId: string, expect: { runAs: 'root' | 'app'; executionDigest: string | null; adopt?: boolean }): Promise<{ ok: boolean; installation: AppInstallation | null }>;
  /**
   * D117.13 (reidentify): re-seal every sealed installation record with `next` (compare-and-set per
   * record): `next` answers the new seal, or why none is written. Counts only.
   */
  rewriteExecutionSeals(next: (rec: AppInstallation) => NonNullable<AppInstallation['executionSeal']> | 'already' | 'unverified' | 'none'): Promise<{ rekeyed: number; unverified: number }>;
  /** `null` until the first boot migration recorded them. */
  getKnownManifestHosts(): Promise<Set<string> | null>;
  addKnownManifestHosts(claims: readonly string[]): Promise<void>;
  /**
   * D104 apps.embed: the embed label of this consumer installation framing
   * this target installation's record in `instanceScope`, minted once
   * (idempotent per pair). Both installations must be active. The label is a
   * new origin for the target's existing slot-1 instance; no instance or
   * container is made.
   */
  mintEmbedLabel(input: { binding: AppHostEmbedBinding; instanceScope: AppInstanceScope }): Promise<string>;
  /** The embed labels an installation is part of (as target or consumer), with their binding; retired ones left out. */
  listEmbedLabels(installationId: string): Promise<Array<{ label: string; binding: AppHostEmbedBinding }>>;
  /** Tombstone one embed label, permanently (a revoke; idempotent). */
  retireEmbedLabel(label: string): Promise<boolean>;
}

export function createAppHostRegistry(kv: Redis | (() => Redis), opts: AppHostRegistryOpts = {}): AppHostStore {
  const redis = typeof kv === 'function' ? kv : () => kv;
  const now = opts.now ?? Date.now;

  async function commit(guards: Guard[], writes: Write[]): Promise<boolean> {
    const keys: string[] = [];
    const at = (key: string) => {
      let i = keys.indexOf(key);
      if (i < 0) { keys.push(key); i = keys.length - 1; }
      return i + 1;
    };
    const spec = {
      guards: guards.map((g) => ({ k: at(g.key), ...(g.field ? { f: g.field } : {}), v: g.expect })),
      writes: writes.map((w) => ({
        o: w.op, k: at(w.key),
        ...('field' in w ? { f: w.field } : {}),
        ...('value' in w ? { v: w.value } : {}),
      })),
    };
    return (await redis().eval(COMMIT, keys.length, ...keys, JSON.stringify(spec))) === 1;
  }

  /** Runs `step` until it commits. `step` returns undefined after a lost race. */
  async function retry<T>(what: string, step: () => Promise<T | undefined>): Promise<T> {
    for (let i = 0; i < MAX_COMMIT_ATTEMPTS; i++) {
      const out = await step();
      if (out !== undefined) return out;
      if (i > 4) await new Promise((r) => setTimeout(r, Math.random() * Math.min(i, 20)));
    }
    throw new Error(`app host registry: ${what} did not settle`);
  }

  async function readInstallation(id: string): Promise<{ raw: string; value: AppInstallation } | null> {
    const raw = await redis().get(installKey(id));
    return raw ? { raw, value: JSON.parse(raw) as AppInstallation } : null;
  }

  async function readRecords(id: string): Promise<Array<{ field: string; raw: string; value: AppHostRecord }>> {
    const all = await redis().hgetall(hostsKey(id));
    return Object.entries(all).map(([field, raw]) => ({ field, raw, value: JSON.parse(raw) as AppHostRecord }));
  }

  function reservedNameSet(): Set<string> {
    return new Set(opts.reservedNames?.() ?? []);
  }

  /** A manifest host equal to `name`, or to one of its `name`x`N` slot labels. */
  function clashesWithManifest(name: string, reserved: ReadonlySet<string>): boolean {
    if (reserved.has(name)) return true;
    for (const r of reserved) {
      if (r.startsWith(`${name}x`) && /^\d+$/.test(r.slice(name.length + 1))) return true;
    }
    return false;
  }

  /** D117 R4: `next` with a fresh seal of its execution identity (only an explicit runAs is sealed; a legacy record stays unsealed). */
  function sealed(next: AppInstallation): AppInstallation {
    if (!opts.executionSeal || (next.runAs !== 'app' && next.runAs !== 'root')) return next;
    return { ...next, executionSeal: opts.executionSeal.seal(next) };
  }
  /** Whether the stored record's seal holds (no port: nothing to check). */
  const sealHolds = (rec: AppInstallation): boolean => !opts.executionSeal || opts.executionSeal.verify(rec).ok;
  /** After a committed write: the seal's generation becomes the high-water mark (a crash before it leaves an older mark: still safe). */
  function afterSealedWrite(rec: AppInstallation): void {
    if (opts.executionSeal && rec.executionSeal) opts.executionSeal.committed(rec);
  }

  const store: AppHostStore = {
    async getInstallation(id) {
      return (await readInstallation(id))?.value ?? null;
    },

    async findInstallation(appId, scope, userId = ownerUserId()) {
      const id = await redis().get(bindKey(appId, scope, userId));
      return id ? store.getInstallation(id) : null;
    },

    async listInstallations(appId) {
      const ids = (await redis().smembers(appKey(appId))).sort();
      const out: AppInstallation[] = [];
      for (const id of ids) {
        const i = await store.getInstallation(id);
        if (i) out.push(i);
      }
      return out;
    },

    async createInstallation(input) {
      const userId = input.userId ?? ownerUserId();
      const bind = bindKey(input.appId, input.scope, userId);
      return retry('createInstallation', async () => {
        const bound = await redis().get(bind);
        if (bound && bound !== input.replaces) {
          const existing = await store.getInstallation(bound);
          if (existing) return existing;
        }
        if (input.replaces && bound !== input.replaces) {
          throw new Error(`installation ${input.replaces} no longer holds ${input.appId}`);
        }
        const at = now();
        const installation: AppInstallation = sealed({
          installationId: randomUUID(), appId: input.appId, originId: input.originId,
          scope: input.scope, userId, source: input.source, state: 'active',
          ...(input.runAs ? { runAs: input.runAs } : {}),
          createdAt: at, updatedAt: at,
        });
        const ok = await commit(
          [{ key: bind, expect: bound }],
          [
            { op: 'set', key: installKey(installation.installationId), value: JSON.stringify(installation) },
            { op: 'set', key: bind, value: installation.installationId },
            { op: 'sadd', key: appKey(input.appId), value: installation.installationId },
          ],
        );
        if (ok) afterSealedWrite(installation);
        return ok ? installation : undefined;
      });
    },

    async updateInstallation(id, patch) {
      return retry('updateInstallation', async () => {
        const cur = await readInstallation(id);
        if (!cur) throw new Error(`unknown installation ${id}`);
        const next: AppInstallation = {
          ...cur.value,
          ...(patch.originId !== undefined ? { originId: patch.originId } : {}),
          ...(patch.source ? { source: patch.source } : {}),
          updatedAt: now(),
        };
        const ok = await commit(
          [{ key: installKey(id), expect: cur.raw }],
          [{ op: 'set', key: installKey(id), value: JSON.stringify(next) }],
        );
        return ok ? next : undefined;
      });
    },

    async setTypeReview(id, on) {
      if (typeof on !== 'boolean') throw new Error('invalid type-review value');
      const cur = await readInstallation(id);
      if (!cur) return { ok: false, installation: null };
      if ((cur.value.typeReview === undefined ? false : cur.value.typeReview) === on && sealHolds(cur.value)) return { ok: true, installation: cur.value };
      const { typeReview: _old, ...rest } = cur.value;
      // D117 R4: typeReview is covered by the execution seal: the same write re-seals it.
      const next: AppInstallation = sealed({ ...rest, ...(on ? { typeReview: true } : {}), updatedAt: now() });
      const ok = await commit(
        [{ key: installKey(id), expect: cur.raw }],
        [{ op: 'set', key: installKey(id), value: JSON.stringify(next) }],
      );
      if (ok) afterSealedWrite(next);
      return ok ? { ok: true, installation: next } : { ok: false, installation: cur.value };
    },

    async setRunAs(id, runAs, expect, execution, migrated) {
      if (runAs !== 'root' && runAs !== 'app') throw new Error(`invalid runAs '${String(runAs)}'`);
      if (execution && (runAs !== 'root' || execution.runAs !== 'root' || !/^sha256:[0-9a-f]{64}$/.test(execution.digest))) {
        throw new Error('invalid execution approval');
      }
      const cur = await readInstallation(id);
      if (!cur) return { ok: false, installation: null };
      if (expect !== undefined && (cur.value.runAs ?? 'root') !== expect) return { ok: false, installation: cur.value };
      const sameExecution = (cur.value.execution?.digest ?? null) === (execution?.digest ?? null);
      // Unchanged: nothing to write, unless its seal does not hold (D117 R4: the owner's run-as is the recovery; it re-seals).
      if ((cur.value.runAs ?? 'root') === runAs && cur.value.runAs !== undefined && sameExecution && !migrated && sealHolds(cur.value)) return { ok: true, installation: cur.value };
      if (migrated && migrated.journal !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(migrated.journal)) throw new Error('invalid journal name');
      const { execution: _old, runAsMigration: _pending, runAsJournal: _journal, ...rest } = cur.value;
      const next: AppInstallation = sealed({
        ...rest, runAs, ...(execution ? { execution } : {}),
        // The flip of a run-as migration ends it and names its journal; a plain flip keeps both.
        ...(migrated ? (migrated.journal ? { runAsJournal: migrated.journal } : {})
          : { ...(_pending ? { runAsMigration: _pending } : {}), ...(_journal ? { runAsJournal: _journal } : {}) }),
        updatedAt: now(),
      });
      const ok = await commit(
        [{ key: installKey(id), expect: cur.raw }],
        [{ op: 'set', key: installKey(id), value: JSON.stringify(next) }],
      );
      if (ok) afterSealedWrite(next);
      return ok ? { ok: true, installation: next } : { ok: false, installation: (await readInstallation(id))?.value ?? null };
    },

    async rewriteExecutionSeals(next) {
      let rekeyed = 0, unverified = 0;
      let cursor = '0';
      do {
        const [nextCursor, keys] = await redis().scan(cursor, 'MATCH', installKey('*'), 'COUNT', 200);
        cursor = nextCursor;
        for (const key of keys) {
          const id = key.slice(installKey('').length);
          await retry('rewriteExecutionSeals', async () => {
            const cur = await readInstallation(id);
            if (!cur) return true;
            const r = next(cur.value);
            if (r === 'none') return true;
            if (r === 'already' || r === 'unverified') { if (r === 'already') rekeyed++; else unverified++; return true; }
            const ok = await commit([{ key: installKey(id), expect: cur.raw }],
              [{ op: 'set', key: installKey(id), value: JSON.stringify({ ...cur.value, executionSeal: r }) }]);
            if (ok) rekeyed++;
            return ok ? true : undefined;
          });
        }
      } while (cursor !== '0');
      return { rekeyed, unverified };
    },

    async sealExecution(id, expect) {
      if (!opts.executionSeal) return { ok: false, installation: null };
      const cur = await readInstallation(id);
      if (!cur) return { ok: false, installation: null };
      const v = cur.value;
      // Only exactly the identity the inventory decided on, and only an unsealed record (never re-seals a bad one).
      // An adoption writes a runAs only into a record without one, and only for a verified system installation.
      const adopt = expect.adopt === true;
      if (v.executionSeal !== undefined || (v.execution?.digest ?? null) !== expect.executionDigest
        || (adopt ? v.runAs !== undefined || v.scope !== 'system' || v.source?.kind !== 'system' : v.runAs !== expect.runAs)) {
        return { ok: false, installation: v };
      }
      const next = sealed({ ...v, ...(adopt ? { runAs: expect.runAs } : {}), updatedAt: now() });
      const ok = await commit(
        [{ key: installKey(id), expect: cur.raw }],
        [{ op: 'set', key: installKey(id), value: JSON.stringify(next) }],
      );
      if (ok) afterSealedWrite(next);
      return ok ? { ok: true, installation: next } : { ok: false, installation: (await readInstallation(id))?.value ?? null };
    },

    async setRunAsMigration(id, expect, migration) {
      if (migration && (!['root', 'app'].includes(migration.to) || !/^[0-9a-f]{64}$/.test(migration.digest)
        || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(migration.journal) || !Number.isSafeInteger(migration.startedAt))) {
        throw new Error('invalid run-as migration');
      }
      const cur = await readInstallation(id);
      if (!cur) return { ok: false, installation: null };
      if ((cur.value.runAs ?? 'root') !== expect) return { ok: false, installation: cur.value };
      if (migration && cur.value.runAsMigration) return { ok: false, installation: cur.value };
      const { runAsMigration: _pending, ...rest } = cur.value;
      const next: AppInstallation = { ...rest, ...(migration ? { runAsMigration: { ...migration } } : {}), updatedAt: now() };
      const ok = await commit(
        [{ key: installKey(id), expect: cur.raw }],
        [{ op: 'set', key: installKey(id), value: JSON.stringify(next) }],
      );
      return ok ? { ok: true, installation: next } : { ok: false, installation: (await readInstallation(id))?.value ?? null };
    },

    async setSetup(id, expect, next) {
      if (next !== null && !validSetupSummary(next)) throw new Error('invalid setup summary');
      const cur = await readInstallation(id);
      if (!cur) return { ok: false, installation: null };
      if (cur.value.state !== 'active' || !sameSetupSummary(cur.value.setup, expect)) return { ok: false, installation: cur.value };
      const { setup: _old, ...rest } = cur.value;
      const value: AppInstallation = { ...rest, ...(next ? { setup: { ...next } } : {}), updatedAt: now() };
      const ok = await commit(
        [{ key: installKey(id), expect: cur.raw }],
        [{ op: 'set', key: installKey(id), value: JSON.stringify(value) }],
      );
      return ok ? { ok: true, installation: value } : { ok: false, installation: (await readInstallation(id))?.value ?? null };
    },

    async allocate({ installation, instanceScope, isSystemApp }) {
      const id = installation.installationId;
      const field = instanceScopeKey(instanceScope);
      return retry('allocate', async () => {
        const stored = await readInstallation(id);
        if (stored && stored.value.state === 'retired') throw new Error(`installation ${id} is retired`);
        const existing = await redis().hget(hostsKey(id), field);
        if (existing) return JSON.parse(existing) as AppHostRecord;
        if (stored && stored.value.state !== 'active') throw new Error(`installation ${id} is ${stored.value.state}`);
        const current = stored?.value ?? installation;
        const reserved = reservedNameSet();

        for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
          let name: string;
          try {
            name = proposeAppHostName({
              appId: current.appId, originId: current.originId, installationId: id, isSystemApp, attempt,
            });
          } catch (err) {
            if (err instanceof RangeError) break;
            throw err;
          }
          if (!isValidHostName(name) || clashesWithManifest(name, reserved)) continue;
          if (await redis().exists(labelKey(name))) continue;
          const at = now();
          const record: AppHostRecord = {
            installationId: id, appId: current.appId, instanceScope, baseName: name, state: 'active',
            slots: [{ slot: 1, label: name, instanceId: null, assignedAt: null }], createdAt: at,
          };
          const stateGuard: Guard = { key: installKey(id), expect: stored?.raw ?? null };
          const ok = await commit(
            [stateGuard, { key: hostsKey(id), field, expect: null }, { key: labelKey(name), expect: null }],
            [
              ...(stored ? [] : [{ op: 'set', key: installKey(id), value: JSON.stringify(installation) } as Write]),
              { op: 'sadd', key: appKey(current.appId), value: id },
              { op: 'hset', key: hostsKey(id), field, value: JSON.stringify(record) },
              { op: 'set', key: labelKey(name), value: JSON.stringify({ installationId: id, scopeKey: field, slot: 1 } satisfies StoredLabel) },
            ],
          );
          if (ok) return record;
          return undefined;
        }
        throw new Error(`no free app host name for ${current.appId}`);
      });
    },

    async resolveLabel(rawLabel) {
      const label = rawLabel.trim().toLowerCase();
      if (!isValidHostName(label)) return { status: 'unknown' };
      const raw = await redis().get(labelKey(label));
      if (!raw) return { status: 'unknown' };
      const stored = JSON.parse(raw) as StoredLabel;
      if ('tombstone' in stored) return { status: 'retired', tombstone: stored.tombstone };
      if ('embed' in stored) {
        // The target's slot 1, while both installations are active; the label stays this pair's.
        const [t, c] = await Promise.all([
          readInstallation(stored.embed.targetInstallationId), readInstallation(stored.embed.consumerInstallationId),
        ]);
        if (t?.value.state !== 'active' || c?.value.state !== 'active') return { status: 'unknown' };
        const tRaw = await redis().hget(hostsKey(stored.embed.targetInstallationId), stored.scopeKey);
        if (!tRaw) return { status: 'unknown' };
        const record = JSON.parse(tRaw) as AppHostRecord;
        const slot = record.slots.find((s) => s.slot === 1);
        if (record.state !== 'active' || !slot) return { status: 'unknown' };
        return { status: 'active', record, slot, embed: { ...stored.embed } };
      }
      const recRaw = await redis().hget(hostsKey(stored.installationId), stored.scopeKey);
      if (!recRaw) return { status: 'unknown' };
      const record = JSON.parse(recRaw) as AppHostRecord;
      const slot = record.slots.find((s) => s.label === label);
      if (!slot) return { status: 'unknown' };
      return { status: record.state, record, slot } as AppHostResolution;
    },

    async reserve(id) {
      await retry('reserve', async () => {
        const cur = await readInstallation(id);
        if (!cur) throw new Error(`unknown installation ${id}`);
        if (cur.value.state === 'retired') throw new Error(`installation ${id} is retired`);
        const records = await readRecords(id);
        if (cur.value.state === 'reserved' && records.every((r) => r.value.state === 'reserved')) return true;
        const next: AppInstallation = { ...cur.value, state: 'reserved', updatedAt: now() };
        const ok = await commit(
          [{ key: installKey(id), expect: cur.raw }, ...records.map((r) => ({ key: hostsKey(id), field: r.field, expect: r.raw }))],
          [
            { op: 'set', key: installKey(id), value: JSON.stringify(next) },
            ...records.map((r): Write => ({
              op: 'hset', key: hostsKey(id), field: r.field,
              value: JSON.stringify({
                ...r.value, state: 'reserved',
                slots: r.value.slots.map((s) => ({ ...s, instanceId: null, assignedAt: null })),
              } satisfies AppHostRecord),
            })),
          ],
        );
        return ok ? true : undefined;
      });
    },

    async reactivate(input) {
      const id = input.installationId;
      return retry('reactivate', async () => {
        const cur = await readInstallation(id);
        if (!cur || cur.value.state === 'retired') throw new AppHostRestoreError('not-reserved', `installation ${id} cannot be restored`);
        if ((cur.value.originId ?? null) !== (input.originId ?? null)) {
          throw new AppHostRestoreError('origin-mismatch', `installation ${id} belongs to another originId`);
        }
        if (!sameAppSource(cur.value.source, input.source) && !input.confirmedSourceChange) {
          throw new AppHostRestoreError('source-changed', `the source of ${cur.value.appId} changed: the restore needs confirmation`);
        }
        const records = await readRecords(id);
        if (cur.value.state === 'active') return records.map((r) => r.value);
        const bind = bindKey(cur.value.appId, cur.value.scope, cur.value.userId);
        const bound = await redis().get(bind);
        if (bound && bound !== id) {
          const holder = await store.getInstallation(bound);
          if (holder?.state === 'active') {
            throw new AppHostRestoreError('bound-elsewhere', `${cur.value.appId} is held by another active installation`);
          }
        }
        const next: AppInstallation = { ...cur.value, source: input.source, state: 'active', updatedAt: now() };
        const nextRecords = records.map((r) => ({ ...r, value: { ...r.value, state: 'active' } as AppHostRecord }));
        const ok = await commit(
          [
            { key: installKey(id), expect: cur.raw }, { key: bind, expect: bound },
            ...records.map((r) => ({ key: hostsKey(id), field: r.field, expect: r.raw })),
          ],
          [
            { op: 'set', key: installKey(id), value: JSON.stringify(next) },
            { op: 'set', key: bind, value: id },
            ...nextRecords.map((r): Write => ({ op: 'hset', key: hostsKey(id), field: r.field, value: JSON.stringify(r.value) })),
          ],
        );
        return ok ? nextRecords.map((r) => r.value) : undefined;
      });
    },

    async retire(id) {
      return retry('retire', async () => {
        const cur = await readInstallation(id);
        if (!cur) throw new Error(`unknown installation ${id}`);
        const records = await readRecords(id);
        if (cur.value.state === 'retired' && records.length === 0) return [];
        const at = now();
        const tombstones = records.flatMap((r) => r.value.slots.map((s): AppHostLabelTombstone => ({
          label: s.label, installationId: id, appId: cur.value.appId, retiredAt: at,
        })));
        // D104: every embed label this installation is part of, as target or consumer, goes with it.
        const embeds = await store.listEmbedLabels(id);
        for (const e of embeds) {
          tombstones.push({ label: e.label, installationId: e.binding.targetInstallationId, appId: e.binding.targetAppId, retiredAt: at });
        }
        const bind = bindKey(cur.value.appId, cur.value.scope, cur.value.userId);
        const bound = await redis().get(bind);
        const next: AppInstallation = { ...cur.value, state: 'retired', updatedAt: at };
        const ok = await commit(
          [
            { key: installKey(id), expect: cur.raw }, { key: bind, expect: bound },
            ...records.map((r) => ({ key: hostsKey(id), field: r.field, expect: r.raw })),
          ],
          [
            { op: 'set', key: installKey(id), value: JSON.stringify(next) },
            ...(bound === id ? [{ op: 'del', key: bind } as Write] : []),
            ...tombstones.map((t): Write => ({ op: 'set', key: labelKey(t.label), value: JSON.stringify({ tombstone: t } satisfies StoredLabel) })),
            ...embeds.map((e): Write => ({ op: 'del', key: embedKey(e.binding.targetInstallationId, e.binding.consumerInstallationId) })),
            { op: 'del', key: hostsKey(id) },
          ],
        );
        return ok ? tombstones : undefined;
      });
    },

    async assignSlot(id, instanceScope, instanceId) {
      const field = instanceScopeKey(instanceScope);
      return retry('assignSlot', async () => {
        const raw = await redis().hget(hostsKey(id), field);
        if (!raw) throw new Error(`installation ${id} has no hosts in scope ${field}`);
        const record = JSON.parse(raw) as AppHostRecord;
        if (record.state !== 'active') throw new Error(`installation ${id} is ${record.state}`);
        const held = record.slots.find((s) => s.instanceId === instanceId);
        if (held) return held;

        const bySlot = new Map(record.slots.map((s) => [s.slot, s]));
        const reserved = reservedNameSet();
        for (let n = 1; n <= MAX_APP_HOST_SLOT; n++) {
          const have = bySlot.get(n);
          if (have && have.instanceId !== null) continue;
          const label = have?.label ?? appHostNameForSlot(record.baseName, n);
          // A label outside this record belongs to someone else, or is retired.
          if (!have && (reserved.has(label) || await redis().exists(labelKey(label)))) continue;
          const slot: AppHostSlotAssignment = { slot: n, label, instanceId, assignedAt: now() };
          const slots = [...record.slots.filter((s) => s.slot !== n), slot].sort((a, b) => a.slot - b.slot);
          const ok = await commit(
            [
              { key: hostsKey(id), field, expect: raw },
              ...(have ? [] : [{ key: labelKey(label), expect: null } as Guard]),
            ],
            [
              { op: 'hset', key: hostsKey(id), field, value: JSON.stringify({ ...record, slots } satisfies AppHostRecord) },
              ...(have ? [] : [{
                op: 'set', key: labelKey(label),
                value: JSON.stringify({ installationId: id, scopeKey: field, slot: n } satisfies StoredLabel),
              } as Write]),
            ],
          );
          return ok ? slot : undefined;
        }
        throw new Error(`no free app host slot for ${record.appId}`);
      });
    },

    async releaseSlot(id, instanceScope, instanceId) {
      const field = instanceScopeKey(instanceScope);
      await retry('releaseSlot', async () => {
        const raw = await redis().hget(hostsKey(id), field);
        if (!raw) return true;
        const record = JSON.parse(raw) as AppHostRecord;
        if (!record.slots.some((s) => s.instanceId === instanceId)) return true;
        const slots = record.slots.map((s) => (s.instanceId === instanceId ? { ...s, instanceId: null, assignedAt: null } : s));
        const ok = await commit(
          [{ key: hostsKey(id), field, expect: raw }],
          [{ op: 'hset', key: hostsKey(id), field, value: JSON.stringify({ ...record, slots } satisfies AppHostRecord) }],
        );
        return ok ? true : undefined;
      });
    },

    async listForApp(appId) {
      const ids = (await redis().smembers(appKey(appId))).sort();
      const out: AppHostRecord[] = [];
      for (const id of ids) out.push(...(await readRecords(id)).map((r) => r.value));
      return out;
    },

    async getKnownManifestHosts() {
      const r = redis();
      if (!(await r.exists(MANIFEST_HOSTS_KEY))) return null;
      return new Set((await r.smembers(MANIFEST_HOSTS_KEY)).filter((c) => c !== ''));
    },

    async addKnownManifestHosts(claims) {
      // The empty member marks "recorded" for an install with no manifest hosts.
      await redis().sadd(MANIFEST_HOSTS_KEY, '', ...claims);
    },

    async mintEmbedLabel({ binding, instanceScope }) {
      const { targetInstallationId: tid, consumerInstallationId: cid } = binding;
      if (tid === cid) throw new Error('an installation does not embed itself');
      const field = instanceScopeKey(instanceScope);
      return retry('mintEmbedLabel', async () => {
        const pair = embedKey(tid, cid);
        const [t, c] = await Promise.all([readInstallation(tid), readInstallation(cid)]);
        if (t?.value.state !== 'active' || t.value.appId !== binding.targetAppId) throw new Error(`target installation ${tid} is not active`);
        if (c?.value.state !== 'active' || c.value.appId !== binding.consumerAppId) throw new Error(`consumer installation ${cid} is not active`);
        const have = await redis().get(pair);
        if (have) {
          const raw = await redis().get(labelKey(have));
          if (raw && !('tombstone' in (JSON.parse(raw) as StoredLabel))) return have;
        }
        const tRaw = await redis().hget(hostsKey(tid), field);
        if (!tRaw || (JSON.parse(tRaw) as AppHostRecord).state !== 'active') throw new Error(`target installation ${tid} has no active host in ${field}`);
        const reserved = reservedNameSet();
        for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt++) {
          const name = proposeEmbedHostName(tid, cid, (opts.embedSalt ?? randomUUID)());
          if (!isValidHostName(name) || clashesWithManifest(name, reserved)) continue;
          if (await redis().exists(labelKey(name))) continue;
          const ok = await commit(
            [
              { key: pair, expect: have ?? null }, { key: labelKey(name), expect: null },
              { key: installKey(tid), expect: t.raw }, { key: installKey(cid), expect: c.raw },
            ],
            [
              { op: 'set', key: pair, value: name },
              { op: 'set', key: labelKey(name), value: JSON.stringify({ embed: { ...binding }, scopeKey: field } satisfies StoredLabel) },
              { op: 'sadd', key: embedsKey(tid), value: name },
              { op: 'sadd', key: embedsKey(cid), value: name },
            ],
          );
          return ok ? name : undefined;
        }
        throw new Error('no free embed label');
      });
    },

    async listEmbedLabels(id) {
      const out: Array<{ label: string; binding: AppHostEmbedBinding }> = [];
      for (const label of (await redis().smembers(embedsKey(id))).sort()) {
        const raw = await redis().get(labelKey(label));
        if (!raw) continue;
        const stored = JSON.parse(raw) as StoredLabel;
        if ('embed' in stored) out.push({ label, binding: { ...stored.embed } });
      }
      return out;
    },

    async retireEmbedLabel(rawLabel) {
      const label = rawLabel.trim().toLowerCase();
      return retry('retireEmbedLabel', async () => {
        const raw = await redis().get(labelKey(label));
        if (!raw) return false;
        const stored = JSON.parse(raw) as StoredLabel;
        if (!('embed' in stored)) return false;
        const b = stored.embed;
        const pair = embedKey(b.targetInstallationId, b.consumerInstallationId);
        const tomb: AppHostLabelTombstone = { label, installationId: b.targetInstallationId, appId: b.targetAppId, retiredAt: now() };
        const ok = await commit(
          [{ key: labelKey(label), expect: raw }],
          [
            { op: 'set', key: labelKey(label), value: JSON.stringify({ tombstone: tomb } satisfies StoredLabel) },
            ...((await redis().get(pair)) === label ? [{ op: 'del', key: pair } as Write] : []),
          ],
        );
        return ok ? true : undefined;
      });
    },
  };
  return store;
}
