import type { APIRoute } from 'astro';
import * as core from '@aura/core';
import { errorResponse, jsonResponse } from '../../../lib/appResponse.js';
import { readJson } from '../../../lib/notificationCaller.js';
import { auditOwner, grantLevel, ownerAction } from '../../../lib/approvals/admin.ts';
import { ownerUiApp } from '../../../../server/gateway-identity.mjs';
import { liveAppView } from '../../../../server/app-view.mjs';
import { interfaceGrantFacts, liveInterfaceGrantDeps } from '../../../lib/access/interfaceGrants.ts';
import { deleteContextKeyGrant, getContextKeyGrants, postContextKeyGrant } from '../../../lib/contextGrants.ts';

/**
 * The owner's grants of privileged permissions (core auth `GrantStore`).
 * Who may call (D50, lib/approvals/admin.ts): the owner in the desktop and the
 * host operator directly; Settings reads directly and asks the owner's
 * approval for a change; the CLI in the System Terminal asks for every call
 * (202 needs-approval, then the same request with `X-Aura-Approval`). A grant
 * needs the password (`fresh`), a revoke or a read one click.
 *
 *   GET    → { privileged, grants: GrantRecord[], apps: [{appId, name, scope,
 *             requested: [...], granted: [...], effective: [...], asOwner?: [...]}] }
 *            `asOwner`: what a trusted system UI declares but needs no grant
 *            for, because the owner acts through it (D45: Settings writes
 *            `os` KV topics as the owner). Never in `requested`.
 *   POST   {subjectKind:'app'|'apiKey'|'user', subjectId, permission} → grant
 *            (a `user` subject, I.2: a member's app.use:<installationId> or
 *            app.jump:<installationId> only; `aura admin user grant` on the host)
 *            (app grants are pinned to the app's current install scope and to its
 *            installation, repaired when missing: a new app under the same id
 *            inherits nothing, S1)
 *            `notifications.read` (phase 5) also needs `readScope`:
 *            "all" | "app:<id>,sender:<key>" | {apps:[…]} | {senders:[…]},
 *            plus `includeSecret` (default false). Re-granting replaces the scope.
 *   DELETE {subjectKind, subjectId, permission} (body or query) → revoke
 *
 * App access (D104, `apps.view` and `apps.embed`): POST and DELETE also take
 * `target` (the target app id); a grant needs it, a revoke without it drops
 * every target. Granting it is one click (owner decision; D102 class
 * deferrable). GET lists them in `appAccess` with whether each still counts
 * (both installations; for embed also the target's opt-in). Settings →
 * Apps → Access lists and revokes them from there.
 *
 * Takes effect on the very next request (no restart); emits
 * `permissions:changed`; the record and the audit name the owner (or the
 * operator) who decided, and the requester of an approved request.
 * Grantable: notifications.locked, notifications.popup, notifications.read,
 * notifications.systemModal (phase 6; revoking it releases that sender's modals),
 * context.read:<KEY> (Phase 5 stream C: a system Context key reaches the app),
 * home.inherit.sidecar:<template> (B12b: a root installation's inheritHome
 * sidecar gets the app's home; still verified non-root and unable to escalate).
 * An app must also REQUEST the permission in its manifest for the grant to count
 * (a Context key: declare it in `context[]`; a home sidecar: an `inheritHome`
 * template of that name in `services[]`).
 *
 * D112 interface grants (`interface.use:<provider>/<interface>`, an app's, for
 * one user, with approved tools and an expiry):
 *   GET    also → { interfaceGrants: InterfaceGrantRow[] }: every record,
 *            expired ones included, with the kernel's verdict (`status`, core
 *            `interfaceGrantState`: active, suspended, expired, undeclared, …)
 *            and the effective tools. Display only: the proxy judges every call.
 *   POST   refuses them (400): an app or `aura grant iface` asks, and the owner
 *            approves in the dialog with tools and expiry (one creation path).
 *   DELETE {subjectId, permission, userId?, tools?} revokes it (every user's
 *            record of it without `userId`); with `tools`, only those tools
 *            (narrowing: the rest of the grant stays, with its expiry; the
 *            last tool revokes it). A revoke or narrowing ends open delegated
 *            connections (`permissions:changed`). Adding tools or extending
 *            the expiry is a new request and approval, never here.
 * D120: `context.key:<KEY|PREFIX_*>` (a Context key grant for one installation
 * and one user, `userId`, no declaration needed; a wildcard with an explicit
 * `mode` existing|future) and `GET ?view=context` go to lib/contextGrants.ts.
 */
