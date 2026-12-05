/**
 * The one D94 implementation is the dependency-free `os/infra/*.mjs` (schema, store, render,
 * adapters, secrets: install.sh, os/boot.sh and the release builder run it before any core
 * exists). The kernel loads that same code instead of keeping a twin (D36): the source tree's
 * `os/infra/`, found next to this package (src and dist alike) or under the workspace.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/* eslint-disable @typescript-eslint/no-explicit-any -- plain JS modules; the typed shapes are ./types.ts */
export interface OsInfra {
  config: any;
  store: any;
  render: any;
  secrets: any;
  adapters: any;
}

/** Where `os/infra` is: the tree this core was built from, else the workspace (`/workspace`). */
export function osInfraDir(): string | null {
  let here: string | null = null;
  try { here = fileURLToPath(new URL('../../../../os/infra', import.meta.url)); } catch { /* bundled without import.meta (the CLI) */ }
  const candidates = [
    here,
    join(process.env['AURA_WORKSPACE'] ?? '/workspace', 'os', 'infra'),
  ].filter((x): x is string => !!x);
  return candidates.find((d) => existsSync(join(d, 'config.mjs'))) ?? null;
}

let loaded: Promise<OsInfra> | null = null;

/** The os/infra modules (loaded once per module copy). Throws `infra-unavailable` when the tree has none. */
export function loadOsInfra(): Promise<OsInfra> {
  loaded ??= (async () => {
    const dir = osInfraDir();
    if (!dir) throw Object.assign(new Error('os/infra is not in this installation'), { code: 'infra-unavailable' });
    const imp = (f: string) => import(pathToFileURL(join(dir, f)).href);
    const [config, store, render, secrets, adapters] = await Promise.all(
      ['config.mjs', 'store.mjs', 'render.mjs', 'secrets.mjs', 'adapters/index.mjs'].map(imp),
    );
    return { config, store, render, secrets, adapters };
  })();
  loaded.catch(() => { loaded = null; });
  return loaded;
}

/** One base tool's entry of the per-tool infrastructure definition data (`os/infra/tools.json`, owner D9). */
export interface InfraToolDefinition {
  /** The tool's own user config in a home (`~/…`): it keeps winning over the managed system layer. */
  userConfig?: string;
  /** Where the tool caches what others reuse (`~/…`). */
  cache?: string;
  /** The user config may hold a login (the home import marks it personal). */
  login?: boolean;
}

const HOME_REL = /^~\/(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/;

/**
 * The per-tool infrastructure definition data (`os/infra/tools.json`, the same file the adapters read): where a
 * base tool keeps its own files in a home, so no tool's home path is written in kernel code (D96 P3). Throws
 * `infra-unavailable` when the tree has none and on an invalid entry (never a guessed path).
 */
export function readInfraTools(dir: string | null = osInfraDir()): Readonly<Record<string, InfraToolDefinition>> {
  if (!dir || !existsSync(join(dir, 'tools.json'))) throw Object.assign(new Error('os/infra/tools.json is not in this installation'), { code: 'infra-unavailable' });
  const raw = JSON.parse(readFileSync(join(dir, 'tools.json'), 'utf8')) as { tools?: Record<string, Record<string, unknown>> };
  const out: Record<string, InfraToolDefinition> = {};
  for (const [name, t] of Object.entries(raw.tools ?? {})) {
    for (const k of ['userConfig', 'cache'] as const) {
      if (t[k] !== undefined && !(typeof t[k] === 'string' && HOME_REL.test(t[k]))) {
        throw Object.assign(new Error(`os/infra/tools.json: ${name}.${k}: a ~/ home path`), { code: 'infra-unavailable' });
      }
    }
    out[name] = Object.freeze({
      ...(typeof t['userConfig'] === 'string' ? { userConfig: t['userConfig'] } : {}),
      ...(typeof t['cache'] === 'string' ? { cache: t['cache'] } : {}),
      ...(t['login'] === true ? { login: true } : {}),
    });
  }
  return Object.freeze(out);
}

/**
 * The base tools' home-import hints (homes/importMarkers.ts `sources.tools`): a tool's own user config is its home
 * state, and a personal login where the data says it may hold one. Throws like `readInfraTools` (never fewer hints).
 */
export function infraToolHomeHints(dir: string | null = osInfraDir()): Record<string, { state: string[]; personal: string[] }> {
  return Object.fromEntries(Object.entries(readInfraTools(dir)).filter(([, t]) => t.userConfig).map(([name, t]) => [
    name, { state: [t.userConfig!], personal: t.login ? [t.userConfig!] : [] },
  ]));
}

/** A home path of the tool data, relative to the home (`~/` removed); null when the data has none. */
export function infraToolHomeRel(tool: string, field: 'userConfig' | 'cache', dir?: string | null): string | null {
  const p = readInfraTools(dir === undefined ? osInfraDir() : dir)[tool]?.[field];
  return p ? p.slice(2) : null;
}
