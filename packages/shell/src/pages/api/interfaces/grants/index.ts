import type { APIRoute } from 'astro';
import { interfaceGrantStatus, liveInterfaceGrantDeps } from '../../../../lib/interfaceGrants.ts';

/** GET: the calling app's own interface grant, as core judges it now (D112, lib/interfaceGrants.ts). */
export const GET: APIRoute = ({ request }) => interfaceGrantStatus(request, liveInterfaceGrantDeps());
