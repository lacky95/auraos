/**
 * `osClient.interfaces` — look up who provides what, and publish what this app
 * provides.
 *
 * The OS is a phone book: it answers "who provides X, and what address do I
 * dial?" and then stays out of the way. Everything here returns an address you
 * then talk to **directly** — nothing an app sends to a provider passes
 * through the OS.
 *
 * Two ways an interface exists:
 *   • declared in the manifest (`provides`) — the OS registers it whenever an
 *     instance of the app is live, and it stays discoverable in the catalog
 *     even while the app is stopped;
 *   • opened at runtime via `register()` — for interfaces whose address isn't
 *     known until the app is up. Those are bound to the instance: the OS drops
 *     them when it stops, so forgetting `unregister()` cannot leak.
 */
import type { OsClient } from './OsClient.js';
import { bodylessMutationHeaders, isBrowser, osAuthHeaders, osBase } from './os-auth.js';
import { OsError, osErrorFrom, statusCode } from './errors.js';
import { ApprovalsApi, type ApprovalOutcome, type ApprovalWaitOptions } from './approvals.js';

/**
 * `transport/protocol` — mirrors INTERFACE_KINDS in @aura/core. `http/mcp` is
 * streamable-HTTP MCP, `http/mcp-sse` the legacy SSE flavour.
 */
export type InterfaceKind =
  | 'http/rest' | 'http/raw' | 'http/mcp' | 'http/mcp-sse'
  | 'ws/raw' | 'ws/acp' | 'ws/cdp'
  | 'os/event' | 'os/kv';

/** Pre-`transport/protocol` names; still accepted as input, never returned. */
export type LegacyInterfaceKind = 'http' | 'rest' | 'mcp' | 'ws' | 'event' | 'kv' | 'acp';

export interface InterfaceView {
  /** `<appId>/<name>` — globally unique. */
  id: string;
  appId: string;
  name: string;
  kind: InterfaceKind;
  version: string;
  address: string;
  description?: string;
  schema?: string;
  permission?: string;
  /** `custom` — a user-registered endpoint outside AuraOS (appId `custom`). */
  source: 'manifest' | 'runtime' | 'custom';
  /**
   * `live` is dialable; `catalog` means installed but nothing running;
   * `external` is a custom entry whose `url` is its full address (never probed).
   */
  status: 'catalog' | 'live' | 'down' | 'external';
  instanceId?: string;
  state?: string;
  /** Shell-relative; use `urlFor()` to get something fetchable from anywhere. */
  url?: string;
  upstream?: { host: string; port: number } | null;
}

export interface ConsumerView {
  appId: string;
  /** The declared entry; `'*'` for `consumes: ["*"]` (every provider: a declaration, never a grant). */
  need: { name: string; kind: InterfaceKind; appId?: string; version?: string; required: boolean } | '*';
  status: 'live' | 'installed' | 'unmet';
  matches: string[];
}

export interface InterfaceFilter {
  kind?: InterfaceKind | LegacyInterfaceKind;
  appId?: string;
  name?: string;
  /** Only entries a running instance currently serves. */
  live?: boolean;
}

/** What an app publishes at runtime. `version` defaults to '1' server-side. */
export interface InterfaceSpec {
  name: string;
  kind: InterfaceKind | LegacyInterfaceKind;
  address: string;
  version?: string;
  description?: string;
  schema?: string;
  permission?: string;
}

/**
 * D112: what to ask the owner for, `interfaces.request()`. The interface is
 * another app's protected MCP (one whose `provides[]` entry has
 * `delegation`, e.g. `com.aura.aurashelld/shell`), declared in this app's
 * `consumes[]` (`{ name, kind: 'http/mcp', appId }`).
 */
export interface InterfaceGrantRequest {
  /** The provider app. */
  appId: string;
  /** The interface name in its `provides[]`. */
  name: string;
  /** The tools to ask for; default every tool the provider lets apps use. The owner may untick some. */
  tools?: string[];
  /** Why, shown to the owner labelled as your words. */
  purpose?: string;
}

