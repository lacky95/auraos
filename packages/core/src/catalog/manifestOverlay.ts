/**
 * The settings overlay (Phase 6 stream O, level 1 of 5.5): the owner's grants on an app, kept
 * beside the installed tree instead of in it. One file per installed copy (a scope holds at most
 * one copy of an app) at `/data/aura/overlay/apps/<scope>/<appId>.json` (release/paths.ts `overlayApp`):
 *
 *   { v: 1,
 *     tools:       { add: [...], remove: [...] },
 *     services:    { <template>: { tools: { add: [...], remove: [...] } } },
 *     permissions: { add: [...], remove: [...] } }
 *
 * Ops, not a copy: a release (or a Nexus update) that changes the tracked manifest still merges
 * predictably, and the installed tree stays untouched (Track P's tree digest stays valid). It
 * carries grants only, never files (it is not the app overlays Q6/D68 removed).
 *
 * `AppRegistry` applies it whenever it loads a manifest, for every scope (one path).
 * `/api/admin/manifest-edit` writes it (`editManifestOverlay`) and nothing writes
 * `app.manifest.json` for a grant any more. `release/overlayMigration.ts` turns local edits of
 * tracked manifests into these ops once.
 *
 * Merge rule per list: the base list without `remove`, then `add` (in order, no duplicates).
 * A service template the base no longer declares is ignored (its ops wait for it). An overlay
 * that is present but invalid fails closed: the registry refuses that copy (like an invalid
 * manifest) rather than silently dropping a revoke.
 *
 * Grants end with their copy. A revoke ends only by the owner's decision: a grant, an approved setup, an install,
 * clone or scaffold dialog that listed the item (`landOverlay`, the one rule), or deleting the app with its data.
 *
 * Before 2026-12-29 there was one file per app id (`apps/<appId>.json`), read by every copy of it.
 * `settleIdOnlyOverlays` gives such a file to the copies it was for, once, before the registry
 * loads anything; one that is still there (invalid, or not writable) refuses every copy.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ScopeId } from '../scopes/types.js';
import { LEGACY_MANIFEST_PERMISSIONS } from '../types/manifest.js';

export const MANIFEST_OVERLAY_VERSION = 1;

export interface OverlayListOps { add: string[]; remove: string[] }
export interface ManifestOverlay {
  v: 1;
  tools?: OverlayListOps;
  services?: Record<string, { tools: OverlayListOps }>;
  permissions?: OverlayListOps;
}

/** One grant change, as `/api/admin/manifest-edit` names it. */
export type OverlayEdit =
  | { action: 'add-tool' | 'remove-tool'; tool: string }
  | { action: 'set-tools'; tools: string[] }
  | { action: 'add-permission' | 'remove-permission'; permission: string }
  | { action: 'add-service-tool' | 'remove-service-tool'; service: string; tool: string };

export class ManifestOverlayError extends Error {
  constructor(message: string) { super(message); this.name = 'ManifestOverlayError'; }
}

/**
 * A permission's current name. A renamed permission (`system.overlay` is `shell.flight`,
 * types/manifest.ts) is one permission under two spellings: every op below compares current
 * names, so a revoke of either spelling removes both, before and after the app renames it.
 */
export function canonicalPermissionName(p: string): string {
  return Object.hasOwn(LEGACY_MANIFEST_PERMISSIONS, p) ? LEGACY_MANIFEST_PERMISSIONS[p]! : p;
}

/** Permission ops by current name. A name that ends up both added and removed stays removed (fail closed). */
function canonicalPermissionOps(ops: OverlayListOps | undefined): OverlayListOps | undefined {
  if (!ops) return undefined;
  const remove = [...new Set(ops.remove.map(canonicalPermissionName))];
  const add = [...new Set(ops.add.map(canonicalPermissionName))].filter((p) => !remove.includes(p));
  return { add, remove };
}

const canonicalPermissions = (v: unknown): unknown =>
  (Array.isArray(v) ? [...new Set(v.map((p: unknown) => (typeof p === 'string' ? canonicalPermissionName(p) : p)))] : v);

const APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ITEM_MAX = 256;

