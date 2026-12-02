/**
 * The exec bridge: `WS /api/instances/:id/session`, subprotocol
 * `aura.exec.v1` (Phase 5 stream X): `aura jump` and `aura exec` through the
 * shell instead of a Docker socket in the caller. Surface `exec-bridge` in
 * src/lib/access/surfaceManifest.ts; the work is core's ExecBridge.
 *
 * Protocol:
 *   client → {op:'open', kind:'jump'|'exec', argv?, tty, cols, rows, cwd?,
 *             env:{TERM,COLORTERM,LANG,LC_ALL}, home?:'private'|'app'|'ephemeral',
 *             sidecar?, root?:<grant>}                       first frame, text
 *   client → binary [0, …stdin bytes]
 *   client → {op:'resize', cols, rows} | {op:'signal', sig} | {op:'eof'}
 *   server → {op:'opened'} once the process runs (before it, a client may fall back)
 *   server → binary [1|2, …stdout|stderr bytes]   (a TTY has only 1)
 *   server → {op:'exit', code}  then a normal close; {op:'error', code, message} then close
 * D116 WP-S (detachable sessions): `{op:'open', kind:'jump', detach:true, tty:true}` opens a session that
 * outlives its client; `{op:'open', kind:'attach', session:<id>, tty:true, cols, rows}` reattaches one (its own
 * user only, re-authorized by the kernel). For both, `opened` carries {session, detachable:true} and, on a
 * reattach, {attached:{buffered, dropped}} (S5: dropped > 0 = output was lost while detached). A client that
 * goes away only detaches such a session; when another client takes it over (S2) or it is detached, the
 * previous client gets {op:'detached', session} instead of `exit`. `aura session end` ends it (lib/sessionsApi.ts).
 * A session enters the running app environment (stream J, D74) with the
 * caller's home mode: private (default for a user), ephemeral, or app (the
 * app identity, D79; the only mode for the instance itself). The kernel
 * decides identity and home (core ExecBridge / AppManager sessionContext);
 * a runtime or instance that can't do it securely is refused
 * (`capability-missing`), never downgraded.
 *
 * Who: the surface rule, decided at the upgrade in EVERY access mode: the
 * owner, or the instance itself by its own token (never one of its
 * sidecars), or a member's own login or the member's own System Terminal
 * acting for it (D82, D69; the kernel then requires its
 * `app.jump:<installationId>` grant before anything runs). A sidecar target
 * is the owner's only. The user is the verified principal's, never a header.
 * Audit: `session.opened` / `session.closed` (user, instance, mode, home,
 * duration). A revoked sign-in ends the session (M4).
 *
 * A root tab (`aura root`, J.6): `root` carries the single-use grant the
 * owner's approved `POST /api/admin/root` issued for this user and instance;
 * it is consumed here (owner level only) before anything runs, and the
 * session's end is audited `root.ended`.
 */
import { WebSocketServer } from 'ws';
import { followIdentity, reportSurface, requestIdentity, surfaceDecision } from './access-bridge.mjs';
import { SESSION_HOST_APPS } from './session-hosts.mjs';
import { fetchTerminal, isSystemTerminal, terminalSessionInstance } from './terminal-embed.mjs';

/** `/api/instances/<id>/session`, query allowed. */
export const EXEC_BRIDGE_PATH = /^\/api\/instances\/([^/?]+)\/session(?:\?.*)?$/;
export const EXEC_SUBPROTOCOL = 'aura.exec.v1';
const SUBJECT = 'exec-bridge';
/** D116 §2.2: the master as a session target (core `MASTER_TARGET`; never an instance id). */
const MASTER_TARGET = 'master';
const OPEN_TIMEOUT_MS = 10_000;
const PING_MS = 25_000;
/** After a detachable session's client stream ended: how long until the broker has seen a real exit. */
const DETACH_SETTLE_MS = 2_000;
const INSTANCE_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

const core = () => import('@aura/core');