/** B12b: the app's `services[]` templates that inherit its home. */
function homeSidecarTemplates(m: { services?: Array<{ name: string; inheritHome?: boolean }> }): string[] {
  return (m.services ?? []).filter((x) => x.inheritHome === true).map((x) => x.name);
}

function fail(err: unknown): Response {
  const status = (err as { status?: unknown }).status;
  const message = err instanceof Error ? err.message : String(err);
  return jsonResponse({ error: message }, typeof status === 'number' ? status : 500);
}

async function subjectArgs(request: Request, url: URL): Promise<{ kind: string; id: string; permission: string; src: Record<string, unknown> } | Response> {
  let src: Record<string, unknown> = Object.fromEntries(url.searchParams.entries());
  if (request.method !== 'GET' && (request.headers.get('content-type') ?? '').includes('json')) {
    const body = await readJson(request);
    if (body instanceof Response) return body;
    src = { ...src, ...body };
  }
  const kind = String(src['subjectKind'] ?? 'app');
  const id = String(src['subjectId'] ?? src['appId'] ?? '');
  // Phase 6 rename: the deprecated name maps to the current one (GrantStore does the same).
  const permission = core.canonicalPermission(String(src['permission'] ?? ''));
  if (!id || !permission) return jsonResponse({ error: 'subjectId (or appId) and permission are required' }, 400);
  return { kind, id, permission, src };
}

/**
 * D45: the system copy of a trusted UI whose entry covers `kv` (Settings)
 * writes `os` topics as the owner, so the `system.kv.os.<topic>.write` it
 * declares is not waiting for a grant.
 */
export function asOwnerPermissions(appId: string, scope: string | null, declared: readonly string[]): string[] {
  if (scope !== 'system' || !ownerUiApp(appId)?.groups.includes('kv')) return [];
  return declared.filter((x) => core.KV_OS_WRITE_PERMISSION_RE.test(x));
}

/** A Settings / CLI row of one interface grant (GET `interfaceGrants`). */
export interface InterfaceGrantRow {
  appId: string;
  appName: string | null;
  provider: string;
  providerName: string | null;
  interface: string;
  permission: string;
  /** The user the grant is for. */
  userId: string;
  /** What the owner approved, and what counts now (`status` active only: approved minus `delegation.never`). */
  tools: string[];
  effectiveTools: string[];
  /** The kernel's verdict; `unavailable` when its facts can't be read. */
  status: core.InterfaceGrantState | 'unavailable';
  expiresAt: number | null;
  grantedAt: number;
  grantedBy: unknown;
  approval?: string;
  firstUsedAt?: number;
  lastUsedAt?: number;
}

/** What `interfaceGrantRows` reads (display only). */
export interface InterfaceGrantRowDeps {
  /** An app's manifest, for its display name. */
  manifest(appId: string): { name?: string } | null;
  /** The kernel's facts for one grant (lib/access/interfaceGrants.ts `interfaceGrantFacts`); null: unreadable. */
  facts(consumer: string, provider: string, name: string): Promise<core.InterfaceGrantFacts | null>;
}

/**
 * D112: the owner's view of the interface grants, with the kernel's own
 * verdict (core `interfaceGrantState`) on the same facts the gate reads
 * (`interfaceGrantFacts`). It decides nothing: the proxy gate and the
 * onward-call resolver (lib/access/interfaceGrants.ts) judge every request
 * on their own.
 */
