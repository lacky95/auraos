/**
 * The privilege review (P5-3, stream A): per installation, how it runs
 * (`runAs`), its app identity, how its last start under that identity went,
 * and every reason it may need more than a non-root, capability-less process
 * ("needs elevated privileges: <reason>"), for the owner's explicit review.
 *
 * Two sources, combined:
 *   - the migration table (`APP_MIGRATION`): the per-app expectations of the
 *     5-apps waves, read from each app's code (stream A notes);
 *   - what the manifest and the runtime say now (`manifestPrivilegeNeeds`):
 *     the Docker socket, a runtime without an enforced identity, privileged
 *     or root sidecars.
 * Pure: the shell gathers the inputs. Nothing secret is in it.
 */
import type { AppRunAs } from './types.js';
import type { ExecutionApproval } from './execution.js';

export type MigrationWave = 1 | 2 | 3 | 'terminal';
/** What stream A expects for the app in its wave. */
/** `session-host`: not an app identity at all; each instance runs as its user's uid (stream T, D69). */
export type MigrationExpectation = 'convert' | 'review' | 'blocked' | 'session-host';

export interface AppMigrationEntry {
  wave: MigrationWave;
  expect: MigrationExpectation;
  /** Why, in plain words (problem spots and what was checked). */
  note: string;
}

/**
 * The 23 apps of the plan's migration list (stream A, 2026-11-26), from
 * their code. `convert`: nothing in the app needs root, flip after the VM
 * check. `review`: something in the app needs a change first. `blocked`: it
 * needs more than its App Home (5-main, stream H), or the Terminal sessions.
 */
export const APP_MIGRATION: Readonly<Record<string, AppMigrationEntry>> = Object.freeze({
  'com.aura.counter': { wave: 1, expect: 'convert', note: 'writes only /data/counter.json; the e2e canary, flipped first' },
  'com.aura.example': { wave: 1, expect: 'convert', note: 'no writes outside /data; its granted claude is not run by the app' },
  'io.lakner.hello': { wave: 1, expect: 'convert', note: 'prod build; no writes outside /data' },
  'io.lakner.slides.aura': { wave: 1, expect: 'convert', note: 'prod build; no writes outside /data' },
  'io.lakner.example.testproot': { wave: 1, expect: 'convert', note: 'needs the P1 move to the container runtime (PRoot has no enforced identity)' },
  'com.aura.aurashelld': { wave: 1, expect: 'convert', note: 'service; no writes and no subprocesses in its source' },
  'com.aura.nexus': { wave: 1, expect: 'convert', note: 'no writes or subprocesses in the app (installs run in the shell); git knows the account from the generated passwd' },
  'com.aura.settings': { wave: 1, expect: 'convert', note: 'runs neither gh nor claude itself (grep), so the read-only shared home is no problem' },
  'com.aura.registry': { wave: 1, expect: 'convert', note: 'critical: zot storage /data/oci becomes app-owned, config in /tmp, port 4090; validate push and pull before anything else installs; flipped last' },
  'com.aura.console': { wave: 2, expect: 'convert', note: 'astro dev: the dev-cache rows; log in /data/console.log' },
  'io.lakner.projector': { wave: 2, expect: 'convert', note: 'astro dev: the dev-cache rows; SQLite in /data; prisma generate runs in the builder (postinstall)' },
  'io.lakner.callgemini': { wave: 2, expect: 'convert', note: 'astro dev: the dev-cache rows; conversations in /data; dependencies come from the builder' },
  'io.lakner.excalidraw': { wave: 2, expect: 'convert', note: 'astro dev: the dev-cache rows; boards in /data; sidecars keep their image users (canvas 0:0, mcp)' },
  'io.lakner.trilium': { wave: 2, expect: 'convert', note: 'after P1 (sidecars through the OS, no Docker socket); the app only proxies; the sidecar volume keeps its image user' },
  'io.lakner.steelaibrowser': { wave: 2, expect: 'convert', note: 'after P1 (sidecars through the OS, no Docker socket); browse state in /data' },
  'com.aura.docs': { wave: 2, expect: 'review', note: 'serve.mjs builds Next.js into its own source tree at start (.next, .next-staging, next-env.d.ts) and npm-installs fumadocs-site when missing: the build has to move to the builder first' },
  'io.lakner.callgemini.copy': { wave: 2, expect: 'review', note: 'its OpenClaw state is in /data/openclaw (fine), but it patches node_modules/openclaw/dist at every gateway start: that patch has to move to install time first' },
  'com.aura.webviewer': { wave: 3, expect: 'convert', note: 'its granted claude and code-server keep state in $HOME, which is now its own App Home (5-main, D65); the app runs neither itself (grep): global scope' },
  'com.aura.notepad': { wave: 3, expect: 'convert', note: '$HOME is its own App Home (5-main, D65); the app does not run its granted code-server (grep), so global scope (D72); its notes stay in /data' },
  'io.lakner.improvementboard': { wave: 3, expect: 'convert', note: 'after the D66 P2 patch: logins in its global App Home (aura jump --home app), one config dir per supervisor; its inheritHome supervisors get the same App Home and run as the app' },
  'dev.box': { wave: 3, expect: 'blocked', note: 'App Homes exist now, but its entrypoint still writes /usr/local/bin/devbox (rootfs) and runs npm ci and aura install sdk in the running app at start: the P2 patch (scope user, devbox on PATH from the App Home) plus a builder-provisioning check on the VM first' },
  'io.lakner.terminalx': { wave: 3, expect: 'convert', note: 'after the P2 patch (environmentScope: user): $HOME (.gitconfig) is the owner\'s App Home; container runtime since P1' },
  'com.aura.terminal': { wave: 'terminal', expect: 'session-host', note: 'not an app identity: each Terminal instance is its user\'s session host and runs as that user\'s uid, no capabilities (stream T, D69); root only in a root tab (J.6). Fewer privileges than an app, not more' },
});

