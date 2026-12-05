import type { Command } from 'commander';
import { stdin, stdout, env as procEnv } from 'node:process';
import { moveCursor, clearScreenDown } from 'node:readline';
import { api } from '../lib/client.js';
import { color, fail, info, warn } from '../lib/format.js';
import { APP_CREDENTIALS_NOTICE, enterSandbox, enterSidecar, parseHomeMode, setTerminalHost, callerHostLabel } from '../lib/enter-sandbox.js';
import type { HomeMode } from '../lib/exec-client.js';
import { resolveInstance, resolveSessionTarget, resolveSidecar } from '../lib/resolve.js';
import { sidecarId } from '../lib/resources.js';
import { truncateAnsi } from '../lib/tui.js';
import { jumpWorkspace } from '../lib/jump-workspace.js';
import { MASTER_TARGET, jumpPlan, type NetworkMode } from '../lib/jump-plan.js';
import { runSession } from '../lib/exec-client.js';
import { isShellHostname } from '@aura/core/runtime-master';

interface InstanceLite {
  instanceId: string;
  appId: string;
  state: string;
  port: number | null;
  inPool?: boolean;
  sandbox?: 'proot' | 'container';
}
interface AppDto {
  manifest: { id: string; name: string; componentType?: 'activity' | 'service' };
  instances: InstanceLite[];
}

/** Discriminated union: `kind: 'instance'` is the app/service rows we
 *  already had; `kind: 'master'` is the new shortcut into `aura-shell`. */
type JumpTarget =
  | {
      kind: 'instance';
      instanceId: string;
      appId: string;
      appName: string;
      state: string;
      port: number | null;
      isService: boolean;
      sandbox?: 'proot' | 'container';
    }
  | {
      kind: 'master';
      appName: string;       // 'MASTER' — kept for renderRow uniformity
      state: string;         // 'shell' — purely cosmetic in the picker
    };

/** True when the calling process is already inside the master container.
 *  Detected via $HOSTNAME: the shell's hostname is its scoped container
 *  hostname `aura-<scope>-shell` (D121 O3) or, before the migration, its alias;
 *  the container runtime's one rule decides (`isShellHostname`). Used to hide
 *  the MASTER picker row so we don't offer "jump into the place you already are". */
function isInsideMaster(): boolean {
  return isShellHostname(procEnv['HOSTNAME'] ?? '');
}

/**
 * Interactive picker: arrow-key list of running app/service instances.
 * Enter selects → exec proot in the current terminal (same session, no
 * subshell — when the user `exit`s the proot they're back where they
 * launched `aura jump` from).
 */