/** The overlay file of one app in an overlay apps dir as it was before scopes (`settleIdOnlyOverlays`). */
export function idOnlyOverlayPath(overlayAppsDir: string, appId: string): string {
  if (!APP_ID_RE.test(appId) || appId.includes('..')) throw new ManifestOverlayError(`bad app id ${JSON.stringify(appId)}`);
  return join(overlayAppsDir, `${appId}.json`);
}

/** The overlay file of the copy of an app in one scope. */
export function manifestOverlayPath(overlayAppsDir: string, scope: ScopeId, appId: string): string {
  return idOnlyOverlayPath(join(overlayAppsDir, scope), appId);
}

function parseOps(v: unknown, where: string): OverlayListOps {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ManifestOverlayError(`${where} must be { add, remove }`);
  const o = v as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => k !== 'add' && k !== 'remove');
  if (extra.length) throw new ManifestOverlayError(`${where}: unknown field ${extra.join(', ')}`);
  const list = (x: unknown, k: string): string[] => {
    if (x === undefined) return [];
    if (!Array.isArray(x) || x.some((i) => typeof i !== 'string' || i.length === 0 || i.length > ITEM_MAX)) {
      throw new ManifestOverlayError(`${where}.${k} must be a list of names`);
    }
    return [...new Set(x as string[])];
  };
  const add = list(o['add'], 'add');
  const remove = list(o['remove'], 'remove');
  const both = add.filter((i) => remove.includes(i));
  if (both.length) throw new ManifestOverlayError(`${where}: ${both.join(', ')} is both added and removed`);
  return { add, remove };
}

/** Validate an overlay document (throws ManifestOverlayError). */
export function parseManifestOverlay(doc: unknown): ManifestOverlay {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new ManifestOverlayError('overlay must be an object');
  const o = doc as Record<string, unknown>;
  if (o['v'] !== MANIFEST_OVERLAY_VERSION) throw new ManifestOverlayError(`overlay version must be ${MANIFEST_OVERLAY_VERSION}`);
  const extra = Object.keys(o).filter((k) => !['v', 'tools', 'services', 'permissions'].includes(k));
  if (extra.length) throw new ManifestOverlayError(`unknown field ${extra.join(', ')}`);
  const out: ManifestOverlay = { v: 1 };
  if (o['tools'] !== undefined) out.tools = parseOps(o['tools'], 'tools');
  if (o['permissions'] !== undefined) out.permissions = parseOps(o['permissions'], 'permissions');
  if (o['services'] !== undefined) {
    const s = o['services'];
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new ManifestOverlayError('services must be a mapping');
    out.services = {};
    for (const [name, v] of Object.entries(s as Record<string, unknown>)) {
      if (!name || name.length > ITEM_MAX) throw new ManifestOverlayError('services: bad template name');
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some((k) => k !== 'tools')) {
        throw new ManifestOverlayError(`services.${name} must be { tools }`);
      }
      out.services[name] = { tools: parseOps((v as Record<string, unknown>)['tools'], `services.${name}.tools`) };
    }
  }
  return out;
}

/**
 * The overlay of the app's copy in `scope`, or null when it has none. Throws ManifestOverlayError on an
 * unreadable or invalid file, and while an id-only file of the app is not settled: whose it is, is unknown.
 */
export function readManifestOverlay(overlayAppsDir: string, scope: ScopeId, appId: string): ManifestOverlay | null {
  const old = idOnlyOverlayPath(overlayAppsDir, appId);
  if (readOverlayFile(old)) throw new ManifestOverlayError(`${old}: not settled yet (it names no scope); AuraOS settles it when it starts`);
  return readOverlayFile(manifestOverlayPath(overlayAppsDir, scope, appId));
}

function readOverlayFile(path: string): ManifestOverlay | null {
  if (!existsSync(path)) return null;
  let doc: unknown;
  try { doc = JSON.parse(readFileSync(path, 'utf-8')); }
  catch (err) { throw new ManifestOverlayError(`${path}: ${(err as Error).message}`); }
  try { return parseManifestOverlay(doc); }
  catch (err) { throw new ManifestOverlayError(`${path}: ${(err as Error).message}`); }
}

const isEmptyOps = (o: OverlayListOps | undefined): boolean => !o || (o.add.length === 0 && o.remove.length === 0);

