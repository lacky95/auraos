import type { Command } from 'commander';
import { api } from '../lib/client.js';
import { color, fail } from '../lib/format.js';

/** GET/PUT /api/admin/shell-mode (shell lib/shellMode.ts). */
export interface ShellModeState {
  running: 'dev' | 'prod';
  configured: 'dev' | 'prod' | null;
  env: string | null;
  /** The next boot's mode and where it comes from (older shells: absent). */
  next?: 'dev' | 'prod';
  source?: string;
  /** The prod builds os/boot.sh keeps (older shells: absent). */
  build?: { current: boolean; previous: boolean; failed: string | null; rollbackPending: boolean };
}

const SYSTEM_MODE_NAME: Record<string, string> = { normal: 'Normal Mode', developer: 'Developer Mode' };

/** Where the next boot's mode comes from, in words: the shell's `source`, never a rule of its own. */
export function shellModeSource(s: ShellModeState): string {
  const src = s.source ?? '';
  if (src.startsWith('env ')) return 'AURA_SHELL_MODE on the container';
  if (src.startsWith('file ')) return 'set with aura shell mode';
  const from = /^default from system-mode (\w+)/.exec(src);
  if (from) return `default in ${SYSTEM_MODE_NAME[from[1]!] ?? from[1]}`;
  return 'default';
}

/**
 * The line a system mode switch prints when it moves the shell mode, or null.
 * The shell decides the mode; this only says when it applies.
 */
export function shellModeChangeNote(s: ShellModeState | undefined): string | null {
  if (!s?.next || s.next === s.running) return null;
  return `Shell: ${s.next} (${shellModeSource(s)}) from the next aura restart os; running: ${s.running}.`;
}

/**
 * `aura shell mode [dev|prod|auto]` — how the shell runs: `dev` (astro dev
 * with hot reload, for working on the shell) or `prod` (the production
 * build, faster). Unset, it follows the system mode: prod in Normal Mode, dev
 * in Developer Mode. Written to the persistent switch the boot reads; applies
 * after `aura restart os`. Docs: deep-dive/shell-runtime-modes.
 */
export function registerShellMode(program: Command): void {
  const shell = program
    .command('shell')
    .description('The AuraOS shell itself (runtime mode).');
  shell
    .command('mode [mode]')
    .description('Show or set how the shell runs: dev (hot reload), prod (production build) or auto (follow the system mode: Normal → prod, Developer → dev). Applies after `aura restart os`.')
    .addHelpText('after', [
      '',
      'Examples:',
      '  aura shell mode            # running vs next boot, and why',
      '  aura shell mode prod       # use the production build from the next restart',
      '  aura shell mode auto       # follow the system mode again',
      '  aura restart os            # restart now (your desktop comes back)',
    ].join('\n'))
    .action(async (mode: string | undefined) => {
      try {
        if (mode === undefined) {
          const s = await api.get<ShellModeState>('/api/admin/shell-mode');
          const next = s.next ?? (s.env === 'dev' || s.env === 'prod' ? s.env : (s.configured ?? '?'));
          console.log(`running:    ${color.green(s.running)}`);
          console.log(`next boot:  ${next}${color.dim(` (${shellModeSource(s)})`)}`);
          if (s.build) {
            const b = s.build;
            console.log(`prod build: ${b.current ? 'yes' : 'none'}${b.previous ? ', previous kept (aura shell rollback)' : ''}${b.rollbackPending ? color.yellow(', rollback on the next boot') : ''}`);
            if (b.failed) console.log(color.yellow(`  last build: ${b.failed} (see /data/aura/boot/boot.log)`));
          }
          return;
        }
        if (mode !== 'dev' && mode !== 'prod' && mode !== 'auto') fail(`mode must be dev, prod or auto (got '${mode}')`);
        const s = await api.put<ShellModeState & { ok: boolean }>('/api/admin/shell-mode', { mode });
        const next = s.next ?? mode;
        console.log(`${color.green('✓')} shell mode ${next}${mode === 'auto' ? ` (${shellModeSource(s)})` : ''} from the next boot (running: ${s.running}).`);
        if (s.env && s.env !== mode) console.log(color.dim(`  Note: AURA_SHELL_MODE=${s.env} on the container wins over this setting.`));
        else if (s.running !== next) console.log(color.dim('  Apply now: aura restart os'));
      } catch (err) {
        fail(`shell mode: ${(err as Error).message}`);
      }
    });
  shell
    .command('rollback')
    .description('Serve the previous prod shell build from the next `aura restart os` (boot keeps the one before the current; rolling back again swaps back).')
    .action(async () => {
      try {
        const s = await api.post<ShellModeState & { ok: boolean }>('/api/admin/shell-mode', { action: 'rollback' });
        console.log(`${color.green('✓')} the next boot serves the previous prod build (running: ${s.running}).`);
        console.log(color.dim('  Apply now: aura restart os'));
      } catch (err) {
        const body = (err as { body?: string }).body;
        let msg = (err as Error).message;
        try { const j = body ? JSON.parse(body) as { message?: string } : null; if (j?.message) msg = j.message; } catch { /* not JSON */ }
        fail(`shell rollback: ${msg}`);
      }
    });
}
