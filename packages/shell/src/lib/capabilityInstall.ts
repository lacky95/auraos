/**
 * Installing and removing capabilities in the master's shared toolchain
 * (SF-2): the executor behind `/api/admin/cap` (lib/capabilities.ts).
 *
 * Every definition it gets is validated (core capabilities/definition.ts) and
 * comes from a trusted registry. Nothing here runs a shell: programs run by
 * argv through `RunCommand` (lib/privilegedExec.ts), file work is Node fs.
 * apt verifies signatures; downloads are https only and must match their
 * sha256 before anything is unpacked or installed.
 *
 * Why the work happens in the shell process at all: `aura cap install` is
 * most often invoked from inside the Terminal, where apt cannot verify and
 * `/os/toolchain/bin` is not mounted. Routing through the master makes apt
 * work against the container's apt cache, and the binary lands in the
 * toolchain dir every future sandbox binds.
 */
import { accessSync, chmodSync, lchownSync, constants, copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import {
  detectSidecars, findBinaryPath, readAliasMap, readSidecarMap, setAliases, setSidecars,
  readLinkage, stageLibs, stageIntoRootfs, setLibs, readLibMap, orphanedLibs, conflictingLibs,
  toolchainLibFor, toolchainMirrorLib, infraDownloadUrl, packageEntry, stagePackage, removePackage, setPackage,
  isHomePath, type CapabilityDefinition, type CapabilityStep, type LibDep,
} from '@aura/core';
import { aptInstallArgv, aptUpdateArgv, type RunCommand } from './privilegedExec.ts';

export interface State {
  capabilities: Record<string, { installed: boolean; installedAt: string; version: string | null }>;
  services:     Record<string, unknown>;
}

export interface InstallResult { symlink: string; version: string | null; libsCopied: number; libs: LibDep[]; sidecars: string[] }

/**
 * D116 Q9: a home a capability's home-relative (`~/…`) steps are installed into: the installing
 * user's Private Home or an app's App Home, as the host path the master sees, with the identity
 * that owns it. Never a fixed `/home/...` path, never another home.
 */
export interface TargetHome { hostPath: string; uid: number; gid: number }

export interface CapabilityInstaller {
  /** `homes`: where the definition's `~/…` steps go (each with its owner); a definition with such steps and none is refused. */
  install(name: string, def: CapabilityDefinition, force: boolean, homes?: readonly TargetHome[]): Promise<InstallResult>;
  /**
   * D116 Q9 app-scoped placement: only the definition's home-relative (`~/…`) steps, into each of `homes` as
   * that home's identity (an installed capability granted to an app fills its App Home). The master steps
   * already ran at install. Returns how many steps ran per home (0: the definition writes no home).
   */
  placeInHomes(name: string, def: CapabilityDefinition, homes: readonly TargetHome[]): Promise<number>;
  remove(name: string, def: CapabilityDefinition): void;
  loadState(): State;
  saveState(s: State): void;
  /** The state, made to agree with the toolchain on disk first (`reconcileCapabilityState`); saved when that changed it. */
  reconcile?(registry: Record<string, CapabilityDefinition>): State;
}

export const STATE_PATH = process.env['AURA_STATE_PATH']    ?? '/data/aura/state/capabilities.json';
const TOOLCHAIN_BIN = join(process.env['AURA_TOOLCHAIN_DIR'] ?? '/os/toolchain', 'bin');
// Mirror of the toolchain inside the aura-app-data named volume. Container-
// sandbox apps mount this via --mount volume-subpath because they can't see
// /os/toolchain (it only lives inside the aura-shell image). Keep both in
// sync so wildcard-cap apps and explicit-grant apps see the same set of tools
// regardless of which sandbox they run in.
const TOOLCHAIN_BIN_MIRROR = join(process.env['AURA_DATA_DIR'] ?? '/data', 'aura', 'toolchain', 'bin');

function installBinary(src: string, dst: string, force = false): void {
  // Copy, don't symlink. PRoot's --bind on a symlink fails with EINVAL on
  // readlink (the ptrace translation can't follow bind-target symlinks),
  // which manifests as "command not found" inside proots even when the
  // binary clearly exists on the container. Real-file installs sidestep
  // the chained-resolution path entirely — every proot sees a plain file
  // in /aura/all-tools that translates one-hop to the store on the host.
  //
  // Always writes a second copy into the named-volume mirror so the cap is
  // visible to sibling-container apps too (they can't bind /os/toolchain).
  // See TOOLCHAIN_BIN_MIRROR above for the why.
  const binaryName = dst.startsWith(TOOLCHAIN_BIN + '/') ? dst.slice(TOOLCHAIN_BIN.length + 1) : null;
  const targets = binaryName
    ? [dst, join(TOOLCHAIN_BIN_MIRROR, binaryName)]
    : [dst];
  for (const target of targets) {
    mkdirSync(dirname(target), { recursive: true });
    // Unlink a SYMLINK only. A regular file is left in place for copyFileSync
    // to truncate, which preserves the inode — unlinking first would give the
    // mirror a new one and strand every existing per-instance hardlink on the
    // OLD binary until something happened to refresh it. Same reasoning as
    // AppManager.syncToolchainMirror.
    // Normally only symlinks are unlinked; a regular file is truncated so
    // per-instance hardlinks still resolve to the same inode. With force=true
    // we unlink regardless: that bypasses ETXTBSY when the binary is currently
    // being executed somewhere. The old inode stays alive for processes that
    // already have it open; refreshWildcardApps() below re-hardlinks the new
    // one into every running sandbox.
    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink() || force) unlinkSync(target);
    } catch { /* not present */ }
    copyFileSync(src, target);
    try { chmodSync(target, 0o755); } catch { /* best effort */ }
  }
}

