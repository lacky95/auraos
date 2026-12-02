// MCP (Streamable HTTP, stateless JSON) → src/lib/mcp.ts. Registered in the
// Interface Registry by app.manifest.json `provides[]` (name "mcp").
import type { APIRoute } from 'astro';
import { handleMcp } from '../../lib/mcp.ts';

export const prerender = false;

export const ALL: APIRoute = ({ request }) => handleMcp(request);
