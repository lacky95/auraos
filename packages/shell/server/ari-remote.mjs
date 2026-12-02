/**
 * The remote ARI provider endpoint: `WS /api/os/runtimes/remote`, subprotocol
 * `aura.ari.remote.v1` (core runtimes/remote; ADR 0053/0058 of the native
 * host). Transport only: a remote runtime provider (for example a native
 * host's application provider) dials in over ONE persistent connection, and
 * the kernel's `RemoteRuntimeHub` (AppManager `remoteRuntimes`) runs the
 * handshake, the enrollment and every ARI call. Surface `ari-remote` in
 * src/lib/access/surfaceManifest.ts.
 *
 * Who: anyone may open the socket (rule `public`); nothing happens before the
 * provider proves its enrolled Ed25519 key with a fresh signed challenge, or
 * enrolls one with a one-time host-operator code for exactly
 * `runtime.enroll:<runtime>` (`aura runtime enroll-code <runtime>`, a host
 * command inside the master container). The operator ticket is claimed here,
 * by the server layer, which owns the tickets; the kernel decides. No user
 * session, cookie or Origin is involved: a browser page never speaks this.
 *
 * Frames: text only, one JSON object each, at most REMOTE_MAX_FRAME; binary
 * frames end the connection. Heartbeat: a ping every 25 s, a silent peer is
 * terminated (the kernel then marks the runtime unavailable, instances
 * unknown).
 */
import { WebSocketServer } from 'ws';
import { reportSurface, requestIdentity } from './access-bridge.mjs';

export const ARI_REMOTE_PATH = /^\/api\/os\/runtimes\/remote(?:\?.*)?$/;
export const ARI_REMOTE_SUBPROTOCOL = 'aura.ari.remote.v1';
const SUBJECT = 'ari-remote';
const MAX_FRAME = 1024 * 1024;
const PING_MS = 25_000;

const core = () => import('@aura/core');

/** The running shell's side. Tests pass their own. */
export const liveAriRemoteDeps = {
  hub: async () => (await core()).getAppManager().remoteRuntimes,
  claimOperatorCode: async (code, subject) => {
    const t = await (await core()).getAuthServices().setupTickets.claim(code, 'operator');
    return t !== null && t.subject === subject;
  },
  report: (observation) => reportSurface(observation),
};

function refuse(socket, status, text) {
  try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ }
}

export function attachAriRemote(httpServer, deps = liveAriRemoteDeps) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME,
    handleProtocols: (offered) => (offered.has(ARI_REMOTE_SUBPROTOCOL) ? ARI_REMOTE_SUBPROTOCOL : false),
  });
  httpServer.on('upgrade', (req, socket, head) => {
    if (!ARI_REMOTE_PATH.test(req.url ?? '')) return;
    void upgrade(req, socket, head, wss, deps).catch((err) => {
      console.warn('[ari-remote] upgrade failed:', err instanceof Error ? err.message : String(err));
      try { socket.destroy(); } catch { /* gone */ }
    });
  });
  return wss;
}

async function upgrade(req, socket, head, wss, deps) {
  const identity = requestIdentity(req);
  const report = (status) => deps.report({ subject: SUBJECT, method: 'UPGRADE', appId: null, status, identity });
  const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
  // A browser page never speaks this protocol: a request carrying an Origin is refused.
  if (!offered.includes(ARI_REMOTE_SUBPROTOCOL) || req.headers.origin !== undefined) { report(400); return refuse(socket, 400, 'Bad Request'); }
  const hub = await deps.hub().catch(() => null);
  if (!hub) { report(503); return refuse(socket, 503, 'Service Unavailable'); }
  wss.handleUpgrade(req, socket, head, (ws) => {
    report(101);
    serve(ws, hub, deps);
  });
}

function serve(ws, hub, deps) {
  const messages = [];
  const closers = [];
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    clearInterval(hb);
    for (const c of closers.splice(0)) { try { c(); } catch { /* the kernel's handler */ } }
  };
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const hb = setInterval(() => {
    if (!alive) { try { ws.terminate(); } catch { /* gone */ } return; }
    alive = false;
    try { ws.ping(); } catch { /* gone */ }
  }, PING_MS);
  hb.unref?.();
  ws.on('message', (data, isBinary) => {
    if (isBinary) { try { ws.close(4000, 'bad-request'); } catch { /* gone */ } return; }
    const text = String(data);
    for (const l of [...messages]) { try { l(text); } catch (err) { console.warn('[ari-remote] handler failed:', err instanceof Error ? err.message : String(err)); } }
  });
  ws.on('close', end);
  ws.on('error', end);
  hub.accept({
    send: (text) => { if (ws.readyState === ws.OPEN) ws.send(text); else throw new Error('closed'); },
    close: (code, reason) => { try { ws.close(code, String(reason).slice(0, 120)); } catch { /* gone */ } },
    onMessage: (cb) => { messages.push(cb); },
    onClose: (cb) => { if (closed) cb(); else closers.push(cb); },
  }, { claimOperatorCode: (code, subject) => deps.claimOperatorCode(code, subject) });
}