export function registerJump(program: Command): void {
  program
    .command('jump [target]')
    .alias('j')
    .summary('Jump into a running app or one of its sidecars (picker without a target).')
    .description('Open a session inside a running app\'s real environment in this terminal (D74). Your home there is --home private (default: your Private Home, as your user), app (the app\'s App Home, as the app\'s identity) or ephemeral (an empty home, gone on exit). Without a target: interactive picker. With a target (app id, instance id, or `master`: the owner\'s own isolated session on the master): straight in; add --sidecar to enter one of its sidecars (owner only, the image\'s user). --root runs as Linux root inside the target after a fresh password approval (your Private Home idmapped, or /root with --root-home); never the Docker socket, never detachable.')
    .option('-s, --sidecar <id>', 'Enter this sidecar of the target instead (IDs: aura get inst <id> sidecars)')
    .option('--home <mode>', 'private (default) | app | ephemeral')
    .option('-d, --detach',  'A session that outlives this terminal (D116): Ctrl-P Ctrl-Q detaches; aura session ls|attach|end')
    .option('--no-services', 'Picker: hide services, show only user apps')
    .option('--no-apps',     'Picker: hide apps, show only services')
    .option('--root',        'As Linux root inside the target (D116; fresh approval with your password): your Private Home, idmapped')
    .option('--root-home',   'With --root: HOME /root instead (your Private Home is not mounted)')
    .option('-m, --master',  'Legacy: = aura jump master --root --root-home (through the kernel, fresh approval)')
    .option('--network <mode>', 'Master only: outbound (default) | none (isolated) | host (refused until secured)')
    .addHelpText('after', `
Examples:
  aura jump                                   # picker
  aura jump com.aura.counter                  # app id (one running instance) or instance id
  aura jump io.lakner.improvementboard --home app   # the app's App Home, as the app (e.g. a login)
  aura jump some.untrusted.app --home ephemeral
  aura jump io.lakner.hermes --detach            # outlives this terminal: aura session ls|attach|end
  aura jump io.lakner.hermes --sidecar runtime
  aura jump --sidecar db                      # a sidecar of the app you are in ($APP_INSTANCE_ID)
  aura jump master                            # the master, as you, with your Private Home (owner only)
  aura jump com.aura.counter --root           # root inside the app, your Private Home (idmapped); password approval
  aura jump master --root --root-home         # root on the master, HOME /root; password approval
  aura jump -m                                # = aura jump master --root --root-home
  aura jump -m --network none                 # the same, isolated (no network)
  (the Docker socket: only \`aura master\`; host operator: \`aura exec master -- <cmd>\`)
`)
    .action(async (target: string | undefined, opts: { services?: boolean; apps?: boolean; master?: boolean; sidecar?: string; home?: string; detach?: boolean; root?: boolean; rootHome?: boolean; network?: string }) => {
      const home = parseHomeMode(opts.home);
      const plan = jumpPlan(target, { ...(home ? { home } : {}), ...(opts.sidecar ? { sidecar: opts.sidecar } : {}), detach: !!opts.detach, master: !!opts.master, root: !!opts.root, rootHome: !!opts.rootHome, ...(opts.network ? { network: opts.network } : {}) });
      if ('error' in plan) fail(plan.error);
      if (!stdin.isTTY || !stdout.isTTY) {
        fail('aura jump needs a TTY (you piped/redirected stdio). For a one-off command use `aura exec inst <id> [-c <sidecar>] -- <cmd>`.');
      }
      if (plan.kind === 'sidecar') { await jumpDirect(plan.target, plan.sidecar, undefined, false); return; }
      if (plan.kind === 'session') {
        if (plan.root) { await jumpRoot(plan.target, plan.root, plan.network); return; }
        if (plan.target === MASTER_TARGET) { enterMaster(plan.network); return; }
        await jumpDirect(plan.target, undefined, plan.home, plan.detach);
        return;
      }
      const instanceTargets = await collectTargets(opts.apps !== false, opts.services !== false);
      // Master is always offered (unless we're already inside it) — it's a
      // useful escape hatch even when no apps are running, so we don't
      // honour --no-apps / --no-services for it.
      const targets: JumpTarget[] = [];
      if (!isInsideMaster()) targets.push({ kind: 'master', appName: 'MASTER', state: 'shell' });
      targets.push(...instanceTargets);
      if (targets.length === 0) {
        info('No running instances to jump into. Launch an app first.');
        return;
      }
      const pick = await pickInteractively(targets);
      if (!pick) { info('jump cancelled'); return; }
      if (pick.kind === 'master') { enterMaster(undefined); return; }
      await jumpInto(pick.instanceId, pick.appId, home, plan.detach);
    });
}

/**
 * D116 §2.2: your session on the master (owner only in the alpha): your identity and Private Home, in a
 * namespace of its own (the data dir, secrets and socket masked, /workspace read-only, no network).
 */
function enterMaster(network: NetworkMode | undefined): void {
  info(`entering the ${color.bold('master')} as you (home: private; /data, secrets and the socket hidden, /workspace read-only; network: ${network ?? 'outbound'})`);
  const restore = callerHostLabel();
  setTerminalHost('MASTER');
  void runSession({ instanceId: MASTER_TARGET, kind: 'jump', tty: true, home: 'private', ...(network ? { network } : {}) }).then((s) => {
    setTerminalHost(restore);
    if (!s.opened) fail(`master session refused: ${s.reason}`);
    process.exit(s.code ?? 1);
  });
}

/**
 * D116 §2.3/§2.4: a root session in the target, after a fresh approval bound to target, HOME, runtime and this
 * session (POST /api/sessions/root). Never the Docker socket, never detachable. A runtime that can't do it
 * refuses before anything is asked (§4.1), and nothing falls back to a user session.
 */
