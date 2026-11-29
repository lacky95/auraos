/**
 * The access mode: the one place it is read (D36). Plain `.mjs` with only
 * node builtins, so the Astro middleware, lib/access and the shell's `.mjs`
 * servers all ask the same function.
 *
 *   off       no access report: the observer, surface events and the
 *             internal service label are all off.
 *   report    every decision is counted in the access report; nothing is
 *             refused because of it. A would-deny row is marked `wouldEnforce`.
 *   enforce   (default for new installations, Q-P8-3) the central middleware
 *             (lib/access/enforce.ts) and the surface gate (access-bridge.mjs
 *             `surfaceGate`) refuse what the manifest denies, and the report
 *             keeps counting.
 *
 * Where it comes from (as the system mode, D60):
 *   AURA_ACCESS_ENFORCE on the container   wins (compose / .env on the host)
 *   /data/aura/access-enforce              the installation's setting, written
 *                                          once at first boot by
 *                                          `migrateAccessModeFile()`: `enforce`
 *                                          on a new installation, `report` on
 *                                          one that ran before (its old default),
 *                                          so an upgrade keeps its mode
 *   neither                                what that boot step would write:
 *                                          `report` if the data volume already
 *                                          holds KV state, else `enforce`
 *
 * In every mode the middleware applies a rule's `guard`: the check its route
 * made itself before Phase 3 (D36), so no mode opens what a route refused.
 *
 * App Host gateway calls (`/_aura/os/*`) are enforced in every mode: that is
 * the Phase 2 boundary, not this switch. An unknown env value counts as the
 * default (`enforce`) and is logged once, so a typo never silently turns
 * reporting or enforcement off. The env is read on every call (tests change it); the
 * file once per process, like every restart-to-apply switch.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const ACCESS_MODES = Object.freeze(['off', 'report', 'enforce']);
/** A new installation's mode (Q-P8-3, owner 2026-11-29). */
export const DEFAULT_ACCESS_MODE = 'enforce';
/** The mode of an installation that ran before the switch file existed: its old default, kept. */
export const LEGACY_ACCESS_MODE = 'report';
export const ACCESS_MODE_ENV = 'AURA_ACCESS_ENFORCE';
/** The switch file, relative to the data dir (security options registry `access-enforce`). */
export const ACCESS_MODE_FILE = 'aura/access-enforce';

const dataDir = () => process.env['AURA_DATA_DIR'] ?? '/data';
export const accessModeFile = () => join(dataDir(), ACCESS_MODE_FILE);

/** The mode a raw value names: unset or empty is the default, anything else unknown is null. */
export function parseAccessMode(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === '') return DEFAULT_ACCESS_MODE;
  return ACCESS_MODES.includes(v) ? v : null;
}

/**
 * Whether the data volume already holds an installation's KV state (the
 * embedded Valkey's RDB or AOF under /data/kv). Unreadable counts as yes: an
 * unclear case keeps the old behaviour.
 */
function hasKvState(dir) {
  try {
    return readdirSync(join(dir, 'kv')).some((n) => n === 'appendonlydir' || /\.(rdb|aof)$/.test(n));
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

/** The mode an installation without the file has: what `migrateAccessModeFile()` writes. */
const inferredMode = () => (hasKvState(dataDir()) ? LEGACY_ACCESS_MODE : DEFAULT_ACCESS_MODE);

// Only a found value is cached (per file path): until the boot step wrote the file, every call looks again.
let fileCache = null;
function fileMode() {
  const file = accessModeFile();
  if (fileCache && fileCache.file === file) return fileCache.mode;
  let mode = null;
  try {
    const v = readFileSync(file, 'utf8').trim().toLowerCase();
    if (ACCESS_MODES.includes(v)) mode = v;
  } catch { /* none */ }
  if (mode) fileCache = { file, mode };
  return mode;
}

/** Tests and the boot step: forget the cached switch file. */
export function resetAccessModeCache() { fileCache = null; }

let warned = false;

/** The access mode of this process. */
export function accessMode() {
  const raw = String(process.env[ACCESS_MODE_ENV] ?? '').trim();
  if (raw !== '') {
    const mode = parseAccessMode(raw);
    if (mode) return mode;
    if (!warned) {
      warned = true;
      console.warn(`[access] ${ACCESS_MODE_ENV} is not one of ${ACCESS_MODES.join('|')}; using ${DEFAULT_ACCESS_MODE}`);
    }
    return DEFAULT_ACCESS_MODE;
  }
  return fileMode() ?? inferredMode();
}

/**
 * The first-boot step (Q-P8-3): an installation without a valid switch file
 * gets one, so the mode never changes by itself later. `enforce` for a new
 * installation (no KV state yet: this runs before the embedded Valkey starts),
 * `report` for one that ran before (its old default). Never touches a valid
 * file, and writes nothing while AURA_ACCESS_ENFORCE decides. Sync and
 * idempotent; called from the boot's `early` step (lib/bootHooks.ts), which
 * audits it (`access-mode.migrated`). A failed write is logged; this process
 * still uses the decided mode.
 */
export function migrateAccessModeFile() {
  if (String(process.env[ACCESS_MODE_ENV] ?? '').trim() !== '') return null;
  const file = accessModeFile();
  let reason = 'no-file';
  try {
    const v = readFileSync(file, 'utf8').trim().toLowerCase();
    if (ACCESS_MODES.includes(v)) return null;
    reason = 'invalid-file';
  } catch (err) {
    if (err?.code !== 'ENOENT') return null;
  }
  const installation = hasKvState(dataDir()) ? 'existing' : 'new';
  const mode = installation === 'existing' ? LEGACY_ACCESS_MODE : DEFAULT_ACCESS_MODE;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${mode}\n`, 'utf8');
    console.log(`[access] ${file}: wrote ${mode} (${installation} installation, ${reason})`);
  } catch (err) {
    console.warn(`[access] could not write ${file} (${err?.message}); this process uses ${mode}`);
  }
  fileCache = { file, mode };
  return { mode, reason, installation };
}

/**
 * I.2 (D82): whether member accounts may sign in and act. Only in `enforce`:
 * in `report` and `off` the manifest refuses nothing, and routes that trust
 * any verified user as the owner's desktop would treat a member as the owner.
 * So a member's login, session and App Host sign-in count only here, and
 * `aura admin user add` refuses elsewhere. The owner is never affected.
 */
export function membersAllowed() {
  return accessMode() === 'enforce';
}

/**
 * Whether a report row marks a decision `enforce` would act on: in `report`,
 * any outcome but `allow`, unless the request was already refused by an
 * enforcement that runs in every mode (an App Host gateway call).
 */
export function wouldEnforce(mode, decision, enforcedAlready = false) {
  return mode === 'report' && decision !== 'allow' && !enforcedAlready;
}
