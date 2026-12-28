/**
 * `aura master`: the master root session (D116 D-2 A; Phase 5 stream J.6, P5-4, D55). `aura root` is its exact
 * alias and prints a deprecation notice.
 *
 *   aura master             in your System Terminal: ask (password approval in
 *                           the desktop, or `aura approve` on the host), then a
 *                           root session in THIS Terminal instance: HOME /root on
 *                           the master operator home, no Private Home, the Docker
 *                           socket in that session only; `exit` ends it
 *   aura master -- <cmd…>   the same root session for one command, without a TTY
 *   aura master ls          the open master sessions
 *   aura master end [inst]  End them (one Terminal instance, or all)
 *
 * Normal tabs stay at your uid with no socket. The session never survives a
 * Terminal or kernel restart and never detaches. The owner can turn it off with
 * the security option `aura-root` (both names); then recovery is `docker exec`
 * on the host. Future permission id (D124): `system.master-session.open`.
 */
import type { Command } from 'commander';
import { env as procEnv, stdin, stdout } from 'node:process';
import { TERMINAL_APP_ID } from '@aura/core/system-apps';
import { api } from '../lib/client.js';
import { color, fail, info, ok, warn } from '../lib/format.js';
import { runSession } from '../lib/exec-client.js';
import { callerHostLabel, setTerminalHost } from '../lib/enter-sandbox.js';

interface RootTabDto { sessionId: string; instanceId: string; userId: string | null; startedAt: string }

export function registerRoot(program: Command): void {
  registerMasterCommand(program, 'master');
  registerMasterCommand(program, 'root');
}

/** `aura master` and its deprecated exact alias `aura root` (D116 D-2 A): one implementation. */
function registerMasterCommand(program: Command, name: 'master' | 'root'): void {
  const alias = name === 'root';
  const deprecated = () => { if (alias) warn('`aura root` is deprecated: it is `aura master` (the same session); use `aura master`.'); };
  const master = program
    .command(`${name} [cmd...]`, { hidden: alias })
    .summary(alias ? 'Deprecated alias of `aura master`.' : 'Open a master root session (root, /root, the Docker socket) in your Terminal (password approval).')
    .description(`${alias ? 'Deprecated: the same as `aura master`. ' : ''}Open a master root session in your own System Terminal: root with Docker's default capabilities, HOME /root on the master operator home, no Private Home, and the Docker socket in that session only. Needs your approval with the password (or \`aura approve\` on the host). \`exit\` ends it.`)
    .action(async (cmd: string[]) => {
      deprecated();
      const instanceId = procEnv['APP_INSTANCE_ID'];
      if (!instanceId || procEnv['APP_ID'] !== TERMINAL_APP_ID) fail(`aura ${name} runs in your System Terminal (it opens a master session in that Terminal)`);
      if (procEnv['AURA_ROOT_SESSION'] === '1') fail('this already is a master session');
      const oneShot = cmd.length > 0;
      if (!oneShot && (!stdin.isTTY || !stdout.isTTY)) fail(`aura ${name} needs a TTY (or a command: aura ${name} -- <cmd…>)`);
      const r = await api.post<{ grant?: string; error?: string; message?: string }>('/api/admin/root', { instanceId });
      if (!r.grant) fail(`aura ${name}: ${r.message ?? r.error ?? 'refused'}`);
      if (oneShot) {
        const s = await runSession({ instanceId, kind: 'exec', tty: false, argv: cmd, home: 'master', root: r.grant! });
        if (!s.opened) fail(`master session refused: ${s.reason}`);
        process.exit(s.code ?? 1);
      }
      warn(`${color.bold('MASTER')}: root in ${instanceId}, HOME /root, with the Docker socket (full control of the host). \`exit\` ends it.`);
      const restore = callerHostLabel();
      setTerminalHost(`MASTER ${instanceId}`);
      const s = await runSession({ instanceId, kind: 'jump', tty: true, home: 'master', root: r.grant! });
      setTerminalHost(restore);
      if (!s.opened) fail(`master session refused: ${s.reason}`);
      ok(`master session ended (code ${s.code ?? 1})`);
      process.exit(s.code ?? 1);
    });

  master
    .command('ls')
    .description('The open master sessions.')
    .action(async () => {
      deprecated();
      const r = await api.get<{ enabled: boolean; tabs: RootTabDto[] }>('/api/admin/root');
      if (!r.enabled) info(`aura master is disabled (security option aura-root): recovery is \`docker exec\` on the host`);
      if (!r.tabs.length) { info('no master session is open'); return; }
      for (const t of r.tabs) console.log(`${t.instanceId}\t${t.userId ?? '-'}\t${t.startedAt}\t${color.dim(t.sessionId)}`);
    });

  master
    .command('end [instance]')
    .description('End the master sessions of a Terminal instance (all without one).')
    .action(async (instance: string | undefined) => {
      deprecated();
      const q = instance ? `?instanceId=${encodeURIComponent(instance)}` : '';
      const r = await api.del<{ ended: string[] }>(`/api/admin/root${q}`);
      ok(r.ended.length ? `ended ${r.ended.length} master session(s)` : 'no master session was open');
    });
}
