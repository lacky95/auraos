/**
 * A remote provider's catalog (ADR 0052 of the native host; wire feature
 * `catalog`, protocol.ts): the apps a runtime provider offers, projected
 * into ordinary app manifests for the existing AppRegistry (provided
 * manifests; no second registry). Provider-neutral and pure.
 *
 * Provider entries are UNTRUSTED. Only this whitelist reaches a manifest:
 *
 *   id            must lie in the provider's enrolled namespace (`<ns>.…`)
 *   name          1..64
 *   description   ≤ 256
 *   category      the manifest's category enum
 *   icon          an icon image (types/iconImage.ts: PNG data URL only)
 *   entry         the opaque runtime entry reference (`runtimeEntry`)
 *   activityMode  'multi' | 'none'
 *   intentFilters action / category / dataMime / dataScheme; priority is
 *                 forced to -1 (a provided app never outranks an installed one)
 *   hostAccount   {reason}: a declaration only; approval stays the owner's (ADR 0078)
 *
 * The kernel sets everything else: `sandbox` = the provider's own runtime
 * id, no permissions, no tools, no execution (root), no services, hosts,
 * interfaces, mounts or ports. An entry with any other key is refused (not
 * trimmed), so a provider learns early that it sent something unsupported.
 */
import { isIconImage } from '../../types/iconImage.js';

const ENTRY_KEYS = new Set(['id', 'name', 'description', 'category', 'icon', 'entry', 'activityMode', 'intentFilters', 'hostAccount']);
const FILTER_KEYS = new Set(['action', 'category', 'dataMime', 'dataScheme']);
const CATEGORIES = new Set(['system', 'productivity', 'media', 'communication', 'utility', 'game', 'developer']);
const APP_ID = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
const ENTRY_REF = /^[A-Za-z0-9][A-Za-z0-9._@+:,=~/-]{0,199}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MIME = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+*-]+$/;
const SCHEME = /^[a-z][a-z0-9+.-]{0,31}$/;

/** How long a disconnected provider's entries stay in the catalog (unavailable) before they are withdrawn. */
export const CATALOG_GRACE_MS = 15 * 60_000;

export interface CatalogIntentFilter { action: string; category: string[]; dataMime: string[]; dataScheme: string[] }

/** One validated provider entry. */
export interface RemoteCatalogEntry {
  id: string;
  name: string;
  description?: string;
  category?: string;
  icon?: string;
  entry: string;
  activityMode?: 'multi' | 'none';
  intentFilters?: CatalogIntentFilter[];
  hostAccount?: { reason: string };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && v.trim().length >= min && v.length <= max;

function strings(v: unknown, re: RegExp, max: number, what: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) throw new Error(`${what}: at most ${max} strings`);
  return v.map((x) => {
    if (typeof x !== 'string' || x.length > 127 || !re.test(x)) throw new Error(`${what}: invalid value`);
    return x;
  });
}

