import { WebSocketServer, WebSocket } from 'ws';
import pty, { type IPty } from 'node-pty';
import { parse as parseUrl } from 'node:url';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { HOST_LABEL, TMUX_CONF, TMUX_SOCKET_ARGS, asSessionUser, liveTmuxSessions, ptyCwd, respawnIfDead, sessionEnv, sessionEnvArgs, shellArgv, shellCwd, tmuxBin, tmuxDir, tmuxKill, tmuxName } from './tmux-control.ts';
import { dialogAction, getDialog, installDialogHooks, setDialogText } from './input-dialog.ts';
import { openPaneTap, paneRepaint, tmuxHasSession, type PaneTap } from './pane-tap.ts';
import { forgetSessionPicks } from './window-session.ts';
import { releaseSessionGrants } from './session-grants.ts';
import { forgetCwd, hasSavedCwd, savedCwd, startCwdRecorder } from './session-cwd.ts';
import { replayBudget, replayTail } from './replay-tail.ts';
import { forgetSession as forgetSessionEvents } from './session-events.ts';

/**
 * PTY session registry — one live VIEW at a time, survives browser reload.
 *
 * Each session is keyed by the OS activity id (forwarded by the terminal
 * page as `?_aura_session=<id>` on its WS URL). The shell behind it is a
 * long-lived REMOTE session; what is exclusive is the *view* onto it.
 *
 * Every WS also carries a browser id (`?_aura_browser=<id>`) identifying the
 * browser it came from — one per browser tab, see the client. At most ONE
 * browser owns a session at a time:
 *
 *   • the owner's sockets get the scrollback replay + live output and may write;
 *   • every other socket stays attached as a CONTROL CHANNEL ONLY and is told
 *     `{type:'busy'}`, so its page can swap the terminal for "This terminal is
 *     in use somewhere else. [Use terminal here]";
 *   • that button sends `{type:'claim'}`, which revokes the previous owner (it
 *     gets `{type:'busy'}` and hides its terminal) and grants this one.
 *
 * Revoking only stops a browser DRAWING the session — the shell keeps running
 * throughout. Nothing here ever ends a session; that's `killSession` and
 * `pty.onExit` alone.
 *
 * Why: a PTY has ONE winsize. We used to broadcast to every socket at once and
 * referee the size conflict here (smallest-fit, or a "primary device" flag the
 * user set from the terminal bar). Two live xterms of different sizes on one
 * winsize never really worked — the losing screen wrapped wrong, TUIs worst of
 * all. Exclusivity removes the conflict at the source: one live view, and the
 * PTY is sized to exactly that view.
 *
 * Ownership does NOT move when a socket drops. A WebSocket is not a signal
 * that the user left (the same reasoning as GRACE_MS below): a reload of the
 * OS UI tears every socket down and rebuilds them a second later, and so do a
 * backgrounded tab, a sleeping phone, a Wi-Fi handover. Handing the session to
 * another browser on close therefore lost the terminal on every reload — you
 * came back and were told your own terminal was in use somewhere else.
 *
 * So the owner is remembered across the gap and simply picks its session back
 * up when it reconnects (same browser id ⇒ same owner). A session only moves
 * to a different browser when someone presses the button, when a launch claims
 * it, or when it is genuinely abandoned — nobody rendering it and the owner
 * gone for longer than OWNER_HOLD_MS.
 *
 * One case must not be left to first-come: a LAUNCH. The new window appears in
 * every browser the user has open and each mounts its own iframe, so the
 * session would go to whichever socket connected first — often not the browser
 * the user launched from. That browser therefore attaches with `?_aura_claim=1`
 * (it holds the shell's one-shot "launched here" mark) and takes the session
 * outright, exactly as if its take-over button had been pressed.
 *
 * Lifetime:
 *   • A new WS arriving for a session that has no PTY yet spawns one.
 *   • A WS closing detaches itself; the PTY stays alive.
 *   • A detached session is held INDEFINITELY by default (see GRACE_MS) —
 *     the only thing that ends a shell is the user typing `exit`, the OS
 *     destroying the activity, or the container going away.
 *   • The OS `onActivityDestroy` lifecycle hook calls `killSession`
 *     which closes all bound WSes and kills the PTY immediately.
 *
 * Scrollback: each newly GRANTED socket gets a one-shot replay of the newest
 * part of the session's scrollback ring buffer (256 KiB cap; the replay is
 * the last 64 KiB, see replay-tail.ts) before live output continues — so a
 * browser reload, or a take-over from a different browser, returns to where
 * the session left off.
 *
 * Anonymous connections (no `_aura_session`) get the old "kill on
 * close" behavior — keeps direct `/ws` consumers (curl, tests) working.
 */

/** One attached socket. `granted` sockets are the live view; the rest are
 *  control channels waiting on a take-over. */
interface ClientState {
  browserId: string;
  cols:    number;   // size this socket last reported (0 until it reports)
  rows:    number;
  granted: boolean;
}

interface Session {
  id:         string;
  pty:        IPty;
  /** Raw pane output (see pane-tap.ts). When set, it is what viewers see and
   *  the tmux client's rendered output is only drained; null ⇒ no tmux, or
   *  the tap failed, and the client's output is shown as before. */
  tap:        PaneTap | null;
  clients:    Map<WebSocket, ClientState>;
  /** Browser id currently rendering this session; null ⇒ up for grabs. */
  owner:      string | null;
  /** When the owner's last live socket went away (epoch ms; 0 ⇒ it's here). */
  ownerLeftAt: number;
  buffer:     string[];    // scrollback ring (joined chunks)
  bufferSize: number;      // total bytes in buffer; cap at SCROLLBACK_BYTES
  killTimer:  NodeJS.Timeout | null;
  reconcileTimer: NodeJS.Timeout | null;  // winsize self-heal heartbeat
  cols:       number;   // current EFFECTIVE PTY size (result of recomputeEffective)
  rows:       number;
  // Output coalescing: accumulate PTY output and flush it in ~60Hz frames so a
  // burst of many tiny pty.onData chunks (a TUI streaming its output, a big `cat`)
  // becomes a handful of WS frames instead of dozens — one browser repaint per
  // frame, not per chunk. Leading-edge: the FIRST chunk of an idle stretch is
  // sent immediately (zero added latency for interactive echo); only a burst
  // arriving inside the open window gets coalesced.
  outBuf:     string;                  // not-yet-sent PTY output
  outTimer:   NodeJS.Timeout | null;   // frame-window timer (null ⇒ idle)
  /** The tmux session is gone for good (root `exit`): its sockets' `close`
   *  must not persist the scrollback again. */
  ended?:     boolean;
}

