/**
 * The server layer's start of the kernel (Phase 6 K, D73/D76/D78): calls the
 * one `bootSystem()` (core `system/bootstrap.ts`) with this layer's hooks.
 * Started eagerly, never by a request:
 *   - production: `server.mjs` imports the build's `aura-boot.mjs` (this file,
 *     emitted as its own entry by `astro.config.mjs`) before it loads the
 *     request handler;
 *   - dev: the `aura-boot` Vite plugin imports it through the SSR runner at
 *     server start, so it shares the module graph with the middleware.
 *
 * Server-layer hooks run in both compositions; Web Shell hooks only in
 * `desktop` (`AURA_COMPOSITION`). Register new boot work here, never in the
 * middleware.
 */
import * as core from '@aura/core';
import type { BootEntry, BootHook, SystemHandle } from '@aura/core';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { accessMode } from '../../server/access-mode.mjs';
import { isDeveloperMode, migrateSystemModeFile, systemMode, type SystemModeMigration } from './systemMode.ts';
import { startOnboarding, type OnboardingHandle } from './onboarding/index.js';
import { ensureSdkPublished } from './sdkBootstrap.js';
import { installRelaySigner, type RelaySigner } from './access/relay.ts';

// D89 B4: the relay claim signer for the WS proxy and App Hosts (server/access-bridge.mjs
// `relayClaimOf`), from module load: this module loads at boot, before any request.
installRelaySigner(() => { try { return core.getAppManager() as unknown as RelaySigner; } catch { return null; } });

let onboarding: OnboardingHandle | null = null;
/** Phase 6 G (D60): written before anything reads the mode (bootSystem `early`); audited once the KV is up. */
let modeMigration: SystemModeMigration | null = null;