/** What the review needs from a manifest (a structural subset of AppManifest). */
export interface PrivilegeManifest {
  id: string;
  tools?: readonly string[];
  runtime?: string;
  services?: ReadonlyArray<{
    name: string; image: string; user?: string; inheritHome?: boolean; privileged?: boolean; capabilities?: readonly string[];
  }>;
}

export interface PrivilegeNeed {
  /** `blocks` an `app` start; `info` is shown for the review only. */
  level: 'blocks' | 'info';
  reason: string;
}

/** What the manifest and the runtime ask for beyond a non-root, capability-less process. */
export function manifestPrivilegeNeeds(
  m: PrivilegeManifest, runtime: { id: string | null; identity: 'none' | 'emulated' | 'enforced' | null }, baseImage: string,
): PrivilegeNeed[] {
  const out: PrivilegeNeed[] = [];
  const tools = m.tools ?? [];
  if (tools.includes('*') || tools.includes('docker')) {
    out.push({ level: 'blocks', reason: 'lists tools: docker or *: no app is given the Docker socket (J.7), so the tool is unusable; sidecars go through the OS (mode: os, P1)' });
  }
  if (runtime.identity === 'none') {
    out.push({ level: 'blocks', reason: `its runtime (${runtime.id ?? 'unknown'}) can't enforce an app identity: an app start is refused (never run as root instead)` });
  }
  for (const s of m.services ?? []) {
    if (s.privileged) out.push({ level: 'info', reason: `sidecar ${s.name} is privileged (its template's reviewed exception)` });
    if (s.capabilities?.length) out.push({ level: 'info', reason: `sidecar ${s.name} adds capabilities ${s.capabilities.join(', ')}` });
    if (s.image === baseImage && s.inheritHome && !s.user) {
      out.push({ level: 'info', reason: `sidecar ${s.name} (aura-base, inheritHome) runs as the app's identity` });
    } else if (!s.user || /^0(:|$)|^root(:|$)/.test(s.user)) {
      out.push({ level: 'info', reason: `root sidecar ${s.name} (image user${s.user ? ` ${s.user}` : ''}); unchanged` });
    }
  }
  return out;
}

