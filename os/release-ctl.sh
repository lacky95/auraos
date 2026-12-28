#!/bin/sh
# Host recovery for the Normal layout (Phase 6 L, D2): runs WITHOUT a working
# shell, from any kept shell image, with only the data volume and the Docker
# socket:
#
#   docker run --rm --security-opt label=disable -v aura-<scope>-app-data:/data -v /var/run/docker.sock:/var/run/docker.sock \
#     aura-shell:<any kept tag> /os/release-ctl.sh <command>
#   (label=disable: TEMPORARY ALPHA COMPATIBILITY (owner-approved E1/E2/E3, 2026-12-07), E3: binds the Docker socket,
#   so host root by design, SELinux-unconfined (spc_t). Replacement and retirement criteria: /docs/alpha/security-model
#   "Temporary SELinux label exceptions (E1-E3)"; ADR RUNTIME-HOST-SECURITY-EXTENSIBILITY.md section 8.)
#
#   status                     the pointer, the releases on disk, the activation lock
#   rollback [--force-insecure]  switch back to the previous release, then restart the shell
#   use <id> [--force-insecure]  switch to a kept, complete release, then restart the shell
#   retry                      clear the crash-loop guard's hold of the current release (release-entry.sh,
#                              after writes were accepted) and restart the shell on it: the owner's choice
#   env [<id>]                 (re)write aura/release/compose.env for a release (default: current)
#   env --redeclare --confirm redeclare [--orphan-runtime --confirm-orphan <previous systemId>]
#                              a COPY of an installation, after `aura system reidentify`: AURA_SYSTEM_ID,
#                              AURA_SCOPE, COMPOSE_PROJECT_NAME and AURA_APP_DATA_VOLUME re-derived from this
#                              volume's aura/system.json (AURA_APP_DATA_VOLUME=<this /data volume> required).
#                              Refused (exit 3, nothing written) on the original: while any container (any
#                              state), volume or network labelled with the previously declared systemId exists,
#                              or a container of another (or no) installation uses this volume; on an invalid
#                              system.json; on a data volume labelled for another systemId; on a started deployment
#                              that declares no systemId (pre-D121: migrate-d121). --orphan-runtime with the
#                              previous systemId (none declared: the volume name) typed again leaves those
#                              resources behind (they are listed). Takes the activation lock; a change between its
#                              checks and the write is caught by the kernel's identity check and runtime guard.
#   up                         start the shell of the current release (compose up of its own
#                              docker-compose.release.yml with compose.env, plus the install's
#                              aura/release/compose.infra.yml when install.sh --config wrote one, and
#                              docker-compose.no-proot.yml when PRoot is off on this host, D117.7)
#   inventory [<id>] [-o json] D121 D-4 stage 1, read-only: the runtime ownership inventory
#                              (what `aura runtime adopt --legacy` would claim, with its evidence;
#                              the ambiguous resources nothing references; the GC dry run) from
#                              release <id>'s own CLI (default: the current one). /data may be
#                              mounted read-only (`-v <volume>:/data:ro`); Docker is only read.
#   migrate-d121 <id> <cmd> …  D121 O11, the D-4 switch job from release <id>'s own tooling
#                              (os/release/migrate-d121.mjs): plan --inventory F --release <id> |
#                              run --id J --plan-digest P | status | report --id J | rollback --id J |
#                              finalize --id J. A rollback loses every change made since the
#                              switch and names the apps it does not start again. Run it detached
#                              (docker run -d), /data = the LEGACY volume.
#                              A Developer-layout installation (no compose.env): also mount its checkout
#                              at its HOST path (`-v <dir>:<dir>`; the job reads it from the shell's labels).
#   keys                       the trust set: the current release's os/release-keys/ and the operator's
#                              aura/release/trusted-keys/ (key ids, revoked ids, files that do not parse)
#   trust-key <file.pub|-> [--reason=TEXT]   trust an Ed25519 release key (D64 release-trusted-keys; `-` reads
#                              stdin, `docker run -i`); a revoked key is refused
#   revoke-key <keyId|fingerprint> [--reason=TEXT]   revoke a key (revoked.txt); never trusted again
#                              Both append a line to aura/release/keys.log (operator: $AURA_OPERATOR, else
#                              $SUDO_USER/$USER, else "host"); the shell audits every key-set change
#                              (release.trusted-keys, release.keys-changed) at its next boot, build,
#                              activation or status read, also a change made by hand. (rollback/use above
#                              switch the release, and with it os/release-keys: audited at that boot.)
#
# A switch takes the one activation lock (os/release/lock.mjs: refused while a
# build or activation runs), rewrites pointer.json durably (current ↔ previous),
# writes compose.env (the release's images) and then restarts the shell:
# `docker restart` when its image is unchanged, else a recreate from the
# release's own compose file. It never restores data (that is the owner's
# decision, stream U). A rollback away from a signed security update is
# refused without --force-insecure (5b owner answer 1: a rollback never
# silently reintroduces a resolved vulnerability).
#
# The node part runs from the image's own copies of the dependency-free
# release modules (/os/release/{layout,lock,durable}.mjs), never from a
# release tree.
set -eu
[ $# -ge 1 ] || { sed -n '2,56p' "$0" | sed 's/^# \{0,1\}//'; exit 64; }
# /workspace becomes release $1 (as release-entry.sh does) so the release's absolute paths resolve.
link_release() {
  REL="$DATA/releases/$1"
  if [ "$(readlink /workspace 2>/dev/null || true)" != "$REL" ]; then
    if [ -L /workspace ]; then rm -f /workspace; elif [ -d /workspace ]; then rmdir /workspace; fi
    ln -s "$REL" /workspace
  fi
}
DATA=${AURA_DATA_DIR:-/data}
if [ "$1" = migrate-d121 ]; then
  shift
  ID=${1:-}; [ $# -ge 1 ] && shift
  case "$ID" in ''|-*|*/*|.*) echo "release-ctl: migrate-d121: name the target release id first" >&2; exit 64 ;; esac
  [ -f "$DATA/releases/$ID/os/release/migrate-d121.mjs" ] || { echo "release-ctl: migrate-d121: release $ID has no D121 switch tooling" >&2; exit 1; }
  link_release "$ID"
  CMD=${1:-status}; [ $# -ge 1 ] && shift
  exec node /workspace/os/release/migrate-d121.mjs "$CMD" --data "$DATA" "$@"
fi
if [ "$1" = inventory ]; then
  # Read-only: no lock, no pointer write. /workspace becomes the release (as release-entry.sh does)
  # so the release's absolute paths resolve; the throwaway container's own filesystem only.
  shift
  ID=
  case "${1:-}" in ''|-*) ;; *) ID=$1; shift ;; esac
  [ -n "$ID" ] || ID=$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).current||""))}catch{}' "$DATA/aura/release/pointer.json")
  case "$ID" in ''|*/*|.*) echo "release-ctl: inventory: no release id (none current; name one)" >&2; exit 64 ;; esac
  REL="$DATA/releases/$ID"
  [ -f "$REL/packages/aura-cli/dist/aura.cjs" ] || { echo "release-ctl: inventory: release $ID has no CLI build ($REL)" >&2; exit 1; }
  link_release "$ID"
  exec node /workspace/packages/aura-cli/dist/aura.cjs runtime adopt --legacy --preview --offline --data "$DATA" "$@"
fi
exec node --input-type=module - "$@" <<'NODE'
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { COMPLETE_MARKER, RELEASE_RECORD, assertReleaseId, layout, newJobId } from '/os/release/layout.mjs';
import { LockError, acquireLock, lockStatus } from '/os/release/lock.mjs';
import { writeFileDurable } from '/os/release/durable.mjs';
import { activationSecurity, revokeKey, trustKey, trustState, writePointer } from '/os/release/activate.mjs';

const DATA = process.env.AURA_DATA_DIR ?? '/data';
const L = layout(DATA);
const COMPOSE_ENV = join(DATA, 'aura', 'release', 'compose.env');
/** The install's runtime override (install.sh --config: network.dns), on the data volume so every up/recreate keeps it. */
const COMPOSE_INFRA = join(DATA, 'aura', 'release', 'compose.infra.yml');
/** D117.7: in a release tree from D117.7 on; added to the compose files when PRoot is off on this host. */
const NO_PROOT_FILE = 'docker-compose.no-proot.yml';
const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--') && !a.includes('=')));
const values = Object.fromEntries(rest.filter((a) => a.startsWith('--') && a.includes('=')).map((a) => [a.slice(2, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
const args = rest.filter((a) => !a.startsWith('--'));

/** A refusal while a lock is held is thrown (`dieThrows`) and reported after the lock is released: process.exit skips `finally`. */
class Refusal extends Error { constructor(code, msg) { super(msg); this.exitCode = code; } }
let dieThrows = false;
const die = (code, msg) => {
  if (dieThrows) throw new Refusal(code, msg);
  console.error(`release-ctl: ${msg}`); process.exit(code);
};
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const record = (id) => readJson(join(L.release(id), RELEASE_RECORD));
const complete = (id) => existsSync(join(L.release(id), COMPLETE_MARKER)) && record(id) !== null;
const docker = (a, opts = {}) => spawnSync('docker', a, { encoding: 'utf8', ...opts });

function releases() {
  if (!existsSync(L.releases)) return [];
  return readdirSync(L.releases).filter((n) => !n.startsWith('.')).sort().map((id) => ({ id, complete: complete(id), record: record(id) }));
}

/** compose.env: the project, the data volume, the release's images (the Normal layout reads nothing else). */
function readEnvFile() {
  const out = {};
  try {
    for (const l of readFileSync(COMPOSE_ENV, 'utf8').split('\n')) {
      const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(l);
      if (m) out[m[1]] = m[2];
    }
  } catch { /* none yet */ }
  return out;
}

/** The data volume this container got at /data (so recovery needs no other input). */
function ownDataVolume() {
  const r = docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}', hostname()]);
  return r.status === 0 ? r.stdout.trim() || null : null;
}

// ── D121 O3: the installation's identity and its scoped names ───────────────────
// The systemId is system.json's (authoritative; install.sh writes it before anything exists); a declared
// AURA_SYSTEM_ID (env or compose.env) that differs fails closed. The scope is OQ-3's derivation (the same rule and
// vectors as core runtimes/container/ownership.ts deriveScope; this script runs before any package, so it has its
// own copy). Names: project aura-<scope>, network aura-<scope>-net, shell aura-<scope>-shell.
const SYSTEM_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const scopeOf = (id) => createHash('sha256').update(`aura-scope/1:${id}`).digest('hex').slice(0, 8);
function identity(prev = readEnvFile()) {
  const persisted = readJson(join(DATA, 'aura', 'system.json'))?.systemId ?? null;
  const declared = process.env.AURA_SYSTEM_ID || prev.AURA_SYSTEM_ID || null;
  if (persisted !== null && !SYSTEM_ID_RE.test(persisted)) die(3, 'aura/system.json is not a valid system identity (fail closed)');
  if (declared !== null && !SYSTEM_ID_RE.test(declared)) die(3, 'the declared AURA_SYSTEM_ID is not a canonical systemId (fail closed)');
  if (persisted && declared && persisted !== declared) die(3, `the deployment declares systemId ${declared} but aura/system.json holds ${persisted} (D121 D-9, fail closed)`);
  const systemId = persisted ?? declared;
  if (!systemId) return null; // a pre-D121 installation (no identity declared yet): legacy names until the D121 migration
  return { systemId, scope: scopeOf(systemId) };
}
/** Labels of an installation-owned resource (D-11). */
const ownLabels = (id, kind, logical) => ['--label', `aura.system-id=${id.systemId}`, '--label', 'aura.managed-by=auraos',
  '--label', `aura.kind=${kind}`, '--label', `aura.logical=${logical}`, '--label', 'aura.contract=1'];
/**
 * The master of this installation, by its ownership labels (exactly one; the same rule as core
 * runtimes/container/master.ts resolveMasterTarget, which this dependency-free script cannot import): its container
 * id, or null when none exists (an up creates it). Two fail closed (D-7). Pre-D121 (no identity): the legacy name.
 */
function shellRef(id) {
  if (!id) return 'aura-shell';
  const r = docker(['ps', '-aq', '--no-trunc', '--filter', `label=aura.system-id=${id.systemId}`, '--filter', 'label=aura.managed-by=auraos', '--filter', 'label=aura.kind=shell']);
  if (r.status !== 0) die(1, 'cannot list this installation\'s shell (docker ps)');
  const ids = r.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
  if (ids.length > 1) die(3, `runtime-duplicate-identity: ${ids.length} shells carry systemId ${id.systemId}: reidentify the copy (aura system reidentify)`);
  return ids[0] ?? null;
}

/** D117.6: an IPv4 address to publish the shell's port on (127.0.0.1 this host only, 0.0.0.0 all interfaces). */
const validBind = (v) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(v) && v.split('.').every((o) => Number(o) <= 255);

/**
 * D117.6 (RQ4) and D117.7 (RQ3), the deployment decisions in compose.env: an
 * explicit value (install.sh: its --bind/--proot or question; the operator)
 * wins, then the recorded one. An install from before D117.6 (a compose.env
 * without them) gets exactly what it ran with, all interfaces and PRoot on,
 * recorded as its explicit decision (owner: existing installs keep their
 * binding, shown as such). A fresh install that names no binding is refused,
 * an invalid value too: never a fallback to all interfaces.
 */
function deploymentDecisions(prev) {
  const existing = Boolean(prev.AURA_RELEASE);
  const bind = process.env.AURA_BIND || prev.AURA_BIND || (existing ? '0.0.0.0' : '');
  if (!bind) die(1, 'no port binding chosen for this install: install.sh --bind <address> (or AURA_BIND=<address>)');
  if (!validBind(bind)) die(1, `refusing the port binding ${JSON.stringify(bind)}: an IPv4 address (127.0.0.1 this host only, 0.0.0.0 all interfaces)`);
  const proot = process.env.AURA_PROOT_HOST || prev.AURA_PROOT_HOST || (existing ? 'true' : 'false');
  if (proot !== 'true' && proot !== 'false') die(1, `refusing AURA_PROOT_HOST=${JSON.stringify(proot)}: true or false`);
  if (existing && !prev.AURA_BIND) console.log(`release-ctl: recorded this install's port binding: ${bind === '0.0.0.0' ? 'all interfaces' : bind} (D117.6)`);
  if (existing && !prev.AURA_PROOT_HOST) console.log(`release-ctl: recorded this install's PRoot setting: ${proot === 'true' ? 'on (weakened: the shell runs with SYS_PTRACE and seccomp unconfined)' : 'off'} (D117.7)`);
  return { AURA_BIND: bind, AURA_PROOT_HOST: proot };
}

function writeEnv(id) {
  const rec = record(id);
  if (!rec?.images?.shell || !rec?.images?.base) die(1, `release ${id} names no images (release.json images)`);
  const prev = readEnvFile();
  const ident = identity(prev);
  const own = ownDataVolume();
  const volume = process.env.AURA_APP_DATA_VOLUME ?? prev.AURA_APP_DATA_VOLUME ?? own;
  if (!volume) die(1, 'cannot tell the data volume: set AURA_APP_DATA_VOLUME=aura-<scope>-app-data');
  // R-4 (3.4): the declared data volume is the one this container holds at /data, when both are known (a copy
  // never runs on a declaration that names another installation's volume).
  if (own && volume !== own) die(3, `the deployment declares the data volume ${volume} but this container's /data is ${own} (fail closed)`);
  const project = ident ? `aura-${ident.scope}` : (process.env.COMPOSE_PROJECT_NAME ?? prev.COMPOSE_PROJECT_NAME ?? volume.replace(/_aura-app-data$/, ''));
  if (ident && (process.env.COMPOSE_PROJECT_NAME ?? project) !== project) die(3, `COMPOSE_PROJECT_NAME must be ${project} for systemId ${ident.systemId} (D121 O3)`);
  const env = {
    ...prev,
    ...(ident ? { AURA_SYSTEM_ID: ident.systemId, AURA_SCOPE: ident.scope } : {}),
    COMPOSE_PROJECT_NAME: project,
    AURA_APP_DATA_VOLUME: volume,
    AURA_SHELL_IMAGE: rec.images.shell,
    AURA_BASE_IMAGE: rec.images.base,
    AURA_RELEASE: id,
    ...deploymentDecisions(prev),
  };
  for (const [k, v] of Object.entries(env)) if (!/^[A-Za-z0-9_.:@\/+-]*$/.test(String(v))) die(1, `refusing a compose.env value for ${k}`);
  writeFileDurable(COMPOSE_ENV, Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o644 });
  return env;
}

// ── R-4: redeclare a copy's deployment after `aura system reidentify` ───────────
// The one writer of compose.env re-derives the identity lines from system.json; reidentify stays data-only. The
// mismatch it leaves (identity() above, kernel D-9) is what protects a mistaken reidentify of the ORIGINAL, so the
// redeclare refuses wherever the original may still exist: any resource labelled with the previously declared
// systemId (containers of any state, volumes, networks), or a container labelled for another installation that uses
// this data volume. `--orphan-runtime` with the previous systemId typed again leaves them behind (listed).
const SELF = hostname();
/** This container's own line in a `docker ps` listing: only when the hostname is a container id (docker run's default). */
const isSelf = (line) => /^[0-9a-f]{12,64}$/.test(SELF) && line.startsWith(SELF.slice(0, 12));
/** `docker <a>` lines, or a fail-closed refusal: a resource list that cannot be read never counts as empty. */
function dockerLines(a, what) {
  const r = docker(a);
  if (r.status !== 0) die(1, `cannot list ${what} (docker ${a[0]} ${a[1]}; is the daemon reachable?): nothing was written`);
  return r.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
}
/** Containers (any state), volumes and networks labelled aura.system-id=<id>, as printable lines. */
function labelledResources(id) {
  const f = ['--filter', `label=aura.system-id=${id}`];
  return [
    ...dockerLines(['ps', '-a', ...f, '--format', '{{.ID}} {{.Names}} {{.State}}'], 'containers').filter((l) => !isSelf(l)).map((l) => `container ${l}`),
    ...dockerLines(['volume', 'ls', ...f, '--format', '{{.Name}}'], 'volumes').map((l) => `volume ${l}`),
    ...dockerLines(['network', 'ls', ...f, '--format', '{{.Name}}'], 'networks').map((l) => `network ${l}`),
  ];
}
function redeclare() {
  const known = new Set(['--redeclare', '--confirm', '--orphan-runtime', '--confirm-orphan']);
  const opt = {};
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(0, eq) : a;
    if (!known.has(key)) die(64, `env --redeclare: unknown argument ${a} (env --redeclare --confirm redeclare [--orphan-runtime --confirm-orphan <previous systemId>])`);
    if (key === '--confirm' || key === '--confirm-orphan') {
      const v = eq > 0 ? a.slice(eq + 1) : rest[++i];
      if (!v) die(64, `env --redeclare: ${key} needs a value`);
      opt[key] = v;
    } else opt[key] = true;
  }
  if (opt['--confirm'] !== 'redeclare') die(64, 'env --redeclare needs the typed confirmation: --confirm redeclare');
  // The activation lock: no switch rewrites compose.env between this read and the write.
  const jobId = newJobId();
  let lock;
  try { lock = acquireLock(L.lock, { jobId, by: 'release-ctl.redeclare', autoHeartbeat: false }); }
  catch (e) { if (e instanceof LockError) die(2, e.message); throw e; }
  let refusal = null;
  dieThrows = true;
  try { redeclareLocked(opt); }
  catch (e) { if (e instanceof Refusal) refusal = e; else throw e; }
  finally { dieThrows = false; lock.release(); }
  if (refusal) die(refusal.exitCode, refusal.message);
}
function redeclareLocked(opt) {
  const sys = readJson(join(DATA, 'aura', 'system.json'));
  const next = sys?.systemId;
  if (typeof next !== 'string' || !SYSTEM_ID_RE.test(next)) die(3, 'aura/system.json is missing or not a valid system identity: nothing was written');
  const prev = readEnvFile();
  const before = prev.AURA_SYSTEM_ID || null;
  if (before !== null && !SYSTEM_ID_RE.test(before)) die(3, 'compose.env declares an AURA_SYSTEM_ID that is not a canonical systemId: nothing was written');
  // A started deployment that declares no identity is pre-D121: its identity, names and legacy volumes move with the
  // D121 migration (which claims them), never by a redeclare.
  if (before === null && prev.AURA_RELEASE) die(3, 'compose.env declares no AURA_SYSTEM_ID but names a release: a pre-D121 installation moves with the D121 migration (release-ctl.sh migrate-d121 <id> plan ...), never a redeclare (nothing was written)');
  if (process.env.AURA_SYSTEM_ID && process.env.AURA_SYSTEM_ID !== next) die(3, `AURA_SYSTEM_ID=${process.env.AURA_SYSTEM_ID} in the environment disagrees with aura/system.json (${next}): nothing was written`);
  const scope = scopeOf(next);
  if (before === next) {
    console.log(`release-ctl: env --redeclare: compose.env already declares systemId ${next} (scope ${scope}); nothing to do${prev.AURA_SCOPE === scope && prev.COMPOSE_PROJECT_NAME === `aura-${scope}` ? '' : ' (release-ctl.sh env rewrites its derived lines)'}`);
    return;
  }
  const volume = process.env.AURA_APP_DATA_VOLUME;
  if (!volume) die(3, 'env --redeclare needs AURA_APP_DATA_VOLUME=<the volume at /data> (named explicitly): nothing was written');
  const own = ownDataVolume();
  if (!own) die(3, 'cannot tell which volume this container holds at /data (docker inspect of this container): nothing was written');
  if (volume !== own) die(3, `AURA_APP_DATA_VOLUME=${volume} is not the volume that holds this system.json (/data is ${own}): nothing was written`);
  const lab = docker(['volume', 'inspect', '-f', '{{index .Labels "aura.system-id"}}', own]);
  if (lab.status !== 0) die(1, `cannot read the labels of ${own} (docker volume inspect; is the daemon reachable?): nothing was written`);
  const holder = lab.stdout.trim();
  if (holder && holder !== '<no value>' && holder !== next) die(3, `the data volume ${own} is labelled aura.system-id=${holder}, not ${next}: a copy never runs on another installation's volume (nothing was written)`);
  // Containers of ANY kind (shell, instance, sidecar, helper), stopped included, that use this volume, but this one.
  const users = dockerLines(['ps', '-a', '--filter', `volume=${own}`, '--format', '{{.ID}} {{.Names}} {{.State}} {{.Label "aura.system-id"}}'], 'the containers using the data volume')
    .filter((l) => !isSelf(l));
  const sidOf = (l) => { const sid = l.split(' ')[3]; return sid && sid !== '<no' ? sid : null; };
  const foreign = users.filter((l) => sidOf(l) && sidOf(l) !== next);
  if (foreign.length) die(3, `the data volume ${own} is used by a container of another installation (this looks like the original; nothing was written):\n  ${foreign.map((l) => `container ${l}`).join('\n  ')}`);
  // An unlabelled container on this volume may be a pre-D121 original (its shell carries no labels): like the
  // previous id's resources, it is left behind only with the typed confirmation.
  const left = [...users.filter((l) => !sidOf(l)).map((l) => `container ${l} (unlabelled, uses ${own})`), ...(before ? labelledResources(before) : [])];
  if (left.length) {
    const confirm = before ?? own;
    const whose = before ? `labelled with the previously declared systemId ${before}` : `of no declared installation using ${own}`;
    if (!opt['--orphan-runtime']) die(3, `resources ${whose} exist: this may be the ORIGINAL installation (nothing was written). Reidentify and redeclare the copy instead, or remove them, or pass --orphan-runtime --confirm-orphan ${confirm} to leave them behind:\n  ${left.join('\n  ')}`);
    if (opt['--confirm-orphan'] !== confirm) die(3, `--orphan-runtime needs the typed confirmation --confirm-orphan ${confirm} (${before ? 'the previously declared systemId' : 'none declared: the data volume'}): nothing was written`);
    console.error(`release-ctl: --orphan-runtime: leaving behind ${left.length} resource(s) (never touched by this installation again):\n  ${left.join('\n  ')}`);
  }
  const env = { ...prev, AURA_SYSTEM_ID: next, AURA_SCOPE: scope, COMPOSE_PROJECT_NAME: `aura-${scope}`, AURA_APP_DATA_VOLUME: own };
  for (const [k, v] of Object.entries(env)) if (!/^[A-Za-z0-9_.:@\/+-]*$/.test(String(v))) die(1, `refusing a compose.env value for ${k}`);
  writeFileDurable(COMPOSE_ENV, Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o644 });
  console.log(`release-ctl: env --redeclare: ${COMPOSE_ENV} declares systemId ${next} (scope ${scope}, project aura-${scope}, data volume ${own})${before ? `; was ${before}` : ''}`);
}

function composeUp(id, env) {
  const file = join(L.release(id), 'docker-compose.release.yml');
  if (!existsSync(file)) die(1, `release ${id} has no docker-compose.release.yml: it predates the Normal layout`);
  // The installation network outlives every recreate: created with its ownership labels when missing; one that exists
  // under this name but is not this installation's fails closed (D121 F6/O3: never joined).
  const ident = identity();
  if (!ident) die(1, 'no system identity (aura/system.json): a pre-D121 installation starts only after the D121 migration');
  const net = `aura-${ident.scope}-net`;
  const held = docker(['network', 'inspect', '-f', '{{index .Labels "aura.system-id"}}', net]);
  if (held.status !== 0) {
    if (docker(['network', 'create', '--driver', 'bridge', ...ownLabels(ident, 'network', 'net'), net]).status !== 0) die(1, `cannot create ${net}`);
  } else if (held.stdout.trim() !== ident.systemId) die(3, `${net} exists but is not this installation's network (runtime-ownership-collision)`);
  const noProot = join(L.release(id), NO_PROOT_FILE);
  const files = ['-f', file, ...(env.AURA_PROOT_HOST === 'false' && existsSync(noProot) ? ['-f', noProot] : []),
    ...(existsSync(COMPOSE_INFRA) ? ['-f', COMPOSE_INFRA] : [])];
  const r = docker(['compose', '-p', env.COMPOSE_PROJECT_NAME, '--env-file', COMPOSE_ENV, ...files, 'up', '-d', '--no-build', '--force-recreate', 'aura-os'], { stdio: 'inherit' });
  if (r.status !== 0) die(1, `docker compose up of release ${id} failed`);
}

/** Restart onto the pointer: a plain restart when the image is the same, else a recreate. */
function restart(id, env) {
  const SHELL = shellRef(identity());
  const running = SHELL ? docker(['inspect', '-f', '{{.Config.Image}}', SHELL]) : { status: 1, stdout: '' };
  if (running.status === 0 && running.stdout.trim() === env.AURA_SHELL_IMAGE) {
    console.log(`release-ctl: restarting the shell ${SHELL.slice(0, 12)} (image unchanged)`);
    if (docker(['restart', SHELL], { stdio: 'inherit' }).status !== 0) die(1, `docker restart ${SHELL} failed`);
    return;
  }
  console.log(`release-ctl: recreating the shell from release ${id} (image ${env.AURA_SHELL_IMAGE})`);
  composeUp(id, env);
}

function switchTo(target, why) {
  assertReleaseId(target);
  const ptr = readJson(L.pointer);
  if (!ptr?.current) die(1, `no release pointer at ${L.pointer}: nothing is installed`);
  if (target === ptr.current) die(1, `release ${target} is already current`);
  if (!complete(target)) die(1, `release ${target} is not complete (no .complete or release.json): never served`);
  // D71 (8.SR M-B): the same rule as every other activation path (activate.mjs activationSecurity): going back past
  // a newer signed security update. This is the host operator's break-glass: --force-insecure overrides it, named
  // on stderr with the advisories (a critical fix included, which no kernel path ever overrides).
  const sec = activationSecurity(DATA, { to: target });
  if (!sec.allowed && !flags.has('--force-insecure')) {
    die(3, `${sec.reason} Pass --force-insecure to do it anyway (host recovery only).`);
  }
  const jobId = newJobId();
  let lock;
  try { lock = acquireLock(L.lock, { jobId, by: `release-ctl.${why}`, autoHeartbeat: false }); }
  catch (e) { if (e instanceof LockError) die(2, e.message); throw e; }
  try {
    if (!sec.allowed) console.error(`release-ctl: --force-insecure: going back past ${sec.critical ? 'a CRITICAL ' : 'a '}signed security update, bringing back ${sec.advisories.join(', ')} (job ${jobId})`);
    // A rollback clears `previous` (a second one has no target, like the updater's activate.mjs revert);
    // `use` keeps the release it left as previous.
    writePointer(DATA, { current: target, previous: why === 'rollback' ? null : ptr.current, jobId });
    console.log(`release-ctl: ${why}: ${ptr.current} → ${target} (job ${jobId}); data is not restored`);
    restart(target, writeEnv(target));
  } finally { lock.release(); }
}

switch (cmd) {
  case 'status': {
    const ptr = readJson(L.pointer);
    console.log(`pointer:  ${ptr ? `current ${ptr.current}, previous ${ptr.previous ?? '-'} (switched ${ptr.switchedAt}, job ${ptr.jobId})` : 'none'}`);
    const lk = lockStatus(L.lock);
    console.log(`lock:     ${lk.held ? `held by ${lk.holder?.jobId} (${lk.holder?.by})${lk.stale ? ', stale' : ''}` : 'free'}`);
    for (const r of releases()) {
      const mark = r.id === ptr?.current ? '*' : r.id === ptr?.previous ? 'p' : ' ';
      const rec = r.record ?? {};
      console.log(`${mark} ${r.id}  ${r.complete ? 'complete' : 'INCOMPLETE'}  ${rec.version ?? 'main'} ${String(rec.commit ?? '').slice(0, 12)} ${rec.provenance ?? ''}${rec.meta?.securityUpdate ? ' security-update' : ''}`);
    }
    const env = readEnvFile();
    console.log(`compose:  ${env.AURA_RELEASE ? `release ${env.AURA_RELEASE}, image ${env.AURA_SHELL_IMAGE}, project ${env.COMPOSE_PROJECT_NAME}` : 'no compose.env yet'}`);
    if (env.AURA_RELEASE) console.log(`deploy:   port ${env.AURA_BIND ? (env.AURA_BIND === '0.0.0.0' ? 'all interfaces' : env.AURA_BIND) : 'all interfaces (not recorded yet)'}, PRoot ${env.AURA_PROOT_HOST === 'false' ? 'off' : 'on'}`);
    break;
  }
  case 'rollback': {
    const ptr = readJson(L.pointer);
    if (!ptr?.previous) die(1, 'no previous release to roll back to');
    switchTo(ptr.previous, 'rollback');
    break;
  }
  case 'retry': {
    // The owner's recovery choice after the crash-loop guard held (release-entry.sh): start the current release again.
    // rollback / use change the pointer, which ends a hold by itself.
    const ptr = readJson(L.pointer);
    if (!ptr?.current) die(1, 'no release pointer: nothing is installed');
    rmSync(join(DATA, 'aura', 'boot', 'release-boots.json'), { force: true });
    console.log(`release-ctl: retry: the crash-loop guard of ${ptr.current} was reset; restarting the shell`);
    restart(ptr.current, writeEnv(ptr.current));
    break;
  }
  case 'use':
    if (!args[0]) die(64, 'usage: release-ctl.sh use <id> [--force-insecure]');
    switchTo(args[0], 'use');
    break;
  case 'env': {
    if (flags.has('--redeclare')) { redeclare(); break; }
    const id = args[0] ?? readJson(L.pointer)?.current;
    if (!id) die(1, 'no release given and no pointer');
    assertReleaseId(id);
    if (!complete(id)) die(1, `release ${id} is not complete`);
    const env = writeEnv(id);
    console.log(`release-ctl: ${COMPOSE_ENV} → release ${id} (${env.AURA_SHELL_IMAGE})`);
    break;
  }
  case 'up': {
    const id = readJson(L.pointer)?.current;
    if (!id) die(1, 'no release pointer: nothing is installed');
    if (!complete(id)) die(1, `the current release ${id} is not complete: release-ctl.sh rollback`);
    composeUp(id, writeEnv(id));
    break;
  }
  case 'keys': {
    const cur = readJson(L.pointer)?.current ?? null;
    const st = trustState(DATA, cur && complete(cur) ? L.release(cur) : null, cur);
    const show = (label, s) => {
      console.log(`${label}:`);
      for (const k of s.keys) console.log(`  ${k.keyId}  ${s.revoked.includes(k.keyId) ? 'REVOKED' : 'trusted'}  ${k.file}`);
      for (const id of s.revoked.filter((r) => !s.keys.some((k) => k.keyId === r))) console.log(`  ${id}  REVOKED  (revoked.txt)`);
      for (const x of s.invalid) console.log(`  (invalid) ${x.file}: ${x.reason}`);
      if (!s.keys.length && !s.revoked.length && !s.invalid.length) console.log('  none');
    };
    show(`release ${cur ?? '(none)'} os/release-keys`, st.release);
    show('operator aura/release/trusted-keys', st.operator);
    break;
  }
  case 'trust-key':
  case 'revoke-key': {
    const by = process.env.AURA_OPERATOR || process.env.SUDO_USER || process.env.USER || 'host';
    const reason = values.reason ?? null;
    const unknown = rest.filter((a) => a.startsWith('--') && !a.startsWith('--reason='));
    if (unknown.length || args.length !== 1 || !args[0]) die(64, `usage: release-ctl.sh ${cmd} ${cmd === 'trust-key' ? '<file.pub|->' : '<keyId|fingerprint>'} [--reason=TEXT] (one ${cmd === 'trust-key' ? 'key file' : 'key id'}, no other flag; got: ${rest.join(' ')})`);
    try {
      if (cmd === 'trust-key') {
        const pem = readFileSync(args[0] === '-' ? 0 : args[0], 'utf8');
        const cur = readJson(L.pointer)?.current ?? null;
        const k = trustKey(DATA, { pem, by, reason, trustedTree: cur && complete(cur) ? L.release(cur) : null });
        console.log(`release-ctl: trust-key: ${k.keyId} trusted (aura/release/trusted-keys/${k.file}); audited by the shell as release.trusted-keys`);
      } else {
        const r = revokeKey(DATA, { ref: args[0], by, reason });
        console.log(`release-ctl: revoke-key: ${r.keyId} ${r.already ? 'was already revoked' : 'revoked'}; audited by the shell as release.trusted-keys`);
      }
    } catch (e) { die(1, `${cmd}: ${e.message}`); }
    break;
  }
  default:
    die(64, `unknown command ${cmd ?? ''}: status | rollback | use <id> | retry | env [<id>] | env --redeclare | up | keys | trust-key | revoke-key`);
}
NODE