async function jumpRoot(target: string, home: 'private' | 'root', network: NetworkMode | undefined): Promise<void> {
  const instanceId = target === MASTER_TARGET ? MASTER_TARGET : (await resolveSessionTarget(target)).instanceId;
  const r = await api.post<{ grant?: string; error?: string; message?: string; hint?: string }>('/api/sessions/root', { target: instanceId, home, ...(network ? { network } : {}) })
    .catch((err: Error) => ({ error: 'refused', message: err.message }) as { grant?: string; error?: string; message?: string; hint?: string });
  if (!r.grant) fail(`${r.message ?? r.error ?? 'refused'}${r.hint ? `\n${r.hint}` : ''}`);
  warn(`${color.bold('ROOT')} in ${instanceId}, HOME ${home === 'root' ? '/root (your Private Home is not mounted)' : 'your Private Home (idmapped)'}; no Docker socket. \`exit\` ends it.`);
  if (instanceId !== MASTER_TARGET) warn(APP_CREDENTIALS_NOTICE);
  const restore = callerHostLabel();
  setTerminalHost(`ROOT ${instanceId}`);
  const s = await runSession({ instanceId, kind: 'jump', tty: true, home, root: r.grant!, ...(network ? { network } : {}) });
  setTerminalHost(restore);
  if (!s.opened) fail(`root session refused: ${s.reason}`);
  process.exit(s.code ?? 1);
}

/** The session into an instance, landing in the app's workspace when it has one. */
async function jumpInto(instanceId: string, appId: string, home: HomeMode | undefined, detach = false): Promise<void> {
  // The listing is the owner's; a member jumps without the workspace hint (the bridge authorizes the session).
  const apps = await api.get<Array<{ manifest: { id: string; metadata?: Record<string, unknown> } }>>('/api/apps').catch(() => []);
  const app = apps.find(a => a.manifest.id === appId);
  const startDir = app && jumpWorkspace(app.manifest);
  enterSandbox(instanceId, appId, { ...(startDir ? { startDir } : {}), ...(home ? { home } : {}), ...(detach ? { detach } : {}) });
}

/**
 * `aura jump <target> [--sidecar <id>]` — no picker. The target is an instance
 * id, or an app id with exactly one running instance (lib/resolve.ts). With
 * only --sidecar, the sidecar belongs to the app the caller is in.
 */
async function jumpDirect(target: string | undefined, sidecar: string | undefined, home: HomeMode | undefined, detach = false): Promise<void> {
  const token = target ?? procEnv['APP_INSTANCE_ID'];
  if (!token) fail('aura jump --sidecar <id> needs a target outside an app: aura jump <app|instance> --sidecar <id>');
  const inst = sidecar ? await resolveInstance(token) : await resolveSessionTarget(token);
  if (sidecar) {
    const sc = await resolveSidecar(inst.instanceId, sidecar);
    enterSidecar(inst.instanceId, sc.service || sc.id, `${inst.instanceId}/${sidecarId(sc)}`);
    return;
  }
  await jumpInto(inst.instanceId, inst.appId, home, detach);
}

async function collectTargets(showApps: boolean, showServices: boolean): Promise<Extract<JumpTarget, { kind: 'instance' }>[]> {
  const apps = await api.get<AppDto[]>('/api/apps');
  const out: Extract<JumpTarget, { kind: 'instance' }>[] = [];
  for (const a of apps) {
    const isService = a.manifest.componentType === 'service';
    if (isService && !showServices) continue;
    if (!isService && !showApps)     continue;
    for (const inst of a.instances) {
      // Skip warm-pool members — they're spawn-warmed but not user-attached,
      // and jumping into one would consume the pool slot in a surprising way.
      if (inst.inPool) continue;
      // Skip dead or pre-resumed instances: a `creating`/`destroyed` proot
      // isn't actually serving anything to jump into.
      if (inst.state !== 'resumed' && inst.state !== 'paused' && inst.state !== 'started') continue;
      out.push({
        kind:       'instance',
        instanceId: inst.instanceId,
        appId:      inst.appId,
        appName:    a.manifest.name,
        state:      inst.state,
        port:       inst.port,
        isService,
        sandbox:    inst.sandbox,
      });
    }
  }
  // Sort: apps first (alphabetical), then services. Within each group keep
  // the AppManager's natural instance order so a returning user sees stable
  // numbering across calls.
  out.sort((x, y) => {
    if (x.isService !== y.isService) return x.isService ? 1 : -1;
    if (x.appName   !== y.appName)   return x.appName.localeCompare(y.appName);
    return x.instanceId.localeCompare(y.instanceId);
  });
  return out;
}

