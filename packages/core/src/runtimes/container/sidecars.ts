/**
 * OS sidecars on the container runtime (Phase 6 D-S): the `workloads` group's
 * create, start, inspect, list, remove, seed, run and output, over the docker
 * CLI. SidecarManager (the kernel) decides what runs (sidecar-spec.ts), for
 * whom, with which tokens, tool grants and mounts, and keeps its record in
 * the `aura.sidecar.spec` label; this file turns that decision into Docker:
 * the `docker create` argv (network, labels, volumes, the inherited App Home
 * and identity, the tools dir, the mount root), the readiness of the image,
 * the boot check and the throwaway seed container.
 *
 * Setup secrets (D108 `secretEnv`, owner decision 3) travel like every other
 * variable: in the call's env file (envFile.ts), never on an argv.
 *
 * Labels (the actual state, re-learned by `docker ps` after a restart):
 *
 *   D121 ownership (D-11): aura.system-id, aura.managed-by, aura.kind=sidecar,
 *     aura.logical=<instanceId>--<name>, aura.contract, aura.parent=<instanceId>
 *     (the lifecycle parent), aura.app=<appId>
 *   aura.service=<name>       aura.managed=os           aura.sidecar.template=<template>
 *   aura.sidecar.owner=<sidecar that spawned it, or ->
 *   aura.sidecar.spec=<the kernel's JSON record>
 *
 * D121 (F2): every list is this installation's own sidecars (filtered by its
 * systemId and kind, each row classified); `inspect` reports only an owned
 * sidecar; `destroy` re-verifies ownership on an inspect and removes by the
 * container id; `create` refuses a name held by a resource that is not this
 * installation's (D105 `runtime-ownership-collision`). A foreign or ambiguous
 * container is never adopted, reaped or removed. `aura.parent` makes the
 * runner's reaper treat it like any sidecar (removed on stop and crash). Every docker call is async:
 * dynamic sidecars come in bursts, and the kernel's event loop serves every
 * app at once. Argv is golden (test/golden-workload-args.test.mjs). Env never
 * travels as argv: a create, seed or exec hands docker an env file (envFile.ts).
 *
 * The runner's facts are handed in (no runtime import of app-manager, D97).
 */
import { execFile } from 'node:child_process';
import type {
  RuntimeManagedWorkload, RuntimePerAppStorage, RuntimePullCredential, RuntimeStorageState, RuntimeWorkloadCreate, RuntimeWorkloadRun, RuntimeWorkloadRunResult, RuntimeWorkloadState, RuntimeWorkloads,
} from '../ari.js';
import type { ResolvedSidecarSpec } from '../../app-manager/sidecar-spec.js';
import type { SidecarRuntimeFacts } from './backends.js';
import { containerName, sidecarAlias, sidecarContainerName } from './names.js';
import { rawSocketArgs } from '../spawn/networkArgs.js';
import { SidecarHomeError, isRootInstallation, sidecarIdentityArgs, verifiedNonRootUser } from '../spawn/identityArgs.js';
import { containerHomeMount } from '../spawn/homeArgs.js';
import { APP_HOME_PATH } from '../../homes/types.js';
import { MOUNT_ROOT_PATH, MY_TOOLS_PATH } from '../spawn/paths.js';
import { systemTreeMount, systemTreeNodeModules } from '../spawn/systemTreeArgs.js';
import { envFileLines, withEnvFile } from './envFile.js';
import { OWNERSHIP_PS_COLUMNS, labelArgs, ownedFilterArgs, volumeName } from './names.js';
import { OWNERSHIP_KEYS, ASSOCIATION_KEYS, classifyOwnership, ownershipFromFields, ownershipMetadata, type RuntimeResourceKind } from '../ownership.js';
import { RuntimeOwnershipError, RuntimeUnavailableError } from '../types.js';
import { deriveScope } from './ownership.js';

/** What the sidecar mechanism needs of the container runner. */
export interface ContainerSidecarFacts {
  sidecarRuntime(): SidecarRuntimeFacts;
  mountRootSubpath(consumer: string): string;
  /** D107: the instance's own workload network, ensured with the instance's container and the shell on it. */
  isolatedNetwork(instanceId: string): string;
}

