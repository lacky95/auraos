/**
 * The app scaffold (Decision A, owner 2026-12-23): one template and one
 * generator for every new app, so `aura dev new` (CLI, renders and sends the
 * files) and the launcher's "New app" wizard (the shell renders them from a
 * config, /api/admin/scaffold) create identical apps.
 *
 * The template is data, not kernel code: it lives in `packages/core/templates/app`,
 * outside `src/`, so core's compiler and the architecture check never treat its
 * Astro and SDK imports as core's. It sits at the same place relative to this
 * file in `src/` and in `dist/`; the bundled CLI (aura.cjs) finds it from its own
 * directory or at /workspace (sandboxes see /workspace/packages); AURA_TEMPLATE_DIR
 * overrides all of these.
 *
 * What the shell accepts in the rendered files is scaffoldPayload.ts's rule;
 * this generator's output passes it unchanged.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AURA_CONTRACT } from '../contract/appContract.js';
import { AURA_NPMRC, needsNpmrc, portPackageJsonForScope, portToolsForScope } from './portability.js';
import type { ScaffoldPayloadFile } from './scaffoldPayload.js';
import type { ScaffoldConfig } from './scaffoldConfig.js';

export interface ScaffoldBuildOptions {
  /** The template directory; default scaffoldTemplateDir(). */
  templateDir?: string;
  /** The `@aura/app-sdk` version user and global apps pin to; default readSdkVersion(). */
  sdkVersion?: string;
  /** The new app's originId; default a fresh UUID (each new app is its own logical identity). */
  originId?: string;
}

/** This module's directory, from ESM (`import.meta.url`) or from a CJS bundle (`__dirname`). */
function moduleDir(): string | null {
  if (typeof __dirname === 'string') return __dirname;
  try {
    const url = (import.meta as { url?: string }).url;
    return url ? dirname(fileURLToPath(url)) : null;
  } catch {
    return null;
  }
}

/** Where the app template is read from (see the header); the first candidate that exists. */
export function scaffoldTemplateDir(): string {
  const env = process.env['AURA_TEMPLATE_DIR'];
  if (env) return env;
  const here = moduleDir();
  const candidates = [
    // src/scopes/scaffold.ts and dist/scopes/scaffold.js
    ...(here ? [resolve(here, '../../templates/app'),
      // the bundled CLI: packages/aura-cli/dist/aura.cjs
      resolve(here, '../../core/templates/app')] : []),
    '/workspace/packages/core/templates/app',
  ];
  return candidates.find((c) => existsSync(c)) ?? candidates[candidates.length - 1]!;
}

/**
 * The `@aura/app-sdk` version in the monorepo (next to AURA_APPS_DIR), which
 * user and global apps pin to; `0.0.1` when it can't be read. Same lookup in
 * the CLI and in the shell (both see /workspace).
 */
