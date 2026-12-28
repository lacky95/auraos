import type { APIRoute } from 'astro';
// Namespace import: the running shell may cache a core build without newer exports.
import * as core from '@aura/core';
import { auditOwner, ownerAction } from '../../../lib/approvals/admin.ts';
import { json } from '../../../lib/approvals/service.ts';
import { compositionOf } from '../../../integrations/composition.mjs';
import {
  exportPatches, moveToDevBranch, systemModeState, workspaceTree, writeSystemMode, type WorkspaceTree,
} from '../../../lib/systemMode.ts';
import { accessMode } from '../../../../server/access-mode.mjs';
import { currentSecurityPolicyState } from '../../../lib/access/policyMode.ts';
import { deploymentProbes } from '../../../lib/deploymentProbes.ts';
import { hostCommand } from '../../../lib/hostCommand.ts';
import { enableNotice, readRestartScope, stillNormalBuildRefusal, stillNormalError, switchBackNotice } from '../../../lib/modeSwitchNotice.ts';

/**
 * The system mode (D30, D60; lib/systemMode.ts). Docs: developer-mode.
 *
 *   GET             → { mode, configured, env, envIgnored?, default, normalEnforced, release, workspaceMounts, accessEnforce, contextKeyProblem, securityPolicyState, weakened, relaxations, keeps }
 *                     (accessEnforce: the access mode this shell runs with, server/access-mode.mjs, for
 *                     `aura status`'s warning; changed with `aura admin security set access-enforce`)
 *   GET ?tree=1     → + { tree }: what differs between /workspace and the release
 *   GET ?scope=1    → + { restartScope, notices: { enable, switchBack, convert } } (D80 Option A): what a switch
 *                     back to Normal mode restarts, from the running workloads' real mounts (Developer layout only)
 *   PUT { mode: 'developer' }
 *        → the owner confirms with the password (`fresh`): in the shell's
 *          dialog (Settings → System, or `aura mode developer` from the System
 *          Terminal), or the host operator (`aura mode developer` / `aura
 *          approve` on the host, D12, D18). The desktop session alone is not
 *          enough (D1).
 *   PUT { mode: 'normal', convert: true } → Developer → Normal: the clean HEAD becomes the first release and
 *        AuraOS is recreated from it (the password; lib/release/releaseAdmin.ts postConvert, Phase 6 U)
 *   PUT { mode: 'normal', cleanup?: 'branch' }
 *        → the clean-tree flow (D4): a tree that differs from the release is
 *          409 tree-not-clean with the list and the recommendations, in
 *          order: (a) commit or clean up, (b) save the changes as patch files
 *          (POST export-patches), (c) `cleanup: 'branch'`, the automatic
 *          clean-up (a `dev/<date>` branch, a 30-day backup, reset to the
 *          release), which needs the password. Every `aura mount workspace`
 *          is detached. One click otherwise. A system app the switch restarts
 *          with read-only code is built first when it has no current build;
 *          one that cannot be is 409 mode-switch-needs-build, before anything
 *          is detached, recorded or restarted (D80/D57). A restart that does
 *          not end safe is 409 and puts back what was recorded: from Normal,
 *          Normal stays and the refusal says what is still wrong.
 *   POST { action: 'export-patches' } → { dir, files } (one click)
 *
 * In the Developer layout (a checkout) Normal mode is recorded and shown; it
 * is enforced when AuraOS runs from a release (the Normal layout, Phase 6 L:
 * `normalEnforced`, `release`). A release has no checkout: switching it to
 * Developer Mode is refused here (409 `developer-needs-checkout`); moving
 * between the layouts is a recreate of the shell (owner question f).
 */
interface Body { mode?: unknown; cleanup?: unknown; action?: unknown; convert?: unknown }

const RECOMMEND = [
  { step: 'a', what: 'Make the tree clean: commit and push your work, or discard it (git stash, git checkout, git clean).' },
  { step: 'b', what: 'Save the changes as patch files in /data/aura/dev-patches/<date>/ (aura mode export-patches), then clean up.' },
  { step: 'c', what: 'Automatic clean-up, only if you choose it: everything moves to a dev/<date> branch, a backup is kept for 30 days, the checkout is reset to the release (aura mode normal --move-to-branch).' },
];

function workspaceMounts(): Array<{ instanceId: string; containerPath: string }> {
  try {
    return core.getAppManager().mounts.workspaceMounts().map((m) => ({ instanceId: m.instanceId, containerPath: m.containerPath }));
  } catch { return []; }
}