export async function interfaceGrantRows(records: readonly core.GrantRecord[], deps: InterfaceGrantRowDeps): Promise<InterfaceGrantRow[]> {
  const rows: InterfaceGrantRow[] = [];
  for (const rec of records) {
    const ref = core.parseInterfaceUsePermission(rec.permission);
    if (!ref || rec.subject.kind !== 'app' || rec.scope?.kind !== 'user') continue;
    const facts = await deps.facts(rec.subject.id, ref.provider, ref.name).catch(() => null);
    const verdict = facts ? core.interfaceGrantState(rec, facts) : { state: 'unavailable' as const, tools: [] };
    rows.push({
      appId: rec.subject.id, appName: deps.manifest(rec.subject.id)?.name ?? null,
      provider: ref.provider, providerName: deps.manifest(ref.provider)?.name ?? null, interface: ref.name,
      permission: rec.permission, userId: rec.scope.id,
      tools: [...(rec.tools ?? [])], effectiveTools: verdict.tools, status: verdict.state,
      expiresAt: rec.expiresAt ?? null, grantedAt: rec.grantedAt, grantedBy: rec.grantedBy,
      ...(rec.approval ? { approval: rec.approval } : {}),
      ...(rec.firstUsedAt !== undefined ? { firstUsedAt: rec.firstUsedAt } : {}),
      ...(rec.lastUsedAt !== undefined ? { lastUsedAt: rec.lastUsedAt } : {}),
    });
  }
  return rows.sort((a, b) => a.appId.localeCompare(b.appId) || a.permission.localeCompare(b.permission) || a.userId.localeCompare(b.userId));
}

/**
 * D112 narrowing: the tools left after removing `remove` from `current`, or
 * an error. Only tools the grant has can be removed; nothing is ever added.
 * `[]` means the last tool goes, so the grant is revoked.
 */
export function narrowedTools(current: readonly string[], remove: readonly string[]): string[] | { error: string } {
  if (remove.length === 0) return { error: 'tools: name at least one tool to remove' };
  const unknown = remove.filter((t) => !current.includes(t));
  if (unknown.length) return { error: `not in this grant: ${unknown.join(', ')} (narrowing only removes tools; adding needs a new request and approval)` };
  return current.filter((t) => !remove.includes(t));
}

/** The user of a user-scoped grant, else null. */
const scopeUser = (scope: core.GrantScope | undefined): string | null => (scope?.kind === 'user' ? scope.id : null);

/** `tools` of a DELETE: an array, or a comma-separated string (query). Undefined when absent. */
function toolList(v: unknown): string[] | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const list = Array.isArray(v) ? v : String(v).split(',');
  return [...new Set(list.map((t) => String(t).trim()).filter(Boolean))];
}

function liveRowDeps(): InterfaceGrantRowDeps {
  const mgr = core.getAppManager();
  const kernel = liveInterfaceGrantDeps();
  return {
    manifest: (appId) => mgr.registry.getById(appId) ?? null,
    facts: (consumer, provider, name) => interfaceGrantFacts(consumer, provider, name, kernel),
  };
}