/**
 * The home environment an instance of a `runAs: app` installation is
 * authorized for NOW (never what it was started with), which decides whose
 * uid it runs as (identity/appIdentityProvider.ts):
 *   app      its App Home: the app identity
 *   private  its owner's Private Home, by a `home.private` grant that counts
 *            now: that user's uid (null: the user has no active identity)
 *   unknown  it can't be read, or a start would be refused (a revoked grant,
 *            a setup that isn't ready): no uid is right
 */
export type InstanceHomeNow =
  | { environment: 'app' }
  | { environment: 'private'; userUid: number | null }
  | { environment: 'unknown'; reason: string };

export interface PrivilegeReviewInstance {
  instanceId: string;
  /** The uid it runs as (latched at spawn or read on adoption). */
  uid: number | null;
  /** How it was started, from the same source as `uid`. */
  runAs?: 'root' | 'app' | 'user' | null;
  /** Its lifecycle state (types/lifecycle.ts). */
  state?: string;
  /** Absent: unknown. */
  home?: InstanceHomeNow;
}

/** One instance as reported: the uid it should run as now, and why. `null`: no single uid is right (the reason says why). */
export interface PrivilegeReviewInstanceRow extends Omit<PrivilegeReviewInstance, 'home'> {
  expectedUid: number | null;
  expectedReason: string;
  /** Of a mismatched instance only: whether a restart would start it with the uid it should have. */
  restartHelps?: boolean;
  /** Why a restart would not start it, in one short sentence naming what is missing. */
  missing?: string;
}

export interface PrivilegeReviewInput {
  appId: string;
  scope: string;
  installationId: string | null;
  /** The recorded runAs; null when there is no installation record. */
  runAs: AppRunAs | null;
  /** The allocated app identity, if any. */
  identity: { uid: number; gid: number } | null;
  needs: PrivilegeNeed[];
  /** Running instances: the uid each runs as and the home environment each is authorized for now. */
  instances: PrivilegeReviewInstance[];
  /** Why the app would not start now, as far as the caller knows (an unapproved root request is found here). */
  startRefused?: string | null;
  /** The last start under `runAs: app` since the shell started. */
  lastAppStart?: { at: string; ok: boolean; error?: string };
  /** The manifest's root request (identity/execution.ts): its digest and the author's reason. */
  rootRequest?: { digest: string; reason: string } | null;
  /** The installation's approved privileged execution config, if any. */
  rootApproval?: ExecutionApproval | null;
}

export type PrivilegeVerdict = 'app' | 'ready' | 'needs-review' | 'blocked' | 'root' | 'approved-root' | 'not-approved';

/**
 * How it runs, by the owner decision of 5-main item 3:
 *   approved-root  root by the owner's approval of exactly its request (or its `run-as root` of a request)
 *   legacy-root    root from before 5-apps (or the 5-apps rollback): a temporary migration state, NOT an approved root
 *   not-approved   it requests root and holds no approval of that exact config: it does not start
 */
export type ExecutionState = 'app' | 'session-host' | 'approved-root' | 'legacy-root' | 'not-approved' | 'unrecorded';

