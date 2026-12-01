// Pure address-bar logic shared by the page script and the API routes:
// what typed text means (a web address or an Aura ref) and the fuzzy ranking
// behind the suggestion dropdown. No DOM, no node imports — keep it that way
// so both sides can import it. Ported from the SteelAIBrowser omnibox. There
// is no search: Webviewer shows addresses, it does not look things up.
import { fileAddress, pathFromAddress } from './content-types.ts';

export type Classified =
  | { kind: 'url'; url: string }
  | { kind: 'aura'; ref: AuraRef };

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/;
const LOCALHOST = /^localhost(:\d+)?(\/.*)?$/i;
// Single-label intranet host with an explicit port (e.g. aura-shell:3000).
const HOST_PORT = /^[a-z0-9-]+:\d+([/?#].*)?$/i;
// host.tld with an alphabetic TLD of 2+ chars, optional port/path.
const DOMAIN = /^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?([/?#].*)?$/i;

// Decide what the address bar should do with typed text: an Aura ref, a web
// address or a cached file (`file:///notes/a.md`, or just `/notes/a.md`), or
// nothing (null: text with spaces, a bare word, another scheme). An Aura ref
// is checked first, so `com.aura.sentinel` is the app, not a site.
export function classifyInput(raw: string): Classified | null {
  const s = raw.trim();
  if (!s) return null;
  const ref = parseAuraRef(s);
  if (ref) return { kind: 'aura', ref };
  if (/^file:/i.test(s) || (s.startsWith('/') && !s.startsWith('//'))) {
    const path = pathFromAddress(s);
    return path ? { kind: 'url', url: fileAddress(path) } : null;
  }
  if (/^(about|data):/i.test(s)) return { kind: 'url', url: s };
  if (/^https?:\/\/\S+$/i.test(s)) return { kind: 'url', url: s };
  if (/\s/.test(s)) return null;
  // `host:port` would otherwise look like a scheme.
  if (SCHEME.test(s) && !/^[^:]+:\d+/.test(s)) return null;
  if (LOCALHOST.test(s) || IPV4.test(s) || HOST_PORT.test(s)) return { kind: 'url', url: 'http://' + s };
  if (DOMAIN.test(s)) return { kind: 'url', url: 'https://' + s };
  return null;
}

/** The web address typed text means, or null (an Aura ref, or not an address). */
export function resolveInput(raw: string): string | null {
  const c = classifyInput(raw);
  return c?.kind === 'url' ? c.url : null;
}

// ---- Aura refs -----------------------------------------------------------

/**
 * Aura refs typed into the address bar, the same shape MarkLayer takes
 * (io.lakner.marklayer src/auraRef.ts): an app id (`com.aura.sentinel`), an
 * instance id (`com.aura.terminal-13`) or an activity id (`…#a1`), optionally
 * with a path, and optionally written `aura:<ref>` to be explicit.
 *
 * An app cannot list the installed apps (GET /api/apps is owner-only), so a
 * bare dotted name counts as an Aura ref by its shape: reverse-DNS (first
 * label a top-level domain, at least three labels), or an instance/activity
 * suffix, which also makes a two-label id one (`dev.box#a1`, `dev.box-2`;
 * `aura:dev.box` for the bare app). Web hosts start with a name, not a TLD
 * (`docs.example.com`); type `https://…` to force a web address.
 */
export interface AuraRef {
  /** What the user typed, without `aura:` and the path. */
  ref: string;
  appId: string;
  /** `com.aura.terminal-13` for an instance or activity ref, else undefined. */
  instanceId?: string;
  /** `com.aura.terminal-13#a1` for an activity ref. */
  activityId?: string;
  path: string;
}

/** id (its last label may carry the instance's `-N`), then `#aN`, then a path. */
const REF_RE = /^([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+)(#a\d+)?(\/\S*)?$/i;
const TLD_FIRST = new Set(['com', 'io', 'org', 'net', 'dev', 'app', 'at', 'de', 'ch', 'eu', 'co', 'me', 'ai', 'sh', 'xyz', 'uk', 'us', 'fr', 'nl', 'se']);

export function parseAuraRef(raw: string): AuraRef | null {
  let s = raw.trim();
  const explicit = /^aura:(\/\/)?/i.test(s);
  if (explicit) s = s.replace(/^aura:(\/\/)?/i, '');
  const m = REF_RE.exec(s);
  if (!m) return null;
  const [, id, act, path] = m as unknown as [string, string, string | undefined, string | undefined];
  const split = /^(.*?)(-\d+)?$/.exec(id.toLowerCase())!;
  const appId = split[1]!;
  const inst = split[2];
  const first = appId.split('.')[0]!;
  if (!explicit && !inst && !act && (!TLD_FIRST.has(first) || appId.split('.').length < 3)) return null;
  const instanceId = inst || act ? `${appId}${inst ?? ''}` : undefined;
  return {
    ref: s.split('/')[0]!,
    appId,
    ...(instanceId ? { instanceId } : {}),
    ...(act ? { activityId: `${instanceId}${act.toLowerCase()}` } : {}),
    path: path ?? '/',
  };
}

// ---- fuzzy ranking -------------------------------------------------------

export interface Entry {
  url: string;
  title?: string;
  visitCount?: number;
  lastVisit?: number;
  bookmark?: boolean;
}

export function displayUrl(url: string): string {
  return url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
}

// Subsequence match of `q` in `text`. 0 = no match. Consecutive runs, word
// boundaries and a match at the very start all score higher.
export function fuzzyScore(q: string, text: string): number {
  if (!q) return 1;
  const t = text.toLowerCase();
  const query = q.toLowerCase();
  const idx = t.indexOf(query);
  if (idx === 0) return 100 + query.length * 3;
  if (idx > 0) return (/[\s/.\-_?=&]/.test(t[idx - 1]) ? 70 : 50) + query.length * 2;
  let score = 0, ti = 0, run = 0;
  for (const ch of query) {
    if (ch === ' ') continue;
    const found = t.indexOf(ch, ti);
    if (found < 0) return 0;
    run = found === ti ? run + 1 : 0;
    score += 1 + run * 2 + (found === 0 || /[\s/.\-_]/.test(t[found - 1]) ? 3 : 0);
    ti = found + 1;
  }
  return Math.min(score, 45);
}

// Chrome-ish frecency: visits matter, recent visits matter more.
export function frecency(e: Entry, now = Date.now()): number {
  const ageDays = e.lastVisit ? (now - e.lastVisit) / 86_400_000 : 365;
  const recency = ageDays < 1 ? 1 : ageDays < 7 ? 0.7 : ageDays < 30 ? 0.4 : 0.15;
  return Math.log2(1 + (e.visitCount ?? 1)) * 10 * recency + (e.bookmark ? 15 : 0);
}

export function rankEntries(q: string, entries: Entry[], limit = 8, now = Date.now()): Entry[] {
  const query = q.trim();
  const scored: { e: Entry; s: number }[] = [];
  for (const e of entries) {
    const host = displayUrl(e.url);
    const m = Math.max(fuzzyScore(query, host) * 1.2, fuzzyScore(query, e.title ?? ''), fuzzyScore(query, e.url) * 0.8);
    if (query && m <= 0) continue;
    scored.push({ e, s: m + frecency(e, now) });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x) => x.e);
}

// Inline-autocomplete candidate: the displayed URL of the best entry whose
// host starts with what was typed (only for plain prefixes, no spaces).
export function inlineCompletion(q: string, ranked: Entry[]): string | null {
  if (!q || /\s/.test(q)) return null;
  const lq = q.toLowerCase();
  for (const e of ranked) {
    const d = displayUrl(e.url);
    if (d.toLowerCase().startsWith(lq) && d.length > q.length) return d;
  }
  return null;
}