/** The running shell's side of the bridge. Tests pass their own. */
export const liveExecDeps = {
  decide: (observation) => surfaceDecision(observation),
  bridge: async () => (await core()).getAppManager().execBridge,
  appOf: async (instanceId) => (await core()).getAppManager().getInstance(instanceId)?.appId ?? null,
  parseOpen: async (frame) => (await core()).parseSessionOpen(frame),
  callerOf: async (principal, level) => { const c = await core(); return c.sessionCallerOf(principal, level, c.ownerUserId()); },
  consumeRoot: async (grant, userId, target, home, network) => (await core()).getAppManager().rootGrants.consume(grant, userId, target, home, network),
  audit: async (principal, action, target, detail, outcome) => {
    const c = await core();
    await c.getAuthServices().audit.record(c.execAudit(principal, action, target, detail, outcome));
  },
  report: (observation) => reportSurface(observation),
  /** Whether a session is still open (a detachable session's client ended, the session may not have). */
  sessionOpen: async (sessionId) => (await core()).getAppManager().openSessions().some((s) => s.sessionId === sessionId),
  /** D115 §3.11: whether this System Terminal instance is a system copy of the Terminal app. */
  isSystemTerminal: (appId) => isSystemTerminal(appId),
  /** D69: the instance's live user (null: unknown or an unclaimed pool member). */
  instanceOwner: async (instanceId) => {
    const inst = (await core()).getAppManager().getInstance(instanceId);
    return inst && !inst.inPool && typeof inst.owner === 'string' ? inst.owner : null;
  },
  /** D115 §3.11 (c): ask THAT instance whether {id, proof} is a live session's own token. The shell never holds the key. */
  attest: async (instanceId, id, proof) => {
    const res = await fetchTerminal((await core()).getAppManager(), instanceId, '/api/sessions/attest', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, proof }),
    }, 5_000);
    if (!res || !res.ok) return false;
    const body = await res.json().catch(() => null);
    return body?.valid === true;
  },
  follow: (identity, end) => followIdentity(identity, end),
};

/**
 * D115 §3.11 (owner Q6 (b)): link an interactive session to the Terminal session that hosts it, so the
 * filesystem API knows which environment that Terminal session's ops belong to. All must hold, else the
 * session still opens, unbound (the fs gate then refuses that Terminal: `context-unknown`):
 *   (a) the bridge caller is a System Terminal instance, by its verified instance identity;
 *   (b) D69: that instance is the session user's own Terminal;
 *   (c) that same instance attests {id, proof} (its per-session token of a session it lists now).
 * The proof is used here only: never forwarded, logged or put into the session environment.
 */
async function bindTerminalSession(deps, principal, caller, req, detail) {
  const claim = req.terminalSession;
  delete req.terminalSession;
  // ED-2: a reattach (D116 WP-S) is linked again like a jump: the Terminal session attaching it now hosts it.
  if ((req.kind !== 'jump' && req.kind !== 'attach') || principal?.kind !== 'instance' || principal.sidecar || !SESSION_HOST_APPS.has(principal.appId)) return;
  if (!deps.isSystemTerminal || !deps.instanceOwner || !deps.attest) return;
  if (!(await Promise.resolve().then(() => deps.isSystemTerminal(principal.appId)).catch(() => false))) return;
  caller.via = { instanceId: principal.instanceId };
  detail.bound = false;
  if (!claim || terminalSessionInstance(claim.id) !== principal.instanceId) return;
  const user = caller.user?.userId;
  if (!user || (await deps.instanceOwner(principal.instanceId).catch(() => null)) !== user) return;
  if (!(await deps.attest(principal.instanceId, claim.id, claim.proof).catch(() => false))) return;
  caller.terminalBinding = { terminalInstance: principal.instanceId, terminalSession: claim.id, boundAt: Date.now() };
  detail.bound = true;
}

function refuse(socket, status, text) {
  try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ }
}

export function attachExecBridge(httpServer, deps = liveExecDeps) {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (offered) => (offered.has(EXEC_SUBPROTOCOL) ? EXEC_SUBPROTOCOL : false),
  });
  httpServer.on('upgrade', (req, socket, head) => {
    const m = EXEC_BRIDGE_PATH.exec(req.url ?? '');
    if (!m) return;
    void upgrade(req, socket, head, m[1], wss, deps).catch((err) => {
      // Never silent: a failed upgrade is otherwise only a closed socket at the caller.
      console.warn('[exec-bridge] upgrade failed:', err instanceof Error ? err.message : String(err));
      try { socket.destroy(); } catch { /* gone */ }
    });
  });
  return wss;
}