function loadState(): State {
  if (!existsSync(STATE_PATH)) return { capabilities: {}, services: {} };
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf-8')) as Partial<State>;
    return { capabilities: parsed.capabilities ?? {}, services: parsed.services ?? {} };
  } catch { return { capabilities: {}, services: {} }; }
}
// Atomic (write beside, then rename): an interrupted write must never leave a
// truncated file, which loadState would read as "nothing installed".
function saveState(s: State): void {
  writeFileAtomic(STATE_PATH, JSON.stringify(s, null, 2), 0o644);
}

/**
 * Make the recorded state agree with what the toolchain actually holds, so
 * "installed" means "available" in both directions:
 *  - a cap recorded installed whose binary is in none of `binDirs` (an
 *    install interrupted before the binary landed, a lost toolchain the
 *    mirror could not restore) is dropped, never reported available;
 *  - a non-builtin registry cap whose binary IS there but has no record (the
 *    image's infrastructure tools such as `oras`, an install interrupted
 *    between the copy and the state write) is recorded installed.
 * Run after the toolchain restore (`syncToolchainMirror`), so `binDirs`
 * already holds everything the volume mirror kept. Mutates `state`; returns
 * whether it changed.
 */
export function reconcileCapabilityState(
  state: State, registry: Record<string, CapabilityDefinition>, binDirs: readonly string[], now: Date = new Date(),
): boolean {
  const present = (name: string): boolean => {
    const binary = registry[name]?.binary ?? name;
    return binDirs.some((dir) => existsSync(join(dir, binary)));
  };
  let changed = false;
  for (const [name, rec] of Object.entries(state.capabilities)) {
    if (rec.installed && !present(name)) {
      delete state.capabilities[name];
      console.warn(`[cap] ${name}: recorded installed, but its binary is not in the toolchain: record dropped`);
      changed = true;
    }
  }
  for (const [name, def] of Object.entries(registry)) {
    if (def.source === 'builtin' || state.capabilities[name]?.installed || !present(name)) continue;
    state.capabilities[name] = { installed: true, installedAt: now.toISOString(), version: null };
    changed = true;
  }
  return changed;
}

/**
 * Make each bin dir's alias map (core tool-provision `ALIAS_MANIFEST`) hold
 * the registry's `aliases:` of exactly the capabilities whose binary is
 * there, so a tool installed before its entry named an alias (or by the
 * image) resolves too. Returns whether a map changed.
 */
