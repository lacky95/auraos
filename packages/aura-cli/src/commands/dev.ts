import type { Command } from 'commander';
import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, statSync, chmodSync, realpathSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { AppManifestSchema, safeParse3, AURA_CONTRACT, AURA_NPMRC, initRepo, needsNpmrc, newOriginId, portPackageJsonForScope, portToolsForScope, requirementsOf, type AppManifest, type RuntimeRequirements } from '@aura/core';
import { color, error, fail, info, ok, warn } from '../lib/format.js';
import { CONTRACT_DOCS_HINT, DOCS_HINT, lintAppSources, lintContract, issueText, lintManifestKeys, lintReleaseBuild, lintSetup, lintSystemIdentity, lintTrackedRuntimeData, type Finding } from '../lib/apphost-lint.js';
import { promptText, promptChoice, promptConfirm, promptMultiSelect, PromptCancelled, BACK, type MultiSelectMode } from '../lib/prompts.js';
import { fetchCapabilities, loadState } from '../lib/registry.js';
import { api } from '../lib/client.js';
import { inSandbox } from '../lib/identity.js';
import {
  ALL_SCOPES, PKG_RE, SELECTABLE_SCOPES, defaultIconFor, scopeAppsDir, stdoutDivider,
  type ScopeId, type SelectableScope,
} from '../lib/appid.js';
import { registerDevClone } from './dev-clone.js';
import { apiOrBody, registerDevSource } from './dev-source.js';
import { registerDevPatch } from './dev-patch.js';
import { registerDevRestart } from './systemMode.js';

const TEMPLATE_DIR = (() => {
  if (process.env['AURA_TEMPLATE_DIR']) return process.env['AURA_TEMPLATE_DIR'];
  const candidates = [
    '/workspace/packages/aura-cli/src/templates/app',
    resolve(__dirname, '../templates/app'),
    resolve(__dirname, '../src/templates/app'),
  ];
  return candidates.find((c) => existsSync(c)) ?? candidates[0]!;
})();

const APPS_DIR = process.env['AURA_APPS_DIR'] ?? '/workspace/apps';

/**
 * Every `app.manifest.json` across ALL scopes, for `--all` sweeps. Higher-
 * priority scopes shadow lower ones by appId (user > global > system), so an
 * app overridden in the user scope is validated/cleaned once, at its winning
 * location — matching what the running OS actually loads.
 */
function allManifestPaths(): string[] {
  const byId = new Map<string, string>();
  for (const dir of ALL_SCOPES.map(scopeAppsDir)) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const m = join(dir, entry, 'app.manifest.json');
      if (existsSync(m)) byId.set(entry, m); // later (higher-priority) dirs win
    }
  }
  return [...byId.values()];
}

/**
 * The scope a manifest file lies in, by its location (the app dir's parent against each scope's apps
 * dir, symlinks resolved). Anything outside every scope dir is treated as an ordinary app (`user`):
 * only the system apps dir is the shipped system tree (D117 R4, `systemIdentity`).
 */
function manifestScopeOf(manifestPath: string): string {
  const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
  const parent = real(dirname(dirname(manifestPath)));
  return ALL_SCOPES.find((s) => real(scopeAppsDir(s)) === parent) ?? 'user';
}

/** Resolve an app's source dir across all scopes (highest priority wins). */
function resolveAppDir(appId: string): string | null {
  let found: string | null = null;
  for (const dir of ALL_SCOPES.map(scopeAppsDir)) {
    const d = join(dir, appId);
    if (existsSync(join(d, 'app.manifest.json')) || existsSync(join(d, 'package.json'))) found = d;
  }
  return found;
}

function renderTemplate(
  srcDir: string,
  destDir: string,
  vars: Record<string, string>,
  skip: Set<string> = new Set(),
): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    if (skip.has(entry)) continue;
    const src = join(srcDir, entry);
    const dest = join(destDir, entry);
    const st = statSync(src);
    if (st.isDirectory()) {
      renderTemplate(src, dest, vars, skip);
    } else {
      let body = readFileSync(src, 'utf-8');
      for (const [k, v] of Object.entries(vars)) body = body.replaceAll(`{{${k}}}`, v);
      writeFileSync(dest, body);
      if (entry.endsWith('.sh')) chmodSync(dest, 0o755);
    }
  }
}

/** Three "shape" presets the wizard offers. Maps to manifest field combos. */
type ComponentShape = 'activity' | 'activity-bg' | 'service';

export interface ScaffoldConfig {
  appId:        string;
  name:         string;
  icon?:        string;
  description?: string;
  shape:        ComponentShape;
  instanceMode: 'single' | 'multi';
  /**
   * The runtime the manifest names; absent: none is written and the app
   * follows the Runtime Settings default (Phase 5 R, Q18).
   */
  sandbox?:     string;
  tools:        string[];
  /** Where the app lives on disk. Default `user`. Determines:
   *    • destination directory (scope.appsDir/<id>)
   *    • whether the template package.json uses workspace:* (system) or
   *      versioned `@aura/*` deps (user/global)
   *    • whether a `.npmrc` pointing at the local registry is emitted
   *    • whether pnpm install runs after scaffold (skipped for non-system) */
  scope:        ScopeId;
  /** What an installed copy starts as (manifest `source.defaultMode`). Default `closed`. */
  sourceMode?:  'closed' | 'open';
}

/**
 * Generate a clean app manifest from a config: emits only fields that DIFFER
 * from the schema defaults, so the resulting manifest matches the
 * `aura dev clean-manifest` output (no churn diff for the user). Shape preset
 * decides componentType + backgroundService + autoStart in one place.
 */
/** The enabled runtimes and the default from the shell (`GET /api/admin/runtimes`), or null without it. */
async function enabledRuntimes(): Promise<{ default: string; runtimes: Array<{ id: string; title: string; description: string }> } | null> {
  try {
    const s = await api.get<{ default: string; runtimes: Array<{ id: string; title: string; description: string; enabled: boolean }> }>('/api/admin/runtimes');
    return { default: s.default, runtimes: s.runtimes.filter((r) => r.enabled) };
  } catch {
    return null;
  }
}

export function manifestFromConfig(cfg: ScaffoldConfig): Record<string, unknown> {
  const m: Record<string, unknown> = {
    id:          cfg.appId,
    // A new, independent app: its own logical identity across registries and
    // versions (see core AppIdentity). Updates and publishes keep it.
    originId:    newOriginId(),
    name:        cfg.name,
    version:     '0.1.0',
    // The app contract it is built for (D48); `aura dev validate` checks it.
    auraContract: AURA_CONTRACT,
    description: cfg.description ?? 'Scaffolded by `aura dev new`.',
  };
  if (cfg.icon) m['icon'] = cfg.icon;

  // Shape preset → component-type knobs. Each preset is the smallest set of
  // fields that captures intent; everything else inherits from the schema.
  if (cfg.shape === 'service') {
    m['componentType']   = 'service';
    // Services are headless by contract; autoStart is the typical companion
    // (Console is the in-repo example). Always single-instance.
    m['autoStart']       = true;
    // Zod refuses service + activityMode!='none', so we MUST NOT emit
    // activityMode here (the schema default 'none' already enforces it).
  } else {
    // Both 'activity' and 'activity-bg' are activity-component apps. We omit
    // componentType (schema default 'activity') to keep manifests minimal.
    m['instanceMode'] = cfg.instanceMode;
    m['activityMode'] = 'multi';
    if (cfg.instanceMode === 'multi') m['defaultLaunch'] = 'new-activity';
    if (cfg.shape === 'activity-bg') m['backgroundService'] = true;
  }

  // A runtime only when one was chosen: otherwise the app follows the
  // Runtime Settings default (`aura runtime default`, container unless the
  // owner changed it), and a later default change applies to it too.
  if (cfg.sandbox) m['sandbox'] = cfg.sandbox;

  // User/global-scope apps NEED `aura` + `oras` available at runtime so the
  // synth entrypoint's `aura sdk install` call can resolve @aura/* from the
  // local OCI registry. System-scope apps don't (their @aura/* is already
  // in /workspace/node_modules via pnpm workspace symlinks). `dev clone`
  // applies the same union server-side, hence the shared helper.
  const merged = portToolsForScope(cfg.tools, cfg.scope);
  if (merged.length > 0) m['tools'] = merged;

  // Written out even at its default: whoever publishes the app decides
  // whether installed copies are read-only (closed, changed only through
  // patches) or open for direct development (Track P, AGENTS.md).
  m['source'] = { defaultMode: cfg.sourceMode ?? 'closed' };

  return m;
}