export const SHELL_BOOT_HOOKS: readonly BootHook[] = [
  {
    name: 'system-mode-migration-audit', layer: 'server', phase: 'beforeApps',
    run: async () => {
      if (!modeMigration) return;
      await core.getAuthServices().audit.record({
        by: { kind: 'system' }, action: 'system-mode.migrated', target: 'system:mode', outcome: 'ok', detail: { ...modeMigration },
      });
    },
  },
  {
    // The access-enforcement hotfix (owner Q2, 2026-11-30) replaced Q-P8-3's switch file: access-enforce is the owner's
    // sealed policy (enforce by default; only `aura admin security set` relaxes it). A file an earlier build wrote is
    // left in place (never deleted) and ignored; said once per boot.
    name: 'access-mode-file-ignored', layer: 'server', phase: 'beforeApps',
    run: async (ctx) => {
      if (!existsSync(join(ctx.dataDir, 'aura/access-enforce'))) return;
      console.warn('[access] /data/aura/access-enforce is ignored since the 2026-11-30 hotfix: access-enforce is the owner\'s policy (enforce by default); `aura admin security set access-enforce <mode>`');
    },
  },
  // Before the apps: the `aura-base` image every container app runs from (built in the
  // background when missing; container spawns wait for it) and the onboarding card.
  {
    // D117.9 / RQ7: what changed in the effective security state since the last boot, audited (security.effective-changed).
    name: 'security-effective-diff', layer: 'server', phase: 'beforeApps',
    run: async (ctx) => { await (await import('./securityBootDiff.ts')).auditEffectiveSecurityState({ dataDir: ctx.dataDir }); },
  },
  {
    name: 'onboarding', layer: 'server', phase: 'beforeApps',
    run: async (ctx) => {
      onboarding = await startOnboarding({
        dataDir: ctx.dataDir,
        toolchainDir: process.env['AURA_TOOLCHAIN_DIR'] ?? '/os/toolchain',
        freshInstall: ctx.freshInstall,
      });
    },
  },
  // Phase 6 O: the effective capability registry (release + the owner's entries) at
  // /data/aura/overlay/capabilities.yaml, before any app container mounts it (lib/capabilities.ts).
  {
    name: 'capability-overlay', layer: 'server', phase: 'beforeApps',
    run: async () => { await (await import('./capabilities.js')).writeCapabilityOverlay(); },
  },
  // The access observer (lib/access/observer.ts) registers the `aura.access` bridge, so App
  // Host and WS surfaces of a Headless system are decided before any API call (risk R2).
  { name: 'access-observer', layer: 'server', run: async () => { await import('./access/observer.ts'); } },
  // capabilities.json against the toolchain init just restored from the volume mirror
  // (lib/capabilities.ts reconcileCapabilities); the owner's registry is read through KV.
  { name: 'capability-reconcile', layer: 'server', run: async () => { await (await import('./capabilities.js')).reconcileCapabilities(); } },
  // D102: hold notices whose approval ended while the shell was down. Best effort. Then (owner
  // 2026-12-02) one notice per request that expired undecided, also while the shell was down,
  // now and every 30 s (lib/approvals/expiryNotice.ts).
  {
    name: 'approval-hold-notices', layer: 'server',
    run: async () => {
      const m = await import('./approvals/service.js');
      m.startApprovalExpirySweeper(m.liveExpirySweepDeps());
      await m.reconcileHoldNotices(m.liveApprovalDeps());
    },
  },
  // D112: interface grants that expired while the shell was down are announced (event + audit) now,
  // then every 30 s (lib/interfaceGrants.ts). Best effort.
  {
    name: 'interface-grant-sweeper', layer: 'server',
    run: async () => { const m = await import('./interfaceGrants.js'); m.startInterfaceGrantSweeper(m.liveSweeperDeps()); },
  },
  // Terminal session grants whose session ended while the shell was down (server/terminal-embed.mjs).
  {
    name: 'terminal-grant-sweep', layer: 'server',
    run: async () => { await (await import('../../server/terminal-embed.mjs')).sweepLiveSessionGrants(); },
  },
  // Seed the local OCI registry with @aura/* after init() started com.aura.registry; the
  // onboarding shows its progress on a first boot. Detached and non-fatal.
  {
    name: 'sdk-publish', layer: 'server',
    run: () => { if (onboarding) onboarding.afterInit(); else void ensureSdkPublished(); },
  },
  // After Settings → About → Update / Rebuild: build the apps that changed (lib/appBuilds.ts).
  { name: 'app-build-pass', layer: 'server', run: async () => { (await import('./appBuilds.js')).scheduleAppBuildPass(); } },
  // Phase 6 U: a finished release job is audited and announced once; an abandoned hold is announced.
  {
    name: 'release-report', layer: 'server',
    run: async () => { const m = await import('./release/releaseAdmin.ts'); await m.reportReleaseJobs(m.liveReleaseDeps()); },
  },
  // Pre-registered Nexus sources (lib/nexusSeeds.ts): through the shell's own KV API.
  { name: 'nexus-seeds', layer: 'server', run: async () => { await (await import('./nexusSeedsApply.js')).applySourceSeeds(); } },
  // Web Shell: reopen the windows of before the restart on the re-adopted / restarted instances,
  // then auto-save the desktop; a stop saves it (lib/desktopSession.ts).
  {
    name: 'desktop-session', layer: 'webshell',
    run: async () => { await (await import('./desktopSession.js')).restoreDesktopSession(); },
    shutdown: async () => { await (await import('./desktopSession.js')).shutdownForSignal(); },
  },
];

/** Start the kernel once per process (idempotent: a second call returns the same handle). */
export function bootShell(entry: BootEntry): SystemHandle {
  return core.bootSystem({
    entry,
    hooks: [...SHELL_BOOT_HOOKS],
    // A checkout install with no mode file keeps developer (D60), before anything reads it. The access mode has no
    // file: it is the owner's sealed policy, enforce until read (2026-11-30 hotfix, owner Q2).
    early: () => { modeMigration = migrateSystemModeFile(); },
    developerMode: isDeveloperMode,
    systemMode: () => systemMode(),
    accessMode: () => accessMode(),
    handleSignals: true,
    // D7: the Web Shell's window placement around a lifecycle restart (the kernel uses it in `desktop` only).
    restartPlacement: {
      snapshot: async (userId, viewIds) => (await import('./appRestart.js')).webShellRestartPlacement.snapshot(userId, viewIds),
      place: async (userId, restored, dropped, snapshot) => (await import('./appRestart.js')).webShellRestartPlacement.place(userId, restored, dropped, snapshot),
    },
  });
}
