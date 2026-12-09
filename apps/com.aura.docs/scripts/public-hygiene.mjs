#!/usr/bin/env node
// Public hygiene of the product docs (DOCS-1 W2). The docs describe the shipped AuraOS for its users; internal
// planning labels (decision ids, phases, trains, owner dates), private hosts and apps, the shell's container name,
// private addresses and superseded domain terms (`stale-term`) do not belong there. `scan()` counts them per page and rule; test/public-hygiene.test.mjs fails
// on a count above test/public-hygiene-baseline.json and only reports a count below it. The baseline only shrinks:
// after removing hits run `node scripts/public-hygiene.mjs --update` (in apps/com.aura.docs) and commit it.
// `stripLabels()` removes decision/phase labels from source-comment text; gen-reference.mjs uses it, so the
// generated reference pages stay clean whatever the code comments say.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../fumadocs-site/content/docs', import.meta.url));
export const BASELINE = fileURLToPath(new URL('../test/public-hygiene-baseline.json', import.meta.url));

/** Example addresses the docs may use (RFC 5737/1918 examples used consistently across pages). */
const EXAMPLE_IPS = new Set(['10.0.0.2', '10.0.0.0', '192.168.1.10', '172.16.0.0', '10.0.0.0/8', '192.168.0.0', '172.16.0.0']);

