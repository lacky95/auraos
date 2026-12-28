/**
 * Where a checkout's remote points, as an address AuraOS uses without the owner's credentials: the update fetch of the
 * Developer layout, and the release source a switch to the Normal layout records (`aura/release/source.json`).
 */
import { execFileSync } from 'node:child_process';
import { withoutCredentials } from '../patches/index.js';

/** The remote to update `branch` from: the one it tracks, else `origin`, else the first (it isn't always called origin). */
export function checkoutRemote(branch: string, ws = '/workspace'): { remote: string; url: string } | null {
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', ws, '-c', 'safe.directory=' + ws, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, encoding: 'utf-8' }).trim();
  let remote = '';
  try { remote = git('config', '--get', `branch.${branch}.remote`); } catch { /* not tracking */ }
  if (!remote) {
    let all: string[] = [];
    try { all = git('remote').split('\n').filter(Boolean); } catch { return null; }
    remote = all.includes('origin') ? 'origin' : (all[0] ?? '');
  }
  if (!remote) return null;
  try { return { remote, url: git('remote', 'get-url', remote) }; } catch { return null; }
}

/** `user@host:path` (git's scp form); never a URL, whose user and port look alike (`https://u:t@host:8443/x`). */
const scpForm = (url: string): RegExpExecArray | null => (url.includes('://') ? null : /^[^@/\s]+@([^:/\s]+):\/?(.+)$/.exec(url));

/**
 * The https form of an ssh remote: no sandbox has the user's SSH key, and for a public repository https reads the same
 * history anonymously. Any other address stays as it is, a user and token in it included (the fetch may need them).
 */
export function anonymousFetchUrl(url: string): string {
  const scp = scpForm(url);
  return scp ? `https://${scp[1]}/${scp[2]}` : url.replace(/^ssh:\/\/[^@/]+@/, 'https://');
}

/** What a recorded release source may be: https without user, or a path on the data volume (the only one a release sees). */
const USABLE = /^(?:https:\/\/|\/data\/)[A-Za-z0-9._~%+@:/[\]-]+$/;

/**
 * A checkout's remote as the release source of the Normal layout, or why it can't be one. Never a user or token: they
 * would be readable in source.json, in the updater's arguments and in the release status. A refusal names the
 * condition, never the address's credentials.
 */
export function releaseSourceUrl(remote: string | null | undefined): { ok: true; url: string } | { ok: false; reason: string } {
  const raw = (remote ?? '').trim();
  const no = (why: string): { ok: false; reason: string } => ({ ok: false,
    reason: `${why} In the Normal layout AuraOS updates itself from this address, so it would get no updates. Give the checkout's remote an https address (git remote set-url origin https://…, or git remote add origin https://… when it has none), then switch again.` });
  if (!raw) return no('The checkout has no git remote.');
  const shown = withoutCredentials(raw).replace(/[?#].*$/, '');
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
  if (u.protocol !== 'https:') return no(`The checkout's git remote is no https address (${u.protocol}).`);
  if (u.search || u.hash) return no(`The checkout's git remote has parameters after its path (${shown}).`);
  if (u.pathname === '/') return no(`The checkout's git remote names no repository (${shown}).`);
  return done(`https://${u.host}${u.pathname}`);
}