/** Drop empty op lists and templates; null when nothing is left. */
export function normalizeManifestOverlay(o: ManifestOverlay): ManifestOverlay | null {
  const out: ManifestOverlay = { v: 1 };
  if (!isEmptyOps(o.tools)) out.tools = o.tools!;
  if (!isEmptyOps(o.permissions)) out.permissions = o.permissions!;
  const services = Object.entries(o.services ?? {}).filter(([, s]) => !isEmptyOps(s.tools));
  if (services.length) out.services = Object.fromEntries(services.sort(([a], [b]) => a.localeCompare(b)));
  return out.tools || out.permissions || out.services ? out : null;
}

/** Write (atomically) or, when empty, delete the overlay of the app's copy in `scope`. */
export function writeManifestOverlay(overlayAppsDir: string, scope: ScopeId, appId: string, overlay: ManifestOverlay): void {
  const path = manifestOverlayPath(overlayAppsDir, scope, appId);
  const doc = normalizeManifestOverlay(overlay);
  if (!doc) { rmSync(path, { force: true }); return; }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.aura-new-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o644 });
  renameSync(tmp, path);
}

function applyOps(base: unknown, ops: OverlayListOps | undefined): string[] | undefined {
  const list = Array.isArray(base) ? (base as unknown[]).filter((x): x is string => typeof x === 'string') : undefined;
  if (!ops) return list;
  const kept = (list ?? []).filter((x) => !ops.remove.includes(x));
  for (const a of ops.add) if (!kept.includes(a)) kept.push(a);
  // A list the base did not declare appears once the overlay holds an op for it.
  return list === undefined && ops.add.length === 0 && ops.remove.length === 0 ? undefined : kept;
}

/**
 * The manifest (raw JSON, before schema parsing) with the overlay applied. Returns a new object;
 * the input is not changed.
 */
export function applyManifestOverlay<T extends Record<string, unknown>>(manifest: T, overlay: ManifestOverlay | null): T {
  if (!overlay) return manifest;
  const out: Record<string, unknown> = { ...manifest };
  const tools = applyOps(manifest['tools'], overlay.tools);
  if (tools !== undefined) out['tools'] = tools;
  const perms = applyOps(overlay.permissions ? canonicalPermissions(manifest['permissions']) : manifest['permissions'], canonicalPermissionOps(overlay.permissions));
  if (perms !== undefined) out['permissions'] = perms;
  if (overlay.services && Array.isArray(manifest['services'])) {
    out['services'] = (manifest['services'] as unknown[]).map((s) => {
      if (!s || typeof s !== 'object') return s;
      const svc = s as Record<string, unknown>;
      const ops = overlay.services![String(svc['name'])]?.tools;
      if (!ops) return s;
      const t = applyOps(svc['tools'], ops);
      return t === undefined ? s : { ...svc, tools: t };
    });
  }
  return out as T;
}

/** One list's item made present (`want`) or absent, relative to the base. */
function setItem(ops: OverlayListOps, base: readonly string[], item: string, want: boolean): OverlayListOps {
  const add = ops.add.filter((x) => x !== item);
  const remove = ops.remove.filter((x) => x !== item);
  if (want && !base.includes(item)) add.push(item);
  if (!want && base.includes(item)) remove.push(item);
  return { add, remove };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Apply one grant change to an app's overlay, relative to its base manifest (the installed
 * `app.manifest.json`). `changed` compares the effective manifests before and after; an edit
 * that changes nothing returns the overlay as it was.
 *
 * `heldBeyondManifest` (D108): the permissions the app holds beyond its manifest, i.e. the
 * plain permissions a `ready` setup's approved profile adds. Removing one records a standing
 * revoke (`permissions.remove` naming an item the base does not declare): the registry's
 * manifest is unchanged by it, the setup engine counts it as unauthorized (`blocked`), and a
 * later add drops it again. Without it a revoke of such a permission would be a silent no-op.
 * `heldBeyondManifest.tools` (D15b): the same for the Aura CLI capabilities a profile adds
 * (`aura revoke caps`; `tools.remove` naming a tool the base does not declare).
 */
