/**
 * Dev shell only: keeps app requests out of the shell's own compiler.
 *
 * Vite's transform middleware runs before the shell's routes and compiles any
 * GET whose address looks like a module. An app page behind `/api/proxy/<id>/`
 * asks for exactly such addresses (`…/index.astro?astro&type=script&lang.ts`):
 * Vite took them for shell files, failed, and showed its full-page error on
 * every open desktop. Nothing below `/api/` is ever a shell module, so those
 * requests go straight on to the routes.
 *
 * App Hosts are not concerned: they are answered in front of Vite.
 */
const NAME = 'viteTransformMiddleware';

export function appRequestsPastVite() {
  return {
    name: 'aura-app-requests-past-vite',
    apply: 'serve',
    configureServer(server) {
      // The returned hook runs once Vite has installed its own middlewares.
      return () => {
        const layer = server.middlewares.stack.find((l) => l.handle?.name === NAME);
        if (!layer) {
          server.config.logger.warn(`[shell] ${NAME} not found: an app's module requests below /api/ may be compiled as shell files`);
          return;
        }
        const transform = layer.handle;
        layer.handle = function viteTransformMiddleware(req, res, next) {
          return String(req.url ?? '').startsWith('/api/') ? next() : transform(req, res, next);
        };
      };
    },
  };
}
