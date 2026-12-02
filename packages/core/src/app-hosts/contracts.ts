/**
 * App Hosts contract for Phase 2: the records, registry interface, frame
 * result and signed claims the registry, router, gateway and desktop share.
 * Types only, so importing this file adds no runtime code. The rules
 * themselves are in types/hostRules.ts.
 */
import type { NexusSource } from '../nexus/types.js';
import type { ExecutionApproval } from '../identity/execution.js';
import type { InstallationExecutionSeal } from '../security/installationSeal.js';
import type { InstallationSetupSummary, SetupStateView } from '../setup/contracts.js';

export type AppInstallationState = 'active' | 'reserved' | 'retired';

/** What a restore compares against the saved installation (5.13). */
export interface AppSourceFingerprint {
  kind: NexusSource | 'system';
  /** Registry reference, git URL, or local path. */
  ref: string;
  /** Image digest or commit, when the source has one. */
  digest?: string;
}

/** This AuraOS's local claim on an app. `originId` alone never grants it (D20). */
export interface AppInstallation {
  installationId: string;
  appId: string;
  /** Null until an app without one is assigned one. */
  originId: string | null;
  /** Install scope: `system`, `global`, or `user`. */
  scope: string;
  userId: string;
  source: AppSourceFingerprint;
  state: AppInstallationState;
  /**
   * How its app processes run (P5-3): absent on records from before 5-apps,
   * which run as `root`. Changed only by the owner (`aura admin apps run-as`).
   */
  runAs?: 'root' | 'app';
  /**
   * The owner-approved privileged execution config (identity/execution.ts):
   * set with `runAs: root` by an approved install/update that binds the
   * manifest's `execution` request, or by the owner's `run-as root` for an
   * app that requests it. Absent with `runAs: root`: legacy root, the 5-apps
   * migration state, never an approved root.
   */
  execution?: ExecutionApproval;
  /**
   * A run-as migration in progress (identity/runAsOwnership.ts): set before
   * its first ownership change, removed with its flip. While set, the app
   * does not start; `aura admin apps run-as <app> --recover` restores the
   * journal (a bare name in the ownership journal directory) exactly.
   */
  runAsMigration?: AppRunAsMigration;
  /** The journal of the run-as migration that set the current `runAs`: the flip back restores it. */
  runAsJournal?: string;
  /**
   * D108: the operational state of an app that declares `setup` or
   * `profiles` (setup/state.ts); absent for every other app (`ready` by
   * derivation) and on a new installation (D20: it holds no configuration).
   * Written only through `AppHostStore.setSetup` (compare-and-set).
   */
  setup?: InstallationSetupSummary;
  /**
   * D117.8 (owner OD5, RQ13): the type-review setting of this installation, owner-only and set at
   * `fresh` like runAs (`aura admin app set-type-review`, future permission `app.type-review.set`, D124).
   * Absent = off (the default). The kernel hands it to the start as `AURA_TERM_TYPE_REVIEW=1`
   * (`installationEnv`), after every Context and infrastructure value, so nothing the app or its user
   * sets replaces it. The System Terminal reads it (its type_text review dialog by default).
   */
  typeReview?: boolean;
  /**
   * D117 R4 (owner: runAs sealing): the seal over installationId, appId, runAs, execution and typeReview
   * (security/installationSeal.ts), written in the same compare-and-set as those fields by the one writer
   * (AppHostRegistry, given the seal port). Missing, tampered or replayed: the start is refused
   * (`app-identity-unsealed`, D105), never run as root; the owner re-confirms with `aura admin apps run-as`.
   */
  executionSeal?: InstallationExecutionSeal;
  createdAt: number;
  updatedAt: number;
}

/** A pending run-as migration on an installation record. */
export interface AppRunAsMigration {
  to: 'root' | 'app';
  /** The approved plan's digest. */
  digest: string;
  /** Its journal's bare name. */
  journal: string;
  startedAt: number;
}

/** Who shares a running instance (D19). `shared` is model-only in the alpha. */
export type AppInstanceScope =
  | { kind: 'user'; userId: string }
  | { kind: 'shared' };

export interface AppHostSlotAssignment {
  /** 1 is the base name; N >= 2 adds `xN`. */
  slot: number;
  label: string;
  /** Null when free: the slot keeps its label for the next instance in scope. */
  instanceId: string | null;
  assignedAt: number | null;
}

