// MCP (Streamable HTTP, stateless, JSON responses) at /api/mcp: plain
// JSON-RPC, no SDK dependency, the same shape as Sentinel's
// (com.aura.sentinel src/backend/mcp.ts). Registered in the Interface
// Registry through the manifest's `provides[]`.
//
// Tools: open (URL, Aura app ref or cached file; reuse / new / flight),
// set_content (cache content with a content type as a file, optionally open
// it), get_content, list_content, remove_content, list_windows.
// Callers: only through the shell (src/middleware.ts, lib/caller-guard.ts):
// a direct call from another app on aura-net is refused `shell-only`.
import { classifyInput } from './omnibox.ts';
import { fileAddress, pathFromAddress } from './content-types.ts';
import * as store from './content-store.ts';
import * as windows from './os-windows.ts';
import * as channel from './channel.ts';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'webviewer', title: 'Aura Webviewer', version: '0.3.0' };
const INSTRUCTIONS = [
  'The Aura Webviewer shows web pages, Aura apps and content you hand it, in windows on the AuraOS desktop.',
  'open: a target is a web address (https://…), a cached file (file:///notes/a.md or /notes/a.md) or an Aura app ref',
  '(app id com.aura.sentinel, instance io.lakner.compass-2, activity com.aura.terminal-6#a17).',
  'mode "reuse" (default) shows it in the Webviewer window used last (or the one named by activityId), "new" in a new window,',
  '"flight" in a new floating flight window. App refs open as that app\'s own window; system apps cannot be opened.',
  'set_content caches text (or base64) under a path with its contentType and returns its file:/// address;',
  'markdown, JSON, YAML, XML, HTML and code get special views with a switch to RAW, and content that does not parse falls back to a simpler view.',
  'Pass `open` to set_content to show it right away.',
].join(' ');

type JsonRpcId = string | number | null;
interface JsonRpcMessage { jsonrpc?: string; id?: JsonRpcId; method?: string; params?: Record<string, unknown> }
type Args = Record<string, unknown>;

export class ToolError extends Error {}

/** What the tools reach; the route uses the real modules, the tests fakes. */
export interface Deps {
  store: Pick<typeof store, 'putContent' | 'statContent' | 'readContent' | 'listContent' | 'removeContent'>;
  windows: Pick<typeof windows, 'listWindows' | 'openWindow' | 'navigateWindow' | 'unfoldFlight' | 'openAppRef'>;
  channel: Pick<typeof channel, 'sendOpen' | 'lastActive'>;
}
const realDeps: Deps = { store, windows, channel };

// ---- input schemas (shown in tools/list, checked by check() below) ---------

const FLIGHT_SCHEMA = {
  type: 'object',
  description: 'Flight window options (mode "flight").',
  properties: {
    mode: { type: 'string', enum: ['free', 'edge'], description: '"free": a floating panel; "edge": a drawer on a screen edge.' },
    anchor: {
      type: 'object', description: 'Where its tab sits: a screen edge and the position along it (0..1).',
      properties: { edge: { type: 'string', enum: ['left', 'right', 'top', 'bottom'] }, pos: { type: 'number', minimum: 0, maximum: 1 } },
      required: ['edge', 'pos'],
    },
    size: { type: 'object', properties: { w: { type: 'integer', minimum: 120 }, h: { type: 'integer', minimum: 80 } }, required: ['w', 'h'] },
    folded: { type: 'boolean', description: 'Start folded into its edge tab.' },
  },
  additionalProperties: false,
};
const OPEN_PROPS = {
  mode: { type: 'string', enum: ['reuse', 'new', 'flight'], default: 'reuse', description: '"reuse": the Webviewer window used last (or activityId); "new": a new window; "flight": a new flight window.' },
  activityId: { type: 'string', description: 'reuse: this Webviewer window (from list_windows).' },
  title: { type: 'string', maxLength: 120, description: 'Window title for a new window.' },
  flight: FLIGHT_SCHEMA,
};

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  annotations: Record<string, boolean>;
  run(args: Args, d: Deps): Promise<unknown>;
}

const str = (v: unknown, name: string, max = 10_000): string => {
  if (typeof v !== 'string' || !v.trim()) throw new ToolError(`${name} must be a non-empty string`);
  if (v.length > max) throw new ToolError(`${name} is longer than ${max} characters`);
  return v;
};
const optStr = (v: unknown, name: string, max = 200) => (v === undefined ? undefined : str(v, name, max));

