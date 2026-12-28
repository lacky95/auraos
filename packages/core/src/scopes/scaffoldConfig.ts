/**
 * What a new app is made from (Decision A, owner 2026-12-23): the inputs of the
 * one app scaffold that `aura dev new` and the launcher's "New app" wizard share.
 * The files themselves are rendered by scaffold.ts; this file is a leaf (no
 * runtime imports, no node built-ins), so a browser client can take the same
 * rules from the `@aura/core/scaffold-config` subpath and the two can't drift.
 *
 * validateScaffoldConfig checks the shape of a request only. Facts of the
 * running system (the id is free in every scope, the runtime is enabled, the
 * tools are installed) are the server's to check (shell /api/admin/scaffold).
 */
import type { ScopeId } from './types.js';

/** The three app shapes the scaffold offers; each maps to a set of manifest fields (renderScaffoldManifest). */
export const SCAFFOLD_SHAPES = ['activity', 'activity-bg', 'service'] as const;
export type ScaffoldShape = typeof SCAFFOLD_SHAPES[number];

export const SCAFFOLD_INSTANCE_MODES = ['single', 'multi'] as const;
export const SCAFFOLD_SOURCE_MODES = ['closed', 'open'] as const;
/** The scopes a new app may be created in. `system` is the AuraOS repo's own, never a scaffold target. */
export const SCAFFOLD_SCOPES = ['user', 'global'] as const;

/** Reverse-domain app id: the same pattern as the manifest schema's `id`. */
export const SCAFFOLD_APP_ID_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
/** A runtime id (`aura runtime ls`); whether it is enabled is checked by the server. */
export const SCAFFOLD_RUNTIME_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
/** A capability name: the same pattern as capabilities/definition.ts CAPABILITY_NAME_RE (a test pins it). */
export const SCAFFOLD_TOOL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SCAFFOLD_NAME_MAX = 64;
export const SCAFFOLD_DESCRIPTION_MAX = 500;
export const SCAFFOLD_TOOLS_MAX = 64;

export interface ScaffoldConfig {
  appId:        string;
  name:         string;
  /** The launch glyph, 1 to 3 characters. */
  icon?:        string;
  description?: string;
  shape:        ScaffoldShape;
  instanceMode: 'single' | 'multi';
  /**
   * The runtime the manifest names; absent: none is written and the app
   * follows the Runtime Settings default (Phase 5 R, Q18).
   */
  sandbox?:     string;
  tools:        string[];
  /**
   * Where the app lives. Decides whether package.json keeps `workspace:*`
   * (system) or moves `@aura/*` into `auraDependencies` (user, global), and
   * whether the AuraOS `.npmrc` is written.
   */
  scope:        ScopeId;
  /** What an installed copy starts as (manifest `source.defaultMode`). Default `closed`. */
  sourceMode?:  'closed' | 'open';
}

/** The fields a scaffold config may name; `field` of a refusal is one of these. */
export type ScaffoldConfigField = 'appId' | 'scope' | 'name' | 'icon' | 'description' | 'shape' | 'instanceMode' | 'sandbox' | 'tools' | 'sourceMode';

export interface ScaffoldConfigRefusal {
  ok: false;
  /** `invalid-app-id`, `invalid-scope` or `invalid-config`. */
  error: 'invalid-app-id' | 'invalid-scope' | 'invalid-config';
  message: string;
  /** The offending field; absent when the input as a whole is wrong (not an object, an unknown key). */
  field?: ScaffoldConfigField;
}

export type ScaffoldConfigResult = { ok: true; config: ScaffoldConfig } | ScaffoldConfigRefusal;

const KEYS: readonly ScaffoldConfigField[] = ['appId', 'scope', 'name', 'icon', 'description', 'shape', 'instanceMode', 'sandbox', 'tools', 'sourceMode'];
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Characters as a person counts them (grapheme clusters), so one emoji is one character. */
export function scaffoldIconLength(icon: string): number {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: 'grapheme' }) => { segment(s: string): Iterable<unknown> } }).Segmenter;
  if (Seg) return [...new Seg(undefined, { granularity: 'grapheme' }).segment(icon)].length;
  return [...icon].length;
}

/**
 * Check a scaffold request (`{appId, scope, name, icon?, description?, shape,
 * instanceMode, sandbox?, tools, sourceMode?}`) and return it as a typed
 * config, or the first refusal with the field it is about. `scope` defaults
 * to `user`, `tools` to none; the name is trimmed; an empty icon, description
 * or sandbox counts as absent.
 */