/** The OS-sidecar members of the container module's `workloads` group. */
export type ContainerSidecarOps = Omit<RuntimeWorkloads, 'list' | 'remove' | 'removeOf' | 'exec' | 'logs'>;

const MAX_OUTPUT = 4 * 1024 * 1024;
const PULL_TIMEOUT_MS = 10 * 60_000;
/** How long a fresh sidecar must stay up before its start counts. */
const BOOT_CHECK_MS = 400;

interface DockerResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }

/**
 * Run docker; never rejects — the caller decides what a non-zero exit means
 * (only an env file that can't be written does). `envFile`: the call's env
 * lines (envFileLines), handed over as `--env-file` (envFile.ts), never as argv.
 */
function docker(args: string[], opts: { timeoutMs?: number; input?: string; maxBuffer?: number; envFile?: readonly string[] } = {}): Promise<DockerResult> {
  return withEnvFile(args, opts.envFile ?? [], (argv) => dockerRun(argv, opts));
}

function dockerRun(args: string[], opts: { timeoutMs?: number; input?: string; maxBuffer?: number }): Promise<DockerResult> {
  return new Promise((resolve) => {
    // Own timer instead of execFile's `timeout`: the docker CLI forwards the
    // SIGTERM to the exec'd process and then exits CLEANLY, so execFile
    // reports no error at all and a timeout would read as success.
    let timedOut = false;
    const child = execFile('docker', args, {
      maxBuffer: opts.maxBuffer ?? MAX_OUTPUT,
      encoding: 'utf-8',
    }, (err, stdout, stderr) => {
      clearTimeout(timer);
      clearTimeout(hardKill);
      const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      resolve({
        code: timedOut ? null : e ? (typeof e.code === 'number' ? e.code : null) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '') || (e && typeof e.code !== 'number' ? e.message : ''),
        timedOut,
        truncated: e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      });
    });
    let hardKill: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      hardKill = setTimeout(() => child.kill('SIGKILL'), 2_000);
    }, opts.timeoutMs ?? 60_000);
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

async function dockerOk(args: string[], what: string, timeoutMs?: number, envFile?: readonly string[]): Promise<string> {
  const r = await docker(args, { timeoutMs, ...(envFile ? { envFile } : {}) });
  if (r.code !== 0) throw new Error(`${what}: ${r.stderr.trim() || `docker exited ${r.code}`}`);
  return r.stdout;
}

/**
 * `docker pull`, with the credential (if any) in a throwaway auth file that is
 * always removed. A failure carries the registry's words (redacted) as
 * `output`; the kernel tells an auth refusal from it (SidecarManager).
 */
async function pullImage(image: string, cred: RuntimePullCredential | null): Promise<void> {
  const auth = cred ? cred.authFile() : null;
  try {
    const r = await docker([...(auth ? ['--config', auth.dir] : []), 'pull', image], { timeoutMs: PULL_TIMEOUT_MS });
    if (r.code === 0) return;
    const raw = r.stderr.trim() || (r.timedOut ? 'timed out' : `docker exited ${r.code}`);
    const out = cred ? cred.redact(raw) : raw;
    throw Object.assign(new Error(`docker pull ${image}: ${out}`), { output: out });
  } finally {
    auth?.dispose();
  }
}

/**
 * The env of one sidecar create, in two parts that never share a key: `argv`
 * (the request's env, HOME, the identity: the variables that stood on the
 * command line before the env file) and `file` (the setup secrets none of
 * those replaces). Both go into the one env file (envFile.ts).
 */
