import type { Command } from 'commander';
import { stdin, stdout, env as procEnv } from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { moveCursor, clearScreenDown } from 'node:readline';
import { api } from '../lib/client.js';
import { color, fail, info, ok, warn } from '../lib/format.js';
import { existsSync } from 'node:fs';
import { enterSandbox, enterSidecar, parseHomeMode, setTerminalHost, callerHostLabel } from '../lib/enter-sandbox.js';
import type { HomeMode } from '../lib/exec-client.js';
import { resolveInstance, resolveSessionTarget, resolveSidecar } from '../lib/resolve.js';
import { sidecarId } from '../lib/resources.js';
import { truncateAnsi } from '../lib/tui.js';
import { jumpWorkspace } from '../lib/jump-workspace.js';
import { classifyOwnership, SYSTEM_ID_PATTERN } from '@aura/core/runtime-ownership';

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

/** The pre-D121 master's fixed name: used only while no shell on the daemon carries ownership labels. */
const LEGACY_MASTER = 'aura-shell';

/** True when the calling process is already inside the master container.
 *  Detected via $HOSTNAME (docker sets this to the container name unless
 *  the caller overrides). Used to hide the MASTER picker row so we don't
 *  offer "jump into the place you already are". */
function isInsideMaster(): boolean {
  return (procEnv['HOSTNAME'] ?? '') === LEGACY_MASTER;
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
    .description('Open a session inside a running app\'s real environment in this terminal (D74). Your home there is --home private (default: your Private Home, as your user), app (the app\'s App Home, as the app\'s identity) or ephemeral (an empty home, gone on exit). Without a target: interactive picker. With a target (app id or instance id): straight in; add --sidecar to enter one of its sidecars (owner only, the image\'s user).')
    .option('-s, --sidecar <id>', 'Enter this sidecar of the target instead (IDs: aura get inst <id> sidecars)')
    .option('--home <mode>', 'private (default) | app | ephemeral')
    .option('--no-services', 'Picker: hide services, show only user apps')
    .option('--no-apps',     'Picker: hide apps, show only services')
    .option('-m, --master',  'Skip the picker and jump straight into the master container (alias of `aura jump master`)')
    .option('--system-id <id>', 'With master: the installation whose master to enter (several on one daemon; default $AURA_SYSTEM_ID)')
    .addHelpText('after', `
Examples:
  aura jump                                   # picker
  aura jump com.aura.counter                  # app id (one running instance) or instance id
  aura jump io.lakner.improvementboard --home app   # the app's App Home, as the app (e.g. a login)
  aura jump some.untrusted.app --home ephemeral
  aura jump io.lakner.hermes --sidecar runtime
  aura jump --sidecar db                      # a sidecar of the app you are in ($APP_INSTANCE_ID)
  aura jump master                            # master container (an \`aura root\` tab or the host only; -m = alias)
`)
    .action(async (target: string | undefined, opts: { services?: boolean; apps?: boolean; master?: boolean; sidecar?: string; home?: string; systemId?: string }) => {
      const home = parseHomeMode(opts.home);
      if (home && opts.sidecar) fail('--home does not apply to a sidecar: a sidecar session has the image\'s own user and home');
      if (!stdin.isTTY || !stdout.isTTY) {
        fail('aura jump needs a TTY (you piped/redirected stdio). For a one-off command use `aura exec inst <id> [-c <sidecar>] -- <cmd>`.');
      }
      if (opts.master || target === 'master') {
        if (opts.sidecar) fail('a master has no sidecars');
        enterMasterContainer(opts.systemId); return;
      }
      if (target || opts.sidecar) { await jumpDirect(target, opts.sidecar, home); return; }
      const instanceTargets = await collectTargets(opts.apps !== false, opts.services !== false);
      // Master is always offered (unless we're already inside it) — it's a
      // useful escape hatch even when no apps are running, so we don't
      // honour --no-apps / --no-services for it.
      const targets: JumpTarget[] = [];
      if (!isInsideMaster() && hasDockerSocket()) targets.push({ kind: 'master', appName: 'MASTER', state: 'shell' });
      targets.push(...instanceTargets);
      if (targets.length === 0) {
        info('No running instances to jump into. Launch an app first.');
        return;
      }
      const pick = await pickInteractively(targets);
      if (!pick) { info('jump cancelled'); return; }
      if (pick.kind === 'master') { enterMasterContainer(opts.systemId); return; }
      await jumpInto(pick.instanceId, pick.appId, home);
    });
}

