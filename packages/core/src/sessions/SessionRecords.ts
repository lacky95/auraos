/**
 * The persisted session records of the session broker (D116 N12/N14/N15, plan
 * §13.1 item 3): what a kernel restart needs to tell reality from ghosts.
 *
 * One file per session, `<dataDir>/aura/runtime/session-broker/records/<sid>.json`
 * (root 0600 in the broker's own 0700 runtime dir; the sessions module owns
 * it, nothing else reads or writes it). Written when a session opens, rewritten
 * when it ends (state `ended` + reason), pruned after `ENDED_RETENTION_MS`.
 * Each write is a temp file + rename: a crash leaves the old or the new
 * record, never half of one.
 *
 * A record holds facts only (who, which instance, which launcher, which broker
 * and boot it ran under), never a credential, a spec or an environment.
 */
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RuntimeSessionEnded, SessionEndReason } from '../runtimes/ari.js';
import type { SessionRecord } from './SessionBroker.js';


/** How long an ended session stays reportable (`sessions.ended()`, reconcile reports). */
export const ENDED_RETENTION_MS = 24 * 60 * 60_000;
/** At most this many ended records are kept (the newest). */
export const ENDED_MAX = 256;
const SID = /^[0-9a-f-]{8,64}$/;

/** The broker and host a session was opened under (its `conditional` prerequisites, D116 N15). */
export interface SessionRunFacts {
  /** The broker container's id and start time when the session opened ('' unknown). */
  brokerId: string;
  brokerStartedAt: string;
  /** The host kernel's boot id when the session opened ('' unknown). */
  bootId: string;
  /** The app container the session runs in (its full id). */
  containerId: string;
  /** D116 WP-S: a detachable session's launcher exec (the engine's exec id; how its end is seen across kernel restarts). */
  execId?: string;
}

export interface PersistedSession extends SessionRecord, SessionRunFacts {
  v: 1;
  state: 'open' | 'ended';
  endReason?: SessionEndReason;
  endedAt?: string;
}

export class SessionRecordStore {
  private readonly dir: string;

  constructor(brokerDir: string, private readonly now: () => number = Date.now) {
    this.dir = join(brokerDir, 'records');
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
  }

  private file(sessionId: string): string {
    if (!SID.test(sessionId)) throw new Error(`not a session id: ${sessionId}`);
    return join(this.dir, `${sessionId}.json`);
  }

  private write(r: PersistedSession): void {
    this.ensureDir();
    const dest = this.file(r.sessionId);
    const tmp = `${dest}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(r)}\n`, { mode: 0o600 });
    renameSync(tmp, dest);
  }

  /** Every readable record; an unreadable or foreign file is skipped (and never trusted). */
  all(): PersistedSession[] {
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return []; }
    const out: PersistedSession[] = [];
    for (const n of names) {
      const m = /^(.+)\.json$/.exec(n);
      if (!m || !SID.test(m[1]!)) continue;
      try {
        const r = JSON.parse(readFileSync(join(this.dir, n), 'utf-8')) as PersistedSession;
        if (r?.v === 1 && r.sessionId === m[1] && (r.state === 'open' || r.state === 'ended')) out.push(r);
      } catch { /* a torn temp file never has the .json name; anything else is not ours */ }
    }
    return out;
  }

  /** The sessions recorded as open (before a reconcile: possibly ghosts). */
  open(): PersistedSession[] {
    return this.all().filter((r) => r.state === 'open');
  }

  opened(record: SessionRecord, facts: SessionRunFacts): void {
    this.write({ v: 1, ...record, ...facts, state: 'open' });
  }

  /** Marks a session ended with its reason (first reason wins); unknown ids are ignored. */
  ended(sessionId: string, reason: SessionEndReason): RuntimeSessionEnded | null {
    const r = this.all().find((x) => x.sessionId === sessionId);
    if (!r) return null;
    if (r.state !== 'ended') this.write({ ...r, state: 'ended', endReason: reason, endedAt: new Date(this.now()).toISOString() });
    this.prune();
    return endedView(this.all().find((x) => x.sessionId === sessionId)!);
  }

  /** The ended sessions still retained, newest first. */
  recent(): RuntimeSessionEnded[] {
    return this.all().filter((r) => r.state === 'ended').map(endedView)
      .sort((a, b) => b.endedAt.localeCompare(a.endedAt));
  }

  /** Drops ended records past the retention (and beyond `ENDED_MAX`). */
  prune(): void {
    const cutoff = this.now() - ENDED_RETENTION_MS;
    const ended = this.all().filter((r) => r.state === 'ended')
      .sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''));
    ended.forEach((r, i) => {
      const at = Date.parse(r.endedAt ?? '');
      if (i >= ENDED_MAX || !Number.isFinite(at) || at < cutoff) rmSync(this.file(r.sessionId), { force: true });
    });
  }
}

function endedView(r: PersistedSession): RuntimeSessionEnded {
  return {
    sessionId: r.sessionId, instanceId: r.instanceId, kind: r.kind, ...(r.userId ? { userId: r.userId } : {}),
    reason: r.endReason ?? 'unknown', endedAt: r.endedAt ?? '',
  };
}

/**
 * Why a recorded session whose launcher is gone ended (D116 N15), from what
 * held when it opened vs now. The first provable cause wins; `unknown` when
 * none is (e.g. it exited while no kernel watched).
 */
export function goneReason(
  rec: SessionRunFacts,
  now: { bootId: string; brokerId: string; brokerStartedAt: string; brokerCreated: boolean; appRunning: (containerId: string) => boolean | null },
): SessionEndReason {
  if (rec.bootId && now.bootId && rec.bootId !== now.bootId) return 'host-rebooted';
  if (now.brokerCreated || (rec.brokerId && now.brokerId && rec.brokerId !== now.brokerId)) return 'broker-recreated';
  if (rec.brokerStartedAt && now.brokerStartedAt && rec.brokerStartedAt !== now.brokerStartedAt) return 'engine-restarted';
  if (now.appRunning(rec.containerId) === false) return 'app-stopped';
  return 'unknown';
}
