/**
 * The builds module's implementation (D97 Phase 8, stream D4): the build and
 * toolchain region of AppManager.ts, moved verbatim behind the frozen
 * contract (types.ts). AppManager keeps one delegation line per public member;
 * the state it still owns (instances, runtimes, OS sidecars, the adoption
 * state, the registry) is read through `BuildPorts`.
 *
 * Security code (D106 build isolation: the builder is refused without every
 * limit; P5-3 provisioning in the throwaway builder, never in the shell or
 * the app; the tool allowlists): verbatim; only `this.<AppManager member>`
 * became the port that serves it. The D106 lookup itself is `runtimeBuilder`
 * below, the `builder` port the composition hands in.
 */
import { mkdirSync, readdirSync, readFileSync, lstatSync, writeFileSync, chmodSync, copyFileSync, unlinkSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import type { AppManifest } from '../types/manifest.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import { toolsTrackInstalledCaps } from '../capabilities/tool-allowlist.js';
import { masterHomeDir, userHomeDir } from '../scopes/index.js';
import { seedPrivateHome } from '../sessions/index.js';
import { DEFAULT_BUILD_LIMITS } from '../runtimes/index.js';
import { operationResult, requireLimits, type ResourceLimits, type RuntimeBuild, type RuntimeModule, type RuntimeOperationResult } from '../runtimes/ari.js';
import { SHARED_HOME_PATH, healImageTools, toolchainMirrorBin } from './tool-provision.js';
import { readLibMap, replaceLibFile, restoreLibsFromStore, toolchainLibFor, toolchainMirrorLib } from './tool-libs.js';
import { PACKAGE_DIR, syncPackages } from './tool-packages.js';
import { BASE_IMAGE } from './BaseImage.js';
import { appFingerprint, buildFailureReason, discardBuildStaging, installBuild, prepareBuildStaging, prodCapability, sdkFingerprint, serveState, writeBuildStamp, type ServeState } from './appBuild.js';
import { needsProvisioning, refreshAuraPackages } from './provisioning.js';
import type { BuildLifecycleSteps, BuildPorts, BuildService, StagedTreeValidation } from './types.js';

/**
 * The runtime app builds and provisioning run on (5b-2 D-B, D100 owner
 * decision 2): the first installed runtime with the `build` group (the
 * container module today, as before). None: builds fail closed, never in
 * the kernel or the app. Checked to enforce every limit of `limits` (D106:
 * mandatory; refused with `feature-unsupported` naming the missing limits,
 * never run without them). The `builder` port of `BuildPorts`.
 */
// @security-control inv.payload-code-isolated (the throwaway builder, every limit or refused)
export function runtimeBuilder(runtimes: () => readonly RuntimeModule[]): (limits?: ResourceLimits) => RuntimeBuild {
  return (limits: ResourceLimits = DEFAULT_BUILD_LIMITS): RuntimeBuild => {
    const m = runtimes().find((x) => x.build);
    if (!m?.build) throw new Error('capability-missing: build.execute (no installed runtime builds apps)');
    requireLimits(m, {}, limits, runtimes());
    return m.build;
  };
}

class BuildsModule implements BuildService, StagedTreeValidation, BuildLifecycleSteps {
  private readonly ports: BuildPorts;
  private readonly catalog: BuildPorts['catalog'];
  private readonly lifecycle: BuildPorts['lifecycle'];
  private readonly toolchainDir: string;
  /** PRoot's `/`. Kept so the lib restore pass can re-stage into it. */
  private readonly baseRootfs: string;
  private readonly dataDir: string;

  constructor(ports: BuildPorts) {
    this.ports = ports;
    this.catalog = ports.catalog;
    this.lifecycle = ports.lifecycle;
    this.toolchainDir = ports.paths.toolchainDir;
    this.baseRootfs = ports.paths.baseRootfs;
    this.dataDir = ports.paths.dataDir;
  }

  /**
   * Replace any toolchain entry that's currently a symlink with the real
   * shim-script content. PRoot's ptrace-based bind cannot translate
   * `readlink()` on bound symlinks — Node's `realpathSync` then throws
   * EINVAL on entry-point resolution (see ProotRunner bind setup).
   *
   * The Dockerfile's dev CMD already installs the shim via `install -D`,
   * but that only runs on container create. If the running image was built
   * before that change, the toolchain entries are still symlinks. Healing
   * here makes the fix work the moment the shell process starts, without
   * needing a `docker compose up --build`.
   *
   * Tools handled today: `aura` (the CLI). Add more entries here if other
   * tools ever ship as `#!/usr/bin/env node` scripts. Plain executables
   * (bash, node, git, curl, native CLIs) don't need a shim.
   */
  healToolchainShims(): void {
    const shimSource = '/workspace/os/aura-cli-shim.sh';
    if (!existsSync(shimSource)) return; // dev-only path; skip silently in prod
    let shimContent: string;
    try { shimContent = readFileSync(shimSource, 'utf-8'); }
    catch { return; }

    const targets = [
      join(this.toolchainDir, 'bin', 'aura'),
      '/usr/local/bin/aura',
    ];
    for (const target of targets) {
      try {
        let needsWrite = true;
        if (existsSync(target)) {
          const st = lstatSync(target);
          if (st.isFile()) {
            // Already a regular file — only rewrite if content drifted.
            try { needsWrite = readFileSync(target, 'utf-8') !== shimContent; }
            catch { needsWrite = true; }
          } else {
            // Symlink (or something else) — replace.
            unlinkSync(target);
          }
        }
        if (needsWrite) {
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, shimContent);
          chmodSync(target, 0o755);
          console.log(`[AppManager] healed toolchain shim → ${target}`);
        }
      } catch (err) {
        console.warn(`[AppManager] could not heal ${target}: ${(err as Error).message}`);
      }
    }

    // Mirror /workspace/os/bashrc.aura.sh into the base-rootfs that every
    // PRoot uses as its `/`. The Dockerfile dev CMD already does this on
    // container create, but a workspace-side edit to the bashrc otherwise
    // requires `docker compose up --build` to land — this self-heal makes
    // every shell startup pick up the latest version.
    const bashrcSource = '/workspace/os/bashrc.aura.sh';
    const baseRootfsRoot = process.env['AURA_BASE_ROOTFS'] ?? '/os/base-rootfs';
    if (existsSync(bashrcSource) && existsSync(baseRootfsRoot)) {
      try {
        const content = readFileSync(bashrcSource, 'utf-8');
        for (const dst of [join(baseRootfsRoot, 'root', '.bashrc'), join(baseRootfsRoot, 'etc', 'profile.d', 'aura-prompt.sh')]) {
          mkdirSync(dirname(dst), { recursive: true });
          let drift = true;
          try { drift = readFileSync(dst, 'utf-8') !== content; } catch { /* not present */ }
          if (drift) {
            writeFileSync(dst, content);
            chmodSync(dst, 0o644);
            console.log(`[AppManager] healed bashrc → ${dst}`);
          }
        }
      } catch (err) {
        console.warn(`[AppManager] bashrc heal failed: ${(err as Error).message}`);
      }
    }

    // The image's infrastructure tools (docker, oras) into /os/toolchain/bin,
    // so syncToolchainMirror below takes them into the volume mirror: wildcard
    // apps (the Terminal) need docker for `aura jump`, and the OS install
    // workflow needs oras (tool-provision.ts IMAGE_TOOLS). Never gated by
    // capabilities.json: these are not optional capabilities.
    for (const name of healImageTools(this.toolchainDir)) {
      console.log(`[AppManager] healed ${name} → ${join(this.toolchainDir, 'bin', name)}`);
    }

    // Pre-create the master's home (the OS's own, see scopes/home.ts). Private
    // Homes and App Homes are created lazily by the Home Resolver, owned by
    // their identity (D65, D70): never pre-created here or by os/boot.sh as
    // root. On a fresh install the owner's Private Home is therefore born at
    // the owner's first Terminal start, 1000:1000 0700, and seeded as uid 1000
    // there (startInstance → seedPrivateHome); the seed below only reaches a
    // home that already exists.
    try {
      mkdirSync(masterHomeDir(this.dataDir), { recursive: true });
    } catch (err) {
      console.warn(`[AppManager] could not pre-create the master home: ${(err as Error).message}`);
    }
    seedPrivateHome(userHomeDir(this.dataDir));

    // Pre-create /aura/{all-tools,my-tools} as empty directories in the
    // base-rootfs so PRoot's --bind has guaranteed mount points. PRoot can
    // create missing dst paths in some versions but not others; pre-creating
    // them removes the ambiguity and avoids the "binds silently dropped →
    // /aura/my-tools doesn't exist in the proot → bashrc PATH guard skips →
    // htop not found" failure mode.
    if (existsSync(baseRootfsRoot)) {
      // SHARED_HOME_PATH is in this list for the same reason: ProotRunner binds
      // the volume-backed home there, and a missing mount point means the bind
      // is silently dropped — every tool inside the proot would then write its
      // state to the throwaway base-rootfs again.
      for (const mountPoint of [
        join(baseRootfsRoot, 'aura', 'all-tools'),
        join(baseRootfsRoot, 'aura', 'my-tools'),
        join(baseRootfsRoot, ...SHARED_HOME_PATH.split('/').filter(Boolean)),
      ]) {
        try { mkdirSync(mountPoint, { recursive: true }); }
        catch (err) { console.warn(`[AppManager] could not pre-create ${mountPoint}: ${(err as Error).message}`); }
      }
    }

    this.syncToolchainMirror();
  }

  /**
   * Keep /os/toolchain/bin and its mirror in the aura-app-data named volume
   * in sync — in BOTH directions.
   *
   * Three reasons this mirror exists:
   *  1. Sibling containers' bind sources are resolved by the HOST docker
   *     daemon, which cannot see paths that only exist inside the aura-shell
   *     image (like /os/toolchain). A named-volume subpath can be mounted
   *     into them; a shell-internal path cannot.
   *  2. It is the only toolchain copy on the SAME filesystem as the
   *     per-instance allowlist dirs (`<dataDir>/aura/runtime/<inst>/tools`),
   *     which is what lets `provisionAllowlist` hardlink from it. /os/toolchain
   *     lives on the shell image's overlay, so linking from there fails EXDEV.
   *  3. It is the only copy that SURVIVES a container recreate. /os/toolchain
   *     is an image layer, so every `cap install` addition to it is thrown
   *     away with the old writable layer on `compose up --build` / recreate,
   *     while `capabilities.json` (also on the volume) still reports the cap
   *     as installed. The mirror keeps the binary; the restore pass below
   *     copies it back so the two never drift apart again.
   *
   * The restore pass only ever ADDS names the mirror has and the toolchain
   * lacks. `cap remove` unlinks from both dirs, so a mirror-only name can't
   * be an uninstall we're resurrecting — it is always a lost binary.
   *
   * Shared libraries come back too. They are mirrored the same way (see
   * `toolchainMirrorLib`), and because `.libs.json` records each one's ORIGINAL
   * absolute path, the restore pass can put them back where the loader expects
   * them — in /os/base-rootfs for PRoot, and in this container's own /usr/lib,
   * which is the copy `apt-get install` wrote into the writable layer and the
   * recreate threw away. Without that second restore a dynamically-linked cap
   * breaks in `aura-shell` itself, since os/toolchain-path.sh puts the mirror
   * on the master's PATH. Verify any time with `aura cap doctor`.
   *
   * Idempotent, and must run BEFORE any allowlist provisioning that expects a
   * newly installed capability — in hardlink mode you cannot link a binary
   * that hasn't reached the mirror yet. `cap install` calls this before
   * refreshing running instances for exactly that reason.
   *
   * Returns the number of entries in the mirror afterwards (0 only when
   * neither dir is usable, which leaves the OS in legacy symlink mode).
   */
  syncToolchainMirror(): number {
    const srcBin    = join(this.toolchainDir, 'bin');
    const mirrorBin = toolchainMirrorBin(this.dataDir);
    try {
      mkdirSync(mirrorBin, { recursive: true });
      // The toolchain dir itself can be missing after a recreate if nothing
      // in the image populated it — create it so the restore pass below has
      // somewhere to put the binaries the mirror still holds.
      try { mkdirSync(srcBin, { recursive: true }); }
      catch (err) { console.warn(`[AppManager] could not create ${srcBin}: ${(err as Error).message}`); }
      for (const name of existsSync(srcBin) ? readdirSync(srcBin) : []) {
        // Package trees are directories; syncPackages below handles them.
        if (name === PACKAGE_DIR) continue;
        const src = join(srcBin, name);
        const dst = join(mirrorBin, name);
        let needsCopy = true;
        try {
          const sStat = lstatSync(src);
          const dStat = lstatSync(dst);
          // Skip when same size + dst mtime >= src mtime (good-enough idempotency
          // for an image-shipped toolchain). Re-copy on size or mtime drift.
          if (sStat.size === dStat.size && dStat.mtimeMs >= sStat.mtimeMs) needsCopy = false;
        } catch { /* dst missing */ }
        if (!needsCopy) continue;
        try {
          // copyFileSync truncates in place, preserving the inode — so any
          // allowlist hardlinks already pointing at this binary see the new
          // content instead of being left on an orphaned old version.
          copyFileSync(src, dst);
          chmodSync(dst, 0o755);
        } catch (err) {
          console.warn(`[AppManager] toolchain mirror ${src} → ${dst} failed: ${(err as Error).message}`);
        }
      }
      // ─── restore pass: mirror → toolchain ────────────────────────────
      // Anything the volume-backed mirror has that the image-layer toolchain
      // lost (container recreate) is copied back, so /os/toolchain/bin,
      // `cap list` and the sandboxes agree again. Symlink-mode instances
      // enumerate the real store, so without this they'd silently lose caps
      // that hardlink-mode instances still get.
      const restored: string[] = [];
      for (const name of readdirSync(mirrorBin)) {
        if (name === PACKAGE_DIR) continue;
        const dst = join(srcBin, name);
        if (existsSync(dst)) continue;
        try {
          copyFileSync(join(mirrorBin, name), dst);
          chmodSync(dst, 0o755);
          restored.push(name);
        } catch (err) {
          console.warn(`[AppManager] toolchain restore ${name} → ${dst} failed: ${(err as Error).message}`);
        }
      }
      if (restored.length) {
        console.log(
          `[AppManager] restored ${restored.length} lost toolchain binaries from the mirror ` +
          `(${restored.join(', ')})`,
        );
      }
      // Package trees (tool-packages.ts) both ways, adding only what is absent —
      // the same rule as the binary passes above.
      syncPackages(srcBin, mirrorBin);
      const restoredPkgs = syncPackages(mirrorBin, srcBin);
      if (restoredPkgs.length) {
        console.log(`[AppManager] restored ${restoredPkgs.length} lost toolchain package(s) from the mirror (${restoredPkgs.join(', ')})`);
      }
      this.syncToolchainLibs(srcBin, mirrorBin);

      const count = readdirSync(mirrorBin).length;
      console.log(`[AppManager] toolchain mirrored → ${mirrorBin} (${count} entries)`);
      return count;
    } catch (err) {
      console.warn(`[AppManager] toolchain mirror failed: ${(err as Error).message}`);
      return 0;
    }
  }

  /**
   * Mirror the toolchain LIB store both ways, then put every recorded library
   * back at its original absolute path wherever that path is now empty.
   *
   * Three trees need the same libraries and lose them for different reasons:
   * `/os/toolchain/lib` and `/os/base-rootfs` are image layers, and the shell's
   * own `/usr/lib` is a writable layer — a recreate discards all three, while
   * the named volume keeps the store. `.libs.json` carries each library's
   * origin path, so the restore is exact rather than a guess.
   *
   * Only ever ADDS absent paths, exactly like the binary restore pass above,
   * so it can never overwrite a library the image legitimately ships.
   */
  private syncToolchainLibs(srcBin: string, mirrorBin: string): void {
    const srcLib    = toolchainLibFor(srcBin);
    const mirrorLib = toolchainMirrorLib(this.dataDir);
    try {
      mkdirSync(mirrorLib, { recursive: true });
      try { mkdirSync(srcLib, { recursive: true }); }
      catch (err) { console.warn(`[AppManager] could not create ${srcLib}: ${(err as Error).message}`); }

      // Forward + restore, by soname. Same size+mtime idempotency as the bin
      // pass, but NOT the same in-place copy: the bin pass may truncate
      // because ETXTBSY protects a running executable, while a mapped `.so`
      // has no such guard and truncation SIGBUSes every process using it.
      // `replaceLibFile` swaps the dirent by rename instead; the stale
      // per-instance hardlinks this leaves behind are re-linked by
      // `materialiseLibs` on the next provision.
      for (const [from, to] of [[srcLib, mirrorLib], [mirrorLib, srcLib]] as const) {
        for (const name of existsSync(from) ? readdirSync(from) : []) {
          const src = join(from, name);
          const dst = join(to, name);
          try {
            const sStat = lstatSync(src);
            try {
              const dStat = lstatSync(dst);
              if (sStat.size === dStat.size && dStat.mtimeMs >= sStat.mtimeMs) continue;
            } catch { /* dst missing */ }
            replaceLibFile(src, dst);
          } catch (err) {
            console.warn(`[AppManager] toolchain lib ${src} → ${dst} failed: ${(err as Error).message}`);
          }
        }
      }

      const map = readLibMap(mirrorBin);
      const intoShell   = restoreLibsFromStore(map, mirrorLib, '/');
      const intoRootfs  = restoreLibsFromStore(map, mirrorLib, this.baseRootfs);
      const total = intoShell.length + intoRootfs.length;
      if (total) {
        console.log(
          `[AppManager] restored ${total} shared librar${total === 1 ? 'y' : 'ies'} lost to a recreate ` +
          `(${intoShell.length} in the shell, ${intoRootfs.length} in base-rootfs)`,
        );
      }
    } catch (err) {
      console.warn(`[AppManager] toolchain lib mirror failed: ${(err as Error).message}`);
    }
  }

  /**
   * Re-materialise the per-instance tool allowlist for every live instance
   * of `appId`. Call after a `cap grant` / `cap revoke` so a running app
   * picks up the change WITHOUT a backend respawn — the sandbox mount is at
   * the directory level, so adding/removing entries is immediately visible
   * inside a running instance (true for hardlinks and symlinks alike).
   *
   * Returns the list of affected instances (useful for endpoint responses
   * that want to confirm what was refreshed).
   */
  refreshInstanceTools(appId: string): string[] {
    return this.applyInstanceTools(appId).filter((r) => r.state === 'applied').map((r) => r.target.instanceId);
  }

  /**
   * The app's tool grant applied to every running instance through its
   * runtime's `tools` group (D100 §5): per instance, what the provider
   * confirmed (`applied`, with `enforcement: enforced|advisory`), `failed`
   * or `unsupported`. `aura cap grant|revoke` prints it.
   */
  applyInstanceTools(appId: string): RuntimeOperationResult[] {
    // D108: the tools a ready setup approved (the effective view) are provisioned like declared ones.
    const manifest = this.catalog.effectiveManifest(appId);
    if (!manifest) return [];
    const results: RuntimeOperationResult[] = [];
    for (const inst of this.lifecycle.getInstancesByApp(appId)) {
      const target = { instanceId: inst.instanceId };
      let r: RuntimeOperationResult;
      try {
        const tools = this.lifecycle.toolsOf(inst.instanceId);
        r = tools
          ? tools.apply(inst.instanceId, { tools: manifest.tools })
          : operationResult('tools.liveGrant', target, 'unsupported', { error: { code: 'feature-unsupported', message: `runtime ${inst.sandbox} provisions no tools` } });
        // OS sidecars with tools of their own hold (theirs ∩ the app's): a
        // grant/revoke on the app, or a template edit, changes them too.
        if (r.state === 'applied') this.lifecycle.refreshSidecarTools(inst.instanceId);
      } catch (err) {
        r = operationResult('tools.liveGrant', target, 'failed', { error: { code: 'provisioning-failed', message: (err as Error).message } });
      }
      if (r.state !== 'applied') console.warn(`[AppManager] refresh tools for ${inst.instanceId}: ${r.state}${r.error ? `: ${r.error.message}` : ''}`);
      results.push(r);
    }
    return results;
  }

  /**
   * After a successful `cap install`, refresh every running instance whose
   * effective tool set depends on what's installed — wildcard (`'*'`) AND
   * deny-list (`'#'`, all-except) apps both gain the new binary. Plain
   * allow-list apps are unaffected — they only get what they name.
   *
   * Callers must run `syncToolchainMirror()` FIRST: allowlist entries are
   * hardlinked from the mirror, so a cap that hasn't reached it yet has
   * nothing to link from.
   */
  refreshWildcardApps(): string[] {
    const refreshed: string[] = [];
    for (const m of this.catalog.getManifests()) {
      if (!toolsTrackInstalledCaps(m.tools)) continue;
      refreshed.push(...this.refreshInstanceTools(m.id));
    }
    return refreshed;
  }

  // ── Production builds (appBuild.ts) ──────────────────────────────────────

  /** How `appId` starts next time (prod build or astro dev) and why; null if unknown. */
  serveStateOf(appId: string): ServeState | null {
    const manifest = this.catalog.getManifest(appId);
    return manifest ? serveState(manifest.appDir, manifest) : null;
  }

  /** The runtime that runs build workloads, every limit enforced (the `builder` port, `runtimeBuilder` above: D106). */
  private builder(limits: ResourceLimits = DEFAULT_BUILD_LIMITS): RuntimeBuild {
    return this.ports.builder(limits);
  }

  /** One app build at a time (each is a capped container, still heavy). */
  private buildChain: Promise<unknown> = Promise.resolve();
  /**
   * `astro build` an app (ContainerRunner.buildApp — a throwaway container)
   * and stamp the build with the fingerprint of the sources it was made from.
   * Skips apps that can't run from a build, and — unless `force` — apps whose
   * build is current. Running instances keep their mode until they restart,
   * and keep loading their own chunks: each production start runs from its
   * own copy of the build (appBuild.ts prepareServe), and the build is staged
   * and merged in (installBuild), old files pruned only when no instance
   * exists (instances adopted from before the copies, D12 R2).
   */
  async buildApp(appId: string, opts: { force?: boolean } = {}): Promise<{
    appId: string; ok: boolean; built: boolean; skipped?: string; output?: string; ms: number; state: ServeState | null;
  }> {
    const manifest = this.catalog.getManifest(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    const t0 = Date.now();
    const done = (r: { ok: boolean; built: boolean; skipped?: string; output?: string }) =>
      ({ appId, ...r, ms: Date.now() - t0, state: serveState(manifest.appDir, manifest) });
    const cap = prodCapability(manifest.appDir, manifest);
    if (!cap.capable) return done({ ok: true, built: false, skipped: `${cap.reason}${cap.detail ? `: ${cap.detail}` : ''}` });
    if (!opts.force && serveState(manifest.appDir, manifest).mode === 'prod') return done({ ok: true, built: false, skipped: 'build is current' });
    if (!existsSync(join(manifest.appDir, 'node_modules'))) {
      // The throwaway builder installs them (P5-3): never the app, never at its start.
      const p = await this.provisionApp(appId);
      if (!p.ok) return done({ ok: false, built: false, skipped: 'dependencies could not be installed', output: p.output });
    }
    const run = async () => {
      const fingerprint = appFingerprint(manifest.appDir, manifest.build?.ignore ?? []);
      console.log(`[AppManager] build: ${appId} …`);
      OsEventBus.emit('app:build', { appId, phase: 'start' });
      let res: { ok: boolean; output: string };
      try {
        prepareBuildStaging(manifest.appDir);
        res = await this.builder(DEFAULT_BUILD_LIMITS).build({ appId, appDir: manifest.appDir, limits: DEFAULT_BUILD_LIMITS });
        if (res.ok) {
          // While the boot adoption scan is pending, survivors of the last shell are unknown: keep their files.
          installBuild(manifest.appDir, { prune: !this.lifecycle.adoptionPending() && this.lifecycle.getInstancesByApp(appId).length === 0 });
          writeBuildStamp(manifest.appDir, fingerprint);
        }
      } catch (err) {
        OsEventBus.emit('app:build', { appId, phase: 'failed' });
        void this.lifecycle.collectGarbage('build-failed');
        return done({ ok: false, built: false, output: `cannot install the build: ${(err as Error).message}` });
      } finally {
        try { discardBuildStaging(manifest.appDir); } catch { /* next build clears it */ }
      }
      console.log(`[AppManager] build: ${appId} ${res.ok ? 'ok' : 'FAILED'} (${Math.round((Date.now() - t0) / 1000)} s)`);
      OsEventBus.emit('app:build', { appId, phase: res.ok ? 'done' : 'failed' });
      // D121 O10 (OQ-2): a failed build's leftovers (builder one-offs, temps) are collected at once.
      if (!res.ok) void this.lifecycle.collectGarbage('build-failed');
      return done({ ok: res.ok, built: res.ok, ...(res.ok ? {} : { output: res.output }) });
    };
    const next = this.buildChain.then(run, run);
    this.buildChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Stream T: an app that may only run from its production build (a user's
   * session host): build it now when its build is missing or stale
   * (`buildApp`, staged and merged, so running instances keep their files),
   * and fail visibly when it still isn't current. The serve decision never
   * reads the system mode: Developer Mode does not make an app a dev server.
   */
  async ensureProductionBuild(appId: string, manifest: AppManifest & { appDir: string }): Promise<void> {
    if (serveState(manifest.appDir, manifest).mode === 'prod') return;
    const r = await this.buildApp(appId);
    const after = serveState(manifest.appDir, manifest);
    if (after.mode !== 'prod') {
      throw new Error(`${appId} runs only from its current production build, and it has none (${after.reason}`
        + `${r.ok ? '' : `; the build failed: ${buildFailureReason(r)}`}): not started (never as a dev server)`);
    }
  }

  /** One provisioning per app dir at a time; a second caller waits for the first. */
  private readonly provisioning = new Map<string, Promise<{ ok: boolean; ran: boolean; output: string }>>();

  /**
   * Install an app's dependencies (npm/pnpm tree, `@aura/*` packages) in the
   * throwaway builder container (P5-3): as root inside that container, with
   * no app runtime, no socket, no home and no token, caches in
   * `/data/aura/cache/builder`. Never in the shell, never in the app.
   * `ok` means the app no longer needs provisioning. Before the first start
   * of a non-root app, after an install, and before a build.
   */
  async provisionApp(appId: string, opts: { appDir?: string; onLine?: (line: string) => void } = {}): Promise<{ ok: boolean; ran: boolean; output: string }> {
    const manifest = this.catalog.getManifest(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    const appDir = opts.appDir ?? manifest.appDir;
    const runtime = manifest.runtime === 'raw' ? 'raw' : 'astro';
    if (!needsProvisioning(appDir, runtime)) return { ok: true, ran: false, output: '' };
    const running = this.provisioning.get(appDir);
    if (running) return running;
    const run = (async () => {
      console.log(`[AppManager] provision: ${appId} in the builder …`);
      const res = await this.builder(DEFAULT_BUILD_LIMITS).provision({ appId, appDir, runtime, limits: DEFAULT_BUILD_LIMITS, ...(opts.onLine ? { onLine: opts.onLine } : {}) });
      const ok = res.ok && !needsProvisioning(appDir, runtime);
      console.log(`[AppManager] provision: ${appId} ${ok ? 'ok' : 'FAILED'}`);
      return { ok, ran: true, output: res.output };
    })();
    this.provisioning.set(appDir, run);
    try { return await run; } finally { this.provisioning.delete(appDir); }
  }

  /**
   * Validate a staged tree before it is installed (Phase 7a, Q23 "validate
   * before the swap", owner decision 2): its dependencies installed and, when
   * it can run from a build, `astro build` run and stamped, all in the
   * throwaway builder through the runtime build group (5b-2 D-B, D106 limits; no socket, no home, no secrets), in `dir` itself. The
   * built tree is then installed as is, so the first start finds its build
   * current (one build). The app need not be registered.
   */
  async prepareStagedTree(appId: string, dir: string, manifest: AppManifest, opts: { onLine?: (line: string) => void } = {}): Promise<{
    ok: boolean; step?: 'provision' | 'build'; output: string; provisioned: boolean; built: boolean;
    lockfileHash: string | null; builderImage: string | null;
  }> {
    const runtime = manifest.runtime === 'raw' ? 'raw' : 'astro';
    const lockfileHash = (() => {
      for (const f of ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']) {
        try { return `${f}:${createHash('sha256').update(readFileSync(join(dir, f))).digest('hex')}`; } catch { /* next */ }
      }
      return null;
    })();
    const base = { lockfileHash, builderImage: BASE_IMAGE };
    let provisioned = false;
    if (needsProvisioning(dir, runtime)) {
      const res = await this.builder(DEFAULT_BUILD_LIMITS).provision({ appId, appDir: dir, runtime, limits: DEFAULT_BUILD_LIMITS, ...(opts.onLine ? { onLine: opts.onLine } : {}) });
      if (!res.ok || needsProvisioning(dir, runtime)) return { ok: false, step: 'provision', output: res.output, provisioned: false, built: false, ...base };
      provisioned = true;
    }
    const cap = prodCapability(dir, manifest);
    if (!cap.capable) return { ok: true, output: '', provisioned, built: false, ...base };
    const run = async () => {
      const fingerprint = appFingerprint(dir, manifest.build?.ignore ?? []);
      try {
        prepareBuildStaging(dir);
        const res = await this.builder(DEFAULT_BUILD_LIMITS).build({ appId, appDir: dir, limits: DEFAULT_BUILD_LIMITS });
        if (!res.ok) return { ok: false, step: 'build' as const, output: res.output, provisioned, built: false, ...base };
        installBuild(dir, { prune: true });
        writeBuildStamp(dir, fingerprint);
        return { ok: true, output: '', provisioned, built: true, ...base };
      } finally {
        try { discardBuildStaging(dir); } catch { /* next build clears it */ }
      }
    };
    // One app build at a time (buildApp's chain).
    const next = this.buildChain.then(run, run);
    this.buildChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Bring the registry copy of this app's @aura/* packages up to date
   * (`aura sdk install` compares digests). `changed` says whether what the
   * app builds against is different now.
   */
  async refreshSdk(appId: string): Promise<{ changed: boolean; warning?: string }> {
    const manifest = this.catalog.getManifest(appId);
    if (!manifest) throw new Error(`App not found: ${appId}`);
    const before = sdkFingerprint(manifest.appDir);
    const warning = await refreshAuraPackages(manifest.appDir);
    return { changed: sdkFingerprint(manifest.appDir) !== before, ...(warning ? { warning } : {}) };
  }

  /** The dependencies of an app that must not install them itself, by the throwaway builder. */
  async provisionInBuilder(appId: string, manifest: AppManifest, appDir: string): Promise<void> {
    if (!needsProvisioning(appDir, manifest.runtime === 'raw' ? 'raw' : 'astro')) return;
    const r = await this.provisionApp(appId, { appDir });
    if (!r.ok) throw new Error(`${appId}: its dependencies could not be installed by the builder: ${r.output.trim().split('\n').slice(-5).join(' | ')}`);
  }
}

/** The builds module over its ports (COMPOSITION.md step 3: before the lifecycle, which calls it at spawn). */
export function createBuildService(ports: BuildPorts): BuildService & StagedTreeValidation & BuildLifecycleSteps {
  return new BuildsModule(ports);
}