export function editManifestOverlay(
  overlay: ManifestOverlay | null, base: Record<string, unknown>, edit: OverlayEdit,
  heldBeyondManifest: { permissions?: readonly string[]; tools?: readonly string[] } = {},
): { overlay: ManifestOverlay; changed: boolean } {
  const cur: ManifestOverlay = overlay ?? { v: 1 };
  const before = applyManifestOverlay(base, cur);
  const next: ManifestOverlay = { ...cur };
  const empty: OverlayListOps = { add: [], remove: [] };

  switch (edit.action) {
    case 'add-tool':
    case 'remove-tool': {
      const want = edit.action === 'add-tool';
      const ops = cur.tools ?? empty;
      if (!want && !strings(before['tools']).includes(edit.tool)) {
        // D15b: a capability only the approved setup gives (not the manifest): a standing revoke.
        if (!(heldBeyondManifest.tools ?? []).includes(edit.tool) || ops.remove.includes(edit.tool)) {
          return { overlay: cur, changed: false };
        }
        next.tools = { add: ops.add.filter((x) => x !== edit.tool), remove: [...ops.remove, edit.tool] };
        break;
      }
      if (want && ops.remove.includes(edit.tool) && !strings(base['tools']).includes(edit.tool)) {
        // Granting it again drops the standing revoke; the setup approval counts again.
        next.tools = { add: ops.add, remove: ops.remove.filter((x) => x !== edit.tool) };
        break;
      }
      if (strings(before['tools']).includes(edit.tool) === want) return { overlay: cur, changed: false };
      next.tools = setItem(cur.tools ?? empty, strings(base['tools']), edit.tool, want);
      break;
    }
    case 'set-tools': {
      const eff = strings(before['tools']);
      const wanted = [...new Set(edit.tools)];
      if (sameSet(eff, wanted)) return { overlay: cur, changed: false };
      let ops = cur.tools ?? empty;
      for (const t of eff) if (!wanted.includes(t)) ops = setItem(ops, strings(base['tools']), t, false);
      for (const t of wanted) if (!eff.includes(t)) ops = setItem(ops, strings(base['tools']), t, true);
      next.tools = ops;
      break;
    }
    case 'add-permission':
    case 'remove-permission': {
      const want = edit.action === 'add-permission';
      const permission = canonicalPermissionName(edit.permission);
      const ops = canonicalPermissionOps(cur.permissions) ?? empty;
      const inBase = strings(canonicalPermissions(base['permissions']));
      const inEffect = strings(canonicalPermissions(before['permissions']));
      const held = (heldBeyondManifest.permissions ?? []).map(canonicalPermissionName);
      if (!want && !inEffect.includes(permission)) {
        // D108: a permission only the approved setup gives (not the manifest): a standing revoke.
        if (!held.includes(permission) || ops.remove.includes(permission)) {
          return { overlay: cur, changed: false };
        }
        next.permissions = { add: ops.add.filter((x) => x !== permission), remove: [...ops.remove, permission] };
        break;
      }
      if (want && ops.remove.includes(permission) && !inBase.includes(permission)) {
        // Granting it again drops the standing revoke; the setup approval counts again.
        next.permissions = { add: ops.add, remove: ops.remove.filter((x) => x !== permission) };
        break;
      }
      if (inEffect.includes(permission) === want) return { overlay: cur, changed: false };
      next.permissions = setItem(ops, inBase, permission, want);
      break;
    }
    case 'add-service-tool':
    case 'remove-service-tool': {
      const want = edit.action === 'add-service-tool';
      const find = (m: Record<string, unknown>) => (Array.isArray(m['services']) ? m['services'] as Array<Record<string, unknown>> : [])
        .find((s) => s?.['name'] === edit.service);
      const effSvc = find(before);
      if (!effSvc) throw new ManifestOverlayError(`no services[] template '${edit.service}'`);
      if (strings(effSvc['tools']).includes(edit.tool) === want) return { overlay: cur, changed: false };
      const baseSvc = find(base);
      const prev = cur.services?.[edit.service]?.tools ?? empty;
      let ops = setItem(prev, strings(baseSvc?.['tools']), edit.tool, want);
      // A template the base gives no `tools` keeps its own (empty) list once it had one: the
      // remove stays recorded, so its sidecars keep their own dir (runtime grants).
      if (!want && !Array.isArray(baseSvc?.['tools'])) ops = { ...ops, remove: [...ops.remove, edit.tool] };
      next.services = { ...(cur.services ?? {}), [edit.service]: { tools: ops } };
      break;
    }
  }
  return { overlay: normalizeManifestOverlay(next) ?? { v: 1 }, changed: true };
}

