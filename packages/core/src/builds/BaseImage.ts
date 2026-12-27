import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, openSync, readSync, closeSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The `aura-base` image — what every `sandbox: "container"` app and every
 * helper container (mounts, port forwards, sidecar seeding) runs from.
 *
 * `docker compose up` builds it (build-only `aura-base` service), so normally
 * it is already there. This module is the safety net for every other way the
 * shell can come up without it (compose run with `--no-deps`, the image pruned,
 * an older checkout, a remote daemon): the onboarding card's `ensure()` checks
 * once at boot and, when the image is missing, builds it from
 * `/workspace/Dockerfile` in the background. Container spawns wait for it
 * through `whenReady()` (the one instance `bootSystem()` holds).
 *
 * The build is BuildKit through the image's buildx plugin (D94 IC-3): the
 * Dockerfile's network steps use secret, tmpfs and named-context mounts, which
 * the legacy builder can't parse. The context is the Dockerfile's directory;
 * BuildKit sends only the files a step references (the aura-base stage reads
 * one, os/infra/build-env.sh), so the gigabyte checkout is not transferred.
 * `#N [stage k/M] <instruction>` lines (`--progress=plain`) are the progress.
 * A shell image without buildx (built before IC-3) can't build it: the error
 * says to rebuild on the host, where compose builds with BuildKit.
 *
 * State lives in `<dataDir>/aura/first-boot/base-image.{json,log}` (same shape
 * as the self-updater's job files); `onChange()` listeners get every state
 * change — the shell turns them into a notification.
 *
 * D94: with an infrastructure config the build gets the same inputs as the
 * release builder's image build (infra/build.ts `releaseBuildInfra`, rendered
 * to Docker flags by `infraBuildFlags`, the twin of os/release/builder.mjs):
 * the build args, the BuildKit secret files (secret mounts only, never args,
 * env or layers), the named context `aura-infra-public` and the release-image
 * host mappings. As the builder, it first pulls the stage's registry bases by
 * the daemon (its proxy, mirrors and login, D94 §6.5) and, when the
 * release-image share names servers/search or the profile is restricted,
 * checks the daemon's resolver (D94-DNS-1, the builder's checkBuildResolver).
 * Inputs that can't be prepared or checked fail the build without running it
 * (fail closed); the run dir with the secret files is removed when it ends.
 * Not covered (as before): the tag is not keyed by the infra digest, so a
 * present image is not rebuilt when the config changes.
 *
 * Present means usable: the image's Node must satisfy the root `engines.node`
 * (Phase 6 G, nodeRequirement.ts). A stale image is rebuilt like a missing
 * one; still stale after the build, it fails with both versions named.
 */
import { nodeMismatch, requiredNodeNextTo } from './nodeRequirement.js';
import { BASE_IMAGE_BUILD_TIMEOUT_MS } from './timeouts.js';
import type { BaseImageInfra, BuildInfraInputs, InfraNetworkShare } from '../infra/types.js';

export const BASE_IMAGE = process.env['AURA_BASE_IMAGE'] ?? 'aura-base';
export const BASE_IMAGE_TARGET = 'aura-base';

export type BaseImagePhase = 'checking' | 'ready' | 'building' | 'failed';

export interface BaseImageState {
  image: string;
  phase: BaseImagePhase;
  /** Set while building: 0..1 from the builder's `Step N/M`, null before the first step. */
  progress: number | null;
  /** Current builder step, e.g. "RUN apt-get update && …" (trimmed). */
  step?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  /** True when this process built the image (vs. found it present). */
  built?: boolean;
  /** The image's Node and the required range (`engines.node`); null when unknown. */
  node?: { version: string | null; required: string | null };
}

/**
 * Parse one build progress line → { n, of, text }: BuildKit's plain progress
 * `#6 [aura-base 2/4] RUN apt-get …` (also `[2/4]`), or the legacy builder's
 * `Step 3/7 : RUN apt-get …`.
 */
export function parseBuildStep(line: string): { n: number; of: number; text: string } | null {
  const t = line.trim();
  const m = /^#\d+ \[(?:[^\]]*? )?(\d+)\/(\d+)\] (.*)$/.exec(t) ?? /^Step (\d+)\/(\d+) : (.*)$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  const of = Number(m[2]);
  if (!of || n > of) return null;
  return { n, of, text: m[3]!.trim() };
}