/**
 * Run the interactive wizard. Step-array architecture: each step reads &
 * writes the partial-config draft, and either returns a value (advance) or
 * BACK (rewind). Esc / left-arrow at any prompt → previous step; Esc at the
 * first step → cancel the wizard. Re-running a previous step pre-fills the
 * default from the draft so the user only edits what they want to change.
 */
async function runWizard(seed: { appId?: string; force?: boolean }): Promise<ScaffoldConfig | null> {
  stdoutDivider();
  console.log(`  ${color.bold('aura')} · scaffold a new app   ${color.dim('— esc/← to go back, ^C to cancel')}`);
  stdoutDivider();

  // Draft holds whatever the user has filled in so far. We never look up by
  // step index — each step pulls only the keys it cares about, and writes
  // its result back. That way reordering steps is a one-line change.
  const draft: Partial<ScaffoldConfig> = {};
  if (seed.appId) draft.appId = seed.appId;

  type StepResult = 'advance' | 'back' | 'cancel';
  const steps: Array<{ id: string; run: () => Promise<StepResult> }> = [
    {
      id: 'appId',
      run: async () => {
        const v = await promptText('Package name (reverse-domain)', {
          default: draft.appId,
          allowBack: true,
          validate: (s) => {
            if (!PKG_RE.test(s)) return `Invalid: ${s}. Use reverse-domain like com.example.app.`;
            // Existence is checked at the confirm step, once the target scope
            // (and therefore the destination directory) has been chosen.
            return null;
          },
        });
        if (v === BACK) return 'cancel'; // first step → back == cancel
        draft.appId = v;
        return 'advance';
      },
    },
    {
      id: 'name',
      run: async () => {
        const shortName   = draft.appId!.split('.').pop() ?? draft.appId!;
        const titled      = shortName.replace(/(^|-)([a-z])/g, (_, sep, ch) => (sep ? ' ' : '') + ch.toUpperCase());
        const v = await promptText('Display name', {
          default: draft.name ?? titled,
          allowBack: true,
          validate: (s) => s.length >= 1 ? null : 'Required.',
        });
        if (v === BACK) return 'back';
        draft.name = v;
        return 'advance';
      },
    },
    {
      id: 'icon',
      run: async () => {
        const v = await promptText('Launch icon (1–3 chars)', {
          default: draft.icon ?? defaultIconFor(draft.name!),
          allowBack: true,
          validate: (s) => s.length >= 1 && s.length <= 3 ? null : 'Must be 1–3 characters.',
        });
        if (v === BACK) return 'back';
        draft.icon = v;
        return 'advance';
      },
    },
    {
      id: 'description',
      run: async () => {
        const v = await promptText('Short description', {
          default: draft.description ?? 'Scaffolded by `aura dev new`.',
          allowBack: true,
        });
        if (v === BACK) return 'back';
        draft.description = v;
        return 'advance';
      },
    },
    {
      id: 'shape',
      run: async () => {
        const opts = [
          { value: 'activity'    as ComponentShape, label: 'Activity',              desc: 'Has a UI. Backend dies when the last window closes.' },
          { value: 'activity-bg' as ComponentShape, label: 'Activity (background)', desc: 'Has a UI. Backend survives last-window close (like Terminal).' },
          { value: 'service'     as ComponentShape, label: 'Service',               desc: 'Headless. No UI, autoStarts at OS init (like Console).' },
        ];
        const startIdx = Math.max(0, opts.findIndex((o) => o.value === draft.shape));
        const v = await promptChoice<ComponentShape>('Component shape', opts, startIdx, { allowBack: true });
        if (v === BACK) return 'back';
        draft.shape = v;
        return 'advance';
      },
    },
    {
      id: 'instanceMode',
      run: async () => {
        // Services are always single-instance — skip this step entirely when
        // shape=service (advance silently so back/forward still works).
        if (draft.shape === 'service') { draft.instanceMode = 'single'; return 'advance'; }
        const opts = [
          { value: 'single' as const, label: 'Single', desc: 'One backend process; activities are tabs on it.' },
          { value: 'multi'  as const, label: 'Multi',  desc: 'Each launch can spawn its own backend (defaultLaunch: new-activity).' },
        ];
        const startIdx = Math.max(0, opts.findIndex((o) => o.value === draft.instanceMode));
        const v = await promptChoice<'single' | 'multi'>('Instance mode', opts, startIdx, { allowBack: true });
        if (v === BACK) return 'back';
        draft.instanceMode = v;
        return 'advance';
      },
    },
    {
      id: 'sandbox',
      run: async () => {
        // The runtimes come from the shell (the enabled ones, ARI §9.11), not
        // a hard-coded pair. The first choice writes no `sandbox`: the app
        // follows the default. Without the shell, only that choice is offered.
        const listed = await enabledRuntimes();
        const def = listed?.default;
        const opts: Array<{ value: string; label: string; desc: string }> = [
          { value: '', label: `Default${def ? ` (${def})` : ''}`, desc: 'Follow the Runtime Settings default (aura runtime default). Recommended.' },
          ...(listed?.runtimes ?? []).map((r) => ({ value: r.id, label: r.title, desc: r.description })),
        ];
        const startIdx = Math.max(0, opts.findIndex((o) => o.value === (draft.sandbox ?? '')));
        const v = await promptChoice<string>('Runtime', opts, startIdx, { allowBack: true });
        if (v === BACK) return 'back';
        if (v) draft.sandbox = v; else delete draft.sandbox;
        return 'advance';
      },
    },
    {
      id: 'scope',
      run: async () => {
        // Only user/global are offered — `system` is reserved for the in-repo
        // OS apps and is never a scaffold target (see SELECTABLE_SCOPES).
        const opts = [
          { value: 'user'   as SelectableScope, label: 'User',   desc: 'Private to you. Lives in your user data dir. The usual choice.' },
          { value: 'global' as SelectableScope, label: 'Global', desc: 'Shared across every user on this machine.' },
        ];
        const startIdx = Math.max(0, opts.findIndex((o) => o.value === draft.scope));
        const v = await promptChoice<SelectableScope>('Scope', opts, startIdx, { allowBack: true });
        if (v === BACK) return 'back';
        draft.scope = v;
        return 'advance';
      },
    },
    {
      id: 'tools',
      run: async () => {
        const v = await pickTools(draft.tools);
        if (v === BACK) return 'back';
        draft.tools = v;
        return 'advance';
      },
    },
    {
      id: 'confirm',
      run: async () => {
        const cfg = draft as ScaffoldConfig;
        const dest = join(scopeAppsDir(cfg.scope), cfg.appId);
        stdoutDivider();
        console.log(`  ${color.bold('Summary')}`);
        stdoutDivider();
        const summary = manifestFromConfig(cfg);
        for (const [k, val] of Object.entries(summary)) {
          console.log(`  ${color.dim(k.padEnd(18))} ${color.green(JSON.stringify(val))}`);
        }
        console.log(`  ${color.dim('scope'.padEnd(18))} ${color.green(cfg.scope)}`);
        console.log(`  ${color.dim('dest'.padEnd(18))} ${color.green(dest)}`);
        stdoutDivider();
        if (existsSync(dest) && !seed.force) {
          warn(`${dest} already exists — creating will overwrite it.`);
        }
        const proceed = await promptConfirm('Create?', true, { allowBack: true });
        if (proceed === BACK) return 'back';
        return proceed ? 'advance' : 'cancel';
      },
    },
  ];

  try {
    let i = 0;
    while (i < steps.length) {
      const r = await steps[i]!.run();
      if (r === 'cancel') return null;
      if (r === 'back') {
        // Walk past skipped-by-shape steps. instanceMode auto-advances when
        // shape=service; back from sandbox must hop OVER it to land on shape.
        do { i = Math.max(0, i - 1); }
        while (i > 0 && draft.shape === 'service' && steps[i]!.id === 'instanceMode');
        continue;
      }
      i++;
    }
    // The scope step already set this; `??=` is just a safety net for an
    // unexpected empty draft. `user` is the default — `system` is never an
    // option (it's reserved for the in-repo OS apps; see SELECTABLE_SCOPES).
    draft.scope ??= 'user';
    return draft as ScaffoldConfig;
  } catch (err) {
    if (err instanceof PromptCancelled) return null;
    throw err;
  }
}

