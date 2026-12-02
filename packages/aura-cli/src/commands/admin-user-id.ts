/**
 * `aura admin user-id …` (D116 M2, owner spec §11): the owner's legacy user id `default` → a permanent
 * UUIDv7. The shell decides (core `auth/userIdMigration.ts`); every change is the owner's, approved with
 * the password (fresh) and audited. D124 future permission ids (independent of this syntax):
 * `system.user-id.migrate`, `system.user-id.rollback`, `system.user-id.finalize`.
 *
 *   aura admin user-id report                the read-only dry run: key families, storage, blockers, digest
 *   aura admin user-id migrate <digest>      run the report you reviewed (every app stops, everyone signs in again)
 *   aura admin user-id rollback <journal>    restore everything from before the migration, exactly
 *   aura admin user-id finalize [journal] [--yes]
 *                                            the finalization checks; with --yes delete the parked old keys
 *                                            (crosses the rollback boundary; never automatic)
 * Ordering rule (owner): `aura system reidentify` is refused while a migration is armed or not finalized.
 */
import type { Command } from 'commander';
import { api } from '../lib/client.js';
import { color, fail, info, ok, table, warn } from '../lib/format.js';

async function call<T>(method: 'get' | 'post', path: string, body?: unknown): Promise<T> {
  try {
    return method === 'get' ? await api.get<T>(path) : await api.post<T>(path, body);
  } catch (err) {
    const e = err as Error & { status?: number; body?: string };
    let message = e.message;
    try {
      const b = JSON.parse(e.body ?? '') as { error?: string; message?: string };
      if (b.message || b.error) message = b.message ?? b.error ?? message;
    } catch { /* not JSON */ }
    if (e.status === 404 && path.startsWith('/api/admin/identity/user-id')) fail('this shell has no user-id migration (D116 M2) yet.');
    fail(message);
  }
}

const json = (o: unknown) => console.log(JSON.stringify(o, null, 2));

interface Report {
  legacyId: string; digest: string; blockers: string[]; open: { approvals: number };
  families: Array<{ family: string; owner: string; action: string; keys: number; sample: string[] }>;
  unclassified: Array<{ key: string; why: string }>;
  storage: Array<{ path: string; exists: boolean; entries?: number }>;
  members: { total: number; uuidv7: number; legacy: number };
}
interface Journal { id: string; state: string; createdAt: string; steps: Array<{ id: string; state: string; error?: string }> }
interface Status { report: Report | null; armed: unknown; journals: Journal[]; ownerId: string | null; alias: string | null }
interface FinalizeReport { journal: string; from: string; to: string; checks: Array<{ check: string; ok: boolean }>; parkedKeys: number; deleted?: number }

function printReport(r: Report): void {
  console.log(table(r.families.map((f) => ({ FAMILY: f.family, OWNER: f.owner, ACTION: f.action, KEYS: f.keys, SAMPLE: f.sample.slice(0, 2).join(' ') }))));
  console.log(table(r.storage.map((p) => ({ PATH: p.path, EXISTS: p.exists ? 'yes' : 'no', ENTRIES: p.entries ?? '-' }))));
  info(`members: ${r.members.total} (UUIDv7 ${r.members.uuidv7}, legacy u… ${r.members.legacy}: kept, M-a B); open approvals cancelled by the run: ${r.open.approvals}`);
  for (const u of r.unclassified) warn(`unclassified (${u.why}): ${u.key}`);
  for (const b of r.blockers) warn(`blocked: ${b}`);
  console.log(`digest ${color.bold(r.digest)}`);
  if (!r.blockers.length) info(`review it, then: aura admin user-id migrate ${r.digest}`);
}

function printFinalize(r: FinalizeReport): void {
  info(`journal ${r.journal}: ${r.from} -> ${r.to}; ${r.parkedKeys} parked old key(s)`);
  for (const c of r.checks) console.log(`  ${c.ok ? color.green('ok  ') : color.red('FAIL')} ${c.check}`);
}

