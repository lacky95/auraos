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
//                  installation's labels (and, with O6, scoped names); the legacy containers stay stopped. An app
//                  that is not back at the deadline is named in the report; it never fails the switch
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
//                  image is the checkout's `development` stage, `aura-<scope>-shell:dev`)
//   first-boot     `docker compose -p aura-<scope> --project-directory <checkout> up -d --no-build aura-os`
//
// Every step runs on the shared step journal (D116 M-f: `system/stepJournal.ts`, one mechanism, own
// kind/dir/plan/finalize) at /data/aura/runtime/migration-d121/<id>.json on the LEGACY volume (it survives
// a failed new boot), mirrored onto the new volume after every transition. A crash resumes from the last
// applied step (each apply is idempotent from its captured pre-state).
//
// Rollback R-a (before acceptance only): newest step first — stop the new shell and remove the new
// installation's workloads (else the old code, which still adopts by `aura-` prefix, would take them),
// remove the new shell, give the legacy shell its name back, untag, remove the new volumes, start the
// legacy shell. The legacy volumes were never written, so the DATA from before the switch comes back exactly; every change
// made on the new installation since then is lost (`plan` and the accept dialog say so). Running apps do not all come
// back: a legacy app container is `--rm`, so quiesce's stop removed it. The legacy kernel starts its services, its
// autoStart apps and the PRoot apps of its respawn record; every other app stays closed until it is opened again
// (`rollback` names the app containers that ran). They are not started from here: that would need a write to the
// legacy volume, the one thing R-a relies on being unchanged.
//
// Acceptance (OQ-11 (a), never inferred): `report` verifies completion, integrity, ownership, readiness
// and rollback availability and lists every ambiguous resource with its identity, evidence and reason, and every
// claimed instance that ran and is not back (app id unknown or contradictory, a preview, or not running); PRoot apps
// from the legacy respawn record are checked the same way. It counts again when it runs (`countedAt`), from what the new
// kernel records as started (healthy), never from what `recreate` saw. It is written to the new volume. The OWNER accepts exactly that report through the kernel
// (`aura runtime migration accept`, permission `runtime.migration.accept`, fresh authentication, a
// decision per ambiguous item); the kernel writes the acceptance record. Only then `finalize` ends the
// rollback window (StepJournal.finalize). After it: roll forward, D70 restore as the last resort, no
// reverse tool (OQ-5 (a)). Legacy resources stay until the A4 cleanup (OQ-6 (a)).
//
// Before `plan`, the target release is built onto the LEGACY volume, next to the running installation, with the
// target's own release builder (builder.mjs `build`, in its runner image as install.sh runs it; never with
// --first-install: that writes a pointer). A legacy installation (0.0.x) follows no release line, so the step names
// the exact signed version; without it the build is refused (`line-no-line`) and says which one to name:
//   builder.mjs build --data-root /data --data-volume <legacy volume> --fetch-from <source> --channel signed
//                     --ref v<version> --key <release key .pub> --infra <file> --no-series
// The `id` it prints is the <id> of `release-ctl.sh migrate-d121` and `inventory`.
//
// CLI (JSON on stdout; exit 0 ok, 1 failed, 3 refused, 64 usage):
//   migrate-d121.mjs plan     --data D --inventory F --release R      the plan from an approved D-4 inventory (refused below
//                                                                    the target's supported upgrade floor: floor.mjs, code min-from)
//   migrate-d121.mjs run      --data D --id J --plan-digest P         run or resume (holds the activation lock)
//   migrate-d121.mjs status   --data D [--id J]
//   migrate-d121.mjs rollback --data D --id J                         R-a; refused once accepted. Loses every change made since the switch;
//                                                                    names the app containers it does not start again
//   migrate-d121.mjs report   --data D --id J                         the acceptance report (written to the new volume)
//   migrate-d121.mjs finalize --data D --id J                         only after the kernel's acceptance record
import { createHash } from 'node:crypto';
import { chownSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { throwawayArgs } from './container.mjs';
import { RELEASE_BUILD_LIMITS } from './limits.mjs';
import { assertReleaseId, layout, newJobId } from './layout.mjs';
import { LockError, acquireLock, readLock, selfIdentity } from './lock.mjs';
import { writeJsonDurable } from './durable.mjs';
import { isMainModule } from '../main-module.mjs';
import { run as runProc } from './proc.mjs';
import { BOOT_STATUS, healthFromStatus } from './activate.mjs';
import { FloorError, effectiveFloor, floorRefusal, packageVersion, treeFloor } from './floor.mjs';

export const MIGRATION_KIND = 'd121-switch';
/** Relative to a data root (legacy: the journal; new: its mirror, the report, the kernel's acceptance record). */
export const MIGRATION_DIR = 'aura/runtime/migration-d121';
export const STEPS = Object.freeze(['quiesce', 'copy-volumes', 'retag-images', 'project', 'first-boot', 'recreate']);
/** The Developer layout's steps (see the header). */
export const DEV_STEPS = Object.freeze(['quiesce', 'checkout', 'copy-volumes', 'project', 'build', 'first-boot', 'recreate']);
export const stepsOf = (plan) => (plan.layout === 'developer' ? DEV_STEPS : STEPS);
/** Disk headroom the copy needs on the volumes' filesystem: 1.2 × the source's bytes (PLAN L2 disk check). */
export const DISK_FACTOR_PCT = 120;
/** The checkout's shared base image tag (docker-compose.yml service aura-base, `image: aura-base`). */
export const BASE_IMAGE = 'aura-base';
/**
 * Q6: the keep-tag of the pre-window aura-base image for journal `jid`, set before the build re-points aura-base.
 * Docker 29's containerd image store DROPS an image whose only tag a build moves away (no dangling copy is kept;
 * vm6 run 20261213-102256-vm6, probed on vm6: `docker build -t x` twice → the first image is "No such image"; a plain
 * `docker tag` keeps it dangling, and `docker image prune` removes a dangling one). A second tag keeps it, through the
 * build and any dangling-image prune. Named after the job (an image tag carries no labels): R-a points aura-base back at
 * it and removes it; finalize (acceptance) removes it.
 */
export const prewindowTag = (jid) => `${BASE_IMAGE}:prewindow-${jid}`;
const COMMIT = /^[0-9a-f]{40}$/;
/** Never part of a copy or a manifest: they change while the job runs (its own journal, the activation lock). */
export const VOLATILE = Object.freeze([MIGRATION_DIR, 'aura/release/lock']);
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
  return { project, checkout, dataVolume: data.Name, nodeModulesVolume: nm?.Type === 'volume' ? nm.Name : null, composeFiles: composeFilesOf(labels, checkout) };
}

/**
 * The compose files the legacy shell was created from (label `com.docker.compose.project.config_files`, in order),
 * relative to the checkout (R4 deploy package B3; owner rule 2026-12-02 §6 "Preserve existing host-side Compose
 * overrides"): the switch starts the new project from the same files, so a host docker-compose.override.yml (live:
 * AURA_ACCESS_ENFORCE, port lines) is kept. null when the label is missing or names a file that is not a plain file
 * of the checkout (outside it, `..`, not starting with docker-compose.yml): the plan refuses then (fail closed).
 */
export function composeFilesOf(labels, checkout) {
  const raw = labels?.['com.docker.compose.project.config_files'];
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const files = raw.split(',').map((f) => f.trim());
  const rel = files.map((f) => (f.startsWith(`${checkout}/`) ? f.slice(checkout.length + 1) : null));
  if (rel.some((f) => !f || !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(f) || f.split('/').some((x) => x === '..' || x === '.'))) return null;
  if (rel[0] !== 'docker-compose.yml' || new Set(rel).size !== rel.length) return null;
  return rel;
}

/**
 * The app of a claimed instance, from what its container carries. A legacy one (0.0.70, 0.0.72) has no `aura.app`
 * label, only env APP_ID and APP_INSTANCE_ID, which the legacy kernel's own adoption reads too; a labelled one has the
 * label. Every value present must agree, with each other and with `instanceId` (the claim's evidence; the kernel
 * allocates `<appId>` or `<appId>-<n>`, and an app id has no '-'). Anything else is never guessed: `{ appUnknown: why }`.
 */
