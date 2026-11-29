/**
 * `POST /api/terminal/sessions/input?id=<session>` with `{ text?, keys?, paste? }`:
 * type into a Terminal session, for an app holding `terminal.sessions.list`
 * AND `terminal.sessions.input` (5.16: programmatic input is its own grant).
 *
 * A thin gate: the shell checks who calls, the grants, the session and the
 * size, then forwards the body to the Terminal instance's own
 * `POST /api/sessions/input` and returns its answer and status unchanged. The
 * Terminal validates the key names (its own strict list, tmux-control.ts
 * `mapKey`); nothing here duplicates it.
 *
 *   200 the Terminal's answer: { id, sent: { chars, keys } }
 *   4xx/5xx from the Terminal as it answered (bad key name, shell-exited …)
 *   400 bad-session-id | bad-request   401 caller-invalid   403 not-granted
 *   404 instance-not-running | unknown-session (not in its instance's list)
 *   413 too-large   429 rate-limited   502 instance-unreachable
 *
 * It types as the owner, so every call that reaches the grant check is
 * audited: the caller, the session, the bytes and the key names, never the
 * text. A caller without an app identity (the owner's desktop, the CLI) is
 * left to the manifest rule, as on `/api/terminal/sessions`; the System
 * Terminal is not limited by grants. Each caller gets `INPUTS_PER_MINUTE`.
 */
import { perCallerLimit } from './terminalScreen.ts';

/** Text cap per call, in UTF-8 bytes. */
export const INPUT_TEXT_MAX_BYTES = 16 * 1024;
/** Key names per call. */
export const INPUT_KEYS_MAX = 64;
/** One key name (the Terminal decides whether it is one). */
const KEY_NAME_MAX = 64;
/** The whole JSON body. */
const BODY_MAX_BYTES = 64 * 1024;
/** Per caller. */
export const INPUTS_PER_MINUTE = 60;

export const INPUT_GRANT_HINT = (appId: string) =>
  `The owner grants it: aura grant notif-perms ${appId} terminal.sessions.list terminal.sessions.input`;

export interface InputAudit {
  caller: string;
  app: string | null;
  instance: string | null;
  session: string | null;
  outcome: 'ok' | 'denied' | 'failed';
  bytes: number;
  keys: string[];
  paste: boolean;
  status: number;
}

export interface InputRouteDeps {
  caller(request: Request): Promise<{ app: { appId: string; instanceId?: string } | null; key: string } | 'invalid'>;
  isSystemTerminal(appId: string): Promise<boolean>;
  /** Both grants: `terminal.sessions.list` and `terminal.sessions.input`. */
  maySendInput(appId: string): Promise<boolean>;
  sessionInstance(sessionId: string | null): string | null;
  /** The session ids its instance lists now, or null when that instance is not running. */
  listed(instanceId: string): Promise<string[] | null>;
  /** POST the body to the instance's `/api/sessions/input?id=`; null when it is not running. */
  forward(instanceId: string, sessionId: string, body: string): Promise<{ status: number; body: string; contentType: string } | null>;
  audit(entry: InputAudit): Promise<unknown>;
  /** D69 (R1): whether the caller acts for the instance's user (terminalCaller `callerOwnsTerminal`); another's is not running. */
  owns?(request: Request, instanceId: string): Promise<boolean>;
  now?: () => number;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });

const bytesOf = (s: string) => Buffer.byteLength(s, 'utf8');

type Parsed = { text?: string; keys?: string[]; paste?: boolean };