/** A provider entry validated against the whitelist, or the reason it is refused. Never throws. */
export function parseCatalogEntry(v: unknown, namespace: string): { entry: RemoteCatalogEntry } | { error: string } {
  try {
    if (!isObj(v)) return { error: 'not an object' };
    const extra = Object.keys(v).filter((k) => !ENTRY_KEYS.has(k));
    if (extra.length) return { error: `unsupported field(s) ${extra.slice(0, 5).join(', ')}` };
    const { id, name, description, category, icon, entry, activityMode, intentFilters, hostAccount } = v;
    if (typeof id !== 'string' || id.length > 128 || !APP_ID.test(id)) return { error: 'id is not an app id' };
    if (!id.startsWith(`${namespace}.`)) return { error: `id ${id} is outside the provider's namespace ${namespace}.*` };
    if (!text(name, 1, 64)) return { error: `${id}: name must be 1-64 characters` };
    if (description !== undefined && !text(description, 0, 256)) return { error: `${id}: description must be at most 256 characters` };
    if (category !== undefined && (typeof category !== 'string' || !CATEGORIES.has(category))) return { error: `${id}: unknown category` };
    if (icon !== undefined && !isIconImage(icon)) return { error: `${id}: icon must be a PNG data URL (at most 48 KiB, each side at most 256 px)` };
    if (typeof entry !== 'string' || !ENTRY_REF.test(entry)) return { error: `${id}: entry must be an opaque reference of 1-200 characters` };
    if (activityMode !== undefined && activityMode !== 'multi' && activityMode !== 'none') return { error: `${id}: activityMode must be multi or none` };
    let filters: CatalogIntentFilter[] | undefined;
    if (intentFilters !== undefined) {
      if (!Array.isArray(intentFilters) || intentFilters.length > 8) return { error: `${id}: at most 8 intentFilters` };
      filters = intentFilters.map((f) => {
        if (!isObj(f) || Object.keys(f).some((k) => !FILTER_KEYS.has(k))) throw new Error('intentFilters: only action, category, dataMime, dataScheme');
        if (typeof f['action'] !== 'string' || !TOKEN.test(f['action'])) throw new Error('intentFilters: invalid action');
        return {
          action: f['action'],
          category: strings(f['category'], TOKEN, 16, 'intentFilters.category'),
          dataMime: strings(f['dataMime'], MIME, 64, 'intentFilters.dataMime'),
          dataScheme: strings(f['dataScheme'], SCHEME, 16, 'intentFilters.dataScheme'),
        };
      });
    }
    let host: { reason: string } | undefined;
    if (hostAccount !== undefined) {
      if (!isObj(hostAccount) || Object.keys(hostAccount).some((k) => k !== 'reason') || !text(hostAccount['reason'], 1, 300)) {
        return { error: `${id}: hostAccount must be {reason} (1-300 characters)` };
      }
      host = { reason: (hostAccount['reason'] as string).trim() };
    }
    return {
      entry: {
        id, name: name.trim(), entry,
        ...(typeof description === 'string' && description.trim() ? { description: description.trim() } : {}),
        ...(typeof category === 'string' ? { category } : {}),
        ...(typeof icon === 'string' ? { icon } : {}),
        ...(activityMode ? { activityMode: activityMode as 'multi' | 'none' } : {}),
        ...(filters ? { intentFilters: filters } : {}),
        ...(host ? { hostAccount: host } : {}),
      },
    };
  } catch (err) {
    const id = isObj(v) && typeof v['id'] === 'string' ? `${v['id']}: ` : '';
    return { error: `${id}${(err as Error).message}` };
  }
}

/**
 * The raw app manifest of one validated entry on runtime `runtime` (parsed
 * by the AppRegistry like any manifest). Everything outside the whitelist is
 * fixed here: the provider can't name another runtime, ask for a permission
 * or a privileged execution, or declare services and interfaces.
 */
export function projectCatalogEntry(e: RemoteCatalogEntry, runtime: string): Record<string, unknown> {
  return {
    id: e.id,
    name: e.name,
    version: '0.0.0',
    ...(e.description ? { description: e.description } : {}),
    category: e.category ?? 'utility',
    ...(e.icon ? { iconImage: e.icon } : {}),
    runtimeEntry: e.entry,
    sandbox: runtime,
    runtime: 'raw',
    componentType: 'activity',
    activityMode: e.activityMode ?? 'multi',
    instanceMode: 'single',
    defaultLaunch: 'new-activity',
    permissions: [],
    tools: [],
    intentFilters: (e.intentFilters ?? []).map((f) => ({ ...f, priority: -1 })),
    ...(e.hostAccount ? { hostAccount: { reason: e.hostAccount.reason } } : {}),
  };
}

/**
 * A whole snapshot: the valid entries projected, and why the others were
 * refused. Duplicate ids keep the first entry (never merged).
 */
export function projectCatalog(entries: readonly unknown[], runtime: string, namespace: string): { manifests: Record<string, unknown>[]; refused: string[] } {
  const manifests: Record<string, unknown>[] = [];
  const refused: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const r = parseCatalogEntry(raw, namespace);
    if ('error' in r) { refused.push(r.error); continue; }
    if (seen.has(r.entry.id)) { refused.push(`${r.entry.id}: duplicate id`); continue; }
    seen.add(r.entry.id);
    manifests.push(projectCatalogEntry(r.entry, runtime));
  }
  return { manifests, refused };
}