export function appOfInstance(ins, instanceId) {
  if (!ins) return { appUnknown: 'the container could not be inspected' };
  if (!instanceId) return { appUnknown: 'its evidence does not name exactly one instance id' };
  const envOf = (key) => [...new Set((ins.Config?.Env ?? []).filter((e) => e.startsWith(`${key}=`)).map((e) => e.slice(key.length + 1)))];
  const label = ins.Config?.Labels?.['aura.app'];
  const named = [...(label ? [['label aura.app', label]] : []), ...['APP_ID', 'AURA_APP_ID'].flatMap((k) => envOf(k).map((v) => [`env ${k}`, v]))];
  const say = (list) => list.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
  if (!named.length) return { appUnknown: 'neither the label aura.app nor env APP_ID names its app' };
  const app = named[0][1];
  if (named.some(([, v]) => v !== app)) return { appUnknown: `contradictory app ids: ${say(named)}` };
  const other = envOf('APP_INSTANCE_ID').filter((v) => v !== instanceId);
  if (other.length) return { appUnknown: `env APP_INSTANCE_ID=${other.map((v) => JSON.stringify(v)).join(', ')} is not the claimed instance ${instanceId}` };
  if (!app || (instanceId !== app && !instanceId.startsWith(`${app}-`))) return { appUnknown: `${say(named)} does not fit the claimed instance ${instanceId}` };
  return { app };
}

/**
 * The claimed instances that ran before the switch and that the job does not bring back, by name, with the reason. The
 * owner reads them in the acceptance report. Idle warm-pool members with a known app are left out: the pool refills.
 */
export function notRecreated(plan, ran) {
  return plan.workloads.filter((w) => w.kind === 'instance' && ran.has(w.id)).flatMap((w) => {
    const reason = w.appUnknown ? `app unknown: ${w.appUnknown}`
      : w.pool ? null
        : w.preview ? 'a preview: previews end with a restart'
          : !w.app || !w.instanceId ? 'app unknown: the plan names no app or instance id' : null;
    return reason ? [{ id: w.id, name: w.name, reason }] : [];
  });
}
/** Printed with every plan, before anything moves (not part of the plan or its digest). */
export const ROLLBACK_NOTICE = 'Until the owner accepts the result, the switch can be rolled back. A rollback restores the state from before the switch: every change made after it is lost, and apps that were open are not all started again: the rollback names them.';

/** What did not come back, for the owner who reads the report: which apps, whose, that their data is kept, what to do. */
export function ownerNotes({ left, notRunning, undetermined, countedAt, prootUnknown }) {
  const count = (x) => `${x.app} (${x.have} of ${x.want} running${x.owners?.length ? `, missing for user ${x.owners.join(', ')}` : ''})`;
  return [
    ...(notRunning.length ? [`Not running when counted at ${countedAt}: ${notRunning.map(count).join(', ')}. Such an app may be disabled, blocked by this release, waiting for your decision, or it failed to start. Its data is kept. To run it, open it from the desktop, or use "aura start app <app>", which names the reason if it cannot start`] : []),
    ...(undetermined.length ? [`Could not be determined at ${countedAt} whether these came back: ${undetermined.map((x) => `${count(x)}, ${x.unsure} more not confirmed: still starting, only an idle spare, or not readable from outside`).join('; ')}. Their data is kept. Look on the desktop, and open the app again if it is missing`] : []),
    ...(left.length ? [`Ran before and was not started again: ${left.map((w) => `${w.name} (${w.reason})`).join('; ')}. The data is kept. Open the app again if you need it`] : []),
    ...(prootUnknown ? ['Whether apps ran in PRoot before the switch is not known: the old installation left no readable record of them. Look on the desktop, and open an app again if it is missing. Its data is kept'] : []),
  ];
}
/** Whether the job brings this workload back (respawn record and recreate step). */
const comesBack = (w) => w.kind === 'instance' && !w.pool && !w.preview && Boolean(w.app && w.instanceId);

const RESPAWN_RECORD = 'aura/runtime-respawn.json';
/** A kernel respawn record's entries, or null when the text is none (unreadable is not "nothing ran"). */
function respawnEntriesOf(text) {
  try {
    const r = JSON.parse(text);
    return r?.v === 1 && Array.isArray(r.entries) ? r.entries.filter((e) => e && typeof e.appId === 'string' && typeof e.formerInstanceId === 'string') : null;
  } catch { return null; }
}
/**
 * The legacy kernel's record on its own volume: the PRoot instances that ran (all three legacy versions keep only those;
 * services and autoStart apps are left out, the kernel starts them anyway). Its stop freezes the record, or empties it
 * when the owner turned restoring off, so quiesce also keeps the one from before the stop.
 */
const legacyRespawn = (dataDir) => { try { return respawnEntriesOf(readFileSync(join(dataDir, RESPAWN_RECORD), 'utf8')); } catch { return null; } };

/**
 * What ran before and should run again: `[{ app, owner? }]`, one per instance. The claimed containers the job brings
 * back, and the PRoot instances of the legacy record (`records`), which no container inventory shows.
 */
export function wantedBack(plan, ran, records) {
  const out = plan.workloads.filter((w) => comesBack(w) && ran.has(w.id)).map((w) => ({ app: w.app, ...(w.owner ? { owner: w.owner } : {}) }));
  const seen = new Set(plan.workloads.map((w) => w.instanceId).filter(Boolean));
  for (const e of records.flatMap((r) => r ?? [])) {
    if (seen.has(e.formerInstanceId)) continue;
    seen.add(e.formerInstanceId);
    out.push({ app: e.appId, ...(typeof e.owner === 'string' ? { owner: e.owner } : {}) });
  }
  return out;
}

/**
 * The switch plan from a D-4 inventory (`release-ctl.sh inventory -o json`): only the CLAIM (adoptable items
 * with evidence) moves; ambiguous resources nothing references are listed, never touched (OQ-13).
 * ctx: { release, releaseRecord, legacyCurrent, composeEnv, composeFile (text), imageId, await inspect(id),
 *        fromVersion (the legacy source's version), minFrom (the target's supported upgrade floor, floor.mjs) }.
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
    if (!Array.isArray(dev.composeFiles) || !dev.composeFiles.length) refuse('compose-files', `the legacy shell's compose files (label com.docker.compose.project.config_files) are missing or not plain files of the checkout ${dev.checkout} starting with docker-compose.yml: the switch would not start the new shell from the same files (host overrides, B3); nothing changed`);
    if (!dev.fastForward) refuse('not-fast-forward', `${ctx.releaseRecord.commit.slice(0, 12)} is not a fast-forward of the checkout's HEAD ${dev.head.slice(0, 12)} (Developer Mode updates fast-forward only)`);
  }
  // The supported upgrade floor (owner D9 D #2): the one check of every upgrade path (floor.mjs); before anything moves.
  const floor = floorRefusal({ from: ctx.fromVersion ?? null, to: ctx.releaseRecord?.version ?? ctx.release, minFrom: ctx.minFrom ?? null });
  if (floor) refuse(floor.code, floor.message);
  const scope = inv.scope;
  const idOf = (ref) => String(ref).replace(/^container:/, '');

  const workloads = claimed.filter((i) => WORKLOAD_KINDS.has(i.kind) && String(i.ref).startsWith('container:')).map((i) => {
    const id = idOf(i.ref);
    const ins = ctx.inspect(id) ?? null;
    const labels = ins?.Config?.Labels ?? {};
    // A sidecar's env names its app as AURA_APP_ID (app-sdk).
    const envApp = (ins?.Config?.Env ?? []).find((e) => e.startsWith('AURA_APP_ID='))?.slice('AURA_APP_ID='.length);
    const ids = [...new Set(i.evidence.map((e) => EVIDENCE_ID.exec(e)?.[2]).filter(Boolean))];
    const instanceId = i.kind === 'instance' && ids.length === 1 ? ids[0] : null;
    return {
      id, name: i.name, kind: i.kind, evidence: i.evidence,
      ...(instanceId ? { instanceId } : {}),
      // An instance whose app is unknown is named (`appUnknown`), never guessed; it does not refuse the plan (its data is
      // on the copied volume, only its running copy ends), the acceptance report names it again.
      ...(i.kind === 'instance' ? appOfInstance(ins, instanceId) : labels['aura.app'] ?? envApp ? { app: labels['aura.app'] ?? envApp } : {}),
      ...(labels['aura.owner'] ? { owner: labels['aura.owner'] } : {}),
      ...(i.kind === 'instance' && labels['aura.preview'] ? { preview: true } : {}),
      // An instance with an owner is in use: a pool record that still lists it is out of date.
      pool: i.evidence.some((e) => e.startsWith('warm-pool:')) && !labels['aura.owner'],
    };
  }).sort((a, b) => a.id.localeCompare(b.id));

  const volumeNames = new Set([legacyVolume, ...claimed.filter((i) => i.kind === 'volume').map((i) => i.name)]);
  const nodeModules = dev ? dev.nodeModulesVolume : ctx.nodeModulesVolume;
  if (nodeModules) volumeNames.add(nodeModules); // OQ-9 (a): copied and verified, no network
  const volumes = [...volumeNames].sort().map((from) => ({ from, to: from === legacyVolume ? `aura-${scope}-app-data` : scopedVolumeName(from, legacyProject, scope) }));
  for (const v of volumes) if (!NAME.test(v.from) || !NAME.test(v.to)) refuse('invalid-name', `not a volume name: ${v.from} → ${v.to}`);

  const shell = shells[0];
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
      env: dev ? {} : Object.fromEntries(Object.entries(env).filter(([k]) => /^AURA_PORT$|^AURA_BIND$|^AURA_PROOT_HOST$|^AURA_[A-Z_]*PROXY|^AURA_DNS/.test(k))),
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
    // idleTimeoutMs/name: the long helpers' progress watchdog; a timeout removes the container `name` too.
    docker: async (args, { input, timeoutMs = 600_000, idleTimeoutMs = 0, name, env } = {}) => {
      // cwd '/': release-ctl.sh replaces the ctl container's /workspace (its WORKDIR) with the release link, and
      // `docker compose` fails `getwd: no such file or directory` in a removed cwd (vm2 run 20261202-032946-vm2).
      const r = await runProc(docker, args, { timeoutMs, idleTimeoutMs, name, cwd: '/', ...(env ? { env: { ...process.env, ...env } } : {}), ...(input !== undefined ? { input: (stdin) => { stdin.on('error', () => { /* the client ended first: its exit code and the caller's check tell */ }); stdin.end(input); } } : {}) });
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

