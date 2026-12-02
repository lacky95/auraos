/**
 * The shell's relay claim (D28/D89 B4): proof, on a call the shell forwards
 * to an owner-agent app's server (the Terminal, aurashelld), that the shell
 * itself relayed it and which caller it authorized. It replaces the peer
 * address as that proof (H3/H4, app-sdk shell-peer): an address is at most a
 * second factor.
 *
 *   x-aura-relay: agr1.<b64url(json RelayClaim)>.<b64url(HMAC-SHA256(key, payload))>
 *
 * The `agw1` format of the App Host gateway claim (shell gateway-identity.mjs),
 * under its own prefix. The key is derived from the instance's per-start
 * lifecycle token (`AURA_LIFECYCLE_TOKEN`), the secret the kernel and that one
 * start already share, so no key is distributed: `HMAC-SHA256(lifecycleToken,
 * "aura-relay-v1")`. A claim names the instance, method and path, and lives
 * for seconds. The shell removes the header from anything a caller sends
 * (shell-credentials.mjs), so only the shell can put one on a request.
 *
 * The source is packages/core/src/app-hosts/relayClaim.ts. The SDK carries a
 * byte-identical copy at packages/app-sdk/src/relayClaim.ts (an app can
 * install @aura/app-sdk without @aura/core); core's relay-claim test fails if
 * the two differ.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const RELAY_CLAIM_HEADER = 'x-aura-relay';
const PREFIX = 'agr1';
const KEY_LABEL = 'aura-relay-v1';
export const RELAY_CLAIM_TTL_S = 30;

/** What the shell asserts about a call it relays. Never a credential. */
export interface RelayClaim {
  v: 1;
  /** The instance the call is for. */
  i: string;
  /** Method and path (with query) the instance's server receives. */
  m: string;
  p: string;
  /** The user the shell authorized: the owner in the desktop, or the user an instance token names. */
  u?: string;
  /** The login session it rode on (an App Host session), if any. */
  sid?: string;
  /** Who called: `user`, `instance:<instanceId>`, `owner-through:<appId>`, `system`. */
  c?: string;
  /**
   * D112: the caller holds an interface grant, and the provider acts for it.
   * Present only on a call the shell let through by an `interface.use` grant;
   * the provider sends the claim back on its onward OS calls, and the shell
   * judges those as the consumer (never as the provider's own token).
   */
  g?: RelayGrant;
  iat: number;
  exp: number;
}

/**
 * D112 P2: what a delegated call is bound to. The shell accepts the note back
 * from the provider only while the call `n` it relayed is in flight, only
 * from the instance `i` it was relayed to, and only for this caller,
 * installations and operation: no replay, no reuse by another provider.
 */
export interface RelayGrant {
  /** The permission, `interface.use:<provider>/<interface>`. */
  p: string;
  /** The consumer app and the instance whose token called. */
  a: string;
  ci: string;
  /** The consumer's and the provider's installation the grant is bound to. */
  ins: string;
  pins: string;
  /** The operation: `tools/call:<tool>`, or the MCP method (`initialize`, `tools/list`, …). */
  op: string;
  /** The relayed call's one-time id (the shell's in-flight table). */
  n: string;
  /**
   * D113 F8 (a delegation chain): the consumer `a` forwards a call it serves
   * under a grant of its own interface; `o` is the app it acts for (the
   * original caller, which holds a grant to `a`'s interface) and `oi` that
   * app's instance. Absent on a direct call. Informational for the provider:
   * the shell checked both grants before relaying.
   */
  o?: string;
  oi?: string;
}

/** D112: how long a note carrying `g` stays valid for the provider's onward calls (start_app 30 s, a 25 s long-poll). */
export const RELAY_GRANT_TTL_S = 120;

/** The claim key of one start: derived from its lifecycle token, never the token itself. */
export function relayKey(lifecycleToken: string): Buffer {
  return createHmac('sha256', lifecycleToken).update(KEY_LABEL).digest();
}