async function upgrade(req, socket, head, rawId, wss, deps) {
  let instanceId = null;
  try { instanceId = decodeURIComponent(rawId); } catch { /* bad escape */ }
  const identity = requestIdentity(req);
  const report = (status, appId = null) => deps.report({ subject: SUBJECT, method: 'UPGRADE', appId, status, identity });
  if (!instanceId || !INSTANCE_ID.test(instanceId)) { report(400); return refuse(socket, 400, 'Bad Request'); }
  const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
  if (!offered.includes(EXEC_SUBPROTOCOL)) { report(400); return refuse(socket, 400, 'Bad Request'); }

  // An unknown instance is refused like a forbidden one: no existence oracle.
  // D116 §2.2/§6.1 (J1-A): the master target (`aura jump master`) is the owner's only in the alpha; the kernel
  // checks the role again. It is no instance (decided without one: the surface's owner rule only), no app, no
  // own-instance or member path.
  const master = instanceId === MASTER_TARGET;
  const decision = await deps.decide({ subject: SUBJECT, method: 'UPGRADE', ...(master ? {} : { instanceId }), identity });
  const appId = master ? null : await deps.appOf(instanceId).catch(() => null);
  const verified = await Promise.resolve(identity?.verified ?? null).catch(() => null);
  const principal = verified?.principal ?? null;
  // The instance itself, but never through one of its sidecars' tokens.
  const ruled = (appId !== null || master) && decision?.outcome === 'allow'
    && (decision.reason === 'owner' || (!master && decision.reason === 'own-instance' && principal?.kind === 'instance' && !principal.sidecar));
  // D82: a member's own login reaches the kernel, which requires its app.jump grant (core sessionContext).
  // So does a session host acting for its user (D69, a member's own System Terminal: its token's `u`)
  // that the rule did not let in as the owner: the user's member level, never the owner's.
  const member = !ruled && !master && appId !== null && principal?.verification === 'verified'
    && ((principal.kind === 'user' && principal.role === 'member')
      || (principal.kind === 'instance' && !principal.sidecar && SESSION_HOST_APPS.has(principal.appId)
        && typeof principal.userId === 'string' && principal.userId !== ''));
  const allowed = ruled || member;
  if (!allowed) {
    report(principal && principal.kind !== 'anonymous' ? 403 : 401, appId);
    return refuse(socket, principal && principal.kind !== 'anonymous' ? 403 : 401, principal && principal.kind !== 'anonymous' ? 'Forbidden' : 'Unauthorized');
  }
  const owner = ruled && decision.reason === 'owner';
  const level = owner ? 'owner' : member ? 'member' : 'self';

  wss.handleUpgrade(req, socket, head, (ws) => {
    report(101, appId);
    serve(ws, { instanceId, appId, principal, owner, level, identity }, deps);
  });
}

