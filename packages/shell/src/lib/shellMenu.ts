/**
 * The user menu's Shell section (D163), the parts without a DOM: what the
 * section shows for the tab's shell and the user's shells. The rendering and
 * the API calls are lib/userMenuShell.ts; the labels and descriptions are the
 * owner brief's (shell-sessions-owner.md section 7) and must stay exact.
 */
import {
  DEFAULT_SHELL_SESSION_ID, ShellSessionsError, type ShellNotice, type ShellSessionMode, type ShellSummary,
} from './shellSessionsClient.ts';

/**
 * Shells per user, the default one included: core
 * `auth/shellSessionContracts.ts` MAX_SHELL_SESSIONS_PER_USER (the browser
 * cannot import core; test/shell-menu.test.ts pins the two together). The
 * server refuses one more with `SHELL_SESSION_LIMIT` either way.
 */
export const MAX_SHELLS = 16;
/** core MAX_SHELL_SESSION_NAME_LENGTH. */
export const MAX_SHELL_NAME = 64;

export const SHELL_MODES: ReadonlyArray<{ id: ShellSessionMode; label: string; desc: string }> = [
  { id: 'mirrored', label: 'Mirrored', desc: 'Continue with the same session and synchronized Shell.' },
  { id: 'independent', label: 'Independent', desc: 'Use the same AuraOS session with a separate Shell.' },
  { id: 'new', label: 'New Session', desc: 'Start a new AuraOS session and Shell.' },
];

export const modeLabel = (mode: ShellSessionMode): string => SHELL_MODES.find((m) => m.id === mode)?.label ?? 'Mirrored';

/**
 * The name a shell shows: its own, else "Main" for the default shell, else
 * "Shell N" with N its place in the list (the server lists the default shell
 * first, then by creation; the mock's rule). N can move down when an older
 * shell is deleted; every tab sees the same list, so it never differs
 * between tabs.
 */
export function shellDisplayName(sh: Pick<ShellSummary, 'id' | 'name'>, list: ReadonlyArray<Pick<ShellSummary, 'id'>>): string {
  if (sh.name) return sh.name;
  return fallbackShellName(sh.id, list);
}

/** The name an unnamed shell shows (the rename dialog's placeholder). */
export function fallbackShellName(id: string, list: ReadonlyArray<Pick<ShellSummary, 'id'>>): string {
  if (id === DEFAULT_SHELL_SESSION_ID) return 'Main';
  const i = list.findIndex((s) => s.id === id);
  return i >= 0 ? `Shell ${i + 1}` : 'Shell';
}

/** The tab is attached too, even before its client session has registered. */
export const attachedTabs = (attachedClients: number | undefined): number => Math.max(1, attachedClients ?? 0);

/**
 * The mode the menu shows for the tab: a tab that created its shell
 * (independent) shares it once another tab is attached (a duplicated tab,
 * or one that picked it under Mirrored), so it shows as Mirrored.
 */
export function effectiveMode(stored: ShellSessionMode, attached: number): ShellSessionMode {
  return stored === 'independent' && attached > 1 ? 'mirrored' : stored;
}

export const tabsLabel = (n: number): string => `${n} tab${n === 1 ? '' : 's'}`;

/** "Mirrored · 2 tabs attached" (the section shows it in capitals). */
export function modeLine(stored: ShellSessionMode, attachedClients: number | undefined): string {
  const n = attachedTabs(attachedClients);
  return `${modeLabel(effectiveMode(stored, n))} · ${tabsLabel(n)} attached`;
}

/** Only shells other than the default one and the tab's own can be deleted. */
export function canDeleteShell(id: string, currentId: string): boolean {
  return id !== DEFAULT_SHELL_SESSION_ID && id !== currentId;
}

/** No new shell at the limit. */
export const atShellLimit = (count: number): boolean => count >= MAX_SHELLS;

/** The inline confirm before a delete. */
export function deleteConfirmText(name: string, attachedClients: number): { question: string; detail: string } {
  const n = Math.max(0, attachedClients);
  const moving = n ? ` ${tabsLabel(n)} attached ${n === 1 ? 'goes' : 'go'} back to Main.` : '';
  return { question: `Delete shell "${name}"?`, detail: ` Its windows move to Main. No app is stopped.${moving}` };
}

/** Why the tab is on the default shell after boot (shellNotice()). */
export function noticeText(n: ShellNotice | null): string | null {
  if (!n) return null;
  return n.kind === 'deleted'
    ? 'The shell this tab showed was deleted. This tab is on Main now; its windows moved to Main.'
    : 'The shell this tab asked for is not available. This tab is on Main now.';
}

/** An API refusal as one line for the section; the server's own message when it is not one of ours. */
export function shellErrorText(err: unknown): string {
  if (err instanceof ShellSessionsError) {
    switch (err.code) {
      case 'SHELL_SESSION_LIMIT': return `At most ${MAX_SHELLS} shells. Delete one first.`;
      case 'SHELL_SESSION_NOT_FOUND': return 'That shell no longer exists.';
      case 'SHELL_SESSION_DEFAULT_PROTECTED': return 'Main cannot be deleted.';
      case 'SHELL_SESSION_INVALID_NAME': return `A name has at most ${MAX_SHELL_NAME} characters.`;
      case 'OS_SESSION_UNSUPPORTED': return 'New Session is not available yet.';
      default: return err.message || `Request failed (HTTP ${err.status}).`;
    }
  }
  return err instanceof Error && err.message ? err.message : 'Request failed.';
}