export function reconcileAliases(registry: Record<string, CapabilityDefinition>, binDirs: readonly string[]): boolean {
  let changed = false;
  for (const dir of binDirs) {
    const want: Record<string, string[]> = {};
    for (const [name, def] of Object.entries(registry)) {
      const binary = def.binary ?? name;
      if (def.aliases?.length && existsSync(join(dir, binary))) want[binary] = [...def.aliases];
    }
    const have = readAliasMap(dir);
    for (const binary of new Set([...Object.keys(have), ...Object.keys(want)])) {
      if (JSON.stringify(have[binary] ?? []) === JSON.stringify(want[binary] ?? [])) continue;
      setAliases([dir], binary, want[binary] ?? []);
      changed = true;
    }
  }
  return changed;
}

/** Both toolchain bin dirs, in the order writes should land. */
const TOOLCHAIN_BIN_DIRS = [TOOLCHAIN_BIN, TOOLCHAIN_BIN_MIRROR] as const;
// The library stores, one per bin store. Flat and keyed by SONAME — the string
// the loader searches for — because the resolved file often has another name
// (`libusb-1.0.so.0` is really `libusb-1.0.so.0.3.0`) and copying dereferences.
const TOOLCHAIN_LIB_DIRS = [
  toolchainLibFor(TOOLCHAIN_BIN),
  toolchainMirrorLib(process.env['AURA_DATA_DIR'] ?? '/data'),
] as const;

/**
 * Install the capability's main binary AND every file that has to travel with
 * it, then record the relationship so `tools[]` can grant them as a unit.
 *
 * This is why it exists: a capability is not always one file. `codex` spawns
 * `codex-code-mode-host` as a sibling of its own executable, so copying only
 * the main binary produced a cap that installed cleanly and then reported
 * "host executable was not found" forever. Detection is automatic, so the next
 * multi-file tool needs no registry change.
 */
function installWithSidecars(
  src: string,
  binaryName: string,
  entry: { sidecars?: string[]; package_root?: string },
  baseRootfs: string,
  force = false,
): { libsCopied: number; libs: LibDep[]; sidecars: string[] } {
  // A package-tree tool (tool-packages.ts) gets its whole package in both
  // stores, staged before anything records it. The flat binary below stays as
  // it always was: it is what makes the name grantable and listable.
  if (entry.package_root) {
    // package_root may be a `*` pattern like binary_path (one entry for every
    // architecture): resolve it here; packageEntry refuses a binary outside it.
    const root = findBinaryPath(entry.package_root);
    if (!root) throw new Error(`${binaryName}: its package root '${entry.package_root}' is missing`);
    const rel = packageEntry(root, src);
    stagePackage(root, TOOLCHAIN_BIN_DIRS, binaryName);
    setPackage(TOOLCHAIN_BIN_DIRS, binaryName, rel);
    console.log(`[cap] ${binaryName}: package ${root} (runs ${rel})`);
  } else {
    // Same rule as the sidecar map: a tool that stopped shipping a package
    // must not keep a stale one.
    setPackage(TOOLCHAIN_BIN_DIRS, binaryName, null);
    removePackage(TOOLCHAIN_BIN_DIRS, binaryName);
  }
  installBinary(src, join(TOOLCHAIN_BIN, binaryName), force);

  const found = detectSidecars({ binaryPath: src, binaryName, declared: entry.sidecars });
  for (const sc of found) installBinary(sc.src, join(TOOLCHAIN_BIN, sc.name), force);

  // Libraries are resolved for the whole unit — the tool AND its helpers — and
  // recorded under the owner, so a grant carries every file the tool needs.
  const deps = new Map<string, LibDep>();
  for (const file of [src, ...found.map((sc) => sc.src)]) {
    for (const dep of readLinkage(file).deps) {
      if (!deps.has(dep.soname)) deps.set(dep.soname, dep);
    }
  }
  const all = [...deps.values()];

  // Three destinations, on purpose:
  //  - the two flat lib stores feed each instance's `.lib` (both sandboxes);
  //  - base-rootfs takes them at their ORIGINAL paths, which is what still
  //    works for an exec that scrubs the environment (sudo, env -i).
  const conflicts = conflictingLibs(readLibMap(TOOLCHAIN_BIN), binaryName, all);
  const { staged } = stageLibs(all, TOOLCHAIN_LIB_DIRS);
  const intoRootfs = stageIntoRootfs(all, baseRootfs);
  setLibs(TOOLCHAIN_BIN_DIRS, binaryName, all);

  // Always write the map, even when empty: a tool that STOPPED shipping a
  // helper must not keep a stale entry that then shows up as `missing`.
  setSidecars(TOOLCHAIN_BIN_DIRS, binaryName, found.map((sc) => sc.name));
  if (found.length) {
    console.log(`[cap] ${binaryName}: +${found.length} sidecar(s) — ${found.map((sc) => sc.name).join(', ')}`);
  }
  if (staged.length) {
    console.log(`[cap] ${binaryName}: +${staged.length} shared librar${staged.length === 1 ? 'y' : 'ies'} — ${staged.join(', ')}`);
  }
  // A dependency ldd cannot resolve even HERE means the cap is already broken
  // and will fail at first run with a loader error that looks nothing like a
  // bad grant. Say so now rather than let it install clean and die later.
  const unresolved = all.filter((d) => d.kind === 'missing').map((d) => d.soname);
  if (unresolved.length) {
    console.warn(
      `[cap] ${binaryName}: ${unresolved.length} shared librar${unresolved.length === 1 ? 'y' : 'ies'} ` +
      `could NOT be resolved — ${unresolved.join(', ')}. The tool will fail at exec; ` +
      `check the package's dependencies.`,
    );
  }
  if (conflicts.length) {
    console.warn(
      `[cap] ${binaryName}: ${conflicts.join(', ')} already staged from a different path by another ` +
      `capability. The store holds one file per soname, so the newest install wins.`,
    );
  }
  return { libsCopied: staged.length + intoRootfs.length, libs: all, sidecars: found.map((sc) => sc.name) };
}