/** Merge two overlays' ops (the second wins per item). */
export function mergeManifestOverlays(a: ManifestOverlay | null, b: ManifestOverlay): ManifestOverlay {
  const merge = (x: OverlayListOps | undefined, y: OverlayListOps | undefined): OverlayListOps | undefined => {
    if (!y) return x;
    const add = [...(x?.add ?? []).filter((i) => !y.remove.includes(i)), ...y.add];
    const remove = [...(x?.remove ?? []).filter((i) => !y.add.includes(i)), ...y.remove];
    return { add: [...new Set(add)], remove: [...new Set(remove)] };
  };
  const out: ManifestOverlay = { v: 1 };
  const tools = merge(a?.tools, b.tools); if (tools) out.tools = tools;
  const perms = merge(a?.permissions, b.permissions); if (perms) out.permissions = perms;
  const names = new Set([...Object.keys(a?.services ?? {}), ...Object.keys(b.services ?? {})]);
  if (names.size) {
    out.services = {};
    for (const n of names) {
      const t = merge(a?.services?.[n]?.tools, b.services?.[n]?.tools);
      if (t) out.services[n] = { tools: t };
    }
  }
  return normalizeManifestOverlay(out) ?? { v: 1 };
}

/** The ops that turn the `base` manifest's grants into `local`'s (the one-shot migration). */
export function overlayFromDiff(base: Record<string, unknown>, local: Record<string, unknown>): ManifestOverlay | null {
  const diff = (b: unknown, l: unknown): OverlayListOps => {
    const bl = strings(b), ll = strings(l);
    return { add: ll.filter((x) => !bl.includes(x)), remove: bl.filter((x) => !ll.includes(x)) };
  };
  const out: ManifestOverlay = { v: 1, tools: diff(base['tools'], local['tools']), permissions: diff(base['permissions'], local['permissions']) };
  const bs = Array.isArray(base['services']) ? base['services'] as Array<Record<string, unknown>> : [];
  const ls = Array.isArray(local['services']) ? local['services'] as Array<Record<string, unknown>> : [];
  for (const l of ls) {
    const b = bs.find((s) => s?.['name'] === l?.['name']);
    if (!b) continue;
    const ops = diff(b['tools'], l['tools']);
    // A template that gained its own (possibly empty) list where the base had none.
    if (!Array.isArray(b['tools']) && Array.isArray(l['tools']) && ops.add.length === 0) continue;
    (out.services ??= {})[String(l['name'])] = { tools: ops };
  }
  return normalizeManifestOverlay(out);
}

/** The revokes of an overlay, without its grants. */
function revokesOf(o: ManifestOverlay): ManifestOverlay {
  const only = (ops: OverlayListOps | undefined): OverlayListOps => ({ add: [], remove: ops?.remove ?? [] });
  return {
    v: 1, tools: only(o.tools), permissions: only(o.permissions),
    services: Object.fromEntries(Object.entries(o.services ?? {}).map(([name, s]) => [name, { tools: only(s.tools) }])),
  };
}

/**
 * Give every id-only overlay file to the copies of its app, then delete it. The file does not say whose
 * grants it holds, so nothing may gain by it and no revoke may be lost:
 *   - one installed copy, without an overlay of its own: the file is that copy's, whole;
 *   - several copies: each gets the revokes, none gets the grants (the owner grants again);
 *   - no copy in sight: every scope gets the revokes;
 *   - a copy with its own overlay already (an older build ran in between): the revokes are added to it.
 * Safe to repeat after an interruption. An invalid file stays, as does one whose copies can't be told (a scope
 * directory that can't be read), and readManifestOverlay refuses for it.
 */