/** The session into an instance, landing in the app's workspace when it has one. */
async function jumpInto(instanceId: string, appId: string, home: HomeMode | undefined): Promise<void> {
  // The listing is the owner's; a member jumps without the workspace hint (the bridge authorizes the session).
  const apps = await api.get<Array<{ manifest: { id: string; metadata?: Record<string, unknown> } }>>('/api/apps').catch(() => []);
  const app = apps.find(a => a.manifest.id === appId);
  const startDir = app && jumpWorkspace(app.manifest);
  enterSandbox(instanceId, appId, { ...(startDir ? { startDir } : {}), ...(home ? { home } : {}) });
}

/**
 * `aura jump <target> [--sidecar <id>]` — no picker. The target is an instance
 * id, or an app id with exactly one running instance (lib/resolve.ts). With
 * only --sidecar, the sidecar belongs to the app the caller is in.
 */
async function jumpDirect(target: string | undefined, sidecar: string | undefined, home: HomeMode | undefined): Promise<void> {
  const token = target ?? procEnv['APP_INSTANCE_ID'];
  if (!token) fail('aura jump --sidecar <id> needs a target outside an app: aura jump <app|instance> --sidecar <id>');
  const inst = sidecar ? await resolveInstance(token) : await resolveSessionTarget(token);
  if (sidecar) {
    const sc = await resolveSidecar(inst.instanceId, sidecar);
    enterSidecar(inst.instanceId, sc.service || sc.id, `${inst.instanceId}/${sidecarId(sc)}`);
    return;
  }
  await jumpInto(inst.instanceId, inst.appId, home);
}

/** The Docker socket is here: an `aura root` tab (J.6) or the host. Nowhere else since stream J. */
function hasDockerSocket(): boolean {
  return existsSync('/var/run/docker.sock');
}

/** A docker CLI read (no shell): stdout, '' on failure. */
function dockerRead(args: string[]): string {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return r.status === 0 ? r.stdout : '';
}

/** A master as the resolver found it: its exact container id, how, and its systemId when labelled. */
export interface MasterTarget { container: string; name: string; via: 'label' | 'legacy'; systemId?: string }

/**
 * The master container of an installation (D121 OQ-7), from the docker host, without the kernel: the one running
 * container labelled `aura.kind=shell` whose ownership metadata verifies for the full systemId (`--system-id`, else
 * $AURA_SYSTEM_ID, else the only verified shell on the daemon). Fails closed on two shells of one systemId (D-7) or
 * several installations without a systemId. Only while NO shell on the daemon is labelled (releases before the
 * D121 migration) the legacy name `aura-shell` is used, and said so.
 */