const SCROLLBACK_BYTES = 256 * 1024;
/** What a newly granted window gets replayed (replay-tail.ts). */
const REPLAY_BYTES = replayBudget();
const RECONCILE_MS     = 5_000;        // winsize self-heal heartbeat interval
const OUTPUT_FRAME_MS  = 16;           // output-coalescing frame (~60Hz)

/**
 * Detached-session grace — how long a PTY is held after its LAST client goes
 * away. `0` (the default) means "forever": the shell lives until the user
 * exits it, the OS destroys the activity, or the container stops.
 *
 * This used to be 5 minutes, which quietly made sessions mortal. A WebSocket
 * is not a reliable liveness signal for "the user left": a backgrounded tab, a
 * closed laptop lid, a sleeping phone, a Wi-Fi handover — any of those tear the
 * socket down (code 1006, no close frame) while the user very much still has
 * that terminal open. Worse, the reattach that would have cancelled the timer
 * CAN'T happen while the tab is frozen: browsers throttle/suspend background
 * timers, so the client's reconnect fires only when the user comes back —
 * long after the 5 minutes were up and the shell was killed.
 *
 * The PTY is cheap (an idle bash is a few MB) and the real cleanup path is
 * explicit: `killSession` from the `onActivityDestroy` lifecycle hook when the
 * activity is closed for real, plus the natural `pty.onExit` when the shell
 * ends. So we default to holding on. `AURA_PTY_GRACE_MS` can restore a finite
 * window for constrained hosts.
 */
const GRACE_MS = Number(process.env['AURA_PTY_GRACE_MS'] ?? 0);

/**
 * How long a session stays reserved for its owner after that browser's last
 * socket drops — the window in which a disconnect is assumed to be a reload or
 * a blip rather than a departure.
 *
 * The owner itself is never affected by this: it reconnects with the same
 * browser id and is granted immediately, however long it was away. The hold
 * only stops a DIFFERENT browser from inheriting the session in the seconds
 * where the owner is mid-reload — without it, a spectator that happened to
 * reconnect in that gap would take the terminal from under it.
 *
 * Past the hold the session is treated as abandoned and the next browser to
 * attach gets it. Pressing "Use terminal here" bypasses the hold entirely, so
 * this is never something a user has to wait out.
 *
 * Read lazily so tests can shorten it.
 */
function ownerHoldMs(): number {
  return Number(process.env['AURA_TERM_OWNER_HOLD_MS'] ?? 10_000);
}

/**
 * WebSocket keepalive. An idle terminal sends zero bytes for hours, and every
 * hop in between (the shell's WS proxy, a reverse proxy / tunnel, a NAT
 * conntrack entry, a corporate middlebox) is free to drop a silent connection.
 * A protocol-level ping every 25s keeps the path warm in BOTH directions (the
 * browser's automatic pong is return traffic) and gives us a real liveness
 * check — a client that misses two pings is genuinely gone, so we stop
 * broadcasting into a dead socket instead of waiting for TCP to notice.
 *
 * Dropping a dead WS does NOT touch the PTY: it only detaches, and with
 * GRACE_MS=0 the session simply waits for the reattach.
 */
const PING_MS = 25_000;

// OSC window-title sequence. The Terminal page listens via xterm's
// onTitleChange and shows it as the session-host indicator.
function oscTitle(label: string): string {
  return `]0;${label}`;
}

// Pinned on globalThis, not a module local. The WebSocket server is loaded
// once at startup (astro.config's ssrLoadModule), while the API routes import
// this file through Vite's module graph — and Vite hands them a FRESH module
// instance whenever this file or an import of it changes. With a module-local
// map the two halves silently diverge after any edit: the WS side keeps the
// real sessions, the routes (and the MCP's `inUse`) see an empty container.
// One shared map keeps them consistent; the Session shape is the same code.
const SESSIONS_KEY = '__aura_pty_sessions__';
const sessions: Map<string, Session> =
  ((globalThis as Record<string, unknown>)[SESSIONS_KEY] as Map<string, Session> | undefined)
  ?? ((globalThis as Record<string, unknown>)[SESSIONS_KEY] = new Map<string, Session>()) as Map<string, Session>;

// Scrollback persistence — write to /data/scrollback/<sessionId> when the
// last client disconnects, reload when a session is recreated after a restart.
const SCROLLBACK_DIR = join(process.env['AURA_DATA_DIR'] ?? '/data', 'scrollback');

function saveScrollback(sess: Session): void {
  if (sess.buffer.length === 0) return;
  try {
    mkdirSync(SCROLLBACK_DIR, { recursive: true });
    writeFileSync(join(SCROLLBACK_DIR, sess.id), sess.buffer.join(''), 'utf-8');
  } catch { /* best-effort */ }
}

function loadScrollback(sessionId: string): { buffer: string[]; bufferSize: number } {
  try {
    const file = join(SCROLLBACK_DIR, sessionId);
    if (!existsSync(file)) return { buffer: [], bufferSize: 0 };
    const text = readFileSync(file, 'utf-8');
    // Treat the whole file as one chunk — it was already capped at SCROLLBACK_BYTES.
    return { buffer: [text], bufferSize: text.length };
  } catch {
    return { buffer: [], bufferSize: 0 };
  }
}

function deleteScrollback(sessionId: string): void {
  try { rmSync(join(SCROLLBACK_DIR, sessionId), { force: true }); } catch { /* ignore */ }
}

/**
 * The session left something to come back to — saved scrollback or a saved
 * directory — even if no shell runs it now (its container ended). An OS
 * restore reopens an activity onto such a session: same name, history replayed,
 * old directory.
 */
export function sessionHasHistory(sessionId: string): boolean {
  return existsSync(join(SCROLLBACK_DIR, sessionId)) || hasSavedCwd(sessionId);
}

function log(...args: unknown[]): void {
  console.log('[pty]', ...args);
}