export function registerAdminUserId(admin: Command): void {
  const cmd = admin.command('user-id').description('The owner\'s user-id migration (D116 M2): legacy `default` -> a permanent UUIDv7. Report, migrate, rollback, finalize.');

  cmd
    .command('report')
    .description('The read-only dry run: what the migration would move (key families, storage), what blocks it, its digest; plus the journals.')
    .option('-o, --output <format>', 'json')
    .action(async (opts: { output?: string }) => {
      const s = await call<Status>('get', '/api/admin/identity/user-id');
      if (opts.output === 'json') { json(s); return; }
      if (s.report) printReport(s.report);
      else info(`no legacy account: the owner's id is ${s.ownerId ?? '(none)'}${s.alias ? ` (the alias of ${'default'})` : ''}`);
      for (const j of s.journals) info(`journal ${j.id}: ${j.state} (${j.steps.map((x) => `${x.id} ${x.state}`).join(', ')})`);
    });

  cmd
    .command('migrate <digest>')
    .description('Run the report you reviewed (its digest): every app stops, every session is signed out; journaled and reversible until finalize. Asks for your password.')
    .option('-o, --output <format>', 'json')
    .action(async (digest: string, opts: { output?: string }) => {
      const r = await call<{ ok: boolean; outcome: { ran: string; journal?: string; error?: string } | null; note?: string }>('post', '/api/admin/identity/user-id/migrate', { digest });
      if (opts.output === 'json') { json(r); return; }
      if (r.outcome?.ran !== 'migrated') fail(`not migrated: ${r.outcome?.ran ?? 'no outcome'}${r.outcome?.error ? `: ${r.outcome.error}` : ''}`);
      ok(`migrated; journal ${r.outcome.journal}. ${r.note ?? ''}`);
      info(`check, then end the rollback window: aura admin user-id finalize ${r.outcome.journal}`);
    });

  cmd
    .command('rollback <journal>')
    .description('Restore every key and directory from before the migration, exactly (until finalize). Asks for your password.')
    .action(async (journal: string) => {
      const r = await call<{ outcome: { ran: string; error?: string } | null }>('post', '/api/admin/identity/user-id/rollback', { journal });
      if (r.outcome?.ran !== 'rolled-back') fail(`not rolled back: ${r.outcome?.ran ?? 'no outcome'}${r.outcome?.error ? `: ${r.outcome.error}` : ''}`);
      ok(`rolled back ${journal}`);
    });

  cmd
    .command('finalize [journal]')
    .description('The finalization checks; with --yes delete the parked old keys. This crosses the rollback boundary: no rollback after it. Run it before any `aura system reidentify` (refused while a migration is armed or not finalized). Asks for your password; --yes never skips it or a check. Never automatic.')
    .option('--yes', 'finalize when every check holds (crosses the rollback boundary; still asks for your password)')
    .option('-o, --output <format>', 'json')
    .action(async (journalArg: string | undefined, opts: { yes?: boolean; output?: string }) => {
      let journal = journalArg;
      if (!journal) {
        const s = await call<Status>('get', '/api/admin/identity/user-id');
        journal = s.journals.find((j) => j.state === 'applied')?.id;
        if (!journal) fail('no applied migration to finalize');
      }
      const path = `/api/admin/identity/user-id/finalize?journal=${encodeURIComponent(journal)}`;
      if (opts.yes && opts.output !== 'json') warn(`finalizing ${journal} crosses the rollback boundary: the parked old keys are deleted and \`aura admin user-id rollback\` no longer works.`);
      const r = opts.yes
        ? await call<FinalizeReport>('post', '/api/admin/identity/user-id/finalize', { journal })
        : await call<FinalizeReport>('get', path);
      if (opts.output === 'json') { json(r); return; }
      printFinalize(r);
      if (opts.yes) ok(`finalized ${r.journal}: ${r.deleted ?? 0} old key(s) deleted`);
      else if (r.checks.every((c) => c.ok)) info(`to finalize (crosses the rollback boundary, no rollback after it): aura admin user-id finalize ${r.journal} --yes`);
    });
}