/** One installation's hosts within one instance scope. */
export interface AppHostRecord {
  installationId: string;
  appId: string;
  instanceScope: AppInstanceScope;
  /** The allocated slot-1 name. Never recomputed from the app id or manifest. */
  baseName: string;
  state: Exclude<AppInstallationState, 'retired'>;
  slots: AppHostSlotAssignment[];
  createdAt: number;
}

/** A label that once existed and may never be allocated again. */
export interface AppHostLabelTombstone {
  label: string;
  installationId: string;
  appId: string;
  retiredAt: number;
}

/** What the router learns from an exact label. */
export type AppHostResolution =
  /** `embed`: an embed label (D104 apps.embed): the target's slot, framed for exactly this consumer. */
  | { status: 'active'; record: AppHostRecord; slot: AppHostSlotAssignment; embed?: AppHostEmbedBinding }
  /** Keep-data uninstall: the route is inactive and the label stays held. */
  | { status: 'reserved'; record: AppHostRecord; slot: AppHostSlotAssignment }
  | { status: 'retired'; tombstone: AppHostLabelTombstone }
  | { status: 'unknown' };

/**
 * What an embed label (D104 `apps.embed`, owner decision 12) stands for: one
 * consumer installation framing one target installation. The label is its own
 * origin, so the consumer's frame has its own cookie jar and authorization
 * context; it resolves to the target's existing slot-1 instance.
 */
export interface AppHostEmbedBinding {
  targetAppId: string;
  targetInstallationId: string;
  consumerAppId: string;
  consumerInstallationId: string;
}

export interface AllocateAppHostInput {
  installation: AppInstallation;
  instanceScope: AppInstanceScope;
  isSystemApp: boolean;
}

/** Evidence for reactivating a reserved installation (5.13). */
export interface ReactivateAppHostInput {
  installationId: string;
  originId: string | null;
  source: AppSourceFingerprint;
  /** The operator confirmed the restore although the source changed. */
  confirmedSourceChange?: boolean;
}

/** The authority for App Host names. Every mutation is atomic. */
export interface AppHostRegistry {
  /** Idempotent for the same installation and scope. */
  allocate(input: AllocateAppHostInput): Promise<AppHostRecord>;
  resolveLabel(label: string): Promise<AppHostResolution>;
  /** Keep-data uninstall: deactivate routes, hold labels. */
  reserve(installationId: string): Promise<void>;
  /** Rejects when the origin differs, or the source differs without confirmation. */
  reactivate(input: ReactivateAppHostInput): Promise<AppHostRecord[]>;
  /** Delete app data: tombstone every label, permanently. */
  retire(installationId: string): Promise<AppHostLabelTombstone[]>;
  /** The instance's existing slot, or the lowest free one. */
  assignSlot(installationId: string, instanceScope: AppInstanceScope, instanceId: string): Promise<AppHostSlotAssignment>;
  /** Frees the slot but keeps its label for reuse within the scope. */
  releaseSlot(installationId: string, instanceScope: AppInstanceScope, instanceId: string): Promise<void>;
  listForApp(appId: string): Promise<AppHostRecord[]>;
}

/**
 * The one answer to "what does this window load?" (`resolveAppFrame()`):
 * the app's own App Host, or (D108 W1) the shell's setup view for an app
 * that is not ready yet. No `kind` means the app: existing callers unchanged.
 */
export type ResolvedAppFrame = ResolvedAppHostFrame | ResolvedSetupFrame;

/** A window that shows its app: an App Host frame entered through a one-time handoff. */
export interface ResolvedAppHostFrame {
  kind?: 'app';
  origin: string;
  url: string;
  label: string;
  slot: number;
  /** Value of the iframe `sandbox` attribute. */
  sandbox: string;
  /** Value of the iframe `allow` attribute. */
  allow: string;
  /**
   * The App Host shows the app's active `system` installation (D45), from the
   * registry. A same-id copy in another scope is false. Absent on the proxy route.
   */
  system?: boolean;
}

/**
 * A window in setup state (D108 W1): the shell's own view inside the
 * Activity window, in the owner's session. No instance, no handoff: the
 * app's frame is never loaded before the setup reports `ready`.
 */