const MAX_STEP_TEXT = 120;
const LOG_TAIL_BYTES = 256 * 1024;
const BUILD_TIMEOUT_MS = BASE_IMAGE_BUILD_TIMEOUT_MS;

export interface BaseImageDeps {
  /** True when the image exists locally. */
  exists(image: string): boolean;
  /** The image's Node version (read, never run); null or absent: unknown, not checked. */
  nodeVersion?(image: string): string | null;
  /** Run the build; call `onLine` per output line; resolve with the exit code. `extra`: the D94 flags (infraBuildFlags). */
  build(image: string, dockerfile: string, onLine: (line: string) => void, extra?: readonly string[]): Promise<number>;
  /** D94: pull a registry base by the DAEMON (absent: an infrastructure config refuses the build; runtimes/container/baseImageDaemon.ts). */
  pull?(ref: string): Promise<{ ok: boolean; out: string }>;
  /** D94-DNS-1: the daemon's resolver as a default-bridge container from `ref` sees it. */
  resolvConf?(ref: string): Promise<{ ok: boolean; out: string }>;
}

/** The registry bases of the aura-base stage, by the release builder's own parser (os/release/images.mjs next to the Dockerfile). */
async function registryBasesOf(dockerfile: string, buildArgs: Record<string, string>): Promise<string[]> {
  const mod = await import(pathToFileURL(join(dirname(dockerfile), 'os', 'release', 'images.mjs')).href) as
    { registryBases(text: string, targets: string[], args: Record<string, string>): string[] };
  return mod.registryBases(readFileSync(dockerfile, 'utf8'), [BASE_IMAGE_TARGET], buildArgs);
}

const tail = (out: string, n: number) => out.trim().split('\n').slice(-n).join(' / ');
const codedError = (code: string, message: string) => Object.assign(new Error(`${message} (${code})`), { code });

/**
 * The build's `release-image` share (host mappings to set, resolver to verify), or null when the config sets no
 * name resolution. A refused share, or name resolution without that share, throws (D94-DNS-1, fail closed).
 */
export function releaseImageShare(inputs: BuildInfraInputs): InfraNetworkShare | null {
  if (!inputs.network) return null;
  const share = inputs.network.shares['release-image'];
  if (!share) throw new Error('the build\'s name resolution has no release-image share: rebuild its inputs');
  if (share.refused) throw new Error(`${share.refused.message}: ${share.refused.fix} (${share.refused.code})`);
  return share;
}

/**
 * D94-DNS-1, as the release builder's checkBuildResolver: when the release-image share names servers/search or the
 * profile is restricted, the daemon's resolver (read by `resolvConf` from a default-bridge container of `probe`)
 * must carry it. Throws (fail closed); returns the evidence line, or null when there is nothing to check.
 */
export async function checkDaemonResolver(
  infra: BaseImageInfra, probe: string | undefined, resolvConf: (ref: string) => Promise<{ ok: boolean; out: string }>,
): Promise<string | null> {
  const net = infra.inputs.network;
  const share = net?.shares['release-image'];
  if (!net || !share || (!share.verify.servers.length && !share.verify.search.length && !net.restricted)) return null;
  if (!probe) throw codedError('infra-dns-unverifiable', 'the image build needs the daemon\'s resolver checked (D94-DNS-1) but no base image is there to read it from');
  const r = await resolvConf(probe);
  if (!r.ok) throw codedError('infra-dns-unverifiable', `the Docker daemon's resolver could not be read (${tail(r.out, 2)}): the configured name resolution is required for the image build, so it is not built on an unknown resolver`);
  const p = infra.checkResolver(share, { consumer: 'release-image', resolvConf: r.out, restricted: net.restricted, configuredServers: net.view.servers });
  if (p.length) throw Object.assign(new Error(`${p.map((x) => x.message).join('; ')} (${p[0]!.code})`), { code: p[0]!.code, fix: p[0]!.fix });
  return `D94-DNS-1 the daemon's resolver carries the configured name resolution (servers ${share.verify.servers.join(',') || '-'}, search ${share.verify.search.join(',') || '-'}, restricted ${net.restricted})`;
}

