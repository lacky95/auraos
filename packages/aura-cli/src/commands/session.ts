/**
 * `aura session ls|attach|end` (D116 WP-S): your detachable sessions (`aura jump --detach`). A session is
 * reattached only by its own user, re-authorized each time (S1); the owner lists (`--all`) and ends every
 * user's sessions but never attaches to another user's. Ending one ends its whole session (every process).
 */
import type { Command } from 'commander';
import { stdin, stdout } from 'node:process';
import { api } from '../lib/client.js';
import { viaBridge } from '../lib/enter-sandbox.js';
import { color, fail, info, ok, table, warn } from '../lib/format.js';

interface SessionRow { sessionId: string; instanceId: string; appId: string | null; userId: string | null; home: string; startedAt: string; state: string; detachedAt?: string }

async function list(all: boolean): Promise<SessionRow[]> {
  return (await api.get<{ sessions: SessionRow[] }>(`/api/sessions${all ? '?all=1' : ''}`)).sessions;
}

export function registerSession(program: Command): void {
  const cmd = program.command('session').description('Your detachable sessions (aura jump --detach): list, reattach, end');
  cmd.command('ls')
    .description('List your detachable sessions (the owner: --all lists every user\'s)')
    .option('--all', 'Every user\'s sessions (owner only)')
    .option('-o, --output <fmt>', 'table | json', 'table')
    .action(async (opts: { all?: boolean; output?: string }) => {
      const rows = await list(!!opts.all);
      if (opts.output === 'json') { stdout.write(`${JSON.stringify(rows, null, 2)}\n`); return; }
      if (!rows.length) { info('no detachable sessions open'); return; }
      stdout.write(`${table(rows.map((r) => ({
        SESSION: r.sessionId, APP: r.appId ?? '-', INSTANCE: r.instanceId, STATE: r.state, HOME: r.home, STARTED: r.startedAt,
        ...(opts.all ? { USER: r.userId ?? '-' } : {}),
      })))}\n`);
    });
  cmd.command('attach <sessionId>')
    .description('Reattach one of your detachable sessions in this terminal (Ctrl-P Ctrl-Q detaches again)')
    .action(async (sessionId: string) => {
      if (!stdin.isTTY || !stdout.isTTY) fail('aura session attach needs a TTY');
      const row = (await list(false)).find((r) => r.sessionId === sessionId);
      if (!row) fail(`no detachable session ${sessionId} of yours is open (aura session ls)`);
      info(`attaching ${color.bold(sessionId)} in ${row!.instanceId}`);
      viaBridge({ instanceId: row!.instanceId, kind: 'attach', session: sessionId, tty: true }, row!.appId ?? row!.instanceId);
    });
  cmd.command('end <sessionId>')
    .description('End a detachable session and every process in it (yours; the owner: anyone\'s)')
    .action(async (sessionId: string) => {
      await api.del(`/api/sessions/${encodeURIComponent(sessionId)}`);
      ok(`session ${sessionId} ended`);
    });
}

/**
 * D116 N15: before an operation that ends detachable sessions (`aura restart os`, `aura app stop`), name how
 * many it ends. Best effort: the owner's listing (`--all`); nothing is said when it can't be read.
 */
export async function warnDetachedSessions(what: string, filter: { appId?: string } = {}, verb = 'ends'): Promise<void> {
  let rows: SessionRow[];
  try { rows = await list(true); } catch { return; }
  const hit = rows.filter((r) => !filter.appId || r.appId === filter.appId);
  if (!hit.length) return;
  const users = new Set(hit.map((r) => r.userId ?? '?')).size;
  const detached = hit.filter((r) => r.state === 'detached').length;
  warn(`${what} ${verb} ${hit.length} detachable session(s) of ${users} user(s) (${detached} detached): aura session ls --all`);
}