/** Rule → what it denies. Each regex is global; a match is one hit. */
export const RULES = {
  // Decision ids: D9, D17, D108, D117.6, D107-a.
  'decision-id': /\bD\d{1,3}(?:[.-][0-9a-z]+)?\b/g,
  // Phases, trains, streams, tracks and release-train ids: Phase 6b, stream T, Track P, R1.1, 5-main, BT-I, P5-3.
  'phase-label': /\b(?:Phase|phase|stream|train|Track|track) [0-9][0-9A-Za-z.]*\b|\b(?:Phase|stream|Track) [A-Z]\b|\b5-main\b|\bBT-I\b|\bR[1-9](?:\.\d+)?\b|\bRQ\d+\b|\bR-[A-Z]\b|\bP\d-\d+\b|\b6B\.SDK\b/g,
  // Owner decision dates and "owner decision" references.
  'owner-date': /\b[Oo]wner(?:-acknowledged| decision| policy| approved| answer)?[^.\n)]{0,24}\b20\d\d-\d\d-\d\d\b|\b[Oo]wner decision (?:[A-Z]\d*|[A-Z]-[A-Z]|Phase \d+)\b|\b[Oo]wner Q\d+\b/g,
  // Private hosts, accounts and apps.
  'private-ref': /lakner|lacky95|\bat\.oebb\b|\boebb\b|\bbuild-vm\d*\b|\bpve0\d\b/gi,
  // The shell's container name in a host command (it is aura-<scope>-shell; `aura-shell` is only the DNS alias).
  'container-name': /\bdocker(?: compose)? (?:exec|restart|logs|inspect|stop|start|cp|top)(?: -{1,2}[\w=-]+)* aura-shell\b/g,
  // Private IPv4 literals other than the shared examples.
  'private-ip': /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?:\/\d+)?\b/g,
  // Superseded domain terms (DOMAIN-LANGUAGE-AUDIT-1). The owner grants, not "an admin" (the shared admin
  // credential is gone; owner authority); user-scope/system-app overlays were removed (patches replace them); the
  // user scope lives under the owner's user id, not a fixed `default`; every app has its own App Home, not one
  // shared home; the default runtime is `container`, not PRoot.
  'stale-term': /\b(?:an|the) admin grants?\b|\b(?:granted|created) by an admin\b|(?<!aura )\badmin (?:grants|trail)\b|\b(?:per-user|user-scope|system-app) overlays?\b|\/data\/scopes\/users\/default\b|\bone home shared\b|\bshared by every app\b|`?proot`? \(default\)/gi,
  // Future wording outside a "Beta: planned" or "Known limitation" callout: planned work presented in prose.
  'planned-wording': /\b(?:not yet(?! `)|planned(?! restart| or approved)|coming soon|in a later (?:release|phase)|will (?:arrive|land|follow|come)|arrives with)\b/gi,
};

/** The text a rule looks at: frontmatter and generated-file headers stay in; Beta/Known-limitation callouts are
 *  removed for `planned-wording` only (that is where planned work belongs). */
function textFor(rule, text) {
  if (rule !== 'planned-wording') return text;
  return text.replace(/<Callout[^>]*title="(?:Beta: planned[^"]*|Known limitation[^"]*)"[^>]*>[\s\S]*?<\/Callout>/g, '');
}

/** Hits per rule in one page's text. */
export function scanText(text) {
  const out = {};
  for (const [rule, re] of Object.entries(RULES)) {
    let n = 0;
    for (const m of textFor(rule, text).matchAll(re)) {
      if (rule === 'private-ip' && EXAMPLE_IPS.has(m[0])) continue;
      n++;
    }
    if (n) out[rule] = n;
  }
  return out;
}

export function pages(dir = ROOT) {
  return readdirSync(dir).sort().flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? pages(p) : p.endsWith('.mdx') ? [p] : [];
  });
}

/** `{ "<page>": { "<rule>": count } }` for every page with a hit. */
export function scan() {
  const out = {};
  for (const p of pages()) {
    const hits = scanText(readFileSync(p, 'utf8'));
    if (Object.keys(hits).length) out[relative(ROOT, p)] = hits;
  }
  return out;
}

/** What is above the baseline (new) and below it (paid off: shrink the baseline). */
export function ratchet(counts, baseline) {
  const over = [], under = [];
  for (const [page, rules] of Object.entries(counts)) {
    for (const [rule, count] of Object.entries(rules)) {
      const allowed = baseline[page]?.[rule] ?? 0;
      if (count > allowed) over.push({ page, rule, count, allowed });
    }
  }
  for (const [page, rules] of Object.entries(baseline)) {
    for (const [rule, allowed] of Object.entries(rules)) {
      const count = counts[page]?.[rule] ?? 0;
      if (count < allowed) under.push({ page, rule, count, allowed });
    }
  }
  return { over, under };
}

export const readBaseline = () => JSON.parse(readFileSync(BASELINE, 'utf8')).pages;

// A decision/phase label as it appears in source comments and older pages.
const LABEL = String.raw`(?:D\d{1,3}(?:[.-][0-9a-z]+)?(?: (?:[A-Z]{1,2}-?\d+|OQ-\d+|D-\d+))*|R\d(?:\.\d+)?|RQ\d+|R-[A-Z]|P\d-\d+|[Pp]hase \d+[a-z]?|6B\.SDK|Track [A-Z]|stream [A-Z]|owner(?: decision)?(?: [A-Z][\w-]*)? \d{4}-\d\d-\d\d|owner decision [A-Z][\w-]*|owner Q\d+|Q\d+|\d\.\d{2})`;
const SEP = String.raw`(?:,\s*|;\s*|\s+and\s+|\s+)`;

/** Text with decision/phase labels removed: a parenthesis of labels only goes; labels leading or trailing a
 *  parenthesis go with their separator; a sentence that is only a label goes. Other wording is kept. */
export function stripLabels(text) {
  return String(text)
    .replace(/\bthe D\d{2,3} registry\b/g, 'the registry')
    .replace(/\([Pp]hase \d+[a-z]? rename\)/g, '(renamed)')
    .replace(new RegExp(String.raw`\s*\((?:${LABEL}${SEP}?)+\)`, 'g'), '')
    .replace(new RegExp(String.raw`\((?:${LABEL}(?:,\s*|;\s*|:\s*))+`, 'g'), '(')
    .replace(new RegExp(String.raw`(?:,\s*|;\s*)(?:${LABEL}${SEP}?)+\)`, 'g'), ')')
    .replace(new RegExp(String.raw`(^|[.!?|]\s+)(?:${LABEL}${SEP}?)+\.(?:\s+|$)`, 'g'), '$1');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const counts = scan();
  if (process.argv.includes('--update')) {
    const prior = (() => { try { return readBaseline(); } catch { return {}; } })();
    const { over } = ratchet(counts, prior);
    if (over.length && !process.argv.includes('--allow-growth')) {
      for (const o of over) console.error(`above baseline: ${o.page} ${o.rule} ${o.count} (baseline ${o.allowed})`);
      console.error('The baseline only shrinks. Remove the new hits instead.');
      process.exit(1);
    }
    writeFileSync(BASELINE, JSON.stringify({
      note: 'Public-hygiene debt per docs page and rule (scripts/public-hygiene.mjs). It only shrinks: `node scripts/public-hygiene.mjs --update` after removing hits.',
      pages: counts,
    }, null, 2) + '\n');
    const total = Object.values(counts).reduce((a, r) => a + Object.values(r).reduce((x, y) => x + y, 0), 0);
    console.log(`public-hygiene baseline written: ${total} hits in ${Object.keys(counts).length} pages`);
  } else {
    for (const [p, r] of Object.entries(counts)) console.log(p, JSON.stringify(r));
  }
}