export type InterfaceGrantResult =
  /** `tools`: what the owner approved (maybe fewer than asked); `expiresAt`: ms since the epoch, null for Never. */
  | { ok: true; tools: string[]; expiresAt: number | null }
  /** Every kind of "no", as `credentials.request` (D102: `feedback`, `on_hold` with `returnOnHold`). */
  | { ok: false; outcome: ApprovalOutcome; approvalId?: string; feedback?: string; heldUntil?: number };

/**
 * D112: this app's grant for one interface, `interfaces.grantStatus()`.
 * `state` is the kernel's verdict (core `InterfaceGrantState`): `active`
 * counts; `none` (never granted or revoked), `expired`, `suspended` (the
 * owner turned interface grants off), `undeclared` (no `consumes[]` entry),
 * `consumer-changed` / `provider-changed` (another installation now),
 * `not-delegable`, `no-tools` don't. A state this SDK doesn't know yet comes
 * through as is: treat anything but `active` as "no access".
 */
export interface InterfaceGrantStatus {
  state: string;
  /** `active`: the tools a call may use now. */
  tools: string[];
  /** ms since the epoch; null for Never; absent without a grant. */
  expiresAt?: number | null;
  /** The OS's words, when it gave any. */
  reason?: string;
}

const APP_ID = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
const IFACE_NAME = /^[a-z][a-z0-9-]{0,127}$/;

function checkRef(what: string, appId: string, name: string): void {
  if (!APP_ID.test(appId) || !IFACE_NAME.test(name)) {
    throw new OsError(0, 'invalid-interface', `interfaces.${what}: '${appId}/${name}' is not an interface (<app id>/<name>)`);
  }
}

const expiryOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const toolsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : []);

export class InterfacesApi {
  private readonly approvals = new ApprovalsApi();

  constructor(_client: OsClient) {}

