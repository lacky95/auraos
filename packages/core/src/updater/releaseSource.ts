/**
 * Where a checkout's remote points, as an address AuraOS uses without the owner's credentials: the update fetch of the
 * Developer layout, and the release source a switch to the Normal layout records (`aura/release/source.json`).
 */
import { execFileSync } from 'node:child_process';

/**
 * The remote to update `branch` from: the one it tracks when `git remote` lists it (it may be `.`, a bare address or a
 * removed one), else `origin`, else the first (it isn't always called origin).
 */
export function checkoutRemote(branch: string, ws = '/workspace'): { remote: string; url: string } | null {
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', ws, '-c', 'safe.directory=' + ws, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, encoding: 'utf-8' }).trim();
  let all: string[] = [];
  try { all = git('remote').split('\n').filter(Boolean); } catch { return null; }
  let tracked = '';
  try { tracked = git('config', '--get', `branch.${branch}.remote`); } catch { /* not tracking */ }
  const remote = [tracked, 'origin'].find((r) => all.includes(r)) ?? all[0];
  if (!remote) return null;
  try { return { remote, url: git('remote', 'get-url', remote) }; } catch { return null; }
}

/** `user@host:path` (git's scp form; the user may hold an `@`, so the last one counts); never a URL, whose user and port look alike (`https://u:t@host:8443/x`). */
const scpForm = (url: string): RegExpExecArray | null => (url.includes('://') ? null : /^[^/\s]+@([^@:/[\s]+):\/?(.+)$/.exec(url));

/**
 * The https form of an ssh remote: no sandbox has the user's SSH key, and for a public repository https reads the same
 * history anonymously. Any other address stays as it is, a user and token in it included (the fetch may need them).
 */
export function anonymousFetchUrl(url: string): string {
  const scp = scpForm(url);
  return scp ? `https://${scp[1]}/${scp[2]}` : url.replace(/^ssh:\/\/[^@/]+@/, 'https://');
}

/**
 * What a recorded release source may be: https, or a path on the data volume (the only one a release sees). No `@` in an
 * https address at all: whatever stands before one could be a user or token.
 */
const USABLE = /^(?:https:\/\/[A-Za-z0-9._~%+:/[\]-]+|\/data\/[A-Za-z0-9._~%+@:/[\]-]+)$/;
/**
 * An address whose user part can't be told apart from its path (a raw `/`, `?` or `#` before an `@`), or that only a URL
 * parser would accept (`http:x`): never recorded and never shown.
 */
const UNCLEAR = (raw: string): boolean => /^[^/]*[/\\]{2}[^/?#]*[/?#].*@/s.test(raw) || /^https?:(?!\/\/)/i.test(raw);

/**
 * A git address as it may be shown (status, approval, log): without user, password, query and fragment. One whose user
 * part can't be told apart is not shown at all. `git@host:path` keeps its `git`, the login every ssh host uses.
 */
export function shownRemote(url: string): string {
  const raw = url.trim();
  if (scpForm(raw)) return raw.replace(/^[^/\s]+@(?=[^@:/[\s]+:)/, (user) => (user === 'git@' ? user : ''));
  if (raw.startsWith('/')) return raw;
  if (UNCLEAR(raw) || (raw.includes('@') && !raw.includes('://'))) return 'an address that is not shown (it may hold a password)';
  return raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1').replace(/[?#][\s\S]*$/, '').trim();
}

/** The update check's line for a fetch that failed: git's first line repeats the address, so it is replaced there too. */
export function unreachable(fetchUrl: string, branch: string, message: string): string {
  const shown = shownRemote(fetchUrl);
  return `Could not reach ${shown} (${branch}): ${message.replaceAll(fetchUrl, shown).split('\n')[0]!}`;
}

/**
 * A checkout's remote as the release source of the Normal layout, or why it can't be one. Never a user or token: they
 * would be readable in source.json, in the updater's arguments and in the release status. A refusal names the
 * condition and the remote (`name`), never the address's credentials.
 */
export function releaseSourceUrl(remote: string | null | undefined, name = 'origin'): { ok: true; url: string } | { ok: false; reason: string } {
  const raw = (remote ?? '').trim();
  const no = (why: string): { ok: false; reason: string } => ({ ok: false,
    reason: `${why} In the Normal layout AuraOS updates itself from this address, so it would get no updates. ${raw ? `Give the checkout's remote ${name} an https address (git remote set-url ${name} https://…)` : 'Add one with an https address (git remote add origin https://…)'}, then switch again.` });
  if (!raw) return no('The checkout has no git remote.');
  if (UNCLEAR(raw)) return no("The checkout's git remote is not an address AuraOS can use.");
  const shown = shownRemote(raw);
  const done = (url: string): { ok: true; url: string } | { ok: false; reason: string } =>
    (USABLE.test(url) && !/\/\.\.?(\/|$)/.test(url) ? { ok: true, url } : no("The checkout's git remote is not an address AuraOS can use."));
  const scp = scpForm(raw);
  if (scp) return done(`https://${scp[1]}/${scp[2]}`);
  if (raw.startsWith('/') || /^file:\/\//i.test(raw)) {
    const path = raw.replace(/^file:\/\/(localhost)?/i, '');
    return path.startsWith('/data/') ? done(path) : no(`The checkout's git remote is a directory of this host (${shown}), which a release does not see.`);
  }
  let u: URL;
  try { u = new URL(raw); } catch { return no("The checkout's git remote is not an address AuraOS can use."); }
  if (u.protocol === 'ssh:') {
    if (u.port && u.port !== '22') return no(`The checkout's git remote uses ssh on its own port (${shown}): the https address of that server can't be derived from it.`);
    return done(`https://${u.hostname}${u.pathname}`);
  }
  if (u.protocol === 'http:') return no(`The checkout's git remote is not encrypted (${shown}).`);
  if (u.protocol !== 'https:') return no(`The checkout's git remote is no https address${raw.includes('://') ? ` (${u.protocol})` : ''}.`);
  if (u.search || u.hash) return no(`The checkout's git remote has parameters after its path (${shown}).`);
  if (u.pathname === '/') return no(`The checkout's git remote names no repository (${shown}).`);
  return done(`https://${u.host}${u.pathname}`);
}
