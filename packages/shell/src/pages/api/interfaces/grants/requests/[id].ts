import type { APIRoute } from 'astro';
import { collectInterfaceGrant, liveInterfaceGrantDeps } from '../../../../../lib/interfaceGrants.ts';

/** POST: the requester collects `{ok, tools, expiresAt}` once the owner approved (D112, lib/interfaceGrants.ts). */
export const POST: APIRoute = ({ params, request }) => collectInterfaceGrant(request, params['id'], liveInterfaceGrantDeps());