  /**
   * D112: ask the owner to let this app use another app's protected
   * interface. AuraOS shows its own dialog (the verified app, the provider,
   * the requested tools as checkboxes and an expiry); the owner approves with
   * their password. Resolves `{ ok: true, tools, expiresAt }`, never a token:
   * your server then calls the interface's `url` with its own instance token
   * (`osAuthHeaders` is not sent to `/api/proxy/…`; set the header yourself,
   * from your server only). Resolves `{ ok: false }` for every kind of "no";
   * rejects (OsError) on a bad request: an interface not in your
   * `consumes[]` (`interface-undeclared`), a provider that doesn't delegate
   * it, an unknown or never-delegable tool, interface grants turned off.
   * Asking again replaces the grant only after a new approval (more tools, a
   * later expiry); nothing is renewed silently.
   */
  async request(req: InterfaceGrantRequest, opts: ApprovalWaitOptions = {}): Promise<InterfaceGrantResult> {
    checkRef('request', req.appId, req.name);
    const base = osBase({ mode: isBrowser() ? 'relative' : 'server' });
    const auth = (url: string) => osAuthHeaders(url, opts.token !== undefined ? { token: opts.token } : {});
    const ref = { appId: req.appId, name: req.name };
    const askUrl = `${base}/api/interfaces/grants/requests`;
    const res = await fetch(askUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth(askUrl) },
      body: JSON.stringify({
        ...ref,
        ...(req.tools?.length ? { tools: req.tools } : {}),
        ...(req.purpose ? { purpose: req.purpose } : {}),
      }),
    });
    if (!res.ok) {
      const err = await osErrorFrom(res, 'interfaces.request');
      if (res.status === 403 && err.code === 'blocked') return { ok: false, outcome: 'blocked' };
      if (res.status === 429) return { ok: false, outcome: 'busy' };
      throw err;
    }
    // The approval (as credentials.request), or a route's needs-approval answer.
    const created = await res.json().catch(() => ({})) as { id?: unknown; approvalId?: unknown };
    const id = typeof created.id === 'string' ? created.id : typeof created.approvalId === 'string' ? created.approvalId : null;
    if (!id) throw new OsError(res.status, 'invalid-response', 'interfaces.request: no request id');
    const answer = await this.approvals.wait(id, opts);
    if (!answer.approved) {
      return {
        ok: false, outcome: answer.outcome, approvalId: id,
        ...(answer.feedback ? { feedback: answer.feedback } : {}),
        ...(answer.heldUntil !== undefined ? { heldUntil: answer.heldUntil } : {}),
      };
    }
    const collectUrl = `${base}/api/interfaces/grants/requests/${encodeURIComponent(id)}`;
    const got = await fetch(collectUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth(collectUrl) },
      body: JSON.stringify(ref),
    });
    if (!got.ok) throw await osErrorFrom(got, 'interfaces.request');
    const body = await got.json().catch(() => ({})) as { ok?: unknown; tools?: unknown; expiresAt?: unknown };
    if (body.ok !== true || !Array.isArray(body.tools)) throw new OsError(got.status, 'invalid-response', 'interfaces.request: no grant');
    return { ok: true, tools: toolsOf(body.tools), expiresAt: expiryOf(body.expiresAt) };
  }

  /**
   * D112: this app's grant for `appId`/`name`, as the kernel judges it now.
   * For a "needs your approval" / "access revoked" / "expired" line in your
   * UI; it grants nothing, and the proxy checks every call on its own.
   */
  async grantStatus(ref: { appId: string; name: string }, opts: { token?: string } = {}): Promise<InterfaceGrantStatus> {
    checkRef('grantStatus', ref.appId, ref.name);
    const base = osBase({ mode: isBrowser() ? 'relative' : 'server' });
    const url = `${base}/api/interfaces/grants?${new URLSearchParams({ appId: ref.appId, name: ref.name })}`;
    const res = await fetch(url, { headers: { accept: 'application/json', ...osAuthHeaders(url, opts.token !== undefined ? { token: opts.token } : {}) } });
    if (!res.ok) throw await osErrorFrom(res, 'interfaces.grantStatus');
    const body = await res.json().catch(() => ({})) as { state?: unknown; tools?: unknown; expiresAt?: unknown; reason?: unknown };
    if (typeof body.state !== 'string') throw new OsError(res.status, 'invalid-response', 'interfaces.grantStatus: no state');
    return {
      state: body.state,
      tools: body.state === 'active' ? toolsOf(body.tools) : [],
      ...('expiresAt' in body ? { expiresAt: expiryOf(body.expiresAt) } : {}),
      ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    };
  }

  /**
   * Give up this app's OWN grant for `appId`/`name` (owner 2026-12-02): the
   * subject is always the calling app (never another app's grant), it is
   * idempotent (`released: false` when there was none), audited, and ends
   * open MCP sessions and streams that rode on it at once, like the owner's
   * revoke. Getting it back is a new request and a new owner approval.
   */
  async release(ref: { appId: string; name: string }, opts: { token?: string } = {}): Promise<{ ok: true; released: boolean }> {
    checkRef('release', ref.appId, ref.name);
    const base = osBase({ mode: isBrowser() ? 'relative' : 'server' });
    const url = `${base}/api/interfaces/grants?${new URLSearchParams({ appId: ref.appId, name: ref.name })}`;
    const res = await fetch(url, { method: 'DELETE', headers: { accept: 'application/json', ...osAuthHeaders(url, opts.token !== undefined ? { token: opts.token } : {}) } });
    if (!res.ok) throw await osErrorFrom(res, 'interfaces.release');
    const body = await res.json().catch(() => ({})) as { ok?: unknown; released?: unknown };
    if (body.ok !== true) throw new OsError(res.status, 'invalid-response', 'interfaces.release: no answer');
    return { ok: true, released: body.released === true };
  }

  /** Everything the OS knows about, optionally filtered. */
  async list(filter: InterfaceFilter = {}): Promise<InterfaceView[]> {
    const q = new URLSearchParams();
    if (filter.kind)  q.set('kind',  filter.kind);
    if (filter.appId) q.set('appId', filter.appId);
    if (filter.name)  q.set('name',  filter.name);
    if (filter.live)  q.set('live',  '1');
    q.set('consumers', '0');           // callers of list() never want the report
    const res = await fetch(`${this.base()}/api/interfaces?${q}`, { headers: this.identity() });
    if (!res.ok) return [];
    const body = await res.json() as { interfaces?: InterfaceView[] };
    return body.interfaces ?? [];
  }

  /** The resolution report — who needs what, and whether it is satisfied. */
  async consumers(): Promise<ConsumerView[]> {
    const res = await fetch(`${this.base()}/api/interfaces`, { headers: this.identity() });
    if (!res.ok) return [];
    const body = await res.json() as { consumers?: ConsumerView[] };
    return body.consumers ?? [];
  }

  /**
   * The single best provider for a ref, or null when nothing provides it.
   *
   * Accepts `'com.acme.api/transcribe'` or an object. A stopped-but-installed
   * provider is returned with `status: 'catalog'` rather than null, so a caller
   * can tell "not installed" from "not running" — they need different fixes.
   */
  async resolve(ref: string | { appId?: string; name: string; kind?: InterfaceKind }): Promise<InterfaceView | null> {
    const want = typeof ref === 'string' ? parseRef(ref) : ref;
    const candidates = await this.list({
      ...(want.appId ? { appId: want.appId } : {}),
      name: want.name,
      ...(want.kind ? { kind: want.kind } : {}),
    });
    // Same ranking the OS uses: live beats down beats catalog.
    const rank = (v: InterfaceView) => (v.status === 'live' ? 0 : v.status === 'down' ? 1 : 2);
    return [...candidates].sort((a, b) => rank(a) - rank(b))[0] ?? null;
  }

  /**
   * A fetchable URL for a resolved interface, or null when it isn't live.
   * `view.url` is shell-relative, so it gets the OS base for this caller:
   *
   *   - in a page on an App Host, the same-origin gateway (`osUrl`). The
   *     gateway applies the caller's access rules: an `os/kv` or `os/event`
   *     address works as the route allows, while another app's upstream
   *     (`/api/proxy/…`) is refused to app pages. Dial those from your server.
   *   - on the server, `OS_API_BASE`: the machine path, which agents use too.
   *
   * A custom entry's `url` is already its full address and is returned as is.
   */
  urlFor(view: InterfaceView): string | null {
    if (!view.url) return null;
    if (view.status === 'external') return view.url;
    return `${this.base()}${view.url}`;
  }

  /** Publish an interface this instance just opened. */
  async register(spec: InterfaceSpec): Promise<InterfaceView | null> {
    const res = await fetch(`${this.base()}/api/interfaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.identity() },
      body: JSON.stringify(spec),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { error?: string };
      throw new OsError(res.status, body.error ?? statusCode(res.status), `interfaces.register('${spec.name}') failed: ${body.error ?? res.status}`);
    }
    const body = await res.json() as { interface?: InterfaceView };
    return body.interface ?? null;
  }

  /**
   * Withdraw a runtime registration. Best-effort by design — the OS drops
   * every one of this instance's interfaces when it stops, so an app that
   * never calls this still cannot leak one.
   */
  async unregister(name: string): Promise<boolean> {
    const res = await fetch(`${this.base()}/api/interfaces/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: { ...bodylessMutationHeaders(), ...this.identity() },
    });
    if (!res.ok) return false;
    const body = await res.json() as { removed?: boolean };
    return body.removed === true;
  }

  // ---- Internals ----

  /** Browser: the App Host gateway. Node: OS_API_BASE. Same split as ActivityApi. */
  private base(): string {
    return osBase();
  }

  /**
   * Who is calling. A page needs nothing: the gateway signs its verified
   * identity. The server sends its instance token, never a self-set id.
   */
  private identity(): Record<string, string> {
    return osAuthHeaders(`${this.base()}/api/interfaces`, { base: this.base() });
  }
}

/** `com.acme.api/transcribe` → { appId, name }; a bare name has no appId. */
function parseRef(ref: string): { appId?: string; name: string; kind?: InterfaceKind } {
  const slash = ref.lastIndexOf('/');
  if (slash <= 0) return { name: ref };
  return { appId: ref.slice(0, slash), name: ref.slice(slash + 1) };
}
