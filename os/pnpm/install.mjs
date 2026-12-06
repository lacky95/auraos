#!/usr/bin/env node
// The image's pnpm, installed by npm (owner decision D94-PNPM, option C), not by
// corepack: corepack resolves a pnpm tarball from the registry's VERSION
// document, which a Nexus npm proxy answers with a wrong dist.tarball (404);
// npm reads the full packument and the lockfile here, which Nexus serves right.
//
//   node os/pnpm/install.mjs pnpm@<PNPM_VERSION> <PNPM_INTEGRITY> [--dest DIR] [--bin DIR]
//
// Fails closed, before anything is installed, unless
//   • package-lock.json next to this file pins exactly pnpm@<PNPM_VERSION> with
//     the integrity the Dockerfile records next to PNPM_VERSION, and the
//     host's native binary package (@pnpm/exe.<os>-<arch>) at the same version;
//   • the registry's packument (npm view: the full document) gives both the
//     same sha512.
// Then `npm ci --ignore-scripts` downloads exactly the locked tarballs and
// checks each against the lock's sha512 (EINTEGRITY fails the build). No
// package script runs: the native binary is linked over the launcher bins
// here, which is what pnpm's own install.js would do.
//
// The registry, its credentials, proxy and CA are npm's own configuration: in
// the image build the D94 build env (os/infra/build-env.sh: NPM_CONFIG_USERCONFIG
// = registries.npm + auth), with no infrastructure config npm's default. This
// file adds no registry and no fallback.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DEST = '/usr/local/lib/aura-pnpm';
export const DEFAULT_BIN = '/usr/local/bin';
/** pnpm's bins; its install.js puts the native binary at every one of them. */
export const BINS = Object.freeze(['pnpm', 'pn', 'pnpx', 'pnx']);
const SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;

export class PinError extends Error {}

/** The native binary package pnpm's launcher picks on this host (native-binary.mjs: glibc before musl). */
export function hostExe(platform = process.platform, arch = process.arch, libc = detectLibc()) {
  if (platform !== 'linux') throw new PinError(`the image's pnpm is installed on linux only, not ${platform}`);
  return `@pnpm/exe.linux-${arch}${libc === 'musl' ? '-musl' : ''}`;
}

function detectLibc() {
  return process.report?.getReport?.().header?.glibcVersionRuntime ? 'glibc' : 'musl';
}

/** The lock's sha512 for `name`@`version`; throws unless the lock pins exactly that. */
export function lockedIntegrity(lock, name, version) {
  const e = lock?.packages?.[`node_modules/${name}`];
  if (!e) throw new PinError(`package-lock.json has no ${name}`);
  if (e.version !== version) throw new PinError(`package-lock.json pins ${name}@${e.version}, the build asks for ${version}`);
  if (!SRI.test(e.integrity ?? '')) throw new PinError(`package-lock.json has no sha512 integrity for ${name}@${version}`);
  return e.integrity;
}

/**
 * What this build installs: pnpm@`version` with the `expected` integrity (the Dockerfile's PNPM_INTEGRITY) and
 * the host's native binary package, both as the lock pins them.
 */
export function pinFromLock(lock, version, expected, exe = hostExe()) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new PinError(`not an exact pnpm version: ${version}`);
  if (!SRI.test(expected ?? '')) throw new PinError('the expected pnpm integrity is not a sha512 SRI');
  const dep = lock?.packages?.['']?.dependencies?.pnpm;
  if (dep !== version) throw new PinError(`package-lock.json depends on pnpm ${dep ?? '(none)'}, the build asks for ${version}`);
  const pnpm = lockedIntegrity(lock, 'pnpm', version);
  if (pnpm !== expected) throw new PinError(`package-lock.json has ${pnpm} for pnpm@${version}, the Dockerfile records ${expected}`);
  return { version, packages: [['pnpm', pnpm], [exe, lockedIntegrity(lock, exe, version)]], exe };
}

