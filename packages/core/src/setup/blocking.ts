/**
 * `blocked` (D108 decision 10, D107): an app whose counted authorization,
 * D64 policy or ARI feature is gone is stopped and blocked, never
 * reconfigured. Its desired configuration stays as it was (a revoked
 * `home.private` never turns into the App Home); the gate refuses every
 * start. Re-authorization (the grant back, the policy back, the feature
 * back) returns it to `ready` with the same digests, without asking for any
 * value again.
 *
 *   blockingDecision  pure: from the summary and the current resolution
 *   BlockingWatcher   when to re-check: every `permissions:changed` (a
 *                     grant given or revoked, debounced) and a periodic
 *                     pass (D64 policy and runtime settings have no kernel
 *                     event yet), over the apps that declare setup/profiles
 *
 * The engine (service.ts) applies a decision: the transition, stopping the
 * workloads (instances and their sidecars), P9's Private Home teardown,
 * the audit row and `app:setup-state`.
 */
import { OsEventBus } from '../ipc/OsEventBus.js';
import { setupError, type InstallationSetupSummary, type Resolution, type SetupErrorBody, type SetupRevocation } from './contracts.js';

/** What counts as a lost authorization, policy or feature (never a plain configuration error: that is a repair). */
const BLOCKING_CODES = new Set(['requirement-unauthorized', 'policy-refused', 'requirement-unsupported']);

export type BlockingDecision =
  | { kind: 'none' }
  | { kind: 'block'; error: SetupErrorBody; privateHomeLost: boolean }
  | { kind: 'unblock' };

/** Who and when, for the persisted reason (D15/D15b amendment); `by` only when the caller knows it. */
export interface BlockingCause { appId: string; at: string; by?: string }

type RevokedItem = SetupRevocation['items'][number];

/**
 * A grant a ready setup held and lost (a `requirement-unauthorized` body's `missing` key) as a
 * revoked item with the command that grants it again; null for anything that is not a grant
 * (features, policies, identities). Names only, never a value.
 */
export function revokedItem(appId: string, key: string): RevokedItem | null {
  const at = key.indexOf(':');
  const [prefix, name] = at > 0 ? [key.slice(0, at), key.slice(at + 1)] : ['', key];
  if (key === 'home.private' || key.startsWith('home.private.sidecar:')) return { kind: 'grant', name: key, regrant: `aura app setup ${appId} --resume` };
  if (prefix === 'permission') return { kind: 'permission', name, regrant: `aura grant perms ${appId} ${name}` };
  if (prefix === 'tool' || prefix === 'capability') return { kind: 'capability', name, regrant: `aura grant caps ${appId} ${name}` };
  if (prefix === 'context') return { kind: 'context', name, regrant: `aura grant ctx ${appId} ${name}` };
  if (!prefix && /^[a-z][a-z0-9-]*(\.[a-z0-9*-]+)+$/i.test(key)) return { kind: 'permission', name: key, regrant: `aura grant perms ${appId} ${key}` };
  return null;
}

/** The persisted reason of a block caused by lost grants (every lost authorization of a ready app was revoked). */
export function revocationOf(lost: readonly SetupErrorBody[], cause: BlockingCause): SetupRevocation | null {
  const items: RevokedItem[] = [];
  // A D64 policy turned off also makes the Private Home grants count as missing: that is the policy, not a revocation.
  const policyOff = lost.some((b) => b.error === 'policy-refused');
  for (const b of lost) {
    if (b.error !== 'requirement-unauthorized') continue;
    for (const m of b.missing ?? []) {
      const item = typeof m === 'string' ? revokedItem(cause.appId, m) : null;
      if (item && policyOff && item.kind === 'grant') continue;
      if (item && !items.some((i) => i.kind === item.kind && i.name === item.name)) items.push(item);
    }
  }
  if (!items.length) return null;
  return { code: 'setup-requirement-revoked', items, revokedAt: cause.at, ...(cause.by ? { revokedBy: cause.by } : {}), changeSetup: `aura app setup ${cause.appId}` };
}

const KIND_WORD: Record<RevokedItem['kind'], string> = { permission: 'permission', capability: 'capability', context: 'context key', grant: 'grant' };