/**
 * Developer Mode is off: no Terminal keeps the checkout (D60), and every
 * idmapped writable source mount into another uid is made read-only again
 * (D80, owner answer 4: leaving Developer Mode revokes that writable access).
 */
async function detachWorkspaceMounts(): Promise<string[]> {
  const detached: string[] = [];
  let mounts: core.AuraMount[] = [];
  try {
    const revoked = await core.getAppManager().mounts.revokeWritable((m) => m.kind === 'source' && !!m.idmap);
    if (revoked.length) console.log(`[system-mode] Developer Mode off: writable source mounts made read-only: ${revoked.join(', ')}`);
  } catch (err) { console.warn(`[system-mode] could not revoke writable source mounts: ${(err as Error).message}`); }
  try { mounts = core.getAppManager().mounts.workspaceMounts(); } catch { return detached; }
  for (const m of mounts) {
    try { await core.getAppManager().mounts.remove(m.instanceId, m.id); detached.push(m.instanceId); }
    catch (err) { console.warn(`[system-mode] could not detach the workspace from ${m.instanceId}: ${(err as Error).message}`); }
  }
  return detached;
}

const differs = (t: WorkspaceTree): string[] => [
  ...(t.counts.uncommitted ? [`${t.counts.uncommitted} file(s) with uncommitted changes`] : []),
  ...(t.counts.untracked ? [`${t.counts.untracked} untracked file(s)`] : []),
  ...(t.counts.localCommits ? [`${t.counts.localCommits} local commit(s) not in ${t.release?.ref ?? 'the release'}`] : []),
];

/** D117.9: the weakened view's ids, or null when the policy can't be read (the Security line then says nothing new). */
async function weakenedSecurityOptions(): Promise<string[] | null> {
  try {
    const read = await core.getAuthServices().securityPolicy.state();
    const probes = await deploymentProbes().catch(() => ({}));
    return core.resolveSecurityOptions(read.policy, process.env, undefined, { probes, ...(core.isPolicyFailedClosed(read.state) ? { failedClosed: read.state } : {}) })
      .filter((o) => o.weakened).map((o) => o.id);
  } catch { return null; }
}

/** D80 Option A: the restart scope of the switch back and its notices (the Developer layout only). */
async function scopeView(): Promise<Record<string, unknown>> {
  const scope = await readRestartScope(() => core.getAppManager());
  return {
    restartScope: scope,
    notices: { enable: enableNotice(scope), switchBack: switchBackNotice(scope, false, systemModeState().configured !== 'developer'), convert: switchBackNotice(scope, true) },
  };
}

export const GET: APIRoute = async ({ url }) => json({
  ...systemModeState(),
  ...(url.searchParams.get('scope') === '1' && !systemModeState().release ? await scopeView() : {}),
  workspaceMounts: workspaceMounts(),
  accessEnforce: accessMode(),
  // D117.2: why Context is refused, if it is (never the key); `aura status` warns.
  contextKeyProblem: (await core.contextKeyStatus()).problem,
  // D117.5: the security policy's state (ok, uninitialized, or failed closed: missing, tampered, unreadable).
  securityPolicyState: currentSecurityPolicyState() ?? null,
  // D117.9: the ids of the security options weaker than their secure baseline (`aura status` counts them).
  weakened: await weakenedSecurityOptions(),
  // D117.10 (Q13): the only restrictions Developer Mode relaxes, and the boundaries it never touches.
  relaxations: core.DEVELOPER_MODE_RELAXATIONS, keeps: core.DEVELOPER_MODE_KEEPS,
  ...(url.searchParams.get('tree') === '1' ? { tree: workspaceTree() } : {}),
});

