#!/usr/bin/env node
// D121 O11: the D-4 switch job (PLAN §2 O11 (b)–(e), §4.4 L5–L10, A3). Release tooling, not kernel: it
// runs detached from every Terminal in the NEW release's ctl container (`release-ctl.sh migrate-d121 …`)
// with the LEGACY data volume at /data and the Docker socket, and moves an existing unlabelled
// installation onto its scoped, labelled resources:
//
//   quiesce        the own shell (the kernel's shutdown sequence saves Valkey and freezes the respawn
//                  record), then every claimed workload by its exact id; their inspect JSON is journaled
//                  first (`--rm` containers cannot be kept; recreation comes from kernel state)
//   copy-volumes   legacy → scoped (`aura-<scope>-app-data` with the kept system.json, `-node-modules`, the claimed volumes): the new
//                  volume is created with the ownership labels, the copy preserves contents, uid/gid,
//                  modes, ACLs, xattrs, hardlinks and sparseness (GNU tar in a throwaway helper, the
//                  legacy volume mounted read-only), then a verification manifest (path, type, mode,
//                  uid, gid, size, mtime, link target, hardlink group, sha256, xattrs) must be equal on
//                  both sides. The legacy volumes are never written; they stay the rollback point.
//   retag-images   the target release's shell image gets its scoped tag (O7: `aura-<scope>-shell:<id>`),
//                  by image id; the legacy tags are never moved
//   project        the new volume gets its compose.env (project `aura-<scope>`), the release pointer, the
//                  claim mapping and the respawn record of the claimed instances (the kernel's existing
//                  respawn path recreates them through the normal resolve: no second start path, D36)
//   first-boot     the labelled network `aura-<scope>-net`, then `docker compose -p aura-<scope> up` of the target
//                  release (O3 compose.env: AURA_SYSTEM_ID, AURA_SCOPE) on the new volume, then the
//                  new kernel's health verdict (activate.mjs `health`, the updater's own)
//   recreate       = `adopt` apply (lead decision): the claimed instances run again under this
//                  installation's labels (and, with O6, scoped names); the legacy containers stay stopped
//
// The Developer layout (live's own path, owner answer d: live stays in Developer Mode). An installation whose shell runs
// from a host checkout (`docker compose` of the checkout, `/workspace` bind-mounted) has no compose.env: `plan` reads
// the project, the data and node-modules volumes and the checkout from the legacy shell's compose labels and mounts,
// and the checkout's facts by git (the ctl container mounts the checkout at its HOST path, as install.sh does). The
// target revision is the release's commit; it must be in the checkout and a fast-forward of its HEAD (the Developer
// Mode update rule), and it must have no tracked uncommitted changes (`checkout-dirty`, read-only at plan time). The
// steps differ there:
//   checkout       (after quiesce: the legacy shell must not reload the new code) the checkout fast-forwards to the
//                  target commit as the checkout's owner (git, never root-owned files); tracked uncommitted changes
//                  refuse (R-a could not restore them); revert = back to the captured commit (`reset --keep`)
//   project        the identity lines of the checkout's .env (AURA_SYSTEM_ID, AURA_SCOPE, COMPOSE_PROJECT_NAME, as
//                  install.sh writes them; other keys kept) instead of compose.env/pointer; the captured .env is
//                  restored by R-a
//   build          `docker compose build aura-base aura-os` of the checkout (replaces retag-images: a Developer shell
//                  image is the checkout's `development` stage, `aura-<scope>-shell:dev`); the legacy base image keeps
//                  its own tag `aura-base:d121-legacy-<job>` first; revert = untag the shell and move the shared
//                  `aura-base` tag back to the legacy base (gone anyway: untagged, never left on the target's base)
//   first-boot     `docker compose -p aura-<scope> --project-directory <checkout> up -d --no-build aura-os`
// Every Developer compose call uses each compose file the legacy shell was created from, in its order (its
// `config_files` label: a host docker-compose.override.yml is kept), plus the overlays the .env's COMPOSE_FILE adds for
// the recorded deployment decisions (os/developer-env.sh: no-PRoot, IPv6), inserted after docker-compose.yml.
//
// Every step runs on the shared step journal (D116 M-f: `system/stepJournal.ts`, one mechanism, own
// kind/dir/plan/finalize) at /data/aura/runtime/migration-d121/<id>.json on the LEGACY volume (it survives
// a failed new boot), mirrored onto the new volume after every transition. A crash resumes from the last
// applied step (each apply is idempotent from its captured pre-state).
//
// Rollback R-a (before acceptance only): newest step first — stop the new shell and remove the new
// installation's workloads (else the old code, which still adopts by `aura-` prefix, would take them),
// remove the new shell, give the legacy shell its name back, untag, remove the new volumes, start the
// legacy shell and the workloads that ran. The legacy volumes were never written: lossless.
//
// Acceptance (OQ-11 (a), never inferred): `report` verifies completion, integrity, ownership, readiness
// and rollback availability and lists every ambiguous resource with its identity, evidence and reason;
// it is written to the new volume. The OWNER accepts exactly that report through the kernel
// (`aura runtime migration accept`, permission `runtime.migration.accept`, fresh authentication, a
// decision per ambiguous item); the kernel writes the acceptance record. Only then `finalize` ends the
// rollback window (StepJournal.finalize). After it: roll forward, D70 restore as the last resort, no
// reverse tool (OQ-5 (a)). Legacy resources stay until the A4 cleanup (OQ-6 (a)).
//
// CLI (JSON on stdout; exit 0 ok, 1 failed, 3 refused, 64 usage):
//   migrate-d121.mjs plan     --data D --inventory F --release R      the plan from an approved D-4 inventory
//   migrate-d121.mjs run      --data D --id J --plan-digest P         run or resume (holds the activation lock)
//   migrate-d121.mjs status   --data D [--id J]
//   migrate-d121.mjs rollback --data D --id J                         R-a; refused once accepted
//   migrate-d121.mjs report   --data D --id J                         the acceptance report (written to the new volume)
//   migrate-d121.mjs finalize --data D --id J                         only after the kernel's acceptance record
import { createHash } from 'node:crypto';
import { chownSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { throwawayArgs } from './container.mjs';
import { RELEASE_BUILD_LIMITS } from './limits.mjs';
import { assertReleaseId, layout, newJobId } from './layout.mjs';
import { LockError, acquireLock, readLock, selfIdentity } from './lock.mjs';
import { writeJsonDurable } from './durable.mjs';
import { run as runProc } from './proc.mjs';
import { BOOT_STATUS, healthFromStatus } from './activate.mjs';

export const MIGRATION_KIND = 'd121-switch';
/** Relative to a data root (legacy: the journal; new: its mirror, the report, the kernel's acceptance record). */
export const MIGRATION_DIR = 'aura/runtime/migration-d121';
export const STEPS = Object.freeze(['quiesce', 'copy-volumes', 'retag-images', 'project', 'first-boot', 'recreate']);
/** The Developer layout's steps (see the header). */
export const DEV_STEPS = Object.freeze(['quiesce', 'checkout', 'copy-volumes', 'project', 'build', 'first-boot', 'recreate']);
export const stepsOf = (plan) => (plan.layout === 'developer' ? DEV_STEPS : STEPS);
/** Disk headroom the copy needs on the volumes' filesystem: 1.2 × the source's bytes (PLAN L2 disk check). */
export const DISK_FACTOR_PCT = 120;
const COMMIT = /^[0-9a-f]{40}$/;
/** Never part of a copy or a manifest: they change while the job runs (its own journal, the activation lock). */
export const VOLATILE = Object.freeze([MIGRATION_DIR, 'aura/release/lock']);
/** The shared base image tag the checkout's compose builds (docker-compose.yml `aura-base: image:`). */
export const BASE_TAG = 'aura-base';
/** The legacy base image's own tag while a switch job may roll back (its job id: `d121-<12 hex>`). */
export const legacyBaseTag = (jobId) => `${BASE_TAG}:${String(jobId).replace(/[^a-zA-Z0-9_.-]/g, '-').replace(/^d121-/, 'd121-legacy-')}`;
const WORKLOAD_KINDS = new Set(['instance', 'sidecar', 'forwarder', 'helper', 'session-broker', 'builder', 'updater']);
const EVIDENCE_ID = /^(instance-record|runtime-dir|warm-pool|respawn-record):([a-zA-Z0-9][a-zA-Z0-9._-]*)$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export class MigrationError extends Error {
  constructor(code, message, exit = 1) { super(message); this.code = code; this.exit = exit; this.name = 'MigrationError'; }
}
const refuse = (code, message) => { throw new MigrationError(code, message, 3); };

/** Stable digest of plain data (sorted keys), the same canon as core's runtimeOwnershipDigest. */
export function digestOf(value) {
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  return createHash('sha256').update(JSON.stringify(canon(value))).digest('hex').slice(0, 32);
}

/** The ownership labels (D-11) of what this job creates; the kernel's vocabulary (core runtimes/ownership.ts). */
export function ownershipLabels(systemId, kind, logical) {
  return { 'aura.system-id': systemId, 'aura.managed-by': 'auraos', 'aura.kind': kind, 'aura.logical': logical, 'aura.contract': '1' };
}

/**
 * The scoped name of a copied volume (D121 O3, names.ts `volumeName`): the compose volumes `<project>_aura-<x>`
 * become `aura-<scope>-<x>` (app-data, node-modules); any other claimed volume gets the scope prefix.
 */
export function scopedVolumeName(legacyName, legacyProject, scope) {
  const pre = `${legacyProject}_aura-`;
  return legacyName.startsWith(pre) ? `aura-${scope}-${legacyName.slice(pre.length)}` : `aura-${scope}-${legacyName}`;
}

// ── the plan (from the approved D-4 inventory) ──────────────────────────────

/**
 * The Developer-layout source from the legacy shell's inspect JSON: the compose project and the checkout (compose
 * labels), the data and node-modules volumes and the `/workspace` bind (mounts). null when it is not a Developer
 * shell (no project label or working dir, no named /data volume, or `/workspace` is not the checkout).
 */
export function developerSource(shellInspect) {
  const labels = shellInspect?.Config?.Labels ?? {};
  const mounts = shellInspect?.Mounts ?? [];
  const project = labels['com.docker.compose.project'];
  const checkout = labels['com.docker.compose.project.working_dir'];
  const at = (dest) => mounts.find((m) => m.Destination === dest);
  const data = at('/data');
  const ws = at('/workspace');
  if (!project || !checkout || !checkout.startsWith('/') || data?.Type !== 'volume' || !data.Name) return null;
  if (ws?.Type !== 'bind' || ws.Source !== checkout) return null;
  const nm = at('/workspace/node_modules');
  // The compose files the legacy shell was created from, in compose's order (`com.docker.compose.project.config_files`,
  // comma-separated host paths): the checkout's docker-compose.yml and every host-side overlay (live: the owner's
  // docker-compose.override.yml; owner R3c rule "preserve existing host-side Compose overrides"). Absent label: compose's
  // default file only. planFrom validates them.
  const listed = String(labels['com.docker.compose.project.config_files'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    project, checkout, dataVolume: data.Name, nodeModulesVolume: nm?.Type === 'volume' ? nm.Name : null,
    composeFiles: listed.length ? listed : [join(checkout, 'docker-compose.yml')],
  };
}

/**
 * B3 (R4 deploy package): the legacy shell's compose files must all be kept through the switch, so each must be a file
 * of the checkout (the ctl container mounts only the checkout, at its host path) and the list must contain the
 * checkout's docker-compose.yml. Anything else refuses the plan (nothing changed): an overlay is never dropped silently.
 */
export function assertComposeFiles(files, checkout) {
  const base = join(checkout, 'docker-compose.yml');
  if (!Array.isArray(files) || !files.length) refuse('compose-files', 'the legacy shell names no compose file');
  for (const f of files) {
    if (typeof f !== 'string' || !f.startsWith(`${checkout}/`) || f.split('/').includes('..') || !/\.ya?ml$/.test(f)) {
      refuse('compose-files', `the legacy shell's compose file ${JSON.stringify(f)} is not a compose file inside the checkout ${checkout}: it would be lost by the switch; move it into the checkout (e.g. docker-compose.override.yml) and recreate the shell first`);
    }
  }
  if (!files.includes(base)) refuse('compose-files', `the legacy shell was not created from ${base} (${files.join(', ')})`);
  if (new Set(files).size !== files.length) refuse('compose-files', `the legacy shell names a compose file twice (${files.join(', ')})`);
}

/**
 * The Developer target's `-f` list: the legacy shell's compose files in their recorded order, with the overlays the
 * checkout's .env adds for its recorded deployment decisions (`COMPOSE_FILE`, written by os/developer-env.sh: the
 * no-PRoot and IPv6 overlays) that are not listed yet inserted right after docker-compose.yml, so a host override stays
 * last (it keeps the final word, as before the switch). Every file must exist.
 */
export function targetComposeFiles(plan, dotenv, exists = existsSync) {
  const co = plan.legacy.checkout;
  const recorded = plan.legacy.composeFiles ?? [join(co, 'docker-compose.yml')];
  const cf = /^COMPOSE_FILE=(.*)$/m.exec([...String(dotenv ?? '').split('\n')].reverse().join('\n'))?.[1]?.trim() ?? '';
  const fromEnv = cf.split(/[:]/).map((s) => s.trim()).filter(Boolean).map((s) => (s.startsWith('/') ? s : join(co, s)));
  const extra = fromEnv.filter((f) => !recorded.includes(f));
  const at = recorded.indexOf(join(co, 'docker-compose.yml')) + 1;
  const files = [...recorded.slice(0, at), ...extra, ...recorded.slice(at)];
  assertComposeFiles(files, co);
  const missing = files.filter((f) => !exists(f));
  if (missing.length) throw new Error(`compose file(s) missing in the checkout: ${missing.join(', ')} (every file the legacy shell was created from is kept)`);
  return files;
}

/**
 * The switch plan from a D-4 inventory (`release-ctl.sh inventory -o json`): only the CLAIM (adoptable items
 * with evidence) moves; ambiguous resources nothing references are listed, never touched (OQ-13).
 * ctx: { release, releaseRecord, legacyCurrent, composeEnv, composeFile (text), imageId, await inspect(id) }.
 */
export function planFrom(inventory, ctx) {
  const inv = Array.isArray(inventory?.inventories) ? inventory.inventories.find((i) => i.runtime === 'container') : inventory;
  if (!inv || inv.v !== 1 || !inv.claim) refuse('invalid-inventory', 'not a D-4 inventory of the container runtime (release-ctl.sh inventory -o json)');
  if (inv.guard?.state !== 'ok') refuse('runtime-guard', `the runtime guard is ${inv.guard?.state}: nothing is migrated`);
  if ((inv.collisions ?? []).length) refuse('runtime-ownership-collision', 'the physical scope collides: nothing is migrated');
  if (!/^[0-9a-f]{8}$/.test(inv.scope ?? '')) refuse('invalid-inventory', 'the inventory names no physical scope');
  assertReleaseId(ctx.release);
  const claimed = inv.claim.items.filter((i) => !i.refusal && i.change !== 'none');
  const shells = [...claimed.filter((i) => i.kind === 'shell'), ...(inv.owned ?? []).filter((o) => o.kind === 'shell')];
  if (shells.length !== 1) refuse('no-own-shell', `the inventory must name exactly one own shell (found ${shells.length})`);
  // ctx.developer: the Developer-layout facts (developerSource + the checkout's git facts, see main()).
  const dev = ctx.developer ?? null;
  const env = dev ? { COMPOSE_PROJECT_NAME: dev.project, AURA_APP_DATA_VOLUME: dev.dataVolume } : (ctx.composeEnv ?? {});
  const legacyVolume = env.AURA_APP_DATA_VOLUME;
  const legacyProject = env.COMPOSE_PROJECT_NAME;
  if (!legacyVolume || !legacyProject) refuse('no-compose-env', 'neither a Normal-layout compose.env nor a Developer-layout shell (compose labels, the /data volume, the checkout bind) names the project and data volume');
  if (dev) {
    if (!COMMIT.test(ctx.releaseRecord?.commit ?? '')) refuse('invalid-release', `release ${ctx.release} names no commit`);
    if (!COMMIT.test(dev.head ?? '')) refuse('checkout-unreadable', `the checkout ${dev.checkout} has no readable HEAD`);
    if (!dev.hasTarget) refuse('target-commit-missing', `the checkout ${dev.checkout} does not have ${ctx.releaseRecord.commit.slice(0, 12)}: fetch it first (no working tree change)`);
    if (dev.dirty) refuse('checkout-dirty', `the checkout ${dev.checkout} has uncommitted changes in tracked files: commit them into the target (the window's OWNER_WIP capture) first (R-a could not restore them); nothing changed`);
    if (!dev.fastForward) refuse('not-fast-forward', `${ctx.releaseRecord.commit.slice(0, 12)} is not a fast-forward of the checkout's HEAD ${dev.head.slice(0, 12)} (Developer Mode updates fast-forward only)`);
    assertComposeFiles(dev.composeFiles, dev.checkout);
  }
  const scope = inv.scope;
  const idOf = (ref) => String(ref).replace(/^container:/, '');

  const workloads = claimed.filter((i) => WORKLOAD_KINDS.has(i.kind) && String(i.ref).startsWith('container:')).map((i) => {
    const id = idOf(i.ref);
    const ins = ctx.inspect(id) ?? {};
    const labels = ins.Config?.Labels ?? {};
    const envApp = (ins.Config?.Env ?? []).find((e) => e.startsWith('AURA_APP_ID='))?.slice('AURA_APP_ID='.length);
    const ids = [...new Set(i.evidence.map((e) => EVIDENCE_ID.exec(e)?.[2]).filter(Boolean))];
    return {
      id, name: i.name, kind: i.kind, evidence: i.evidence,
      ...(i.kind === 'instance' && ids.length === 1 ? { instanceId: ids[0] } : {}),
      ...(labels['aura.app'] ?? envApp ? { app: labels['aura.app'] ?? envApp } : {}),
      ...(labels['aura.owner'] ? { owner: labels['aura.owner'] } : {}),
      pool: i.evidence.some((e) => e.startsWith('warm-pool:')),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));

  const volumeNames = new Set([legacyVolume, ...claimed.filter((i) => i.kind === 'volume').map((i) => i.name)]);
  const nodeModules = dev ? dev.nodeModulesVolume : ctx.nodeModulesVolume;
  if (nodeModules) volumeNames.add(nodeModules); // OQ-9 (a): copied and verified, no network
  const volumes = [...volumeNames].sort().map((from) => ({ from, to: from === legacyVolume ? `aura-${scope}-app-data` : scopedVolumeName(from, legacyProject, scope) }));
  for (const v of volumes) if (!NAME.test(v.from) || !NAME.test(v.to)) refuse('invalid-name', `not a volume name: ${v.from} → ${v.to}`);

  const shell = shells[0];
  // B4 in the Normal layout: this switch has no way yet to carry IPv6 (the target compose.env takes no AURA_BIND6). A
  // legacy Normal shell that publishes port 3000 on IPv6 too (HostIp empty = both families, or an IPv6 address) is
  // refused instead of losing it silently; unreadable bindings refuse as well (backlog d9-r-d121-normal-ipv6).
  if (!dev) {
    const pb = ctx.inspect?.(idOf(shell.ref))?.HostConfig?.PortBindings;
    if (!pb || typeof pb !== 'object') refuse('port-binding-unknown', `cannot read the port bindings of the legacy shell ${shell.name}: whether it publishes on IPv6 (B4) is unknown; nothing is migrated`);
    if ((pb['3000/tcp'] ?? []).some((b) => !b?.HostIp || String(b.HostIp).includes(':'))) {
      refuse('ipv6-not-carried', `the legacy shell ${shell.name} publishes port 3000 on IPv6 too; the Normal-layout switch cannot carry IPv6 yet (it would be lost): nothing is migrated`);
    }
  }
  // The release compose's shell name (O3: `aura-${AURA_SCOPE}-shell`; before O3 the fixed legacy `aura-shell`).
  const rawName = /^\s*container_name:\s*["']?([^\s"']+)/m.exec((dev ? dev.composeFile : ctx.composeFile) ?? '')?.[1] ?? null;
  const containerName = rawName ? rawName.replace(/\$\{AURA_SCOPE[^}]*\}/g, inv.scope) : null;
  const plan = {
    v: 1, kind: MIGRATION_KIND, inventoryId: inv.inventoryId, systemId: inv.systemId, scope, release: ctx.release,
    ...(dev ? { layout: 'developer' } : {}),
    legacy: {
      project: legacyProject, dataVolume: legacyVolume, current: ctx.legacyCurrent ?? null, shell: { id: idOf(shell.ref), name: shell.name },
      ...(dev ? { checkout: dev.checkout, commit: dev.head, ref: dev.ref ?? null, composeFiles: dev.composeFiles } : {}),
    },
    target: {
      project: `aura-${scope}`, dataVolume: `aura-${scope}-app-data`, network: `aura-${scope}-net`, imageId: ctx.imageId,
      shellImage: dev ? `aura-${scope}-shell:dev` : `aura-${scope}-shell:${ctx.release}`, baseImage: dev ? null : ctx.releaseRecord?.images?.base ?? null,
      // Before O3 the release compose names the shell `aura-shell` like the legacy one: the stopped legacy shell steps aside.
      containerName, renameLegacyShell: containerName !== null && containerName === shell.name,
      // Developer: the checkout's .env keeps its other keys (D117.6/7 AURA_BIND, …); only the identity is written.
      env: dev ? {} : Object.fromEntries(Object.entries(env).filter(([k]) => /^AURA_PORT$|^AURA_[A-Z_]*PROXY|^AURA_DNS/.test(k))),
      ...(dev ? { commit: ctx.releaseRecord.commit } : {}),
    },
    volumes, workloads,
    networks: claimed.filter((i) => i.kind === 'network').map((i) => ({ ref: i.ref, name: i.name })),
    ambiguous: (inv.unreferenced ?? []).map((u) => ({ ref: u.ref, name: u.name, kind: u.kind, reason: u.reason, why: u.why, ...(u.state ? { state: u.state } : {}) })),
  };
  if (!plan.target.imageId || !/^sha256:[0-9a-f]{64}$/.test(plan.target.imageId)) refuse('no-image', `release ${ctx.release}'s shell image is not present`);
  const planDigest = digestOf(plan);
  return { id: `d121-${planDigest.slice(0, 12)}`, planDigest, plan };
}

// ── Docker operations (all by exact id; the helper never gets the socket) ──

/** The default operations: the docker CLI, a clock, a sleep. Tests hand in fakes. */
export function dockerOps({ docker = 'docker' } = {}) {
  return {
    // The release tooling's one docker CLI runner (proc.mjs; outputs are small: ids, inspect JSON, a manifest line).
    docker: async (args, { input, timeoutMs = 600_000, env } = {}) => {
      // cwd '/': release-ctl.sh replaces the ctl container's /workspace (its WORKDIR) with the release link, and
      // `docker compose` fails `getwd: no such file or directory` in a removed cwd (vm2 run 20261202-032946-vm2).
      const r = await runProc(docker, args, { timeoutMs, cwd: '/', ...(env ? { env: { ...process.env, ...env } } : {}), ...(input !== undefined ? { input: (stdin) => stdin.end(input) } : {}) });
      return { status: r.code, stdout: r.out, stderr: r.code === 0 ? '' : r.out };
    },
    // git on the Developer checkout, as the checkout's owner (a root job never leaves root-owned files there).
    git: async (dir, args, { uid, gid } = {}) => {
      const r = await runProc('git', ['-c', `safe.directory=${dir}`, '-C', dir, ...args], {
        timeoutMs: 300_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/tmp', GIT_TERMINAL_PROMPT: '0' }, ...(uid !== undefined ? { uid, gid } : {}),
      });
      return { status: r.code, stdout: r.out, stderr: r.code === 0 ? '' : r.out };
    },
    // A shell script of the target checkout (os/developer-env.sh), as this job's user (it reads Docker).
    sh: async (args) => {
      const r = await runProc('sh', args, { timeoutMs: 120_000, cwd: '/' });
      return { status: r.code, stdout: r.out, stderr: r.code === 0 ? '' : r.out };
    },
    // The checkout's owner (the job writes .env and runs git as them).
    ownerOf: (path) => { const st = statSync(path); return { uid: st.uid, gid: st.gid }; },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

function must(r, what) {
  if (r.status !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
  return r.stdout;
}

async function inspect(ops, type, id) {
  const r = await ops.docker(type === 'container' ? ['container', 'inspect', id] : [type, 'inspect', id]);
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout)[0] ?? null; } catch { return null; }
}

/** Runs `script` (sh) in a throwaway helper of the release image with the named volume mounts. */
async function helper(ops, plan, step, mounts, script, { input, capAdd = [] } = {}) {
  const args = throwawayArgs({
    name: `aura-${plan.scope}-migrate-${step}-${process.pid}`, image: plan.target.imageId, network: 'none',
    limits: RELEASE_BUILD_LIMITS, workdir: '/', user: '0:0', capAdd, mounts,
    labels: ownershipLabels(plan.systemId, 'helper', `migration-d121-${step}`), entrypoint: 'sh',
  });
  return await ops.docker([...args, '-c', script], { input });
}

const COPY_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'DAC_READ_SEARCH', 'FOWNER', 'FSETID', 'MKNOD', 'SETFCAP', 'SYS_ADMIN'];
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const excludes = VOLATILE.map((p) => `--exclude=${sq(`./${p}`)}`).join(' ');

/**
 * The verification manifest of a mounted volume (node in the helper): one line per entry (path, type, mode,
 * uid, gid, size, mtime ms, link target, hardlink group, sha256) plus the xattr/ACL dump (`getfattr`); the
 * digest of both. Unix sockets are runtime endpoints, not data: tar cannot copy them and their server recreates them
 * (vm2 2026-12-02: a stopped Valkey's kv/valkey.sock made every real copy differ by one entry), so the manifest counts
 * them apart and leaves them out. Missing `getfattr` fails: an unverified copy is a failed verification, never a pass (the image's
 * `attr` package provides it; vm2 2026-12-02: without it every real copy failed here).
 */
export const MANIFEST_SCRIPT = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');
const root = process.argv[1], skip = JSON.parse(process.argv[2]);
const lines = [], inodes = new Map(), sockets = [];
// A directory that holds a volatile entry changes while the job runs (the journal, the lock's tmp+rename): its mtime is not compared.
const volatileParents = new Set(skip.map((s) => path.dirname(s)).map((d) => (d === '.' ? '' : d)));
const hash = (f) => { const h = crypto.createHash('sha256'); const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(1 << 20); let n; while ((n = fs.readSync(fd, b, 0, b.length, null)) > 0) h.update(b.subarray(0, n)); fs.closeSync(fd); return h.digest('hex'); };
const walk = (rel) => {
  const abs = path.join(root, rel); const st = fs.lstatSync(abs);
  const t = st.isFile() ? 'f' : st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : st.isFIFO() ? 'p' : st.isSocket() ? 's' : st.isCharacterDevice() ? 'c' : 'b';
  let extra = '';
  if (t === 'f') { const k = st.dev + ':' + st.ino; if (st.nlink > 1) { if (!inodes.has(k)) inodes.set(k, rel); extra = 'link=' + inodes.get(k) + ' '; } extra += hash(abs); }
  if (t === 'l') extra = 'to=' + fs.readlinkSync(abs);
  if (t === 'c' || t === 'b') extra = 'rdev=' + st.rdev;
  if (t === 's') { sockets.push(rel); return; }
  lines.push([rel || '.', t, (st.mode & 0o7777).toString(8), st.uid, st.gid, t === 'f' ? st.size : '', t === 'l' || (t === 'd' && volatileParents.has(rel)) ? '' : Math.floor(st.mtimeMs), extra].join('\t'));
  if (t === 'd') for (const n of fs.readdirSync(abs).sort()) { const r = rel ? rel + '/' + n : n; if (!skip.some((s) => r === s || r.startsWith(s + '/') || r.startsWith(s + '.'))) walk(r); }
};
walk('');
const xa = cp.spawnSync('getfattr', ['-R', '-P', '-d', '-m', '-', '-e', 'hex', '.'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30 });
// getfattr -R reports a dangling symlink (pnpm's node_modules has many) as "No such file or directory" and exits 1 even
// with -P; Linux keeps no user xattrs on a symlink. Those lines are accepted for paths the walk saw as symlinks, every
// other error fails the verification (vm2 2026-12-02: the node-modules volume).
const links = new Set(lines.filter((l) => l.split('\t')[1] === 'l').map((l) => l.split('\t')[0]));
const xaErrors = String(xa.stderr || '').split('\n').filter((l) => l.trim()).filter((l) => { const m = /^getfattr: \.\/(.*): No such file or directory$/.exec(l); return !(m && links.has(m[1])); });
if (!xa.error && xa.status === 1 && !xaErrors.length) xa.status = 0;
if (xa.error || xa.status !== 0) { console.log(JSON.stringify({ error: 'xattrs-unverifiable: getfattr ' + (xa.error ? 'is missing' : 'failed (exit ' + xa.status + '): ' + xaErrors.slice(-2).join(' | ').slice(0, 300)) })); process.exit(0); }
const blocks = xa.stdout.split('\n\n').filter((b) => b.trim()).filter((b) => { const m = /^# file: \.\/(.*)$/m.exec(b); return !m || (!sockets.includes(m[1]) && !skip.some((s) => m[1] === s || m[1].startsWith(s + '/') || m[1].startsWith(s + '.'))); }).sort();
const digest = crypto.createHash('sha256').update(lines.join('\n')).update('\0').update(blocks.join('\n\n')).digest('hex');
// Per top-level entry (diagnosis only: a failed verification names the subtrees that differ).
const parts = {};
for (const l of lines) { const top = l.split('\t')[0].split('/')[0]; (parts[top] ??= crypto.createHash('sha256')).update(l + '\n'); }
console.log(JSON.stringify({ digest, entries: lines.length, xattrBlocks: blocks.length, sockets: sockets.length, parts: Object.fromEntries(Object.entries(parts).map(([k, h]) => [k, h.digest('hex').slice(0, 16)])) }));
`;

export async function manifestOf(ops, plan, volume, step) {
  const r = await helper(ops, plan, step, [{ type: 'volume', source: volume, target: '/v', readonly: true }],
    `exec node -e ${sq(MANIFEST_SCRIPT)} /v ${sq(JSON.stringify(VOLATILE))}`, { capAdd: ['DAC_READ_SEARCH'] });
  const out = must(r, `the manifest of ${volume}`).trim().split('\n').pop();
  const m = JSON.parse(out);
  if (m.error) throw new Error(`the manifest of ${volume}: ${m.error}`);
  return m;
}

async function writeToVolume(ops, plan, volume, rel, content, mode = '600') {
  if (rel.split('/').includes('..')) throw new Error(`not a relative path: ${rel}`);
  const r = await helper(ops, plan, 'write', [{ type: 'volume', source: volume, target: '/v' }],
    `set -e; f=/v/${rel}; mkdir -p "$(dirname "$f")"; cat > "$f.tmp"; chmod ${mode} "$f.tmp"; mv -f "$f.tmp" "$f"; sync`, { input: content });
  must(r, `writing ${rel} to ${volume}`);
}

async function readFromVolume(ops, plan, volume, rel) {
  const r = await helper(ops, plan, 'read', [{ type: 'volume', source: volume, target: '/v', readonly: true }], `cat /v/${rel} 2>/dev/null || true`);
  return r.status === 0 && r.stdout ? r.stdout : null;
}

const running = (ins) => ins?.State?.Running === true;
const findNewShell = async (ops, plan) => must(await ops.docker(['ps', '-aq', '--no-trunc', '--filter', `label=com.docker.compose.project=${plan.target.project}`, '--filter', 'label=com.docker.compose.service=aura-os']), 'listing the new shell').trim().split('\n').filter(Boolean)[0] ?? null;
const ownedContainers = async (ops, plan) => must(await ops.docker(['ps', '-aq', '--no-trunc', '--filter', `label=aura.system-id=${plan.systemId}`, '--filter', 'label=aura.managed-by=auraos']), 'listing owned containers').trim().split('\n').filter(Boolean);

// The new kernel's health: its boot status read with `cat` (any image has it), judged by the updater's own rule
// (activate.mjs healthFromStatus). Executing the target's activate.mjs inside the new shell never answered on a
// Developer shell (vm2 run 20261202-054926-vm2: the kernel was ready, the probe timed out).
async function healthOf(ops, plan, shellId, since) {
  const r = await ops.docker(['exec', shellId, 'cat', `/data/${BOOT_STATUS}`], { timeoutMs: 60_000 });
  if (r.status !== 0) return { ok: false, waiting: ['status.json'] };
  let st = null;
  try { st = JSON.parse(r.stdout); } catch { return { ok: false, waiting: ['status.json (unreadable)'] }; }
  return healthFromStatus(st, { since });
}

// ── the steps (StepDef: capture once, idempotent apply/revert) ───────────────

export function steps(plan, ops, { journal, dataDir, bootTimeoutMs = 15 * 60_000, recreateTimeoutMs = 15 * 60_000 } = {}) {
  const pre = (id) => journal().steps.find((s) => s.id === id)?.pre;
  const wait = async (what, timeoutMs, probe) => {
    const until = ops.now() + timeoutMs;
    for (;;) {
      const r = await probe();
      if (r.ok) return r;
      if (ops.now() >= until) throw new Error(`${what} timed out: ${r.why}`);
      await ops.sleep(5_000);
    }
  };

  const dev = plan.layout === 'developer';
  // The compose invocation of the target: the release's compose file with the job's env file (Normal), or the
  // checkout's own compose project with its .env (Developer; AURA_HOST_WORKSPACE as install.sh passes it), from every
  // compose file the legacy shell was created from (B3: a host override is kept) plus the .env's decision overlays.
  const compose = () => {
    if (dev) {
      const co = plan.legacy.checkout;
      const files = targetComposeFiles(plan, readDotenv(plan)?.text ?? '');
      return { args: ['compose', '-p', plan.target.project, '--project-directory', co, '--env-file', dotenvPath(plan), ...files.flatMap((f) => ['-f', f])], env: { AURA_HOST_WORKSPACE: co } };
    }
    const envFile = join(process.env.TMPDIR ?? '/tmp', `aura-d121-${journal().id}.env`);
    writeFileSync(envFile, composeEnvText(plan), { mode: 0o600 });
    return { args: ['compose', '-p', plan.target.project, '--env-file', envFile, '-f', join(layout(dataDir).release(plan.release), 'docker-compose.release.yml')] };
  };
  const git = async (args, owner) => ops.git(plan.legacy.checkout, args, owner);
  const gitOut = async (args, owner) => must(await git(args, owner), `git ${args[0]}`).trim();
  const tracked = async (owner) => gitOut(['status', '--porcelain', '--untracked-files=no'], owner);
  // R-a: the new shell is stopped first (it would recreate them), then every workload this installation created since
  // the job began is removed by id (the legacy code would otherwise adopt them by prefix). Also first-boot's revert: a
  // new kernel that failed its health wait may already have started workloads (vm2 run 20261202-062612-vm2).
  const removeNewWorkloads = async () => {
    const before = new Set(pre('quiesce')?.ownedBefore ?? []);
    const shell = await findNewShell(ops, plan);
    if (shell && shell !== plan.legacy.shell.id) await ops.docker(['stop', '-t', '60', shell], { timeoutMs: 120_000 });
    for (const id of await ownedContainers(ops, plan)) {
      if (before.has(id) || id === shell || id === plan.legacy.shell.id) continue;
      const kind = (await inspect(ops, 'container', id))?.Config?.Labels?.['aura.kind'];
      if (WORKLOAD_KINDS.has(kind)) must(await ops.docker(['rm', '-f', id]), `removing ${id.slice(0, 12)}`);
    }
  };
  const defs = [
    {
      id: 'quiesce',
      capture: async () => ({
        shell: { id: plan.legacy.shell.id, running: running(await inspect(ops, 'container', plan.legacy.shell.id)) },
        // The full inspect JSON: a `--rm` workload is gone once stopped; this is its record.
        workloads: await Promise.all(plan.workloads.map(async (w) => { const ins = await inspect(ops, 'container', w.id); return { id: w.id, running: running(ins), inspect: ins }; })),
        ownedBefore: await ownedContainers(ops, plan),
      }),
      apply: async (p) => {
        // The kernel first (its shutdown sequence: Valkey saved, respawn record frozen; no reconcile restarts a
        // stopped workload behind our back), then each claimed workload by id.
        if (!await inspect(ops, 'container', p.shell.id)) throw new Error(`the legacy shell ${p.shell.id.slice(0, 12)} is gone: it is the rollback point`);
        must(await ops.docker(['stop', '-t', '180', p.shell.id], { timeoutMs: 240_000 }), 'stopping the legacy shell');
        const gone = [];
        for (const w of p.workloads) {
          if (!w.running) continue;
          const r = await ops.docker(['stop', '-t', '30', w.id], { timeoutMs: 90_000 });
          if (r.status !== 0) { if (await inspect(ops, 'container', w.id)) throw new Error(`stopping ${w.id.slice(0, 12)} failed`); gone.push(w.id); }
        }
        return { stopped: p.workloads.filter((w) => w.running).map((w) => w.id), gone };
      },
      verify: async () => (await Promise.all([plan.legacy.shell.id, ...plan.workloads.map((w) => w.id)].map((id) => inspect(ops, 'container', id)))).every((ins) => !running(ins)),
      revert: async (p) => {
        if (p.shell.running && !running(await inspect(ops, 'container', p.shell.id))) must(await ops.docker(['start', p.shell.id]), 'starting the legacy shell');
        for (const w of p.workloads) if (w.running && await inspect(ops, 'container', w.id) && !running(await inspect(ops, 'container', w.id))) await ops.docker(['start', w.id]);
      },
    },
    {
      id: 'copy-volumes',
      capture: async () => ({
        volumes: await Promise.all(plan.volumes.map(async (v) => {
          const from = await inspect(ops, 'volume', v.from);
          if (!from) throw new Error(`the legacy volume ${v.from} is gone`);
          const to = await inspect(ops, 'volume', v.to);
          return { ...v, existed: Boolean(to), toSystemId: to?.Labels?.['aura.system-id'] ?? null };
        })),
      }),
      apply: async (p) => {
        const out = [];
        for (const v of p.volumes) {
          const to = await inspect(ops, 'volume', v.to);
          if (to && to.Labels?.['aura.system-id'] !== plan.systemId) throw new Error(`${v.to} exists and is not this installation's: never written`);
          if (!to) {
            const labels = ownershipLabels(plan.systemId, 'volume', v.to.replace(/^aura-[0-9a-f]{8}-/, ''));
            must(await ops.docker(['volume', 'create', ...Object.entries(labels).flatMap(([k, x]) => ['--label', `${k}=${x}`]), v.to]), `creating ${v.to}`);
          }
          // Idempotent: the target is emptied, then the whole source copied again (the source is quiesced).
          const tarFlags = '--numeric-owner --xattrs --xattrs-include=\'*\' --acls --sparse';
          must(await helper(ops, plan, 'copy', [
            { type: 'volume', source: v.from, target: '/from', readonly: true }, { type: 'volume', source: v.to, target: '/to' },
          ], `set -e; tar --help | grep -q -- --acls || { echo 'tar has no --acls/--xattrs' >&2; exit 2; }
find /to -mindepth 1 -delete
need=$(du -sB1 /from | cut -f1); avail=$(df -PB1 /to | awk 'NR==2 {print $4}')
[ "$avail" -ge $((need / 100 * ${DISK_FACTOR_PCT})) ] || { echo "not enough disk for ${v.from}: $need bytes need ${DISK_FACTOR_PCT} % headroom, $avail free" >&2; exit 28; }
cd /from && tar ${tarFlags} ${excludes} -cpf - . | (cd /to && tar ${tarFlags} -xpf -)
sync`, { capAdd: COPY_CAPS }), `copying ${v.from} → ${v.to}`);
          const a = await manifestOf(ops, plan, v.from, 'manifest');
          const b = await manifestOf(ops, plan, v.to, 'manifest');
          if (a.digest !== b.digest || a.entries !== b.entries) {
            const differ = [...new Set([...Object.keys(a.parts ?? {}), ...Object.keys(b.parts ?? {})])].filter((k) => a.parts?.[k] !== b.parts?.[k]);
            throw new Error(`verification failed: the manifest of ${v.to} differs from ${v.from} (${b.entries}/${a.entries} entries; differing: ${differ.slice(0, 12).join(', ') || (a.xattrBlocks !== b.xattrBlocks ? `xattr blocks ${b.xattrBlocks}/${a.xattrBlocks}` : 'xattrs')})`);
          }
          out.push({ from: v.from, to: v.to, digest: a.digest, entries: a.entries, xattrBlocks: a.xattrBlocks });
        }
        return { volumes: out };
      },
      verify: async (post) => post.volumes.length === plan.volumes.length && post.volumes.every((v) => /^[0-9a-f]{64}$/.test(v.digest)),
      revert: async (p) => {
        for (const v of [...p.volumes].reverse()) {
          if (v.existed) continue; // not ours to remove: it was there before this job
          const to = await inspect(ops, 'volume', v.to);
          if (to && to.Labels?.['aura.system-id'] === plan.systemId) must(await ops.docker(['volume', 'rm', v.to]), `removing ${v.to}`);
        }
      },
    },
    {
      id: 'checkout',
      // Developer only, right after quiesce (the stopped legacy shell does not reload the new code).
      capture: async () => {
        const owner = ops.ownerOf(plan.legacy.checkout);
        const ref = (await git(['symbolic-ref', '-q', 'HEAD'], owner)).stdout.trim() || null;
        return { head: await gitOut(['rev-parse', 'HEAD'], owner), ref, owner };
      },
      apply: async (p) => {
        const head = await gitOut(['rev-parse', 'HEAD'], p.owner);
        if (head === plan.target.commit) return { head };
        if (head !== plan.legacy.commit) throw new Error(`the checkout moved since the plan (HEAD ${head.slice(0, 12)}, planned ${plan.legacy.commit.slice(0, 12)}): nothing changed`);
        if (await tracked(p.owner)) throw new Error('the checkout has uncommitted changes in tracked files: commit or stash them first (R-a could not restore them); nothing changed');
        if ((await git(['merge-base', '--is-ancestor', head, plan.target.commit], p.owner)).status !== 0) throw new Error(`${plan.target.commit.slice(0, 12)} is not a fast-forward of ${head.slice(0, 12)}`);
        must(await git(p.ref ? ['merge', '--ff-only', '-q', plan.target.commit] : ['checkout', '-q', '--detach', plan.target.commit], p.owner), 'moving the checkout to the target commit');
        return { head: plan.target.commit };
      },
      verify: async () => (await gitOut(['rev-parse', 'HEAD'], ops.ownerOf(plan.legacy.checkout))) === plan.target.commit,
      revert: async (p) => {
        const owner = p.owner;
        if ((await gitOut(['rev-parse', 'HEAD'], owner)) === p.head) return;
        if (await tracked(owner)) throw new Error('the checkout has uncommitted changes in tracked files: R-a never discards them (commit or stash them, then roll back again)');
        const ref = (await git(['symbolic-ref', '-q', 'HEAD'], owner)).stdout.trim() || null;
        if (ref !== p.ref) throw new Error(`the checkout is on ${ref ?? 'a detached HEAD'}, not ${p.ref ?? 'a detached HEAD'} as before: put it back by hand, then roll back again`);
        must(await git(p.ref ? ['reset', '-q', '--keep', p.head] : ['checkout', '-q', '--detach', p.head], owner), 'moving the checkout back');
        // The checkout is SHARED: the new kernel's first boot built the target's packages into it (packages/*/dist and
        // the build stamp). The legacy Developer boot builds only on request (os/boot.sh BUILD_REQUEST), so without
        // one the legacy kernel ran the target's dist against the legacy sources and crash-looped after R-a (vm2 run
        // 20261202-065931-vm2, a9fd1bc5 ← r4-int: zod 4 code under zod 3). The same request the project step leaves
        // for the new kernel, now in the LEGACY data volume.
        await writeToVolume(ops, plan, plan.legacy.dataVolume, 'aura/boot/build-requested', `d121-migration-rollback ${journal().id} ${new Date(ops.now()).toISOString()}\n`, '644');
      },
    },
    {
      id: 'build',
      // Developer only: the checkout's images (aura-base, then the shell's `development` stage), as `make up` builds them.
      // `base`: the image the shared `aura-base` tag named before the build (the legacy installation's apps run from it).
      capture: async () => ({ tagged: (await inspect(ops, 'image', plan.target.shellImage))?.Id ?? null, base: (await inspect(ops, 'image', BASE_TAG))?.Id ?? null }),
      apply: async (p) => {
        // The legacy base keeps a tag of its own for the rollback window (`aura-base:d121-legacy-<job>`): once the build
        // moves `aura-base`, it would be a dangling image any prune removes (vm6 run 20261205-111049-vm6: gone by R-a).
        // It stays after a switch that is kept, as the legacy rollback reference, until the legacy cleanup (A4).
        if (p.base && (await inspect(ops, 'image', p.base))) must(await ops.docker(['tag', p.base, legacyBaseTag(journal().id)]), 'keeping the legacy base image');
        const c = compose();
        must(await ops.docker([...c.args, 'build', 'aura-base', 'aura-os'], { timeoutMs: 3_600_000, env: c.env }), 'building the shell image of the checkout');
        const id = (await inspect(ops, 'image', plan.target.shellImage))?.Id ?? null;
        if (!id) throw new Error(`the build left no ${plan.target.shellImage}`);
        return { ref: plan.target.shellImage, id };
      },
      revert: async (p) => {
        // The scoped tag this job made goes. The build (or the new kernel's first boot) moved the shared `aura-base` tag
        // to the target's base image: it goes back to the image it named before, so the legacy installation's apps start
        // from their own base again (R4 deploy package Q6; images are never removed, only tags move). Never blocks R-a: a
        // legacy base that is gone anyway leaves `aura-base` untagged, so the legacy kernel builds its own base at boot
        // (as with no image at all), never runs its apps on the target's.
        if (p.tagged === null && await inspect(ops, 'image', plan.target.shellImage)) must(await ops.docker(['rmi', '--no-prune', plan.target.shellImage]), `untagging ${plan.target.shellImage}`);
        const keep = legacyBaseTag(journal().id);
        if (p.base && (await inspect(ops, 'image', BASE_TAG))?.Id !== p.base) {
          if (await inspect(ops, 'image', p.base)) must(await ops.docker(['tag', p.base, BASE_TAG]), `restoring ${BASE_TAG}`);
          else {
            const r = await ops.docker(['rmi', '--no-prune', BASE_TAG]);
            console.error(`migrate-d121: R-a: the legacy base image ${p.base.slice(7, 19)} is gone; ${BASE_TAG} ${r.status === 0 ? 'untagged: the legacy kernel builds its base again at boot' : `could not be untagged (${(r.stderr || r.stdout).trim().slice(0, 200)}): remove the tag by hand`}`);
          }
        }
        if ((await inspect(ops, 'image', keep))?.Id === p.base) await ops.docker(['rmi', '--no-prune', keep]);
      },
    },
    {
      id: 'retag-images',
      capture: async () => ({ tagged: (await inspect(ops, 'image', plan.target.shellImage))?.Id ?? null }),
      apply: async () => {
        const cur = (await inspect(ops, 'image', plan.target.shellImage))?.Id ?? null;
        if (cur === plan.target.imageId) return { ref: plan.target.shellImage, id: cur };
        if (!await inspect(ops, 'image', plan.target.imageId)) throw new Error(`image ${plan.target.imageId.slice(7, 19)} is gone`);
        must(await ops.docker(['tag', plan.target.imageId, plan.target.shellImage]), `tagging ${plan.target.shellImage}`);
        return { ref: plan.target.shellImage, id: plan.target.imageId };
      },
      revert: async (p) => {
        if (p.tagged === null && (await inspect(ops, 'image', plan.target.shellImage))?.Id === plan.target.imageId) must(await ops.docker(['rmi', '--no-prune', plan.target.shellImage]), `untagging ${plan.target.shellImage}`);
      },
    },
    {
      id: 'project',
      // Developer: the checkout's .env as it was (restored by R-a); Normal: nothing outside the new volume.
      capture: async () => (dev ? { dotenv: readDotenv(plan) } : {}),
      apply: async () => {
        const q = pre('quiesce');
        const vol = plan.target.dataVolume;
        if (dev) {
          writeDotenv(ops, plan, dotenvText(plan, readDotenv(plan)?.text ?? ''));
          // The checkout moved to another revision: its packages' dist are the legacy build. The Developer boot builds
          // only on request (os/boot.sh BUILD_REQUEST, what the Developer-Mode updater leaves, SelfUpdater
          // bootBuildRequestFile); without it the first boot crash-looped on stale dist (vm2 run 20261202-050637-vm2).
          await writeToVolume(ops, plan, vol, 'aura/boot/build-requested', `d121-migration ${journal().id} ${new Date(ops.now()).toISOString()}\n`, '644');
          // D117.6/7: the target's docker-compose.yml requires AURA_BIND / AURA_PROOT_HOST in .env; an install from
          // before D117.6 has none (live, vm2 2026-12-02: "required variable AURA_BIND is missing"). The target's own
          // tool records them from the legacy shell (its published port, AURA_USE_PROOT), as the live deploy requirement
          // says; nothing to do when both are recorded. R-a restores the captured .env exactly.
          const devEnv = join(plan.legacy.checkout, 'os', 'developer-env.sh');
          if (existsSync(devEnv)) {
            must(await ops.sh([devEnv, 'record', '--dir', plan.legacy.checkout, '--container', plan.legacy.shell.id]), 'recording the deployment decisions (os/developer-env.sh record)');
            const o = ops.ownerOf(plan.legacy.checkout);
            if (typeof process.getuid === 'function' && process.getuid() === 0) chownSync(dotenvPath(plan), o.uid, o.gid);
          }
        }
        else {
          await writeToVolume(ops, plan, vol, 'aura/release/compose.env', composeEnvText(plan), '644');
          const ptr = { current: plan.release, previous: plan.legacy.current, jobId: `migration-${plan.inventoryId.slice(0, 12)}`, switchedAt: new Date(ops.now()).toISOString() };
          await writeToVolume(ops, plan, vol, 'aura/release/pointer.json', `${JSON.stringify(ptr, null, 2)}\n`, '644');
        }
        // The claimed instances that ran come back through the kernel's respawn record (normal resolve; services
        // and autoStart apps the kernel starts anyway are skipped there, a disabled or reinstalled app is not respawned).
        let rec = { v: 1, entries: [] };
        try { const r = JSON.parse(readFileSync(join(dataDir, 'aura/runtime-respawn.json'), 'utf8')); if (r?.v === 1 && Array.isArray(r.entries)) rec = r; } catch { /* none */ }
        const have = new Set(rec.entries.map((e) => e.formerInstanceId));
        const ran = new Set((q?.workloads ?? []).filter((w) => w.running).map((w) => w.id));
        for (const w of plan.workloads) {
          if (w.kind !== 'instance' || w.pool || !w.app || !w.instanceId || !ran.has(w.id) || have.has(w.instanceId)) continue;
          rec.entries.push({ installationId: null, appId: w.app, formerInstanceId: w.instanceId, state: 'started', ...(w.owner ? { owner: w.owner } : {}) });
        }
        await writeToVolume(ops, plan, vol, 'aura/runtime-respawn.json', JSON.stringify(rec), '644');
        await writeToVolume(ops, plan, vol, `${MIGRATION_DIR}/${journal().id}.claim.json`, `${JSON.stringify({ v: 1, journalId: journal().id, systemId: plan.systemId, scope: plan.scope, volumes: plan.volumes, workloads: plan.workloads.map(({ evidence: _e, ...w }) => w), networks: plan.networks }, null, 1)}\n`);
        return { respawn: rec.entries.length };
      },
      revert: async (p) => {
        // Everything it wrote on the new volume goes with copy-volumes' revert; the Developer .env comes back exactly.
        if (dev && p) {
          if (p.dotenv) writeDotenv(ops, plan, p.dotenv.text, p.dotenv.mode);
          else rmSync(dotenvPath(plan), { force: true });
        }
      },
    },
    {
      id: 'first-boot',
      capture: async () => ({
        legacyName: ((await inspect(ops, 'container', plan.legacy.shell.id))?.Name ?? '').replace(/^\//, ''),
        networkExisted: (await ops.docker(['network', 'inspect', plan.target.network])).status === 0,
        // The compose project's own networks that already existed (Developer: compose also makes `<project>_default`).
        projectNetworks: dev ? must(await ops.docker(['network', 'ls', '-q', '--no-trunc', '--filter', `label=com.docker.compose.project=${plan.target.project}`]), 'listing the project networks').trim().split('\n').filter(Boolean) : [],
        // The networks already labelled as this installation's (the new kernel makes more at its first boot: the
        // Terminal's per-user networks, vm2 run 20261202-065931-vm2); R-a removes the ones it made.
        ownedNetworks: must(await ops.docker(['network', 'ls', '--filter', `label=aura.system-id=${plan.systemId}`, '--format', '{{.Name}}']), 'listing the installation\'s networks').trim().split('\n').filter(Boolean),
      }),
      apply: async (p) => {
        const legacyAside = `${plan.legacy.shell.name}-d121-legacy`;
        if (plan.target.renameLegacyShell && ((await inspect(ops, 'container', plan.legacy.shell.id))?.Name ?? '').replace(/^\//, '') === plan.target.containerName) {
          must(await ops.docker(['rename', plan.legacy.shell.id, legacyAside]), 'moving the legacy shell aside');
        }
        const since = new Date(ops.now()).toISOString();
        let id = await findNewShell(ops, plan);
        if (!id || !running(await inspect(ops, 'container', id))) {
          const c = compose();
          // O3: the installation network, labelled, before `up` (as release-ctl.sh up does); another's fails closed.
          const held = await ops.docker(['network', 'inspect', '-f', '{{index .Labels "aura.system-id"}}', plan.target.network]);
          // Developer: the checkout's compose file owns the network (name aura-<scope>-net, the ownership labels): compose
          // creates it and refuses one it did not create (vm2 run 20261202-040123-vm2), so only the collision check here.
          if (held.status !== 0 && dev) { /* compose creates it */ } else if (held.status !== 0) {
            const l = ownershipLabels(plan.systemId, 'network', 'net');
            must(await ops.docker(['network', 'create', '--driver', 'bridge', ...Object.entries(l).flatMap(([k, x]) => ['--label', `${k}=${x}`]), plan.target.network]), `creating ${plan.target.network}`);
          } else if (held.stdout.trim() !== plan.systemId) throw new Error(`${plan.target.network} exists and is not this installation's network (runtime-ownership-collision)`);
          must(await ops.docker([...c.args, 'up', '-d', '--no-build', 'aura-os'], { timeoutMs: 600_000, env: c.env }), 'starting the new shell');
          id = await findNewShell(ops, plan);
        }
        if (!id) throw new Error('the new shell did not appear');
        await wait('the new kernel', bootTimeoutMs, async () => { const h = await healthOf(ops, plan, id, p.started ?? since); return h.failed ? (() => { throw new Error(h.failed); })() : { ok: h.ok, why: (h.waiting ?? []).join(', ') }; });
        return { shellId: id, legacyAside: plan.target.renameLegacyShell ? legacyAside : null };
      },
      revert: async (p, post) => {
        await removeNewWorkloads();
        const id = post?.shellId ?? await findNewShell(ops, plan);
        if (id && id !== plan.legacy.shell.id) {
          await ops.docker(['stop', '-t', '60', id], { timeoutMs: 120_000 });
          if (await inspect(ops, 'container', id)) must(await ops.docker(['rm', id]), 'removing the new shell');
        }
        const cur = ((await inspect(ops, 'container', plan.legacy.shell.id))?.Name ?? '').replace(/^\//, '');
        if (p.legacyName && cur && cur !== p.legacyName) must(await ops.docker(['rename', plan.legacy.shell.id, p.legacyName]), 'giving the legacy shell its name back');
        if (dev) {
          // The compose project's networks the job's `up` made (`<project>_default` carries no ownership label).
          const had = new Set(p.projectNetworks ?? []);
          for (const n of must(await ops.docker(['network', 'ls', '-q', '--no-trunc', '--filter', `label=com.docker.compose.project=${plan.target.project}`]), 'listing the project networks').trim().split('\n').filter(Boolean)) {
            // Best effort: a leftover network never blocks the legacy installation's return (R-a must finish); the
            // e2e check lists any that stays.
            if (!had.has(n) && n !== plan.target.network) { const r = await ops.docker(['network', 'rm', n]); if (r.status !== 0) console.error(`migrate-d121: R-a left the project network ${n.slice(0, 12)}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`); }
          }
        }
        // Networks the new kernel made at its first boot (labelled with the NEW systemId, which nothing else carries):
        // best effort, like the project's networks.
        if (p.ownedNetworks) {
          const had = new Set(p.ownedNetworks);
          const ls = await ops.docker(['network', 'ls', '--filter', `label=aura.system-id=${plan.systemId}`, '--filter', 'label=aura.managed-by=auraos', '--format', '{{.Name}}']);
          for (const name of ls.status === 0 ? ls.stdout.trim().split('\n').filter(Boolean) : []) {
            if (had.has(name) || name === plan.target.network) continue;
            const r = await ops.docker(['network', 'rm', name]);
            if (r.status !== 0) console.error(`migrate-d121: R-a left the network ${name}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
          }
        }
        if (!p.networkExisted) {
          const held = await ops.docker(['network', 'inspect', '-f', '{{index .Labels "aura.system-id"}}', plan.target.network]);
          if (held.status === 0 && held.stdout.trim() === plan.systemId) must(await ops.docker(['network', 'rm', plan.target.network]), `removing ${plan.target.network}`);
        }
      },
    },
    {
      id: 'recreate',
      // adopt apply (D-6 / lead decision): the claimed instances that ran run again, owned by this installation.
      capture: async () => {
        const ran = new Set((pre('quiesce')?.workloads ?? []).filter((w) => w.running).map((w) => w.id));
        const expected = {};
        for (const w of plan.workloads) if (w.kind === 'instance' && !w.pool && w.app && ran.has(w.id)) { const k = `${w.app}|${w.owner ?? ''}`; expected[k] = (expected[k] ?? 0) + 1; }
        return { expected };
      },
      apply: async (p) => {
        const got = await wait('recreating the claimed instances', recreateTimeoutMs, async () => {
          const have = {};
          for (const id of await ownedContainers(ops, plan)) {
            const ins = await inspect(ops, 'container', id);
            const l = ins?.Config?.Labels ?? {};
            if (!running(ins) || l['aura.kind'] !== 'instance') continue;
            const k = `${l['aura.app'] ?? ''}|${l['aura.owner'] ?? ''}`;
            (have[k] ??= []).push(id);
          }
          const missing = Object.entries(p.expected).filter(([k, n]) => (have[k]?.length ?? 0) < n).map(([k, n]) => `${k.replace(/\|$/, '')} (${have[k]?.length ?? 0}/${n})`);
          return { ok: missing.length === 0, why: `missing ${missing.join(', ')}`, have };
        });
        const legacyRunning = [];
        for (const w of plan.workloads) if (running(await inspect(ops, 'container', w.id))) legacyRunning.push(w.id);
        if (legacyRunning.length) throw new Error(`legacy workloads run again: ${legacyRunning.map((x) => x.slice(0, 12)).join(', ')}`);
        return { recreated: Object.fromEntries(Object.keys(p.expected).map((k) => [k, got.have[k] ?? []])) };
      },
      revert: async () => { await removeNewWorkloads(); },
    },
  ];
  return stepsOf(plan).map((sid) => defs.find((d) => d.id === sid));
}

// ── the Developer checkout's .env ─────────────────────────────────────────────
const IDENTITY_KEYS = /^(AURA_SYSTEM_ID|AURA_SCOPE|COMPOSE_PROJECT_NAME)=/;
export const dotenvPath = (plan) => join(plan.legacy.checkout, '.env');

/** The .env as it is: { text, mode } or null when there is none. */
export function readDotenv(plan) {
  try { const f = dotenvPath(plan); return { text: readFileSync(f, 'utf8'), mode: statSync(f).mode & 0o777 }; } catch { return null; }
}

/** The new .env: every other key kept in order, then the identity (as install.sh writes it). */
export function dotenvText(plan, prior) {
  const keep = prior.split('\n').filter((l) => l !== '' && !IDENTITY_KEYS.test(l));
  return [...keep, `AURA_SYSTEM_ID=${plan.systemId}`, `AURA_SCOPE=${plan.scope}`, `COMPOSE_PROJECT_NAME=${plan.target.project}`, ''].join('\n');
}

/** Atomic write in the checkout, owned by the checkout's owner. */
function writeDotenv(ops, plan, text, mode = 0o644) {
  const f = dotenvPath(plan);
  const tmp = `${f}.d121-${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  const o = ops.ownerOf(plan.legacy.checkout);
  if (typeof process.getuid === 'function' && process.getuid() === 0) chownSync(tmp, o.uid, o.gid);
  renameSync(tmp, f);
}

export function composeEnvText(plan) {
  const env = {
    ...plan.target.env, COMPOSE_PROJECT_NAME: plan.target.project, AURA_APP_DATA_VOLUME: plan.target.dataVolume,
    AURA_SHELL_IMAGE: plan.target.shellImage, ...(plan.target.baseImage ? { AURA_BASE_IMAGE: plan.target.baseImage } : {}),
    AURA_RELEASE: plan.release, AURA_SYSTEM_ID: plan.systemId, AURA_SCOPE: plan.scope,
  };
  for (const [k, v] of Object.entries(env)) if (!/^[A-Za-z0-9_.:@/+-]*$/.test(String(v))) throw new Error(`refusing a compose.env value for ${k}`);
  return Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join('');
}

// ── the job ──────────────────────────────────────────────────────────────────

async function journalModule() {
  // The shared step journal (D116 M-f), from this release tree's built core (@aura/core/step-journal).
  return import(new URL('../../packages/core/dist/system/stepJournal.js', import.meta.url).href);
}

const dirOf = (dataDir) => join(dataDir, MIGRATION_DIR);
const planFile = (dataDir, id) => join(dirOf(dataDir), `${id}.plan.json`);

export function readPlan(dataDir, id) {
  if (!/^d121-[0-9a-f]{12}$/.test(id ?? '')) refuse('invalid-id', `not a migration id: ${id}`);
  try { return JSON.parse(readFileSync(planFile(dataDir, id), 'utf8')); } catch { throw new MigrationError('no-plan', `no plan ${id} under ${dirOf(dataDir)}`); }
}

/** Writes the plan next to the journal (0600 in 0700). Same id + digest twice: the same file. */
export function savePlan(dataDir, made) {
  mkdirSync(dirOf(dataDir), { recursive: true, mode: 0o700 });
  const f = planFile(dataDir, made.id);
  if (existsSync(f) && readPlan(dataDir, made.id).planDigest !== made.planDigest) refuse('plan-exists', `plan ${made.id} exists with another digest`);
  writeJsonDurable(f, made, { mode: 0o600 });
  return made;
}

/** Mirrors the journal onto the new data volume (best effort while it does not exist yet). */
async function mirror(ops, plan, view) {
  try {
    if (!await inspect(ops, 'volume', plan.target.dataVolume)) return;
    await writeToVolume(ops, plan, plan.target.dataVolume, `${MIGRATION_DIR}/${view.id}.json`, `${JSON.stringify(view, null, 1)}\n`);
  } catch (e) { console.error(`migrate-d121: journal mirror: ${e.message}`); }
}

/** The kernel's acceptance record on the new volume, or null. */
export async function acceptanceOf(ops, plan, id) {
  if (!await inspect(ops, 'volume', plan.target.dataVolume)) return null;
  const t = await readFromVolume(ops, plan, plan.target.dataVolume, `${MIGRATION_DIR}/${id}.accepted.json`);
  try { return t ? JSON.parse(t) : null; } catch { return null; }
}

/**
 * A killed job leaves its helper running (a copy keeps writing the target, a manifest keeps reading): before a resume
 * or R-a, this installation's own migration helpers (labels: system-id, kind helper, logical migration-d121-*) go.
 */
async function removeStaleHelpers(ops, plan) {
  const ids = must(await ops.docker(['ps', '-aq', '--no-trunc', '--filter', `label=aura.system-id=${plan.systemId}`, '--filter', 'label=aura.kind=helper']), 'listing migration helpers').trim().split('\n').filter(Boolean);
  for (const id of ids) {
    const l = (await inspect(ops, 'container', id))?.Config?.Labels ?? {};
    if (String(l['aura.logical'] ?? '').startsWith('migration-d121-')) must(await ops.docker(['rm', '-f', id]), `removing the stale helper ${id.slice(0, 12)}`);
  }
}

export async function run(dataDir, { id, planDigest, ops = dockerOps(), lock = true, ...opts }) {
  const made = readPlan(dataDir, id);
  if (planDigest !== made.planDigest) refuse('plan-changed', `plan ${id} has digest ${made.planDigest}, not the approved ${planDigest}`);
  const { StepJournal } = await journalModule();
  const dir = dirOf(dataDir);
  let j;
  try { j = StepJournal.open(dir, id); } catch { j = StepJournal.create(dir, { kind: MIGRATION_KIND, id, planDigest: made.planDigest, steps: [...stepsOf(made.plan)] }); }
  // A finished job resumed again is a no-op (the mirror may have missed its last state).
  if (j.view().state === 'applied' || j.view().state === 'finalized') { await mirror(ops, made.plan, j.view()); return j.view(); }
  const held = lock ? await takeLock(dataDir, id, ops) : null;
  try {
    await removeStaleHelpers(ops, made.plan);
    const defs = steps(made.plan, ops, { journal: () => j.view(), dataDir, ...opts });
    try { return await j.run(made.planDigest, defs); }
    finally { await mirror(ops, made.plan, j.view()); }
  } finally { held?.release(); }
}

export async function rollback(dataDir, { id, ops = dockerOps(), lock = true, ...opts }) {
  const made = readPlan(dataDir, id);
  const { StepJournal } = await journalModule();
  const j = StepJournal.open(dirOf(dataDir), id);
  if (j.view().state === 'finalized') refuse('accepted', `migration ${id} is accepted and finalized: roll forward (a fix release); a D70 restore is the last resort`);
  const acc = await acceptanceOf(ops, made.plan, id);
  if (acc) refuse('accepted', `the owner accepted migration ${id} (${acc.acceptedAt}): no rollback after acceptance (roll forward; D70 restore as the last resort)`);
  const held = lock ? await takeLock(dataDir, id, ops) : null;
  try {
    await removeStaleHelpers(ops, made.plan);
    const defs = steps(made.plan, ops, { journal: () => j.view(), dataDir, ...opts });
    const out = await j.rollback(defs);
    await mirror(ops, made.plan, out);
    return out;
  } finally { held?.release(); }
}

/**
 * The acceptance report (OQ-11): completion, integrity, ownership, readiness, rollback availability, and the
 * ambiguous resources (identity, evidence, reason) the owner decides per item. Read-only on Docker; written to
 * the new volume (the kernel reads it there) and next to the journal.
 */
export async function report(dataDir, { id, ops = dockerOps(), quick = false }) {
  const made = readPlan(dataDir, id);
  const plan = made.plan;
  const { StepJournal } = await journalModule();
  const j = StepJournal.open(dirOf(dataDir), id).view();
  const step = (s) => j.steps.find((x) => x.id === s);
  const checks = [];
  const check = (cid, ok, detail) => checks.push({ id: cid, ok: Boolean(ok), detail });

  check('completion', j.state === 'applied' && j.steps.every((s) => s.state === 'applied'), `journal ${j.state}: ${j.steps.map((s) => `${s.id}=${s.state}`).join(', ')}`);
  const copied = step('copy-volumes')?.post?.volumes ?? [];
  check('integrity', copied.length === plan.volumes.length && copied.every((v) => /^[0-9a-f]{64}$/.test(v.digest)),
    copied.map((v) => `${v.from} → ${v.to}: manifest ${v.digest?.slice(0, 12)} (${v.entries} entries) equal on both sides`).join('; ') || 'no verified copy');
  const shellId = step('first-boot')?.post?.shellId ?? await findNewShell(ops, plan);
  const shell = shellId ? await inspect(ops, 'container', shellId) : null;
  const legacyRunning = [];
  for (const w of plan.workloads) if (running(await inspect(ops, 'container', w.id))) legacyRunning.push(w.name);
  const rec = step('recreate')?.post?.recreated ?? null;
  check('ownership', rec !== null && !legacyRunning.length && !running(await inspect(ops, 'container', plan.legacy.shell.id)),
    rec === null ? 'the claimed workloads are not recreated' : legacyRunning.length ? `legacy workloads run: ${legacyRunning.join(', ')}`
      : `recreated under ${plan.systemId}: ${Object.entries(rec).map(([k, v]) => `${k.replace(/\|$/, '')} ×${v.length}`).join(', ') || 'none ran'}; legacy stopped`);
  const h = shell && running(shell) ? await healthOf(ops, plan, shellId, null) : { ok: false, waiting: ['the new shell is not running'] };
  check('readiness', h.ok, h.ok ? `kernel ready (systemId ${h.systemId ?? '?'})` : `waiting: ${(h.waiting ?? []).join(', ')}${h.failed ? `; ${h.failed}` : ''}`);
  const legacyShell = await inspect(ops, 'container', plan.legacy.shell.id);
  const legacyVols = [];
  for (const v of plan.volumes) legacyVols.push({ v, here: Boolean(await inspect(ops, 'volume', v.from)) });
  let intact = legacyVols.every((x) => x.here);
  let detail = intact ? 'legacy volumes present' : `legacy volumes missing: ${legacyVols.filter((x) => !x.here).map((x) => x.v.from).join(', ')}`;
  if (intact && !quick) {
    const changed = [];
    for (const v of copied) if ((await manifestOf(ops, plan, v.from, 'manifest')).digest !== v.digest) changed.push(v.from);
    intact = !changed.length;
    detail = intact ? 'legacy volumes unchanged since the copy (manifest re-verified)' : `legacy volumes changed since the copy: ${changed.join(', ')}`;
  }
  check('rollback-available', Boolean(legacyShell) && intact && j.state !== 'finalized', `${legacyShell ? 'legacy shell kept (stopped)' : 'legacy shell missing'}; ${detail}; R-a: release-ctl.sh migrate-d121 rollback ${id}`);

  const body = {
    v: 1, journalId: id, planDigest: made.planDigest, inventoryId: plan.inventoryId, systemId: plan.systemId, release: plan.release,
    generatedAt: new Date(ops.now()).toISOString(), checks, ok: checks.every((c) => c.ok),
    ambiguous: plan.ambiguous.map((a) => ({ ...a, decisions: ['adopt', 'manual-removal'] })),
    legacy: { shell: plan.legacy.shell, volumes: plan.volumes.map((v) => v.from), networks: plan.networks.map((n) => n.name), workloads: plan.workloads.map((w) => ({ id: w.id, name: w.name, kind: w.kind })) },
  };
  const out = { ...body, reportDigest: digestOf(body) };
  const text = `${JSON.stringify(out, null, 1)}\n`;
  writeJsonDurable(join(dirOf(dataDir), `${id}.report.json`), out, { mode: 0o600 });
  if (await inspect(ops, 'volume', plan.target.dataVolume)) await writeToVolume(ops, plan, plan.target.dataVolume, `${MIGRATION_DIR}/${id}.report.json`, text);
  return out;
}

/** Ends the rollback window: only with the kernel's acceptance record for exactly this plan (never inferred). */
export async function finalize(dataDir, { id, ops = dockerOps() }) {
  const made = readPlan(dataDir, id);
  const acc = await acceptanceOf(ops, made.plan, id);
  if (!acc) refuse('not-accepted', `migration ${id} has no owner acceptance: aura runtime migration accept ${id} (fresh authentication) first`);
  if (acc.journalId !== id || acc.planDigest !== made.planDigest) refuse('acceptance-mismatch', `the acceptance record names another plan (${acc.planDigest})`);
  const { StepJournal } = await journalModule();
  const j = StepJournal.open(dirOf(dataDir), id);
  if (j.view().state === 'finalized') return j.view();
  const out = j.finalize();
  await mirror(ops, made.plan, out);
  return out;
}

export function status(dataDir) {
  const dir = dirOf(dataDir);
  let names = [];
  try { names = readdirSync(dir); } catch { names = []; }
  return names.filter((n) => /^d121-[0-9a-f]{12}\.json$/.test(n)).map((n) => {
    try { const j = JSON.parse(readFileSync(join(dir, n), 'utf8')); return { id: j.id, state: j.state, createdAt: j.createdAt, steps: j.steps.map((s) => `${s.id}=${s.state}`) }; } catch { return { id: n, state: 'unreadable' }; }
  });
}

async function takeLock(dataDir, id, ops) {
  const file = layout(dataDir).lock;
  // A killed job's ctl container (docker kill) is proved gone right away, so its resume does not wait out the
  // heartbeat (STALE_MS). Only exactly that holder, and only when Docker says its container is absent or stopped.
  const cur = readLock(file);
  const gone = cur ? await holderContainerGone(ops, cur) : false;
  const holderGone = (h) => gone && h.jobId === cur.jobId && h.at === cur.at && h.container === cur.container;
  try { return acquireLock(file, { jobId: newJobId(), by: `release.migrate-d121.${id}`, autoHeartbeat: true, holderGone }); }
  catch (e) { if (e instanceof LockError) refuse('locked', e.message); throw e; }
}

/** The lock holder ran in another container that no longer runs (inspect: no such container, or not running). */
export async function holderContainerGone(ops, h, self = selfIdentity()) {
  if (typeof h?.container !== 'string' || !/^[0-9a-f]{64}$/.test(h.container) || h.container === self.container) return false;
  const r = await ops.docker(['container', 'inspect', '-f', '{{.State.Running}}', h.container]);
  if (r.status !== 0) return /no such (container|object)/i.test(r.stderr ?? ''); // any other error: not proved gone
  return r.stdout.trim() === 'false';
}

// ── CLI ──────────────────────────────────────────────────────────────────────

/**
 * The Developer checkout's git facts for the plan (read-only, as the checkout's owner): HEAD, its branch, whether the
 * target commit is there and a fast-forward of HEAD, and the target's docker-compose.yml. The ctl container must
 * mount the checkout at its host path.
 */
export async function checkoutFacts(ops, dir, target) {
  let owner;
  try { owner = ops.ownerOf(dir); } catch { refuse('checkout-unreadable', `the checkout ${dir} is not mounted here (mount it at its host path)`); }
  const g = (args) => ops.git(dir, args, owner);
  const head = (await g(['rev-parse', 'HEAD'])).stdout.trim();
  const ref = (await g(['symbolic-ref', '-q', 'HEAD'])).stdout.trim() || null;
  const hasTarget = COMMIT.test(target ?? '') && (await g(['cat-file', '-e', `${target}^{commit}`])).status === 0;
  const fastForward = hasTarget && (await g(['merge-base', '--is-ancestor', head, target])).status === 0;
  const composeFile = hasTarget ? (await g(['show', `${target}:docker-compose.yml`])).stdout : null;
  // Tracked uncommitted changes (read-only: no index refresh). The checkout step refuses them anyway; refusing at
  // plan time keeps a dirty checkout from costing a quiesce + R-a (the window captures owner work first, OWNER_WIP).
  const dirty = (await g(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no'])).stdout.trim() !== '';
  return { head, ref, hasTarget, fastForward, composeFile, dirty };
}

function flag(argv, name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; }

export async function main(argv = process.argv.slice(2), ops = dockerOps()) {
  const [cmd] = argv;
  const dataDir = flag(argv, '--data') ?? process.env.AURA_DATA_DIR ?? '/data';
  const id = flag(argv, '--id');
  const print = (o) => process.stdout.write(`${JSON.stringify(o, null, 2)}\n`);
  try {
    switch (cmd) {
      case 'plan': {
        const inventory = JSON.parse(readFileSync(flag(argv, '--inventory'), 'utf8'));
        const release = flag(argv, '--release');
        assertReleaseId(release);
        const relDir = layout(dataDir).release(release);
        const releaseRecord = JSON.parse(readFileSync(join(relDir, 'release.json'), 'utf8'));
        const envText = (() => { try { return readFileSync(join(dataDir, 'aura/release/compose.env'), 'utf8'); } catch { return ''; } })();
        const composeEnv = Object.fromEntries(envText.split('\n').map((l) => /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
        const ptr = (() => { try { return JSON.parse(readFileSync(layout(dataDir).pointer, 'utf8')); } catch { return null; } })();
        const nm = composeEnv.COMPOSE_PROJECT_NAME ? `${composeEnv.COMPOSE_PROJECT_NAME}_aura-node-modules` : null;
        // The claimed containers' labels (app, owner), read once before the (pure) plan.
        const inspected = new Map();
        for (const inv of Array.isArray(inventory?.inventories) ? inventory.inventories : [inventory]) {
          for (const i of inv?.claim?.items ?? []) {
            const cid = String(i.ref ?? '').replace(/^container:/, '');
            if (String(i.ref ?? '').startsWith('container:')) inspected.set(cid, await inspect(ops, 'container', cid));
          }
        }
        // No Normal-layout compose.env: the Developer layout, from the legacy shell (the one own shell of the claim).
        let developer = null;
        if (!composeEnv.COMPOSE_PROJECT_NAME) {
          const shells = [...inspected.values()].filter((i) => i && developerSource(i) && (i.Config?.Labels?.['com.docker.compose.service'] === 'aura-os'));
          const src = shells.length === 1 ? developerSource(shells[0]) : null;
          if (src) developer = { ...src, ...await checkoutFacts(ops, src.checkout, releaseRecord?.commit) };
        }
        const made = planFrom(inventory, {
          release, releaseRecord, legacyCurrent: ptr?.current ?? null, composeEnv, developer,
          composeFile: developer ? null : readFileSync(join(relDir, 'docker-compose.release.yml'), 'utf8'),
          imageId: (await inspect(ops, 'image', releaseRecord?.images?.shell ?? ''))?.Id ?? null,
          inspect: (cid) => inspected.get(cid) ?? null,
          nodeModulesVolume: nm && await inspect(ops, 'volume', nm) ? nm : null,
        });
        print(savePlan(dataDir, made));
        return 0;
      }
      case 'run': print(await run(dataDir, { id, planDigest: flag(argv, '--plan-digest'), ops })); return 0;
      case 'rollback': print(await rollback(dataDir, { id, ops })); return 0;
      case 'report': { const r = await report(dataDir, { id, ops, quick: argv.includes('--quick') }); print(r); return r.ok ? 0 : 1; }
      case 'finalize': print(await finalize(dataDir, { id, ops })); return 0;
      case 'status': print(status(dataDir).filter((s) => !id || s.id === id)); return 0;
      default:
        console.error('usage: migrate-d121.mjs plan|run|status|rollback|report|finalize --data D [--id J] …');
        return 64;
    }
  } catch (e) {
    print({ ok: false, code: e.code ?? 'failed', message: e.message });
    return e.exit ?? 1;
  }
}

// release-ctl.sh runs it as /workspace/os/release/… with /workspace a symlink to the release tree: compare real paths
// (import.meta.url is the resolved one), else the CLI silently does nothing (vm2 2026-12-02: `plan` printed nothing, exit 0).
const invokedPath = (() => { try { return process.argv[1] ? realpathSync(process.argv[1]) : null; } catch { return null; } })();
if (invokedPath && realpathSync(fileURLToPath(import.meta.url)) === invokedPath) process.exitCode = await main();
