/**
 * The shell mode (docs: deep-dive/shell-runtime-modes): `prod` (the astro
 * build via server.mjs) or `dev` (astro dev, HMR). Which one the next boot
 * runs is the security options registry's rule (core security/options.ts,
 * `shell-mode`), which os/boot.sh reads too: AURA_SHELL_MODE on the
 * container, else the switch file /data/aura/shell-mode, else the system
 * mode's default (Normal Mode → prod, Developer Mode → dev).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
// Namespace import: the running shell may cache a core build without newer exports.
import * as core from '@aura/core';

export type ShellMode = 'dev' | 'prod';

const dataDir = (): string => process.env['AURA_DATA_DIR'] ?? '/data';
export const shellModeFile = (): string => join(dataDir(), 'aura', 'shell-mode');
const bootFile = (name: string): string => join(dataDir(), 'aura', 'boot', name);
/** Left by os/boot.sh when a prod shell build failed (it then serves the last good build, or dev). */
export const shellBuildFailedFile = (): string => bootFile('shell-build-failed');
/** Read by os/boot.sh: swap dist-prod and dist-prod-prev on the next prod boot. */
export const shellRollbackFile = (): string => bootFile('shell-rollback-requested');
const shellDir = (): string => join(process.env['AURA_WORKSPACE_DIR'] ?? '/workspace', 'packages', 'shell');
const hasBuild = (dir: string): boolean => existsSync(join(shellDir(), dir, 'server', 'entry.mjs'));

export interface ShellBuildState {
  /** A prod build is there (dist-prod). */
  current: boolean;
  /** The build it replaced is kept (dist-prod-prev): `aura shell rollback` can serve it. */
  previous: boolean;
  /** The last prod shell build failed: what the boot served instead, with its time. */
  failed: string | null;
  /** A rollback waits for the next boot. */
  rollbackPending: boolean;
}

export interface ShellModeState {
  /** The mode of this process. */
  running: ShellMode;
  /** The switch file, null when unset (the default applies). */
  configured: ShellMode | null;
  /** AURA_SHELL_MODE on the container, which wins over the file. */
  env: string | null;
  /** The mode the next boot runs. */
  next: ShellMode;
  /** Where `next` comes from: `env AURA_SHELL_MODE`, `file /data/aura/shell-mode` or `default from system-mode <mode>`. */
  source: string;
  /** The prod builds os/boot.sh keeps. */
  build: ShellBuildState;
}

function buildState(): ShellBuildState {
  let failed: string | null = null;
  try { failed = readFileSync(shellBuildFailedFile(), 'utf8').trim() || null; } catch { /* none */ }
  return { current: hasBuild('dist-prod'), previous: hasBuild('dist-prod-prev'), failed, rollbackPending: existsSync(shellRollbackFile()) };
}

export function shellModeState(): ShellModeState {
  const o = core.resolveSecurityOptions({}).find((x) => x.id === 'shell-mode');
  return {
    // server.mjs (prod) sets AURA_SHELL_RUNTIME; `astro dev` never runs it.
    running: process.env['AURA_SHELL_RUNTIME'] === 'prod' ? 'prod' : 'dev',
    configured: o?.effectiveSource.startsWith('file ') ? o.value as ShellMode : null,
    env: process.env['AURA_SHELL_MODE'] ?? null,
    next: o?.value === 'prod' ? 'prod' : 'dev',
    source: o?.effectiveSource ?? 'default',
    build: buildState(),
  };
}

/**
 * After a change that can move the next boot's shell mode (its switch, or the
 * system mode it defaults from): a different mode builds on that boot, since
 * a plain restart builds nothing and the other mode's build may be stale or
 * missing. Packages and the shell bundle only: a mode switch does not rebuild
 * or restart apps (no app build pass).
 */
export function noteShellModeChange(before: ShellMode, reason: string): ShellModeState {
  const state = shellModeState();
  if (state.next !== before) new core.SelfUpdater(dataDir()).requestBootBuild(`${reason}, shell ${state.next}`, { apps: false });
  return state;
}

/** Write the switch (`auto`: remove it, the system mode's default applies). */
export function writeShellMode(mode: ShellMode | 'auto'): ShellModeState {
  const before = shellModeState().next;
  if (mode === 'auto') rmSync(shellModeFile(), { force: true });
  else {
    mkdirSync(dirname(shellModeFile()), { recursive: true });
    writeFileSync(shellModeFile(), `${mode}\n`, 'utf8');
  }
  return noteShellModeChange(before, `shell-mode ${mode}`);
}

/** Why a rollback is refused (the next boot runs dev, no previous build), or null. */
export function shellRollbackRefusal(state = shellModeState()): string | null {
  if (state.next !== 'prod') return 'the next boot runs dev: a rollback applies to the prod build (aura shell mode prod)';
  if (!state.build.previous) return 'no previous prod build is kept (dist-prod-prev): nothing to roll back to';
  return null;
}

/**
 * Ask the next boot to serve the previous prod build (os/boot.sh swaps
 * dist-prod and dist-prod-prev; asking again swaps back).
 */
export function requestShellRollback(): { ok: true; state: ShellModeState } | { ok: false; error: string } {
  const refused = shellRollbackRefusal();
  if (refused) return { ok: false, error: refused };
  mkdirSync(dirname(shellRollbackFile()), { recursive: true });
  writeFileSync(shellRollbackFile(), `${new Date().toISOString()}\n`, 'utf8');
  return { ok: true, state: shellModeState() };
}