export function resolveMaster(systemId: string | undefined = procEnv['AURA_SYSTEM_ID'] || undefined, read: (args: string[]) => string = dockerRead): MasterTarget {
  if (systemId !== undefined && !SYSTEM_ID_PATTERN.test(systemId)) fail(`--system-id: not a canonical systemId: ${systemId}`);
  const ids = read(['ps', '-q', '--no-trunc', '--filter', 'label=aura.kind=shell', '--filter', 'status=running']).split('\n').map((l) => l.trim()).filter(Boolean);
  const shells = ids.map((id) => {
    const [cid, name, labels] = read(['inspect', '--type', 'container', '--format', '{{json .Id}}\t{{json .Name}}\t{{json .Config.Labels}}', id]).trim().split('\t');
    try { return { id: JSON.parse(cid ?? '""') as string, name: String(JSON.parse(name ?? '""')).replace(/^\//, ''), labels: (JSON.parse(labels ?? '{}') ?? {}) as Record<string, string> }; }
    catch { return null; }
  }).filter((x): x is { id: string; name: string; labels: Record<string, string> } => x !== null && Boolean(x.id));
  // Verified: complete metadata for the systemId the shell names (classified against that id; never by name).
  const verified = shells.filter((s) => {
    const sid = s.labels['aura.system-id'];
    return sid && SYSTEM_ID_PATTERN.test(sid) && classifyOwnership(s.labels, sid, { expectKind: 'shell' }).class === 'owned';
  });
  const pick = systemId ? verified.filter((s) => s.labels['aura.system-id'] === systemId) : verified;
  if (pick.length === 1) { const s = pick[0]!; return { container: s.id, name: s.name, via: 'label', systemId: s.labels['aura.system-id']! }; }
  if (pick.length > 1) {
    fail(systemId
      ? `runtime-duplicate-identity: ${pick.length} running masters carry systemId ${systemId} (${pick.map((s) => s.name).join(', ')}): reidentify the copy (aura system reidentify)`
      : `several Aura installations run on this daemon (${pick.map((s) => `${s.name} ${s.labels['aura.system-id']}`).join(', ')}): pass --system-id <id>`);
  }
  if (shells.length) {
    fail(systemId
      ? `no running master of systemId ${systemId} on this daemon (labelled shells: ${shells.map((s) => s.name).join(', ')})`
      : `runtime-ownership-ambiguous: the labelled shells on this daemon do not verify (${shells.map((s) => s.name).join(', ')}): nothing is entered`);
  }
  // No labelled shell at all: a release before the D121 migration.
  const legacy = read(['inspect', '--type', 'container', '--format', '{{.Id}}\t{{.State.Running}}', LEGACY_MASTER]).trim().split('\t');
  if (legacy[1] !== 'true' || !legacy[0]) fail(`no running master on this daemon (no labelled shell, no ${LEGACY_MASTER})`);
  return { container: legacy[0], name: LEGACY_MASTER, via: 'legacy' };
}

/**
 * Runs argv in the master as the host operator: `docker exec` of the resolved container. Keeps argv as given (no
 * shell), a TTY only when ours is one, forwards SIGINT/SIGTERM/SIGHUP/SIGWINCH and exits with the command's own code
 * (128 + signal when it was killed). Host-level authorization: only where the Docker socket is.
 */
export function execInMaster(argv: string[], opts: { systemId?: string; env?: Record<string, string>; banner?: boolean } = {}): void {
  if (!hasDockerSocket()) fail('the master is reached from the host or an `aura root` tab only (the Docker socket)');
  const m = resolveMaster(opts.systemId);
  if (m.via === 'legacy') warn(`master ${m.name}: no labelled shell on this daemon (a release before the D121 migration): using its legacy name`);
  const tty = Boolean(stdin.isTTY && stdout.isTTY);
  const envFlags: string[] = [];
  for (const [k, v] of Object.entries(opts.env ?? {})) envFlags.push('-e', `${k}=${v}`);
  const args = ['exec', '-i', ...(tty ? ['-t'] : []), ...envFlags, m.container, ...argv];
  if (opts.banner) {
    // Loud, multi-line banner: the master shell is the AuraOS process itself. Filesystem edits hit /workspace, /os
    // and /data directly; misbehaving processes can wedge the shell, the kernel, or every running sandbox at once.
    warn(`${color.bold('CAUTION')} — entering ${color.bold(m.name)} (master container${m.systemId ? `, systemId ${m.systemId}` : ''})`);
    warn(`Changes here run inside the live AuraOS shell process. Editing /workspace,`);
    warn(`/os, /data, or killing the wrong process can break the entire OS. Prefer`);
    warn(`an app sandbox unless you know exactly what you're touching.`);
    info(`entering master container ${color.bold(m.name)}`);
  }
  const restoreHost = callerHostLabel();
  if (opts.banner) setTerminalHost(m.name);
  const child = spawn('docker', args, { stdio: 'inherit' });
  // docker reads the TTY size once at attach: nudge it so the remote pty gets ours.
  if (tty) child.once('spawn', () => { for (const ms of [120, 600, 2000]) setTimeout(() => { try { child.kill('SIGWINCH'); } catch { /* exited */ } }, ms); });
  const forward = (sig: NodeJS.Signals) => () => { try { child.kill(sig); } catch { /* exited */ } };
  const handlers = (['SIGWINCH', 'SIGTERM', 'SIGHUP', ...(tty ? [] : ['SIGINT'])] as NodeJS.Signals[]).map((s) => [s, forward(s)] as const);
  for (const [s, h] of handlers) process.on(s, h);
  child.on('exit', (code, signal) => {
    for (const [s, h] of handlers) process.removeListener(s, h);
    if (opts.banner) { setTerminalHost(restoreHost); ok(`shell exited (code ${code ?? 0})`); }
    const sigNo = signal ? (({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 1) : 0;
    process.exit(code ?? 128 + sigNo);
  });
  child.on('error', (err) => fail(`docker exec failed: ${err.message}`));
}

/** `aura jump master` / `-m`: an interactive shell in the master, with the TUI env passthrough of a jump. */
function enterMasterContainer(systemId?: string): void {
  execInMaster(['bash', '-i'], {
    banner: true,
    ...(systemId ? { systemId } : {}),
    env: {
      TERM:      procEnv['TERM']      ?? 'xterm-256color',
      COLORTERM: procEnv['COLORTERM'] ?? 'truecolor',
      LANG:      procEnv['LANG']      ?? 'C.UTF-8',
      LC_ALL:    procEnv['LC_ALL']    ?? 'C.UTF-8',
    },
  });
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
