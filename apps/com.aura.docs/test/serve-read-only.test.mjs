// A release is mounted read-only: serving the finished build writes nothing into the app. The config is loaded the way
// `next start` and `next build` load it (Next's own loader), in a copy of the site without its .source/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SITE = new URL('../fumadocs-site/', import.meta.url).pathname;
const LOAD = `
  const { default: loadConfig } = await import(process.argv[1]);
  const c = await (loadConfig.default ?? loadConfig)(process.argv[2], process.cwd());
  process.stdout.write('\\n' + JSON.stringify({ distDir: c.distDir, flush: c.experimental.isrFlushToDisk, mdx: '*.{md,mdx}' in (c.turbopack?.rules ?? {}) }));
`;

/** Loads next.config.mjs for `phase` in a fresh copy; the answer and the files that appeared. */
function load(phase) {
  const root = mkdtempSync(join(tmpdir(), 'docs-serve-'));
  try {
    const dir = join(root, 'apps/com.aura.docs/fumadocs-site');
    mkdirSync(join(dir, 'content/docs'), { recursive: true });
    for (const f of ['next.config.mjs', 'source.config.ts', 'package.json', 'tsconfig.json', 'content/docs/index.mdx']) cpSync(join(SITE, f), join(dir, f));
    symlinkSync(join(SITE, 'node_modules'), join(dir, 'node_modules'));
    const before = readdirSync(dir).sort();
    const { _FUMADOCS_MDX, ...env } = process.env;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', LOAD, join(realpathSync(join(SITE, 'node_modules/next')), 'dist/server/config.js'), phase],
      { cwd: dir, encoding: 'utf8', env: { ...env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' } });
    return { config: JSON.parse(out.slice(out.lastIndexOf('\n'))), added: readdirSync(dir).filter((n) => !before.includes(n)), source: existsSync(join(dir, '.source/server.ts')) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('next start: the config writes nothing, and rendered pages are not kept on disk', () => {
  const r = load('phase-production-server');
  assert.deepEqual(r.added, []);
  assert.deepEqual(r.config, { distDir: '.next', flush: false, mdx: false });
});

test('next build and next dev: the MDX wrapper is there and generates .source', () => {
  for (const phase of ['phase-production-build', 'phase-development-server']) {
    const r = load(phase);
    assert.equal(r.source, true, phase);
    assert.equal(r.config.mdx, true, phase);
  }
});