export function readSdkVersion(): string {
  try {
    const root = resolve(process.env['AURA_APPS_DIR'] ?? '/workspace/apps', '..');
    const pkg = JSON.parse(readFileSync(join(root, 'packages/app-sdk/package.json'), 'utf-8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.1';
  } catch {
    return '0.0.1';
  }
}

/**
 * The new app's manifest: only fields that differ from the schema defaults, so
 * it matches `aura dev clean-manifest` output. The shape decides componentType,
 * backgroundService and autoStart in one place.
 */
export function renderScaffoldManifest(cfg: ScaffoldConfig, opts: Pick<ScaffoldBuildOptions, 'originId'> = {}): Record<string, unknown> {
  const m: Record<string, unknown> = {
    id:          cfg.appId,
    // A new, independent app: its own logical identity across registries and
    // versions (app-manager/AppIdentity.ts newOriginId, also a random UUID;
    // not imported, as AppIdentity imports this module's siblings).
    originId:    opts.originId ?? randomUUID(),
    name:        cfg.name,
    version:     '0.1.0',
    // The app contract it is built for (D48); `aura dev validate` checks it.
    auraContract: AURA_CONTRACT,
    description: cfg.description ?? 'Scaffolded by `aura dev new`.',
  };
  if (cfg.icon) m['icon'] = cfg.icon;

  if (cfg.shape === 'service') {
    // Headless by contract, typically autoStart, always single-instance. The
    // schema refuses service + activityMode other than 'none', so activityMode
    // stays at its default.
    m['componentType'] = 'service';
    m['autoStart']     = true;
  } else {
    // 'activity' and 'activity-bg' are both activity components (the schema default).
    m['instanceMode'] = cfg.instanceMode;
    m['activityMode'] = 'multi';
    if (cfg.instanceMode === 'multi') m['defaultLaunch'] = 'new-activity';
    if (cfg.shape === 'activity-bg') m['backgroundService'] = true;
  }

  // A runtime only when one was chosen: otherwise the app follows the Runtime
  // Settings default, and a later default change applies to it too.
  if (cfg.sandbox) m['sandbox'] = cfg.sandbox;

  // User and global apps need `aura` and `oras` at runtime for `aura sdk install`;
  // `dev clone` applies the same union server-side.
  const merged = portToolsForScope(cfg.tools, cfg.scope);
  if (merged.length > 0) m['tools'] = merged;

  // Written out even at its default: the publisher decides whether installed
  // copies are closed (changed through patches) or open (Track P).
  m['source'] = { defaultMode: cfg.sourceMode ?? 'closed' };

  return m;
}

const ACTIVITY_FILES = (rel: string): boolean =>
  rel === 'src/pages/api/lifecycle/onActivityCreate.ts' ||
  rel === 'src/pages/api/lifecycle/onSaveState.ts' ||
  rel.startsWith('src/pages/api/lifecycle/onActivityDestroy/');

/**
 * Render the template and the manifest into the flat file list a scaffold
 * writes (the `files` of POST /api/admin/scaffold). Throws when the template
 * is missing.
 */
export function buildScaffoldFiles(cfg: ScaffoldConfig, opts: ScaffoldBuildOptions = {}): ScaffoldPayloadFile[] {
  const templateDir = opts.templateDir ?? scaffoldTemplateDir();
  if (!existsSync(templateDir)) throw new Error(`Scaffold template missing: ${templateDir}`);
  const sdkVersion = opts.sdkVersion ?? readSdkVersion();
  const vars: Record<string, string> = {
    APP_ID:        cfg.appId,
    APP_NAME:      cfg.name,
    APP_SHORT:     cfg.appId.split('.').pop() ?? cfg.appId,
    // Legacy placeholders, kept for template files that may reference them.
    INSTANCE_MODE: cfg.instanceMode,
    ACTIVITY_MODE: cfg.shape === 'service' ? 'none' : 'multi',
    TOOLS_JSON:    JSON.stringify(cfg.tools),
  };
  const files: ScaffoldPayloadFile[] = [];
  // A service has no activities: its activity lifecycle handlers would be dead files.
  const includeActivityFiles = cfg.shape !== 'service';
  const walk = (srcDir: string, relPrefix: string): void => {
    for (const entry of readdirSync(srcDir)) {
      // The template's placeholder manifest: the manifest is rendered below.
      if (entry === 'app.manifest.json' && relPrefix === '') continue;
      const src = join(srcDir, entry);
      const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
      if (!includeActivityFiles && ACTIVITY_FILES(rel)) continue;
      if (statSync(src).isDirectory()) { walk(src, rel); continue; }
      let body = readFileSync(src, 'utf-8');
      for (const [k, v] of Object.entries(vars)) body = body.replaceAll(`{{${k}}}`, v);
      files.push({ relPath: rel, content: body, ...(entry.endsWith('.sh') ? { mode: 0o755 } : {}) });
    }
  };
  walk(templateDir, '');
  files.push({
    relPath: 'app.manifest.json',
    content: JSON.stringify(renderScaffoldManifest(cfg, opts), null, 2) + '\n',
  });
  // package.json: the template ships astro and the adapter only. @aura/app-sdk
  // goes in as workspace:* and the shared portability helper keeps it there
  // (system) or moves it to `auraDependencies` (user, global), as `dev clone` does.
  const pkgIdx = files.findIndex((f) => f.relPath === 'package.json');
  if (pkgIdx >= 0) {
    const pkg = JSON.parse(files[pkgIdx]!.content) as Record<string, unknown>;
    pkg['dependencies'] = { '@aura/app-sdk': 'workspace:*', ...(pkg['dependencies'] as object) };
    portPackageJsonForScope(pkg, cfg.scope, sdkVersion);
    files[pkgIdx] = { ...files[pkgIdx]!, content: JSON.stringify(pkg, null, 2) + '\n' };
  }
  // User and global apps live outside the pnpm workspace: the AuraOS .npmrc.
  if (needsNpmrc(cfg.scope)) files.push({ relPath: '.npmrc', content: AURA_NPMRC });
  return files;
}