function bufferPush(sess: Session, chunk: string): void {
  sess.buffer.push(chunk);
  sess.bufferSize += chunk.length;
  while (sess.bufferSize > SCROLLBACK_BYTES && sess.buffer.length > 1) {
    const removed = sess.buffer.shift()!;
    sess.bufferSize -= removed.length;
  }
}

/**
 * tmux backing — the shell OUTLIVES the PTY.
 *
 * Holding the PTY across disconnects (see GRACE_MS) fixes the common case, but
 * the PTY is still the shell's parent: anything that ends the pty-server ends
 * every shell with it — an app-instance restart, a Vite reload of this module,
 * a crash, `aura dev` cycling the container's process. That's the last way a
 * long-running session can vanish without the user doing anything.
 *
 * So the shell runs inside a tmux session instead, and the PTY becomes a
 * disposable pipe onto it. `new-session -A` means attach-or-create: a respawned
 * PTY reattaches to the SAME live shell — same cwd, same env, same running
 * command, same scrollback. What survives now is bounded by the container's
 * lifetime, not this process's.
 *
 * tmux is meant to be invisible (see tmux.conf); the user still just gets a
 * bash prompt. If the binary isn't in the image we degrade silently to a bare
 * shell — which behaves exactly like before — so an app running on an older
 * base image, or with AURA_TERM_TMUX=0, is never left broken.
 */
function shellSpec(): { shell: string; cwd: string; env: Record<string, string> } {
  // AURA_TERM_LABEL marks this as the base/host shell so bashrc.aura.sh's
  // window-title shows the host ("aura-shell") rather than this app's id.
  // `aura jump` shells run in a different sandbox where it's absent (or
  // explicitly blanked, see enter-sandbox.ts), so they show the app instead.
  // The session's own env, never this server's (tmux-control.ts `sessionEnv`,
  // stream T): no lifecycle token, no listen settings, HOME=/home/aura.
  return {
    shell: process.env['SHELL'] ?? '/bin/bash',
    cwd:   shellCwd(),   // never inside the dev server's watched tree
    env:   sessionEnv(),
  };
}

function spawnPty(sessionId: string | null, cols: number, rows: number): IPty {
  const { shell, cwd, env } = shellSpec();
  // Under the session launcher this server can't enter `cwd` (the user's
  // home): the PTY starts in `/` and the session user changes into `cwd`.
  const startCwd = ptyCwd(cwd);
  const opts = { name: 'xterm-256color', cols, rows, cwd: startCwd, env };

  // Anonymous connections (sessionId === null) are explicitly ephemeral —
  // they die with their socket by design, so persistence would only leak
  // tmux servers for curl/test clients.
  // As the session user: through the session launcher when this server is the Terminal service uid (stream T2).
  if (!tmuxBin || sessionId === null) {
    const c = startCwd === cwd
      ? asSessionUser(shell, [])
      : asSessionUser('/bin/sh', ['-c', 'cd -- "$1" 2>/dev/null; exec "$0"', shell, cwd]);
    return pty.spawn(c.file, c.args, opts);
  }

  // attach-or-create. `-u` forces UTF-8 regardless of the container's locale
  // (node:22 images ship POSIX, which would otherwise mangle box-drawing).
  // A session recreated after its container ended starts in its old
  // directory (session-cwd.ts). `-c` only applies when the session is
  // created; attaching to a live one ignores it. Under the launcher a new
  // session would otherwise start in the PTY's `/`, so it always gets one.
  const dir = savedCwd(sessionId) ?? (startCwd === cwd ? null : cwd);
  return pty.spawn(tmuxBin, [
    ...TMUX_SOCKET_ARGS,
    '-f', TMUX_CONF,
    '-u',
    'new-session', '-A', '-s', tmuxName(sessionId),
    ...(dir ? ['-c', tmuxDir(dir)] : []),
    ...sessionEnvArgs(sessionId),   // its label, its id and its hook token (session events); ignored on attach
    ...shellArgv(shell),   // root `exit` ends the session, a crash restarts the shell
  ], opts);
}

/**
 * Control frames go out as BINARY, PTY output as TEXT. That single rule is the
 * whole demux on the client (`typeof ev.data === 'string'`): no sentinel to
 * escape, no way a `cat` of some JSON is mistaken for a control message, and
 * zero framing cost on the hot output path.
 */
function sendCtl(ws: WebSocket, msg: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(Buffer.from(JSON.stringify(msg), 'utf-8')); } catch { /* socket gone */ }
}

/** The sockets currently rendering this session (the owner browser's — normally one). */
function liveSockets(sess: Session): WebSocket[] {
  const out: WebSocket[] = [];
  for (const [ws, c] of sess.clients) {
    if (c.granted && ws.readyState === WebSocket.OPEN) out.push(ws);
  }
  return out;
}

function broadcastLive(sess: Session, data: string): void {
  for (const ws of liveSockets(sess)) ws.send(data);
}

// The review-before-insert dialog (input-dialog.ts) reaches the live windows
// through these hooks, so that module never has to import this one.
installDialogHooks({
  push(sessionId, msg) {
    const sess = sessions.get(sessionId);
    if (sess) for (const ws of liveSockets(sess)) sendCtl(ws, msg);
  },
  write(sessionId, text) {
    const sess = sessions.get(sessionId);
    if (!sess) return false;
    sess.pty.write(text);
    return true;
  },
});

/**
 * Escape sequences that make a terminal ANSWER.
 *
 * Replaying scrollback re-feeds old output to a fresh xterm, and xterm answers
 * anything in it that asks a question — a Device Attributes request replied to
 * with `\x1b[>0;276;0c`, which travels back down this socket as INPUT and lands
 * on the shell's command line as literal `0;276;0c`. Two viewers attached, or
 * two queries in the buffer, and you get it twice.
 *
 * Stripped from the replay, and from the live pane tap too: tmux is the
 * pane's terminal and has already answered every query the program asked, so
 * a second answer from xterm would only arrive as stray input. (Without a tap
 * the client's live output keeps them — those are tmux asking the browser.)
 *
 * Covers: DA1/DA2/DA3 (`CSI c`), DSR incl. cursor-position (`CSI n`), DECRQM
 * (`CSI ? … $p`), XTVERSION (`CSI > … q`) and the OSC colour/palette queries
 * (`OSC … ; ? BEL|ST`). None of these draw anything, so removing them cannot
 * change how the replay looks.
 */