export function settleIdOnlyOverlays(
  overlayAppsDir: string, scopes: readonly OverlayScope[],
): void {
  if (!existsSync(overlayAppsDir)) return;
  for (const e of readdirSync(overlayAppsDir, { withFileTypes: true })) {
    if (e.isDirectory() || !e.name.endsWith('.json')) continue;
    const appId = e.name.slice(0, -'.json'.length);
    try {
      const path = idOnlyOverlayPath(overlayAppsDir, appId);
      const old = readOverlayFile(path);
      if (!old) continue;
      const copies = scopes.filter((s) => copyIn(s, appId)).map((s) => s.id);
      for (const scope of copies.length ? copies : scopes.map((s) => s.id)) {
        const own = readOverlayFile(manifestOverlayPath(overlayAppsDir, scope, appId));
        const next = copies.length === 1 && !own ? old : mergeManifestOverlays(own, revokesOf(old));
        writeManifestOverlay(overlayAppsDir, scope, appId, next);
      }
      rmSync(path, { force: true });
      console.log(`[overlay] ${appId}: its id-only overlay is settled (${copies.length === 1 ? `the ${copies[0]} copy's` : `revokes only, for ${copies.join(' and ') || 'every scope'}`})`);
    } catch (err) {
      console.error(`[overlay] ${appId}: its id-only overlay could not be settled, so the app is refused: ${(err as Error).message}`);
    }
  }
}

/** Where a scope keeps its apps (a ScopeDefinition). */
type OverlayScope = { id: ScopeId; appsDir: string };

/** Does the scope hold a copy of the app? Throws when its directory can't be read: out of sight is not gone. */
function copyIn(s: OverlayScope, appId: string): boolean {
  try {
    if (!readdirSync(s.appsDir).includes(appId)) return false;
    const dir = join(s.appsDir, appId);
    statSync(dir);   // a link to a place that is not there: out of sight too
    return statSync(join(dir, 'app.manifest.json'), { throwIfNoEntry: false }) !== undefined;
  } catch (err) {
    throw new ManifestOverlayError(`cannot tell whether the ${s.id} scope holds ${appId}, so its grants and revokes stay as they are: ${(err as Error).message}${
      existsSync(s.appsDir) ? '' : '. Restart AuraOS: it creates a missing scope directory again'}`);
  }
}

/**
 * The copy of the app in `scope` is deleted with its data, so its setup approval ends too: its overlay goes whole,
 * and no other copy's. An id-only file the boot could not settle refuses every copy, so it goes with the last one.
 */
export function dropManifestOverlay(overlayAppsDir: string, scopes: readonly OverlayScope[], scope: ScopeId, appId: string): void {
  rmSync(manifestOverlayPath(overlayAppsDir, scope, appId), { force: true });
  const old = idOnlyOverlayPath(overlayAppsDir, appId);
  if (existsSync(old) && !scopes.some((s) => s.id !== scope && copyIn(s, appId))) rmSync(old, { force: true });
}

/**
 * The copy in `scope` goes but its installation may go on (an uninstall that keeps the data, an overwrite): the
 * grants end, the revokes stay until the next copy lands (`landOverlay`). An invalid overlay stays, and throws.
 */
export function endOverlayGrants(overlayAppsDir: string, scope: ScopeId, appId: string): void {
  const own = readOverlayFile(manifestOverlayPath(overlayAppsDir, scope, appId));
  if (own) writeManifestOverlay(overlayAppsDir, scope, appId, revokesOf(own));
}

/**
 * The one rule for a new copy that lands in `scope` where none is (install, clone, scaffold), right before its files
 * do: no grant of an earlier copy is its own, and a revoke ends only when `manifest` declares the item, because
 * then the owner saw it in the dialog and approved it. Every other revoke stays: the installation and its approved
 * setup may go on, and the revoke may be all that holds back what a setup profile adds. Sidecar tools are not in the
 * install dialog, so their revokes stay too. With a copy in place (an update) nothing happens. An invalid overlay
 * stays and refuses the app. Throws when the scope can't be read: the copy must not land then.
 */
export function landOverlay(
  overlayAppsDir: string, scopes: readonly OverlayScope[], scope: ScopeId,
  manifest: { id: string; tools?: readonly string[]; permissions?: readonly string[] },
): void {
  let own: ManifestOverlay | null;
  try { own = readOverlayFile(manifestOverlayPath(overlayAppsDir, scope, manifest.id)); }
  catch { return; }
  const target = scopes.find((s) => s.id === scope);
  if (!own || !target || copyIn(target, manifest.id)) return;
  const left = revokesOf(own);
  const tools = manifest.tools ?? [];
  const permissions = (manifest.permissions ?? []).map(canonicalPermissionName);
  writeManifestOverlay(overlayAppsDir, scope, manifest.id, {
    ...left,
    tools: { add: [], remove: left.tools!.remove.filter((t) => !tools.includes(t)) },
    permissions: { add: [], remove: left.permissions!.remove.filter((p) => !permissions.includes(canonicalPermissionName(p))) },
  });
}