/**
 * Removes a container (`docker rm [-f]`), idempotent against the daemon's own removal: a `--rm` container (a workload,
 * a migration helper) is auto-removed by the daemon once it stops, so `rm -f` can answer "removal of container … is
 * already in progress" or "No such container" (C11 run 20261217-010427-vm6: R-a aborted there, the journal stuck at
 * rolling-back). Those two answers count as success only once `container inspect` proves the container gone ("no
 * such container/object") within RM_GONE_POLLS × RM_POLL_MS; one still there after that, or any other error, fails.
 */
export const RM_GONE_POLLS = 60;
export const RM_POLL_MS = 1_000;
const RM_RACE = /removal of container .* is already in progress|no such container/i;
export async function removeContainer(ops, ref, what, { force = true } = {}) {
  const r = await ops.docker(force ? ['rm', '-f', ref] : ['rm', ref]);
  if (r.status === 0) return;
  if (!RM_RACE.test(`${r.stderr ?? ''}\n${r.stdout ?? ''}`)) { must(r, what); return; }
  let last = '';
  for (let i = 0; i <= RM_GONE_POLLS; i++) {
    if (i) await ops.sleep(RM_POLL_MS);
    // Each probe bounded too (a hung daemon never stretches the wait past RM_GONE_POLLS × (RM_POLL_MS + 30 s)).
    const q = await ops.docker(['container', 'inspect', ref], { timeoutMs: 30_000 });
    if (q.status !== 0 && /no such (container|object)/i.test(`${q.stderr ?? ''}`)) return;
    if (q.status === 0) { let s = '?'; try { s = JSON.parse(q.stdout)[0]?.State?.Status ?? '?'; } catch { /* unreadable */ } last = `still present, status ${s}`; }
    else last = (q.stderr || q.stdout || '').trim().slice(0, 200);
  }
  throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}; not gone after ${RM_GONE_POLLS * RM_POLL_MS / 1000} s (${last})`);
}

async function inspect(ops, type, id) {
  const r = await ops.docker(type === 'container' ? ['container', 'inspect', id] : [type, 'inspect', id]);
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout)[0] ?? null; } catch { return null; }
}

/**
 * The copy and the manifest scale with the volume (live: >8.7M entries, hours), so they get no fixed timeout: a
 * progress watchdog (the helper prints `d121-progress` lines: tar checkpoints, the manifest's entry count and
 * getfattr's CPU time) ends one that stalls for HELPER_IDLE_MS, and HELPER_CEILING_MS bounds the whole run.
 */
export const HELPER_IDLE_MS = 30 * 60_000;
export const HELPER_CEILING_MS = 72 * 3_600_000;
const PROGRESS = 'd121-progress';
/** The helpers this process runs: a cancelled job (SIGTERM/SIGINT/SIGHUP) removes them, not only its docker client. */
const liveHelpers = new Set();
/** The deterministic name of a step's helper: one per installation and step (the activation lock serialises jobs). */
export const helperName = (plan, step) => `aura-${plan.scope}-migrate-${step}`;
const ownHelper = (plan, c) => c?.Config?.Labels?.['aura.system-id'] === plan.systemId && c?.Config?.Labels?.['aura.kind'] === 'helper'
  && String(c?.Config?.Labels?.['aura.logical'] ?? '').startsWith('migration-d121-');

/** Runs `script` (sh) in a throwaway helper of the release image with the named volume mounts. */
async function helper(ops, plan, step, mounts, script, { input, capAdd = [], long = false } = {}) {
  const name = helperName(plan, step);
  // A helper left by a killed job: an exited one of ours goes; a running one (a job or report still running, or a
  // killed job's: `run`/`rollback` remove those under the lock first) or a foreign container of that name refuses.
  const left = await inspect(ops, 'container', name);
  if (left) {
    if (!ownHelper(plan, left)) throw new Error(`the container ${name} exists and is not this installation's migration helper: never removed`);
    if (running(left)) throw new Error(`the migration helper ${name} is still running (a job in progress, or a killed one: migrate-d121 run|rollback removes it under the lock)`);
    await removeContainer(ops, name, `removing the exited helper ${name}`);
  }
  const args = throwawayArgs({
    name, image: plan.target.imageId, network: 'none',
    limits: RELEASE_BUILD_LIMITS, workdir: '/', user: '0:0', capAdd, mounts, stdin: input !== undefined,
    labels: ownershipLabels(plan.systemId, 'helper', `migration-d121-${step}`), entrypoint: 'sh',
  });
  liveHelpers.add(name);
  try {
    const r = await ops.docker([...args, '-c', script], { input, name, ...(long ? { timeoutMs: HELPER_CEILING_MS, idleTimeoutMs: HELPER_IDLE_MS } : {}) });
    // A failed helper whose docker client died may still run (it would keep writing the target): it goes.
    if (r.status !== 0) await ops.docker(['rm', '-f', name]);
    const clean = (t) => (t ?? '').split('\n').filter((l) => !l.includes(PROGRESS)).join('\n');
    return { ...r, stdout: clean(r.stdout), stderr: clean(r.stderr) };
  } finally { liveHelpers.delete(name); }
}

/** Cancellation: removes this process's running helpers (the copy stops writing, the manifest stops reading). */
export async function cancelHelpers(ops) {
  for (const name of [...liveHelpers]) { await ops.docker(['rm', '-f', name], { timeoutMs: 30_000 }); liveHelpers.delete(name); }
}

const COPY_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'DAC_READ_SEARCH', 'FOWNER', 'FSETID', 'MKNOD', 'SETFCAP', 'SYS_ADMIN'];
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const excludes = VOLATILE.map((p) => `--exclude=${sq(`./${p}`)}`).join(' ');

/**
 * The copy helper's script (/from read-only → /to). Every long part reports progress to the watchdog: emptying the
 * target (a resumed job's earlier copy: millions of entries) counts deleted entries, tar prints a checkpoint every
 * 2000 records (20 MB of archive; a header-only hardlink/symlink member with its xattr header is ~1.5 KB, so ≤ ~14k
 * entries between lines). du is one linear walk (vm6: 1.9M entries in 18 s).
 * The extracting tar runs with --absolute-names (-P). Without it GNU tar (1.34, the release image) extracts every
 * symlink whose target contains ".." (all of pnpm's node_modules links) as a placeholder in a linked list and scans
 * that whole list for every hard link it creates: O(hard links × symlinks). The 9.36M-entry vm6 run (7M hard links,
 * 0.8M symlinks) went silent for 30 min inside the extraction after 2.2 h; at 1.9M entries the extracting tar ran
 * CPU-bound (163 s CPU vs 10 s for the creating one) with checkpoint gaps growing to 12 s, and with -P copied all of
 * it in 67 s, the longest gap 0.9 s (vm6, 2026-12-13).
 * The placeholders guard against an archive that plants a symlink and then writes through it; this archive is the
 * create side of the same pipe, which never follows a symlink and names every member ./<path> with no ".." and no
 * leading "/", so no member can lie beneath a symlink member. Whatever the stream held could only reach this
 * throwaway helper (no network, the source read-only), and the copy is verified against the source's manifest.
 */