const REPLY_PROVOKING = new RegExp(
  [
    '\\x1b\\[[?>=]?[0-9;]*[cn]',            // DA1 / DA2 / DA3, DSR
    '\\x1b\\[\\?[0-9;]*\\$[pq]',            // DECRQM / DECRQSS-style requests
    '\\x1b\\[>[0-9;]*q',                    // XTVERSION
    '\\x1b\\][0-9;]*;\\?(?:\\x07|\\x1b\\\\)', // OSC colour / palette queries
  ].join('|'),
  'g',
);

/** Remove the sequences above. Exported for the tests. */
export function stripTerminalQueries(text: string): string {
  return text.replace(REPLY_PROVOKING, '');
}

/**
 * Make a socket the live view: replay the scrollback, then stream. Idempotent,
 * so re-granting an already-live socket can't double-replay it.
 */
function grant(sess: Session, ws: WebSocket): void {
  const c = sess.clients.get(ws);
  if (!c || c.granted || ws.readyState !== WebSocket.OPEN) return;
  // Fold anything still sitting in the coalescing buffer into the ring FIRST
  // (this socket isn't live yet, so it can't be double-sent), so the replay we
  // are about to send is complete and the live stream picks up cleanly after it.
  emitOut(sess);
  c.granted = true;
  sendCtl(ws, { type: 'granted' });
  // A dialog opened while no window was live (or before a reload) shows now.
  const dlg = getDialog(sess.id);
  if (dlg?.status === 'open') sendCtl(ws, { type: 'dialog', dialog: dlg });
  if (sess.buffer.length > 0) {
    // Joined first, then stripped: a query can straddle two chunks, and half a
    // sequence is exactly the case a per-chunk filter would miss.
    const replay = stripTerminalQueries(replayTail(sess.buffer.join(''), REPLAY_BYTES));
    if (replay) { try { ws.send(replay); } catch { /* socket may have torn down */ } }
  }
}

/** Stop streaming to a socket and tell its page to show the take-over panel. */
function revoke(sess: Session, ws: WebSocket): void {
  const c = sess.clients.get(ws);
  if (!c) return;
  c.granted = false;
  sendCtl(ws, { type: 'busy' });
}

/**
 * Hand the live terminal to `browserId`: every socket of the previous owner is
 * revoked, every socket of the new one granted, and the PTY resized to what the
 * new browser reports. Called on attach (no live owner, or a launch claim), on
 * an explicit `claim`, and on automatic handover when the owner's last socket
 * drops.
 */
function setOwner(sess: Session, browserId: string): void {
  const prev = sess.owner;
  sess.owner = browserId;
  sess.ownerLeftAt = 0;          // an owner is being installed — it's here now
  if (prev && prev !== browserId) {
    for (const [ws, c] of sess.clients) if (c.browserId === prev) revoke(sess, ws);
    log('handover', sess.id, `${prev} → ${browserId}`);
  }
  for (const [ws, c] of sess.clients) if (c.browserId === browserId) grant(sess, ws);
  recomputeEffective(sess);
}

// Flush whatever output is buffered right now — append it to the scrollback
// ring and broadcast it to every attached client. No-op when the buffer is
// empty. Callers that must guarantee ordering (scrollback replay/save, pty
// exit) call this before they read the ring.
function emitOut(sess: Session): void {
  if (sess.outBuf.length === 0) return;
  const data = sess.outBuf;
  sess.outBuf = '';
  bufferPush(sess, data);
  broadcastLive(sess, data);
}

/**
 * Terminal capability questions we answer HERE, and never forward.
 *
 * tmux opens every session with `CSI > c` (secondary Device Attributes) and
 * `CSI > q` (XTVERSION). Forwarding those to the browser means the answer has
 * to travel back over the WebSocket, and by the time it lands tmux has stopped
 * listening — so the bytes fall through to the shell and appear at the prompt
 * as literal `0;276;0c`. That round trip is the bug; the answer never needed
 * to leave this process.
 *
 * The replies mimic xterm 276, which is what xterm.js reports, so nothing
 * downstream can tell the difference.
 *
 * Cursor-position reports (`CSI 6n`) are deliberately NOT here: only the
 * browser knows where the cursor actually is, so those must round-trip.
 */