export function sidecarCreateEnv(req: RuntimeWorkloadCreate, rt: SidecarRuntimeFacts): { argv: Record<string, string>; file: Record<string, string> } {
  const { instanceId, appId, spec } = req;
  const identity: Record<string, string> = spec.inheritIdentity ? {
    AURA_APP_ID: appId,
    AURA_INSTANCE_ID: instanceId,
    AURA_SIDECAR_NAME: spec.name,
    AURA_OS_URL: rt.osApiBase,
    OS_API_BASE: rt.osApiBase,
    AURA_SHELL_HOSTNAME: rt.shellHostname,
    ...(req.token ? { AURA_INSTANCE_TOKEN: req.token } : {}),
  } : {};
  const secret = req.secretEnv ?? {};
  const plain = Object.fromEntries(Object.entries(req.env).filter(([k]) => !Object.prototype.hasOwnProperty.call(secret, k)));
  // HOME after the template env (a template can't point it elsewhere while
  // the mount is there); identity last: a template env key can't replace
  // the OS's own values.
  const argv = { ...plain, ...(spec.inheritHome ? { HOME: req.home?.logicalPath ?? APP_HOME_PATH } : {}), ...identity };
  const file = Object.fromEntries(Object.entries(secret).filter(([k]) => !Object.prototype.hasOwnProperty.call(argv, k)));
  return { argv, file };
}

function volumeArgs(spec: ResolvedSidecarSpec): string[] {
  return spec.volumes.flatMap((v) => ['--mount',
    `type=volume,source=${v.source},target=${v.target}${v.subpath ? `,volume-subpath=${v.subpath}` : ''}`]);
}

/**
 * A tools allowlist dir, mounted the way the runner mounts an app's. `dirKey`
 * is the instance id for the app's own set, or the consumer key
 * `<inst>--<name>` for a sidecar's own.
 */
async function toolArgs(rt: SidecarRuntimeFacts, dirKey: string, image: string): Promise<string[]> {
  const r = await docker(['image', 'inspect', image, '--format', '{{range .Config.Env}}{{println .}}{{end}}']);
  const basePath = r.stdout.split('\n').find((l) => l.startsWith('PATH='))?.slice('PATH='.length)
    ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  return [
    ...(rt.toolsMode === 'symlink'
      ? ['--mount', `type=volume,source=${rt.appDataVolume},target=/aura/all-tools,volume-subpath=aura/toolchain/bin,readonly`]
      : []),
    '--mount', `type=volume,source=${rt.appDataVolume},target=${MY_TOOLS_PATH},volume-subpath=aura/runtime/${dirKey}/tools,readonly`,
    ...systemTreeMount(rt.systemTree, 'packages', '/workspace/packages'),
    ...systemTreeNodeModules(rt.systemTree),
    '-e', `PATH=${MY_TOOLS_PATH}:${basePath}`,
    ...systemTreeMount(rt.systemTree, 'os/bashrc.aura.sh', '/etc/profile.d/aura-prompt.sh'),
  ];
}

/**
 * B12b (owner decision 7): the user a root installation's inheritHome sidecar
 * runs as, verified here before anything is created: the template's `user`,
 * else the image's own Config.User (`docker image inspect`), only as a
 * numeric non-root `uid[:gid]` (identityArgs `verifiedNonRootUser`; a name or
 * an empty user is never assumed to be non-root). A runtime that goes on
 * pins it with `--user` (identityArgs `sidecarIdentityArgs`, `rootHomeUser`).
 *
 * Then (c), cannot escalate: no capabilities and no-new-privileges are set,
 * but this runtime can't mount the home nosuid. Docker's `--mount` has no
 * nosuid for a writable volume or bind, and a nosuid bind made on the host
 * (the mounts helper) doesn't survive a daemon restart, after which the
 * restart policy starts the sidecar again without it. So it is refused, fail
 * closed, until the runtime can give the guarantee itself.
 */
const HOME_NOSUID_UNAVAILABLE = 'the container runtime cannot mount the home nosuid (docker\'s --mount has no nosuid for a writable volume, and a host-side nosuid bind would not survive a daemon restart)';

/** (a): the verified non-root user, or a `sidecar-home-root-user` refusal. */
async function rootHomeUser(req: RuntimeWorkloadCreate): Promise<string> {
  const { spec, appId } = req;
  let user = spec.user;
  if (user === undefined) {
    const r = await docker(['image', 'inspect', spec.image, '--format', '{{.Config.User}}']);
    if (r.code !== 0) throw new Error(`docker image inspect ${spec.image}: ${r.stderr.trim()}`);
    user = r.stdout.trim();
  }
  const verified = verifiedNonRootUser(user);
  if (!verified) throw SidecarHomeError.rootUser(appId, spec.template, spec.image, user);
  return verified;
}