export const GET: APIRoute = async (ctx) => {
  if (ctx.url.searchParams.get('view') === 'context') return getContextKeyGrants(ctx);
  const actor = await ownerAction(ctx, { action: 'admin.read', payload: { view: 'grants' }, level: 'session', title: 'Show the permission grants' });
  if (actor instanceof Response) return actor;
  const { grants, authorizer } = core.getAuthServices();
  const all = await grants.listAll();
  const mgr = core.getAppManager();
  const apps = [];
  for (const m of mgr.registry.getAll()) {
    // Deprecated names in permissions[] count as their current name (desktopModal → systemModal).
    const declared = [...new Set([
      ...(m.permissions ?? []).map((x: string) => core.canonicalPermission(x)).filter((x: string) => core.isPrivilegedPermission(x)),
      // Stream C: each declared Context key is requested as context.read:<KEY>.
      ...(m.context ?? []).map((k: string) => core.contextReadPermission(k)),
      // B12b: each inheritHome template as home.inherit.sidecar:<name> (it counts for a root installation only).
      ...homeSidecarTemplates(m).map((n) => core.homeInheritSidecarPermission(n)),
    ])];
    const scope = mgr.registry.getScopeId(m.id) ?? null;
    const asOwner = asOwnerPermissions(m.id, scope, declared);
    const requested = declared.filter((x) => !asOwner.includes(x));
    const mine = all.filter((g) => g.subject.kind === 'app' && g.subject.id === m.id);
    const granted = mine.map((g) => g.permission);
    const readRec = mine.find((g) => g.permission === 'notifications.read');
    if (requested.length === 0 && asOwner.length === 0 && granted.length === 0 && !(m.permissions ?? []).includes('system.notifications')) continue;
    const probe = { kind: 'instance', appId: m.id, instanceId: `${m.id}-probe`, verification: 'verified' } as const;
    const effective: string[] = [];
    for (const perm of core.PRIVILEGED_PERMISSIONS) {
      if ((await authorizer.authorize(probe, perm)).allow) effective.push(perm);
    }
    apps.push({
      appId: m.id, name: m.name, scope,
      sends: (m.permissions ?? []).includes('system.notifications'),
      requested, granted, effective,
      ...(asOwner.length ? { asOwner } : {}),
      // Phase 5: what a notifications.read grant covers ("all", "app:x,sender:y", "+secret").
      ...(readRec?.read ? { read: { ...readRec.read, label: core.GrantStore.describeRead(readRec) } } : {}),
    });
  }
  apps.sort((a, b) => a.appId.localeCompare(b.appId));
  const view = await liveAppView();
  const appAccess = [];
  for (const g of all) {
    if (g.subject.kind !== 'app' || g.scope?.kind !== 'app') continue;
    const counts = core.appAccessCounts(g, await view.binding(g.subject.id), (await view.binding(g.scope.id)).installationId);
    // A grant that still counts but whose target no longer takes this level (embed: no opt-in) does nothing.
    const refused = counts ? view.targetRefusal(g.subject.id, g.scope.id, { permission: g.permission }) : null;
    appAccess.push({
      consumer: g.subject.id, permission: g.permission, target: g.scope.id, grantedAt: g.grantedAt,
      state: !counts ? 'stale' : refused ? 'refused' : 'active',
      ...(refused ? { refusal: refused.details.refusal, hint: refused.hint } : {}),
    });
  }
  const enabled = await liveInterfaceGrantDeps().enabled();
  const interfaceGrants = await interfaceGrantRows(await grants.listAll({ includeExpired: true }), liveRowDeps());
  return jsonResponse({ privileged: core.PRIVILEGED_PERMISSIONS, grants: all, apps, appAccess, interfaceGrants, interfaceGrantsEnabled: enabled });
};

