/**
 * The kernel side of ASI (D141): the built-in default provider, the provider
 * selection under the security registry, and `AsiService`, the one path from
 * a caller to a provider.
 *
 * No live wiring in the Alpha: nothing in the composition root constructs an
 * `AsiService`, and no route reaches one. The contract, the default provider
 * and the checks below are what the Alpha ships, so a later provider plugs in
 * behind the same refusals.
 *
 * `invoke` order (every step fails closed, D105 bodies, `contract.ts`):
 *   1. the request's shape and major;
 *   2. the catalogue: an unknown capability is refused, whatever a provider says;
 *   3. reserved capabilities (system control, host network, host storage) and every `control`
 *      capability: never executed by ASI 1 (no system-changing operation in the Alpha);
 *   4. authorization through the existing Authorizer (`asiAction`, `admin.asi.*`): no new permission system;
 *   5. the target and the provider's current availability: only `available` reaches the provider.
 */
import { AuraError } from '../errors/auraError.js';
import type { AuraErrorBody } from '../errors/contracts.js';
import type { AuthzMissing } from '../auth/Authorizer.js';
import type { Principal } from '../auth/types.js';
import { refuseUnknownMajor } from '../contract/types.js';
import { ASI_PROVIDER_OPTION, securityOption } from '../security/options.js';
import {
  ASI_CAPABILITIES, ASI_INTERFACE, ASI_STATUS_OF_CODE, ASI_VERSION, asiAction, asiCapability, asiCapabilityStateProblems,
  asiDescriptorProblems, asiErrorBody, asiRequestProblems, asiUnavailableState,
  type AsiCapabilityState, type AsiDescription, type AsiErrorCode, type AsiProvider, type AsiRequest,
} from './contract.js';

/** The id of the built-in default provider. */
export const ASI_DEFAULT_PROVIDER_ID = 'aura.asi.default';

/**
 * The built-in default provider: it integrates nothing and says so. Every
 * catalogue capability is `unavailable` (`no-provider`); `invoke` is never
 * reached through `AsiService` and refuses on its own if called directly.
 * It ships no informational capability: the kernel has no OS-neutral source
 * of host facts (the process's own platform values describe the container
 * it runs in, not the host), so reporting one would not be truthful.
 */
export function defaultAsiProvider(): AsiProvider {
  return Object.freeze({
    descriptor: Object.freeze({ id: ASI_DEFAULT_PROVIDER_ID, version: '1.0.0', asi: ASI_VERSION, title: 'No system integration' }),
    async describe() {
      return { target: { kind: 'host' as const, id: 'local' }, capabilities: ASI_CAPABILITIES.map((c) => asiUnavailableState(c)) };
    },
    async invoke(request: AsiRequest): Promise<never> {
      throw asiError('asi-capability-unavailable', `${String(request?.capability)} is not available: no system interface provider is installed`);
    },
  });
}

/** The Authorizer's decision shape (core `Authorizer.authorize`, the shell's `DecideDeps.authorizer`). */
export interface AsiAuthorizer {
  authorize(principal: Principal, action: string): Promise<{ allow: boolean; reason: string; missing?: AuthzMissing }>;
}

function asiError(code: AsiErrorCode, message: string, extra: Partial<AuraErrorBody> = {}): AuraError {
  return new AuraError(ASI_STATUS_OF_CODE[code], asiErrorBody(code, message, extra));
}

/**
 * The provider the kernel may use under the registry entry `asi-provider`
 * (D117, reserved `built-in-only` in the Alpha): the default provider, or a
 * refusal. A provider other than the built-in one is never activated silently.
 */
// @security-control asi-provider
export function selectAsiProvider(candidate?: AsiProvider, policy: unknown = securityOption(ASI_PROVIDER_OPTION)?.default): AsiProvider {
  if (!candidate || candidate.descriptor?.id === ASI_DEFAULT_PROVIDER_ID) return defaultAsiProvider();
  if (policy !== 'external') {
    throw asiError('asi-provider-not-allowed', `system interface provider ${String(candidate.descriptor?.id)} is not allowed: only the built-in provider runs in this release`,
      { policy: ASI_PROVIDER_OPTION });
  }
  const problems = asiDescriptorProblems(candidate.descriptor);
  if (problems.length) throw asiError('asi-invalid-request', `invalid provider descriptor: ${problems.join('; ')}`, { details: { problems } });
  const major = refuseUnknownMajor('asi', candidate.descriptor.id, candidate.descriptor.asi, ASI_VERSION);
  if (major) throw asiError('asi-unsupported-version', major.message);
  return candidate;
}