function flightOf(v: unknown): windows.FlightOptions {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ToolError('flight must be an object');
  const f = v as Record<string, unknown>;
  const out: windows.FlightOptions = {};
  for (const k of Object.keys(f)) if (!['mode', 'anchor', 'size', 'folded'].includes(k)) throw new ToolError(`flight.${k} is not an option`);
  if (f['mode'] !== undefined) {
    if (f['mode'] !== 'free' && f['mode'] !== 'edge') throw new ToolError('flight.mode must be "free" or "edge"');
    out.mode = f['mode'];
  }
  if (f['anchor'] !== undefined) {
    const a = f['anchor'] as Record<string, unknown> | null;
    if (!a || !['left', 'right', 'top', 'bottom'].includes(String(a['edge'])) || typeof a['pos'] !== 'number' || a['pos'] < 0 || a['pos'] > 1) {
      throw new ToolError('flight.anchor must be {edge: left|right|top|bottom, pos: 0..1}');
    }
    out.anchor = { edge: a['edge'] as 'left', pos: a['pos'] };
  }
  if (f['size'] !== undefined) {
    const s = f['size'] as Record<string, unknown> | null;
    if (!s || !Number.isInteger(s['w']) || !Number.isInteger(s['h']) || (s['w'] as number) < 120 || (s['h'] as number) < 80) {
      throw new ToolError('flight.size must be {w ≥ 120, h ≥ 80} (integers)');
    }
    out.size = { w: s['w'] as number, h: s['h'] as number };
  }
  if (f['folded'] !== undefined) {
    if (typeof f['folded'] !== 'boolean') throw new ToolError('flight.folded must be a boolean');
    out.folded = f['folded'];
  }
  return out;
}

const MODES = ['reuse', 'new', 'flight'] as const;
type Mode = typeof MODES[number];

/** `open` for every caller (open itself and set_content's `open`). */
async function openTarget(target: string, opts: Args, d: Deps) {
  const mode = (opts['mode'] ?? 'reuse') as Mode;
  if (!MODES.includes(mode)) throw new ToolError('mode must be "reuse", "new" or "flight"');
  const title = optStr(opts['title'], 'title', 120);
  const activityId = optStr(opts['activityId'], 'activityId');
  const flight = flightOf(opts['flight']);
  const c = classifyInput(target);
  if (!c) throw new ToolError(`not an address: ${target.slice(0, 120)} (a web address, file:///path, /path or an Aura app ref; the Webviewer does not search)`);
  if (c.kind === 'aura') {
    const r = await d.windows.openAppRef(c.ref);
    if (!r.opened) throw new ToolError(r.reason);
    return { target: c.ref.ref, kind: 'app', ...r, mode: 'app-window' };
  }
  const address = c.url;
  if (!/^(https?|file):/i.test(address)) throw new ToolError('only web addresses, cached files and Aura app refs open here');
  const path = pathFromAddress(address);
  if (path && !(await d.store.statContent(path))) throw new ToolError(`no cached file ${path} (set_content stores one)`);

  if (mode === 'new' || mode === 'flight') {
    try {
      const id = await d.windows.openWindow(address, { ...(title ? { title } : {}), ...(mode === 'flight' ? { flight } : {}) });
      return { activityId: id, mode, address, delivered: 'created' };
    } catch (err) {
      if (err instanceof windows.OsCallError && mode === 'flight' && err.status === 403) {
        throw new ToolError(`AuraOS refused the flight: ${err.message} (the Webviewer's manifest needs the system.overlay permission)`);
      }
      if (err instanceof windows.OsCallError && mode === 'flight' && err.status === 409) {
        throw new ToolError(`AuraOS refused the flight: ${err.message} (close a Webviewer flight or reuse one)`);
      }
      throw err;
    }
  }

  // reuse: the named window, else the one used last, else a new window.
  const wins = await d.windows.listWindows();
  let win = activityId ? wins.find((w) => w.activityId === activityId) : undefined;
  if (activityId && !win) throw new ToolError(`no Webviewer window ${activityId} (list_windows names them)`);
  if (!win) {
    // Used last: the page's own report (focus, navigation) or the OS's last transition, whichever is later.
    const score = (w: windows.WindowInfo) => Math.max(d.channel.lastActive(w.activityId), Date.parse(w.lastTransitionAt ?? '') || 0);
    win = wins.filter((w) => w.presentation === 'window').sort((a, b) => score(b) - score(a))[0];
  }
  if (!win) {
    const id = await d.windows.openWindow(address, title ? { title } : {});
    return { activityId: id, mode, address, delivered: 'created', note: 'no Webviewer window was open, so a new one was opened' };
  }
  let delivered: 'channel' | 'reload' = 'channel';
  if (!(await d.channel.sendOpen(win.activityId, address))) {
    await d.windows.navigateWindow(win.activityId, address, title);
    delivered = 'reload';
  }
  if (win.presentation === 'flight') await d.windows.unfoldFlight(win.activityId);
  return { activityId: win.activityId, mode, address, delivered };
}

