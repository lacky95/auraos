import type { APIRoute } from 'astro';
import { liveInterfaceGrantDeps, requestInterfaceGrant } from '../../../../../lib/interfaceGrants.ts';

/** POST: an app or the CLI asks the owner for an interface grant (D112, lib/interfaceGrants.ts). */
export const POST: APIRoute = ({ request }) => requestInterfaceGrant(request, liveInterfaceGrantDeps());
