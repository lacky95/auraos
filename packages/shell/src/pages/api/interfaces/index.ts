import type { APIRoute } from 'astro';
import { getAppManager, ProvidedInterfaceSchema, safeParse3 } from '@aura/core';
import { holdsInterfaceGrant } from '../../../lib/access/interfaceGrants.ts';
import { jsonResponse, errorResponse } from '../../../lib/appResponse.js';
import { actingInstance } from '../../../lib/access/identify.js';
import { countContractSignal } from '../../../lib/access/contractSignals.ts';

/**
 * Interface discovery + runtime registration.
 *
 *   GET  /api/interfaces                    → { interfaces, consumers }
 *        ?kind= &appId= &name=              filters (ANDed)
 *        ?live=1                            only entries a running instance serves
 *        ?consumers=0                       skip the resolution report
 *   POST /api/interfaces                    register an interface this instance
 *        { name, kind, address, version?, description?, schema?, permission?, access? }
 *        serves at runtime. `access: grant` (http/mcp only, D113 Q2(b)): other
 *        apps reach it only with an owner-approved interface grant. Never less
 *        strict than what the app declares (409 interface-access-downgrade); an
 *        app holding an interface grant registers `grant` by default and is
 *        refused `open` (403 interface-access-grant-required); `delegation` is
 *        manifest-only (400).
 *
 * Reads are open to every app: the response contains only what apps themselves
 * declared, plus a proxy path any caller could already construct. Writes are
 * scoped to the verified calling instance (routeManifest.ts).
 */
export const GET: APIRoute = ({ url, locals }) => {
  const mgr = getAppManager();
  const q = url.searchParams;
  // D48: an app looking up an interface by name declares it in consumes[] (report only; `"*"` declares every one).
  // Discovery itself is open to every verified app: consumes[] never gates it.
  const caller = locals.access ? actingInstance(locals.access.principal) : null;
  const wanted = q.get('name');
  if (caller && wanted) {
    const m = mgr.getManifest(caller.appId);
    const own = m?.provides.some((p) => p.name === wanted) ?? false;
    if (m && !own && !m.consumes.some((c) => c === '*' || c.name === wanted)) countContractSignal('interface-undeclared', caller.appId);
  }

  const filter = {
    ...(q.get('kind')  ? { kind:  q.get('kind') as never } : {}),
    ...(q.get('appId') ? { appId: q.get('appId')! }        : {}),
    ...(q.get('name')  ? { name:  q.get('name')! }         : {}),
    ...(q.get('live') === '1' ? { live: true } : {}),
  };

  const interfaces = mgr.listInterfaces(filter);
  // The consumer report is the expensive half and the panel is its only real
  // consumer, so it can be turned off.
  const consumers = q.get('consumers') === '0' ? [] : mgr.interfaces.consumers();
  return jsonResponse({ interfaces, consumers });
};

export const POST: APIRoute = async ({ request, locals }) => {
  const mgr = getAppManager();

  // The verified caller (routeManifest.ts: only an app instance, in every mode).
  const instance = locals.access ? actingInstance(locals.access.principal) : null;
  if (!instance) {
    return errorResponse('Could not identify the calling instance: send Authorization: Bearer $AURA_INSTANCE_TOKEN, or call through the App Host gateway.', 401);
  }

  const body = await request.json().catch(() => null) as unknown;
  if (!body || typeof body !== 'object') {
    return errorResponse('body must be { name, kind, address, version?, description?, schema?, permission? }', 400);
  }

  // Validated at the boundary, not in core: the registry stays transport-
  // agnostic, and this is the same split the rest of the shell uses.
  const parsed = safeParse3(ProvidedInterfaceSchema, body);
  if (!parsed.success) {
    const first = parsed.issues[0];
    return errorResponse(`invalid interface: ${first?.path.join('.') || 'body'} — ${first?.message ?? 'invalid'}`, 400);
  }

  // `delegation` attests how the app's code handles onward calls: a manifest declaration only, never opened at runtime.
  if (parsed.data.delegation !== undefined) {
    return errorResponse(400, { error: 'delegation-runtime-refused', message: 'delegation is declared in the manifest only; register the interface with access: grant' });
  }
  // D113 rule for aggregators (owner 2026-12-02 SMG): an app that holds an interface grant registers its runtime
  // interfaces as `access: grant` (it may expose granted tools); an explicit `open` from it is refused. Unreadable: the same.
  let iface = parsed.data;
  if (iface.access !== 'grant' && await holdsInterfaceGrant(instance.appId)) {
    if (iface.access === 'open') {
      return errorResponse(403, {
        error: 'interface-access-grant-required',
        message: `${instance.appId} holds an interface grant, so the interfaces it opens at runtime are access: grant`,
        hint: 'Register it without access (it defaults to grant) or with access: grant.',
      });
    }
    iface = { ...iface, access: 'grant' };
  }

  const result = mgr.registerInterface(instance.instanceId, iface);
  if (!result.ok) {
    return result.code ? errorResponse(result.status, { error: result.code, message: result.error }) : errorResponse(result.error, result.status);
  }

  const view = mgr.listInterfaces({ appId: instance.appId, name: iface.name })[0];
  return jsonResponse({ ok: true, interface: view }, 201);
};