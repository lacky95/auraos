/**
 * The home import markers (Q15; philosophy audit #10/#11 and N1, 5b; owner
 * D9): which home paths an app or a tool is likely to want, and which are a
 * personal login. Data, never kernel code, composed from three sources so no
 * tool, product or installation is named in code or in the shipped file:
 *
 *   - the shipped generic file (`os/home-import/markers.json`): `personal`
 *     hints that hold a login whatever wrote them; required (fail closed);
 *   - the tool definitions (`sources.tools`): each tool names its own home
 *     state and login paths (the capability registry's `home` field, the base
 *     tools' infra definition data), handed in by the caller;
 *   - the installation's own app hints (`<data>/aura/home-import/apps.json`,
 *     `INSTALL_APP_MARKERS_FILE`), optional; an invalid one refuses.
 *
 * Hints only, never the boundary (owner D96 §7): all Private Home content is
 * personal, and the import copies only explicitly selected, confirmed items
 * (homes/appHomeAdmin.ts). The `personal` hints additionally leave entries out
 * inside a selected directory. Without a readable, valid marker file the
 * import report and the import still refuse (`HomeImportMarkersError`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface HomeImportMarkers {
  /** App id → home-relative paths it uses. */
  apps: Readonly<Record<string, readonly string[]>>;
  /** Tool (capability) name → home-relative paths it keeps its state in. */
  tools: Readonly<Record<string, readonly string[]>>;
  /** Home-relative paths that hold a login (prefix match): a hint inside selected directories, not the boundary. */
  personal: readonly string[];
}

export class HomeImportMarkersError extends Error {
  override readonly name = 'HomeImportMarkersError';
  readonly code = 'import-markers-unavailable' as const;
}

/** A home-relative path: no leading slash, no `..`, no empty segment. */
const REL = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/;
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const paths = (v: unknown, at: string): string[] => {
  if (!Array.isArray(v) || !v.every((p) => typeof p === 'string' && REL.test(p))) throw new HomeImportMarkersError(`${at}: a list of home-relative paths`);
  return [...v];
};
const table = (v: unknown, at: string): Record<string, string[]> => {
  if (!isObj(v)) throw new HomeImportMarkersError(`${at}: an object`);
  return Object.fromEntries(Object.entries(v).map(([k, p]) => [k, paths(p, `${at}.${k}`)]));
};

/** The markers from untrusted JSON. Throws `HomeImportMarkersError`. */
export function parseHomeImportMarkers(raw: unknown): HomeImportMarkers {
  if (!isObj(raw)) throw new HomeImportMarkersError('the import markers are not an object');
  return Object.freeze({ apps: table(raw['apps'] ?? {}, 'apps'), tools: table(raw['tools'] ?? {}, 'tools'), personal: paths(raw['personal'], 'personal') });
}

/** Where the marker file is looked for, first match wins. */
export function homeImportMarkersCandidates(env: Record<string, string | undefined> = process.env): string[] {
  return [env['AURA_HOME_IMPORT_MARKERS'], '/os/home-import/markers.json', '/workspace/os/home-import/markers.json']
    .filter((p): p is string => !!p);
}

/** A tool's own home hints as its definition names them (`~/…` or home-relative). */
export interface ToolHomeHints {
  state?: readonly string[];
  personal?: readonly string[];
}

/** The installation's own app hints, relative to the data root (the homes module owns the file). */
export const INSTALL_APP_MARKERS_FILE = 'aura/home-import/apps.json';

export interface HomeImportMarkerSources {
  /** The data root: its `INSTALL_APP_MARKERS_FILE` adds this installation's app hints (absent: none). */
  dataDir?: string;
  /**
   * Tool name → the hints its definition declares, one table per source (the capability registry, the infra tool
   * data). Required: the shipped file alone names no tool, so a caller without them would lose every tool's login
   * hint; a tool in two sources gets both.
   */
  tools: readonly Readonly<Record<string, ToolHomeHints>>[];
}

const homeRel = (p: string, at: string): string => {
  const rel = p.startsWith('~/') ? p.slice(2) : p;
  if (!REL.test(rel)) throw new HomeImportMarkersError(`${at}: ${JSON.stringify(p)} is not a home path`);
  return rel;
};

/**
 * The markers: the shipped generic file, the tool definitions' hints and the
 * installation's app hints. Throws `HomeImportMarkersError` when the shipped
 * file is missing or invalid, or the installation's file is invalid.
 */
export function loadHomeImportMarkers(env: Record<string, string | undefined>, sources: HomeImportMarkerSources): HomeImportMarkers {
  if (!Array.isArray(sources?.tools)) throw new HomeImportMarkersError('no tool definitions handed in: the import refuses rather than lose every tool\'s login hint');
  const file = homeImportMarkersCandidates(env).find((p) => existsSync(p));
  if (!file) throw new HomeImportMarkersError('no home import marker file (os/home-import/markers.json); the import refuses rather than copy unmarked logins');
  const read = (f: string): unknown => {
    try { return JSON.parse(readFileSync(f, 'utf-8')); }
    catch (err) { throw new HomeImportMarkersError(`${f}: ${(err as Error).message}`); }
  };
  const shipped = parseHomeImportMarkers(read(file));
  const apps: Record<string, string[]> = Object.fromEntries(Object.entries(shipped.apps).map(([k, v]) => [k, [...v]]));
  const tools: Record<string, string[]> = Object.fromEntries(Object.entries(shipped.tools).map(([k, v]) => [k, [...v]]));
  const personal = new Set(shipped.personal);
  const installFile = sources.dataDir ? join(sources.dataDir, INSTALL_APP_MARKERS_FILE) : null;
  if (installFile && existsSync(installFile)) {
    const raw = read(installFile);
    if (!isObj(raw)) throw new HomeImportMarkersError(`${installFile}: not an object`);
    for (const [appId, p] of Object.entries(table(raw['apps'] ?? {}, `${installFile} apps`))) apps[appId] = [...new Set([...(apps[appId] ?? []), ...p])];
  }
  for (const [tool, h] of sources.tools.flatMap((t): [string, ToolHomeHints][] => Object.entries(t))) {
    const state = (h.state ?? []).map((p) => homeRel(p, `tool ${tool} home.state`));
    if (state.length) tools[tool] = [...new Set([...(tools[tool] ?? []), ...state])];
    for (const p of h.personal ?? []) personal.add(homeRel(p, `tool ${tool} home.personal`));
  }
  return Object.freeze({ apps, tools, personal: [...personal].sort() });
}

/** Whether a home-relative path is (inside) a personal login. */
export function isPersonalHomePath(rel: string, markers: Pick<HomeImportMarkers, 'personal'>): boolean {
  return markers.personal.some((p) => rel === p || rel.startsWith(`${p}/`));
}