/**
 * Interactive tool picker for the wizard. Two modes the user can flip with
 * `m` or Tab:
 *   • "enable only"      — installed caps + always-on builtins. Quickest path.
 *   • "install + enable" — every registry entry. Failed installs are warned,
 *                          not fatal — the manifest still gets the tool name
 *                          and the user can re-run `aura cap install <name>`
 *                          later. The shell is the install executor; if it's
 *                          unreachable we skip install entirely and just write
 *                          the names into tools[] (later launch will install).
 *
 * Returns the final list of cap names that should land in the manifest's
 * `tools[]`. Empty list is allowed — the schema default is [].
 */
async function pickTools(prior?: string[]): Promise<string[] | typeof BACK> {
  const reg = { capabilities: await fetchCapabilities() };

  // Prefer the shell's view of installed state; fall back to local file. Also
  // pull /os/toolchain/bin via inspect-tools so we can surface system binaries
  // (bash, git, docker, …) that aren't formally in the cap registry. The user
  // wants those checkable too — manifest tools[] is an allowlist, not a
  // registry-only set.
  let installedNames: Set<string>;
  let storeEntries: string[] = [];
  try {
    const [capRes, toolsRes] = await Promise.all([
      api.get<{ state: { capabilities: Record<string, { installed: boolean }> } }>('/api/admin/cap'),
      api.get<{ storeEntries: string[] }>('/api/admin/inspect-tools'),
    ]);
    installedNames = new Set(
      Object.entries(capRes.state.capabilities).filter(([, s]) => s.installed).map(([n]) => n),
    );
    storeEntries = toolsRes.storeEntries ?? [];
  } catch {
    const state = loadState();
    installedNames = new Set(
      Object.entries(state.capabilities).filter(([, s]) => s.installed).map(([n]) => n),
    );
  }
  // Anything physically present in /os/toolchain/bin counts as installed —
  // the wildcard provisioner will bind it regardless of registry membership.
  for (const name of storeEntries) installedNames.add(name);
  for (const [name, entry] of Object.entries(reg.capabilities)) {
    if (entry.source === 'builtin') installedNames.add(name);
  }

  // Mode A "enable only": union of registry-known caps AND system binaries.
  // Mode B "install + enable": every registry entry (installed + not).
  const enableOnly = new Map<string, { label: string; desc: string; tag: string }>();
  for (const name of storeEntries) {
    const entry = reg.capabilities[name];
    enableOnly.set(name, {
      label: name,
      desc:  entry?.description ?? 'system binary in /os/toolchain/bin',
      tag:   color.green('installed'),
    });
  }
  for (const [name, entry] of Object.entries(reg.capabilities)) {
    if (!installedNames.has(name)) continue;
    if (enableOnly.has(name)) continue;
    enableOnly.set(name, {
      label: name,
      desc:  entry.description ?? '',
      tag:   color.green('installed'),
    });
  }

  const sortedNames = (names: Iterable<string>) =>
    Array.from(names).sort((a, b) => a.localeCompare(b));

  // If the user already picked tools and is re-entering this step (via
  // back/forward), honour those picks. Otherwise seed with bash + git as a
  // sensible default starter set — every container/proot scaffold tends to
  // want shell + version control on day one.
  const priorSet = prior && prior.length > 0
    ? new Set(prior)
    : new Set<string>(['bash', 'git']);

  const toOption = (name: string, label: string, desc: string, tag: string) => ({
    value: name,
    label,
    desc,
    tag,
    initiallyChecked: priorSet.has(name),
  });

  const enableOnlyOptions = sortedNames(enableOnly.keys()).map((n) => {
    const o = enableOnly.get(n)!;
    return toOption(n, o.label, o.desc, o.tag);
  });
  const installEnableOptions = sortedNames(Object.keys(reg.capabilities)).map((n) => {
    const e = reg.capabilities[n]!;
    return toOption(
      n,
      n,
      e.description ?? '',
      installedNames.has(n) ? color.green('installed') : color.yellow(e.source),
    );
  });

  const modes: MultiSelectMode<string>[] = [
    { label: 'enable only',      options: enableOnlyOptions     },
    { label: 'install + enable', options: installEnableOptions },
  ];

  const raw = await promptMultiSelect('Tools', modes, /* initialMode */ 0, { allowBack: true });
  if (raw === BACK) return BACK;
  const result = raw;

  // Mode A = enable only → nothing to install, just return names.
  if (result.modeIdx === 0) return result.selected;

  // Mode B = install + enable → trigger an install for everything selected
  // that ISN'T already installed. Failures are warned but not fatal: the
  // tool still goes into tools[] (so a later `aura cap install` can retry).
  const toInstall = result.selected.filter((n) => !installedNames.has(n));
  if (toInstall.length === 0) return result.selected;

  info(`installing ${toInstall.length} cap${toInstall.length === 1 ? '' : 's'}…`);
  for (const name of toInstall) {
    if (!reg.capabilities[name]) { warn(`${name}: not in registry, skipping install`); continue; }
    try {
      // The shell resolves the definition from its registry (SF-2); the owner approves.
      const res = await api.post<{ ok: boolean; symlink?: string; version?: string | null; error?: string }>(
        '/api/admin/cap',
        { action: 'install', name },
      );
      if (!res?.ok) {
        warn(`${name}: install failed (${res?.error ?? 'unknown'}). Will land in manifest anyway — retry later with \`aura cap install ${name}\`.`);
        continue;
      }
      ok(`installed ${name}${res.version ? ` (${res.version})` : ''}`);
    } catch (err) {
      warn(`${name}: install error (${(err as Error).message}). Will land in manifest anyway — retry later with \`aura cap install ${name}\`.`);
    }
  }
  return result.selected;
}

interface PayloadFile {
  relPath: string;
  content: string;
  mode?: number;
}

/**
 * Render the template + manifest into a flat list of files. Used by both the
 * shell-side scaffold POST and the local-write fallback so the two paths
 * stay byte-identical.
 */