// ─── Picker ────────────────────────────────────────────────────────────────
// Minimal arrow-key picker. Renders once, redraws in-place on key events by
// moving the cursor up by the number of lines previously written. Avoids
// pulling in a 200KB-min picker library — the CLI is bundled with esbuild and
// the user runs it from inside a small proot, so size matters.
//
// The frame is always sized to the terminal: at most rows-1 physical lines
// (so the cursor-up redraw move can never run off the top of the screen) and
// every line clipped to the terminal width (so nothing hard-wraps and breaks
// the line count). When the list is taller than the window it scrolls behind
// dim "↑/↓ N more" indicators, and on short terminals chrome (blank
// separators, section headers, the hint line) is dropped progressively.

const KEY_UP    = '\x1b[A';
const KEY_DOWN  = '\x1b[B';
const KEY_ENTER = '\r';
const KEY_ESC   = '\x1b';
const KEY_CTRLC = '\x03';

const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
function renderRow(t: JumpTarget, selected: boolean, idx: number, nameWidth: number, showDetail: boolean): string {
  const cursor = selected ? color.green('▸') : ' ';
  const slot   = color.dim(`[${idx + 1}]`.padStart(4));
  const name   = (selected ? color.bold : color.green)(t.appName.slice(0, nameWidth).padEnd(nameWidth));
  const badge  = typeBadge(t);
  if (t.kind === 'master') {
    // Master row: no instance id or port, just a fixed label so it stands
    // out from the app/service rows that follow.
    const label = showDetail ? ' ' + color.dim('· aura-shell (master container)') : '';
    return `  ${cursor} ${slot} ${name} ${badge}${label}`;
  }
  if (!showDetail) return `  ${cursor} ${slot} ${name} ${badge}`;
  const inst = color.dim(`· ${t.instanceId}`);
  const port = t.port ? ' ' + color.dim(`:${t.port}`) : '';
  return `  ${cursor} ${slot} ${name} ${badge} ${inst}${port}`;
}
/** Badge says what the row IS (HOST / APP / SVC) — more useful at a glance
 *  than the run-state, which is almost always 'resumed'. The state still
 *  shows through glyph + color: green ● running, yellow ◐ paused. It also
 *  keeps app/service rows distinguishable in compact mode when the section
 *  headers are dropped. */
function typeBadge(t: JumpTarget): string {
  if (t.kind === 'master') return color.green('◆ HOST');
  const label = (t.isService ? 'SVC' : 'APP').padEnd(4);
  return t.state === 'paused' ? color.yellow('◐ ' + label) : color.green('● ' + label);
}
function sectionHeader(label: string): string {
  return '  ' + color.dim(`── ${label} ${'─'.repeat(Math.max(0, 40 - label.length))}`);
}