export interface PrivilegeReviewRow extends Omit<PrivilegeReviewInput, 'instances' | 'startRefused'> {
  instances: PrivilegeReviewInstanceRow[];
  migration: AppMigrationEntry | null;
  /**
   *   app           runs as its app identity
   *   ready         runs as root; nothing found against `app`: flip it after the VM check
   *   needs-review  something must change first (see `elevated`)
   *   blocked       a manifest/runtime need blocks `app`, or it waits for 5-main
   *   root          runs as root (no record)
   *   approved-root runs as root by your approval of its exact request (no capabilities)
   *   not-approved  requests root without your approval: does not start
   */
  verdict: PrivilegeVerdict;
  /** "needs elevated privileges: <reason>" rows for the owner's review. */
  elevated: string[];
  /**
   * Instances that don't run as `expectedUid` (a session host: those whose sessions run as uid 0).
   * Fail closed: an unknown uid or an unknown expectation is a mismatch, except for the ones in `notJudged`.
   */
  mismatched: string[];
  /**
   * Instances with no uid to judge, never to be read as ok: still being created, failed before they got one
   * (their `state` says which), or a session host whose uid is unknown.
   */
  notJudged: string[];
  execution: ExecutionState;
}

export interface PrivilegeReview {
  version: 1;
  generatedAt: string;
  rows: PrivilegeReviewRow[];
  summary: Record<PrivilegeVerdict, number>;
}

/** Whose uid one instance should run as now: the rules of identity/appIdentityProvider.ts, read back. */
function expectedIdentity(i: PrivilegeReviewInput, x: PrivilegeReviewInstance, sessionHost: boolean): { uid: number | null; reason: string } {
  if (sessionHost) return { uid: null, reason: 'a session host runs as its own user, never as uid 0' };
  if (i.runAs === null) return { uid: 0, reason: 'no recorded installation: root' };
  if (i.runAs !== 'app') return { uid: 0, reason: 'its installation runs as root' };
  const home: InstanceHomeNow = x.home ?? { environment: 'unknown', reason: 'not read' };
  if (home.environment === 'private') {
    return home.userUid !== null && home.userUid > 0
      ? { uid: home.userUid, reason: 'it runs as its user: Private Home, authorized by a home.private grant' }
      : { uid: null, reason: 'it runs as its user (Private Home), and that user has no active Linux identity' };
  }
  if (home.environment === 'app') {
    return i.identity ? { uid: i.identity.uid, reason: 'its app identity' } : { uid: null, reason: 'no app identity is allocated' };
  }
  return { uid: null, reason: `its home environment is not known to be authorized: ${home.reason}` };
}

/** What keeps a restart from starting a mismatched instance as it should; null: nothing known. */
function restartObstacle(i: PrivilegeReviewInput, x: PrivilegeReviewInstance, execution: ExecutionState): string | null {
  if (i.startRefused) return i.startRefused;
  if (execution === 'not-approved') return `its root request is not approved: use a version of the app without the request, or approve root (aura admin apps run-as ${i.appId} root)`;
  if (execution === 'unrecorded') return 'it has no installation record';
  // A root installation whose setup doesn't hold, such as one that wants the Private Home (D107 I3): the start gate refuses it.
  if (i.runAs !== 'app' && x.home?.environment === 'unknown') return x.home.reason;
  return null;
}

