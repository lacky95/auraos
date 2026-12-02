/**
 * D112 per-app interface grants: the pure rules every side shares (the
 * shell's proxy gate and onward-call resolver, the approval routes, Settings,
 * the CLI). No I/O: callers read the record (`GrantStore.get(…,
 * {includeExpired: true})`) and the live facts, and ask here.
 *
 *   permission  interface.use:<providerAppId>/<interfaceName>  (GrantStore)
 *   subject     the consumer app, scope one user (D86)
 *   binding     consumer installation (S1 `installationId`) + provider
 *               installation (`interface.providerInstallationId`)
 *   operations  `tools`: the owner's explicit subset; never a wildcard
 *   expiry      `expiresAt` (null: Never); enforced on read (GrantStore)
 *
 * A grant counts only while every one of these holds; `interfaceGrantState`
 * names the first that doesn't, for the refusal, the audit and Settings.
 */
import {
  INTERFACE_TOOL_RE, appGrantCounts, interfaceUsePermission, isGrantExpired, parseInterfaceUsePermission,
  type GrantRecord,
} from './GrantStore.js';
import type { AppGrantBinding } from './types.js';

/**
 * Why a grant does or doesn't count, in the order checked:
 *   none              no record (never granted, or revoked)
 *   suspended         the `interface-grants` security option is off (P5): kept, not counting
 *   expired           past `expiresAt`
 *   consumer-changed  the consumer app is another installation or scope now (S1)
 *   provider-changed  the provider is another installation now, or gone
 *   not-delegable     the provider's interface no longer declares `delegation`
 *   undeclared        the consumer's manifest no longer has the `consumes[]` entry
 *   no-tools          every approved tool is now in the provider's `delegation.never`
 *   active            it counts; `tools` is the effective set
 */
export type InterfaceGrantState =
  | 'none' | 'suspended' | 'expired' | 'consumer-changed' | 'provider-changed'
  | 'not-delegable' | 'undeclared' | 'no-tools' | 'active';

/** The live facts a grant is judged against. */
export interface InterfaceGrantFacts {
  now: number;
  /** The `interface-grants` security option. */
  enabled: boolean;
  /** The consumer app's current install scope and installation. */
  consumer: AppGrantBinding;
  /** Whether the consumer's current manifest declares the interface (`consumesInterface`). */
  declared: boolean;
  /**
   * The provider now: its current installation (null: not installed), whether
   * its `provides[]` entry for the interface has `delegation`, and its
   * never-delegable tools.
   */
  provider: { installationId: string | null; delegable: boolean; never: readonly string[] };
}

export interface InterfaceGrantVerdict {
  state: InterfaceGrantState;
  /** `active` only: the approved tools minus the provider's current `never`. Empty otherwise. */
  tools: string[];
}

/** Whether `record` (read with `includeExpired`) counts now, and with which tools. */
export function interfaceGrantState(record: GrantRecord | null, facts: InterfaceGrantFacts): InterfaceGrantVerdict {
  const no = (state: InterfaceGrantState): InterfaceGrantVerdict => ({ state, tools: [] });
  if (!record || !parseInterfaceUsePermission(record.permission) || !record.interface || !Array.isArray(record.tools)) return no('none');
  if (!facts.enabled) return no('suspended');
  if (isGrantExpired(record, facts.now)) return no('expired');
  if (!appGrantCounts(record, facts.consumer)) return no('consumer-changed');
  if (!facts.provider.installationId || facts.provider.installationId !== record.interface.providerInstallationId) return no('provider-changed');
  if (!facts.provider.delegable) return no('not-delegable');
  if (!facts.declared) return no('undeclared');
  const never = new Set(facts.provider.never);
  const tools = record.tools.filter((t) => !never.has(t));
  if (tools.length === 0) return no('no-tools');
  return { state: 'active', tools };
}

/** The `consumes[]` shape this needs (manifest `ConsumesEntry`, structurally): an interface, or the wildcard `"*"`. */
export interface ConsumedRef { name: string; kind: string; appId?: string }

/**
 * Whether a consumer's `consumes[]` DECLARES this provider's MCP interface:
 * pinned to the provider, or the wildcard `"*"` (every provider). Declaration
 * only, never authorization (owner 2026-12-02): this feeds `declared`, one
 * precondition of `interfaceGrantState`; a call still needs the owner-approved
 * grant of exactly this provider, interface and tools.
 */
// @security-control inv.consumes-declaration-only
export function consumesInterface(consumes: readonly (ConsumedRef | '*')[] | undefined, provider: string, name: string): boolean {
  return (consumes ?? []).some((c) => c === '*' || (c.name === name && c.kind === 'http/mcp' && c.appId === provider));
}

/**
 * What an `interface.grant` approval binds (its payload, kept on the record):
 * built by the server from verified data, never from the requester's words.
 */
export interface InterfaceGrantAsk {
  /** The consuming app and its installation. */
  consumer: string;
  consumerInstallationId: string;
  /** The provider app, its installation and the interface name. */
  provider: string;
  providerInstallationId: string;
  interface: string;
  /** The requested tools, sorted, unique; the owner approves a non-empty subset. */
  tools: string[];
  /** The user the grant is for (its scope). */
  userId: string;
}

const APP_ID = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
const IFACE_NAME = /^[a-z][a-z0-9-]{0,127}$/;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const USER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** More would be no reviewable request. */
export const MAX_INTERFACE_GRANT_TOOLS = 200;

/** The normalized ask, or null when it isn't one (any field missing or malformed). */
export function interfaceGrantAsk(x: unknown): InterfaceGrantAsk | null {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  const str = (k: string, re: RegExp) => (typeof o[k] === 'string' && re.test(o[k] as string) ? (o[k] as string) : null);
  const consumer = str('consumer', APP_ID);
  const provider = str('provider', APP_ID);
  const iface = str('interface', IFACE_NAME);
  const ci = str('consumerInstallationId', OPAQUE_ID);
  const pi = str('providerInstallationId', OPAQUE_ID);
  const userId = str('userId', USER_ID);
  if (!consumer || !provider || !iface || !ci || !pi || !userId || consumer === provider) return null;
  if (!Array.isArray(o['tools']) || o['tools'].length === 0 || o['tools'].length > MAX_INTERFACE_GRANT_TOOLS) return null;
  if (!o['tools'].every((t) => typeof t === 'string' && INTERFACE_TOOL_RE.test(t))) return null;
  const tools = [...new Set(o['tools'] as string[])].sort();
  if (tools.length !== o['tools'].length) return null;
  return { consumer, consumerInstallationId: ci, provider, providerInstallationId: pi, interface: iface, tools, userId };
}

/** The permission an ask is for. */
export const askPermission = (ask: Pick<InterfaceGrantAsk, 'provider' | 'interface'>): string =>
  interfaceUsePermission(ask.provider, ask.interface);
