/**
 * The launcher wizard's rules without the DOM (lib/newAppWizard.ts is the
 * dialog): the package name suggestion, the live checks and the equivalent
 * `aura dev` command. Pure, so tests run it and the dialog and the review
 * page can never disagree.
 */

/**
 * The package name rule of the server routes (`APP_ID_RE` in
 * pages/api/admin/clone-app.ts and scaffold.ts): reverse-domain, lowercase
 * letters and digits, every part starts with a letter, no dashes.
 */
export const APP_ID_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;

/** The display name's and description's limits in the dialog. */
export const NAME_MAX = 40;
export const DESC_MAX = 160;

/** What the checks compare against: every installed app, services included. */
export interface KnownApps {
  ids: ReadonlySet<string>;
  /** Lower-case display names. */
  names: ReadonlySet<string>;
}

/** The part of a name that may follow `local.`: letters and digits, starting with a letter. */
export function slugOf(name: string): string {
  const s = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
  return /^[a-z]/.test(s) ? s : s ? `app${s}` : '';
}

/** `local.<slug>`, with a number added while that id is taken. */
export function suggestId(name: string, known: KnownApps): string {
  const base = `local.${slugOf(name) || 'app'}`;
  let id = base;
  for (let n = 2; known.ids.has(id); n++) id = `${base}${n}`;
  return id;
}

/** The launch glyph suggested from a name: initials of up to three words, else its first three characters. */
export function glyphFor(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const g = words.length > 1 ? words.slice(0, 3).map((w) => w[0]).join('') : name.trim().slice(0, 3);
  return g.toUpperCase();
}

/** Lines kept, trailing spaces per line and blank ends dropped. */
export function cleanDescription(text: string): string {
  return text.split('\n').map((l) => l.trimEnd()).join('\n').trim();
}

export function nameProblem(name: string, known: KnownApps): string {
  const n = name.trim();
  if (!n) return 'Enter a display name.';
  if (known.names.has(n.toLowerCase())) return `An app named "${n}" already exists.`;
  return '';
}

export function idProblem(id: string, known: KnownApps): string {
  if (!id) return 'Enter a package name.';
  if (!APP_ID_RE.test(id)) return 'Use reverse-domain form, e.g. local.teamnotes: lowercase letters and digits, parts separated by dots, each starting with a letter.';
  if (known.ids.has(id)) return `${id} is already taken.`;
  return '';
}

/** The server counts UTF-16 units (`icon.length`), so the dialog does too. */
export function iconProblem(icon: string): string {
  const i = icon.trim();
  return i.length < 1 || i.length > 3 ? 'The launch icon needs 1 to 3 characters.' : '';
}

/** One shell word: bare when safe, `$'...'` with line breaks, else double quotes. */
export function shellWord(s: string): string {
  if (/^[A-Za-z0-9._,/:@-]+$/.test(s)) return s;
  if (s.includes('\n')) return `$'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
  return `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
}

const joinArgs = (parts: string[]) => parts.join(' \\\n  ');

export interface CloneChoice {
  sourceAppId: string;
  appId: string;
  name: string;
  icon: string;
  description: string;
  scope: 'user' | 'global';
  withData: boolean;
}

/** `aura dev clone`, flags as in its --help (packages/aura-cli/src/commands/dev-clone.ts). */
export function cloneCommand(c: CloneChoice): string {
  return joinArgs([
    `aura dev clone ${shellWord(c.sourceAppId)} ${shellWord(c.appId)}`,
    `--name ${shellWord(c.name)}`,
    `--icon ${shellWord(c.icon)}`,
    ...(c.description ? [`--description ${shellWord(c.description)}`] : []),
    `--scope ${c.scope}`,
    ...(c.withData ? ['--with-data'] : []),
    '--non-interactive',
  ]);
}

/** The clone route's body (pages/api/admin/clone-app.ts); other flags stay at the CLI's defaults. */
export function cloneBody(c: CloneChoice, dryRun: boolean): Record<string, unknown> {
  return {
    sourceAppId: c.sourceAppId,
    targetAppId: c.appId,
    scope: c.scope,
    manifest: { name: c.name, icon: c.icon, ...(c.description ? { description: c.description } : {}) },
    rewriteIds: true,
    withData: c.withData,
    ...(dryRun ? { dryRun: true } : {}),
  };
}