export function blockingDecision(summary: InstallationSetupSummary, r: Resolution, cause?: BlockingCause): BlockingDecision {
  if (summary.state === 'ready') {
    if (r.effective) return { kind: 'none' };
    const lost = r.blocking.filter((b) => BLOCKING_CODES.has(b.error));
    if (!lost.length) return { kind: 'none' };
    const missing = [...new Set(lost.flatMap((b) => (b.missing ?? []).filter((m): m is string => typeof m === 'string')))].sort();
    const policy = lost.find((b) => b.policy)?.policy;
    const revoked = cause ? revocationOf(lost, cause) : null;
    const lostText = lost.length === 1 ? lost[0]!.message : `${lost.length} requirements of its setup are no longer met: ${lost.map((b) => b.message).join('; ')}`;
    // D15/D15b amendment: say which grant was revoked, why the app can't start and how to recover.
    const names = revoked?.items.map((i) => `${KIND_WORD[i.kind]} ${i.name}`).join(', ');
    const message = revoked
      ? `${names} ${revoked.items.length === 1 ? 'was' : 'were'} revoked${revoked.revokedBy ? ` by ${revoked.revokedBy}` : ''}; ${cause!.appId}'s setup requires ${revoked.items.length === 1 ? 'it' : 'them'}, so it is stopped and can't start (${lostText})`
      : lostText;
    const hint = revoked
      ? `allow it again (${revoked.items.map((i) => i.regrant).join('; ')}) or change its setup (${revoked.changeSetup}); nothing is granted again automatically`
      : 'approve the missing grant again, restore the policy or the runtime feature, or reconfigure the app; nothing is changed for you';
    const error = setupError('setup-blocked', message, {
      state: 'blocked', ...(missing.length ? { missing } : {}), ...(policy ? { policy } : {}), hint, ...(revoked ? { revoked } : {}),
    });
    const privateHomeLost = r.requested.homeEnvironment === 'private'
      && lost.some((b) => (b.missing ?? []).some((m) => typeof m === 'string' && m.startsWith('home.private')) || b.policy === 'app-private-home');
    return { kind: 'block', error, privateHomeLost };
  }
  if (summary.state === 'blocked' && r.effective && r.configDigest === summary.configDigest && r.grantDigest === summary.grantDigest) {
    return { kind: 'unblock' };
  }
  return { kind: 'none' };
}

export interface BlockingWatcherDeps {
  recheck(appId: string): Promise<void>;
  /** P8: an install or update landed (`app:installed`, AppManager.reloadScopedApp): re-resolve the stored configuration (§3.5). */
  manifestChanged?(appId: string): Promise<unknown>;
  /** The installed apps that declare setup or profiles. */
  appIds(): string[];
  /** Periodic pass (ms); default 60 s. 0 disables it (tests). */
  intervalMs?: number;
  debounceMs?: number;
}

export class BlockingWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private readonly onPermissions = () => this.soon();
  private readonly onInstalled = ({ appId }: { appId: string }) => {
    if (!this.deps.manifestChanged || !this.deps.appIds().includes(appId)) return;
    void this.deps.manifestChanged(appId).catch((err) => console.warn(`[setup] re-resolution of ${appId} failed: ${(err as Error).message}`));
  };

  constructor(private readonly deps: BlockingWatcherDeps) {}

  start(): void {
    OsEventBus.on('permissions:changed', this.onPermissions);
    OsEventBus.on('app:installed', this.onInstalled);
    const every = this.deps.intervalMs ?? 60_000;
    if (every > 0) {
      this.timer = setInterval(() => { void this.pass(); }, every);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  stop(): void {
    OsEventBus.off('permissions:changed', this.onPermissions);
    OsEventBus.off('app:installed', this.onInstalled);
    if (this.timer) clearInterval(this.timer);
    if (this.pending) clearTimeout(this.pending);
    this.timer = null;
    this.pending = null;
  }

  private soon(): void {
    if (this.pending) return;
    this.pending = setTimeout(() => { this.pending = null; void this.pass(); }, this.deps.debounceMs ?? 200);
    (this.pending as { unref?: () => void }).unref?.();
  }

  /** One re-check of every declaring app. */
  async pass(): Promise<void> {
    for (const appId of this.deps.appIds()) {
      await this.deps.recheck(appId).catch((err) => console.warn(`[setup] re-check of ${appId} failed: ${(err as Error).message}`));
    }
  }
}
