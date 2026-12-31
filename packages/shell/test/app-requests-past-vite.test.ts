// An app's module requests never reach the dev shell's compiler (server/app-requests-past-vite.mjs): one of them
// failing there put Vite's error page over every open desktop (owner report, 2026-12-31).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
// @ts-expect-error plain JS module without declarations
import { appRequestsPastVite } from '../server/app-requests-past-vite.mjs';

// The Vite that Astro brings: the one the dev shell runs.
const viteOf = createRequire(createRequire(import.meta.url).resolve('astro/package.json'));
const { createServer } = await import(pathToFileURL(viteOf.resolve('vite')).href);

test('real Vite: an app module request below /api/ reaches the routes, a shell module is still compiled', async () => {
  const compiled: string[] = [];
  const server = await createServer({
    configFile: false, root: import.meta.dirname, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
    plugins: [
      { name: 'finds-everything', resolveId: (id: string) => (id.startsWith('/api/') || id.startsWith('/own') ? id : null), load: (id: string) => { compiled.push(id); return 'export default 1'; } },
      appRequestsPastVite(),
    ],
  });
  try {
    const ask = (url: string) => new Promise<string>((done) => {
      const res = { setHeader() {}, getHeader() {}, writeHead() {}, on() {}, once() {}, emit() {}, statusCode: 200, end: (b: unknown) => done(`vite: ${b}`) };
      server.middlewares.handle({ url, originalUrl: url, method: 'GET', headers: {}, on() {} } as never, res as never, (e?: Error) => done(e ? `error: ${e.message}` : 'routes'));
    });
    assert.equal(await ask('/api/proxy/x/src/pages/index.astro?astro&type=script&index=0&lang.ts'), 'routes');
    assert.equal(await ask('/api/proxy/x/src/a.ts'), 'routes');
    assert.match(await ask('/own.ts'), /^vite: export default 1/);
    // Vite's own error page would answer 'routes' here too: what counts is that it never compiled an app file.
    assert.deepEqual(compiled, ['/own.ts']);
  } finally { await server.close(); }
});

test('the dev shell uses it; a Vite without that middleware gets a warning, not a crash', () => {
  assert.match(readFileSync(new URL('../astro.config.mjs', import.meta.url), 'utf8'), /plugins: \[[^\]]*appRequestsPastVite\(\)/);
  const warned: string[] = [];
  appRequestsPastVite().configureServer({ middlewares: { stack: [] }, config: { logger: { warn: (m: string) => warned.push(m) } } })();
  assert.equal(warned.length, 1);
});