export function buildPrivilegeReview(inputs: readonly PrivilegeReviewInput[], now: () => number = Date.now): PrivilegeReview {
  const rows = [...inputs].sort((a, b) => a.appId.localeCompare(b.appId)).map((i): PrivilegeReviewRow => {
    const migration = APP_MIGRATION[i.appId] ?? null;
    const elevated = [
      ...i.needs.filter((n) => n.level === 'blocks').map((n) => `needs elevated privileges: ${n.reason}`),
      ...(migration && migration.expect !== 'convert' && migration.expect !== 'session-host' ? [`needs elevated privileges: ${migration.note}`] : []),
    ];
    const sessionHost = migration?.expect === 'session-host';
    const wanted = i.instances.map((x) => expectedIdentity(i, x, sessionHost));
    const notJudged = i.instances.filter((x) => x.uid === null && (sessionHost || x.state === 'creating' || x.state === 'error'))
      .map((x) => x.instanceId);
    const mismatched = i.instances.filter((x, n) => {
      if (notJudged.includes(x.instanceId)) return false;
      // A session host runs its sessions as its user's uid (any user's) through the session launcher, never 0.
      // uid 0 is a legacy instance (from before the launcher, or started inside the deploy window): its ordinary
      // sessions run as root and write root-owned files into the Private Home (root cause 2026-12-02).
      // @security-control inv.private-home-no-root-writes
      if (sessionHost) return x.uid === 0;
      const want = wanted[n]!.uid;
      if (want === null || x.uid !== want) return true;
      // The user's uid is right only for an instance the kernel started as that user.
      return i.runAs === 'app' && x.home?.environment === 'private' && x.runAs !== 'user';
    }).map((x) => x.instanceId);
    const approvedRoot = i.runAs === 'root' && i.rootApproval?.runAs === 'root'
      && (!i.rootRequest || i.rootApproval.digest === i.rootRequest.digest);
    let execution: ExecutionState;
    if (sessionHost) execution = 'session-host';
    else if (i.rootRequest && !approvedRoot) execution = 'not-approved';
    else if (i.runAs === 'app') execution = 'app';
    else if (i.runAs === null) execution = 'unrecorded';
    else execution = approvedRoot ? 'approved-root' : 'legacy-root';
    const instances = i.instances.map((x, n): PrivilegeReviewInstanceRow => {
      const { home: _home, ...rest } = x;
      const { uid: expectedUid, reason: expectedReason } = wanted[n]!;
      const row = { ...rest, expectedUid, expectedReason };
      if (!mismatched.includes(x.instanceId)) return row;
      const obstacle = sessionHost ? null : restartObstacle(i, x, execution);
      const missing = obstacle && !expectedReason.includes(obstacle) ? obstacle : null;   // said once
      return { ...row, restartHelps: !obstacle && (sessionHost || expectedUid !== null), ...(missing ? { missing } : {}) };
    });
    if (sessionHost && mismatched.length) {
      elevated.push(`ordinary sessions run as uid 0 in ${mismatched.join(', ')} (a legacy instance without the session launcher): `
        + 'what they write into the Private Home is root\'s; restart it with the owner (aura restart inst <id>)');
    }
    if (execution === 'legacy-root') elevated.push('legacy root, pending migration (runs as root from before 5-apps; not an approved root request)');
    if (execution === 'not-approved') {
      elevated.push(`requests root execution (${i.rootRequest!.digest}) without your approval of that exact config: it does not start; `
        + `use a version of the app without the request, or approve root (aura admin apps run-as ${i.appId} root)`);
    }
    if (execution === 'approved-root' && !i.rootRequest) {
      elevated.push('approved root that its manifest no longer requests: consider aura admin apps run-as <app> app'.replace('<app>', i.appId));
    }
    let verdict: PrivilegeVerdict;
    if (execution === 'not-approved') verdict = 'not-approved';
    else if (execution === 'approved-root') verdict = 'approved-root';
    else if (i.runAs === 'app' || sessionHost) verdict = 'app';
    else if (i.runAs === null) verdict = 'root';
    else if (i.needs.some((n) => n.level === 'blocks') || migration?.expect === 'blocked') verdict = 'blocked';
    else if (migration?.expect === 'review') verdict = 'needs-review';
    else verdict = 'ready';
    const { startRefused: _startRefused, ...facts } = i;
    return { ...facts, instances, migration, verdict, elevated, mismatched, notJudged, execution };
  });
  const summary: Record<PrivilegeVerdict, number> = {
    app: 0, ready: 0, 'needs-review': 0, blocked: 0, root: 0, 'approved-root': 0, 'not-approved': 0,
  };
  for (const r of rows) summary[r.verdict]++;
  return { version: 1, generatedAt: new Date(now()).toISOString(), rows, summary };
}

/** Audit actions of the runAs flip (`aura admin apps run-as`). */
export const RUN_AS_AUDIT_ACTIONS = {
  changed: 'app.run-as-changed',
} as const;