export function validateScaffoldConfig(input: unknown): ScaffoldConfigResult {
  const bad = (field: ScaffoldConfigField | undefined, message: string, error: ScaffoldConfigRefusal['error'] = 'invalid-config'): ScaffoldConfigRefusal =>
    ({ ok: false, error, message, ...(field ? { field } : {}) });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return bad(undefined, 'The scaffold config must be a JSON object.');
  const o = input as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !(KEYS as readonly string[]).includes(k));
  if (unknown.length) return bad(undefined, `Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.slice(0, 5).join(', ')}. Expected: ${KEYS.join(', ')}.`);

  const appId = o['appId'];
  if (typeof appId !== 'string' || !SCAFFOLD_APP_ID_RE.test(appId)) {
    return bad('appId', `The app id must be reverse-domain notation, like com.example.notes (got ${JSON.stringify(appId ?? null)}).`, 'invalid-app-id');
  }
  const scope = o['scope'] ?? 'user';
  if (scope === 'system') return bad('scope', 'The system scope is the AuraOS repo\'s own: a new app goes into the user or the global scope.', 'invalid-scope');
  if (typeof scope !== 'string' || !(SCAFFOLD_SCOPES as readonly string[]).includes(scope)) {
    return bad('scope', `Unknown scope ${JSON.stringify(scope)}. Expected one of: ${SCAFFOLD_SCOPES.join(', ')}.`, 'invalid-scope');
  }

  const name = typeof o['name'] === 'string' ? o['name'].trim() : '';
  if (!name) return bad('name', 'The app needs a display name.');
  if (name.length > SCAFFOLD_NAME_MAX) return bad('name', `The display name is at most ${SCAFFOLD_NAME_MAX} characters.`);
  if (CONTROL.test(name)) return bad('name', 'The display name may not contain control characters.');

  const icon = o['icon'];
  if (icon !== undefined && typeof icon !== 'string') return bad('icon', 'The icon must be text, 1 to 3 characters.');
  if (typeof icon === 'string' && icon !== '') {
    if (CONTROL.test(icon) || icon.trim() !== icon) return bad('icon', 'The icon may not contain spaces at its ends or control characters.');
    const n = scaffoldIconLength(icon);
    if (n < 1 || n > 3) return bad('icon', `The icon is 1 to 3 characters (got ${n}).`);
  }

  const description = o['description'];
  if (description !== undefined && typeof description !== 'string') return bad('description', 'The description must be text.');
  if (typeof description === 'string' && description.length > SCAFFOLD_DESCRIPTION_MAX) {
    return bad('description', `The description is at most ${SCAFFOLD_DESCRIPTION_MAX} characters.`);
  }

  const shape = o['shape'];
  if (typeof shape !== 'string' || !(SCAFFOLD_SHAPES as readonly string[]).includes(shape)) {
    return bad('shape', `The shape is one of: ${SCAFFOLD_SHAPES.join(', ')}.`);
  }
  const instanceMode = o['instanceMode'];
  if (typeof instanceMode !== 'string' || !(SCAFFOLD_INSTANCE_MODES as readonly string[]).includes(instanceMode)) {
    return bad('instanceMode', `The instance mode is one of: ${SCAFFOLD_INSTANCE_MODES.join(', ')}.`);
  }

  const sandbox = o['sandbox'];
  if (sandbox !== undefined && typeof sandbox !== 'string') return bad('sandbox', 'The runtime must be a runtime id, like container or proot.');
  if (typeof sandbox === 'string' && sandbox !== '' && !SCAFFOLD_RUNTIME_ID_RE.test(sandbox)) {
    return bad('sandbox', `${JSON.stringify(sandbox)} is not a runtime id (aura runtime ls), like container or proot.`);
  }

  const tools = o['tools'] ?? [];
  if (!Array.isArray(tools)) return bad('tools', 'The tools are a list of capability names.');
  if (tools.length > SCAFFOLD_TOOLS_MAX) return bad('tools', `At most ${SCAFFOLD_TOOLS_MAX} tools.`);
  for (const t of tools) {
    if (typeof t !== 'string' || !SCAFFOLD_TOOL_RE.test(t)) {
      return bad('tools', `${JSON.stringify(t)} is not a capability name (aura cap ls).`);
    }
  }

  const sourceMode = o['sourceMode'];
  if (sourceMode !== undefined && (typeof sourceMode !== 'string' || !(SCAFFOLD_SOURCE_MODES as readonly string[]).includes(sourceMode))) {
    return bad('sourceMode', `The source mode is one of: ${SCAFFOLD_SOURCE_MODES.join(', ')}.`);
  }

  return {
    ok: true,
    config: {
      appId,
      name,
      ...(typeof icon === 'string' && icon !== '' ? { icon } : {}),
      ...(typeof description === 'string' && description !== '' ? { description } : {}),
      shape: shape as ScaffoldShape,
      instanceMode: instanceMode as 'single' | 'multi',
      ...(typeof sandbox === 'string' && sandbox !== '' ? { sandbox } : {}),
      tools: [...tools] as string[],
      scope: scope as ScopeId,
      ...(sourceMode !== undefined ? { sourceMode: sourceMode as 'closed' | 'open' } : {}),
    },
  };
}