export const POST: APIRoute = async (ctx) => {
  const { request, url } = ctx;
  const a = await subjectArgs(request, url);
  if (a instanceof Response) return a;
  if (core.parseInterfaceUsePermission(a.permission)) {
    return jsonResponse({
      error: 'interface-grant-requested',
      message: 'An interface grant is requested by the app (osClient.interfaces.request) or with `aura grant iface <app> <provider>/<interface>`, '
        + 'and approved in the AuraOS dialog with its tools and expiry.',
    }, 400);
  }
  if (a.permission.startsWith(core.CONTEXT_KEY_GRANT_PREFIX)) {
    // D120: refused before any approval is asked: a bare *, a malformed selector, another subject.
    if (!core.CONTEXT_KEY_GRANT_PERMISSION_RE.test(a.permission)) {
      return errorResponse(400, { error: 'invalid-selector', message: 'context.key:<KEY|PREFIX_*|*>: an exact key, a prefix of 2+ characters ending in _ plus *, or * for all' });
    }
    if (a.kind !== 'app') return errorResponse(400, { error: 'invalid-subject', message: 'A Context key grant is an app installation\'s.' });
    return postContextKeyGrant(ctx, a);
  }
  const { grants, apiKeys } = core.getAuthServices();
  const warnings: string[] = [];
  let appScope: string | undefined;
  let installationId: string | undefined;
  if (a.kind === 'app') {
    const mgr = core.getAppManager();
    const m = mgr.registry.getById(a.id);
    if (!m) return jsonResponse({ error: `unknown app ${a.id}` }, 404);
    appScope = mgr.registry.getScopeId(a.id);
    // S1: the grant is given to this installation of the app only.
    try {
      const ensured = await mgr.ensureInstallation(a.id);
      if (!ensured.installation) return jsonResponse({ error: ensured.error }, 409);
      installationId = ensured.installation.installationId;
    } catch (err) {
      return jsonResponse({ error: `${a.id}: its installation record can't be read (${(err as Error).message})` }, 503);
    }
    if (core.CONTEXT_READ_PERMISSION_RE.test(a.permission)) {
      // Stream C: a Context key counts only while the app declares it in context[].
      const key = a.permission.slice('context.read:'.length);
      if (!(m.context ?? []).includes(key)) warnings.push(`${a.id} does not declare '${key}' in its manifest context[] — the grant has no effect until it does`);
    } else if (core.HOME_INHERIT_SIDECAR_PERMISSION_RE.test(a.permission)) {
      // B12b: a home sidecar grant counts only for an inheritHome template of that name.
      const name = a.permission.slice('home.inherit.sidecar:'.length);
      if (!homeSidecarTemplates(m).includes(name)) warnings.push(`${a.id} has no inheritHome template '${name}' in its manifest services[] — the grant has no effect until it does`);
    } else if (!(m.permissions ?? []).some((x: string) => core.canonicalPermission(x) === a.permission)) {
      warnings.push(`${a.id} does not request '${a.permission}' in its manifest — the grant has no effect until it does`);
    }
  } else if (a.kind === 'apiKey') {
    const k = await apiKeys.get(a.id);
    if (!k) return jsonResponse({ error: `unknown API key ${a.id}` }, 404);
    if (k.revokedAt) return jsonResponse({ error: `API key ${a.id} is revoked` }, 409);
  } else if (a.kind === 'user') {
    // I.2 (C7): a member's app.use / app.jump; the owner holds every app already.
    const u = await core.getAuthServices().users.getUser(a.id);
    if (!u) return jsonResponse({ error: `unknown user ${a.id}` }, 404);
    if (u.role === 'owner') return jsonResponse({ error: 'the owner holds every app already; grants are for members' }, 409);
  }
  if (core.isAppAccessPermission(a.permission) || a.src['target'] !== undefined) return grantAppAccess(ctx, a);
  const readArg = a.src['readScope'] ?? (a.permission === 'notifications.read' ? a.src['scope'] : undefined);
  const read = a.permission === 'notifications.read' && readArg !== undefined
    ? { scope: readArg, includeSecret: a.src['includeSecret'] === true || a.src['includeSecret'] === 'true' }
    : undefined;
  const actor = await ownerAction(ctx, {
    action: 'admin.grant', level: grantLevel(a.permission),
    payload: { subjectKind: a.kind, subjectId: a.id, permission: a.permission, ...(installationId ? { installationId } : {}), ...(read ? { read } : {}) },
    title: `Grant ${a.id} ${a.permission}`,
    details: [
      `${a.kind === 'apiKey' ? 'API key' : 'App'}: ${a.id}${appScope ? ` (${appScope} scope)` : ''}`,
      ...(installationId ? [`For this installation of it only (${installationId}): an app installed later under the same id must be granted again.`] : []),
      ...(read ? [`Reads: ${typeof read.scope === 'string' ? read.scope : JSON.stringify(read.scope)}${read.includeSecret ? ', secret items included' : ''}`] : []),
      ...warnings,
    ],
  });
  if (actor instanceof Response) return actor;
  try {
    const r = await grants.grant({ kind: a.kind as 'app' | 'apiKey' | 'user', id: a.id }, a.permission, {
      by: actor.by, appScope, ...(installationId ? { installationId } : {}), ...(read ? { read } : {}),
    });
    await auditOwner(actor, 'grant', { target: `${a.kind}:${a.id}`, detail: { permission: a.permission, appScope: appScope ?? null, installationId: installationId ?? null, changed: r.changed, ...(r.record.read ? { read: core.GrantStore.describeRead(r.record) } : {}) } });
    return jsonResponse({ ok: true, ...r, warnings });
  } catch (err) {
    return fail(err);
  }
};