export const TOOLS: Tool[] = [
  {
    name: 'open',
    title: 'Open in the Webviewer',
    description: 'Show a web address, a cached file (file:///path or /path) or an Aura app ref (com.aura.sentinel, io.lakner.compass-2, com.aura.terminal-6#a17). '
      + 'mode: "reuse" (default; the window used last, or activityId), "new" (a new window) or "flight" (a new floating flight). '
      + 'App refs always open as that app\'s own window; system apps are refused. Returns the window\'s activityId.',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string', description: 'Web address, file:///path or /path, or Aura app ref.' }, ...OPEN_PROPS },
      required: ['target'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: (a, d) => openTarget(str(a['target'], 'target', 4096), a, d),
  },
  {
    name: 'set_content',
    title: 'Cache content',
    description: 'Store content with its content type as a file in the Webviewer (text, or base64 with encoding "base64"; at most 10 MB) and return its file:/// address. '
      + 'text/markdown, application/json, application/yaml, application/xml, text/html and code types get special views, each with a RAW switch. '
      + 'Without a path it is stored under mcp/<id>.<ext>; the same path again replaces it. Pass `open` ({mode, activityId?, title?, flight?}) to show it right away.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The content: text, or base64 when encoding is "base64".' },
        contentType: { type: 'string', description: 'Media type, e.g. text/markdown, application/json, application/yaml, application/xml, text/html, text/plain, image/png.' },
        path: { type: 'string', description: 'Relative file path, e.g. notes/plan.md (letters, digits, space, ._- per segment).' },
        encoding: { type: 'string', enum: ['utf8', 'base64'], default: 'utf8' },
        open: { type: 'object', description: 'Open the file after storing it (same options as open).', properties: OPEN_PROPS, additionalProperties: false },
      },
      required: ['content', 'contentType'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(a, d) {
      if (a['encoding'] !== undefined && a['encoding'] !== 'utf8' && a['encoding'] !== 'base64') throw new ToolError('encoding must be "utf8" or "base64"');
      if (a['path'] !== undefined && typeof a['path'] !== 'string') throw new ToolError('path must be a string');
      const meta = await d.store.putContent({
        content: a['content'] as string, contentType: a['contentType'] as string,
        ...(a['path'] !== undefined ? { path: a['path'] as string } : {}),
        ...(a['encoding'] ? { encoding: a['encoding'] as 'utf8' | 'base64' } : {}),
      });
      const out: Record<string, unknown> = { path: meta.path, address: fileAddress(meta.path), contentType: meta.contentType, kind: meta.kind, size: meta.size };
      if (a['open'] !== undefined) {
        if (!a['open'] || typeof a['open'] !== 'object') throw new ToolError('open must be an object');
        out['opened'] = await openTarget(fileAddress(meta.path), a['open'] as Args, d);
      }
      return out;
    },
  },
  {
    name: 'get_content',
    title: 'Read cached content',
    description: 'Read a cached file: text for text types, base64 otherwise.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Path or file:/// address.' } }, required: ['path'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(a, d) {
      const raw = str(a['path'], 'path', 400);
      const { meta, bytes } = await d.store.readContent(pathFromAddress(raw) ?? raw);
      const text = meta.kind !== 'image' && meta.kind !== 'other';
      return { ...meta, address: fileAddress(meta.path), encoding: text ? 'utf8' : 'base64', content: bytes.toString(text ? 'utf8' : 'base64') };
    },
  },
  {
    name: 'list_content',
    title: 'List cached content',
    description: 'The cached files (newest first), optionally under a directory prefix.',
    inputSchema: { type: 'object', properties: { prefix: { type: 'string', description: 'Directory, e.g. notes.' } }, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(a, d) {
      const files = await d.store.listContent(optStr(a['prefix'], 'prefix') ?? '');
      return { files: files.map((f) => ({ ...f, address: fileAddress(f.path) })) };
    },
  },
  {
    name: 'remove_content',
    title: 'Remove cached content',
    description: 'Delete a cached file. A window showing it keeps its view until it reloads.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Path or file:/// address.' } }, required: ['path'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(a, d) {
      const raw = str(a['path'], 'path', 400);
      const p = pathFromAddress(raw) ?? raw;
      return { path: p, removed: await d.store.removeContent(p) };
    },
  },
  {
    name: 'list_windows',
    title: 'List Webviewer windows',
    description: 'The Webviewer\'s open windows and flights with their activityId and current address, for open with mode "reuse".',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(_a, d) {
      const wins = await d.windows.listWindows();
      return { windows: wins.map((w) => ({ ...w, lastUsed: d.channel.lastActive(w.activityId) || undefined })) };
    },
  },
];