/** Exported for the pty test harness (test-tui/) — not part of the CLI API. */
export async function pickInteractively(targets: JumpTarget[]): Promise<JumpTarget | null> {
  // Default selection: prefer the first app instance (most common case).
  // Fall back to whatever is first in the list — that's MASTER when nothing
  // is running, which is the only reachable target then anyway.
  let idx = targets.findIndex((t) => t.kind === 'instance' && !t.isService);
  if (idx < 0) idx = 0;

  let linesWritten = 0;
  let scrollTop = 0; // first visible body line when the list scrolls

  const draw = (firstTime: boolean) => {
    const rows = stdout.rows || 24;
    const cols = stdout.columns || 80;
    if (!firstTime) {
      // Frames are capped at rows-1 lines, so this normally moves exactly to
      // the top of the previous frame. After a shrink-resize the old frame
      // may be taller than the screen — clamp so we never ask the terminal
      // to move above row 0 (it would silently undershoot and misalign).
      moveCursor(stdout, 0, -Math.min(linesWritten, rows - 1));
      clearScreenDown(stdout);
    }

    // Narrow terminals: shrink the name column and drop the id/port detail
    // before resorting to hard clipping.
    const showDetail = cols >= 60;
    const nameWidth  = Math.max(6, Math.min(14, cols - 22));

    // Body = physical lines (no embedded newlines), each row tagged with its
    // target index so the scroll window can follow the selection.
    // The master row sits on top with no header of its own — the section
    // headers act as separators before the APPS and SERVICES groups.
    // Compactness levels: 0 = blank separators + section headers (the full
    // layout), 1 = headers only, 2 = no headers (the APP/SVC badge keeps the
    // groups distinguishable).
    const buildBody = (level: number): { text: string; target?: number }[] => {
      const body: { text: string; target?: number }[] = [];
      let lastSection = '';
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i]!;
        const section = t.kind === 'master' ? 'MASTER' : t.isService ? 'SERVICES' : 'APPS';
        if (level <= 1 && section !== lastSection) {
          if (section !== 'MASTER') {
            if (level === 0) body.push({ text: '' });
            body.push({ text: sectionHeader(section) });
          }
          lastSection = section;
        }
        body.push({ text: renderRow(t, i === idx, i, nameWidth, showDetail), target: i });
      }
      return body;
    };
    const chromeFor = (level: number): { top: string[]; bottom: string[] } => {
      const title = '  ' + color.bold('AURA  JUMP');
      const hint  = color.dim('  ↑↓ navigate   1–9 quick-pick   ↵ enter   q/^C cancel');
      if (level === 0) return { top: ['', title, hint], bottom: [''] };
      if (level <= 2)  return { top: [title, hint], bottom: [] };
      return { top: [title], bottom: [] }; // level 3: title only
    };

    // Cap every frame at rows-1 lines so the redraw cursor-up move is always
    // valid. Pick the least-compact level whose full frame fits; if even the
    // most compact one doesn't, scroll the body behind ↑/↓ indicators.
    const budget = Math.max(3, rows - 1);
    let lines: string[] | null = null;
    for (let level = 0; level <= 3; level++) {
      const { top, bottom } = chromeFor(level);
      const body = buildBody(level);
      if (top.length + body.length + bottom.length <= budget) {
        lines = [...top, ...body.map((b) => b.text), ...bottom];
        scrollTop = 0;
        break;
      }
    }
    if (!lines) {
      const { top } = chromeFor(3);
      const body = buildBody(3);
      const window = Math.max(1, budget - top.length - 2); // 2 lines reserved for the ↑/↓ indicators
      const selPos = body.findIndex((b) => b.target === idx);
      if (selPos < scrollTop) scrollTop = selPos;
      if (selPos >= scrollTop + window) scrollTop = selPos - window + 1;
      scrollTop = Math.max(0, Math.min(scrollTop, body.length - window));
      const above = scrollTop;
      const below = body.length - (scrollTop + window);
      lines = [
        ...top,
        above > 0 ? color.dim(`    ↑ ${above} more`) : '',
        ...body.slice(scrollTop, scrollTop + window).map((b) => b.text),
        below > 0 ? color.dim(`    ↓ ${below} more`) : '',
      ];
    }

    // Clip to cols-1 so no line can hard-wrap (a wrapped line would occupy
    // two rows and desync linesWritten from the real cursor position).
    const text = lines.map((l) => truncateAnsi(l, Math.max(1, cols - 1))).join('\n') + '\n';
    stdout.write(text);
    linesWritten = lines.length;
  };

  return new Promise<JumpTarget | null>((resolve) => {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    stdout.write(HIDE_CURSOR);

    const onResize = () => draw(false);

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdout.removeListener('resize', onResize);
      stdout.write(SHOW_CURSOR);
      stdin.setRawMode(false);
      stdin.pause();
    };

    const onData = (data: string) => {
      // Esc is intentionally NOT a cancel key — pressing Esc inside a
      // browser-fullscreen terminal would exit fullscreen. Use Ctrl-C or 'q'
      // (handled further down) to cancel the picker instead.
      if (data === KEY_ESC) return;
      if (data === KEY_CTRLC) {
        cleanup();
        resolve(null);
        return;
      }
      if (data === KEY_ENTER) {
        cleanup();
        resolve(targets[idx] ?? null);
        return;
      }
      if (data === KEY_UP) {
        idx = (idx - 1 + targets.length) % targets.length;
        draw(false);
        return;
      }
      if (data === KEY_DOWN) {
        idx = (idx + 1) % targets.length;
        draw(false);
        return;
      }
      // Digit 1-9 → quick pick that slot
      if (data >= '1' && data <= '9') {
        const n = parseInt(data, 10) - 1;
        if (n < targets.length) {
          idx = n;
          cleanup();
          resolve(targets[idx]!);
          return;
        }
      }
      // 'q' to quit, vim-style hjkl
      if (data === 'q') { cleanup(); resolve(null); return; }
      if (data === 'k') { idx = (idx - 1 + targets.length) % targets.length; draw(false); return; }
      if (data === 'j') { idx = (idx + 1) % targets.length; draw(false); return; }
    };

    stdin.on('data', onData);
    stdout.on('resize', onResize);
    draw(true);
  });
}
