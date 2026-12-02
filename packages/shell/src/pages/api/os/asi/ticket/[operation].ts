import type { APIRoute } from 'astro';
import { issueAsiTicket } from '../../../../../lib/asiTickets.ts';
import { liveAsiTicketDeps } from '../../../../../lib/asiTicketsLive.ts';

/** POST: a single-use ASI ticket for the calling app instance and this operation (lib/asiTickets.ts, ADR 0043). */
export const POST: APIRoute = ({ request, params }) => issueAsiTicket(request, params['operation'], liveAsiTicketDeps());