/** `which`, without a shell: the first executable `name` on PATH. */
function which(name: string): string | null {
  for (const dir of (process.env['PATH'] ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin').split(delimiter)) {
    const p = join(dir, name);
    try { accessSync(p, constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** Download an https URL into `dir` and check it against its sha256 before anyone uses it. */
async function fetchChecked(run: RunCommand, url: string, sha256: string, dir: string): Promise<string> {
  // D94 IC-6: through the config's artifact mirrors; a public URL no mirror covers is refused under
  // infra-public-fallback=deny (the sha256 below is checked either way).
  url = await infraDownloadUrl(url, 'capability download');
  const file = join(dir, 'download');
  run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '--retry', '2', '--max-time', '900', '-o', file, '--', url], { timeoutMs: 960_000 });
  const got = await sha256File(file);
  if (got !== sha256) throw new Error(`${url}: sha256 ${got} does not match the registry's ${sha256}; nothing installed`);
  return file;
}

/** Replace `to` with `from` (a directory), atomically enough: copy beside, then swap. */
function replaceDir(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  const staged = `${to}.aura-new-${process.pid}`;
  rmSync(staged, { recursive: true, force: true });
  cpSync(from, staged, { recursive: true, verbatimSymlinks: true });
  rmSync(to, { recursive: true, force: true });
  renameSync(staged, to);
}

/** `chmod -R a+rX`, in Node. */
function makeReadable(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return;
  const exec = st.isDirectory() || (st.mode & 0o111) !== 0;
  chmodSync(path, (st.mode & 0o7777) | 0o444 | (exec ? 0o111 : 0));
  if (st.isDirectory()) for (const e of readdirSync(path)) makeReadable(join(path, e));
}

/** Copy a file into place beside the target, then rename: a running binary keeps its old inode (no ETXTBSY). */
function placeFile(src: string, path: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.aura-new-${process.pid}`;
  copyFileSync(src, tmp);
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function writeFileAtomic(path: string, content: string | Buffer, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.aura-new-${process.pid}`;
  writeFileSync(tmp, content, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/** The paths a step writes or reads, as written in the definition. */
function stepPaths(step: CapabilityStep): string[] {
  if ('mkdir' in step) return step.mkdir;
  if ('readable' in step) return [step.readable];
  if ('file' in step) return [step.file.path];
  if ('symlink' in step) return [step.symlink.target, step.symlink.path];
  if ('download' in step) return [step.download.to];
  if ('extract' in step) return [step.extract.to, ...(step.extract.unless_exists ? [step.extract.unless_exists] : [])];
  return [];
}

/** D116 Q9: does this step write into a home (`~/…`)? */
export function isHomeStep(step: CapabilityStep): boolean {
  return stepPaths(step).some(isHomePath);
}

/** `~/x` in the target home; any other path as is. A home path without a home is refused. */
function inHome(p: string, home: TargetHome | undefined): string {
  if (!isHomePath(p)) return p;
  if (!home) throw new Error(`${p}: a home-relative step needs its target home`);
  return join(home.hostPath, p.slice(2));
}

/** The written tree, owned by its home's identity (only what the step wrote; never a blanket chown). */
function ownTree(path: string, home: TargetHome): void {
  let st;
  try { st = lstatSync(path); } catch { return; }
  lchownSync(path, home.uid, home.gid);
  if (st.isDirectory() && !st.isSymbolicLink()) for (const e of readdirSync(path)) ownTree(join(path, e), home);
}

/** One structured step. Each is argv or fs work on validated data; none is a shell command. */
export async function runStep(run: RunCommand, raw: CapabilityStep, home?: TargetHome): Promise<void> {
  const step = resolveStep(raw, home);
  await runResolvedStep(run, step);
  if (!home || !isHomeStep(raw)) return;
  // `.aura` itself (the node only) and each path the step wrote: the home's identity.
  const aura = join(home.hostPath, '.aura');
  if (existsSync(aura)) lchownSync(aura, home.uid, home.gid);
  const written = 'symlink' in step ? [step.symlink.path] : 'extract' in step ? [step.extract.to] : stepPaths(step);
  for (const p of written) {
    if (!p.startsWith(`${aura}/`)) continue;
    ownTree(p, home);
    // The directories between `.aura` and it (mkdir -p made them): the home's too, the nodes only.
    for (let d = dirname(p); d.startsWith(`${aura}/`); d = dirname(d)) lchownSync(d, home.uid, home.gid);
  }
}

/** The step with its `~/…` paths in `home`; a symlink inside the home points relatively, so it works wherever the home is seen. */
function resolveStep(step: CapabilityStep, home: TargetHome | undefined): CapabilityStep {
  const r = (p: string) => inHome(p, home);
  if ('mkdir' in step) return { mkdir: step.mkdir.map(r) };
  if ('readable' in step) return { readable: r(step.readable) };
  if ('file' in step) return { file: { ...step.file, path: r(step.file.path) } };
  if ('symlink' in step) {
    const path = r(step.symlink.path);
    const target = r(step.symlink.target);
    return { symlink: { path, target: isHomePath(step.symlink.target) && isHomePath(step.symlink.path) ? relative(dirname(path), target) : target } };
  }
  if ('download' in step) return { download: { ...step.download, to: r(step.download.to) } };
  if ('extract' in step) return { extract: { ...step.extract, to: r(step.extract.to), ...(step.extract.unless_exists ? { unless_exists: r(step.extract.unless_exists) } : {}) } };
  return step;
}

async function runResolvedStep(run: RunCommand, step: CapabilityStep): Promise<void> {
  if ('apt' in step) {
    run(aptUpdateArgv()[0]!, aptUpdateArgv().slice(1), { timeoutMs: 120_000 });
    run('apt-get', aptInstallArgv(step.apt).slice(1), { timeoutMs: 600_000 });
    return;
  }
  if ('mkdir' in step) { for (const p of step.mkdir) mkdirSync(p, { recursive: true }); return; }
  if ('readable' in step) { makeReadable(step.readable); return; }
  if ('file' in step) { writeFileAtomic(step.file.path, step.file.content, parseInt(step.file.mode, 8)); return; }
  if ('symlink' in step) {
    mkdirSync(dirname(step.symlink.path), { recursive: true });
    const tmp = `${step.symlink.path}.aura-new-${process.pid}`;
    rmSync(tmp, { force: true });
    symlinkSync(step.symlink.target, tmp);
    renameSync(tmp, step.symlink.path);
    return;
  }
  if ('extract' in step && step.extract.unless_exists && existsSync(step.extract.unless_exists)) return;
  const work = mkdtempSync(join(tmpdir(), 'aura-cap-'));
  try {
    if ('download' in step) {
      const file = await fetchChecked(run, step.download.url, step.download.sha256, work);
      placeFile(file, step.download.to, parseInt(step.download.mode ?? '0755', 8));
      return;
    }
    if ('deb' in step) {
      const file = await fetchChecked(run, step.deb.url, step.deb.sha256, work);
      const deb = join(work, 'package.deb');
      renameSync(file, deb);
      run('apt-get', aptInstallArgv([deb]).slice(1), { timeoutMs: 600_000 });
      return;
    }
    const x = step.extract;
    const file = await fetchChecked(run, x.url, x.sha256, work);
    const out = join(work, 'out');
    mkdirSync(out);
    if (x.format === 'zip') {
      run('unzip', ['-q', '-o', file, '-d', out], { timeoutMs: 300_000 });
    } else {
      run('tar', ['-xzf', file, '-C', out, '--no-same-owner', ...(x.strip ? [`--strip-components=${x.strip}`] : []), '--', ...(x.members ?? [])], { timeoutMs: 600_000 });
    }
    const from = x.subdir ? join(out, x.subdir) : out;
    if (!existsSync(from)) throw new Error(`${x.url}: ${x.subdir ?? 'the archive'} is missing after unpacking`);
    if (x.members) {
      // Members are merged into `to` (which may be a shared dir such as /usr/local/bin).
      mkdirSync(x.to, { recursive: true });
      for (const e of readdirSync(from)) {
        const src = join(from, e);
        if (lstatSync(src).isFile()) placeFile(src, join(x.to, e), lstatSync(src).mode & 0o777);
        else cpSync(src, join(x.to, e), { recursive: true, force: true, verbatimSymlinks: true });
      }
    } else {
      replaceDir(from, x.to);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function liveCapabilityInstaller(run: RunCommand): CapabilityInstaller {
  const baseRootfs = process.env['AURA_BASE_ROOTFS'] ?? '/os/base-rootfs';
  return {
    loadState, saveState,
    reconcile(registry) {
      const state = loadState();
      if (reconcileCapabilityState(state, registry, TOOLCHAIN_BIN_DIRS)) saveState(state);
      reconcileAliases(registry, TOOLCHAIN_BIN_DIRS);
      return state;
    },
    async placeInHomes(name, def, homes) {
      if (def.source !== 'steps') return 0;
      const homeSteps = (def.steps ?? []).filter(isHomeStep);
      if (!homeSteps.length) return 0;
      if (!homes.length) throw new Error(`${name}: installs into a home (~/.aura) and no target home was given`);
      for (const home of homes) for (const step of homeSteps) await runStep(run, step, home);
      return homeSteps.length;
    },
    async install(name, def, force, homes = []) {
      const binaryName = def.binary ?? name;
      const link = join(TOOLCHAIN_BIN, binaryName);
      let version: string | null = null;
      let binary: string | null = null;
      switch (def.source) {
        case 'builtin':
          binary = findBinaryPath(def.binary_path);
          if (!binary) return { symlink: link, version: null, libsCopied: 0, libs: [], sidecars: [] };
          break;
        case 'apt':
          run(aptUpdateArgv()[0]!, aptUpdateArgv().slice(1), { timeoutMs: 120_000 });
          run('apt-get', aptInstallArgv([def.package!], { recommends: true }).slice(1), { timeoutMs: 600_000 });
          binary = findBinaryPath(def.binary_path) ?? which(binaryName);
          try { version = run('dpkg-query', ['-W', '-f=${Version}', '--', def.package!], { timeoutMs: 10_000 }) || null; } catch { /* ignore */ }
          break;
        case 'npm':
          run('npm', ['install', '-g', '--', def.package!], { timeoutMs: 900_000 });
          // Prefer an explicit binary_path: some packages expose a JS launcher
          // as their bin that only works from inside the package tree, while
          // the real executable lives in a platform dep (a `*` pattern).
          binary = findBinaryPath(def.binary_path) ?? which(binaryName);
          try { version = run('npm', ['view', '--', def.package!, 'version'], { timeoutMs: 30_000 }) || null; } catch { /* ignore */ }
          break;
        case 'steps':
          // D116 Q9: master steps once; home-relative steps once per target home, as that home's identity.
          for (const step of def.steps ?? []) {
            if (!isHomeStep(step)) { await runStep(run, step); continue; }
            if (!homes.length) throw new Error(`${name}: installs into a home (~/.aura) and no target home was given`);
            for (const home of homes) await runStep(run, step, home);
          }
          binary = findBinaryPath(def.binary_path);
          break;
      }
      if (!binary) throw new Error(`${name}: installed, but its binary '${def.binary_path ?? binaryName}' is missing`);
      const placed = installWithSidecars(binary, binaryName, def, baseRootfs, force);
      setAliases(TOOLCHAIN_BIN_DIRS, binaryName, def.aliases ?? []);
      // Recorded installed only once the binary is in BOTH stores: the
      // volume mirror is what survives a recreate.
      const absent = TOOLCHAIN_BIN_DIRS.filter((dir) => !existsSync(join(dir, binaryName)));
      if (absent.length) throw new Error(`${name}: its binary did not reach ${absent.join(', ')}`);
      return { symlink: link, version, ...placed };
    },
    remove: (name, def) => removeToolchainEntry(name, def, run),
  };
}

function removeToolchainEntry(name: string, def: CapabilityDefinition, run: RunCommand): void {
  const binaryName = def.binary ?? name;
  // Take the helpers with it — an orphaned `codex-code-mode-host` in the store
  // would keep showing up in wildcard grants long after codex was removed.
  const doomed = [binaryName, ...(readSidecarMap(TOOLCHAIN_BIN)[binaryName] ?? [])];
  for (const bin of doomed) {
    for (const dir of TOOLCHAIN_BIN_DIRS) {
      try { unlinkSync(join(dir, bin)); } catch { /* not present */ }
    }
  }
  // Libraries go too, but only the ones no other capability still references —
  // several caps can share a soname, and the store holds one file per name.
  // A cap with no `.libs.json` entry (installed before libs were tracked)
  // contributes no references, so orphanedLibs deliberately frees nothing on
  // its behalf; `aura cap doctor --fix` backfills the entry first.
  for (const soname of orphanedLibs(readLibMap(TOOLCHAIN_BIN), binaryName)) {
    for (const dir of TOOLCHAIN_LIB_DIRS) {
      try { unlinkSync(join(dir, soname)); } catch { /* not present */ }
    }
  }
  setLibs(TOOLCHAIN_BIN_DIRS, binaryName, []);
  // Deliberately NOT un-staged from /os/base-rootfs: that tree has no
  // ownership model, and a stale .so there is inert.
  setSidecars(TOOLCHAIN_BIN_DIRS, binaryName, []);
  setAliases(TOOLCHAIN_BIN_DIRS, binaryName, []);
  setPackage(TOOLCHAIN_BIN_DIRS, binaryName, null);
  removePackage(TOOLCHAIN_BIN_DIRS, binaryName);
  if (def.source === 'apt' && def.package) {
    try { run('apt-get', ['remove', '-y', '-q', '--', def.package], { timeoutMs: 300_000 }); } catch { /* ignore */ }
  } else if (def.source === 'npm' && def.package) {
    try { run('npm', ['uninstall', '-g', '--', def.package], { timeoutMs: 300_000 }); } catch { /* ignore */ }
  }
}