export interface ResolvedSetupFrame {
  kind: 'setup';
  appId: string;
  /** The setup API's answer; null when it refused (`refusal`). */
  state: SetupStateView | null;
  /** The setup API's D105-shaped refusal (503 `unavailable` while this AuraOS has no setup engine). */
  refusal?: { status: number; error: string; message: string; hint?: string };
}

/** The one-time code redeemed at `/_aura/handoff`. */
export interface AppHostHandoffClaim {
  v: 1;
  /** Single-use id. */
  jti: string;
  /** The exact App Host origin this code is valid on. */
  aud: string;
  label: string;
  installationId: string;
  appId: string;
  slot: number;
  userId: string;
  /** Shell session it derives from, checked for liveness. */
  sid: string;
  /** Same-origin path to continue to. */
  returnPath: string;
  /** A restricted sign-in for one embedded Terminal session (D25, 5.16). */
  embed?: AppHostEmbedClaim;
  /** A restricted, server-side read by another app (D104, `apps.view`). */
  view?: AppHostViewClaim;
  /** A restricted sign-in for this app framed in another app's page (D104, `apps.embed`). */
  appEmbed?: AppHostViewClaim;
  /** A sign-in to one manifest host of one instance (D11), never to the app. */
  host?: AppHostManifestClaim;
  iat: number;
  exp: number;
}

/**
 * What a delegated app-access cookie stands for (D104: the view cookie of
 * `apps.view`, the app-embed cookie of `apps.embed`): the consuming app, the
 * installation it was granted as, and the grant's time. The router re-checks
 * that exact grant on every request, so a revoke or a new grant ends it.
 */
export interface AppHostViewClaim {
  by: string;
  byInstallation: string;
  grantedAt: number;
}

/**
 * Which manifest host (`hosts[]` name) of which instance a code or cookie is
 * for (D11). Its cookie has its own name and signature: no gateway, no app
 * session, no instance token, no owner claim.
 */
export interface AppHostManifestClaim {
  name: string;
  instanceId: string;
}

/**
 * What a restricted App Host cookie allows: one `embed=1` document for one
 * session, its assets, and that session's socket. Never a full sign-in.
 */
export interface AppHostEmbedClaim {
  sessionId: string;
  /** The App Host label of the app that frames it. */
  embedder: string;
}

/** The host-only cookie set by the handoff, stripped before forwarding. */
export interface AppHostCookiePayload {
  v: 1;
  /** The exact App Host origin. */
  aud: string;
  label: string;
  installationId: string;
  userId: string;
  sid: string;
  /** Present only on the restricted embed cookie, which has its own name. */
  embed?: AppHostEmbedClaim;
  /** Present only on the restricted view cookie (D104), which has its own name. */
  view?: AppHostViewClaim;
  /** Present only on the restricted app-embed cookie (D104 `apps.embed`), which has its own name. */
  appEmbed?: AppHostViewClaim;
  /** Present only on a manifest host cookie, which has its own name and signature. */
  host?: AppHostManifestClaim;
  iat: number;
  exp: number;
}

/** Signed by the router and sent in `GATEWAY_IDENTITY_HEADER`. */
export interface GatewayIdentityClaim {
  v: 1;
  /** The Aura that signed it (D47). Absent only if its identity was unreadable. */
  sys?: string;
  appId: string;
  installationId: string;
  instanceId: string | null;
  label: string;
  slot: number;
  /** The exact App Host origin the request arrived on. */
  origin: string;
  userId: string;
  /**
   * The owner session the host cookie is bound to. Lets the shell sign this
   * browser in to a Terminal session the app may show (D25), bound to the
   * same session. Never sent to an app.
   */
  sid?: string;
  /**
   * Set only for a trusted system UI (D45): the system-scope copy of an
   * allowlisted app, on a host cookie bound to a live owner session. The
   * shell evaluates the call as that owner acting through the app.
   */
  owner?: GatewayOwnerClaim;
  /** Request binding, so a claim can't be replayed on another call. */
  method: string;
  path: string;
  iat: number;
  exp: number;
}

/** The owner session a trusted system UI acts for (D45). */
export interface GatewayOwnerClaim {
  userId: string;
  /** The login session the host cookie is bound to. */
  sid: string;
}
