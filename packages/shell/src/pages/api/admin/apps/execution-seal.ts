import type { APIRoute } from 'astro';
import { getExecutionSealReport } from '../../../../lib/executionSealReport.ts';

/** D117 R4: the read-only seal report of every installation (lib/executionSealReport.ts). */
export const GET: APIRoute = (ctx) => getExecutionSealReport(ctx);
