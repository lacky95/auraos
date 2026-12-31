/**
 * `/api/os/system-name` (D164): the readable name of this Aura, for the owner (`aura system name`).
 *
 *   GET                     { name, systemId }     name: null when it was released
 *   POST                    a new random name
 *   PUT { name }            this name, made of the Aura word lists
 *   DELETE                  release it: the system has no name until one is picked
 *
 * The name is a label; who may change it is the route's rule (owner). Every change is audited.
 */
import * as core from '@aura/core';
import type { ResolvedPrincipal } from './access/identify.js';

export interface SystemNameDeps {
  resolve(request: Request): Promise<ResolvedPrincipal>;
  get(): string | null;
  pick(): string;
  set(name: unknown): boolean;
  release(): void;
  systemId(): string;
  audit(entry: core.AuditInput): Promise<unknown>;
}

const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

export async function systemNameRequest(request: Request, deps: SystemNameDeps): Promise<Response> {
  // Astro answers HEAD with the GET handler: only an explicit POST, PUT or DELETE changes anything.
  if (request.method === 'GET' || request.method === 'HEAD') return reply({ name: deps.get(), systemId: deps.systemId() });
  if (!['POST', 'PUT', 'DELETE'].includes(request.method)) return reply({ error: 'method-not-allowed' }, 405);
  const { principal: p } = await deps.resolve(request);
  const previous = deps.get();
  if (request.method === 'PUT') {
    let name: unknown;
    try { name = (JSON.parse(await request.text()) as { name?: unknown } | null)?.name; } catch { return reply({ error: 'invalid-json', message: 'Send { "name": "<adjective>-<noun>" }.' }, 400); }
    if (!deps.set(name)) {
      return reply({ error: 'invalid-system-name', message: 'A system name is one adjective and one noun from the Aura word lists, like lunar-rover.' }, 400);
    }
  } else if (request.method === 'DELETE') deps.release();
  else deps.pick();
  const name = deps.get();
  try {
    await deps.audit({
      by: p.kind === 'user' ? core.userAttribution(p) : p.kind === 'operator' ? core.operatorAttribution() : { kind: 'system' },
      action: 'system.name-changed', target: `system:${deps.systemId()}`,
      detail: { previous, name, ...(p.kind === 'instance' ? { through: p.appId } : p.kind === 'user' && p.through ? { through: p.through.appId } : {}) },
    });
  } catch { /* the audit trail must not fail the change */ }
  return reply({ name, systemId: deps.systemId() });
}

export async function liveSystemNameDeps(): Promise<SystemNameDeps> {
  const { resolveCaller } = await import('./auth.js');
  return {
    resolve: (request) => resolveCaller(request),
    get: () => core.systemName(), pick: () => core.pickSystemName(), set: (n) => core.setSystemName(n), release: () => core.releaseSystemName(),
    systemId: () => core.localSystemId(),
    audit: (entry) => core.getAuthServices().audit.record(entry),
  };
}
