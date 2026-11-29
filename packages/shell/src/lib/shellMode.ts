/**
 * The shell mode (docs: deep-dive/shell-runtime-modes): `prod` (the astro
 * build via server.mjs) or `dev` (astro dev, HMR). Which one the next boot
 * runs is the security options registry's rule (core security/options.ts,
 * `shell-mode`), which os/boot.sh reads too: AURA_SHELL_MODE on the
 * container, else the switch file /data/aura/shell-mode, else the system
 * mode's default (Normal Mode → prod, Developer Mode → dev).
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
// Namespace import: the running shell may cache a core build without newer exports.
import * as core from '@aura/core';

export type ShellMode = 'dev' | 'prod';

const dataDir = (): string => process.env['AURA_DATA_DIR'] ?? '/data';
export const shellModeFile = (): string => join(dataDir(), 'aura', 'shell-mode');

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
