/**
 * com.aura.native-terminal: the web side of a native app (Aura Native).
 *
 * The app's manifest names `nativeApp: "foot"`. A Web Shell running in a
 * native host with ADI presentation shows each activity of this app as that
 * native window and never loads this page. Everywhere else (any ordinary
 * browser) the activity's window loads `/`, which says a native host is
 * needed. The server only answers the lifecycle contract and that page:
 * pure node:http, no dependencies (same lifecycle rules as com.aura.registry).
 */

const http = require('node:http');
const { createHash, timingSafeEqual } = require('node:crypto');

const APP_ID      = process.env.APP_ID          || 'com.aura.native-terminal';
const INSTANCE_ID = process.env.APP_INSTANCE_ID || APP_ID;
const APP_PORT    = Number(process.env.APP_PORT || 4091);
const startedAt   = Date.now();

function stampIdentity(res) {
  res.setHeader('X-Aura-App-Id', APP_ID);
  res.setHeader('X-Aura-Instance-Id', INSTANCE_ID);
}

function reply(res, status, type, body) {
  stampIdentity(res);
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}
const json = (res, status, body) => reply(res, status, 'application/json', JSON.stringify(body));

// The kernel's per-start lifecycle secret: every /api/lifecycle/* call needs
// it in `x-aura-lifecycle`, except a health probe that sends no token.
const LIFECYCLE_TOKEN = process.env.AURA_LIFECYCLE_TOKEN || '';
const sha256 = (v) => createHash('sha256').update(String(v)).digest();

function lifecyclePathOf(url) {
  let p;
  try { p = decodeURIComponent(url.split(/[?#]/, 1)[0]); }
  catch { return /^[/\\]+api[/\\]/i.test(url) ? '/api/lifecycle/?' : null; }
  p = new URL(`/${p.replace(/\\/g, '/')}`.replace(/\/{2,}/g, '/'), 'http://h').pathname.toLowerCase().replace(/\/+$/, '');
  return p === '/api/lifecycle' || p.startsWith('/api/lifecycle/') ? p : null;
}

function lifecycleRefused(req, route) {
  if (!LIFECYCLE_TOKEN) return false;
  const presented = req.headers['x-aura-lifecycle'];
  if (presented === undefined) return route !== '/api/lifecycle/health';
  return typeof presented !== 'string' || !timingSafeEqual(sha256(presented), sha256(LIFECYCLE_TOKEN));
}

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Terminal (native)</title>
  <link rel="stylesheet" href="/api/os/theme.css" />
  <style>
    body { margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
           background: var(--aura-color-bg); color: var(--aura-color-text); font-family: var(--aura-font-mono, monospace); }
    .notice { max-width: 34em; padding: 24px; border: 1px solid var(--aura-color-border); background: var(--aura-color-surface); }
    .notice h1 { margin: 0 0 12px; font-size: 0.9rem; letter-spacing: 0.1em; color: var(--aura-color-primary); }
    .notice p { margin: 0; font-size: 0.8rem; line-height: 1.5; color: var(--aura-color-text-dim); }
  </style>
</head>
<body>
  <div class="notice">
    <h1>NATIVE HOST REQUIRED</h1>
    <p>This window shows a native application of the machine AuraOS runs on.
       It needs the AuraOS desktop running in a native host (Aura Native).
       In a browser there is nothing to show here.</p>
  </div>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  const route = lifecyclePathOf(url);
  if (route !== null) {
    if (lifecycleRefused(req, route)) return json(res, 401, { ok: false, error: 'lifecycle-token-required' });
    if (req.method === 'GET' && route === '/api/lifecycle/health') {
      return json(res, 200, { ok: true, appId: APP_ID, instanceId: INSTANCE_ID, uptimeSec: Math.round((Date.now() - startedAt) / 1000) });
    }
    if (req.method === 'POST') return json(res, 200, { ok: true });   // every hook is a no-op
    return json(res, 404, { ok: false });
  }
  if (req.method === 'GET' || req.method === 'HEAD') return reply(res, 200, 'text/html; charset=utf-8', PAGE);
  return json(res, 405, { ok: false });
});

server.listen(APP_PORT, '0.0.0.0', () => {
  console.log(`[native-terminal] listening on :${APP_PORT} (${APP_ID} ${INSTANCE_ID})`);
});
