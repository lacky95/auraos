import type { APIRoute } from 'astro';
import { interfaceGrantStatus, liveInterfaceGrantDeps, releaseInterfaceGrant } from '../../../../lib/interfaceGrants.ts';

/** GET: the calling app's own interface grant, as core judges it now (D112, lib/interfaceGrants.ts). */
export const GET: APIRoute = ({ request }) => interfaceGrantStatus(request, liveInterfaceGrantDeps());

/** DELETE ?appId=&name=: the calling app releases its own interface grant (owner 2026-12-02; idempotent, audited). */
export const DELETE: APIRoute = ({ request }) => releaseInterfaceGrant(request, liveInterfaceGrantDeps());
