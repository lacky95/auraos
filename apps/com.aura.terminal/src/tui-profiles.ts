/**
 * Program profiles — DATA, not logic (TM-18).
 *
 * The terminal MCP understands screens through generic detectors in
 * screen-summary.ts (selection menus, typed-number menus, yes/no prompts,
 * input lines, busy hints). Nothing there branches on a program's name.
 *
 * This table only decides the `program` LABEL a summary reports, plus a
 * coarse `role` for programs whose screen has no generic shape to detect
 * (an editor or a pager looks like arbitrary text). To teach the MCP about
 * another program, add a row here; never add a name check to a detector.
 *
 * Node builtins only: the tests import this file under --experimental-strip-types.
 */

/** What a program is for, when its screen alone does not say: drives the `pager` / `editor` states. */
export type ProgramRole = 'editor' | 'pager' | 'repl';

export interface ProgramProfile {
  /** Label reported as `program`; omitted = the foreground command's own name. */
  program?: string;
  role?: ProgramRole;
  /** Foreground command names (lower-cased) that are this program. */
  commands: RegExp;
}

/**
 * First match wins. Shells are recognised before this table (screen-summary.ts
 * `isShellCommand`). Generic program classes only (D96): no row recognises a
 * particular product; an app that wants to know which product runs in a
 * session asks the program itself (session events, session-events.ts).
 */
export const PROGRAM_PROFILES: readonly ProgramProfile[] = [
  { role: 'editor', commands: /^(n?vim?|vi|nano|emacs|micro|hx)$/ },
  { role: 'pager', commands: /^(less|more|man|most)$/ },
  { program: 'python', role: 'repl', commands: /^python\d*(\.\d+)?$/ },
];

/** The profile for a foreground command, or null. */
export function profileFor(cmd: string): ProgramProfile | null {
  return PROGRAM_PROFILES.find((p) => p.commands.test(cmd)) ?? null;
}

/** The `program` label for a non-shell command. */
export function programLabel(cmd: string): { program: string; role: ProgramRole | null } {
  const p = profileFor(cmd);
  return { program: p?.program ?? (cmd || 'unknown'), role: p?.role ?? null };
}