/** `/a/../b?x` and `/b?x` are one path: compare what the server will see. */
export function relayPath(path: string): string {
  const u = new URL(String(path || '/'), 'http://relay');
  return `${u.pathname}${u.search}`;
}

const mac = (key: Buffer, payload: string): Buffer => createHmac('sha256', key).update(payload).digest();

export function signRelayClaim(
  key: Buffer,
  claim: { i: string; m: string; p: string; u?: string; sid?: string; c?: string; g?: RelayGrant },
  now = Date.now(),
): string {
  const iat = Math.floor(now / 1000);
  const body: RelayClaim = {
    v: 1, i: claim.i, m: claim.m.toUpperCase(), p: relayPath(claim.p),
    ...(claim.u ? { u: claim.u } : {}), ...(claim.sid ? { sid: claim.sid } : {}), ...(claim.c ? { c: claim.c } : {}),
    ...(claim.g ? { g: { ...claim.g } } : {}),
    iat, exp: iat + (claim.g ? RELAY_GRANT_TTL_S : RELAY_CLAIM_TTL_S),
  };
  const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
  return `${PREFIX}.${payload}.${mac(key, payload).toString('base64url')}`;
}

/**
 * The claim, if the token is genuine (this key), current, for this instance
 * and for this method and path; null otherwise. Never throws.
 */
export function verifyRelayClaim(
  token: string | null | undefined,
  o: { key: Buffer; instanceId: string; method: string; path: string; now?: number },
): RelayClaim | null {
  try {
    const parts = String(token ?? '').split('.');
    if (parts.length !== 3 || parts[0] !== PREFIX) return null;
    const given = Buffer.from(parts[2]!, 'base64url');
    const want = mac(o.key, parts[1]!);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    const claim = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf-8')) as RelayClaim;
    if (claim?.v !== 1 || typeof claim.exp !== 'number' || typeof claim.iat !== 'number') return null;
    const seconds = (o.now ?? Date.now()) / 1000;
    if (claim.exp < seconds || claim.iat > seconds + 5) return null;
    if (claim.i !== o.instanceId) return null;
    if (claim.m !== String(o.method).toUpperCase() || claim.p !== relayPath(o.path)) return null;
    return claim;
  } catch {
    return null;
  }
}

const NOTE_FIELD = /^[A-Za-z0-9._:/#-]{1,256}$/;

/**
 * D112: a claim a provider sends BACK to the shell on an onward OS call: the
 * note of the delegated call it serves. Genuine (this key), current, for this
 * instance, and carrying a well-formed `g`; its `m`/`p` name the relayed
 * call (the provider's interface address), not the onward call, so the
 * caller checks those against the declared interface and `g.n` against its
 * in-flight table. Null otherwise. Never throws.
 */
export function verifyRelayNote(
  token: string | null | undefined,
  o: { key: Buffer; instanceId: string; now?: number },
): (RelayClaim & { g: RelayGrant }) | null {
  try {
    const parts = String(token ?? '').split('.');
    if (parts.length !== 3 || parts[0] !== PREFIX) return null;
    const given = Buffer.from(parts[2]!, 'base64url');
    const want = mac(o.key, parts[1]!);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    const claim = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf-8')) as RelayClaim;
    if (claim?.v !== 1 || typeof claim.exp !== 'number' || typeof claim.iat !== 'number') return null;
    const seconds = (o.now ?? Date.now()) / 1000;
    if (claim.exp < seconds || claim.iat > seconds + 5) return null;
    if (claim.i !== o.instanceId) return null;
    const g = claim.g;
    if (!g || typeof g !== 'object') return null;
    for (const k of ['p', 'a', 'ci', 'ins', 'pins', 'op', 'n'] as const) {
      if (typeof g[k] !== 'string' || !NOTE_FIELD.test(g[k])) return null;
    }
    for (const k of ['o', 'oi'] as const) {
      if (g[k] !== undefined && (typeof g[k] !== 'string' || !NOTE_FIELD.test(g[k]))) return null;
    }
    return claim as RelayClaim & { g: RelayGrant };
  } catch {
    return null;
  }
}
