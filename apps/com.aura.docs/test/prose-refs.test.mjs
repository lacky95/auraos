// The commands and shell routes the docs name exist (DOCS-1 W4, scripts/prose-refs.mjs): every `aura …` in inline
// code or at the start of a code-block line resolves in the CLI's command tree (scripts/cli-tree.json, which the
// CLI suite keeps equal to the real tree), and every `/api/…` in inline code matches a route file of the shell.
// A renamed or removed command or route fails here on every page that still names it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, routeExists, shellRoutes } from '../scripts/prose-refs.mjs';
import { resolveCommand } from '../scripts/reference-cli.mjs';

/** Mentions that do not resolve on purpose, `<page>: <text>` → why. Shrink-only: a stale entry fails too. */
const ALLOWED = {
  'cli-reference.mdx: aura admin login': 'named as removed ("are gone")',
  'bring-your-own-runtime.mdx: /api/status': "an app's own route in an example",
  'building-for-app-hosts.mdx: /api/save': "an app's own route in an example",
  'interfaces.mdx: /api/transcribe': "an app's own route in an example",
  'onboard-existing-apps.mdx: /api/x': "an app's own route in an example",
  'sidecars/os-managed.mdx: /api/pb': "a sidecar's own route in an example",
  // Known drift, fixed with the deep-dive pages (DOCS-AUDIT W5); remove the entry with the fix.
  'deep-dive/content-providers-and-intents.mdx: /api/intents/resolve': 'known drift: no such route (W5)',
};

const key = (line) => line.replace(/:\d+: /, ': ').replace(/ \(.*\)$/, '');

test('every aura command and shell route named in the docs exists (or is listed with a reason)', () => {
  const { commands, routes } = check();
  const found = [...commands, ...routes];
  const unexpected = found.filter((l) => !(key(l) in ALLOWED));
  const keys = new Set(found.map(key));
  const stale = Object.keys(ALLOWED).filter((k) => !keys.has(k));
  assert.deepEqual({ unexpected, stale }, { unexpected: [], stale: [] });
});

test('the resolvers (sanity)', () => {
  assert.equal(resolveCommand(['release', 'activate', '<id>']), null);
  assert.equal(resolveCommand(['get', 'inst']), null);
  assert.equal(resolveCommand(['start|stop|restart', 'app']), null);
  assert.equal(resolveCommand(['restart', 'os']), null);
  assert.match(resolveCommand(['upgrade']), /no command 'aura upgrade'/);
  assert.match(resolveCommand(['release', 'activat']), /no command 'aura release activat'/);
  assert.match(resolveCommand(['get', 'nope']), /no resource 'nope'/);
  const routes = shellRoutes();
  assert.ok(routeExists('/api/admin/release/activate', routes));
  assert.ok(routeExists('/api/instances/<id>/mounts', routes) || routeExists('/api/instances/:id/…', routes));
  assert.ok(!routeExists('/api/intents/resolve', routes));
});
