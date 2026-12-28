/**
 * The `config` and `check` forms of POST /api/admin/scaffold (Decision A,
 * owner 2026-12-23): the launcher's "New app" wizard sends what the new app
 * should be, and the server renders the files with core's generator, the same
 * one `aura dev new` uses (core scopes/scaffold.ts). The rendered files then
 * take the route's one path: refused files, modes, write, git, registration,
 * install. The `files` form stays for older CLIs.
 *
 *   { appId, scope?, config: { name, icon?, description?, shape, instanceMode,
 *     sandbox?, tools, sourceMode? }, check?: true, force? }
 *
 * Shape rules are core's (validateScaffoldConfig). This file adds the facts of
 * the running system: the scope exists and is mutable, the id is free in every
 * scope, the runtime is enabled, the tools are installed. `check: true` stops
 * there and writes nothing.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as core from '@aura/core';
import type { ScaffoldConfig, ScaffoldConfigField, ScaffoldConfigResult, ScaffoldPayloadFile } from '@aura/core';
import { liveCapabilityDeps, resolveRegistry } from './capabilities.ts';

export interface ScaffoldConfigDeps {
  validate(input: unknown): ScaffoldConfigResult;
  buildFiles(cfg: ScaffoldConfig): ScaffoldPayloadFile[];
  /** The scopes and whether each may be written. */
  scopes(): Array<{ id: string; appsDir: string; immutable: boolean }>;
  /** True when an app with this id is registered (in any scope). */
  isRegistered(appId: string): boolean;
  /** The runtimes with their enabled state; null when they can't be read (the start then decides, Q17). */
  runtimes(): Promise<Array<{ id: string; enabled: boolean }> | null>;
  /** The tools an app can be granted; null when that can't be read (not checked then). */
  installedTools(): Promise<Set<string> | null>;
}

export interface ScaffoldConfigRefused {
  ok: false;
  status: 400 | 409 | 500;
  error: string;
  message: string;
  field?: ScaffoldConfigField;
}

export type ScaffoldConfigOutcome =
  | { ok: true; config: ScaffoldConfig; files?: ScaffoldPayloadFile[] }
  | ScaffoldConfigRefused;

const REQUEST_KEYS = new Set(['appId', 'scope', 'config', 'check', 'force', 'summary', 'plan']);

/**
 * Check a config-form request and, unless it is a check, render its files.
 * `force` (an owner-approved overwrite, as in the files form) skips only the
 * "already installed" refusal; the route's own overwrite rules still apply.
 */