/**
 * The D94 inputs as `docker buildx build` flags, exactly as os/release/builder.mjs renders them for
 * its image build: `--build-arg` per build arg, `--secret id=…,src=…` per secret file, the named
 * context `aura-infra-public`, and `--add-host` per host mapping of the `release-image` share. A
 * refused share, or name resolution without that share, throws (D94-DNS-1, fail closed).
 */
export function infraBuildFlags(inputs: BuildInfraInputs): string[] {
  const args: string[] = [];
  for (const [k, v] of Object.entries(inputs.buildArgs)) args.push('--build-arg', `${k}=${v}`);
  for (const sid of Object.keys(inputs.secrets).sort()) args.push('--secret', `id=${sid},src=${inputs.secrets[sid as keyof typeof inputs.secrets]}`);
  if (inputs.publicContext) args.push('--build-context', `aura-infra-public=${inputs.publicContext}`);
  for (const h of releaseImageShare(inputs)?.apply.hosts ?? []) args.push('--add-host', `${h.name}:${h.ip}`);
  return args;
}

const defaultDeps: BaseImageDeps = {
  exists(image) {
    const r = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { stdio: 'ignore', timeout: 15_000 });
    return r.status === 0;
  },
  // The official node images set NODE_VERSION: read it, never run the image.
  nodeVersion(image) {
    const r = spawnSync('docker', ['image', 'inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', image], { encoding: 'utf-8', timeout: 15_000 });
    if (r.status !== 0) return null;
    const line = r.stdout.split('\n').find((l) => l.startsWith('NODE_VERSION='));
    return line ? line.slice('NODE_VERSION='.length).trim() || null : null;
  },

  build(image, dockerfile, onLine, extra = []) {
    return new Promise((resolve) => {
      if (spawnSync('docker', ['buildx', 'version'], { stdio: 'ignore', timeout: 15_000 }).status !== 0) {
        onLine('[aura] this shell image has no docker buildx plugin, and the aura-base stage needs BuildKit: rebuild on the host (docker compose up -d --build)');
        resolve(1);
        return;
      }
      const child = spawn('docker', ['buildx', 'build', '--progress=plain', '--load', '-t', image, '--target', BASE_IMAGE_TARGET,
        ...extra, '-f', dockerfile, dirname(dockerfile)], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      const timer = setTimeout(() => { onLine(`[aura] build timed out after ${BUILD_TIMEOUT_MS / 60_000} min`); child.kill('SIGKILL'); }, BUILD_TIMEOUT_MS);
      let buf = '';
      const feed = (d: Buffer) => {
        buf += d.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const l of lines) onLine(l);
      };
      child.stdout.on('data', feed);
      child.stderr.on('data', feed);
      child.on('error', (err) => { onLine(`[aura] could not run docker: ${err.message}`); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (buf) onLine(buf);
        resolve(code ?? 1);
      });
    });
  },
};

export interface BaseImageOpts {
  dataDir: string;
  /** Dockerfile holding the `aura-base` stage. Default `/workspace/Dockerfile`. */
  dockerfile?: string;
  image?: string;
  deps?: BaseImageDeps;
  /**
   * D94: prepares this build's infrastructure inputs (the composition root passes infra/build.ts
   * `releaseBuildInfra`); null without a config. `dir` holds the secret files and is removed after the build.
   */
  infra?: (runId: string) => Promise<BaseImageInfra | null>;
  /** D94: the daemon operations for `infra` (runtimes/container/baseImageDaemon.ts), added to the default deps. */
  daemon?: Pick<BaseImageDeps, 'pull' | 'resolvConf'>;
}

export class BaseImage {
  readonly image: string;
  private readonly dir: string;
  private readonly dockerfile: string;
  private readonly deps: BaseImageDeps;
  private readonly infra: BaseImageOpts['infra'];
  private state: BaseImageState;
  private inflight: Promise<void> | null = null;
  private readonly listeners = new Set<(s: BaseImageState) => void>();

  constructor(opts: BaseImageOpts) {
    this.image = opts.image ?? BASE_IMAGE;
    this.dir = join(opts.dataDir, 'aura', 'first-boot');
    this.dockerfile = opts.dockerfile ?? '/workspace/Dockerfile';
    this.deps = opts.deps ?? { ...defaultDeps, ...opts.daemon };
    this.infra = opts.infra;
    this.state = { image: this.image, phase: 'checking', progress: null };
  }