export const DELETE: APIRoute = async (ctx) => {
  const a = await subjectArgs(ctx.request, ctx.url);
  if (a instanceof Response) return a;
  if (core.isAppAccessPermission(a.permission)) return revokeAppAccess(ctx, a);
  if (core.parseInterfaceUsePermission(a.permission)) return revokeInterfaceGrant(ctx, a);
  if (core.CONTEXT_KEY_GRANT_PERMISSION_RE.test(a.permission)) {
    if (a.kind !== 'app') return errorResponse(400, { error: 'invalid-subject', message: 'A Context key grant is an app installation\'s.' });
    return deleteContextKeyGrant(ctx, a);
  }
  const actor = await ownerAction(ctx, {
    action: 'admin.revoke', level: 'session',
    payload: { subjectKind: a.kind, subjectId: a.id, permission: a.permission },
    title: `Revoke ${a.permission} from ${a.id}`,
  });
  if (actor instanceof Response) return actor;
  try {
    const removed = await core.getAuthServices().grants.revoke({ kind: a.kind as 'app' | 'apiKey' | 'user', id: a.id }, a.permission);
    await auditOwner(actor, 'revoke', { target: `${a.kind}:${a.id}`, detail: { permission: a.permission, changed: !!removed } });
    return jsonResponse({ ok: true, changed: !!removed, removed });
  } catch (err) {
    return fail(err);
  }
};

type SubjectArgs = { kind: string; id: string; permission: string; src: Record<string, unknown> };
type RouteCtx = Parameters<APIRoute>[0];

const refuse = (e: core.AppAccessError) => jsonResponse(core.appAccessErrorBody(e), e.status);

