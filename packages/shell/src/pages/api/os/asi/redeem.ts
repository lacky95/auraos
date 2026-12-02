import type { APIRoute } from 'astro';
import { redeemAsiTicket } from '../../../../lib/asiTickets.ts';
import { liveAsiTicketDeps } from '../../../../lib/asiTicketsLive.ts';

/** POST {ticket}: the desktop session spends an ASI ticket and learns whose it was (lib/asiTickets.ts, ADR 0043). */
export const POST: APIRoute = ({ request }) => redeemAsiTicket(request, liveAsiTicketDeps());