/** The body, checked for shape and size only; a string is the 400/413 reason. */
export function parseInputBody(raw: string): Parsed | { error: string; status: number; message: string } {
  if (bytesOf(raw) > BODY_MAX_BYTES) return { error: 'too-large', status: 413, message: `the body is larger than ${BODY_MAX_BYTES} bytes` };
  let b: unknown;
  try { b = JSON.parse(raw); } catch { return { error: 'bad-request', status: 400, message: 'JSON body required' }; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'bad-request', status: 400, message: 'JSON object required' };
  const o = b as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (k !== 'text' && k !== 'keys' && k !== 'paste') return { error: 'bad-request', status: 400, message: `unknown field "${k}"` };
  }
  const out: Parsed = {};
  if (o.text !== undefined) {
    if (typeof o.text !== 'string') return { error: 'bad-request', status: 400, message: 'text must be a string' };
    if (bytesOf(o.text) > INPUT_TEXT_MAX_BYTES) return { error: 'too-large', status: 413, message: `text is larger than ${INPUT_TEXT_MAX_BYTES} bytes` };
    out.text = o.text;
  }
  if (o.keys !== undefined) {
    if (!Array.isArray(o.keys) || !o.keys.every((k) => typeof k === 'string' && k.length > 0 && k.length <= KEY_NAME_MAX)) {
      return { error: 'bad-request', status: 400, message: `keys must be an array of key names (1-${KEY_NAME_MAX} characters)` };
    }
    if (o.keys.length > INPUT_KEYS_MAX) return { error: 'too-large', status: 413, message: `at most ${INPUT_KEYS_MAX} keys a call` };
    out.keys = o.keys as string[];
  }
  if (o.paste !== undefined) {
    if (typeof o.paste !== 'boolean') return { error: 'bad-request', status: 400, message: 'paste must be a boolean' };
    out.paste = o.paste;
  }
  if (!out.text && !(out.keys && out.keys.length)) return { error: 'bad-request', status: 400, message: 'text or keys required' };
  return out;
}

export function createInputRoute(deps: InputRouteDeps): (request: Request) => Promise<Response> {
  const take = perCallerLimit(INPUTS_PER_MINUTE, deps.now ?? Date.now);

  return async (request) => {
    const who = await deps.caller(request);
    if (who === 'invalid') return json({ error: 'caller-invalid' }, 401);
    let caller = who.app;
    if (caller && await deps.isSystemTerminal(caller.appId)) caller = null;
    const id = new URL(request.url).searchParams.get('id');
    const instanceId = deps.sessionInstance(id);
    const base = { caller: who.key, app: caller?.appId ?? null, instance: caller?.instanceId ?? null, session: instanceId ? id : null };
    const record = (e: Omit<InputAudit, keyof typeof base>) => deps.audit({ ...base, ...e }).catch(() => { /* KV down: the call itself decided */ });

    if (caller && !(await deps.maySendInput(caller.appId))) {
      await record({ outcome: 'denied', bytes: 0, keys: [], paste: false, status: 403 });
      return json({
        error: 'not-granted',
        message: `${caller.appId} was not granted terminal.sessions.list and terminal.sessions.input`,
        hint: INPUT_GRANT_HINT(caller.appId),
      }, 403);
    }
    if (!id || !instanceId) return json({ error: 'bad-session-id' }, 400);
    if (!take(who.key)) {
      return json({ error: 'rate-limited', message: `at most ${INPUTS_PER_MINUTE} inputs a minute` }, 429, { 'retry-after': '60' });
    }
    const parsed = parseInputBody(await request.text().catch(() => ''));
    if ('error' in parsed) return json({ error: parsed.error, message: parsed.message }, parsed.status);
    const facts = { bytes: parsed.text ? bytesOf(parsed.text) : 0, keys: parsed.keys ?? [], paste: parsed.paste === true };
    // D69: only a session host of the user the caller acts for (an owner-granted app: the owner's own Terminal;
    // a user's own Terminal: its user's). Another user's Terminal answers as if it were not running.
    if (deps.owns && !(await deps.owns(request, instanceId))) {
      await record({ ...facts, outcome: 'denied', status: 404 });
      return json({ error: 'instance-not-running', message: `${instanceId} is not a running Terminal instance` }, 404);
    }
    try {
      const ids = await deps.listed(instanceId);
      if (!ids) return json({ error: 'instance-not-running', message: `${instanceId} is not a running Terminal instance` }, 404);
      if (!ids.includes(id)) return json({ error: 'unknown-session', message: `${id} is not a session of ${instanceId}` }, 404);
      const res = await deps.forward(instanceId, id, JSON.stringify(parsed));
      if (!res) return json({ error: 'instance-not-running', message: `${instanceId} is not a running Terminal instance` }, 404);
      await record({ ...facts, outcome: res.status < 400 ? 'ok' : 'failed', status: res.status });
      return new Response(res.body, { status: res.status, headers: { 'content-type': res.contentType, 'cache-control': 'no-store' } });
    } catch (err) {
      await record({ ...facts, outcome: 'failed', status: 502 });
      // D105: the answer never carries the raw error text (only its name is logged).
      console.warn(`[terminal] ${instanceId} unreachable: ${(err as Error)?.name ?? 'error'}`);
      return json({ error: 'instance-unreachable', message: `${instanceId} did not answer` }, 502);
    }
  };
}
