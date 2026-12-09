// Every docs page's frontmatter is plain YAML that fumadocs (fumaMatter) can parse. One unquoted value with
// `: ` in it ("… the owner's grant: apps.view …") failed the whole `next build`, and serve.mjs exits when the
// boot build fails, so Docs (and its MCP) was down until the page was fixed (D104, VM run 20261127-154357-vm).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../fumadocs-site/content/docs', import.meta.url));
const pages = [];
const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.mdx')) pages.push(p); } };
walk(root);

/** Why a `key: value` line is not a safe plain YAML scalar, or null. */
export function frontmatterLineProblem(line) {
  const m = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(line);
  if (!m) return line.trim() === '' || /^\s/.test(line) || line.startsWith('#') ? null : 'not a `key: value` line';
  const v = (m[2] ?? '').trim();
  if (!v || /^(["']).*\1$/.test(v) || /^[|>][-+]?$/.test(v) || /^\[.*\]$/.test(v) || /^\{.*\}$/.test(v)) return null;
  if (/: /.test(v) || / #/.test(v)) return `unquoted value with ": " or " #": quote it`;
  if (/^[&*!%@`>|{}[\],#?-]/.test(v)) return 'unquoted value starts with a YAML indicator: quote it';
  return null;
}

test('the rule: plain values pass, a colon-space in an unquoted value does not', () => {
  assert.equal(frontmatterLineProblem('title: App composition'), null);
  assert.equal(frontmatterLineProblem('description: "with the owner\'s grant: apps.view"'), null);
  assert.match(frontmatterLineProblem('description: with the owner\'s grant: apps.view') ?? '', /quote it/);
});

test('every docs page has parseable frontmatter', () => {
  assert.ok(pages.length > 10, 'the docs pages were found');
  const bad = [];
  for (const p of pages) {
    const fm = /^---\n([\s\S]*?)\n---/.exec(readFileSync(p, 'utf8'));
    if (!fm) continue;
    for (const [i, line] of fm[1].split('\n').entries()) {
      const why = frontmatterLineProblem(line);
      if (why) bad.push(`${p.slice(root.length + 1)}:${i + 2}: ${why}`);
    }
  }
  assert.deepEqual(bad, []);
});

// Status markers (DOCS-1 W2; the schema is in fumadocs-site/source.config.ts, the page shows them under the
// description, and the MCP returns them). `status` says what the page describes; `verified` names the release and
// commit its facts were last checked against: "<version> @ <commit>".
export const PAGE_STATUS = ['alpha', 'beta-planned', 'deprecated', 'internal-draft'];
// Pages a feature branch owns until it merges (their markers land with W6). This list only shrinks.
const STATUS_PENDING = new Set(['installation.mdx', 'developer-mode.mdx', 'infrastructure-configuration.mdx',
  'alpha/security-model.mdx', 'install-corporate-network.mdx']);

const fields = (p) => {
  const fm = /^---\n([\s\S]*?)\n---/.exec(readFileSync(p, 'utf8'));
  return Object.fromEntries((fm ? fm[1].split('\n') : []).map((l) => /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(l))
    .filter(Boolean).map((m) => [m[1], m[2].replace(/^(["'])(.*)\1$/, '$2')]));
};

test('every page carries a status marker; verified names a release and a commit', () => {
  const bad = [];
  for (const p of pages) {
    const rel = p.slice(root.length + 1);
    const f = fields(p);
    if (STATUS_PENDING.has(rel)) {
      if (f.status) bad.push(`${rel}: has a status now: remove it from STATUS_PENDING`);
      continue;
    }
    if (!PAGE_STATUS.includes(f.status)) bad.push(`${rel}: status must be one of ${PAGE_STATUS.join(', ')} (got ${f.status ?? 'none'})`);
    if (f.verified !== undefined && !/^\d+\.\d+\.\d+(?:-[\w.]+)? @ [0-9a-f]{7,40}$/.test(f.verified)) bad.push(`${rel}: verified must be "<version> @ <commit>"`);
    if (f.status === 'beta-planned' && f.verified) bad.push(`${rel}: a beta-planned page has nothing shipped to verify`);
  }
  assert.deepEqual(bad, []);
});

test('the frontmatter test and source.config.ts list the same statuses', () => {
  const cfg = readFileSync(new URL('../fumadocs-site/source.config.ts', import.meta.url), 'utf8');
  const m = /PAGE_STATUS = \[([^\]]*)\]/.exec(cfg);
  assert.deepEqual(m?.[1].split(',').map((s) => s.trim().replace(/'/g, '')).filter(Boolean), PAGE_STATUS);
});