/** One OS sidecar's `docker create`: its argv and its env file's lines (envFile.ts). */
export interface SidecarCreate { args: string[]; envFile: string[] }

/** The `docker create` of one OS sidecar (golden: test/golden-workload-args.test.mjs). */
export async function sidecarCreateArgs(
  req: RuntimeWorkloadCreate, rt: SidecarRuntimeFacts,
  facts: { mountRootSubpath(consumer: string): string; baseImage: string; network?: string; /** D121: this installation's systemId (its labels). */ systemId: string },
): Promise<SidecarCreate> {
  const { instanceId, appId, spec } = req;
  // B12b: a root installation's home sidecar: verified non-root and unable to escalate, else refused here.
  // (a) first, then (c): no nosuid home here, so a verified user is refused too (sidecarIdentityArgs has its flags).
  if (spec.inheritHome && isRootInstallation(req.parentIdentity)) {
    await rootHomeUser(req);
    throw SidecarHomeError.escalation(appId, spec.template, 'container', HOME_NOSUID_UNAVAILABLE);
  }
  // D121 O6: named in this installation's physical scope; its instance reaches it at its alias (`aura-<inst>--<name>`).
  const container = sidecarContainerName(deriveScope(facts.systemId), instanceId, spec.name);
  const consumer = `${instanceId}--${spec.name}`;
  // inheritHome: the parent's App Home (D65) the kernel resolved; never a Private Home.
  const homeMount = spec.inheritHome && req.home ? containerHomeMount({ appDataVolume: rt.appDataVolume, home: req.home }) : [];
  const a: string[] = [
    // D107: an isolated sidecar is on its instance's own network only (`facts.network`), else the shared one.
    'create', '--name', container, '--network', facts.network ?? rt.network, '--network-alias', sidecarAlias(instanceId, spec.name),
    '--restart', spec.restart,
    // No raw sockets unless the template's reviewed privileged/NET_RAW asks (spawn/networkArgs.ts, D88 S1).
    ...rawSocketArgs(spec),
    // D121 (F2): system ownership, the lifecycle parent (aura.parent) and the app (aura.app); throws when invalid.
    ...labelArgs(ownershipMetadata({ systemId: facts.systemId, kind: 'sidecar', logical: consumer, parent: instanceId, app: appId })),
    '--label', `aura.service=${spec.name}`,
    '--label', 'aura.managed=os',
    '--label', `aura.sidecar.template=${spec.template}`,
    '--label', `aura.sidecar.owner=${req.owner ?? '-'}`,
    '--label', `aura.sidecar.spec=${req.record}`,
    ...spec.dns.flatMap((d) => ['--dns', d]),
    ...(spec.dnsSearch ?? []).flatMap((d) => ['--dns-search', d]),
    ...(spec.extraHosts ?? []).flatMap((h) => ['--add-host', h]),
    ...spec.publish.flatMap((p) => ['-p', `${p.host}:${p.container}`]),
    ...volumeArgs(spec),
    // inheritHome: the app's own App Home (spawn/homeArgs.ts): the sidecar doesn't exceed its app.
    ...homeMount,
    // The env (template env, HOME, identity with the token, setup secrets: sidecarCreateEnv) is in the env file, below.
    ...spec.capabilities.flatMap((c) => ['--cap-add', c]),
    ...spec.devices.flatMap((d) => ['--device', d]),
    ...(spec.privileged ? ['--privileged'] : []),
    ...(spec.limits?.memory ? ['--memory', spec.limits.memory] : []),
    ...(spec.limits?.cpus ? ['--cpus', String(spec.limits.cpus)] : []),
    ...(spec.user ? ['--user', spec.user] : []),
    // P5-3, B12: a sidecar that inherits the app's home never runs as more than the app.
    ...sidecarIdentityArgs(spec, req.parentIdentity, { appDataVolume: rt.appDataVolume, instanceId, baseImage: facts.baseImage }),
    ...(spec.workdir ? ['--workdir', spec.workdir] : []),
    ...(spec.inheritPermissions && req.permissions?.length ? ['-e', `AURA_PERMISSIONS=${req.permissions.join(',')}`] : []),
  ];
  // inheritTools: the app's own dir (whole set); ownTools: the sidecar's dir.
  if (spec.inheritTools) a.push(...await toolArgs(rt, instanceId, spec.image));
  else if (spec.ownTools) a.push(...await toolArgs(rt, consumer, spec.image));
  if (spec.mounts.own || spec.mounts.inherit) {
    a.push('--mount', `type=volume,source=${rt.appDataVolume},target=${MOUNT_ROOT_PATH},volume-subpath=${facts.mountRootSubpath(consumer)}`,
      '-e', `AURA_MOUNT_ROOT=${MOUNT_ROOT_PATH}`);
  }
  a.push(spec.image, ...spec.command);
  // The order and precedence: sidecarCreateEnv. Docker reads the file before every `-e` above.
  const env = sidecarCreateEnv(req, rt);
  return { args: a, envFile: envFileLines({ ...env.argv, ...env.file }) };
}