/** The registry's packument must agree with the repo, byte for byte. */
export function assertSame(what, got, want) {
  const g = String(got ?? '').trim();
  if (g !== want) throw new PinError(`${what}: the registry says ${g || '(nothing)'}, the repo pins ${want}`);
}

function runNpm(args, { cwd } = {}) {
  const r = spawnSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 15 * 60_000 });
  if (r.status !== 0) throw new PinError(`npm ${args[0]} failed (${r.error?.message ?? `exit ${r.status}`})`);
  return r.stdout ?? '';
}

function readJson(f) { return JSON.parse(readFileSync(f, 'utf8')); }

/** Replace `to` by a hard link to `from` (atomic: link a temp name, rename). */
function placeLink(from, to) {
  const tmp = `${to}.aura-tmp`;
  rmSync(tmp, { force: true });
  linkSync(from, tmp);
  renameSync(tmp, to);
}

export function install({ spec, expected, dest = DEFAULT_DEST, bin = DEFAULT_BIN, lockDir = HERE, npm = runNpm, exe } = {}) {
  const m = /^pnpm@(.+)$/.exec(spec ?? '');
  if (!m) throw new PinError(`usage: install.mjs pnpm@<version> <sha512 integrity>, not ${spec}`);
  const lock = readJson(join(lockDir, 'package-lock.json'));
  const pin = pinFromLock(lock, m[1], expected, exe);
  const cache = mkdtempSync(join(existsSync('/run/aura-build') ? '/run/aura-build' : tmpdir(), 'aura-pnpm-npm-'));
  const stage = `${dest}.aura-tmp`;
  try {
    for (const [name, want] of pin.packages) assertSame(`${name}@${pin.version} dist.integrity`, npm(['view', `${name}@${pin.version}`, 'dist.integrity', '--update-notifier=false', `--cache=${cache}`]), want);
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(stage, { recursive: true, mode: 0o755 });
    for (const f of ['package.json', 'package-lock.json']) copyFileSync(join(lockDir, f), join(stage, f));
    npm(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--update-notifier=false', `--cache=${cache}`], { cwd: stage });
    const mods = join(stage, 'node_modules');
    for (const [name] of pin.packages) {
      const v = readJson(join(mods, name, 'package.json')).version;
      if (v !== pin.version) throw new PinError(`npm installed ${name}@${v}, not ${pin.version}`);
    }
    const native = join(mods, pin.exe, 'pnpm');
    if (!existsSync(native)) throw new PinError(`${pin.exe} carries no pnpm binary`);
    // The other platforms' binaries npm cannot rule out (no libc field in the lock) are never run.
    for (const d of readdirSync(join(mods, '@pnpm'))) if (`@pnpm/${d}` !== pin.exe && d.startsWith('exe.')) rmSync(join(mods, '@pnpm', d), { recursive: true, force: true });
    for (const b of BINS) placeLink(native, join(mods, 'pnpm', b));
    rmSync(dest, { recursive: true, force: true });
    renameSync(stage, dest);
    mkdirSync(bin, { recursive: true });
    for (const b of BINS) {
      const at = join(bin, b);
      rmSync(at, { force: true });
      symlinkSync(relative(bin, join(dest, 'node_modules', 'pnpm', b)), at);
    }
    return { version: pin.version, packages: pin.packages, dest };
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
}

function main(argv) {
  const a = { spec: argv[0], expected: argv[1] };
  for (let i = 2; i < argv.length; i += 2) {
    if (argv[i] === '--dest') a.dest = argv[i + 1];
    else if (argv[i] === '--bin') a.bin = argv[i + 1];
    else throw new PinError(`unknown option ${argv[i]}`);
  }
  const r = install(a);
  for (const [name, integrity] of r.packages) console.log(`aura-pnpm: ${name}@${r.version} ${integrity} (lock = registry = installed)`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) {
    if (!(e instanceof PinError)) throw e;
    console.error(`aura-pnpm: ${e.message}`);
    process.exitCode = 1;
  }
}