function buildScaffoldFiles(cfg: ScaffoldConfig): PayloadFile[] {
  if (!existsSync(TEMPLATE_DIR)) fail(`Scaffold template missing: ${TEMPLATE_DIR}`);
  // Pull the live @aura/app-sdk version from the monorepo so user/global
  // scopes pin to whatever's published in the local OCI registry. Used
  // when post-processing package.json below.
  const sdkVersion = readSdkVersion();
  const vars: Record<string, string> = {
    APP_ID:        cfg.appId,
    APP_NAME:      cfg.name,
    APP_SHORT:     cfg.appId.split('.').pop() ?? cfg.appId,
    // Legacy placeholders the template manifest used to consume — kept for
    // any non-manifest files that might still reference them in the future.
    INSTANCE_MODE: cfg.instanceMode,
    ACTIVITY_MODE: cfg.shape === 'service' ? 'none' : 'multi',
    TOOLS_JSON:    JSON.stringify(cfg.tools),
  };
  const files: PayloadFile[] = [];
  // `service`-shape apps don't have activities, so omit the activity
  // lifecycle handlers — they'd be dead files in the scaffold. Other
  // shapes (default + activity-bg) keep activityMode='multi' and need
  // both handlers so `aura run` doesn't 404 on the OS-side
  // `onActivityCreate` POST.
  const includeActivityFiles = cfg.shape !== 'service';
  const walk = (srcDir: string, relPrefix: string): void => {
    for (const entry of readdirSync(srcDir)) {
      // Skip the template's placeholder manifest — we render the manifest
      // programmatically below to honor the shape preset cleanly.
      if (entry === 'app.manifest.json' && relPrefix === '') continue;
      const src = join(srcDir, entry);
      const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
      // Conditionally skip activity-lifecycle files for service shapes.
      if (!includeActivityFiles && (
        rel === 'src/pages/api/lifecycle/onActivityCreate.ts' ||
        rel === 'src/pages/api/lifecycle/onSaveState.ts' ||
        rel.startsWith('src/pages/api/lifecycle/onActivityDestroy/')
      )) continue;
      const st = statSync(src);
      if (st.isDirectory()) { walk(src, rel); continue; }
      let body = readFileSync(src, 'utf-8');
      for (const [k, v] of Object.entries(vars)) body = body.replaceAll(`{{${k}}}`, v);
      files.push({
        relPath: rel,
        content: body,
        ...(entry.endsWith('.sh') ? { mode: 0o755 } : {}),
      });
    }
  };
  walk(TEMPLATE_DIR, '');
  files.push({
    relPath: 'app.manifest.json',
    content: JSON.stringify(manifestFromConfig(cfg), null, 2) + '\n',
  });
  // Post-process package.json: insert the @aura/app-sdk dep in the right
  // shape per scope. The template ships ONLY astro + @astrojs/node so the
  // shape difference lives in code (not three template variants).
  //   • system → "@aura/app-sdk": "workspace:*" in `dependencies`, picked
  //     up by the workspace pnpm install. npm/pnpm both understand
  //     workspace:* in the monorepo.
  //   • user/global → moved to a custom `auraDependencies` field that
  //     npm/pnpm silently ignore. `aura sdk install` reads it (run from
  //     the synth entrypoint on first boot) and pulls from the local OCI
  //     registry. This split lets `npm install` succeed for astro/normal
  //     deps without choking on the @aura/* spec that doesn't resolve to
  //     a real npm registry.
  const pkgIdx = files.findIndex((f) => f.relPath === 'package.json');
  if (pkgIdx >= 0) {
    const pkg = JSON.parse(files[pkgIdx]!.content) as Record<string, unknown>;
    // Always declare the dep in workspace form first, then let the shared
    // portability helper decide whether it stays there (system) or moves to
    // `auraDependencies` (user/global). Same helper `dev clone` runs
    // server-side, so both commands can never drift apart.
    pkg['dependencies'] = { '@aura/app-sdk': 'workspace:*', ...(pkg['dependencies'] as object) };
    portPackageJsonForScope(pkg, cfg.scope, sdkVersion);
    files[pkgIdx] = { ...files[pkgIdx]!, content: JSON.stringify(pkg, null, 2) + '\n' };
  }
  // User/global-scope apps live outside the pnpm workspace. Drop a `.npmrc`
  // documenting where the local OCI registry lives — primarily for IDE/
  // Tooling hints and the future day Zot grows native npm-protocol support.
  // Actual install for these scopes happens via `aura sdk install` invoked
  // from the sandbox's synth entrypoint (reads auraDependencies above).
  if (needsNpmrc(cfg.scope)) {
    files.push({ relPath: '.npmrc', content: AURA_NPMRC });
  }
  return files;
}

/** Read the published @aura/app-sdk version from the monorepo. Used to
 *  pin user/global-scope apps' deps to whatever the local registry has. */