/** The one path from a caller to an ASI provider. */
export class AsiService {
  constructor(private readonly deps: { provider: AsiProvider; authorizer: AsiAuthorizer }) {}

  /**
   * Every catalogue capability with its state, in catalogue order. A provider's
   * entry that is unknown or malformed, or that changes a capability's access
   * or scope, is replaced by `unavailable`; a missing one reads `unavailable`.
   * Discovery only: it authorizes nothing.
   */
  async describe(): Promise<AsiDescription> {
    const { provider } = this.deps;
    let raw: Awaited<ReturnType<AsiProvider['describe']>> | null = null;
    try { raw = await provider.describe(); } catch { raw = null; }
    const reported = new Map<string, AsiCapabilityState>();
    for (const s of Array.isArray(raw?.capabilities) ? raw!.capabilities : []) {
      if (!asiCapabilityStateProblems(s).length && !reported.has(s.id)) reported.set(s.id, s);
    }
    const target = raw?.target && raw.target.kind === 'host' && typeof raw.target.id === 'string' && raw.target.id
      ? { kind: 'host' as const, id: raw.target.id, ...(typeof raw.target.label === 'string' ? { label: raw.target.label } : {}) }
      : { kind: 'host' as const, id: 'local' };
    return {
      interface: ASI_INTERFACE, version: ASI_VERSION,
      provider: { ...provider.descriptor },
      target,
      capabilities: ASI_CAPABILITIES.map((c) => {
        const s = reported.get(c.id);
        if (!raw) return asiUnavailableState(c, 'temporarily-unavailable');
        if (c.reserved) return asiUnavailableState(c);
        return s ? { ...s, ...(s.prerequisites ? { prerequisites: [...s.prerequisites] } : {}) } : asiUnavailableState(c, 'not-implemented');
      }),
    };
  }

  /** Call one capability for `principal`; throws an `AuraError` with a D105 body on every refusal. */
  // @security-control inv.native-interfaces-fail-closed
  async invoke(principal: Principal, request: AsiRequest): Promise<unknown> {
    const problems = asiRequestProblems(request);
    if (problems.length) throw asiError('asi-invalid-request', `invalid ASI request: ${problems.join('; ')}`, { details: { problems } });
    const major = refuseUnknownMajor('asi', 'request', request.version, ASI_VERSION);
    if (major) throw asiError('asi-unsupported-version', major.message);
    const def = asiCapability(request.capability);
    if (!def) throw asiError('asi-capability-unknown', `${request.capability} is not an ASI capability`);
    if (def.since > request.version) throw asiError('asi-unsupported-version', `${def.id} needs ASI ${def.since}`);
    if (def.reserved) throw asiError('asi-capability-reserved', `${def.id} is reserved: it is not part of this release`);
    if (def.access === 'control') {
      throw asiError('asi-control-not-available', `${def.id} changes host state: ASI ${ASI_VERSION} executes no system-changing capability`);
    }
    const decision = await this.deps.authorizer.authorize(principal, asiAction(def.id));
    if (!decision.allow) {
      throw asiError('asi-not-authorized', decision.reason, {
        category: decision.missing === 'declaration' ? 'missing-declaration' : decision.missing === 'grant' ? 'missing-permission' : 'not-grantable',
      });
    }
    const described = await this.describe();
    if (described.target.id !== request.target) throw asiError('asi-target-unknown', `this provider serves no target ${request.target}`);
    const state = described.capabilities.find((c) => c.id === def.id)!;
    if (state.availability === 'conditional') {
      throw asiError('asi-capability-conditional', `${def.id} is available only under conditions that do not hold (${state.reason})`, { details: { reason: state.reason, prerequisites: state.prerequisites ?? [] } });
    }
    if (state.availability !== 'available') {
      throw asiError('asi-capability-unavailable', `${def.id} is not available (${state.reason})`, { details: { reason: state.reason } });
    }
    try {
      return await this.deps.provider.invoke({ interface: ASI_INTERFACE, version: request.version, capability: def.id, target: request.target, ...(request.params ? { params: { ...request.params } } : {}) });
    } catch (err) {
      if (err instanceof AuraError && err.code.startsWith('asi-')) throw err;
      throw asiError('asi-provider-failed', `the system interface provider failed on ${def.id}`);
    }
  }
}
