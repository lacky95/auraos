/** The ASI ticket routes bound to the live shell (kept apart so tests bind fakes; lib/asiTickets.ts). */
import * as core from '@aura/core';
import type { InstancePrincipal } from '@aura/core';
import { gatewayClaimOf } from '../../server/gateway-identity.mjs';
import { gatewayInstance } from './access/identify.ts';
import { currentOwnerSession } from './authSurface.ts';
import type { AsiTicketDeps } from './asiTickets.ts';

export function liveAsiTicketDeps(): AsiTicketDeps {
  const svc = core.getAuthServices();
  return {
    gatewayInstance: (request) => {
      const inst = gatewayInstance(request, core.getAppManager());
      if (!inst || inst === 'invalid') return null;
      // The user whose App Host session the gateway checked (identify.ts resolveGateway).
      const claim = gatewayClaimOf(request);
      const userId = claim && claim.sid && typeof claim.userId === 'string' ? claim.userId : undefined;
      const p: InstancePrincipal = {
        kind: 'instance', appId: inst.appId, instanceId: inst.instanceId, verification: 'verified',
        ...(userId ? { userId } : {}),
      };
      return p;
    },
    tickets: svc.decisionTickets,
    ownerSession: async (request) => {
      // The desktop's own login cookie only: a gateway call (an app, also a trusted UI acting as the owner) never redeems.
      if (gatewayClaimOf(request) !== null) return null;
      return currentOwnerSession({ request });
    },
  };
}