/** POST {subjectId, permission:'apps.view'|'apps.embed', target}: the owner grants one app that access to one target (D104). */
async function grantAppAccess(ctx: RouteCtx, a: SubjectArgs): Promise<Response> {
  const target = typeof a.src['target'] === 'string' ? a.src['target'] : '';
  const mgr = core.getAppManager();
  const consumerName = mgr.registry.getById(a.id)?.name ?? a.id;
  const base = { consumer: a.id, consumerName, permission: a.permission, ...(target ? { target } : {}) };
  if (!core.isAppAccessPermission(a.permission)) {
    if ((core.RESERVED_APP_ACCESS_PERMISSIONS as readonly string[]).includes(a.permission)) return refuse(core.appAccessError('level-not-available', base));
    return jsonResponse({ error: 'invalid-request', message: `--target applies to app access (${core.APP_ACCESS_PERMISSIONS.join(', ')}) only, not '${a.permission}'.` }, 400);
  }
  if (a.kind !== 'app') return jsonResponse({ error: 'invalid-request', message: `${a.permission} is granted to an app.` }, 400);
  if (!mgr.registry.getById(a.id)) return jsonResponse({ error: 'not-found', message: `No app ${a.id} is installed.` }, 404);
  if (!target) {
    return jsonResponse({ error: 'invalid-request', message: `${a.permission} is granted for one target app.`, hint: `aura grant perms ${a.id} ${a.permission} --target <app id>`, permission: a.permission }, 400);
  }
  const view = await liveAppView();
  const blocked = view.targetRefusal(a.id, target, { consumerName, permission: a.permission });
  if (blocked) return refuse(blocked);
  const embed = a.permission === core.APP_EMBED_PERMISSION;
  const warnings = view.declares(a.id, a.permission as 'apps.view' | 'apps.embed') ? [] : [core.appAccessError('not-declared', base).hint!];
  const consumer = await view.binding(a.id);
  const targetInstallation = (await view.binding(target)).installationId;
  if (!consumer.installationId || !targetInstallation) {
    return jsonResponse({ error: 'conflict', message: `${!consumer.installationId ? a.id : target} has no installation record yet; start it once, then grant again.` }, 409);
  }
  const actor = await ownerAction(ctx, {
    action: 'admin.grant', level: 'session',
    payload: { subjectKind: 'app', subjectId: a.id, permission: a.permission, target, consumerInstallation: consumer.installationId, targetInstallation },
    title: embed
      ? `Let ${consumerName} show ${mgr.registry.getById(target)?.name ?? target} inside it`
      : `Let ${consumerName} read ${mgr.registry.getById(target)?.name ?? target}`,
    details: embed ? [
      `Shows: ${target}, framed inside ${a.id}'s window; you use it there as in its own window, signed in as you.`,
      `${a.id} can't read or change what the frame shows, its data or your sign-in (separate sites). ${target} allowed being embedded itself (composition.embed).`,
      ...warnings,
    ] : [
      `Reader: ${a.id}, on its server. AuraOS lets only reads through (GET and HEAD; no forms, no sockets); a read page of ${target} that changes data by itself would still run.`,
      `Reads: ${target}, everything you can see there: its pages and its read-only API. This can be sensitive content.`,
      ...warnings,
    ],
  });
  if (actor instanceof Response) return actor;
  try {
    const { grants } = core.getAuthServices();
    const r = await grants.grant({ kind: 'app', id: a.id }, a.permission, {
      by: actor.by, scope: core.appTargetScope(target, targetInstallation), installationId: consumer.installationId,
      ...(consumer.scope ? { appScope: consumer.scope } : {}),
    });
    await auditOwner(actor, 'grant', { target: `app:${a.id}`, detail: { permission: a.permission, target, appScope: consumer.scope ?? null } });
    return jsonResponse({ ok: true, ...r, warnings });
  } catch (err) {
    return fail(err);
  }
}

/**
 * DELETE {subjectId, permission:'apps.view'|'apps.embed', target?}: revoke one
 * target, or every target. Ends outstanding credentials at once; an embedded
 * frame's sockets close (app-hosts.mjs follows `permissions:changed`).
 */
async function revokeAppAccess(ctx: RouteCtx, a: SubjectArgs): Promise<Response> {
  const target = typeof a.src['target'] === 'string' && a.src['target'] ? a.src['target'] : null;
  const actor = await ownerAction(ctx, {
    action: 'admin.revoke', level: 'session',
    payload: { subjectKind: a.kind, subjectId: a.id, permission: a.permission, target },
    title: target ? `Revoke ${a.permission} for ${target} from ${a.id}` : `Revoke ${a.permission} for every app from ${a.id}`,
  });
  if (actor instanceof Response) return actor;
  try {
    const { grants } = core.getAuthServices();
    const subject = { kind: 'app' as const, id: a.id };
    const had = (await grants.listFor(subject)).filter((g) => g.permission === a.permission && (!target || (g.scope?.kind === 'app' && g.scope.id === target)));
    if (target) await grants.revoke(subject, a.permission, core.appTargetScope(target, ''));
    else await grants.revoke(subject, a.permission);
    await auditOwner(actor, 'revoke', { target: `app:${a.id}`, detail: { permission: a.permission, target: target ?? '*', changed: had.length > 0 } });
    return jsonResponse({ ok: true, changed: had.length > 0, removed: had });
  } catch (err) {
    return fail(err);
  }
}

/**
 * D112: revoke an interface grant, or narrow it (`tools`: remove those). An
 * owner action like any revoke (one click; the CLI's request waits for it).
 * Without `userId`, every user's record of it goes (the owner removes the
 * app's access). Narrowing re-grants the rest with the same bindings, expiry
 * and approval, so nothing is widened or extended; an expired record can only
 * be revoked.
 */