export const PUT: APIRoute = async (ctx) => {
  let body: Body;
  try { body = await ctx.request.json() as Body; } catch { return json({ error: 'body must be JSON: { mode }' }, 400); }
  if (body.mode !== 'developer' && body.mode !== 'normal') return json({ error: "mode must be 'developer' or 'normal'" }, 400);
  if (body.cleanup !== undefined && body.cleanup !== 'branch') return json({ error: "cleanup must be 'branch'" }, 400);
  const before = systemModeState();

  if (body.mode === 'developer') {
    if (body.cleanup !== undefined) return json({ error: 'cleanup applies to switching off' }, 400);
    if (before.release) {
      return json({
        ok: false, error: 'developer-needs-checkout', category: 'unsupported-operation', mode: 'normal',
        message: `AuraOS runs from release ${before.release.id}, which is read-only and has no checkout to develop in.`,
        hint: 'Developer Mode needs the Developer layout (a git checkout): on the host, install it with install.sh --developer. '
          + 'System changes on this release: aura system patch start, then save and activate (D68).',
      }, 409);
    }
    const actor = await ownerAction(ctx, {
      action: 'admin.change', level: 'fresh', payload: { op: 'system-mode', mode: 'developer' },
      title: 'Turn on Developer Mode',
      details: [
        // D117.10 (Q13): the documented relaxations, from the registry; nothing else changes.
        'Developer Mode relaxes only:',
        ...core.DEVELOPER_MODE_RELAXATIONS.map((r) => `- ${r.what}`),
        `Unchanged: ${core.DEVELOPER_MODE_KEEPS.join('; ')}.`,
        'The desktop shows a Developer mode indicator until you turn it off.',
        // D80 Option A: what returning to Normal mode will restart, from the real state.
        ...enableNotice(await readRestartScope(() => core.getAppManager())),
      ],
      confirmed: { where: `Turn Developer Mode on in Settings → System (your password confirms it), or on the host: ${hostCommand('aura mode developer')}` },
    });
    if (actor instanceof Response) return actor;
    const state = writeSystemMode('developer');
    await auditOwner(actor, 'system-mode.developer', { detail: { before: before.mode } });
    return json({ ok: true, ...state, workspaceMounts: workspaceMounts() });
  }

  // Off: the clean-tree flow (a release is Normal already: nothing to switch).
  if (before.release) return json({ ok: true, ...before, workspaceMounts: workspaceMounts() });
  // Developer Mode was not recorded: this repeats a switch-off. Whatever it finds, it never turns Developer Mode on.
  const alreadyOff = before.configured !== 'developer';
  const tree = workspaceTree();
  const cleanup = body.cleanup === 'branch';
  if (!tree.clean && !cleanup) {
    return json({
      ok: false, error: 'tree-not-clean',
      message: `/workspace differs from the release: ${differs(tree).join(', ')}.`,
      tree, recommend: RECOMMEND, ...(alreadyOff ? { mode: before.mode } : {}),
    }, 409);
  }
  if (cleanup && tree.clean) return json({ error: 'nothing-to-clean', message: 'The tree is clean: switch off without cleanup.' }, 400);
  // Phase 6 U: convert to the Normal layout (the clean HEAD becomes the first release; lib/release/releaseAdmin.ts).
  if (body.convert === true) {
    if (cleanup) return json({ error: 'convert-needs-clean-tree', message: 'Clean up first (aura mode normal --move-to-branch), then convert.' }, 400);
    const { liveReleaseDeps, postConvert } = await import('../../../lib/release/releaseAdmin.ts');
    // D80 Option A: the confirmation lists what the switch restarts (the real state, now).
    const notice = switchBackNotice(await readRestartScope(() => core.getAppManager()), true);
    return postConvert(ctx, liveReleaseDeps(), tree, compositionOf(process.env), notice);
  }
  const actor = await ownerAction(ctx, {
    action: 'admin.change', level: cleanup ? 'fresh' : 'session',
    // HEAD binds the approval to the tree it was shown for.
    payload: { op: 'system-mode', mode: 'normal', cleanup, head: tree.head },
    title: cleanup ? 'Turn off Developer Mode and clean up /workspace' : 'Turn off Developer Mode',
    details: [
      ...(cleanup ? [
        `Moves ${differs(tree).join(', ')} to a new dev/<date> branch, keeps a backup for 30 days, and resets /workspace to ${tree.release?.ref ?? 'the release'}.`,
      ] : []),
      'Detaches every writable /workspace mount (aura mount workspace).',
      'This install keeps running from its /workspace checkout (the locked release is the Normal layout, a separate install); every app and Terminal session with a writable checkout mount restarts with its code read-only (D80/D57).',
      // D80 Option A: the actual restart scope (none here; the enforced switch's, for the record).
      ...switchBackNotice(await readRestartScope(() => core.getAppManager()), false, alreadyOff),
    ],
  });
  if (actor instanceof Response) return actor;
  let moved: ReturnType<typeof moveToDevBranch> | null = null;
  if (cleanup) {
    try { moved = moveToDevBranch(); }
    catch (err) {
      await auditOwner(actor, 'system-mode.normal', { outcome: 'failed', detail: { cleanup, error: (err as Error).message } });
      return json({ ok: false, error: 'cleanup-failed', message: (err as Error).message }, 409);
    }
  }
  // D80/D57 Option A: still Developer Mode, nothing detached or restarted: every system app the switch restarts gets a
  // build matching its sources first (it cannot start with read-only code as a dev server). One that has none
  // refuses the switch here (D105 mode-switch-needs-build), before anything is half-switched.
  let needsBuild: core.SwitchBuildRefusal | null;
  try { needsBuild = await core.getAppManager().lifecycle.prepareReadOnlyCode(); }
  catch (err) {
    console.warn(`[system-mode] the build check before switching off failed: ${(err as Error).message}`);
    needsBuild = { error: 'mode-switch-needs-build', category: 'provisioning-failed', apps: [],
      message: 'Developer Mode is not turned off: the builds the switch needs could not be checked. Nothing was restarted.',
      hint: 'Check aura status and the build output (aura build app <id>), then turn Developer Mode off again.' };
  }
  if (needsBuild) {
    await auditOwner(actor, 'system-mode.normal', {
      outcome: 'failed', detail: { before: before.mode, needsBuild: needsBuild.apps.map((a) => a.appId) },
    });
    return json({ ok: false, ...(alreadyOff ? stillNormalBuildRefusal(needsBuild) : needsBuild), mode: systemModeState().mode, ...(moved ? { cleanup: moved } : {}) }, 409);
  }
  const detached = await detachWorkspaceMounts();
  const state = writeSystemMode('normal');
  // D80/D57 Option A (owner 2026-12-07): Normal mode is never only recorded while a writable checkout mount
  // survives. Every workload with one restarts through its lifecycle (its code then mounted read-only), verified;
  // anything but safe puts back what was recorded and refuses (D105), the installation type and the checkout unchanged.
  let restart: core.DeveloperSurvivorReport;
  let why: string | undefined;
  try { restart = await core.getAppManager().lifecycle.enforceReadOnlyCode(); }
  catch (err) {
    why = (err as Error).message;
    restart = { v: 1, at: new Date().toISOString(), release: null, layout: 'checkout', state: 'unknown', restarted: [], stopped: [], failed: [],
      error: { error: 'mode-switch-unverified', category: 'unavailable', message: `Developer Mode is not turned off: the restart could not run (${(err as Error).message}).`, hint: 'Check aura status, then turn Developer Mode off again.' } };
  }
  if (restart.state !== 'safe') {
    // Never "no file": the next start of a checkout would make that Developer Mode (D60).
    const back = writeSystemMode(before.configured ?? 'normal');
    await auditOwner(actor, 'system-mode.normal', {
      outcome: 'failed', detail: { before: before.mode, detached, restart: { state: restart.state, failed: restart.failed.map((f) => f.instanceId) } },
    });
    if (alreadyOff) {
      const error = stillNormalError(restart, why);
      return json({ ok: false, ...error, mode: back.mode, restart: { ...restart, error }, ...(moved ? { cleanup: moved } : {}) }, 409);
    }
    return json({
      ok: false, ...(restart.error ?? { error: 'mode-switch-unsafe', category: 'restart-required', message: 'Developer Mode is not turned off.', hint: 'Turn it off again.' }),
      message: `${restart.error?.message ?? 'Developer Mode is not turned off.'} Developer Mode stays on (nothing was converted, the checkout is unchanged; apps restarted so far keep read-only code).`,
      mode: back.mode, restart, ...(moved ? { cleanup: moved } : {}),
    }, 409);
  }
  await auditOwner(actor, 'system-mode.normal', {
    detail: { before: before.mode, detached, restarted: restart.restarted.length, stopped: restart.stopped.length, ...(moved ? { branch: moved.branch, backup: moved.backup } : {}) },
  });
  return json({ ok: true, ...state, detached, restart, ...(moved ? { cleanup: moved } : {}) });
};

export const POST: APIRoute = async (ctx) => {
  let body: Body;
  try { body = await ctx.request.json() as Body; } catch { return json({ error: 'body must be JSON: { action }' }, 400); }
  if (body.action !== 'export-patches') return json({ error: "action must be 'export-patches'" }, 400);
  const tree = workspaceTree();
  if (tree.clean) return json({ ok: true, dir: null, files: [], message: 'The tree is clean: nothing to save.' });
  const actor = await ownerAction(ctx, {
    action: 'admin.change', level: 'session', payload: { op: 'system-mode.export-patches', head: tree.head },
    title: 'Save the Developer Mode changes as patch files',
    details: [`Writes ${differs(tree).join(', ')} to /data/aura/dev-patches/<date>/. /workspace is not changed.`],
  });
  if (actor instanceof Response) return actor;
  try {
    const out = exportPatches();
    await auditOwner(actor, 'system-mode.export-patches', { detail: { dir: out.dir, files: out.files.length } });
    return json({ ok: true, ...out });
  } catch (err) {
    return json({ ok: false, error: 'export-failed', message: (err as Error).message }, 500);
  }
};