function readSdkVersion(): string {
  try {
    // APPS_DIR points at AURA_APPS_DIR (= /workspace/apps inside the shell,
    // or .../apps on the host). packages/ is its sibling.
    const root = resolve(APPS_DIR, '..');
    const pkg = JSON.parse(readFileSync(join(root, 'packages/app-sdk/package.json'), 'utf-8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.1';
  } catch {
    return '0.0.1';
  }
}

/** Local-write fallback used when the shell isn't reachable. */
function writeFilesLocal(cfg: ScaffoldConfig, files: PayloadFile[]): string {
  const dest = join(scopeAppsDir(cfg.scope), cfg.appId);
  mkdirSync(dest, { recursive: true });
  for (const f of files) {
    const target = join(dest, f.relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.content);
    if (f.mode) chmodSync(target, f.mode);
  }
  return dest;
}

/**
 * Common scaffold path. Tries the shell endpoint first — required for
 * container-sandbox callers (Terminal app), whose sliced `/workspace/apps`
 * bind means a local write would land in the container's overlay rather
 * than on the host where AppManager can see it. Falls back to a local
 * write only when the shell is unreachable (e.g. host-shell usage with
 * AuraOS not running).
 */
async function scaffoldFromConfig(cfg: ScaffoldConfig): Promise<void> {
  const files = buildScaffoldFiles(cfg);

  let dest: string;
  let viaShell = false;
  let installed = false;
  let installError: string | undefined;
  let gitCommit: string | null = null;
  let gitError: string | undefined;
  try {
    const res = await api.post<{
      ok: boolean; dest?: string; error?: string; message?: string; installed?: boolean; installError?: string;
      git?: { commit: string | null; error?: string }; warnings?: string[];
    }>(
      '/api/admin/scaffold',
      { appId: cfg.appId, force: true, files, scope: cfg.scope },
    );
    if (!res?.ok) fail(`scaffold failed via shell: ${res?.error ?? 'unknown'} ${res?.message ?? ''}`.trim());
    dest    = res.dest!;
    viaShell = true;
    installed = res.installed === true;
    installError = res.installError;
    gitCommit = res.git?.commit ?? null;
    gitError = res.git ? res.git.error : 'the shell did not report a git step (older shell)';
    for (const w of res.warnings ?? []) warn(w);
  } catch (err) {
    // Shell isn't running (or we hit a network error). Fall back to a local
    // write — useful for `aura dev new` on the host with no aura-os up.
    // If we're inside a sliced-bind sandbox, the write will succeed in our
    // overlay but the host AppManager won't see it; warn the caller.
    const msg = (err as Error).message;
    // In a sandbox a local write lands in the sandbox's own volume, where AppManager never sees it.
    if (inSandbox()) fail(`scaffold via the shell failed: ${msg.split('\n')[0]}`);
    warn(`shell scaffold unreachable (${msg.split('\n')[0]}); writing locally instead.`);
    const localDest = join(scopeAppsDir(cfg.scope), cfg.appId);
    if (existsSync(localDest)) {
      fail(`${localDest} already exists.`);
    }
    dest = writeFilesLocal(cfg, files);
    try { gitCommit = initRepo(dest, `Scaffold ${cfg.appId} (aura dev new)`); }
    catch (e) { gitError = (e as Error).message; }
    // Only system-scope apps live in the pnpm workspace and need a workspace
    // install to get their @aura/* + astro symlinks. user/global apps live
    // outside the workspace globs; their deps resolve at app-start time via
    // `aura sdk install` (the synth entrypoint hooks it in), so there's
    // nothing to install here. NB: system isn't reachable from the CLI, so in
    // practice this branch always skips — kept for completeness.
    if (cfg.scope === 'system') {
      const result = runPnpmInstallAt(dirname(dest));
      installed = result.ok;
      installError = result.error;
    } else {
      installed = true;
    }
  }

  ok(`scaffolded ${color.bold(cfg.appId)} at ${dest}${viaShell ? color.dim(' (via shell)') : ''}`);
  if (gitCommit) info(`git: ${color.dim(`main @ ${gitCommit.slice(0, 12)} (initial commit)`)}`);
  else if (gitError) warn(`git: ${gitError.split('\n')[0]} — run \`git init -b main\` and commit in the app dir yourself.`);
  if (cfg.scope === 'system') {
    if (installed) {
      info(`pnpm install: ${color.dim('ok')}`);
    } else {
      warn(`pnpm install did not complete (${installError ? installError.split('\n')[0] : 'unknown'}). Run \`pnpm install\` in the workspace root before launching.`);
    }
  } else if (viaShell) {
    // The shell's /api/admin/scaffold installs user/global deps into the app
    // dir (pnpm install + aura sdk install) so the first launch is health-ready.
    if (installed) {
      info(`deps installed: ${color.dim('astro + @aura/* ok')}`);
    } else {
      warn(`dep install did not complete (${installError ? installError.split('\n')[0] : 'unknown'}). It will be retried on first launch (may exceed the health window; re-run \`aura run <appId>\` if so).`);
    }
  } else {
    // Local-write fallback (shell unreachable): deps resolve on first launch.
    info(`@aura/* deps resolve on first launch via ${color.dim('aura sdk install')}.`);
  }
  info(`Run \`aura run ${cfg.appId}\` to launch it. Agents: read its AGENTS.md first.`);
  info(`Publish it with its history: ${color.cyan(`aura dev publish --repo <url>`)} (in the app dir).`);
}

/**
 * Wrapper around `pnpm install` for the local-write fallback. `appsDir`
 * is the path to the apps/ directory; the workspace root is its parent.
 * Returns ok=true on success, ok=false + error on failure (we never
 * throw — a failed install shouldn't roll the whole scaffold back).
 */
function runPnpmInstallAt(appsDir: string): { ok: boolean; error?: string } {
  const workspaceRoot = join(appsDir, '..');
  const r = spawnSync('pnpm', ['install', '--prefer-offline'], {
    cwd: workspaceRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf-8',
    timeout: 120_000,
  });
  if (r.status === 0) return { ok: true };
  return { ok: false, error: (r.stderr ?? r.error?.message ?? 'pnpm install failed').slice(0, 400) };
}

export function registerDev(program: Command): void {
  const dev = program.command('dev').description('Developer tools: scaffold apps, validate manifests, run an app standalone.');

  dev
    .command('new [appId]')
    .option('--name <name>',           'Display name')
    .option('--icon <chars>',          'Launch glyph (1–3 chars)')
    .option('--description <text>',    'Short description')
    .option('--shape <preset>',        'activity | activity-bg | service')
    .option('--instance-mode <mode>',  'single | multi', 'single')
    .option('--sandbox <runtime>',     'A runtime id (aura runtime ls). Default: none written, the app follows the Runtime Settings default')
    .option('--tools <list>',          'Comma-separated capabilities to declare', '')
    .option('--scope <id>',            'user | global — where to install (default: user). system is reserved and cannot be targeted.', 'user')
    .option('--source-mode <mode>',    'closed | open — what installed copies start as (manifest source.defaultMode)', 'closed')
    .option('--force',                 'Overwrite if target directory exists')
    .option('--non-interactive',       'Never prompt; require flags + appId')
    .description('Scaffold a new AuraOS app. Interactive wizard if no appId is given (or pass flags to script it).')
    .action(async (
      appId: string | undefined,
      opts: {
        name?: string; icon?: string; description?: string;
        shape?: ComponentShape; instanceMode: 'single' | 'multi';
        sandbox?: string; tools: string; scope: ScopeId;
        sourceMode: 'closed' | 'open';
        force?: boolean;
        nonInteractive?: boolean;
      },
    ) => {
      // Interactive wizard: no positional appId AND a TTY is present (and the
      // user didn't explicitly opt out via --non-interactive). Otherwise fall
      // through to the flag-based path so CI/scripts keep working unchanged.
      const wantInteractive = !opts.nonInteractive && process.stdin.isTTY && process.stdout.isTTY;
      if (wantInteractive && !appId) {
        const cfg = await runWizard({ ...(opts.force ? { force: true } : {}) });
        if (!cfg) { info('cancelled'); return; }
        await scaffoldFromConfig({ ...cfg, sourceMode: opts.sourceMode });
        return;
      }

      // Flag-based path (CI / scripted use).
      if (!appId) fail('No appId given. Run interactively or pass `aura dev new <appId>`.');
      if (!PKG_RE.test(appId)) fail(`Invalid app ID: ${appId}. Use reverse-domain notation like com.example.app.`);

      // Validate the enum flags up front so a typo fails fast with a clear
      // message instead of producing a manifest that only blows up later at
      // `aura dev validate` / schema load. The interactive wizard constrains
      // these to valid choices; the flag path has to enforce it itself. `shape`
      // is optional (defaults to 'activity'); `instance-mode`/`sandbox` always
      // carry an option default but are still validated in case of an explicit
      // bad value.
      const enumGuard = <T extends string>(flag: string, value: string | undefined, allowed: readonly T[]): void => {
        if (value !== undefined && !allowed.includes(value as T)) {
          fail(`Invalid ${flag}: '${value}'. Expected one of: ${allowed.join(' | ')}.`);
        }
      };
      enumGuard('--shape',          opts.shape,        ['activity', 'activity-bg', 'service'] as const);
      enumGuard('--instance-mode',  opts.instanceMode, ['single', 'multi'] as const);
      // A runtime id is checked when the app starts (Q17: an unknown one is a clear error there).
      if (opts.sandbox !== undefined && !/^[a-z][a-z0-9-]{1,31}$/.test(opts.sandbox)) {
        fail(`Invalid --sandbox: '${opts.sandbox}'. A runtime id (aura runtime ls), e.g. container or proot.`);
      }
      enumGuard('--source-mode',    opts.sourceMode,   ['closed', 'open'] as const);
      // `system` is reserved for the immutable in-repo OS scope and must never
      // be a scaffold target — surface a dedicated message before the generic
      // enum guard so the reason is obvious.
      if ((opts.scope as string) === 'system') {
        fail('system scope is reserved for in-repo OS apps and cannot be created with `aura dev new`. Use --scope user (the default) or --scope global.');
      }
      enumGuard('--scope',          opts.scope,        SELECTABLE_SCOPES);

      // On the host the scope dir is real: refuse an existing app unless --force. In a sandbox `/data`
      // is the sandbox's own volume, so the shell decides (overwriting asks the owner).
      const dest = join(scopeAppsDir(opts.scope), appId);
      if (!inSandbox() && existsSync(dest) && !opts.force) fail(`${dest} already exists. Pass --force to overwrite.`);

      const cfg: ScaffoldConfig = {
        appId,
        name:         opts.name ?? (appId.split('.').pop() ?? appId),
        ...(opts.icon        ? { icon:        opts.icon }        : {}),
        ...(opts.description ? { description: opts.description } : {}),
        shape:        opts.shape ?? 'activity',
        instanceMode: opts.instanceMode,
        ...(opts.sandbox ? { sandbox: opts.sandbox } : {}),
        tools:        opts.tools.split(',').map((t) => t.trim()).filter(Boolean),
        scope:        opts.scope,
        sourceMode:   opts.sourceMode,
      };
      await scaffoldFromConfig(cfg);
    });

  // `dev clone` lives in its own module — same command group, but a full
  // command + wizard of its own (see commands/dev-clone.ts).
  registerDevClone(dev);

  dev
    .command('validate [path]')
    .option('--all', 'Validate every app across all scopes (system/global/user)')
    .option('--no-source', 'Only check the manifest, not the app\'s source files')
    .description('Validate one or all app manifests against the AuraOS schema, and check the app against the App Host contract and the Aura app contract.')
    .addHelpText('after', `
Besides the schema, the App Host checks (warnings unless noted) report with file:line:
  - removed or unknown manifest keys (e.g. proxy.rewriteHtml), which the schema drops silently
  - systemIdentity outside the system apps dir (an error: only built-in system apps declare it, D117)
  - @aura/app-sdk imports the installed SDK doesn't export (an error: the app crashes)
  - reads of the AURA_APP_BASE_PATH / AURA_APP_ID / AURA_INSTANCE_ID globals or aura-* meta tags
  - /api/proxy/ URLs in browser-served files (pages are served from / on their App Host)
  - notes: on('upgrade') handlers with no path check, hmr: false
Release builds (Phase 6): build.release cwd and command exist (errors), a command without outputs (warning),
  apps the release builder would not build without build.release (note).
The app contract checks (D48, warnings: report only, except the first error):
  - auraContract newer than this AuraOS (${AURA_CONTRACT}): an error, AuraOS refuses to install or start it
  - auraContract missing
  - context.get('KEY') of a key not in context[]; reads of the raw Context (/run/context)
  - SDK calls whose permission is missing (user.confirm, storage, osSidecars, notifications)
  - services[] without sidecars.spawn or docker; privileged sidecars without sidecars.privileged
  - the docker CLI or socket without "docker" in tools[]; interfaces.resolve() of a name not in consumes[]
App setup and operating profiles (D108): the schema checks setup and profiles (an overlay key outside the
  allowlist is an error); a required feature or grant under a field condition is a warning.
Runtime requirements (D85 A5, warnings: report only): the capabilities the app needs from its
runtime, why it needs this host's filesystem (A4), checked against each enabled runtime of the
AuraOS this runs on (not checked when none is reachable), plus portability notes for fields that
are facts of this host (A6, informational).
Skips node_modules, dist, .astro and .next. ${DOCS_HINT}; ${CONTRACT_DOCS_HINT}.`)
    .action(async (path: string | undefined, opts: { all?: boolean; source?: boolean }) => {
      const targets: string[] = [];
      const requirements: Array<{ manifest: AppManifest; req: RuntimeRequirements }> = [];
      if (opts.all) {
        targets.push(...allManifestPaths());
      } else if (path) {
        const abs = resolve(path);
        const m = abs.endsWith('.json') ? abs : join(abs, 'app.manifest.json');
        if (!existsSync(m)) fail(`Manifest not found: ${m}`);
        targets.push(m);
      } else {
        fail('Pass a path or --all.');
      }
      let failed = 0;
      let noOrigin = 0;
      const tally = { error: 0, warn: 0, info: 0 };
      const appsWithProblems: string[] = [];
      const report = (findings: Finding[]) => {
        for (const f of findings) {
          tally[f.severity]++;
          const line = `  ${f.file}:${f.line}  ${f.message}`;
          if (f.severity === 'error') error(line);
          else if (f.severity === 'warn') warn(line);
          else info(color.dim(line));
        }
      };
      for (const m of targets) {
        const findings: Finding[] = [];
        let schemaOk = false;
        try {
          const text = readFileSync(m, 'utf-8');
          const data = JSON.parse(text) as unknown;
          const result = safeParse3(AppManifestSchema, data);
          if (!result.success) { warn(`${m}: ${result.issues.map((i) => issueText(i as Parameters<typeof issueText>[0])).join('; ')}`); failed++; }
          else {
            schemaOk = true;
            ok(`${m}`);
            // Not an error (apps from before originIds), but the store can't
            // recognise the app across registries and publish refuses it.
            if (!result.data.originId) {
              noOrigin++;
              warn(`  no originId — run ${color.cyan(`aura dev origin --assign ${result.data.id}`)}`);
            }
            // D117 R4 (owner 2026-12-02 §1): a system identity declaration outside the shipped system tree is an error.
            findings.push(...lintSystemIdentity(m, text, result.data, manifestScopeOf(m), scopeAppsDir('system')));
            findings.push(...lintManifestKeys(m, text, data, result.data, REMOVED_MANIFEST_KEYS));
            findings.push(...lintContract(m, text, result.data, { source: opts.source !== false }));
            findings.push(...lintReleaseBuild(m, text, result.data));
            findings.push(...lintSetup(m, text, result.data));
            requirements.push({ manifest: result.data, req: requirementsOf(result.data) });
            findings.push(...lintTrackedRuntimeData(dirname(m), result.data.id));
          }
        } catch (err) { warn(`${m}: ${String(err)}`); failed++; }
        if (opts.source !== false) findings.push(...lintAppSources(dirname(m)));
        if (!schemaOk && findings.length) console.error(color.dim(`  App Host checks for ${dirname(m)}:`));
        report(findings);
        if (findings.some((f) => f.severity !== 'info')) appsWithProblems.push(dirname(m).split('/').pop() ?? m);
      }
      if (noOrigin > 1) info(`${noOrigin} app(s) without an originId — ${color.cyan('aura dev origin --assign --all')} gives them one`);
      if (tally.error + tally.warn + tally.info > 0) {
        info(`App Host checks: ${tally.error} error(s), ${tally.warn} warning(s), ${tally.info} note(s)`
          + (appsWithProblems.length ? ` — needs attention: ${appsWithProblems.join(', ')}` : '')
          + `. ${DOCS_HINT}`);
      }
      if (requirements.length) await printRuntimeRequirements(requirements);
      // A missing SDK export crashes the app at load; everything else is a warning.
      if (failed > 0 || tally.error > 0) process.exit(1);
    });

  registerDevOrigin(dev);
  registerDevCheckout(dev);
  registerDevSource(dev);
  registerDevPatch(dev);
  registerDevRestart(dev);

  dev
    .command('standalone <appId>')
    .description('Run an app directly with astro dev (no PRoot, no shell wrapper) for fast UI iteration.')
    .action((appId: string) => {
      // Resolve across all scopes — a hardcoded /workspace/apps only finds
      // system-scope apps and fails on user/global installs.
      const dir = resolveAppDir(appId);
      if (!dir || !existsSync(join(dir, 'package.json'))) fail(`App not found: ${appId} (searched all scopes)`);
      // In the foreground and without the .astro/dev.json lock, like the
      // runners (provisioning.ts ASTRO_START_SHELL): Astro 7 would otherwise
      // detach when an agent runs this, and refuse to start next to the
      // app's running instance.
      const child = spawn('pnpm', ['exec', 'astro', 'dev', '--ignore-lock'], {
        cwd: dir,
        stdio: 'inherit',
        env: { ...process.env, APP_ID: appId, ASTRO_DEV_BACKGROUND: '0' },
      });
      child.on('exit', (code) => process.exit(code ?? 0));
    });

  dev
    .command('clean-manifest [path]')
    .option('--all',     'Clean every manifest across all scopes (system/global/user)')
    .option('--dry-run', 'Print the cleaned manifest without writing back')
    .description('Strip manifest fields whose values equal the schema default (entrypoint, rootfsMode, viewConfig, theme, etc.).')
    .action((path: string | undefined, opts: { all?: boolean; dryRun?: boolean }) => {
      const targets: string[] = [];
      if (opts.all) {
        targets.push(...allManifestPaths());
      } else if (path) {
        const abs = resolve(path);
        const m = abs.endsWith('.json') ? abs : join(abs, 'app.manifest.json');
        if (!existsSync(m)) fail(`Manifest not found: ${m}`);
        targets.push(m);
      } else {
        fail('Pass a path or --all.');
      }
      let changedCount = 0;
      for (const m of targets) {
        try {
          const before = readFileSync(m, 'utf-8');
          const data   = JSON.parse(before) as Record<string, unknown>;
          const after  = stripDefaultedFields(data);
          const afterStr = JSON.stringify(after, null, 2) + '\n';
          if (afterStr === before) {
            info(`${m}: already minimal`);
            continue;
          }
          changedCount++;
          if (opts.dryRun) {
            console.log(color.bold(m));
            console.log(afterStr);
          } else {
            writeFileSync(m, afterStr);
            ok(`${m}: stripped ${countStrippedFields(data, after)} default field(s)`);
          }
        } catch (err) {
          warn(`${m}: ${String(err)}`);
        }
      }
      info(`done; ${changedCount} of ${targets.length} manifest(s) ${opts.dryRun ? 'would be' : 'were'} cleaned`);
    });
}

/**
 * Manifest keys AuraOS used to read and no longer does, by dotted path, with
 * why. The schema strips unknown keys silently, so an app that still sets one
 * gets no error, just none of the old behaviour: `dev validate` reports these
 * (and any other key the schema strips) with file:line.
 */
export const REMOVED_MANIFEST_KEYS: Record<string, string> = {
  'proxy.rewriteHtml':    'removed in the App Host cutover: pages are served from / unchanged, nothing is rewritten',
  'proxy.preservePrefix': 'removed in the App Host cutover: the machine proxy always strips /api/proxy/<id>',
};

/**
 * Manifest fields whose presence in JSON is redundant because the Zod schema
 * fills the same value during parse. Listed here rather than introspected
 * out of Zod because Zod's runtime API for "what's this field's default" is
 * verbose and version-fragile; one explicit table is easier to audit.
 *
 * Kept in sync manually with `packages/core/src/types/manifest.ts` — if a
 * default changes there, mirror it here.
 */
const SCHEMA_DEFAULTS: Record<string, unknown> = {
  entrypoint:              'entrypoint.sh',
  permissions:             [],
  tools:                   [],
  context:                 [],
  rootfsMode:              'shared',
  category:                'utility',
  instanceMode:            'single',
  maxInstances:            0,
  warmPool:                0,
  activityMode:            'none',
  maxActivitiesPerInstance: 0,
  defaultLaunch:           'new-instance',
  backgroundService:       false,
  viewConfig:              { defaultWidth: 800, defaultHeight: 600, resizable: true },
  lifecycleBasePath:       '/api/lifecycle',
  preferredLayout:         'any',
  keymapActions:           [],
  theme:                   { mode: 'os-components' },
  themeStrategy:           'inherit',
};

function stripDefaultedFields(manifest: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...manifest };
  for (const [key, defaultValue] of Object.entries(SCHEMA_DEFAULTS)) {
    if (!(key in out)) continue;
    if (deepEqual(out[key], defaultValue)) delete out[key];
  }
  return out;
}

function countStrippedFields(before: Record<string, unknown>, after: Record<string, unknown>): number {
  return Object.keys(before).filter((k) => !(k in after)).length;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aKeys = Object.keys(a as object).sort();
    const bKeys = Object.keys(b as object).sort();
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k, i) => k === bKeys[i] && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

// ─── dev checkout ───────────────────────────────────────────────────────────

interface CheckoutInfo {
  appId: string; scope: ScopeId; appDir: string; version: string; checkout: boolean;
  repository: string | null; repositoryFrom: string | null;
  upstream: { repository?: string; branch?: string; commit?: string; dirty?: boolean } | null;
}
interface CheckoutResponse {
  ok?: boolean; error?: string; message?: string;
  appId: string; scope: ScopeId; appDir: string; created: boolean;
  repository: string | null; branch: string | null; head: string | null; changes: string[];
  target?: { ref: string; how: string }; repoFrom?: string; fetchedIn?: string; warnings: string[];
}

/**
 * `aura dev checkout` — make an installed app ready for development: its dir
 * becomes a git checkout of the repo it is developed in, at the commit the
 * release was built from, without touching its files. Published bundles never
 * carry .git; the repo comes from the manifest's `repository` (or the release,
 * or --repo). The shell does the git work (`/api/admin/app-checkout`) — it
 * sees every scope; this sandbox may not.
 */
function registerDevCheckout(dev: Command): void {
  dev
    .command('checkout <appId>')
    .option('--repo <url>',    'Source repo, when the app does not declare one (manifest "repository")')
    .option('--ref <ref>',     'Put HEAD on this commit/tag/branch instead of the release commit')
    .option('--branch <name>', 'Local branch name (default: the declared branch, else the repo default)')
    .option('--scope <id>',    'global | user — pick the copy in this scope (an id shadowed across scopes)')
    .option('--dry-run',       'Only show which repo and commit would be used')
    .option('--json',          'Print the raw response')
    .description('Make an installed app a git checkout of its source repo (in place), ready for development.')
    .action(async (appId: string, o: { repo?: string; ref?: string; branch?: string; scope?: ScopeId; dryRun?: boolean; json?: boolean }) => {
      if (!PKG_RE.test(appId)) fail(`Invalid app ID: ${appId}`);
      if (o.scope && !ALL_SCOPES.includes(o.scope)) fail(`Invalid --scope: '${o.scope}'. Expected one of: ${ALL_SCOPES.join(' | ')}.`);

      const qs = `appId=${encodeURIComponent(appId)}${o.scope ? `&scope=${encodeURIComponent(o.scope)}` : ''}`;
      const infoRes = await apiOrBody<CheckoutInfo & { error?: string; message?: string }>(() => api.get(`/api/admin/app-checkout?${qs}`));
      if (infoRes.error) fail(infoRes.message ?? infoRes.error);
      if (o.dryRun) {
        if (o.json) { console.log(JSON.stringify(infoRes, null, 2)); return; }
        console.log(`${infoRes.appId} ${color.dim(`(${infoRes.scope}, ${infoRes.version})`)}  ${infoRes.appDir}`);
        if (infoRes.checkout) { info('already a git checkout'); return; }
        const repo = o.repo ?? infoRes.repository;
        console.log(`  repository: ${repo ?? color.yellow('(none — declare "repository" in the manifest or pass --repo)')}${!o.repo && infoRes.repositoryFrom ? color.dim(`  (from ${infoRes.repositoryFrom})`) : ''}`);
        const c = infoRes.upstream?.commit;
        console.log(`  commit:     ${o.ref ?? (c ? `${c.slice(0, 12)}${infoRes.upstream?.dirty ? color.yellow(' (released with uncommitted changes)') : ''}` : color.dim(`v${infoRes.version} tag, else the branch tip`))}`);
        return;
      }

      const res = await apiOrBody<CheckoutResponse>(() => api.post('/api/admin/app-checkout', {
        appId, ...(o.scope ? { scope: o.scope } : {}), ...(o.repo ? { repository: o.repo } : {}),
        ...(o.ref ? { ref: o.ref } : {}), ...(o.branch ? { branch: o.branch } : {}),
      }));
      if (o.json) { console.log(JSON.stringify(res, null, 2)); if (res.error) process.exitCode = 1; return; }
      if (res.error) fail(res.message ?? res.error);
      for (const w of res.warnings ?? []) warn(w);
      if (!res.created) info(`${appId} already is a git checkout — nothing changed`);
      else ok(`${appId} is now a git checkout${res.target ? ` at ${res.target.ref} ${color.dim(`(${res.target.how})`)}` : ''}`);
      console.log(`  dir:    ${res.appDir}`);
      console.log(`  origin: ${res.repository ?? color.dim('(none)')}${res.fetchedIn ? color.dim(`  (fetched in ${res.fetchedIn})`) : ''}`);
      console.log(`  branch: ${res.branch ?? color.dim('(detached)')}  ${res.head ?? ''}`);
      if (res.changes.length) {
        warn(`${res.changes.length}${res.changes.length >= 50 ? '+' : ''} file(s) differ from that commit — check with git status before committing`);
        for (const c of res.changes.slice(0, 10)) console.log(color.dim(`    ${c}`));
      } else if (res.created) {
        info('working tree matches the commit');
      }
      if (res.created) info(`Nexus no longer updates this app over your work (update/install need --force). Jump in with ${color.cyan(`aura jump ${appId}`)}.`);
    });
}

// ─── dev origin ─────────────────────────────────────────────────────────────

interface OriginRow { appId: string; originId: string | null; scope: ScopeId; mutable: boolean; active: boolean }
interface OriginResult {
  appId: string; scope: ScopeId; originId: string | null; previous: string | null; changed: boolean; skipped?: string;
  /** The installation after the change, and what it means (a new one on reassign). */
  installationId?: string | null; note?: string;
}

/**
 * `aura dev origin` — show and set app originIds (the UUID that says which
 * logical app an install is, across registries; `id` stays the local name).
 * The files are written by the shell (`/api/admin/app-origin`), which sees
 * every scope; system apps get theirs in the AuraOS repo.
 */
function registerDevOrigin(dev: Command): void {
  dev
    .command('origin [appId]')
    .option('--assign',        'Give the app (or --all apps) an originId if it has none — never changes an existing one')
    .option('--all',           'With --assign: every app in every mutable scope')
    .option('--reassign',      'Replace the app\'s originId with a new one (admin): it stops being recognised as the app it was')
    .option('--origin-id <uuid>', 'With --reassign: use this UUID instead of a new one (adopt an existing identity)')
    .option('--scope <id>',    'system | global | user — pick the copy in this scope (an id shadowed across scopes)')
    .option('-y, --yes',       'With --reassign: do not ask for confirmation')
    .option('--json',          'Print the raw response')
    .description('Show or set app originIds — the stable identity of an app across registries, versions and ids.')
    .action(async (appId: string | undefined, o: {
      assign?: boolean; all?: boolean; reassign?: boolean; originId?: string; scope?: ScopeId; yes?: boolean; json?: boolean;
    }) => {
      if (appId && !PKG_RE.test(appId)) fail(`Invalid app ID: ${appId}`);
      if (o.scope && !ALL_SCOPES.includes(o.scope)) fail(`Invalid --scope: '${o.scope}'. Expected one of: ${ALL_SCOPES.join(' | ')}.`);
      if (o.assign && o.reassign) fail('Pass --assign or --reassign, not both.');
      if (o.originId && !o.reassign) fail('--origin-id only goes with --reassign.');

      if (!o.assign && !o.reassign) {
        const { apps } = await api.get<{ apps: OriginRow[] }>('/api/admin/app-origin');
        const rows = apps.filter((r) => (!appId || r.appId === appId) && (!o.scope || r.scope === o.scope));
        if (o.json) { console.log(JSON.stringify(rows, null, 2)); return; }
        if (!rows.length) { info(appId ? `${appId} is not installed` : 'no apps'); return; }
        const w = Math.max(...rows.map((r) => r.appId.length));
        for (const r of rows) {
          const id = r.originId ?? color.yellow('(none)');
          console.log(`${r.appId.padEnd(w)}  ${r.scope.padEnd(6)}  ${id}${r.active ? '' : color.dim('  (shadowed)')}`);
        }
        const missing = rows.filter((r) => !r.originId && r.mutable).length;
        if (missing) info(`${missing} app(s) without an originId — ${color.cyan('aura dev origin --assign --all')}`);
        return;
      }

      if (o.assign) {
        if (!appId && !o.all) fail('Pass an <appId> or --all.');
        const res = await api.post<{ results: OriginResult[] }>('/api/admin/app-origin', {
          mode: 'assign', ...(o.all ? { all: true } : { appIds: [appId] }), ...(o.scope ? { scope: o.scope } : {}),
        });
        if (o.json) { console.log(JSON.stringify(res, null, 2)); return; }
        let n = 0;
        for (const r of res.results) {
          if (r.changed) { n++; ok(`${r.appId} ${color.dim(`(${r.scope})`)} → ${r.originId}`); if (r.note) info(`  ${r.note}`); }
          else if (r.skipped) warn(`${r.appId} ${color.dim(`(${r.scope})`)}: ${r.skipped}`);
        }
        info(n ? `assigned ${n} originId(s); existing ones were left alone` : 'every app already has an originId');
        return;
      }

      // --reassign: an identity change, so one app, admin, and a confirmation.
      if (!appId || o.all) fail('--reassign takes exactly one <appId>.');
      if (!o.yes) {
        warn(`${appId} gets a new originId: the store will treat it as a DIFFERENT app from the one it was (updates from its old source stop matching).`);
        let yes: boolean | typeof BACK;
        try { yes = await promptConfirm('Reassign?', false); }
        catch (err) { if (err instanceof PromptCancelled) { info('cancelled'); return; } throw err; }
        if (yes !== true) { info('cancelled'); return; }
      }
      const res = await api.post<{ results: OriginResult[] }>('/api/admin/app-origin', {
        mode: 'reassign', appIds: [appId], ...(o.scope ? { scope: o.scope } : {}), ...(o.originId ? { originId: o.originId } : {}),
      });
      if (o.json) { console.log(JSON.stringify(res, null, 2)); return; }
      const r = res.results[0];
      if (!r || r.skipped) fail(`${appId}: ${r?.skipped ?? 'not changed'}`);
      ok(`${r!.appId} ${color.dim(`(${r!.scope})`)}: ${r!.previous ?? color.dim('(none)')} → ${r!.originId}`);
      if (r!.note) warn(r!.note);
    });
}

/**
 * `aura dev validate`: the "Runtime requirements" section (Phase 5b Q; D85
 * A5, A6). What each app needs from its runtime (core `requirementsOf`, the
 * one derivation), checked against every enabled runtime of the AuraOS this
 * runs on (`POST /api/admin/runtimes/check {requirements}`): ok, or what is
 * missing and which runtimes could run it. Warnings only: the exit code is
 * unchanged, and nothing is checked when no AuraOS is reachable.
 */
export async function printRuntimeRequirements(
  apps: Array<{ manifest: AppManifest; req: RuntimeRequirements }>,
  client: Pick<typeof api, 'get' | 'post'> = api,
): Promise<void> {
  console.log(color.bold('Runtime requirements'));
  let runtimes: Array<{ id: string; enabled: boolean }> | null = null;
  try {
    runtimes = (await client.get<{ runtimes: Array<{ id: string; enabled: boolean }> }>('/api/admin/runtimes')).runtimes.filter((r) => r.enabled);
  } catch { /* no AuraOS reachable, or not the owner's: said below */ }
  for (const { manifest, req } of apps) {
    const sandbox = manifest.sandbox ? ` (sandbox: ${manifest.sandbox})` : '';
    console.log(`  ${manifest.id}${sandbox}: ${req.capabilities.length ? req.capabilities.join(', ') : 'nothing beyond the basics'}`);
    if (req.hostFilesystem.needed) console.log(color.dim(`    host filesystem (A4): ${req.hostFilesystem.because.join(', ')}`));
    for (const n of req.notes) info(color.dim(`    note: ${n.field}: ${n.note} (portability, informational)`));
    if (!runtimes) { console.log(color.dim('    runtimes: not checked (no AuraOS reachable)')); continue; }
    for (const r of runtimes) {
      try {
        const c = await client.post<{ ok: boolean; missing: string[]; suggest?: string[]; unavailable?: string }>('/api/admin/runtimes/check',
          { runtime: r.id, requirements: { needs: req.needs } });
        if (c.ok) { console.log(`    ${r.id}: ${color.green('ok')}`); continue; }
        const why = [
          ...(c.missing.length ? [`missing ${c.missing.join(', ')}`] : []),
          ...(c.unavailable ? [`unavailable: ${c.unavailable}`] : []),
          ...(c.missing.length && c.suggest ? [c.suggest.length ? `it could run on: ${c.suggest.join(', ')}` : 'no installed runtime can run it'] : []),
        ];
        warn(`    ${r.id}: ${why.join('; ')}`);
      } catch (err) {
        console.log(color.dim(`    ${r.id}: not checked (${(err as Error).message.split('\n')[0]})`));
      }
    }
  }
}
