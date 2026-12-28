#!/usr/bin/env node
// The rendered infrastructure directory (D94 §4.1, §5.5): the adapters'
// non-secret output for the stored config, in /data/aura/infra/generated/<digest>/
// with an atomic `current` symlink. Re-applying the same config is a no-op
// (same digest, nothing written); no config removes `current`. The previous
// digest dir is kept for rollback, older ones are pruned unless a workload still
// mounts them (a running workload keeps its start digest until restart, 6B.IC). Dependency-free:
// os/boot.sh runs it before `pnpm install` (and before the kernel exists).
//
//   node os/infra/render.mjs apply [--data /data] [--system-bundle FILE]
//
// Files in a rendered dir:
//   <adapter files>   npmrc, gitconfig, ca-bundle.pem, apt/…, xdg/…
//   env               KEY=value lines (non-secret)
//   env.sh            the same as `export` lines
//   manifest.json     { v, digest, env, systemPaths, files }
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { canonicalJson } from './config.mjs';
import { INFRA_ROOT, envFile, envSh, isEmptyRender, renderInfra } from './adapters/index.mjs';
import { readSystemBundle } from './adapters/trust.mjs';
import { infraDir, readStore } from './store.mjs';
import { isMainModule } from '../main-module.mjs';

export const RENDER_VERSION = 1;

/** The full rendered tree `{ relPath: content }` for a render result. */
export function renderTree(r) {
  const digest = `sha256:${createHash('sha256').update(canonicalJson({ v: RENDER_VERSION, ...r })).digest('hex')}`;
  const manifest = { v: RENDER_VERSION, digest, env: r.env, systemPaths: r.systemPaths, files: Object.keys(r.files) };
  return { digest, tree: { ...r.files, env: envFile(r.env), 'env.sh': envSh(r.env), 'manifest.json': `${JSON.stringify(manifest, null, 2)}\n` } };
}

/** Writes `{ relPath: content }` under `dir` (dirs 0755, files 0644: public material only). */
export function writeTree(dir, tree) {
  for (const [rel, content] of Object.entries(tree)) {
    const f = join(dir, rel);
    mkdirSync(dirname(f), { recursive: true, mode: 0o755 });
    writeFileSync(f, content, { mode: 0o644 });
  }
}

/**
 * D117 OD3: whether a rendered dir is intact. Its name is the digest of what it holds, so the
 * digest is recomputed from the manifest and the files it lists, and the derived files must match.
 * `{ ok: true, digest, env }`, or `{ ok: false, problem }`: `missing` (no dir), `invalid` (no
 * readable manifest of this version), `tampered` (a file differs from what the digest covers).
 */