const TAR_FLAGS = "--numeric-owner --xattrs --xattrs-include='*' --acls --sparse";
export const copyScript = (from) => `set -e; tar --help | grep -q -- --acls || { echo 'tar has no --acls/--xattrs' >&2; exit 2; }
find /to -mindepth 1 -delete -print | awk 'NR % 100000 == 0 { print "${PROGRESS} emptied " NR; fflush() }' >&2
[ -z "$(find /to -mindepth 1 -print -quit)" ] || { echo "could not empty the copy target" >&2; exit 2; }
need=$(du -sB1 /from | cut -f1); avail=$(df -PB1 /to | awk 'NR==2 {print $4}')
[ "$avail" -ge $((need / 100 * ${DISK_FACTOR_PCT})) ] || { echo "not enough disk for ${from}: $need bytes need ${DISK_FACTOR_PCT} % headroom, $avail free" >&2; exit 28; }
cd /from && tar ${TAR_FLAGS} ${excludes} --checkpoint=2000 --checkpoint-action=echo='${PROGRESS} %u' -cpf - . | (cd /to && tar ${TAR_FLAGS} --absolute-names -xpf -)
sync`;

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
// Streaming (a data volume holds millions of entries): no list of lines is kept, so no joined string can pass V8's
// string limit (~2^29 chars, ~3.5M lines); the lines are hashed as they are walked. Nothing grows per entry on the
// heap: the hardlink groups sit in typed arrays (below), symlinks are not collected (getfattr's errors are checked
// against the volume itself, which is read-only and quiesced).
const sockets = new Set(), parts = {}, lh = crypto.createHash('sha256');
let entries = 0;
const progress = (what) => process.stderr.write('d121-progress ' + what + '\n');
// Hardlink groups (pnpm stores hardlink millions of files): a file whose nlink > 1 names its group by the ordinal of
// the group's first line in the walk ("link=#<n>"), which identifies the same first member as its path did (the walk
// order is fixed and every earlier line is in the digest), so the verdicts are the same. The open groups live in an
// open-addressing table of typed arrays, off the V8 heap (24 bytes a slot, at most half full); a group leaves the
// table when its last link inside the volume is walked. Inodes of another device (never in one volume) use a Map.
const rootDev = fs.lstatSync(root).dev, other = new Map();
let cap = 1 << 16, used = 0, hk = new Float64Array(cap), ho = new Float64Array(cap), hr = new Float64Array(cap);
const hof = (k) => (Math.imul((k % 4294967296) | 0, 0x9e3779b1) ^ Math.imul((k / 4294967296) | 0, 0x85ebca77)) >>> 0;
const find = (k) => { let i = hof(k) & (cap - 1); while (hk[i] !== 0 && hk[i] !== k) i = (i + 1) & (cap - 1); return i; };
const grow = () => {
  const [k0, o0, r0] = [hk, ho, hr]; cap *= 2; hk = new Float64Array(cap); ho = new Float64Array(cap); hr = new Float64Array(cap);
  for (let j = 0; j < k0.length; j++) if (k0[j] !== 0) { const i = find(k0[j]); hk[i] = k0[j]; ho[i] = o0[j]; hr[i] = r0[j]; }
};
const drop = (i) => { // backward-shift deletion keeps every probe chain whole
  for (let j = (i + 1) & (cap - 1); hk[j] !== 0; j = (j + 1) & (cap - 1)) {
    const h = hof(hk[j]) & (cap - 1);
    if (j > i ? (h <= i || h > j) : (h <= i && h > j)) { hk[i] = hk[j]; ho[i] = ho[j]; hr[i] = hr[j]; i = j; }
  }
  hk[i] = 0; used--;
};
const group = (st, ord) => {
  if (st.dev !== rootDev) { const k = st.dev + ':' + st.ino, g = other.get(k); if (g === undefined) { other.set(k, ord); return ord; } return g; }
  const k = st.ino + 1, i = find(k);
  if (hk[i] === k) { const g = ho[i]; if (--hr[i] <= 0) drop(i); return g; }
  hk[i] = k; ho[i] = ord; hr[i] = st.nlink - 1; if (++used * 2 > cap) grow();
  return ord;
};
// A directory that holds a volatile entry changes while the job runs (the journal, the lock's tmp+rename): its mtime is not compared.
const volatileParents = new Set(skip.map((s) => path.dirname(s)).map((d) => (d === '.' ? '' : d)));
const buf = Buffer.alloc(1 << 20);
let bytes = 0; // a large file is progress too (one GiB at a time)
const hash = (f) => { const h = crypto.createHash('sha256'); const fd = fs.openSync(f, 'r'); let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) { h.update(buf.subarray(0, n)); if ((bytes += n) >= 1 << 30) { bytes = 0; progress(entries + ' +1GiB'); } } fs.closeSync(fd); return h.digest('hex'); };
const emit = (l, rel) => {
  lh.update(entries++ ? '\n' + l : l);
  if (entries % 100000 === 0) progress(entries);
  const top = rel.split('/')[0]; (parts[top] ??= crypto.createHash('sha256')).update(l + '\n');
};
const walk = (rel) => {
  const abs = path.join(root, rel); const st = fs.lstatSync(abs);
  const t = st.isFile() ? 'f' : st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : st.isFIFO() ? 'p' : st.isSocket() ? 's' : st.isCharacterDevice() ? 'c' : 'b';
  let extra = '';
  if (t === 'f') { if (st.nlink > 1) extra = 'link=#' + group(st, entries) + ' '; extra += hash(abs); }
  if (t === 'l') extra = 'to=' + fs.readlinkSync(abs);
  if (t === 'c' || t === 'b') extra = 'rdev=' + st.rdev;
  if (t === 's') { sockets.add(rel); return; }
  emit([rel || '.', t, (st.mode & 0o7777).toString(8), st.uid, st.gid, t === 'f' ? st.size : '', t === 'l' || (t === 'd' && volatileParents.has(rel)) ? '' : Math.floor(st.mtimeMs), extra].join('\t'), rel || '.');
  if (t === 'd') for (const n of fs.readdirSync(abs).sort()) { const r = rel ? rel + '/' + n : n; if (!skip.some((s) => r === s || r.startsWith(s + '/') || r.startsWith(s + '.'))) walk(r); }
};
walk('');
// getfattr's dump is streamed and parsed block by block (one 1 GiB buffer held a full SELinux-labelled volume's dump
// only up to ~8M entries, and its string only up to ~4M). Its -R order is the directory order, which differs between
// a volume and its copy: each block is hashed and the block hashes are summed (mod 2^256), an order-independent
// combination that needs no sorted list of blocks.
const blockOk = (b) => { const m = /^# file: \.\/(.*)$/m.exec(b); return !m || (!sockets.has(m[1]) && !skip.some((s) => m[1] === s || m[1].startsWith(s + '/') || m[1].startsWith(s + '.'))); };
const M = (1n << 256n) - 1n;
let sum = 0n, blocks = 0, xaErrors = 0, xaLast = [], out = '', errOut = '';
const block = (b) => { if (!b.trim() || !blockOk(b)) return; blocks++; sum = (sum + BigInt('0x' + crypto.createHash('sha256').update(b).digest('hex'))) & M; };
// getfattr -R reports a dangling symlink (pnpm's node_modules has many) as "No such file or directory" and exits 1 even
// with -P; Linux keeps no user xattrs on a symlink. Those lines are accepted for paths the walk saw as symlinks, every
// other error fails the verification (vm2 2026-12-02: the node-modules volume).
const isLink = (rel) => { try { return fs.lstatSync(path.join(root, rel)).isSymbolicLink(); } catch { return false; } };
const errLine = (l) => { if (!l.trim()) return; const m = /^getfattr: \.\/(.*): No such file or directory$/.exec(l); if (m && !skip.some((s) => m[1] === s || m[1].startsWith(s + '/')) && isLink(m[1])) return; xaErrors++; xaLast = [xaLast.at(-1), l].filter((x) => x !== undefined); };
const xa = cp.spawn('getfattr', ['-R', '-P', '-d', '-m', '-', '-e', 'hex', '.'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
xa.stdout.setEncoding('utf8'); xa.stderr.setEncoding('utf8');
const split = (s, sep, each) => { let p = 0, i; while ((i = s.indexOf(sep, p)) >= 0) { each(s.slice(p, i)); p = i + sep.length; } return s.slice(p); };
xa.stdout.on('data', (c) => { out = split(out + c, '\n\n', block); });
// getfattr prints nothing for a volume without xattrs: its CPU time is the progress the watchdog sees.
let cpu = -1;
const tick = setInterval(() => { try { const f = fs.readFileSync('/proc/' + xa.pid + '/stat', 'utf8').split(') ')[1].split(' '); const t = Number(f[11]) + Number(f[12]); if (t !== cpu) { cpu = t; progress('getfattr ' + blocks); } } catch {} }, 60000);
xa.stderr.on('data', (c) => { errOut = split(errOut + c, '\n', errLine); });
const fail = (why) => { console.log(JSON.stringify({ error: 'xattrs-unverifiable: getfattr ' + why })); process.exit(0); };
xa.on('error', () => fail('is missing'));
xa.on('close', (code) => {
  clearInterval(tick); block(out); errLine(errOut);
  if (!(code === 0 || (code === 1 && !xaErrors))) fail('failed (exit ' + code + '): ' + xaLast.join(' | ').slice(0, 300));
  const digest = lh.update('\0').update(sum.toString(16).padStart(64, '0') + ':' + blocks).digest('hex');
  // Per top-level entry (diagnosis only: a failed verification names the subtrees that differ).
  console.log(JSON.stringify({ digest, entries, xattrBlocks: blocks, sockets: sockets.size, parts: Object.fromEntries(Object.entries(parts).map(([k, h]) => [k, h.digest('hex').slice(0, 16)])) }));
});
`;

/**
 * The manifest format, recorded with every verified copy. 1 = trains/r4-c7 and before (no field: joined lines, sorted
 * getfattr blocks, hardlinks by path); 2 = this script (streamed, block sum, hardlinks by ordinal). Digests of
 * different versions never compare: within one job the source and the copy (and the report's re-verification) are
 * measured by the same version, and a journal whose copy another manifest version verified refuses to resume and to
 * report (`manifest-version`): R-a (unaffected) and a new job, never a mixed comparison.
 */
export const MANIFEST_VERSION = 2;
const manifestVersionOf = (v) => v?.manifest ?? 1;

export async function manifestOf(ops, plan, volume, step) {
  const r = await helper(ops, plan, step, [{ type: 'volume', source: volume, target: '/v', readonly: true }],
    `exec node -e ${sq(MANIFEST_SCRIPT)} /v ${sq(JSON.stringify(VOLATILE))}`, { capAdd: ['DAC_READ_SEARCH'], long: true });
  const out = must(r, `the manifest of ${volume}`).trim().split('\n').filter((l) => l.startsWith('{')).pop();
  const m = JSON.parse(out ?? 'null');
  if (!m) throw new Error(`the manifest of ${volume}: no result`);
  if (m.error) throw new Error(`the manifest of ${volume}: ${m.error}`);
  return m;
}

/**
 * Writes a file on a volume. An exit code 0 is no proof that the content arrived (every file was empty while the helper
 * ran without `-i`): the helper measures what it received before it replaces the target, and the job compares again.
 * A mismatch throws; the target stays as it was and no temporary file is left.
 */
export async function writeToVolume(ops, plan, volume, rel, content, mode = '600') {
  if (rel.split('/').includes('..')) throw new Error(`not a relative path: ${rel}`);
  const want = `${Buffer.byteLength(content)} ${createHash('sha256').update(content).digest('hex')}`;
  const r = await helper(ops, plan, 'write', [{ type: 'volume', source: volume, target: '/v' }],
    `set -e; f=/v/${rel}; mkdir -p "$(dirname "$f")"; trap 'rm -f "$f.tmp"' EXIT; cat > "$f.tmp"; n=$(wc -c < "$f.tmp"); s=$(sha256sum < "$f.tmp"); got="$((n)) \${s%% *}"; echo "d121-received $got"; [ "$got" = "${want}" ] || exit 65; chmod ${mode} "$f.tmp"; mv -f "$f.tmp" "$f"; sync`, { input: content });
  const got = /^d121-received (\d+ [0-9a-f]{64})$/m.exec(r.stdout ?? '')?.[1] ?? /^d121-received (\d+ [0-9a-f]{64})$/m.exec(r.stderr ?? '')?.[1];
  if (got && got !== want) throw new Error(`writing ${rel} to ${volume} failed: ${got.split(' ')[0]} of ${want.split(' ')[0]} bytes arrived, or other content; the file was not replaced`);
  must(r, `writing ${rel} to ${volume}`);
  if (!got) throw new Error(`writing ${rel} to ${volume} failed: the helper did not say what it received`);
}

async function readFromVolume(ops, plan, volume, rel) {
  const r = await helper(ops, plan, 'read', [{ type: 'volume', source: volume, target: '/v', readonly: true }], `cat /v/${rel} 2>/dev/null || true`);
  return r.status === 0 && r.stdout ? r.stdout : null;
}

const running = (ins) => ins?.State?.Running === true;
const findNewShell = async (ops, plan) => must(await ops.docker(['ps', '-aq', '--no-trunc', '--filter', `label=com.docker.compose.project=${plan.target.project}`, '--filter', 'label=com.docker.compose.service=aura-os']), 'listing the new shell').trim().split('\n').filter(Boolean)[0] ?? null;
const ownedContainers = async (ops, plan) => must(await ops.docker(['ps', '-aq', '--no-trunc', '--filter', `label=aura.system-id=${plan.systemId}`, '--filter', 'label=aura.managed-by=auraos']), 'listing owned containers').trim().split('\n').filter(Boolean);

/**
 * An autoStart app's container is healthy when it still runs this long after its start (or after it installed its
 * dependencies): the kernel removes one that does not answer within 60 s (ContainerRunner LIFECYCLE.bootBudgetMs).
 */
export const AUTOSTART_SETTLE_MS = 90_000;
/** The entrypoint's markers around a dependency install (core builds/provisioning.ts), and that install's ceiling. */
const PROVISION_BEGIN = '@@aura:provision:begin@@';
const PROVISION_END = '@@aura:provision:end@@';
const PROVISION_CEILING_MS = 15 * 60_000;

/** The new shell reads one of its files (or runs a small read-only command); null when it cannot. */
async function readInShell(ops, shell, cmd) {
  const r = await ops.docker(['exec', shell, ...cmd], { timeoutMs: 60_000 });
  return r.status === 0 ? r.stdout : null;
}

/**
 * What the new kernel has started, read from outside: `started`, its respawn record by instance id. The kernel writes an
 * instance there only once it answered its health check and its start hooks ran, and takes it out when it ends; container
 * and PRoot apps alike, never an idle pool member, a preview, a service or an autoStart app. null: not readable, or
 * still the record this job seeded (the kernel's own is younger than the shell's start). `services`: the boot status.
 */
async function kernelView(ops, plan) {
  const shell = await findNewShell(ops, plan);
  const ins = shell ? await inspect(ops, 'container', shell) : null;
  if (!running(ins)) return { shell: null, started: null, services: {} };
  let services = {};
  try { services = JSON.parse(await readInShell(ops, shell, ['cat', `/data/${BOOT_STATUS}`]))?.services ?? {}; } catch { /* unreadable: no service is confirmed */ }
  const file = `/data/${RESPAWN_RECORD}`;
  // The time first: a record written in between is only younger.
  const mtime = Number.parseInt(await readInShell(ops, shell, ['stat', '-c', '%Y', file]) ?? '', 10);
  const since = Date.parse(ins.State?.StartedAt ?? '');
  const entries = mtime > since / 1000 ? respawnEntriesOf(await readInShell(ops, shell, ['cat', file]) ?? '') : null;
  return { shell, services, started: entries && new Map(entries.map((e) => [e.formerInstanceId, e])) };
}

/** Whether the app starts with AuraOS (its manifest, the user's copy before the global and the shipped one); unreadable: no. */
async function isAutoStart(ops, shell, app) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(app)) return false;
  const text = await readInShell(ops, shell, ['sh', '-c', 'for f in /data/scopes/users/*/apps/"$1"/app.manifest.json /data/scopes/global/apps/"$1"/app.manifest.json /workspace/apps/"$1"/app.manifest.json; do [ -f "$f" ] && exec cat "$f"; done; exit 1', 'sh', app]);
  try { return JSON.parse(text)?.autoStart === true; } catch { return false; }
}

/** An autoStart app's container outlived the kernel's health wait. No kernel file names these, so only time tells. */
async function outlivedHealthWait(ops, id, ins) {
  const since = Date.parse(ins.State?.StartedAt ?? '');
  if (!(ops.now() - since >= AUTOSTART_SETTLE_MS)) return false;
  if (ops.now() - since >= PROVISION_CEILING_MS + AUTOSTART_SETTLE_MS) return true;
  const r = await ops.docker(['logs', '--timestamps', id], { timeoutMs: 60_000 });
  if (r.status !== 0) return false;
  const lines = `${r.stdout}\n${r.stderr ?? ''}`.split('\n');
  // The runner keeps the last 64,000 characters: a longer log may have lost the markers.
  if (!lines.some((l) => l.includes(PROVISION_BEGIN) || l.includes(PROVISION_END))) return r.stdout.length < 60_000;
  const end = lines.findLast((l) => l.includes(PROVISION_END));
  return ops.now() - (end ? Date.parse(end.split(' ')[0]) : since + PROVISION_CEILING_MS) >= AUTOSTART_SETTLE_MS;
}

/**
 * The one count of what came back (`recreate` waits on it, `report` repeats it), per app and never by the old container
 * ids: `{ have: { app: [ids] }, short: [{ app, have, want, owners?, unsure? }] }`. An instance counts once the kernel
 * records it as started and, for a container, Docker still runs it; a service by the boot status; an autoStart app by
 * outlivedHealthWait. Everything else that runs for a wanted app is `unsure`, except an idle pool member. `owners`: the
 * users who had an instance and have none now, also when another user's makes up the number.
 */
export async function countBack(ops, plan, wanted) {
  const have = {};
  const unsure = {};
  const want = {};
  for (const w of wanted) (want[w.app] ??= []).push(w.owner ?? null);
  const view = await kernelView(ops, plan);
  const add = (app, id, owner = null) => (have[app] ??= []).push({ id, owner });
  let idle;
  const auto = {};
  for (const id of await ownedContainers(ops, plan)) {
    const ins = await inspect(ops, 'container', id);
    const l = ins?.Config?.Labels ?? {};
    const app = l['aura.app'];
    if (!running(ins) || l['aura.kind'] !== 'instance' || !app || !Object.hasOwn(want, app)) continue;
    const e = view.started?.get(l['aura.logical']);
    if (e?.appId === app) { add(app, id, e.owner ?? null); continue; }
    if (view.services[app]) { if (view.services[app].state === 'resumed') add(app, id); else unsure[app] = (unsure[app] ?? 0) + 1; continue; }
    if (view.shell && (auto[app] ??= await isAutoStart(ops, view.shell, app)) && await outlivedHealthWait(ops, id, ins)) { add(app, id); continue; }
    if (!l['aura.owner']) {
      if (idle === undefined) idle = await idlePoolIds(ops, plan);
      if (idle?.includes(l['aura.logical'])) continue;
    }
    unsure[app] = (unsure[app] ?? 0) + 1;
  }
  // PRoot instances have no container: the kernel's record is all there is.
  for (const e of view.started?.values() ?? []) if (!e.adoptable && Object.hasOwn(want, e.appId)) add(e.appId, e.formerInstanceId, e.owner ?? null);
  const short = [];
  for (const [app, owners] of Object.entries(want)) {
    const got = have[app] ?? [];
    const of = (list, o) => list.filter((x) => x === o).length;
    const gotOwners = got.map((x) => x.owner);
    const missing = [...new Set(owners)].filter((o) => o !== null && of(gotOwners, o) + of(gotOwners, null) < of(owners, o)).sort();
    if (got.length >= owners.length && !missing.length) continue;
    // Without the kernel's record a PRoot app cannot be seen at all.
    const maybe = Math.max(unsure[app] ?? 0, view.started ? 0 : owners.length - got.length);
    short.push({ app, have: got.length, want: owners.length, ...(missing.length ? { owners: missing } : {}), ...(maybe ? { unsure: maybe } : {}) });
  }
  return { have: Object.fromEntries(Object.entries(have).map(([app, l]) => [app, l.map((x) => x.id)])), short };
}
const splitShort = (short) => ({ notRunning: short.filter((x) => !x.unsure), undetermined: short.filter((x) => x.unsure) });

/**
 * The new kernel's idle warm-pool members (aura/warm-pool.json), or null when that cannot be told: the exec failed, the
 * file is missing, unreadable, half written or no list of ids. Asked only for a running container without an owner that
 * the kernel does not list as started; the kernel writes the file for each pool member once it is healthy.
 */
async function idlePoolIds(ops, plan) {
  const shell = await findNewShell(ops, plan);
  if (!shell) return null;
  try { const x = JSON.parse(await readInShell(ops, shell, ['cat', '/data/aura/warm-pool.json'])); return Array.isArray(x) && x.every((i) => typeof i === 'string') ? x : null; } catch { return null; }
}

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
  // Q6: the operator's way back when the pre-window aura-base image is gone (the checkout may still be at the target).
  const goneNext = (keep) => `Next: build aura-base from the legacy commit ${plan.legacy.commit.slice(0, 12)} (e.g. \`git -C ${plan.legacy.checkout} worktree add /tmp/aura-legacy ${plan.legacy.commit}\`, then \`docker compose build aura-base\` there), tag it \`docker tag aura-base ${keep}\`, then roll back again: release-ctl.sh migrate-d121 rollback ${journal().id}`;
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
  // What the new installation reads at its first boot, written onto its volume by `project`: [path, content, mode].
  const handover = () => {
    // The claimed instances that ran come back through the kernel's respawn record (normal resolve; services
    // and autoStart apps the kernel starts anyway are skipped there, a disabled or reinstalled app is not respawned).
    // The PRoot instances the legacy kernel recorded stay in it and come back the same way. No owner named: the start is
    // the installation owner's, and so is a Terminal claimed from the legacy pool (its members were warmed for the owner
    // and handed to nobody else; every other user's instance carries aura.owner).
    const rec = { v: 1, entries: legacyRespawn(dataDir) ?? [] };
    const have = new Set(rec.entries.map((e) => e.formerInstanceId));
    const ran = new Set((pre('quiesce')?.workloads ?? []).filter((w) => w.running).map((w) => w.id));
    for (const w of plan.workloads) {
      if (!comesBack(w) || !ran.has(w.id) || have.has(w.instanceId)) continue;
      rec.entries.push({ installationId: null, appId: w.app, formerInstanceId: w.instanceId, state: 'started', ...(w.owner ? { owner: w.owner } : {}) });
    }
    const ptr = { v: 1, current: plan.release, previous: plan.legacy.current, jobId: `migration-${plan.inventoryId.slice(0, 12)}`, switchedAt: new Date(ops.now()).toISOString() };
    const claim = { v: 1, journalId: journal().id, systemId: plan.systemId, scope: plan.scope, volumes: plan.volumes, workloads: plan.workloads.map(({ evidence: _e, ...w }) => w), networks: plan.networks };
    return { respawn: rec.entries.length, files: [
      ...(dev ? [] : [['aura/release/compose.env', composeEnvText(plan), '644'], ['aura/release/pointer.json', `${JSON.stringify(ptr, null, 2)}\n`, '644']]),
      [RESPAWN_RECORD, JSON.stringify(rec), '644'],
      [`${MIGRATION_DIR}/${journal().id}.claim.json`, `${JSON.stringify(claim, null, 1)}\n`, '600'],
    ] };
  };
  // The compose invocation of the target: the release's compose file with the job's env file (Normal), or the
  // checkout's own compose project with its .env (Developer; AURA_HOST_WORKSPACE as install.sh passes it).
  const compose = () => {
    if (dev) {
      const co = plan.legacy.checkout;
      // B3: the legacy shell's compose files, in order (a plan from before B3 has none: the checkout's compose file only).
      const files = plan.legacy.composeFiles ?? ['docker-compose.yml'];
      return { args: ['compose', '-p', plan.target.project, '--project-directory', co, '--env-file', dotenvPath(plan), ...files.flatMap((f) => ['-f', join(co, f)])], env: { AURA_HOST_WORKSPACE: co } };
    }
    const envFile = join(process.env.TMPDIR ?? '/tmp', `aura-d121-${journal().id}.env`);
    writeFileSync(envFile, composeEnvText(plan), { mode: 0o600 });
    // The files release-ctl.sh up takes (composeUp): without the overlay a host with PRoot off would get its privileges back.
    const rel = layout(dataDir).release(plan.release);
    const noProot = join(rel, 'docker-compose.no-proot.yml');
    const infra = join(dataDir, 'aura/release/compose.infra.yml');
    const files = [join(rel, 'docker-compose.release.yml'), ...(plan.target.env.AURA_PROOT_HOST === 'false' && existsSync(noProot) ? [noProot] : []), ...(existsSync(infra) ? [infra] : [])];
    return { args: ['compose', '-p', plan.target.project, '--env-file', envFile, ...files.flatMap((f) => ['-f', f])] };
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
      if (WORKLOAD_KINDS.has(kind)) await removeContainer(ops, id, `removing ${id.slice(0, 12)}`);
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
        respawn: legacyRespawn(dataDir), // the PRoot instances, before the stop can empty the record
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
          must(await helper(ops, plan, 'copy', [
            { type: 'volume', source: v.from, target: '/from', readonly: true }, { type: 'volume', source: v.to, target: '/to' },
          ], copyScript(v.from), { capAdd: COPY_CAPS, long: true }), `copying ${v.from} → ${v.to}`);
          const a = await manifestOf(ops, plan, v.from, 'manifest');
          const b = await manifestOf(ops, plan, v.to, 'manifest');
          if (a.digest !== b.digest || a.entries !== b.entries) {
            const differ = [...new Set([...Object.keys(a.parts ?? {}), ...Object.keys(b.parts ?? {})])].filter((k) => a.parts?.[k] !== b.parts?.[k]);
            throw new Error(`verification failed: the manifest of ${v.to} differs from ${v.from} (${b.entries}/${a.entries} entries; differing: ${differ.slice(0, 12).join(', ') || (a.xattrBlocks !== b.xattrBlocks ? `xattr blocks ${b.xattrBlocks}/${a.xattrBlocks}` : 'xattrs')})`);
          }
          out.push({ from: v.from, to: v.to, digest: a.digest, entries: a.entries, xattrBlocks: a.xattrBlocks, manifest: MANIFEST_VERSION });
        }
        return { volumes: out };
      },
      verify: async (post) => post.volumes.length === plan.volumes.length && post.volumes.every((v) => /^[0-9a-f]{64}$/.test(v.digest) && manifestVersionOf(v) === MANIFEST_VERSION),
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
      // Q6: the build re-points the shared tag aura-base (the legacy installation's base too); its pre-window image is
      // captured and kept by a second tag (prewindowTag: the build would otherwise drop it), so R-a points it back.
      capture: async () => ({ tagged: (await inspect(ops, 'image', plan.target.shellImage))?.Id ?? null, base: (await inspect(ops, 'image', BASE_IMAGE))?.Id ?? null }),
      apply: async (p) => {
        const keep = prewindowTag(journal().id);
        if (p?.base && !await inspect(ops, 'image', keep)) {
          // A resume after a build that already dropped it: nothing is built without a way back.
          if (!await inspect(ops, 'image', p.base)) throw new Error(`the pre-window ${BASE_IMAGE} image ${p.base.slice(7, 19)} is gone before the build: nothing built (${goneNext(keep)})`);
          must(await ops.docker(['tag', p.base, keep]), `keeping the pre-window ${BASE_IMAGE} as ${keep}`);
        }
        const c = compose();
        must(await ops.docker([...c.args, 'build', 'aura-base', 'aura-os'], { timeoutMs: 3_600_000, env: c.env }), 'building the shell image of the checkout');
        const id = (await inspect(ops, 'image', plan.target.shellImage))?.Id ?? null;
        if (!id) throw new Error(`the build left no ${plan.target.shellImage}`);
        return { ref: plan.target.shellImage, id };
      },
      revert: async (p) => {
        // The scoped tag this job made goes; aura-base (the legacy installation's too) goes back to its pre-window image.
        if (p.tagged === null && await inspect(ops, 'image', plan.target.shellImage)) must(await ops.docker(['rmi', '--no-prune', plan.target.shellImage]), `untagging ${plan.target.shellImage}`);
        if (!p.base) return;
        const keep = prewindowTag(journal().id);
        if ((await inspect(ops, 'image', BASE_IMAGE))?.Id !== p.base) {
          // The keep-tag first (it is the pre-window image, or the operator's rebuild of it after the message below).
          const src = (await inspect(ops, 'image', keep))?.Id ?? ((await inspect(ops, 'image', p.base)) ? p.base : null);
          // Fail closed: R-a stops here (journal rolling-back, this step `reverting`); the next rollback resumes from it.
          if (!src) throw new Error(`the pre-window ${BASE_IMAGE} image ${p.base.slice(7, 19)} is gone (no ${keep}): R-a stopped at the build step, before the project, copy, checkout and quiesce steps (journal rolling-back, resumable). ${goneNext(keep)}`);
          must(await ops.docker(['tag', src, BASE_IMAGE]), `restoring ${BASE_IMAGE} to ${src.slice(7, 19)}`);
        }
        // aura-base names it again: the keep-tag goes (only a tag: the image stays).
        if (await inspect(ops, 'image', keep)) must(await ops.docker(['rmi', '--no-prune', keep]), `removing ${keep}`);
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
            // B4 (owner option a, 2026-12-13): --legacy-families keeps a legacy empty HostIp on both address families
            // (AURA_BIND= + AURA_BIND_LEGACY=all-families), exactly as before and never wider; every other binding as before.
            must(await ops.sh([devEnv, 'record', '--dir', plan.legacy.checkout, '--container', plan.legacy.shell.id, '--legacy-families']), 'recording the deployment decisions (os/developer-env.sh record)');
            const o = ops.ownerOf(plan.legacy.checkout);
            if (typeof process.getuid === 'function' && process.getuid() === 0) chownSync(dotenvPath(plan), o.uid, o.gid);
          }
        }
        const { respawn, files } = handover();
        for (const [rel, text, mode] of files) await writeToVolume(ops, plan, vol, rel, text, mode);
        return { respawn, verified: true };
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
        // `project` applied by a build that did not verify its writes left every file empty, and a resume does not run it
        // again. A file with content stays: the new kernel may have written it since.
        if (!journal().steps.find((x) => x.id === 'project')?.post?.verified) {
          for (const [rel, text, mode] of handover().files) if (await readFromVolume(ops, plan, plan.target.dataVolume, rel) === null) await writeToVolume(ops, plan, plan.target.dataVolume, rel, text, mode);
        }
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
          if (await inspect(ops, 'container', id)) await removeContainer(ops, id, 'removing the new shell', { force: false });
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
        for (const w of wantedBack(plan, ran, [legacyRespawn(dataDir)])) { const k = `${w.app}|${w.owner ?? ''}`; expected[k] = (expected[k] ?? 0) + 1; }
        return { expected };
      },
      apply: async (p) => {
        const wanted = Object.entries(p.expected).flatMap(([k, n]) => { const [app, owner] = k.split('|'); return Array.from({ length: n }, () => ({ app, ...(owner ? { owner } : {}) })); });
        // An app that does not come back (disabled, blocked or waiting for a decision under the new release, failed to
        // start) never fails the whole switch: it is named in the acceptance report, which the owner decides on.
        const until = ops.now() + recreateTimeoutMs;
        let got = await countBack(ops, plan, wanted);
        while (got.short.length && ops.now() < until) { await ops.sleep(5_000); got = await countBack(ops, plan, wanted); }
        const legacyRunning = [];
        for (const w of plan.workloads) if (running(await inspect(ops, 'container', w.id))) legacyRunning.push(w.id);
        if (legacyRunning.length) throw new Error(`legacy workloads run again: ${legacyRunning.map((x) => x.slice(0, 12)).join(', ')}`);
        return { recreated: got.have, ...splitShort(got.short) };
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
    // The release's compose file refuses to start without these two. An installation that never recorded them runs with
    // all interfaces and PRoot on (release-ctl.sh deploymentDecisions): the same, now recorded.
    AURA_BIND: '0.0.0.0', AURA_PROOT_HOST: 'true',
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
export async function removeStaleHelpers(ops, plan) {
  const ids = must(await ops.docker(['ps', '-aq', '--no-trunc', '--filter', `label=aura.system-id=${plan.systemId}`, '--filter', 'label=aura.kind=helper']), 'listing migration helpers').trim().split('\n').filter(Boolean);
  for (const id of ids) {
    const l = (await inspect(ops, 'container', id))?.Config?.Labels ?? {};
    if (String(l['aura.logical'] ?? '').startsWith('migration-d121-')) await removeContainer(ops, id, `removing the stale helper ${id.slice(0, 12)}`);
  }
}

/** A copy another build's manifest verified is never compared with this build's (see MANIFEST_VERSION). */
function assertManifestVersion(view, id) {
  const copy = view.steps.find((s) => s.id === 'copy-volumes');
  const other = (copy?.post?.volumes ?? []).filter((v) => manifestVersionOf(v) !== MANIFEST_VERSION);
  if (other.length) refuse('manifest-version', `migration ${id}: ${other.map((v) => v.to).join(', ')} verified with manifest v${manifestVersionOf(other[0])}, this build measures v${MANIFEST_VERSION}: resume with the build that started it, or roll back (release-ctl.sh migrate-d121 rollback ${id}) and start a new job`);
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
  assertManifestVersion(j.view(), id);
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
    // Named, not started (see the header): the app containers that ran and that quiesce's stop removed.
    const ran = new Set((out.steps.find((s) => s.id === 'quiesce')?.pre?.workloads ?? []).filter((w) => w.running).map((w) => w.id));
    const notStartedAgain = [];
    for (const w of made.plan.workloads) {
      if (w.kind !== 'instance' || w.pool || !ran.has(w.id) || running(await inspect(ops, 'container', w.id))) continue;
      notStartedAgain.push({ name: w.name, ...(w.app ? { app: w.app } : {}), ...(w.owner ? { owner: w.owner } : {}) });
    }
    return { ...out, notStartedAgain, notice: rollbackNotice(notStartedAgain) };
  } finally { held?.release(); }
}

/** The rollback's own words on the apps it does not start. */
const rollbackNotice = (list) => (list.length
  ? `The data from before the switch is back. These apps ran before the switch and the rollback does not start them: ${list.map((w) => `${w.app ?? w.name}${w.owner ? ` (user ${w.owner})` : ''}`).join(', ')}. Services and apps that start with AuraOS start by themselves; open the others again.`
  : 'The data from before the switch is back. No app container that ran before the switch is missing.');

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
  assertManifestVersion(j, id);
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
  const ran = new Set((step('quiesce')?.pre?.workloads ?? []).filter((w) => w.running).map((w) => w.id));
  const left = notRecreated(plan, ran);
  // Counted now: an app that `recreate` saw start may have failed its health check since, or came back later.
  const records = [step('quiesce')?.pre?.respawn ?? null, legacyRespawn(dataDir)];
  const prootUnknown = records.every((r) => r === null);
  const wanted = wantedBack(plan, ran, records);
  const countedAt = rec === null ? null : new Date(ops.now()).toISOString();
  const now = rec === null ? { have: {}, short: [] } : await countBack(ops, plan, wanted);
  const { notRunning, undetermined } = splitShort(now.short);
  const kinds = {};
  for (const w of plan.workloads) if (ran.has(w.id)) { const k = w.pool ? 'idle warm-pool instance' : w.kind; kinds[k] = (kinds[k] ?? 0) + 1; }
  const back = Object.entries(now.have).map(([k, v]) => `${k} ×${v.length}`).join(', ')
    || (wanted.length && !ran.size ? 'no instance (ran before: only PRoot apps)' : ran.size ? `no instance (ran before: ${Object.entries(kinds).map(([k, n]) => `${k} ×${n}`).join(', ')})` : prootUnknown ? 'no app container ran' : 'none ran');
  check('ownership', rec !== null && !legacyRunning.length && !running(await inspect(ops, 'container', plan.legacy.shell.id)),
    rec === null ? 'the claimed workloads are not recreated' : legacyRunning.length ? `legacy workloads run: ${legacyRunning.join(', ')}`
      : [`recreated under ${plan.systemId}: ${back}; legacy stopped`, `Counted at ${countedAt}`, ...ownerNotes({ left, notRunning, undetermined, countedAt, prootUnknown })].join('. '));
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
    ...(countedAt ? { countedAt } : {}), notRecreated: left, notRunning, undetermined, ...(prootUnknown ? { prootUnknown } : {}),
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
  if (j.view().state === 'finalized') { await dropPrewindowTag(ops, id); return j.view(); }
  const out = j.finalize();
  await mirror(ops, made.plan, out);
  await dropPrewindowTag(ops, id);
  return out;
}