async function revokeInterfaceGrant(
  ctx: Parameters<APIRoute>[0],
  a: { kind: string; id: string; permission: string; src: Record<string, unknown> },
): Promise<Response> {
  if (a.kind !== 'app') return jsonResponse({ error: 'an interface grant is an app\'s (subjectKind app)' }, 400);
  const userId = a.src['userId'] === undefined || a.src['userId'] === '' ? undefined : String(a.src['userId']);
  const remove = toolList(a.src['tools']);
  const { grants } = core.getAuthServices();
  const subject: core.GrantSubject = { kind: 'app', id: a.id };
  const records = (await grants.listFor(subject, { includeExpired: true }))
    .filter((g) => g.permission === a.permission && g.scope?.kind === 'user' && (userId === undefined || g.scope.id === userId));
  if (remove !== undefined) {
    if (records.length !== 1) {
      return jsonResponse({ error: records.length === 0 ? 'no such grant' : 'several users hold it: name the userId to narrow' }, records.length === 0 ? 404 : 400);
    }
    const rec = records[0]!;
    if (core.isGrantExpired(rec, Date.now())) return jsonResponse({ error: 'the grant has expired: revoke it, or ask again for a new one' }, 409);
    const left = narrowedTools(rec.tools ?? [], remove);
    if (!Array.isArray(left)) return jsonResponse({ error: left.error }, 400);
    const actor = await ownerAction(ctx, {
      action: 'admin.revoke', level: 'session',
      payload: { subjectKind: 'app', subjectId: a.id, permission: a.permission, scope: rec.scope, tools: remove },
      title: left.length ? `Remove ${remove.join(', ')} from ${a.id}'s ${a.permission}` : `Revoke ${a.permission} from ${a.id}`,
    });
    if (actor instanceof Response) return actor;
    try {
      if (left.length === 0) {
        const removed = await grants.revoke(subject, a.permission, rec.scope);
        await auditOwner(actor, 'interface.grant.revoked', { target: `app:${a.id}`, detail: { permission: a.permission, userId: scopeUser(rec.scope), reason: 'narrowed-to-none', tools: rec.tools ?? [] } });
        return jsonResponse({ ok: true, changed: !!removed, removed });
      }
      const r = await grants.grant(subject, a.permission, {
        by: actor.by, scope: rec.scope, ...(rec.appScope ? { appScope: rec.appScope } : {}),
        installationId: rec.installationId ?? undefined, interface: rec.interface, tools: left,
        expiresAt: rec.expiresAt ?? null, ...(rec.approval ? { approval: rec.approval } : {}),
      });
      await auditOwner(actor, 'interface.grant.narrowed', { target: `app:${a.id}`, detail: { permission: a.permission, userId: scopeUser(rec.scope), removed: remove, tools: left, expiresAt: rec.expiresAt ?? null } });
      return jsonResponse({ ok: true, changed: true, record: r.record });
    } catch (err) {
      return fail(err);
    }
  }
  const actor = await ownerAction(ctx, {
    action: 'admin.revoke', level: 'session',
    payload: { subjectKind: 'app', subjectId: a.id, permission: a.permission, ...(userId !== undefined ? { userId } : {}) },
    title: `Revoke ${a.permission} from ${a.id}`,
  });
  if (actor instanceof Response) return actor;
  try {
    const removed: core.GrantRecord[] = [];
    for (const rec of records) {
      const r = await grants.revoke(subject, a.permission, rec.scope);
      if (r) removed.push(r);
    }
    for (const r of removed) {
      await auditOwner(actor, 'interface.grant.revoked', { target: `app:${a.id}`, detail: { permission: a.permission, userId: scopeUser(r.scope), reason: 'owner' } });
    }
    return jsonResponse({ ok: true, changed: removed.length > 0, removed });
  } catch (err) {
    return fail(err);
  }
}