export function verifyRendered(dir) {
  if (!existsSync(dir)) return { ok: false, problem: 'missing' };
  let m;
  try { m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')); } catch { return { ok: false, problem: 'invalid' }; }
  if (m?.v !== RENDER_VERSION || !m.env || typeof m.env !== 'object' || !m.systemPaths || typeof m.systemPaths !== 'object' || !Array.isArray(m.files)) {
    return { ok: false, problem: 'invalid' };
  }
  const files = {};
  try {
    for (const f of m.files) {
      if (typeof f !== 'string' || isAbsolute(f) || normalize(f).startsWith('..')) return { ok: false, problem: 'tampered' };
      files[f] = readFileSync(join(dir, f), 'utf8');
    }
    const { digest, tree } = renderTree({ files, env: m.env, systemPaths: m.systemPaths });
    if (digest !== `sha256:${basename(dir)}`) return { ok: false, problem: 'tampered' };
    for (const k of ['env', 'env.sh', 'manifest.json']) if (readFileSync(join(dir, k), 'utf8') !== tree[k]) return { ok: false, problem: 'tampered' };
    return { ok: true, digest, env: m.env };
  } catch {
    return { ok: false, problem: 'tampered' };
  }
}

/** D117 OD3: the rendered dirs kept in `generated/` (the current one and the previous, for rollback). */
export function renderedDirs(dir) {
  const gen = join(dir, 'generated');
  try { return readdirSync(gen).filter((e) => /^[0-9a-f]{64}$/.test(e)).map((e) => join(gen, e)); } catch { return []; }
}

export const currentOf = (gen) => { try { return readlinkSync(join(gen, 'current')); } catch { return null; } };

// A rendered dir as a workload mounts it: a container's volume subpath (`aura/infra/generated/<hex>`,
// infraArgs.ts containerInfraMount) or a PRoot bind (`<data>/aura/infra/generated/<hex>:/etc/aura/infra`).
const GENERATED_REF = /aura\/infra\/generated\/([0-9a-f]{64})(?![0-9a-f])/g;
const refsIn = (text, into) => { for (const m of String(text).matchAll(GENERATED_REF)) into.add(m[1]); return into; };

/**
 * The digest names the containers of a `docker inspect` (its parsed JSON array) still mount: every
 * container, stopped ones too (docker may restart them). Looks at HostConfig.Mounts (the
 * `--mount type=volume,volume-subpath=…` spec: VolumeOptions.Subpath), HostConfig.Binds and the
 * resolved Mounts; naming a digest anywhere there keeps it (over-retention is harmless).
 */
export function digestsInDockerInspect(list) {
  const out = new Set();
  for (const c of Array.isArray(list) ? list : []) {
    for (const m of c?.HostConfig?.Mounts ?? []) { refsIn(m?.VolumeOptions?.Subpath ?? '', out); refsIn(m?.Source ?? '', out); }
    for (const b of c?.HostConfig?.Binds ?? []) refsIn(b, out);
    for (const m of c?.Mounts ?? []) refsIn(m?.Source ?? '', out);
  }
  return out;
}

/** The digest names a process command line (`/proc/<pid>/cmdline`, NUL-separated) mounts: a PRoot `--bind=…/generated/<hex>:…`. */
export function digestsInCmdline(cmdline, into = new Set()) {
  for (const arg of String(cmdline).split('\0')) if (arg.includes('aura/infra/generated/')) refsIn(arg, into);
  return into;
}

// The whole scan's budget: spawnSync blocks the caller (the shell's event loop on the kernel path).
const SCAN_BUDGET_MS = 5_000;
// Like ContainerRunner's WATCHER_ENV: a short-lived docker CLI needs no more than one Go thread.
const dockerEnv = () => ({ ...process.env, GOMAXPROCS: '1' });

/**
 * `docker inspect` of every container of the daemon (all states), or null when the answer is not complete (no docker,
 * a daemon error, an answer that doesn't cover every container, past `deadline`): the caller then removes nothing a
 * container could mount. The one question behind digestsInUse and the release GC (os/release/gc.mjs). May throw on
 * unreadable JSON: callers treat that as null.
 */
export function inspectAllContainers({ docker = 'docker', deadline = Date.now() + SCAN_BUDGET_MS } = {}) {
  const run = (args) => {
    const left = deadline - Date.now();
    if (left <= 0) return null;
    const r = spawnSync(docker, args, { encoding: 'utf8', timeout: left, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, env: dockerEnv() });
    return r.error || r.status === null ? null : r;
  };
  const ps = run(['ps', '-aq', '--no-trunc']);
  if (!ps || ps.status !== 0) return null;
  const ids = ps.stdout.split(/\s+/).filter(Boolean);
  if (!ids.every((i) => /^[0-9a-f]{64}$/.test(i))) return null; // not a container id list: unknown
  if (!ids.length) return [];
  const ins = run(['inspect', '--type', 'container', ...ids]);
  if (!ins) return null;
  const list = JSON.parse(ins.stdout);
  if (!Array.isArray(list)) return null;
  // A container removed between ps and inspect is reported on stderr ("No such container", one
  // line each) and gone (nothing to keep). The answer must cover every id; anything else is unknown.
  if (ins.status === 0) return list.length === ids.length ? list : null;
  const missing = String(ins.stderr).split('\n').filter((l) => l.trim());
  if (!missing.length || !missing.every((l) => /no such (container|object)/i.test(l))) return null;
  return list.length + missing.length === ids.length ? list : null;
}

/**
 * The rendered digests a workload still mounts (Docker containers, all states, and PRoot processes),
 * or null when that can't be told completely (no docker, a daemon error, an answer that doesn't
 * cover every container, over the time budget, an unreadable /proc): the caller then prunes none of
 * them. Never throws.
 */
export function digestsInUse({ docker = 'docker', proc = '/proc', budgetMs = SCAN_BUDGET_MS } = {}) {
  try {
    const deadline = Date.now() + budgetMs;
    const out = new Set();
    const list = inspectAllContainers({ docker, deadline });
    if (!list) return null;
    digestsInDockerInspect(list).forEach((d) => out.add(d));
    const pids = readdirSync(proc).filter((e) => /^\d+$/.test(e));
    if (!pids.length) return null;
    // (A /proc mounted with hidepid would hide other users' pids silently; the shell's /proc is not.)
    for (const p of pids) {
      if (Date.now() > deadline) return null; // over budget: unknown
      let cmdline;
      try { cmdline = readFileSync(join(proc, p, 'cmdline'), 'latin1'); } catch (e) {
        if (e?.code === 'ENOENT' || e?.code === 'ESRCH') continue; // exited meanwhile
        return null; // unreadable: the answer would be incomplete
      }
      digestsInCmdline(cmdline, out);
    }
    return out;
  } catch {
    return null;
  }
}

// A start in progress may have resolved `current` before its `docker run`/PRoot exists: a digest
// dir younger than this is never pruned.
const PRUNE_GRACE_MS = 10 * 60_000;

/**
 * Renders the stored config of an infra dir into `generated/`. Returns
 * `{ digest|null, dir|null, changed }`. Older digest dirs are pruned except the previous one and
 * those a workload still mounts: `inUse` (a Set of digest names, injectable for tests) defaults to
 * digestsInUse(scan) (`scan`: its { docker, proc } options, injectable for tests); null (unknown)
 * keeps every digest dir. A digest dir younger than `graceMs` (10 min) is never pruned.
 */
export function applyGenerated(dir, { systemBundle, noProxyExtra, inUse, scan, graceMs = PRUNE_GRACE_MS } = {}) {
  const gen = join(dir, 'generated');
  const store = readStore(dir);
  const r = store ? renderInfra(store.config, { root: INFRA_ROOT, files: store.files, systemBundle: systemBundle ?? readSystemBundle(), noProxyExtra }) : null;
  if (!r || isEmptyRender(r)) {
    const had = currentOf(gen) !== null;
    rmSync(join(gen, 'current'), { force: true });
    return { digest: null, dir: null, changed: had };
  }
  const { digest, tree } = renderTree(r);
  const name = digest.slice('sha256:'.length);
  const target = join(gen, name);
  const prev = currentOf(gen);
  // The grace counts from when a digest last became (or stayed) current, not when it was first rendered:
  // a reverted config (A -> B -> A) reuses an old dir that a start may have just resolved.
  const touch = () => { try { const now = new Date(); utimesSync(target, now, now); } catch { /* best effort */ } };
  if (prev === name && existsSync(target)) { touch(); return { digest, dir: target, changed: false }; }
  mkdirSync(gen, { recursive: true, mode: 0o755 });
  if (!existsSync(target)) {
    const tmp = join(gen, `.tmp-${process.pid}`);
    rmSync(tmp, { recursive: true, force: true });
    writeTree(tmp, tree);
    renameSync(tmp, target);
  }
  touch();
  const link = join(gen, `.current-${process.pid}`);
  rmSync(link, { force: true });
  symlinkSync(name, link);
  renameSync(link, join(gen, 'current'));
  const stale = readdirSync(gen).filter((e) => e !== 'current' && e !== name && e !== prev);
  const isDigest = (e) => /^[0-9a-f]{64}$/.test(e);
  const young = (e) => { try { return Date.now() - statSync(join(gen, e)).mtimeMs < graceMs; } catch { return false; } };
  const used = stale.some(isDigest) ? (inUse === undefined ? digestsInUse(scan) : inUse) : new Set();
  for (const e of stale) {
    if (isDigest(e) && (used === null || used.has(e) || young(e))) continue;
    rmSync(join(gen, e), { recursive: true, force: true });
  }
  return { digest, dir: target, changed: true };
}

export function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const a = {};
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) a[rest[i].slice(2)] = rest[++i];
  if (cmd !== 'apply') { process.stderr.write('usage: render.mjs apply [--data DIR] [--system-bundle FILE]\n'); return 64; }
  try {
    const sys = a['system-bundle'] ? readFileSync(a['system-bundle'], 'utf8') : undefined;
    const r = applyGenerated(infraDir(a.data), { systemBundle: sys });
    process.stdout.write(r.digest ? `infra: ${r.digest} (${r.changed ? 'rendered' : 'unchanged'})\n` : 'infra: no configuration\n');
    return 0;
  } catch (e) {
    // Messages name fields and files, never values (the config holds no secret).
    process.stderr.write(`infra: ${e.message}\n`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main();
