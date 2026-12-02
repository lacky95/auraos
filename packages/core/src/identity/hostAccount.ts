/**
 * Running as a runtime's host account (ADR 0078 of the native host).
 *
 * Some runtimes cannot give a workload an identity of its own: their
 * provider runs every workload as the one account it runs as on its host
 * (`RuntimeCapabilities.identity: 'host-account'`). Such a workload has no
 * app identity, no App Home boundary and whatever that account can reach.
 * That is a privilege decision, so it is never implied:
 *
 *   - The app DECLARES that it accepts it: `hostAccount: { reason }` in the
 *     manifest (a request, never a grant; the reason is the author's words).
 *   - The owner APPROVES exactly that for one installation, at `fresh`
 *     (`aura admin apps host-account <app>`): recorded on the installation
 *     (`AppInstallation.hostAccount`, the config digest, when, through what)
 *     and audited. An install or an update never grants it.
 *   - The kernel starts an app on a `host-account` runtime only with both;
 *     everything else is refused (`HostAccountError`). It never falls back to
 *     another runtime and never treats `host-account` as an app identity: an
 *     `emulated`/`enforced` need is not met by it (runtimes/types.ts).
 *
 * The runtime's honesty is the provider's enrollment (a host-operator
 * decision); the per-app decision is this one.
 *
 * Leaf contract: imports no other core module at runtime (D97).
 */
import { createHash } from 'node:crypto';

/** The manifest's `hostAccount` block (types/manifest.ts). */
export interface HostAccountRequest {
  /** The app author's words. Shown labelled as such, never as AuraOS's text. */
  reason: string;
}

/** The privilege-bearing part of the declaration: what an approval is bound to (the reason is not). */
export interface HostAccountConfig {
  v: 1;
  identity: 'host-account';
}

export type HostAccountApprovedVia = 'admin.host-account';

/** The owner's approval on one installation (`AppInstallation.hostAccount`). */
export interface HostAccountApproval {
  /** `hostAccountDigest` of the approved config. */
  digest: string;
  approvedAt: number;
  via: HostAccountApprovedVia;
}

export const HOST_ACCOUNT_AUDIT_ACTIONS = {
  approved: 'app.host-account-approved',
  revoked: 'app.host-account-revoked',
} as const;

/** The config a manifest declares, or null when it declares none. */
export function hostAccountConfigOf(manifest: { hostAccount?: { reason?: string } | null | undefined }): HostAccountConfig | null {
  return manifest.hostAccount && typeof manifest.hostAccount === 'object' ? { v: 1, identity: 'host-account' } : null;
}

/** `sha256:<hex>` of the canonical config. */
export function hostAccountDigest(config: HostAccountConfig): string {
  return `sha256:${createHash('sha256').update(JSON.stringify({ v: config.v, identity: config.identity })).digest('hex')}`;
}

export function isHostAccountApproval(v: unknown): v is HostAccountApproval {
  const a = v as Partial<HostAccountApproval> | null;
  return !!a && typeof a === 'object' && typeof a.digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(a.digest)
    && Number.isSafeInteger(a.approvedAt) && a.via === 'admin.host-account';
}

/** True when the installation holds an approval of exactly this config. */
export function hostAccountApproved(config: HostAccountConfig, installation: { hostAccount?: HostAccountApproval } | null | undefined): boolean {
  return !!installation?.hostAccount && installation.hostAccount.digest === hostAccountDigest(config);
}

export type HostAccountRefusal = 'not-declared' | 'not-approved' | 'root-approved';

/**
 * Whether an app may start on a runtime with identity model `runtimeIdentity`:
 *
 *   not-applicable  the runtime gives workloads identities (or none at all): the usual checks apply
 *   approved        a `host-account` runtime, declared by the manifest and approved for this installation
 *   refused         a `host-account` runtime without both, or an installation approved for root
 */
export type HostAccountDecision =
  | { kind: 'not-applicable' }
  | { kind: 'approved'; digest: string }
  | { kind: 'refused'; reason: HostAccountRefusal; message: string };

export function hostAccountDecision(
  appId: string, runtime: { id: string; identity: string },
  manifest: { hostAccount?: { reason?: string } | null | undefined },
  installation: { hostAccount?: HostAccountApproval } | null | undefined,
  opts: { approvedRoot?: boolean } = {},
): HostAccountDecision {
  if (runtime.identity !== 'host-account') return { kind: 'not-applicable' };
  const head = `${appId}: runtime ${runtime.id} runs every workload as its host account (no app identity)`;
  if (opts.approvedRoot) {
    return { kind: 'refused', reason: 'root-approved', message: `${head}, and this installation is approved to run as root: not started (never a different identity than approved)` };
  }
  const config = hostAccountConfigOf(manifest);
  if (!config) {
    return { kind: 'refused', reason: 'not-declared', message: `${head}, and the app does not declare that it accepts that (manifest hostAccount): not started (no silent downgrade)` };
  }
  if (!hostAccountApproved(config, installation)) {
    return {
      kind: 'refused', reason: 'not-approved',
      message: `${head}: not approved for this installation; not started. Approve it with \`aura admin apps host-account ${appId}\` (your password), or keep it stopped.`,
    };
  }
  return { kind: 'approved', digest: installation!.hostAccount!.digest };
}

export class HostAccountError extends Error {
  readonly code = 'host-account-not-approved';
  constructor(readonly appId: string, readonly reason: HostAccountRefusal, message: string) {
    super(message);
    this.name = 'HostAccountError';
  }
}