  get current(): BaseImageState { return { ...this.state }; }

  /** Called on every state change; returns the unsubscribe. */
  onChange(fn: (s: BaseImageState) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  get logFile(): string { return join(this.dir, 'base-image.log'); }

  /** Last 256 KB of the latest build transcript, or null when there was none. */
  readLog(): string | null {
    const f = this.logFile;
    if (!existsSync(f)) return null;
    const size = statSync(f).size;
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const fd = openSync(f, 'r');
    try {
      const b = Buffer.alloc(size - start);
      readSync(fd, b, 0, b.length, start);
      return b.toString('utf-8');
    } finally { closeSync(fd); }
  }

  /**
   * Make sure the image exists. Present → resolves at once. Missing → builds it;
   * concurrent callers share the one build. After a failure the next call
   * builds again (that is the retry).
   */
  ensure(): Promise<void> {
    if (this.state.phase === 'ready') return Promise.resolve();
    this.inflight ??= this.run().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /**
   * For spawners: resolves when the image is there. Waits for a running build,
   * starts one when nothing checked yet, and rejects (without rebuilding)
   * after a failed build — the user retries from the notification.
   */
  whenReady(): Promise<void> {
    if (this.state.phase === 'ready') return Promise.resolve();
    if (this.inflight) return this.inflight;
    if (this.state.phase === 'failed') {
      // The image may have been built by hand since (`docker compose build aura-base`).
      if (this.deps.exists(this.image) && !this.staleNode()) { this.set({ phase: 'ready', progress: null }); return Promise.resolve(); }
      return Promise.reject(new Error(`the ${this.image} image is missing and building it failed: ${this.state.error ?? 'unknown error'} — retry from the "Setting up AuraOS" notification or run \`docker compose build aura-base\` on the host`));
    }
    return this.ensure();
  }

  private set(patch: Partial<BaseImageState>): void {
    this.state = { ...this.state, ...patch };
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, 'base-image.json'), JSON.stringify(this.state, null, 2));
    } catch { /* state file is diagnostics only */ }
    for (const fn of this.listeners) {
      try { fn(this.current); } catch (err) { console.warn(`[BaseImage] listener failed: ${(err as Error).message}`); }
    }
  }

  /**
   * D94, as the release builder before its image build: the stage's registry bases pulled by the daemon, then
   * (D94-DNS-1) the daemon's resolver read from a default-bridge container and checked against the release-image
   * share. Throws (fail closed) with the builder's codes: image-pull, infra-dns-unverifiable, or the check's own.
   */
  private async prepareDaemon(infra: BaseImageInfra, note: (l: string) => void): Promise<void> {
    const err = codedError;
    if (!this.deps.pull || !this.deps.resolvConf) throw err('infra-dns-unverifiable', 'this image provider cannot pull by the daemon or read its resolver');
    let bases: string[];
    try { bases = await registryBasesOf(this.dockerfile, infra.inputs.buildArgs); } catch (e) {
      throw err('bad-dockerfile', `the ${BASE_IMAGE_TARGET} stage's base images can't be read from ${this.dockerfile}: ${(e as Error).message}`);
    }
    for (const ref of bases) {
      note(`[aura] pull ${ref} (by the daemon)`);
      const p = await this.deps.pull(ref);
      if (!p.ok) throw err('image-pull', `the Docker daemon could not pull the base image ${ref}: ${tail(p.out, 3)} (its proxy, mirror and registry login are the daemon's own: D94 §6.5)`);
    }
    const checked = await checkDaemonResolver(infra, bases[0], this.deps.resolvConf);
    if (checked) note(`[aura] ${checked}`);
  }

  /** Why the present image's Node does not meet `engines.node` (records both on the state), or null. */
  private staleNode(): string | null {
    const node = { version: this.deps.nodeVersion?.(this.image) ?? null, required: requiredNodeNextTo(this.dockerfile) };
    this.state = { ...this.state, node };
    return nodeMismatch(this.image, node.version, node.required);
  }

  private async run(): Promise<void> {
    if (this.deps.exists(this.image)) {
      const stale = this.staleNode();
      if (!stale) {
        this.set({ phase: 'ready', progress: null, error: undefined });
        return;
      }
      console.warn(`[BaseImage] ${stale} — rebuilding it`);
    }
    if (!existsSync(this.dockerfile)) {
      const error = `${this.dockerfile} not found — cannot build ${this.image}`;
      this.set({ phase: 'failed', error });
      throw new Error(error);
    }
    console.log(`[BaseImage] ${this.image} is missing — building it from ${this.dockerfile} (target ${BASE_IMAGE_TARGET})`);
    mkdirSync(this.dir, { recursive: true });
    const log = createWriteStream(this.logFile, { flags: 'w' });
    this.set({
      phase: 'building', progress: null, step: undefined, error: undefined, built: true,
      startedAt: new Date().toISOString(), finishedAt: undefined,
    });
    // D94: the configured proxy, CA, mirrors and credentials, as for the release image build; never skipped silently.
    let infra: BaseImageInfra | null = null;
    let extra: string[] = [];
    try {
      infra = (await this.infra?.(`base-image-${Date.now()}`)) ?? null;
      if (infra) {
        extra = infraBuildFlags(infra.inputs);
        await this.prepareDaemon(infra, (l) => log.write(`${l}\n`));
      }
    } catch (err) {
      if (infra) rmSync(infra.dir, { recursive: true, force: true });
      await new Promise<void>((res) => log.end(res));
      const e = err as Error & { code?: string; fix?: string };
      const error = `the build's infrastructure inputs could not be prepared: ${e.message || String(err)}${e.fix ? ` (${e.fix})` : ''}`;
      console.error(`[BaseImage] building ${this.image} refused: ${error}`);
      this.set({ phase: 'failed', error, finishedAt: new Date().toISOString() });
      throw new Error(error);
    }
    if (infra) log.write(`[aura] D94 infrastructure inputs ${infra.inputs.digest ?? '-'}: ${Object.keys(infra.inputs.secrets).length} secret(s), build args ${Object.keys(infra.inputs.buildArgs).join(',') || '-'}\n`);
    let last = '';
    let code = 1;
    try {
      code = await this.deps.build(this.image, this.dockerfile, (line) => {
        log.write(`${line}\n`);
        if (line.trim()) last = line.trim();
        const s = parseBuildStep(line);
        if (s) {
          const text = s.text.length > MAX_STEP_TEXT ? `${s.text.slice(0, MAX_STEP_TEXT - 1)}…` : s.text;
          // Step N starts now, so N-1 steps are done.
          this.set({ progress: (s.n - 1) / s.of, step: `Step ${s.n} of ${s.of}: ${text}` });
        }
      }, extra);
    } catch (err) {
      log.write(`[aura] the build could not run: ${(err as Error).message || String(err)}\n`);
      last = `the build could not run: ${(err as Error).message || String(err)}`;
    } finally {
      if (infra) rmSync(infra.dir, { recursive: true, force: true });
    }
    await new Promise<void>((res) => log.end(res));
    const finishedAt = new Date().toISOString();
    const stillStale = code === 0 && this.deps.exists(this.image) ? this.staleNode() : null;
    if (stillStale) {
      // The Dockerfile's own Node is below the floor: no rebuild fixes that, the checkout does.
      const error = `${stillStale}: update the aura-base Node in the Dockerfile`;
      console.error(`[BaseImage] ${error}`);
      this.set({ phase: 'failed', error, finishedAt });
      throw new Error(error);
    }
    if (code === 0 && this.deps.exists(this.image)) {
      console.log(`[BaseImage] ${this.image} built`);
      this.set({ phase: 'ready', progress: 1, step: undefined, finishedAt });
      return;
    }
    const error = `docker build exited with ${code}${last ? `: ${last}` : ''}`;
    console.error(`[BaseImage] building ${this.image} failed — ${error} (log: ${this.logFile})`);
    this.set({ phase: 'failed', error, finishedAt });
    throw new Error(error);
  }
}

// One per process, held by the composition root (D97 Phase 8 D4: the
// globalThis pin is gone): `bootSystem()` builds it and hands it to the app
// manager (container spawns wait for it) and, as `SystemHandle.baseImage`, to
// the shell (the onboarding card, the first-boot route). The system handle is
// the one pin every module copy finds.
