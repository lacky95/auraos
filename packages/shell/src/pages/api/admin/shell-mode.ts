import type { APIRoute } from 'astro';
import { auditOwner, ownerAction } from '../../../lib/approvals/admin.ts';
import { requestShellRollback, shellModeFile, shellRollbackRefusal, shellModeState, writeShellMode } from '../../../lib/shellMode.ts';

/**
 * How the shell runs: `dev` (astro dev, HMR) or `prod` (the astro build via
 * server.mjs). Docs: deep-dive/shell-runtime-modes; the rule: lib/shellMode.ts.
 *
 *   GET → { running, configured, env, next, source, build }
 *         running    — the mode of this process
 *         configured — the persistent switch (/data/aura/shell-mode), null = unset
 *         env        — AURA_SHELL_MODE on the container, which wins over the file
 *         next       — the mode the next boot runs; without env and switch the
 *                      system mode's default (Normal → prod, Developer → dev)
 *         source     — where `next` comes from (the security options registry's
 *                      effectiveSource)
 *         build      — the prod builds os/boot.sh keeps: current, previous,
 *                      failed (the last build failed; what it served), rollbackPending
 *   PUT { mode: 'dev' | 'prod' | 'auto' } → writes the switch (`auto`
 *         removes it); takes effect on the next boot (`aura restart os`). The
 *         owner's (lib/approvals/admin.ts): the CLI in the System Terminal asks
 *         for one click.
 *
 *   POST { action: 'rollback' } → the next prod boot serves the previous build
 *         (dist-prod-prev; again swaps back). 409 when there is none or the
 *         next boot runs dev. One click, like PUT.
 *
 * CLI: `aura shell mode [dev|prod|auto]`, `aura shell rollback`.
 */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export const GET: APIRoute = () => json(shellModeState());

export const PUT: APIRoute = async (ctx) => {
  let body: { mode?: unknown };
  try { body = await ctx.request.json() as { mode?: unknown }; } catch { return json({ error: 'body must be JSON: { mode }' }, 400); }
  if (body.mode !== 'dev' && body.mode !== 'prod' && body.mode !== 'auto') return json({ error: "mode must be 'dev', 'prod' or 'auto'" }, 400);
  const mode = body.mode;
  const actor = await ownerAction(ctx, {
    action: 'admin.change', level: 'session', payload: { op: 'shell-mode', mode },
    title: mode === 'auto' ? 'Run the shell in the system mode\'s default mode' : `Run the shell in ${mode} mode`,
    details: [
      ...(mode === 'auto' ? ['Normal Mode runs the production build, Developer Mode astro dev.'] : []),
      'Takes effect on the next restart (aura restart os).',
    ],
  });
  if (actor instanceof Response) return actor;
  let state;
  try { state = writeShellMode(mode); }
  catch (err) { return json({ error: `cannot write ${shellModeFile()}: ${(err as Error).message}` }, 500); }
  await auditOwner(actor, 'shell-mode', { detail: { mode, next: state.next } });
  return json({ ok: true, ...state });
};

export const POST: APIRoute = async (ctx) => {
  let body: { action?: unknown };
  try { body = await ctx.request.json() as { action?: unknown }; } catch { return json({ error: 'body must be JSON: { action }' }, 400); }
  if (body.action !== 'rollback') return json({ error: "action must be 'rollback'" }, 400);
  const pre = shellRollbackRefusal();
  if (pre) return json({ ok: false, error: 'no-rollback', message: pre }, 409);
  const actor = await ownerAction(ctx, {
    action: 'admin.change', level: 'session', payload: { op: 'shell-mode.rollback' },
    title: 'Serve the previous shell build',
    details: ['From the next restart (aura restart os) the shell serves the build before the current one; rolling back again swaps back.'],
  });
  if (actor instanceof Response) return actor;
  const r = requestShellRollback();
  if (!r.ok) return json({ ok: false, error: 'no-rollback', message: r.error }, 409);
  await auditOwner(actor, 'shell-mode.rollback', { detail: {} });
  return json({ ok: true, ...r.state });
};