/** Q6: after acceptance no R-a needs the pre-window aura-base; its keep-tag goes (best effort: the window is closed). */
async function dropPrewindowTag(ops, id) {
  const keep = prewindowTag(id);
  if (!await inspect(ops, 'image', keep)) return;
  const r = await ops.docker(['rmi', '--no-prune', keep]);
  if (r.status !== 0) console.error(`migrate-d121: ${keep} kept (${(r.stderr || r.stdout).trim().slice(0, 200)}): remove it with docker rmi ${keep}`);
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
  // The source's version (the supported upgrade floor): the checkout HEAD's package.json; null when unreadable.
  const version = packageVersion((await g(['show', 'HEAD:package.json'])).stdout ?? '');
  // Tracked uncommitted changes (read-only: no index refresh). The checkout step refuses them anyway; refusing at
  // plan time keeps a dirty checkout from costing a quiesce + R-a (the window captures owner work first, OWNER_WIP).
  const dirty = (await g(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no'])).stdout.trim() !== '';
  return { head, ref, hasTarget, fastForward, composeFile, dirty, version };
}

function flag(argv, name) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; }

export async function main(argv = process.argv.slice(2), ops = dockerOps()) {
  const [cmd] = argv;
  const dataDir = flag(argv, '--data') ?? process.env.AURA_DATA_DIR ?? '/data';
  const id = flag(argv, '--id');
  const print = (o) => process.stdout.write(`${JSON.stringify(o, null, 2)}\n`);
  // Cancellation: a stopped job removes its running helper (a killed docker client alone leaves it copying); the
  // journal keeps the step unfinished, so `run` resumes it (from an emptied target) or `rollback` undoes it.
  const onSignal = (sig, code) => async () => {
    try { await cancelHelpers(ops); } finally { print({ ok: false, code: 'cancelled', message: `${sig}: helpers removed; resume with run or roll back` }); process.exit(code); }
  };
  const handlers = [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]].map(([sig, code]) => [sig, onSignal(sig, code)]);
  for (const [sig, h] of handlers) process.once(sig, h);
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
        // The supported upgrade floor: the target release's (its record's meta and its tree), the source's version
        // (the Developer checkout's package.json, else the legacy current release's record).
        let minFrom;
        try { minFrom = effectiveFloor(releaseRecord?.meta?.minFrom ?? null, treeFloor(relDir)); }
        catch (e) { if (e instanceof FloorError) refuse(e.code, `release ${release}: ${e.message}`); throw e; }
        const fromVersion = developer ? developer.version
          : (() => { try { return JSON.parse(readFileSync(join(layout(dataDir).release(ptr.current), 'release.json'), 'utf8')).version ?? null; } catch { return null; } })();
        const made = planFrom(inventory, {
          release, releaseRecord, legacyCurrent: ptr?.current ?? null, composeEnv, developer, fromVersion, minFrom,
          composeFile: developer ? null : readFileSync(join(relDir, 'docker-compose.release.yml'), 'utf8'),
          imageId: (await inspect(ops, 'image', releaseRecord?.images?.shell ?? ''))?.Id ?? null,
          inspect: (cid) => inspected.get(cid) ?? null,
          nodeModulesVolume: nm && await inspect(ops, 'volume', nm) ? nm : null,
        });
        print({ ...savePlan(dataDir, made), notice: ROLLBACK_NOTICE });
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
  } finally { for (const [sig, h] of handlers) process.removeListener(sig, h); }
}

// release-ctl.sh runs it as /workspace/os/release/… with /workspace a symlink to the release tree (vm2 2026-12-02:
// `plan` printed nothing, exit 0): os/main-module.mjs compares real paths.
if (isMainModule(import.meta.url)) process.exitCode = await main();