export async function resolveScaffoldConfig(body: Record<string, unknown>, deps: ScaffoldConfigDeps): Promise<ScaffoldConfigOutcome> {
  const refuse = (status: ScaffoldConfigRefused['status'], error: string, message: string, field?: ScaffoldConfigField): ScaffoldConfigRefused =>
    ({ ok: false, status, error, message, ...(field ? { field } : {}) });

  const extra = Object.keys(body).filter((k) => !REQUEST_KEYS.has(k));
  if (extra.length) return refuse(400, 'invalid-request', `Unknown field${extra.length > 1 ? 's' : ''}: ${extra.join(', ')}. A config request is {appId, scope, config, check?}.`);
  if (body['check'] !== undefined && typeof body['check'] !== 'boolean') return refuse(400, 'invalid-request', '`check` must be true or false.');
  if (body['force'] !== undefined && typeof body['force'] !== 'boolean') return refuse(400, 'invalid-request', '`force` must be true or false.');
  const config = body['config'];
  if (!config || typeof config !== 'object' || Array.isArray(config)) return refuse(400, 'invalid-config', '`config` must be an object.');
  for (const k of ['appId', 'scope'] as const) {
    if (k in (config as object)) return refuse(400, 'invalid-config', `\`${k}\` is part of the request, not of \`config\`.`, k);
  }

  const v = deps.validate({ ...(config as Record<string, unknown>), appId: body['appId'], ...(body['scope'] !== undefined ? { scope: body['scope'] } : {}) });
  if (!v.ok) return refuse(400, v.error, v.message, v.field);
  const cfg = v.config;
  const check = body['check'] === true;
  const force = body['force'] === true && !check;

  const scope = deps.scopes().find((s) => s.id === cfg.scope);
  if (!scope) return refuse(400, 'invalid-scope', `The ${cfg.scope} scope is not available on this system.`, 'scope');
  if (scope.immutable) return refuse(400, 'invalid-scope', `The ${cfg.scope} scope is read-only.`, 'scope');

  if (!force) {
    const where = deps.scopes().find((s) => existsSync(join(s.appsDir, cfg.appId)));
    if (deps.isRegistered(cfg.appId) || where) {
      return refuse(409, 'exists', `${cfg.appId} is already installed${where ? ` (${where.id} scope)` : ''}. Choose another app id.`, 'appId');
    }
  }

  if (cfg.sandbox) {
    const runtimes = await deps.runtimes();
    if (runtimes) {
      const rt = runtimes.find((r) => r.id === cfg.sandbox);
      if (!rt) return refuse(400, 'runtime-unavailable', `There is no runtime ${cfg.sandbox} (aura runtime ls). Leave it out to follow the default.`, 'sandbox');
      if (!rt.enabled) return refuse(400, 'runtime-unavailable', `The ${cfg.sandbox} runtime is not enabled (Settings, Runtimes). Leave it out to follow the default.`, 'sandbox');
    }
  }

  if (cfg.tools.length) {
    const installed = await deps.installedTools();
    if (installed) {
      const missing = cfg.tools.filter((t) => !installed.has(t));
      if (missing.length) {
        return refuse(400, 'tool-not-installed', `Not installed: ${missing.join(', ')}. Install ${missing.length > 1 ? 'them' : 'it'} first (aura cap install) or leave ${missing.length > 1 ? 'them' : 'it'} out.`, 'tools');
      }
    }
  }

  if (check) return { ok: true, config: cfg };
  let files: ScaffoldPayloadFile[];
  try { files = deps.buildFiles(cfg); }
  catch (err) { return refuse(500, 'template-missing', (err as Error).message); }
  return { ok: true, config: cfg, files };
}

/** The live system: core's rules and generator, the AppManager's scopes, runtimes and the toolchain. */
export function liveScaffoldConfigDeps(): ScaffoldConfigDeps {
  const mgr = () => core.getAppManager();
  return {
    validate: (input) => core.validateScaffoldConfig(input),
    buildFiles: (cfg) => core.buildScaffoldFiles(cfg),
    scopes: () => mgr().getScopeDefinitions(),
    isRegistered: (appId) => mgr().getManifest(appId) !== undefined,
    runtimes: async () => {
      try {
        const m = mgr();
        const { record } = await m.runtimeSettings.read();
        return m.runtimes.list().map((r) => ({ id: r.descriptor.id, enabled: m.runtimes.isEnabled(r.descriptor.id, record) }));
      } catch { return null; }
    },
    installedTools: async () => {
      // What `aura dev new` offers as installed: the toolchain mirror instances
      // are provisioned from (without helper binaries), plus the capability
      // state; any source that can't be read is left out, none at all skips the check.
      const names = new Set<string>();
      let known = false;
      try {
        const bin = core.toolchainMirrorBin(mgr().getDataDir());
        const helpers = core.sidecarNames(core.readSidecarMap(bin));
        for (const n of core.listToolchainBinaries(bin)) if (!helpers.has(n)) names.add(n);
        known = true;
      } catch { /* the mirror is unreadable: rely on the capability state */ }
      try {
        const deps = liveCapabilityDeps();
        for (const [n, s] of Object.entries(deps.installer.loadState().capabilities)) if (s.installed) names.add(n);
        for (const [n, c] of Object.entries(await resolveRegistry(deps))) if (c.definition.source === 'builtin') names.add(n);
        known = true;
      } catch { /* the capability state is unreadable */ }
      return known && names.size > 0 ? names : null;
    },
  };
}
