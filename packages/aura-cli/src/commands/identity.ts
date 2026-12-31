import type { Command } from 'commander';
import { color, fail, warn } from '../lib/format.js';
import { api, shellUrl } from '../lib/client.js';
import { inSandbox, isRunnerShellUrl, isTrustedShellUrl, resolveIdentity, shellFetch } from '../lib/identity.js';
import { issueSetupCode, SetupCodeRefused, type SetupTicketInput } from '../lib/setup-ticket.js';
import { registerSystemPatch } from './systemPatch.js';
import type { ReidentifyReport } from '@aura/core';

export type WhoamiResult =
  | { state: 'verified'; identity: Record<string, string>; login?: Record<string, string> }
  | { state: 'unavailable' | 'rejected' | 'unreachable'; status?: number };

const SENSITIVE_FIELD = /token|secret|credential|password|key|cookie/i;

/** Plain fields of the server's answer, never anything secret-shaped. */
function verifiedFields(body: unknown): Record<string, string> {
  const root = (body ?? {}) as Record<string, unknown>;
  return plainFields(root['principal'] && typeof root['principal'] === 'object' ? root['principal'] : root);
}

function plainFields(value: unknown): Record<string, string> {
  const source = value as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (SENSITIVE_FIELD.test(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return out;
}

export async function fetchWhoami(): Promise<WhoamiResult> {
  let res: Response;
  try {
    res = await shellFetch('/api/auth/whoami', { intent: 'whoami', signal: AbortSignal.timeout(8_000) });
  } catch {
    return { state: 'unreachable' };
  }
  if (res.status === 401) return { state: 'rejected', status: 401 };
  if (!res.ok) return { state: 'unavailable', status: res.status };
  const body = await res.json().catch(() => null);
  if (body === null) return { state: 'unavailable', status: res.status };
  const login = (body as Record<string, unknown>)['login'];
  return {
    state: 'verified',
    identity: verifiedFields(body),
    ...(login && typeof login === 'object' ? { login: plainFields(login) } : {}),
  };
}

/** What this process can see locally. Hints only, and never a secret value. */
export function localHints(): Record<string, string> {
  const url = shellUrl();
  const sent = resolveIdentity({ url, path: '/api/auth/whoami', intent: 'whoami' });
  const out: Record<string, string> = {
    shell: url,
    'shell trusted': isTrustedShellUrl(url) ? 'yes' : 'no (no implicit credentials are sent)',
    context: inSandbox() ? 'app sandbox' : 'no sandbox detected',
    'instance token': process.env['AURA_INSTANCE_TOKEN']
      ? (isRunnerShellUrl(url) ? 'present' : 'present, withheld from this URL')
      : 'none',
    // shellFetch adds the host operator's ticket when nothing else goes (lib/identity.ts).
    'credential sent': sent.source === 'none' && !inSandbox() && isTrustedShellUrl(url) ? 'operator-ticket' : sent.source,
  };
  const app = process.env['APP_ID'] ?? process.env['AURA_APP_ID'];
  const inst = process.env['APP_INSTANCE_ID'] ?? process.env['AURA_INSTANCE_ID'];
  if (app) out['app (claimed)'] = app;
  if (inst) out['instance (claimed)'] = inst;
  return out;
}

async function printCode(input: SetupTicketInput): Promise<void> {
  let ticket: { code: string; expiresAt: number };
  try {
    ticket = await issueSetupCode(input);
  } catch (err) {
    if (err instanceof SetupCodeRefused) fail(err.message);
    fail('could not create the code.');
    return;
  }
  process.stderr.write(`One-time code, valid until ${new Date(ticket.expiresAt).toISOString()}. It is shown only now:\n`);
  process.stdout.write(`${ticket.code}\n`);
  // Said always: only the running shell knows whether there is an owner, and this command opens no connection to it.
  if (input.purpose === 'setup') process.stderr.write('It creates the owner account. When there is an owner already, it does nothing: use `aura user reset-password <username>`.\n');
}

export function registerIdentity(program: Command): void {
  program
    .command('whoami')
    .description('Who the shell says you are, shown separately from what this process can see locally.')
    .option('-o, --output <format>', 'json')
    .action(async (opts: { output?: string }) => {
      const server = await fetchWhoami();
      const local = localHints();
      if (opts.output === 'json') {
        console.log(JSON.stringify({ server, local }, null, 2));
        return;
      }
      console.log(color.bold('Verified by the server'));
      if (server.state === 'verified') {
        for (const [k, v] of Object.entries(server.identity)) console.log(`  ${k}: ${v}`);
        if (Object.keys(server.identity).length === 0) console.log('  (no identity fields returned)');
      } else if (server.state === 'unavailable') {
        warn(`  not available (HTTP ${server.status}): the shell could not report a verified identity.`);
      } else if (server.state === 'rejected') {
        warn('  the shell rejected the credential that was sent (401).');
      } else {
        warn(`  cannot reach the shell at ${shellUrl()}.`);
      }
      if (server.state === 'verified' && server.login) {
        console.log(color.bold('Login session (information only, grants no authority)'));
        for (const [k, v] of Object.entries(server.login)) console.log(`  ${k}: ${v}`);
      }
      console.log(color.bold('Local hints (not proof)'));
      for (const [k, v] of Object.entries(local)) console.log(`  ${k}: ${v}`);
    });

  program
    .command('setup-code')
    .description('Host command: create a one-time owner setup code.')
    .action(() => printCode({ purpose: 'setup' }));

  const user = program.command('user').description('Account recovery (host commands): the owner and members.');
  user
    .command('reset-password <username>')
    .description('Host command: create a one-time password reset code.')
    .action((username: string) => {
      const name = username.trim();
      if (!name) fail('aura user reset-password <username>');
      return printCode({ purpose: 'reset', username: name });
    });

  user
    .command('rename <new-username>')
    .description('Rename your own account (D116), confirmed with your password: id, home folder and permissions stay; new sessions use the new name.')
    .action(async (username: string) => {
      if (!process.stdin.isTTY) fail('aura user rename asks for your password: run it in a terminal');
      const password = await readHidden('Your password: ');
      if (!password) fail('cancelled');
      let r: { username: string; changed: boolean };
      try {
        r = await api.post<{ username: string; changed: boolean }>('/api/auth/username', { username, current: password });
      } catch (err) {
        const e = err as Error & { body?: string };
        let message = e.message;
        try { const b = JSON.parse(e.body ?? '') as { error?: string; message?: string }; message = b.message ?? (b.error === 'invalid-credentials' ? 'the password is wrong' : b.error) ?? message; } catch { /* not JSON */ }
        fail(message);
      }
      console.log(r.changed ? `Your username is now ${r.username}. New sessions use it; this one keeps its environment.` : `Your username is already ${r.username}.`);
    });

  const system = program.command('system').description('This Aura\'s identity: its readable name, and host commands.');
  registerSystemPatch(system);
  type SystemName = { name: string | null; systemId: string };
  // `--json` belongs to `aura system name`; its subcommands read it from there.
  const shown = (r: SystemName, cmd: Command) => console.log(cmd.optsWithGlobals()['json'] ? JSON.stringify(r) : `${r.name ?? '(no name)'}\n${color.dim(r.systemId)}`);
  const NAME_ROUTE = '/api/os/system-name';
  const name = system
    .command('name')
    .description('The readable name of this Aura and its permanent systemId. The name is a label (two systems may share one); the systemId identifies the system.')
    .option('--json', 'print JSON')
    .action(async (_opts: unknown, cmd: Command) => shown(await api.get<SystemName>(NAME_ROUTE), cmd));
  name.command('new').description('Pick a new random name.')
    .action(async (_opts: unknown, cmd: Command) => shown(await api.post<SystemName>(NAME_ROUTE), cmd));
  name.command('set <name>').description('Set a name: one adjective and one noun from the Aura word lists, like lunar-rover.')
    .action(async (value: string, _opts: unknown, cmd: Command) => shown(await api.put<SystemName>(NAME_ROUTE, { name: value.trim().toLowerCase() }), cmd));
  name.command('release').description('Give the name up: this Aura has none until you pick or set one.')
    .action(async (_opts: unknown, cmd: Command) => shown(await api.del<SystemName>(NAME_ROUTE), cmd));
  system
    .command('reidentify')
    .description('Host command: give a copied /data its own identity (D47): new systemId and system key; identity.key, instance-token.key and the Context master key rotated; records re-sealed; inherited sessions, API keys and tokens invalidated. Run it with the shell stopped. Refused while the owner\'s user-id migration is armed or not finalized: run `aura admin user-id finalize` or `rollback` first.')
    .option('--yes', 'do not ask; for scripts (the test-instance copy runs it this way)')
    .action(async (opts: { yes?: boolean }) => {
      if (inSandbox()) fail(REIDENTIFY_HOST_HINT);
      // Loaded here: the kernel modules (Valkey, the stores) only for this command.
      const { reidentifyData, userIdMigrationReidentifyRefusal } = await import('@aura/core');
      const dataDir = process.env['AURA_DATA_DIR'] ?? '/data';
      const refusal = (err: unknown) => {
        const e = err as Error & { body?: { hint?: string } };
        return `reidentify: ${e.message}${e.body?.hint ? `\n  Fix: ${e.body.hint}` : ''}`;
      };
      // The ordering rule (D116 M2): asked before the prompt; reidentifyData checks it again.
      const pending = userIdMigrationReidentifyRefusal(dataDir);
      if (pending) fail(refusal(pending));
      if (!opts.yes) {
        if (!process.stdin.isTTY) fail('pass --yes to run without a prompt');
        process.stderr.write('A new systemId breaks every reference other systems hold to this one, and every session, API key and token of this /data stops working. Only for a COPY of /data, with the shell stopped. Type "reidentify": ');
        const answer = await new Promise<string>((resolve) => process.stdin.once('data', (d) => resolve(String(d).trim())));
        process.stdin.pause();
        if (answer !== 'reidentify') fail('cancelled');
      }
      let report: ReidentifyReport;
      try {
        report = await reidentifyData(dataDir);
      } catch (err) {
        fail(refusal(err));
      }
      for (const line of reidentifyLines(report)) console.log(line);
      console.log('Start the shell for it to take effect.');
    });
}

/**
 * Where reidentify runs (R-4 B): on the host, with the copy's shell stopped, in a one-off container that mounts the
 * copied data volume at /data (never `docker exec` into a running shell: the shell is named per installation scope,
 * `aura-<scope>-shell`, and must be stopped). The deployment is redeclared afterwards, as its own step.
 */
export const REIDENTIFY_HOST_HINT = 'this is a host command. Run it on the host with the copy\'s shell stopped, in a one-off container of the installation\'s shell image '
  + '(aura-<scope>-shell, the image its shell runs) that mounts the copied data volume at /data (AURA_DATA_DIR=/data aura system reidentify); then redeclare the copy\'s deployment '
  + '(Normal: AURA_APP_DATA_VOLUME=<the copy\'s data volume> release-ctl.sh env --redeclare --confirm redeclare, the volume named explicitly; '
  + 'Developer: os/install/identity-env.sh --redeclare-from --volume <data volume> in the copy\'s own checkout) and start it';

/** The report as text: categories and counts only. */
export function reidentifyLines(report: ReidentifyReport): string[] {
  const counts = (o: Record<string, number>) => Object.entries(o).map(([k, n]) => `${k} ${n}`).join(', ');
  return [
    `systemId ${report.systemId.previous ?? '(none)'} -> ${report.systemId.current}`,
    `rotated: ${report.rotated.join(', ')}`,
    ...Object.entries(report.remac).map(([kind, c]) => `re-sealed ${kind}: rekeyed ${c.rekeyed}, unverified (kept untrusted) ${c.unverified}`),
    `Context values: re-sealed ${report.context.resealed}, unopened (kept) ${report.context.unopened}`,
    `invalidated: ${counts(report.invalidated)}`,
    ...report.notes.map((n) => `note: ${n}`),
  ];
}


/** A line typed without echo (the password for `aura user rename`). */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    const onData = (d: Buffer) => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') { done(value); return; }
        if (ch === '\u0003') { done(''); return; }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    const done = (v: string) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      resolve(v);
    };
    stdin.on('data', onData);
  });
}