const LOCAL_ANSWERS: ReadonlyArray<{ q: RegExp; a: string }> = [
  { q: /\x1b\[>0?c/g,  a: '\x1b[>0;276;0c' },          // DA2 — secondary device attributes
  { q: /\x1b\[0?c/g,   a: '\x1b[?1;2c' },              // DA1 — primary device attributes
  { q: /\x1b\[>0?q/g,  a: '\x1bP>|xterm(276)\x1b\\' }, // XTVERSION
];

/**
 * Strip the questions above out of `data`, answering each straight back into
 * the PTY. Returns what the viewers should actually see.
 *
 * A query split across two PTY reads would slip through; tmux writes them in
 * one go, and the replay filter catches whatever reaches the scrollback.
 */
function answerLocally(sess: Session, data: string): string {
  let out = data;
  for (const { q, a } of LOCAL_ANSWERS) {
    q.lastIndex = 0;
    const hits = out.match(q);
    if (!hits) continue;
    out = out.replace(q, '');
    for (let i = 0; i < hits.length; i++) {
      try { sess.pty.write(a); } catch { /* pty gone */ }
    }
  }
  return out;
}

/** Queue output for the live view (coalesced into ~60Hz frames). */
function pushOutput(sess: Session, visible: string): void {
  if (!visible) return;
  sess.outBuf += visible;
  if (sess.outTimer) return;                   // window open → coalesce; it will flush at window end
  emitOut(sess);                               // leading edge: idle → send now (0ms added for echo)
  sess.outTimer = setTimeout(() => { sess.outTimer = null; emitOut(sess); }, OUTPUT_FRAME_MS);
  if (typeof sess.outTimer.unref === 'function') sess.outTimer.unref();
}

function attachPtyOutput(sess: Session): void {
  sess.pty.onData((data) => {
    const visible = answerLocally(sess, data);
    // With a tap the client's rendering is only drained: the tap already
    // carried the same output, losslessly.
    if (!sess.tap) pushOutput(sess, visible);
  });
  sess.pty.onExit(() => {
    log('pty exit', sess.id);
    // PTY exited (user typed `exit`, signal, etc.). Flush the tail first so the
    // final output (logout banner, last program frame) isn't lost, then drop
    // the session entirely — no point holding scrollback for a dead shell.
    sess.tap?.close();
    emitOut(sess);
    if (sess.outTimer) { clearTimeout(sess.outTimer); sess.outTimer = null; }
    if (sess.reconcileTimer) { clearInterval(sess.reconcileTimer); sess.reconcileTimer = null; }
    // The tmux SESSION is gone, not just this client: the root shell was
    // exited (SHELL_LOOP kills its own session). Tell every window first, so it
    // moves on instead of reconnecting — `new-session -A` would bring the
    // session back under the same name — and clean up like the DELETE route.
    // `sessions.get(...) === sess` skips a killSession() that already did all
    // this (and a newer session reusing the id).
    if (tmuxBin && sessions.get(sess.id) === sess && !tmuxHasSession(sess.id)) {
      log('session ended', sess.id);
      sess.ended = true;
      for (const ws of sess.clients.keys()) sendCtl(ws, { type: 'session-ended', id: sess.id });
      deleteScrollback(sess.id);
      forgetSessionPicks(sess.id);
      forgetSessionEvents(sess.id);
      releaseSessionGrants(sess.id);
      endedSessionNames().add(sess.id);
    }
    for (const ws of sess.clients.keys()) { try { ws.close(); } catch { /* ignore */ } }
    sess.clients.clear();
    sessions.delete(sess.id);
  });
}

/**
 * Winsize self-heal heartbeat.
 *
 * `sess.cols/rows` is the AUTHORITATIVE size — the browser terminal computes it
 * from the shell's exact tile box and sends it on every change. But a program
 * running INSIDE the PTY can move the kernel winsize out from under us at any
 * time (a TUI that calls TIOCSWINSZ, `stty cols N`, a size probe, an
 * `aura jump` child, …). Nothing in the event-driven path corrects that —
 * there's no browser resize to react to — so a long-running CLI tool ends up
 * wrapping at the wrong column with the user doing nothing.
 *
 * So we re-assert the size we KNOW is right on a slow heartbeat. This is
 * silent in the steady state: Linux's tty_do_resize() early-returns WITHOUT
 * signalling when the winsize is unchanged, so re-applying the same dimensions
 * sends no SIGWINCH and triggers no repaint. Only when something actually
 * drifted the winsize does the re-apply differ → SIGWINCH → the shell/TUI
 * snaps back to the correct width. Runs only while a client is attached.
 */
function startReconcile(sess: Session): void {
  if (sess.reconcileTimer) return;
  sess.reconcileTimer = setInterval(() => {
    if (liveSockets(sess).length === 0) return;   // no live view → nothing to keep in sync
    if (sess.cols <= 0 || sess.rows <= 0) return;
    try { sess.pty.resize(sess.cols, sess.rows); } catch { /* pty gone */ }
    // A pane that died anyway (no restart loop: a session older than it) is
    // kept by remain-on-exit; give the person watching it a fresh shell.
    if (tmuxBin) respawnIfDead(sess.id).catch(() => { /* session gone */ });
  }, RECONCILE_MS);
  // Never hold the process open just for the heartbeat.
  if (typeof sess.reconcileTimer.unref === 'function') sess.reconcileTimer.unref();
}

function attachWs(sess: Session, ws: WebSocket, browserId: string, launchClaim: boolean): void {
  if (sess.killTimer) { clearTimeout(sess.killTimer); sess.killTimer = null; }
  markAlive(ws);
  sess.clients.set(ws, { browserId, cols: 0, rows: 0, granted: false });
  log('attach', sess.id,
    `browser=${browserId} clients=${sess.clients.size} scrollback=${sess.bufferSize}B`
    + (launchClaim ? ' launch-claim' : ''));

  // Who renders the terminal?
  //   • launchClaim — this browser launched the window; it wins outright, even
  //     against another browser's iframe that merely connected first. Without
  //     this the launch is a plain race, and the user who pressed the button is
  //     the one who tends to lose it.
  //   • nobody owns it yet — a fresh session.
  //   • WE own it. This is the reload path, and it must not depend on how long
  //     we were away or on what happened while we were: same browser id ⇒ same
  //     owner, terminal comes straight back.
  //   • it's abandoned — nobody rendering it and the owner gone past the hold.
  // Anything else is somebody else's terminal, so we get the take-over panel
  // (grant() sends the scrollback replay; a spectator gets nothing).
  const abandoned = liveSockets(sess).length === 0
    && sess.ownerLeftAt > 0
    && Date.now() - sess.ownerLeftAt > ownerHoldMs();
  if (launchClaim || !sess.owner || sess.owner === browserId || abandoned) {
    setOwner(sess, browserId);
  } else {
    sendCtl(ws, { type: 'busy' });
  }

  ws.on('message', (msg: Buffer | string) => {
    const c = sess.clients.get(ws);
    const raw = msg.toString();
    try {
      const parsed = JSON.parse(raw) as { type: string; cols?: number; rows?: number; data?: string; id?: string; text?: string; action?: string };
      if (parsed.type === 'claim') {
        // "Use terminal here" — move the live view to this browser. The
        // previous owner is revoked (its page hides its terminal, nothing is
        // stopped) and we get the scrollback, so the session continues exactly
        // where it was.
        if (c) setOwner(sess, c.browserId);
        return;
      }
      // Everything below is the live view's privilege: a spectator's stray
      // keystroke or resize must never reach the shared shell.
      if (!c?.granted) return;
      if (parsed.type === 'resize') {
        // The live view REPORTS its size and the PTY follows it exactly (see
        // recomputeEffective) — no cross-device compromise to make any more,
        // because no other view is rendering.
        const cols = parsed.cols ?? c.cols;
        const rows = parsed.rows ?? c.rows;
        if (cols > 0 && rows > 0) {
          c.cols = cols; c.rows = rows;
          recomputeEffective(sess);
        }
      } else if (parsed.type === 'data') {
        sess.pty.write(parsed.data ?? '');
      } else if (parsed.type === 'dialog-update' || parsed.type === 'dialog-action') {
        // Only act on the dialog the window is looking at — a stale edit for a
        // dialog the agent already replaced must not overwrite the new one.
        if (getDialog(sess.id)?.id !== parsed.id) return;
        const run = parsed.type === 'dialog-update'
          ? async () => { setDialogText(sess.id, parsed.text ?? '', 'user'); }
          : async () => {
              const a = parsed.action;
              if (a === 'insert' || a === 'copy' || a === 'close') await dialogAction(sess.id, a, 'user');
            };
        run().catch((err) => log('dialog', sess.id, (err as Error).message));
      }
    } catch {
      if (c?.granted) sess.pty.write(raw);
    }
  });

  ws.on('close', (code) => {
    const c = sess.clients.get(ws);
    sess.clients.delete(ws);
    log('detach', sess.id, `code=${code} remaining=${sess.clients.size}`);
    // The owner's last socket went away. Do NOT hand the session on: this is
    // what a reload looks like, and the owner is about to reconnect and expect
    // its terminal back. Just stamp when it went, so the session can be
    // recognised as abandoned later (see the attach rule) if it never returns.
    if (c && sess.owner === c.browserId && liveSockets(sess).length === 0) {
      sess.ownerLeftAt = Date.now();
      log('owner offline', sess.id, `${c.browserId} — holding its session`);
    }
    recomputeEffective(sess);
    // Last client left. Persist the scrollback so the session survives even a
    // pty-server restart, then hold the PTY: with GRACE_MS=0 (the default) the
    // shell waits indefinitely for the user to come back. A finite grace is
    // opt-in via AURA_PTY_GRACE_MS.
    if (sess.clients.size === 0 && !sess.ended) {
      emitOut(sess);                 // fold any buffered tail into the ring before we persist it
      saveScrollback(sess);
      if (GRACE_MS > 0) {
        sess.killTimer = setTimeout(() => {
          log('grace expired', sess.id);
          killSession(sess.id);
        }, GRACE_MS);
      } else {
        log('idle', sess.id, 'no clients — holding session indefinitely');
      }
    }
  });
}

/**
 * Global keepalive sweep — one timer for every attached socket rather than one
 * timer per socket. Marks each client unacknowledged, pings it, and terminates
 * anything that didn't pong since the previous sweep. `ws` answers incoming
 * pings automatically, so browsers need no cooperation for this to work.
 */
// Pinned on globalThis for the same reason as `sessions`: a second module
// instance (in-process dev-server restart, or Vite re-evaluating this file)
// would otherwise sweep the SHARED sessions map against its own empty set and
// terminate every client on its first pass — a reconnect every 25s.
const ALIVE_KEY = '__aura_pty_alive__';
const alive: WeakSet<WebSocket> =
  ((globalThis as Record<string, unknown>)[ALIVE_KEY] as WeakSet<WebSocket> | undefined)
  ?? ((globalThis as Record<string, unknown>)[ALIVE_KEY] = new WeakSet<WebSocket>()) as WeakSet<WebSocket>;
const KEEPALIVE_KEY = '__aura_pty_keepalive__';

function markAlive(ws: WebSocket): void {
  alive.add(ws);
  ws.on('pong', () => alive.add(ws));
}

function sweepKeepalive(): void {
  for (const sess of sessions.values()) {
    for (const ws of sess.clients.keys()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (!alive.has(ws)) {
        // Missed the previous ping — the socket is a zombie (half-open TCP,
        // sleeping device). Terminate so `close` fires and it detaches; the
        // PTY itself is untouched and waits for the reattach.
        log('keepalive timeout', sess.id);
        try { ws.terminate(); } catch { /* already gone */ }
        continue;
      }
      alive.delete(ws);
      try { ws.ping(); } catch { /* socket died between check and ping */ }
    }
  }
}

/**
 * Size the PTY to the LIVE VIEW.
 *
 * With exclusive views this is almost a pass-through: one socket is granted, so
 * the PTY simply gets that browser's cols/rows and the shell formats for the
 * screen actually looking at it. The min() only matters in the degenerate case
 * where one browser id holds two sockets (a duplicated tab copies sessionStorage),
 * and there it keeps the narrower one wrap-safe. Spectator sockets are excluded
 * entirely — that's the whole point of the take-over model.
 *
 * Re-applying is idempotent: when the result is unchanged we don't touch the
 * PTY, and even the reconcile heartbeat's identical re-apply is a Linux no-op.
 */
function recomputeEffective(sess: Session): void {
  const live = [...sess.clients.values()].filter((c) => c.granted && c.cols > 0 && c.rows > 0);
  if (live.length === 0) return;                // no sized live view yet — keep current
  const cols = Math.min(...live.map((c) => c.cols));
  const rows = Math.min(...live.map((c) => c.rows));
  if (cols === sess.cols && rows === sess.rows) return;
  sess.cols = cols; sess.rows = rows;
  try { sess.pty.resize(cols, rows); } catch { /* ignore */ }
}

/** Public entry — called by the OS lifecycle hook when the activity is destroyed. */
/** One shell this container can show, as the session picker sees it. */
export interface SessionInfo {
  /** Full session id, e.g. `com.aura.terminal-15#a1`. Keys the tmux session. */
  id: string;
  /** Short form the UI shows, e.g. `#a1`. */
  label: string;
  /** A PTY is attached right now (this process has it in memory). */
  live: boolean;
  /** Someone is rendering it — picking it means taking it over. */
  inUse: boolean;
  /** Bytes of saved scrollback; 0 for a session that has never been used. */
  bytes: number;
}

/**
 * Every shell in THIS container, whether or not a browser is on it.
 *
 * Two sources, unioned: the in-memory map (sessions with a live PTY right now)
 * and `/data/scrollback`, whose filenames are the exact session ids. The
 * on-disk half is what makes sessions outlive an app restart — the map is
 * rebuilt lazily, one entry per reconnect, so on its own it would report a
 * container full of shells as empty.
 *
 * `/data` is per-instance, so this never has to filter by instance id.
 */
export function listSessions(): SessionInfo[] {
  return sessionRows(liveTmuxSessions()).map(({ info, file }) => {
    if (file) { try { info.bytes = statSync(file).size; } catch { info.bytes = 0; } }
    return info;
  });
}

/** `listSessions()` for request paths: `alive` comes from the caller (who
 *  already asked tmux, e.g. via inspectPanes), and the scrollback sizes are
 *  read without blocking the event loop. */
export async function listSessionsAsync(alive: Set<string>): Promise<SessionInfo[]> {
  const rows = sessionRows(alive);
  await Promise.all(rows.map(async ({ info, file }) => {
    if (file) { try { info.bytes = (await stat(file)).size; } catch { info.bytes = 0; } }
  }));
  return rows.map((r) => r.info);
}

/** A window is rendering this session right now (no tmux or disk access). */
export function sessionInUse(id: string): boolean {
  const sess = sessions.get(id);
  return !!sess && [...sess.clients.values()].some((c) => c.granted);
}

/** The rows of `listSessions`; `file` is the scrollback whose size is still to be read. */
function sessionRows(alive: Set<string>): { info: SessionInfo; file: string | null }[] {
  const ids = new Set<string>(sessions.keys());
  try { for (const f of readdirSync(SCROLLBACK_DIR)) ids.add(f); } catch { /* no dir yet */ }

  // Scrollback alone does NOT mean the session exists.
  //
  // Instance ids are reused, and `/data` is per-instance AND persistent — so a
  // freshly started `com.aura.terminal-19` opens onto the saved scrollback of
  // whatever `-19` ran weeks ago. Listing those files reported half a dozen
  // sessions on a brand-new container, none of which had a shell behind it.
  //
  // A session is a live shell: this process has it, or tmux does (tmux
  // outlives an app restart, which is the case worth keeping). The files stay
  // where they are — attaching to one of those names still replays its history
  // — they just aren't advertised as something you can pick.
  const out: { info: SessionInfo; file: string | null }[] = [];
  for (const id of ids) {
    const sess = sessions.get(id);
    if (!sess && !alive.has(tmuxName(id))) continue;
    out.push({ file: sess ? null : join(SCROLLBACK_DIR, id), info: {
      id,
      label: id.includes('#') ? `#${id.split('#').slice(1).join('#')}` : id,
      live: !!sess,
      // "In use" means a socket is actually rendering it. An owner whose
      // sockets have all gone is NOT in use — that session is free to pick up,
      // which is the common case after closing a window.
      inUse: !!sess && [...sess.clients.values()].some((c) => c.granted),
      bytes: sess?.bufferSize ?? 0,
    } });
  }
  return out.sort((a, b) => a.info.id.localeCompare(b.info.id, undefined, { numeric: true }));
}

/**
 * Every session name this container has ever used, live or not.
 *
 * Distinct from `listSessions`, which reports only shells that exist. This is
 * for NAMING: scrollback outlives its session, so reusing a name would replay
 * a long-dead shell's output into a brand-new one — and instance ids get
 * recycled, so those files can be months old and belong to nobody here.
 */
export function reservedSessionNames(): string[] {
  const ids = new Set<string>([...sessions.keys(), ...endedSessionNames()]);
  try { for (const f of readdirSync(SCROLLBACK_DIR)) ids.add(f); } catch { /* no dir yet */ }
  return [...ids];
}

/**
 * Names of sessions that ended (root `exit`) or were killed in this process.
 * Their scrollback is gone, but a new shell must still not take the name: a
 * window or embedding app still showing the ended session would read the new
 * one as the same session (TerminalX kept the "session ended" page).
 */
function endedSessionNames(): Set<string> {
  const g = globalThis as { __auraTermEnded?: Set<string> };
  return (g.__auraTermEnded ??= new Set<string>());
}

/**
 * Make a session name known to this container before any PTY has touched it.
 *
 * A session created straight in tmux (the MCP's `open_session`) has no
 * in-memory entry and no scrollback file — and the scrollback dir is the name
 * registry `listSessions` and `reservedSessionNames` enumerate, so without a
 * file the shell would be alive and invisible, and `nextSessionId` would hand
 * out its name again. The seed is the same host-title the first attach would
 * write, so the picker and a later window see exactly what they would for a
 * session that started in a window.
 */
export function reserveSessionName(sessionId: string): void {
  try {
    mkdirSync(SCROLLBACK_DIR, { recursive: true });
    const file = join(SCROLLBACK_DIR, sessionId);
    if (!existsSync(file)) writeFileSync(file, oscTitle(HOST_LABEL), 'utf-8');
  } catch { /* best-effort, like saveScrollback */ }
}

/**
 * The next free session name, continuing the instance's own `#a<n>` numbering
 * rather than starting a parallel series — `#a1, #a2, #a3` is what a user
 * reading the picker expects, and a second scheme just raises the question of
 * what the difference is.
 *
 * Numbers above everything ever used here, so a new session never inherits an
 * old one's scrollback. It can in principle meet an activity id the OS mints
 * later (its counter is its own); that just means a window opens onto an
 * existing shell, which the session lock already handles.
 */
export function nextSessionId(instanceId: string): string {
  const taken = new Set(reservedSessionNames());
  let max = 0;
  for (const id of taken) {
    const m = /#a(\d+)$/.exec(id);
    if (m?.[1]) max = Math.max(max, Number(m[1]));
  }
  for (let n = max + 1; ; n++) {
    const id = `${instanceId}#a${n}`;
    if (!taken.has(id)) return id;
  }
}

export function killSession(sessionId: string): boolean {
  const sess = sessions.get(sessionId);

  // Tear down the tmux session and the persisted scrollback UNCONDITIONALLY —
  // before the in-memory lookup, not after it. Now that shells outlive this
  // process, an empty registry no longer means "no shell": after a pty-server
  // restart the shell is alive in tmux while `sessions` is empty. Early-
  // returning there would strand that shell forever, and the next activity to
  // reuse the id would attach to a stale one.
  const killedTmux = tmuxKill(sessionId);
  deleteScrollback(sessionId);
  forgetCwd(sessionId);
  forgetSessionEvents(sessionId);
  releaseSessionGrants(sessionId);
  endedSessionNames().add(sessionId);

  if (!sess) {
    if (killedTmux) log('killSession', sessionId, 'detached tmux session reaped (no in-memory session)');
    return killedTmux;
  }
  log('killSession', sessionId, `clients=${sess.clients.size}`);
  if (sess.killTimer) clearTimeout(sess.killTimer);
  if (sess.reconcileTimer) { clearInterval(sess.reconcileTimer); sess.reconcileTimer = null; }
  if (sess.outTimer) { clearTimeout(sess.outTimer); sess.outTimer = null; }
  // Kill the tmux session FIRST. Killing only the PTY would leave the shell
  // running detached forever — and the next activity to reuse this id would
  // silently attach to that stale shell instead of getting a fresh one.
  tmuxKill(sessionId);
  sess.tap?.close();
  try { sess.pty.kill(); } catch { /* already gone */ }
  for (const ws of sess.clients.keys()) { try { ws.close(); } catch { /* ignore */ } }
  sess.clients.clear();
  sessions.delete(sessionId);
  deleteScrollback(sessionId);
  return true;
}

let ptyWss: WebSocketServer | null = null;

// Fallback browser-id counter for sockets that don't send one (see below).
let socketSeq = 0;

export function getPtyWss(): WebSocketServer {
  if (ptyWss) return ptyWss;

  ptyWss = new WebSocketServer({ noServer: true });

  // Keepalive sweep — armed once with the server, unref'd so it never keeps
  // the process alive on its own.
  // One sweep per process: a stale timer from an earlier module instance is
  // cleared rather than left running beside this one.
  const g = globalThis as Record<string, unknown>;
  clearInterval(g[KEEPALIVE_KEY] as NodeJS.Timeout | undefined);
  const keepalive = setInterval(sweepKeepalive, PING_MS);
  if (typeof keepalive.unref === 'function') keepalive.unref();
  g[KEEPALIVE_KEY] = keepalive;
  log('keepalive armed', `${PING_MS}ms`, GRACE_MS > 0 ? `grace=${GRACE_MS}ms` : 'grace=never');
  // Where every live session is, for recreating it later (session-cwd.ts).
  startCwdRecorder(() => listSessions().map((s) => s.id));

  ptyWss.on('connection', (ws: WebSocket, req) => {
    // `req` is the upgrade request — the WS server's `connection` event
    // passes it through when we forward it from the upgrade handler.

    // Disable Nagle so a small keystroke-echo frame isn't held back waiting to
    // be batched with more bytes. NOTE: the `ws` library already calls
    // socket.setNoDelay() on every socket it manages, so this is a
    // belt-and-suspenders guard documenting intent — not the latency fix. The
    // actual smoothing win is the output coalescing in attachPtyOutput.
    try { (req as { socket?: { setNoDelay?: (v: boolean) => void } })?.socket?.setNoDelay?.(true); }
    catch { /* socket already gone / no-op */ }

    const url = parseUrl(req?.url ?? '', true);
    const sessionId = typeof url.query?.['_aura_session'] === 'string'
      ? url.query['_aura_session']
      : null;
    // Which browser is this socket? The terminal page sends a per-tab id (see
    // the client's BROWSER_KEY). A socket without one — an older client, or a
    // hand-rolled consumer — gets a unique synthetic id so it is treated as its
    // own browser rather than silently sharing one with everybody else.
    const rawBrowser = url.query?.['_aura_browser'];
    const browserId = typeof rawBrowser === 'string' && rawBrowser.length > 0
      ? rawBrowser
      : `sock-${++socketSeq}`;
    // Set by the browser that launched this window (see the header doc).
    const launchClaim = url.query?.['_aura_claim'] === '1';

    // Anonymous mode: no session id → fall back to legacy "kill on close"
    // behaviour. Keeps direct `/ws` consumers (curl, tests, anything that
    // bypasses the OS proxy) working as before. Each anonymous WS gets
    // its own private PTY.
    if (!sessionId) {
      log('anon connect');
      const term = spawnPty(null, 80, 24);
      term.onData((data) => ws.readyState === WebSocket.OPEN && ws.send(data));
      term.onExit(() => ws.close());
      ws.on('message', (msg: Buffer | string) => {
        const raw = msg.toString();
        try {
          const parsed = JSON.parse(raw) as { type: string; cols?: number; rows?: number; data?: string };
          if (parsed.type === 'resize') term.resize(parsed.cols ?? 80, parsed.rows ?? 24);
          else if (parsed.type === 'data') term.write(parsed.data ?? '');
        } catch { term.write(raw); }
      });
      ws.on('close', () => term.kill());
      return;
    }

    // Named session: attach to existing PTY (multicast) or spawn fresh.
    let sess = sessions.get(sessionId);
    if (!sess) {
      log('new session', sessionId);
      const saved = loadScrollback(sessionId);
      const s: Session = {
        id: sessionId, pty: null as unknown as IPty, tap: null,
        clients: new Map(), owner: null, ownerLeftAt: 0, ...saved,
        killTimer: null, reconcileTimer: null, cols: 80, rows: 24,
        outBuf: '', outTimer: null,
      };
      // Seed the host indicator before the shell's first prompt renders. It
      // sits first in the scrollback, so any later prompt title (incl. an
      // `aura jump` target) naturally overrides it on replay.
      if (saved.buffer.length === 0) bufferPush(s, oscTitle(HOST_LABEL));
      // Tap the pane BEFORE attaching the client (creating the session if
      // needed), so the first prompt is already in the raw stream. A session
      // that was running before we tapped it gets one repaint of its current
      // screen — plus its history if we have no saved replay for it.
      const existed = tmuxBin ? tmuxHasSession(sessionId) : false;
      s.tap = tmuxBin
        ? openPaneTap(sessionId, (d) => pushOutput(s, stripTerminalQueries(d)), { cols: 80, rows: 24, ...shellSpec() })
        : null;
      if (s.tap && existed) bufferPush(s, paneRepaint(sessionId, saved.buffer.length === 0));
      if (tmuxBin && !s.tap) log('pane tap unavailable', sessionId, '— showing tmux client output');
      s.pty = spawnPty(sessionId, 80, 24);
      sess = s;
      sessions.set(sessionId, sess);
      attachPtyOutput(sess);
      startReconcile(sess);
    }
    attachWs(sess, ws, browserId, launchClaim);
  });

  return ptyWss;
}
