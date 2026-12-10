/**
 * The Shell side of ANDI (D141): the built-in default provider, the provider
 * selection under the security registry, and `andiDescribe` / `andiRequest`,
 * the one path from the Shell to a provider. Optional: nothing in the Shell
 * imports this module yet (no live wiring in the Alpha), and the kernel never
 * does (dep-check `andi-optional`).
 *
 * There is no app-facing ANDI surface: the Shell is the only caller. An
 * app-facing ANDI operation, when one is approved, goes through the access
 * decision (`lib/access/decide.ts`) like every other route.
 */
import { ANDI_BRIDGE_OPTION, AuraError, refuseUnknownMajor, securityOption } from '@aura/core';
import type { AuraErrorBody } from '@aura/core';
import {
  ANDI_CAPABILITIES, ANDI_INTERFACE, ANDI_SCHEMAS, ANDI_VERSION, andiCapability, andiCapabilityStateProblems, andiErrorBody,
  andiRequestProblems, andiUnavailableState,
  type AndiCapabilityState, type AndiDescription, type AndiErrorCode, type AndiProvider, type AndiRequest,
} from './contract.ts';

export const ANDI_DEFAULT_PROVIDER_ID = 'aura.andi.default';

const STATUS: Record<AndiErrorCode, number> = {
  'andi-capability-unknown': 404, 'andi-capability-unavailable': 503, 'andi-capability-conditional': 503,
  'andi-unsupported-version': 422, 'andi-invalid-request': 400, 'andi-provider-failed': 502, 'andi-provider-not-allowed': 403,
};
function andiError(code: AndiErrorCode, message: string, extra: Partial<AuraErrorBody> = {}): AuraError {
  return new AuraError(STATUS[code], andiErrorBody(code, message, extra));
}

/** The built-in provider: no native host. Every capability is `unavailable` (`no-host`), as in a plain browser. */
export function defaultAndiProvider(): AndiProvider {
  return Object.freeze({
    descriptor: Object.freeze({ id: ANDI_DEFAULT_PROVIDER_ID, version: '1.0.0', andi: ANDI_VERSION, title: 'No native desktop host' }),
    async describe() { return { capabilities: ANDI_CAPABILITIES.map((c) => andiUnavailableState(c)) }; },
    async request(r: AndiRequest): Promise<never> {
      throw andiError('andi-capability-unavailable', `${String(r?.capability)} is not available: no native desktop host`);
    },
  });
}

/** The provider the Shell may use under the registry entry `andi-bridge` (reserved `off`): the default, or a refusal. */
// @security-control andi-bridge
export function selectAndiProvider(candidate?: AndiProvider, policy: unknown = securityOption(ANDI_BRIDGE_OPTION)?.default): AndiProvider {
  if (!candidate || candidate.descriptor?.id === ANDI_DEFAULT_PROVIDER_ID) return defaultAndiProvider();
  if (policy !== 'on') {
    throw andiError('andi-provider-not-allowed', `native desktop provider ${String(candidate.descriptor?.id)} is not allowed: the native desktop bridge is off`, { policy: ANDI_BRIDGE_OPTION });
  }
  const major = refuseUnknownMajor('andi', candidate.descriptor.id, candidate.descriptor.andi, ANDI_VERSION);
  if (major) throw andiError('andi-unsupported-version', major.message);
  return candidate;
}

/** Every catalogue capability's state, in catalogue order; anything unknown or malformed a provider reports reads `unavailable`. */
export async function andiDescribe(provider: AndiProvider): Promise<AndiDescription> {
  let raw: { capabilities: AndiCapabilityState[] } | null = null;
  try { raw = await provider.describe(); } catch { raw = null; }
  const reported = new Map<string, AndiCapabilityState>();
  for (const s of Array.isArray(raw?.capabilities) ? raw!.capabilities : []) {
    if (!andiCapabilityStateProblems(s).length && !reported.has(s.id)) reported.set(s.id, s);
  }
  return {
    interface: ANDI_INTERFACE, version: ANDI_VERSION, provider: { ...provider.descriptor },
    capabilities: ANDI_CAPABILITIES.map((c) => (!raw ? andiUnavailableState(c, 'temporarily-unavailable') : reported.get(c.id) ?? andiUnavailableState(c, 'not-implemented'))),
  };
}

/** One request from the Shell; throws an `AuraError` (D105) on every refusal. Only an `available` capability reaches the provider. */
// @security-control inv.native-interfaces-fail-closed
export async function andiRequest(provider: AndiProvider, request: AndiRequest): Promise<unknown> {
  const problems = andiRequestProblems(request);
  if (problems.length) throw andiError('andi-invalid-request', `invalid ANDI request: ${problems.join('; ')}`, { details: { problems } });
  const major = refuseUnknownMajor('andi', 'request', request.version, ANDI_VERSION);
  if (major) throw andiError('andi-unsupported-version', major.message);
  const def = andiCapability(request.capability);
  if (!def) throw andiError('andi-capability-unknown', `${request.capability} is not an ANDI capability`);
  const schema = ANDI_SCHEMAS[def.id];
  const paramProblems = schema?.params ? schema.params(request.params ?? {}) : [];
  if (paramProblems.length) throw andiError('andi-invalid-request', `invalid params for ${def.id}: ${paramProblems.join('; ')}`, { details: { problems: paramProblems } });
  const state = (await andiDescribe(provider)).capabilities.find((c) => c.id === def.id)!;
  if (state.availability === 'conditional') throw andiError('andi-capability-conditional', `${def.id} is available only under conditions that do not hold`, { details: { reason: state.reason } });
  if (state.availability !== 'available') throw andiError('andi-capability-unavailable', `${def.id} is not available (${state.reason})`, { details: { reason: state.reason } });
  let result: unknown;
  try {
    result = await provider.request({ interface: ANDI_INTERFACE, version: request.version, capability: def.id, ...(request.params ? { params: { ...request.params } } : {}) });
  } catch {
    throw andiError('andi-provider-failed', `the native desktop provider failed on ${def.id}`);
  }
  const resultProblems = schema?.result ? schema.result(result) : [];
  if (resultProblems.length) throw andiError('andi-provider-failed', `the native desktop provider answered ${def.id} outside its schema`, { details: { problems: resultProblems } });
  return result;
}