function serve(ws, ctx, deps) {
  const target = { appId: ctx.appId, instanceId: ctx.instanceId };
  let session = null;
  let opened = null;      // { at, kind, tty, home, sidecar, root }
  let finished = false;
  const sendJson = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
  const fail = (code, message, wsCode = 4000) => {
    sendJson({ op: 'error', code, message });
    try { ws.close(wsCode, code.slice(0, 120)); } catch { /* gone */ }
  };
  const finish = (exitCode) => {
    if (finished || !opened) return;
    finished = true;
    if (opened.root) void deps.audit(ctx.principal, 'root.ended', target, { durationMs: Date.now() - opened.at, exitCode }).catch(() => undefined);
    void deps.audit(ctx.principal, 'session.closed', target, {
      mode: opened.kind, tty: opened.tty, durationMs: Date.now() - opened.at, exitCode,
      ...(opened.home ? { home: opened.home } : {}),
      ...(opened.sidecar ? { sidecar: opened.sidecar } : {}),
    }).catch(() => undefined);
  };

  const openTimer = setTimeout(() => fail('bad-request', 'no open frame'), OPEN_TIMEOUT_MS);
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const hb = setInterval(() => {
    if (!alive) { try { ws.terminate(); } catch { /* gone */ } return; }
    alive = false;
    try { ws.ping(); } catch { /* gone */ }
  }, PING_MS);
  hb.unref?.();
  // M4: a revoked sign-in ends the session.
  const unfollow = deps.follow(ctx.identity, () => { try { ws.terminate(); } catch { /* gone */ } });

  let opening = false;
  ws.on('message', (data, isBinary) => {
    if (!session) {
      if (opening) return;
      if (isBinary) return fail('bad-request', 'the first frame must be {op:"open", …}');
      opening = true;
      clearTimeout(openTimer);
      void open(String(data));
      return;
    }
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
      if (buf.length > 1 && buf[0] === 0) session.input(buf.subarray(1));
      return;
    }
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (msg?.op === 'resize') session.resize(Number(msg.cols), Number(msg.rows));
    else if (msg?.op === 'signal' && typeof msg.sig === 'string') session.signal(msg.sig);
    else if (msg?.op === 'eof') session.endInput();
  });

  async function open(text) {
    let frame;
    try { frame = JSON.parse(text); } catch { return fail('bad-request', 'the open frame is not JSON'); }
    let req;
    try { req = await deps.parseOpen(frame); } catch (err) { return fail(err?.code ?? 'bad-request', err?.message ?? String(err)); }
    if (req.sidecar && !ctx.owner) return fail('forbidden', 'a sidecar session is the owner\'s only');
    if (ws.readyState !== ws.OPEN) return;
    // A reattach keeps the session's own home (the kernel decides it again from the session's record).
    const home = req.sidecar || req.kind === 'attach' ? null : req.home ?? (ctx.level === 'self' ? 'app' : 'private');
    const detail = {
      mode: req.kind, tty: req.tty, ...(home ? { home } : {}), ...(req.sidecar ? { sidecar: req.sidecar } : {}), ...(req.root ? { root: true } : {}),
      // D79 (owner, D116 D-3): `--home app` is an explicit switch to the APP's identity, audited as such.
      ...(home === 'app' ? { identity: 'app' } : home ? { identity: req.root ? 'root' : 'user' } : {}),
      // R-A (owner 2026-12-01 §2): an app-identity or root session in an instance can read the app's credentials and act
      // as the app (alpha limitation); the audit says so, attributed to the real initiating user (execAudit). Never a value.
      ...((home === 'app' || req.root) && ctx.instanceId !== MASTER_TARGET && !req.sidecar ? { appCredentials: 'readable' } : {}),
      ...(req.detach ? { detach: true } : {}), ...(req.session ? { session: req.session } : {}),
      ...(req.network ? { network: req.network } : {}),
    };
    try {
      const bridge = await deps.bridge();
      const caller = await deps.callerOf(ctx.principal, ctx.level);
      if (req.root) {
        // J.6 / D116 §3: the owner's own grant for exactly this target and HOME, used once; its binding goes to the kernel.
        const binding = ctx.owner && caller.user ? await deps.consumeRoot(req.root, caller.user.userId, ctx.instanceId, req.home ?? 'master',
          ctx.instanceId === MASTER_TARGET ? (req.network ?? 'outbound') : req.network) : null;
        if (!binding) throw Object.assign(new Error('no valid root approval for this target and HOME (single use, two minutes): ask again'), { code: 'forbidden' });
        caller.root = binding;
      }
      await bindTerminalSession(deps, ctx.principal, caller, req, detail);
      session = await bridge.openSession(ctx.instanceId, req, (channel, chunk) => {
        if (ws.readyState === ws.OPEN) ws.send(Buffer.concat([Buffer.from([channel]), chunk]), { binary: true });
      }, caller);
    } catch (err) {
      void deps.audit(ctx.principal, 'session.opened', target, { ...detail, error: err?.message }, 'failed').catch(() => undefined);
      return fail(err?.code ?? 'internal', err?.message ?? String(err));
    }
    opened = { at: Date.now(), kind: req.kind, tty: req.tty, home, sidecar: req.sidecar, root: !!req.root };
    const sid = session.detachable ? session.sessionId : null;
    void deps.audit(ctx.principal, 'session.opened', target, { ...detail, ...(sid ? { session: sid } : {}) }).catch(() => undefined);
    if (ws.readyState !== ws.OPEN) { session.close(); return; }
    sendJson({ op: 'opened', ...(sid ? { session: sid, detachable: true } : {}), ...(session.attached ? { attached: session.attached } : {}) });
    void session.exited.then(async (code) => {
      // A detachable session's client stream ends on a takeover (S2) too: then the session still runs.
      if (sid && code === null) {
        await new Promise((r) => setTimeout(r, DETACH_SETTLE_MS));
        if (await deps.sessionOpen(sid).catch(() => false)) {
          finish(null);
          sendJson({ op: 'detached', session: sid });
          try { ws.close(1000, 'detached'); } catch { /* gone */ }
          return;
        }
      }
      finish(code);
      sendJson({ op: 'exit', code });
      try { ws.close(1000, 'exit'); } catch { /* gone */ }
    });
  }

  ws.on('close', () => {
    clearTimeout(openTimer);
    clearInterval(hb);
    unfollow();
    if (session) {
      session.close();
      void session.exited.then((code) => finish(code), () => finish(null));
    }
  });
}
