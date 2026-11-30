import type { Command } from 'commander';
import { color, fail, warn } from '../lib/format.js';
import { shellUrl } from '../lib/client.js';
import { inSandbox, isRunnerShellUrl, isTrustedShellUrl, resolveIdentity, shellFetch } from '../lib/identity.js';
import { issueSetupCode, SetupCodeRefused, type SetupTicketInput } from '../lib/setup-ticket.js';
import { registerSystemPatch } from './systemPatch.js';
import type { ReidentifyPreview, ReidentifyReport } from '@aura/core';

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

  const system = program.command('system').description('This Aura\'s identity (host commands).');
  registerSystemPatch(system);
  system
    .command('reidentify')
    .description('Host command: give a copied /data its own identity (D47): new systemId and system key; identity.key, instance-token.key and the Context master key rotated; records re-sealed; inherited sessions, API keys and tokens invalidated. Run it with the shell stopped.')
    .option('--yes', 'do not ask; for scripts (the test-instance copy runs it this way)')
    .option('--preview', 'D121: list the runtime resources of the current systemId on this daemon and what reidentify would do (read-only)')
    .option('--orphan-runtime', 'D121: reidentify although resources of the current systemId would be orphaned (needs --plan and fresh owner authentication)')
    .option('--plan <id>', 'with --orphan-runtime: the plan id the preview printed')
    .option('--offline-copy <exportId>', 'D121: reidentify an isolated copy offline, before its first start (needs --source-system-id; refused if a runtime is reachable or the copy was started)')
    .option('--source-system-id <id>', 'with --offline-copy: the systemId of the installation the copy was made from')
    .action(async (opts: { yes?: boolean; preview?: boolean; orphanRuntime?: boolean; plan?: string; offlineCopy?: string; sourceSystemId?: string }) => {
      // It runs with the shell stopped, so not through the shell's own container: a one-off container of the shell image.
      if (inSandbox()) fail('this is a host command for a stopped installation: run it on the host in a one-off container of the shell image with the copy\'s data volume at /data (AURA_DATA_DIR=/data)');
      const dataDir = process.env['AURA_DATA_DIR'] ?? '/data';
      const core = await import('@aura/core');
      const confirm = async (): Promise<void> => {
        if (opts.yes) return;
        if (!process.stdin.isTTY) fail('pass --yes to run without a prompt');
        process.stderr.write('A new systemId breaks every reference other systems hold to this one, and every session, API key and token of this /data stops working. Only for a COPY of /data, with the shell stopped. Type "reidentify": ');
        const answer = await new Promise<string>((resolve) => process.stdin.once('data', (d) => resolve(String(d).trim())));
        process.stdin.pause();
        if (answer !== 'reidentify') fail('cancelled');
      };
      if (opts.offlineCopy !== undefined || opts.sourceSystemId !== undefined) {
        // D121 D-8 option B: the authorized offline reidentify of an isolated copy (copyProvenance.ts); no runtime access.
        if (!opts.offlineCopy || !opts.sourceSystemId) fail('--offline-copy <exportId> and --source-system-id <id> go together');
        if (opts.orphanRuntime) fail('--offline-copy touches no runtime: --orphan-runtime does not apply');
        const checks = { exportId: opts.offlineCopy, sourceSystemId: opts.sourceSystemId, runtimeReachable: () => core.containerRuntimeReachable() };
        const pre = core.offlineCopyPreconditions(dataDir, checks);
        if (opts.preview) {
          console.log(pre.ok ? `offline copy ${opts.offlineCopy}: preconditions hold${pre.resume ? ' (resumes an interrupted run)' : ''}` : `offline copy ${opts.offlineCopy}: refused (${pre.code}): ${pre.message}`);
          if (!pre.ok) process.exitCode = 1;
          return;
        }
        if (!pre.ok) fail(`${pre.code}: ${pre.message}`);
        await confirm();
        let out: { report: ReidentifyReport; result: { exportId: string; previous: string; current: string }; resumed: boolean };
        try {
          out = await core.offlineCopyReidentify(dataDir, { ...checks, reidentify: () => core.reidentifyData(dataDir) });
        } catch (err) {
          fail(`reidentify --offline-copy: ${(err as { code?: string }).code ? `${(err as { code: string }).code}: ` : ''}${(err as Error).message}`);
        }
        for (const line of reidentifyLines(out.report)) console.log(line);
        console.log(`offline copy ${out.result.exportId}: ${out.result.previous} -> ${out.result.current}${out.resumed ? ' (resumed)' : ''}; audited at its first boot. Start it for it to take effect.`);
        return;
      }
      // A pending isolated copy is reidentified only by the offline path (it gates the copy's first start).
      const pendingCopy = core.readCopyMarker(dataDir) ? core.pendingCopyGate(dataDir) : null;
      if (pendingCopy && !opts.preview) fail(`this /data is a pending isolated copy: ${pendingCopy}`);
      // D121 D-8: never orphan this installation's runtime resources silently; a copy is never blocked by the original's.
      const { reidentifyRuntimeCheck, reidentifyDecision } = core;
      const preview = reidentifyRuntimeCheck(dataDir);
      if (opts.preview) {
        for (const line of reidentifyPreviewLines(preview)) console.log(line);
        return;
      }
      if (preview) {
        // The host path has no fresh owner authentication yet: --orphan-runtime stays refused (fail closed).
        const d = reidentifyDecision(preview, { orphanRuntime: Boolean(opts.orphanRuntime), ...(opts.plan ? { approvedPlanId: opts.plan } : {}), freshAuth: false });
        if (!d.allowed) {
          for (const line of reidentifyPreviewLines(preview)) console.error(line);
          fail(`${d.code}: ${d.message}${d.hint ? `\n  ${d.hint}` : ''}${opts.orphanRuntime ? '\n  fresh owner authentication for --orphan-runtime is not available on the host path in this release: adopt or remove the resources first' : ''}`);
        }
      }
      await confirm();
      const { reidentifyData } = core;
      let report: ReidentifyReport;
      try {
        report = await reidentifyData(dataDir);
      } catch (err) {
        fail(`reidentify: ${(err as Error).message}`);
      }
      for (const line of reidentifyLines(report)) console.log(line);
      console.log('Start the shell for it to take effect.');
    });
}

/** The D121 reidentify preview as text (D-8): the verdict and each resource of the current systemId. */
export function reidentifyPreviewLines(p: ReidentifyPreview | null): string[] {
  if (!p) return ['no system identity in this /data yet: nothing to orphan'];
  return [
    `systemId ${p.systemId}: ${p.verdict} (${p.detail})`,
    `runtime resources of this systemId on this daemon: ${p.resources.length}${p.unlabelled ? `; unlabelled Aura resources (legacy, not counted): ${p.unlabelled}` : ''}`,
    ...p.resources.map((r) => `  ${r.kind.padEnd(14)} ${r.name}  ${r.state ?? ''}`.trimEnd()),
    `plan ${p.planId}`,
  ];
}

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