// ---- JSON-RPC -------------------------------------------------------------

const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id: JsonRpcId, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

function toolResult(value: unknown, isError = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const res: Record<string, unknown> = { content: [{ type: 'text', text }], isError };
  if (!isError && value && typeof value === 'object' && !Array.isArray(value)) res['structuredContent'] = value;
  return res;
}

export async function handleMessage(msg: JsonRpcMessage, d: Deps = realDeps): Promise<object | null> {
  if (typeof msg !== 'object' || msg === null || msg.jsonrpc !== '2.0') return rpcError(null, -32600, 'invalid JSON-RPC 2.0 message');
  if (msg.id === undefined || typeof msg.method !== 'string') return null;
  const id = msg.id as JsonRpcId;
  const params = msg.params ?? {};
  switch (msg.method) {
    case 'initialize': {
      const v = params['protocolVersion'];
      return rpcResult(id, {
        protocolVersion: typeof v === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(v) ? v : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) });
    case 'tools/call': {
      const name = params['name'];
      const tool = typeof name === 'string' ? TOOLS.find((t) => t.name === name) : undefined;
      if (!tool) return rpcError(id, -32602, `unknown tool ${String(name)}`);
      const args = (params['arguments'] ?? {}) as Args;
      if (typeof args !== 'object' || Array.isArray(args)) return rpcResult(id, toolResult('INVALID: arguments must be an object', true));
      const unknown = Object.keys(args).filter((k) => !(k in tool.inputSchema.properties));
      if (unknown.length) return rpcResult(id, toolResult(`INVALID: unknown argument ${unknown.join(', ')}`, true));
      const missing = (tool.inputSchema.required ?? []).filter((k) => args[k] === undefined);
      if (missing.length) return rpcResult(id, toolResult(`INVALID: missing ${missing.join(', ')}`, true));
      try {
        return rpcResult(id, toolResult(await tool.run(args, d)));
      } catch (err) {
        if (err instanceof ToolError) return rpcResult(id, toolResult(err.message, true));
        if (err instanceof store.ContentError) return rpcResult(id, toolResult(`${err.code}: ${err.message}`, true));
        if (err instanceof windows.OsCallError) return rpcResult(id, toolResult(`AuraOS refused (${err.status} ${err.code}): ${err.message}${err.hint ? ` (${err.hint})` : ''}`, true));
        console.error('[webviewer] MCP tool failed', err);
        return rpcResult(id, toolResult('internal error', true));
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${msg.method}`);
  }
}

/** set_content carries up to 10 MB (base64 a third more), so the body cap is above that. */
const MAX_BODY = 16 * 1024 * 1024;

export async function handleMcp(request: Request, d: Deps = realDeps): Promise<Response> {
  if (request.method.toUpperCase() !== 'POST') {
    return new Response(JSON.stringify(rpcError(null, -32000, 'use POST (this server offers no SSE stream)')), { status: 405, headers: { allow: 'POST', 'content-type': 'application/json' } });
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY) return json(rpcError(null, -32600, 'request too large'), 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(rpcError(null, -32700, 'parse error'), 400);
  }
  if (Array.isArray(body)) {
    if (!body.length) return json(rpcError(null, -32600, 'empty batch'), 400);
    const replies = (await Promise.all(body.map((m) => handleMessage(m as JsonRpcMessage, d)))).filter((r) => r !== null);
    return replies.length ? json(replies) : new Response(null, { status: 202 });
  }
  const reply = await handleMessage(body as JsonRpcMessage, d);
  return reply ? json(reply) : new Response(null, { status: 202 });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