/** One container as `docker inspect` reports it, with its exact id; null when there is none. */
async function inspectRaw(ref: string): Promise<(RuntimeWorkloadState & { id: string }) | null> {
  const r = await docker(['inspect', '--format', '{{.Name}}\t{{.State.Status}}\t{{json .Config.Labels}}\t{{.RestartCount}}\t{{.Id}}', ref]);
  if (r.code !== 0) return null;
  const [name, state, labels, restarts, id] = r.stdout.trim().split('\t');
  if (!id?.trim()) return null;
  let parsed: Record<string, string> = {};
  try { parsed = (JSON.parse(labels ?? '{}') ?? {}) as Record<string, string>; } catch { /* no labels: ambiguous */ }
  return { ref: (name ?? ref).replace(/^\//, ''), state: state ?? 'unknown', tags: parsed, restarts: Number(restarts) || 0, id: id?.trim() ?? '' };
}

/** The D105 refusal for a container this installation does not own (D-5: never adopted, replaced or removed). */
function notOwned(ref: string, found: RuntimeWorkloadState & { id: string }, systemId: string, kind: RuntimeResourceKind, what: string): RuntimeOwnershipError {
  const v = classifyOwnership(found.tags, systemId, { expectKind: kind });
  return new RuntimeOwnershipError('runtime-ownership-collision', 'container',
    `${ref} is held by ${v.class} container ${found.id.slice(0, 12) || found.ref} (${v.reason}); ${what}`,
    'aura runtime ownership names it; adopt it (`aura runtime adopt`), or remove it outside Aura if it is not needed',
    { ref: `container:${found.id || found.ref}`, name: found.ref, kind: found.tags[OWNERSHIP_KEYS.kind] ?? kind, class: v.class, reason: v.reason, ...(v.systemId ? { systemId: v.systemId } : {}) });
}

const isOwned = (tags: Readonly<Record<string, string>>, systemId: string, kind: RuntimeResourceKind): boolean =>
  classifyOwnership(tags, systemId, { expectKind: kind }).class === 'owned';

/**
 * A sidecar whose program or script interpreter carries file capabilities with the effective bit (`setcap …=ep`)
 * cannot be executed under `--cap-drop ALL` + `no-new-privileges` (execve answers EPERM: the shell says "bad
 * interpreter: Operation not permitted"). AuraOS never grants them; the image must drop them. Named so the
 * owner and the app's author see why, not just the words (Open WebUI's open-terminal `python3-ot cap_setgid=ep`).
 */
export function execRefusedHint(words: string): string {
  return /(bad interpreter|exec[^\n]*): Operation not permitted|operation not permitted[^\n]*exec/i.test(words)
    ? '\nexec refused: a program or interpreter in the image carries file capabilities (getcap), which AuraOS never grants'
      + ' to a sidecar (--cap-drop ALL, no-new-privileges); remove them in the image (setcap -r <file>)'
    : '';
}

async function lastWords(ref: string): Promise<string> {
  const logs = await docker(['logs', '--tail', '20', ref]);
  return (logs.stdout + logs.stderr).trim();
}

/**
 * The container module's OS-sidecar operations over the runner's facts. `opts.systemId`: this installation's D47
 * systemId (D121): what it creates carries it, and it lists, adopts and removes only what verifies as its own.
 */
export function containerSidecars(runner: ContainerSidecarFacts, opts: {
  baseImage: string; systemId: () => string;
  /**
   * D-6: exact engine refs (`volume:<name>`) of the owner-approved claim record, the same set `containerOwnership`
   * takes. Not wired yet: `aura runtime adopt --apply` (which records claims) is pending, so a claimed-but-unlabelled
   * legacy volume is recognised as soon as the composition root hands the record in here.
   */
  claims?: () => ReadonlySet<string>;
}): ContainerSidecarOps {
  const pulls = new Map<string, Promise<void>>();
  /**
   * D121 (F2): this installation's OS sidecars (`extra`: further filters), each row classified on its own labels;
   * a foreign or ambiguous one is skipped (never adopted, reconciled or reaped). Columns: name, state, parent, record.
   */
  const listOwned = async (extra: string[]): Promise<Array<[string, string, string, string]> | null> => {
    const systemId = opts.systemId();
    const r = await docker(['ps', '-a', ...ownedFilterArgs(systemId, 'sidecar'), '--filter', 'label=aura.managed=os', ...extra,
      '--format', `{{.Names}}\t{{.State}}\t{{.Label "aura.sidecar.spec"}}\t${OWNERSHIP_PS_COLUMNS}`]);
    if (r.code !== 0) return null;
    const rows: Array<[string, string, string, string]> = [];
    for (const line of r.stdout.split('\n').filter(Boolean)) {
      const [ref, state, record, ...own] = line.split('\t');
      const labels = ownershipFromFields(own);
      if (!ref || !isOwned(labels, systemId, 'sidecar')) {
        console.warn(`[sidecars] ${ref}: not verified as this installation's sidecar: not listed, not touched`);
        continue;
      }
      rows.push([ref, state ?? 'unknown', labels[ASSOCIATION_KEYS.parent] ?? '', record ?? '']);
    }
    return rows;
  };
  return {
    ref: (instanceId, name) => sidecarContainerName(deriveScope(opts.systemId()), instanceId, name),
    host: sidecarAlias,
    async listOf(instanceId) {
      const rows = await listOwned(['--filter', `label=aura.parent=${instanceId}`]);
      if (!rows) throw new Error('docker ps: the sidecar list failed');
      return rows.filter(([, , parent]) => parent === instanceId)
        .map(([ref, state, , record]): RuntimeManagedWorkload => ({ ref, instanceId, state, ...(record ? { record } : {}) }));
    },
    async listManaged() {
      const rows = await listOwned([]);
      return rows && rows.map(([ref, , instanceId, record]): RuntimeManagedWorkload => ({ ref, instanceId, ...(record ? { record } : {}) }));
    },
    async spawnedBy(instanceId, owner) {
      // Ids only; the caller inspects each (an `inspect` reports owned sidecars only).
      const out = await dockerOk(['ps', '-aq', ...ownedFilterArgs(opts.systemId(), 'sidecar'), '--filter', 'label=aura.managed=os',
        '--filter', `label=aura.parent=${instanceId}`, '--filter', `label=aura.sidecar.owner=${owner}`], 'docker ps');
      return out.split('\n').filter(Boolean);
    },
    // D121 (F2): only this installation's own sidecar is reported (absent otherwise): its record, nonce and
    // mounts are never read from a foreign or ambiguous container.
    async inspect(ref) {
      const found = await inspectRaw(ref);
      if (!found || !isOwned(found.tags, opts.systemId(), 'sidecar')) return null;
      const { id: _id, ...state } = found;
      return state;
    },
    // D121 F1 (C18 P2): both names of a per-app sidecar volume, each classified on its own labels by the one
    // ownership vocabulary (`classifyOwnership`, D-5/D-11) and the D-6 claim refs (`opts.claims`, the resolver's
    // `volume:<name>` refs). The kernel decides what to mount (sidecar-spec `perAppVolumeSource`).
    async perAppStorage(logical): Promise<RuntimePerAppStorage> {
      const systemId = opts.systemId();
      const claims = opts.claims?.() ?? new Set<string>();
      const one = async (name: string): Promise<RuntimeStorageState> => {
        const r = await docker(['volume', 'inspect', '--format', '{{json .Labels}}', name]);
        if (r.code !== 0) {
          if (/no such volume/i.test(r.stderr + r.stdout)) return { name, state: 'absent' };
          // Unreadable is never absent: absent would fall back to an empty subpath over existing data. The daemon's
          // words go to the log only (they may name host paths); the caller gets a runtime-unavailable refusal.
          console.warn(`[sidecars] docker volume inspect ${name} failed: ${(r.stderr || r.stdout).trim().slice(-500)}`);
          throw new RuntimeUnavailableError('runtime-unreachable', 'container', `the container runtime could not read the volume ${name}: the sidecar is not started`);
        }
        let labels: Record<string, string> = {};
        try { labels = (JSON.parse(r.stdout.trim() || 'null') as Record<string, string> | null) ?? {}; }
        catch { return { name, state: 'unowned', class: 'ambiguous', reason: 'unreadable-labels' }; }
        const v = classifyOwnership(labels, systemId, { expectKind: 'volume', claimed: claims.has(`volume:${name}`) });
        if (v.class === 'owned') {
          // A verified label set names the logical volume it is (the migration writes `aura-<appId>-<vol>`).
          if (v.reason === 'verified' && labels[OWNERSHIP_KEYS.logical] !== logical) return { name, state: 'unowned', class: 'ambiguous', reason: 'logical-mismatch' };
          return { name, state: 'owned', reason: v.reason };
        }
        return { name, state: 'unowned', class: v.class, reason: v.reason, ...(v.systemId ? { systemId: v.systemId } : {}) };
      };
      return { runtime: 'container', logical, scoped: await one(volumeName(deriveScope(systemId), logical)), legacy: await one(logical) };
    },
    async prepareImage(image, credential) {
      if ((await docker(['image', 'inspect', '--format', '{{.Id}}', image])).code === 0) return;
      const cred = (await credential?.()) ?? null;
      // A credentialed pull is never shared with an anonymous one (or another source's).
      const key = cred ? `${image}\0${cred.source}` : image;
      let pull = pulls.get(key);
      if (!pull) {
        pull = pullImage(image, cred);
        pulls.set(key, pull);
        void pull.finally(() => pulls.delete(key)).catch(() => undefined);
      }
      await pull;
    },
    async instanceEnv(instanceId) {
      const r = await docker(['inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', containerName(deriveScope(opts.systemId()), instanceId)]);
      const env: Record<string, string> = {};
      for (const line of r.stdout.split('\n')) {
        const i = line.indexOf('=');
        if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
      }
      return env;
    },
    async seed({ instanceId, spec, env, secretEnv }) {
      const rt = { ...runner.sidecarRuntime(), ...(spec.network === 'instance' ? { network: runner.isolatedNetwork(instanceId) } : {}) };
      // aura.mount=1 keeps the throwaway out of sidecar listings; aura.parent
      // lets the reaper remove it if the instance dies mid-seed.
      // D121: a helper of this installation, collected with its parent (aura.parent).
      const helper = labelArgs(ownershipMetadata({ systemId: opts.systemId(), kind: 'helper', logical: `${instanceId}--${spec.name}--seed`, parent: instanceId }));
      const args = ['run', '--rm', '--network', rt.network, ...rawSocketArgs(spec), '--label', 'aura.mount=1', ...helper,
        ...volumeArgs(spec),
        ...(spec.user ? ['--user', spec.user] : []),
        ...(spec.workdir ? ['--workdir', spec.workdir] : []),
        spec.image, ...spec.seed!.command];
      // The env and the setup secrets (D108, owner decision 3) in the one env file; a secret replaces its env key.
      const r = await docker(args, { timeoutMs: 10 * 60_000, envFile: envFileLines({ ...env, ...(secretEnv ?? {}) }) });
      if (r.code !== 0) throw new Error(`seed for ${spec.name} failed: ${(r.stderr || r.stdout).trim().slice(-2000)}`);
    },
    async create(req) {
      // D107: mandatory isolation is this runtime's to enforce (its feature says so), or the create is refused.
      const network = req.spec.network === 'instance' ? runner.isolatedNetwork(req.instanceId) : undefined;
      const systemId = opts.systemId();
      const name = sidecarContainerName(deriveScope(systemId), req.instanceId, req.spec.name);
      // D121 (F2): a name held by a container this installation does not own is a collision, never replaced.
      const holder = await inspectRaw(name);
      if (holder && !isOwned(holder.tags, systemId, 'sidecar')) throw notOwned(name, holder, systemId, 'sidecar', 'the sidecar is not created');
      const { args, envFile } = await sidecarCreateArgs(req, runner.sidecarRuntime(), {
        mountRootSubpath: (c) => runner.mountRootSubpath(c), baseImage: opts.baseImage, systemId, ...(network ? { network } : {}),
      });
      return (await dockerOk(args, `docker create ${name}`, undefined, envFile)).trim();
    },
    async start(id, ref) {
      const started = await docker(['start', id]);
      if (started.code !== 0) {
        await docker(['rm', '-f', id]);
        throw new Error(`docker start ${ref}: ${started.stderr.trim()}`);
      }
      // A runtime that dies on boot (bad command, missing config) should fail
      // the spawn with its own words, not leave a corpse behind.
      await new Promise((r) => setTimeout(r, BOOT_CHECK_MS));
      const after = await inspectRaw(id);
      if (!after || after.state !== 'running') {
        const words = await lastWords(ref);
        await docker(['rm', '-f', id]);
        throw new Error(`${ref} exited right after start:\n${words || '(no output)'}${execRefusedHint(words)}`);
      }
    },
    async attachInstance(instanceId) {
      runner.isolatedNetwork(instanceId);
    },
    // D121 (F2): removal only after an inspect that re-verifies ownership, by the container's exact id.
    async destroy(ref, o = {}) {
      const systemId = opts.systemId();
      const found = await inspectRaw(ref);
      if (!found || !found.id) {
        if (o.quiet) return;
        throw new Error(`docker rm ${ref}: no such container`);
      }
      if (!isOwned(found.tags, systemId, 'sidecar')) {
        const err = notOwned(ref, found, systemId, 'sidecar', 'it is not removed');
        if (o.quiet) { console.warn(`[sidecars] ${err.message}`); return; }
        throw err;
      }
      if (o.quiet) { await docker(['rm', '-f', found.id]); return; }
      await dockerOk(['rm', '-f', found.id], `docker rm ${ref}`);
    },
    async run(ref, req: RuntimeWorkloadRun): Promise<RuntimeWorkloadRunResult> {
      const r = await docker(['exec',
        ...(req.stdin !== undefined ? ['-i'] : []),
        ...(req.user ? ['--user', req.user] : []),
        ...(req.workdir ? ['--workdir', req.workdir] : []),
        ref, ...req.argv], { timeoutMs: req.timeoutMs, input: req.stdin, envFile: envFileLines(req.env) });
      return { exitCode: r.timedOut ? null : r.code, stdout: r.stdout, stderr: r.stderr, truncated: r.truncated, timedOut: r.timedOut };
    },
    async output(ref, o) {
      const r = await docker(['logs', '--tail', String(o.tail),
        ...(o.since ? ['--since', o.since] : []),
        ...(o.timestamps ? ['--timestamps'] : []),
        ref]);
      if (r.code !== 0) throw new Error(`docker logs ${ref}: ${r.stderr.trim()}`);
      return { stdout: r.stdout, stderr: r.stderr };
    },
    lastWords,
  };
}
