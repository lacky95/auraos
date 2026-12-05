/**
 * kubectl-style verbs: `aura <verb> <resource> [name…]`.
 *
 *   get / describe / api-resources   read, via the resource registry (lib/resources.ts)
 *   everything that mutates          delegated to the existing command groups
 *                                    (`aura app stop`, `aura service start`, …)
 *
 * Delegation runs a FRESH program on a rewritten argv (`dispatch`), so every
 * prompt, safety check and message of the original command stays the single
 * implementation — the verbs are a grammar, not a second copy of the logic.
 */
import { holdsInstanceIdentity, shellFetch } from '../lib/identity.js';
import type { Command } from 'commander';
import { execInMaster } from '../lib/master-exec.js';
import { SHELL_ALIAS } from '@aura/core/runtime-master';
import { api, shellUrl, subscribeEvents } from '../lib/client.js';
import { color, fail, table } from '../lib/format.js';
import { enterSidecar, parseHomeMode } from '../lib/enter-sandbox.js';
import { printLogs } from '../lib/exec-client.js';
import { BACK, PromptCancelled, promptConfirm, promptMultiSelect } from '../lib/prompts.js';
import { parseOutput, renderDocument, renderObjects, type OutputFormat } from '../lib/output.js';
import { ownersOf, resolveInstance, resolveSessionTarget, resolveSidecar } from '../lib/resolve.js';
import { reportRestart, type RestartResult } from './app.js';
import { grantInterfaceCmd, revokeInterfaceCmd } from './interface-grant.js';
import { grantContextKeys, revokeContextKeys } from './admin.js';
import { warnDetachedSessions } from './session.js';
import {
  RESOURCES, canMount, fetchApps, findResource, fetchSidecars, liveInstances, resourcesFor, shortName, sidecarId, sidecarMatches,
  type Ctx, type MountDto, type PortDto, type ResourceDef,
} from '../lib/resources.js';

// ─── Delegation ─────────────────────────────────────────────────────────────

type ProgramFactory = () => Command;
let makeProgram: ProgramFactory | null = null;

/** program.ts hands over its factory (a direct import would be circular). */
export function setProgramFactory(f: ProgramFactory): void { makeProgram = f; }

/** Run `aura <argv…>` in-process on a fresh program, without deprecation hints. */
export async function dispatch(argv: string[]): Promise<void> {
  if (!makeProgram) throw new Error('verbs: program factory not set');
  const prev = process.env['AURA_INTERNAL_DISPATCH'];
  process.env['AURA_INTERNAL_DISPATCH'] = '1';
  try {
    await makeProgram().parseAsync(argv, { from: 'user' });
  } finally {
    if (prev === undefined) delete process.env['AURA_INTERNAL_DISPATCH'];
    else process.env['AURA_INTERNAL_DISPATCH'] = prev;
  }
}

async function dispatchEach(argvs: string[][]): Promise<void> {
  for (const argv of argvs) await dispatch(argv);
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Planned restart of AuraOS (POST /api/admin/restart): the shell saves the
 * desktop — activities, their app state, workspaces, layouts — restarts its
 * container and the Aura Shell Daemon, and restores it on boot.
 */
async function restartOs(restore: boolean, rebuild = false): Promise<void> {
  // Q11 L4: sessions survive a shell restart while the session broker keeps running; a recreated broker ends them.
  await warnDetachedSessions('restarting AuraOS', {}, 'can end (if the session broker is recreated)');
  let res: { ok: boolean; activities?: number; error?: string };
  try {
    res = await api.post('/api/admin/restart', rebuild ? { restore, mode: 'rebuild' } : { restore });
  } catch (err) {
    const e = err as Error & { status?: number; body?: string };
    let detail = e.message;
    try { detail = (JSON.parse(e.body ?? '') as { error?: string }).error ?? detail; } catch { /* not JSON */ }
    fail(`restart: ${detail}`);
  }
  if (!res.ok) fail(`restart: ${res.error ?? 'refused'}`);
  console.log(`${color.green('✓')} AuraOS is ${rebuild ? 'rebuilding its image and restarting' : 'restarting'} — ${restore
    ? `your work is saved (${res.activities ?? 0} activities) and comes back after the restart`
    : 'it comes back with an empty desktop'}.`);
  console.log(color.dim('  This shell connection drops for a moment; the desktop reloads by itself.'));
}

function resourceOrFail(token: string, verb: string): ResourceDef {
  const def = findResource(token);
  const allowed = resourcesFor(verb);
  if (!def) fail(`unknown resource type '${token}' — \`aura ${verb}\` accepts: ${allowed.join(', ')}  (see: aura api-resources)`);
  if (!def.verbs.includes(verb)) fail(`\`aura ${verb}\` does not apply to ${def.name} — it accepts: ${allowed.join(', ')}`);
  return def;
}

function unsupported(verb: string, def: ResourceDef): never {
  fail(`\`aura ${verb} ${shortName(def)}\` is not supported — \`aura ${verb}\` accepts: ${resourcesFor(verb).join(', ')}`);
}

/** POSIX single-quote each argv word so `inst shell -c` (bash -lc) sees them verbatim. */
function shQuote(words: string[]): string {
  return words.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(' ');
}

/** `-i` accepts an instance id OR an app id with one live instance. */
async function instanceScope(token: string | undefined): Promise<string | undefined> {
  if (!token) return undefined;
  return (await resolveInstance(token)).instanceId;
}

function examples(lines: string[]): string {
  return `\nExamples:\n${lines.map((l) => `  ${l}`).join('\n')}\n`;
}

function resourcesLine(verb: string): string {
  return `\nResources: ${resourcesFor(verb).join(', ')}\n`;
}

// ─── get ────────────────────────────────────────────────────────────────────

interface GetOpts { output?: string; app?: string; instance?: string; watch?: boolean; headers?: boolean }

async function getCmd(resource: string, name: string | undefined, sub: string | undefined, opts: GetOpts): Promise<void> {
  let def = resourceOrFail(resource, 'get');
  const output = parseOutput(opts.output);
  const ctx: Ctx = { app: opts.app, instance: await instanceScope(opts.instance) };

  // Subresource: `aura get inst <id> sidecars`.
  if (sub) {
    const subDef = findResource(sub);
    if (def.name !== 'instances' || subDef?.name !== 'sidecars') {
      fail(`unknown subresource '${sub}' — the only one is: aura get inst <instanceId> sidecars`);
    }
    if (!name) fail('aura get inst <instanceId> sidecars — needs the instance id');
    ctx.instance = (await resolveInstance(name)).instanceId;
    def = subDef;
    name = undefined;
  }

  for (const [flag, scope] of [['--app', 'app'], ['--instance', 'instance']] as const) {
    if (ctx[scope] && !(def.scopes ?? []).includes(scope) && !(scope === 'instance' && sub)) {
      fail(`${flag} does not apply to ${def.name}`);
    }
  }

  const render = async (): Promise<string> => {
    let objs = await def.list(ctx);
    if (name) {
      objs = objs.filter((o) => (def.name === 'sidecars' ? sidecarMatches(o, name!) : def.nameOf(o) === name));
      if (objs.length === 0) fail(`${shortName(def)} '${name}' not found`);
    }
    return renderObjects(objs, def, { output, noHeaders: opts.headers === false, single: Boolean(name) && objs.length === 1 });
  };

  console.log(await render());
  if (!opts.watch) return;
  if (!def.watchable) fail(`-w is not supported for ${def.name}`);
  if (output !== 'table' && output !== 'wide') fail('-w only works with table output');
  const hint = color.dim('\nwatching… (Ctrl+C to exit)');
  console.log(hint);
  let busy = false;
  const stop = subscribeEvents('/api/apps/events', async () => {
    if (busy) return;
    busy = true;
    try {
      const text = await render();
      process.stdout.write('\x1b[2J\x1b[H');
      console.log(text);
      console.log(hint);
    } finally { busy = false; }
  });
  process.on('SIGINT', () => { stop(); process.exit(0); });
  await new Promise(() => undefined);
}

// ─── describe ───────────────────────────────────────────────────────────────

async function describeCmd(resource: string, name: string, opts: { output?: string; instance?: string }): Promise<void> {
  const def = resourceOrFail(resource, 'describe');
  const output: OutputFormat = opts.output === 'json' ? 'json' : 'yaml';
  switch (def.name) {
    case 'apps': {
      const dto = await api.get(`/api/apps/${encodeURIComponent(name)}/status`);
      console.log(renderDocument(dto, output));
      return;
    }
    case 'instances': {
      const inst = await resolveInstance(name);
      const id = encodeURIComponent(inst.instanceId);
      const status = await api.get<Record<string, unknown>>(`/api/instances/${id}/status`);
      const sidecars = (await fetchSidecars(inst.instanceId).catch(() => [])).map((s) => ({
        id: sidecarId(s), container: s.id, state: s.state, image: s.image, managedBy: s.managedBy ?? 'app',
      }));
      const mounts = canMount(inst)
        ? ((await api.get<{ mounts: Array<{ id: string; mode: string; containerPath: string }> }>(`/api/instances/${id}/mounts`)
          .catch(() => ({ mounts: [] }))).mounts ?? []).map((m) => ({ id: m.id, mode: m.mode, path: m.containerPath }))
        : [];
      console.log(renderDocument({ ...status, sidecars, mounts }, output));
      return;
    }
    case 'sidecars': {
      const instToken = opts.instance ?? process.env['APP_INSTANCE_ID'];
      if (!instToken) fail('aura describe sc <id> -i <instance> — which instance does the sidecar belong to?');
      const inst = await resolveInstance(instToken);
      const sc = await resolveSidecar(inst.instanceId, name);
      const tools = sc.managedBy === 'os' ? await sidecarTools(inst.instanceId, sc.service) : null;
      console.log(renderDocument({ ...sc, id: sidecarId(sc), container: sc.id, ...(tools ? { tools } : {}) }, output));
      return;
    }
    case 'capabilities': return dispatch(['cap', 'info', name]);
    case 'services':     return dispatch(['service', 'status', name]);
    default:             unsupported('describe', def);
  }
}

// ─── OS-sidecar API (token) ─────────────────────────────────────────────────

/**
 * The token-gated sidecar routes. Only the CLI inside that very instance (or
 * one of its OS sidecars) holds the token: see holdsInstanceIdentity().
 */
async function sidecarApi<T>(method: string, instanceId: string, path: string, body?: unknown): Promise<T> {
  const res = await shellFetch(`/api/instances/${encodeURIComponent(instanceId)}/sidecars${path}`, {
    method,
    intent: 'instance',
    instanceId,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data: unknown;
  try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
  if (!res.ok) fail((data as { error?: string } | undefined)?.error ?? `${method} failed with ${res.status}`);
  return data as T;
}

// ─── Tools of an OS sidecar ─────────────────────────────────────────────────

interface SidecarToolsDto {
  own: boolean; inherited: boolean;
  template: string[]; runtime: string[]; effective: string[]; ignored: string[];
}

/** `describe sc`: what the sidecar holds at /aura/my-tools (null when unknown / none). */
async function sidecarTools(instanceId: string, service: string): Promise<Record<string, unknown> | string | null> {
  const path = `/${encodeURIComponent(service)}/tools`;
  const t = await api.get<SidecarToolsDto>(`/api/instances/${encodeURIComponent(instanceId)}/sidecars${path}`).catch(() => null);
  if (!t) return null;
  if (t.inherited) return "inherited (the app's whole set)";
  if (!t.own) return null;
  return { template: t.template, runtime: t.runtime, effective: t.effective, ...(t.ignored.length ? { ignored: t.ignored } : {}) };
}

/**
 * `aura grant|revoke caps <inst|app> <caps…> --sidecar <name>`: runtime tools
 * of ONE running OS sidecar. Token route — only inside the app (like `rm sc`).
 */
async function sidecarToolsCmd(verb: 'grant' | 'revoke', target: string, sidecar: string, names: string[]): Promise<void> {
  const inst = await resolveInstance(target);
  const sc = await resolveSidecar(inst.instanceId, sidecar);
  if (sc.managedBy !== 'os') fail(`${sidecarId(sc)} is app-managed — only OS sidecars have tools of their own (use inheritTools there)`);
  if (!holdsInstanceIdentity(inst.instanceId)) {
    fail(`${verb === 'grant' ? 'granting tools to' : 'revoking tools from'} a running OS sidecar needs ${inst.instanceId}'s token — run this inside the app (aura jump ${inst.instanceId}),`
      + ` or change the template instead (persistent): aura ${verb} caps ${inst.appId} ${names.join(' ')} --template ${sc.template ?? '<template>'}`);
  }
  const path = `/${encodeURIComponent(sc.service)}/tools`;
  const r = verb === 'grant'
    ? await sidecarApi<SidecarToolsDto & { granted: string[] }>('POST', inst.instanceId, path, { tools: names })
    : await sidecarApi<SidecarToolsDto & { revoked: string[] }>('DELETE', inst.instanceId,
      `${path}?${new URLSearchParams(names.map((n): [string, string] => ['tool', n])).toString()}`);
  const changed = verb === 'grant' ? (r as { granted: string[] }).granted : (r as { revoked: string[] }).revoked;
  const where = `${inst.instanceId}/${sidecarId(sc)}`;
  if (changed.length) console.log(`${color.green('✓')} ${verb === 'grant' ? 'granted' : 'revoked'} ${changed.join(', ')} ${verb === 'grant' ? '→' : 'from'} ${where}`);
  else console.log(`no change — ${where} ${verb === 'grant' ? 'already has' : 'has no runtime grant of'} ${names.join(', ')}`);
  console.log(`effective: ${r.effective.length ? r.effective.join(', ') : color.dim('(none)')}`);
  if (r.ignored.length) console.log(color.yellow(`not held by ${inst.appId} (kept, not provisioned): ${r.ignored.join(', ')}`));
}

/** Validate --template / --sidecar on grant|revoke; null when neither is set. */
function targetedCaps(def: ResourceDef, verb: string, app: string | undefined, names: string[], opts: { template?: string; sidecar?: string }): 'template' | 'sidecar' | null {
  if (!opts.template && !opts.sidecar) return null;
  if (def.name !== 'capabilities') fail('--template / --sidecar only apply to caps');
  if (opts.template && opts.sidecar) fail('pass either --template (persistent, the manifest) or --sidecar (one running sidecar), not both');
  if (!app || names.length === 0) {
    fail(opts.template ? `aura ${verb} caps <app> <caps…> --template <template>` : `aura ${verb} caps <inst|app> <caps…> --sidecar <name>`);
  }
  return opts.template ? 'template' : 'sidecar';
}

// ─── exec / logs ────────────────────────────────────────────────────────────

async function execCmd(resource: string, name: string, cmd: string[], opts: { container?: string; home?: string }): Promise<void> {
  const def = resourceOrFail(resource, 'exec');
  if (def.name === 'sidecars') fail('use: aura exec inst <instanceId> -c <sidecar> [-- cmd…]');
  const home = parseHomeMode(opts.home);
  if (home && opts.container) fail('--home does not apply to a sidecar');
  const inst = opts.container ? await resolveInstance(name) : await resolveSessionTarget(name);
  if (opts.container) {
    const sc = await resolveSidecar(inst.instanceId, opts.container);
    enterSidecar(inst.instanceId, sc.service || sc.id, `${inst.instanceId}/${sidecarId(sc)}`, cmd);
    return;
  }
  // `aura exec` = a non-interactive jump (J.4): the same session and home rules.
  await dispatch(['inst', 'shell', inst.instanceId, ...(cmd.length ? ['-c', shQuote(cmd)] : []), ...(home ? ['--home', home] : [])]);
}

async function logsCmd(resource: string, name: string, opts: { container?: string; follow?: boolean; tail?: string }): Promise<void> {
  const def = resourceOrFail(resource, 'logs');
  if (def.name === 'services') {
    return dispatch(['service', 'logs', name, ...(opts.follow ? ['-f'] : []), ...(opts.tail ? ['--tail', opts.tail] : [])]);
  }
  if (def.name === 'sidecars') fail('use: aura logs inst <instanceId> -c <sidecar>');
  const inst = await resolveInstance(name);
  // Through the shell's logs route only (stream J, D36): no docker in the caller.
  const sc = opts.container ? await resolveSidecar(inst.instanceId, opts.container) : null;
  const printed = await printLogs({
    instanceId: inst.instanceId, ...(opts.tail ? { tail: opts.tail } : {}), ...(opts.follow ? { follow: true } : {}),
    ...(sc ? { sidecar: sc.service || sc.id } : {}),
  });
  if (!printed) fail(`the shell's logs route refused or is missing for ${inst.instanceId}${sc ? `/${sidecarId(sc)}` : ''}`);
}

// ─── start / restart / rm by id ─────────────────────────────────────────────

/**
 * `aura start inst <id>`: a paused instance is resumed; the id of a stopped
 * single-instance app (whose instance id IS the app id) starts the app.
 * Anything else has no "start" — stopped instances are gone, not parked.
 */
async function startInstance(token: string): Promise<void> {
  const apps = await fetchApps();
  const inst = apps.flatMap((a) => a.instances).find((i) => i.instanceId === token);
  if (inst) {
    if (inst.state === 'paused') return dispatch(['inst', 'resume', inst.instanceId]);
    if (['resumed', 'started', 'created', 'resuming', 'starting', 'creating'].includes(inst.state)) {
      console.log(`${color.dim('•')} ${inst.instanceId} is already running (${inst.state})`);
      return;
    }
    fail(`${inst.instanceId} is ${inst.state} — use: aura restart inst ${inst.instanceId}`);
  }
  const app = apps.find((a) => a.manifest.id === token);
  if (app && (app.manifest.instanceMode ?? 'single') === 'single') return dispatch(['app', 'start', token]);
  if (app) fail(`${token} is a multi-instance app — start a new instance with: aura run ${token}`);
  fail(`no instance '${token}' — stopped instances are gone; start the app again with: aura run <app>`);
}

/**
 * Stop an instance, start a fresh one of its app (a multi-instance app gets a
 * new id) and reopen the instance's windows on it where they were.
 */
async function restartInstance(token: string): Promise<void> {
  const inst = await resolveInstance(token);
  reportRestart(await api.post<RestartResult>(`/api/instances/${encodeURIComponent(inst.instanceId)}/restart`));
}

/**
 * The instance was inferred, not named — say which one before removing
 * anything there: a confirm on a TTY, `-y` (or naming it with -i) otherwise.
 */
async function confirmInferred(what: string, owner: string, yes: boolean | undefined, nameIt: string): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail(`${what} ${owner}? Confirm with -y, or name it: ${nameIt}`);
  }
  try {
    const ok = await promptConfirm(`${what} ${color.bold(owner)}?`, false);
    if (ok !== true) console.log(`${color.dim('•')} aborted`);
    return ok === true;
  } catch (err) {
    if (err instanceof PromptCancelled) { console.log(`${color.dim('•')} aborted`); return false; }
    throw err;
  }
}

/** `aura rm mount <id>` without -i: the one instance that has it, else ask. */
async function deleteMountById(id: string, yes: boolean | undefined): Promise<void> {
  const all = (await findResource('mounts')!.list({})) as MountDto[];
  // Sidecar consumers (`<inst>--<sc>`) are listed too, but detached through their app.
  const owners = ownersOf(all.filter((m) => !m.instanceId.includes('--')), id, (m) => m.instanceId,
    (m, want) => m.id === want || m.targetAppId === want);
  if (owners.length === 0) fail(`no mount '${id}' in any running instance (see: aura get mounts)`);
  if (owners.length > 1) fail(`'${id}' is mounted into ${owners.length} instances — pick one with -i:\n  ${owners.join('\n  ')}`);
  if (!await confirmInferred(`Detach ${id} from`, owners[0]!, yes, `aura rm mount ${id} -i ${owners[0]}`)) return;
  await dispatch(['mount', 'rm', id, '--instance', owners[0]!]);
}

/** `aura rm port <id>` without the owner: the one instance that has it, else ask. */
async function deletePortById(id: string, yes: boolean | undefined): Promise<void> {
  const all = (await findResource('ports')!.list({})) as PortDto[];
  const owners = ownersOf(all, id, (p) => p.ownerInstanceId, (p, want) => p.id === want);
  if (owners.length === 0) fail(`no port expose '${id}' (see: aura get ports)`);
  if (owners.length > 1) fail(`'${id}' exists on ${owners.length} instances — use: aura rm port <ownerApp> ${id}\n  ${owners.join('\n  ')}`);
  // The pair form names the owner by APP id (port rm resolves it to its instance).
  const ownerApp = (await fetchApps()).flatMap((a) => a.instances).find((i) => i.instanceId === owners[0])?.appId ?? owners[0]!;
  if (!await confirmInferred(`Remove port expose ${id} from`, owners[0]!, yes, `aura rm port ${ownerApp} ${id}`)) return;
  try {
    await api.del(`/api/instances/${encodeURIComponent(owners[0]!)}/ports/${encodeURIComponent(id)}`);
  } catch (err) { fail((err as Error).message); }
  console.log(`${color.green('✓')} removed ${id} from ${owners[0]}`);
}

/** `aura install cap` without names: pick from the registry's not-yet-installed capabilities. */
async function installCapsInteractive(def: ResourceDef): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail('aura install cap <name…>  (no TTY for the picker)');
  const caps = (await def.list({})) as Array<{ name: string; source: string; installed: boolean }>;
  const available = caps.filter((c) => !c.installed);
  if (available.length === 0) { console.log(`${color.dim('•')} every capability in the registry is already installed`); return; }
  try {
    const res = await promptMultiSelect<string>('Install which capabilities?', [{
      label: 'capabilities',
      options: available.map((c) => ({ value: c.name, label: c.name, tag: color.dim(c.source) })),
    }], 0, { allowBack: true });
    if (res === BACK || res.selected.length === 0) { console.log(`${color.dim('•')} nothing selected`); return; }
    await dispatch(['cap', 'install', ...res.selected]);
  } catch (err) {
    if (err instanceof PromptCancelled) { console.log(`${color.dim('•')} cancelled`); return; }
    throw err;
  }
}

// ─── Registration ───────────────────────────────────────────────────────────

export function registerVerbs(program: Command): void {
  program
    .command('get <resource> [name] [subresource]')
    .description('List resources as a table (or -o json|yaml|wide|name).')
    .option('-o, --output <format>', 'table (default) | wide | json | yaml | name')
    .option('-a, --app <appId>', 'Only resources of this app')
    .option('-i, --instance <id>', 'Only resources of this instance (instance id or app id)')
    .option('-w, --watch', 'Re-render on every state change (apps, inst, act, sc)')
    .option('--no-headers', 'Omit the table header row')
    .addHelpText('after', resourcesLine('get') + examples([
      'aura get apps',
      'aura get inst -a com.aura.webviewer',
      'aura get inst com.aura.webviewer-2 sidecars      # sidecars of one instance, with their IDs',
      'aura get sc -a io.lakner.hermes -o wide',
      'aura get mounts -i com.aura.terminal',
      'aura get app com.aura.notepad -o yaml',
    ]))
    .action(async (resource: string, name: string | undefined, sub: string | undefined, opts: GetOpts) => {
      await getCmd(resource, name, sub, opts);
    });

  program
    .command('describe <resource> <name>')
    .description('Show everything about one resource (YAML, or -o json).')
    .option('-o, --output <format>', 'yaml (default) | json')
    .option('-i, --instance <id>', 'Instance a sidecar belongs to (default: $APP_INSTANCE_ID)')
    .addHelpText('after', resourcesLine('describe') + examples([
      'aura describe app com.aura.notepad',
      'aura describe inst com.aura.terminal            # incl. its sidecars + mounts',
      'aura describe sc runtime -i io.lakner.hermes',
    ]))
    .action(async (resource: string, name: string, opts: { output?: string; instance?: string }) => {
      await describeCmd(resource, name, opts);
    });

  program
    .command('stop <resource> <names...>')
    .description('Stop apps (all their instances), single instances, or services.')
    .addHelpText('after', resourcesLine('stop') + examples(['aura stop app com.aura.notepad', 'aura stop inst com.aura.webviewer-2', 'aura stop svc sshd']))
    .action(async (resource: string, names: string[]) => {
      const def = resourceOrFail(resource, 'stop');
      if (def.name === 'apps') return dispatchEach(names.map((n) => ['app', 'stop', n]));
      if (def.name === 'services') return dispatchEach(names.map((n) => ['service', 'stop', n]));
      for (const n of names) await dispatch(['inst', 'stop', (await resolveInstance(n)).instanceId]);
    });

  program
    .command('start <resource> <names...>')
    .description('Start apps (a new instance each), paused instances, or services.')
    .addHelpText('after', resourcesLine('start') + examples([
      'aura start app com.aura.notepad          # = aura run',
      'aura start inst com.aura.webviewer-2       # resumes it if paused',
      'aura start svc code-server',
    ]))
    .action(async (resource: string, names: string[]) => {
      const def = resourceOrFail(resource, 'start');
      if (def.name === 'apps') return dispatchEach(names.map((n) => ['app', 'start', n]));
      if (def.name === 'services') return dispatchEach(names.map((n) => ['service', 'start', n]));
      for (const n of names) await startInstance(n);
    });

  program
    .command('restart <resource> [names...]')
    .description('Restart apps (all instances → one fresh), single instances, services — or AuraOS itself (`os`). Open activities come back on the same workspace, slot and path.')
    .option('--no-restore', 'os: start with an empty desktop instead of bringing your work back')
    .option('--rebuild', 'os: rebuild the AuraOS image from the current checkout first (e.g. after a Dockerfile change)')
    .addHelpText('after', resourcesLine('restart') + '\n  os (aurashell, shell): the AuraOS shell + the Aura Shell Daemon — your work is saved and restored' + examples([
      'aura restart app com.aura.notepad',
      'aura restart inst com.aura.terminal-13   # stop it, start a fresh instance of its app',
      'aura restart svc sshd',
      'aura restart os                          # save your work, restart AuraOS, bring it back',
      'aura restart os --no-restore             # restart into an empty desktop',
      'aura restart os --rebuild                # rebuild the image from this checkout, then restart',
    ]))
    .action(async (resource: string, names: string[], opts: { restore?: boolean; rebuild?: boolean }) => {
      if (['os', 'shell', 'aurashell', SHELL_ALIAS].includes(resource)) return restartOs(opts.restore !== false, opts.rebuild === true);
      if (!names.length) fail(`\`aura restart ${resource}\` needs at least one name`);
      const def = resourceOrFail(resource, 'restart');
      if (def.name === 'apps') return dispatchEach(names.map((n) => ['app', 'restart', n]));
      if (def.name === 'services') return dispatchEach(names.flatMap((n) => [['service', 'stop', n], ['service', 'start', n]]));
      for (const n of names) await restartInstance(n);
    });

  program
    .command('build <resource> [names...]')
    .description('Build apps for production (`astro build`, in a throwaway container). An app runs from its build while the build matches its sources, and with `astro dev` again as soon as you edit it — so building never costs you hot editing. Running instances switch on their next start, or now with --restart.')
    .option('--all', 'every enabled app whose sources changed since its last build (or that was never built)')
    .option('--force', 'build even when the build is current')
    .option('--restart', 'restart running instances onto the new build now (windows come back; Terminal and OpsConsole always switch on their next start)')
    .addHelpText('after', resourcesLine('build') + examples([
      'aura build app com.aura.notepad             # build; switches on its next start',
      'aura build app com.aura.notepad --restart   # build and switch now',
      'aura build app --all --restart              # everything that changed',
      'aura get apps                               # SERVE: prod / dev: changed / dev: no build / dev: dev only',
    ]))
    .action(async (resource: string, names: string[], opts: { all?: boolean; force?: boolean; restart?: boolean }) => {
      const def = resourceOrFail(resource, 'build');
      if (def.name !== 'apps') fail(`\`aura build\` builds apps, not ${def.name}`);
      let ids = names;
      if (opts.all) {
        const serve = await api.get<{ apps: Array<{ appId: string; mode: string; reason: string }> }>('/api/apps/serve');
        ids = [...new Set([...names, ...serve.apps.filter((s) => s.mode === 'dev' && (s.reason === 'changed' || s.reason === 'no-build')).map((s) => s.appId)])];
        if (!ids.length) { console.log('Every app is built and current.'); return; }
      }
      if (!ids.length) fail('`aura build app` needs an app id (or --all)');
      let failed = 0;
      for (const id of ids) {
        process.stdout.write(`${id}: building… `);
        const res = await api.post<{
          ok: boolean; built: boolean; skipped?: string; output?: string; ms: number;
          state?: { mode: string; reason: string; detail?: string }; restarted?: boolean; restartNote?: string;
        }>(`/api/apps/${encodeURIComponent(id)}/build`, { force: opts.force === true, restart: opts.restart === true })
          .catch((err: { body?: string; message?: string }) => {
            // A failed build answers 500 with the build result (its output) as the body.
            let body: { output?: string; error?: string } = {};
            try { body = JSON.parse(err.body ?? '') as typeof body; } catch { /* not JSON */ }
            return { ok: false, built: false, ms: 0, output: body.output ?? body.error ?? err.message, state: undefined, skipped: undefined, restarted: undefined, restartNote: undefined };
          });
        if (!res.ok) {
          failed++;
          console.log(color.red('failed'));
          if (res.output) console.log(res.output.trimEnd().split('\n').slice(-25).map((l) => `  ${l}`).join('\n'));
          continue;
        }
        const mode = res.state ? (res.state.mode === 'prod' ? color.green('prod') : `dev: ${res.state.reason}`) : '?';
        const what = res.built ? `built in ${(res.ms / 1000).toFixed(1)} s` : `skipped (${res.skipped ?? 'current'})`;
        const after = res.restarted ? ' — restarted' : res.restartNote ? ` — ${res.restartNote}` : '';
        console.log(`${what} → ${mode}${after}`);
      }
      if (failed) process.exitCode = 1;
    });

  for (const [verb, desc] of [
    ['kill', 'Force-kill instances (SIGKILL, no lifecycle hooks).'],
    ['pause', 'Pause instances (calls onPause).'],
    ['resume', 'Resume paused instances (calls onResume).'],
  ] as const) {
    program
      .command(`${verb} <resource> <names...>`)
      .description(desc)
      .addHelpText('after', resourcesLine(verb) + examples([`aura ${verb} inst com.aura.webviewer-2`]))
      .action(async (resource: string, names: string[]) => {
        resourceOrFail(resource, verb);
        for (const n of names) await dispatch(['inst', verb, (await resolveInstance(n)).instanceId]);
      });
  }

  program
    .command('delete <resource> <names...>')
    .alias('rm')
    .description('Delete apps with all their data (Delete app data), close activities, uninstall services/capabilities, detach mounts, remove port exposes.')
    .option('-y, --yes', 'skip the confirmation (apps: their data goes too; mounts/ports whose instance was inferred)')
    .option('-i, --instance <id>', 'mounts, sc: instance (default: $APP_INSTANCE_ID)')
    .option('--delete-home', 'apps: also delete their App Homes (default: kept)')
    .addHelpText('after', resourcesLine('delete') + examples([
      'aura rm app com.example.hello',
      'aura rm act act-12',
      'aura rm mount com.example.hello                  # the instance that has it (-i when several do)',
      'aura rm port into-5173                           # ids from: aura get ports',
      'aura rm sc worker-7                              # an OS sidecar of the app you are in',
    ]))
    .action(async (resource: string, names: string[], opts: { yes?: boolean; instance?: string; deleteHome?: boolean }) => {
      const def = resourceOrFail(resource, 'delete');
      switch (def.name) {
        case 'apps':         return dispatchEach(names.map((n) => ['app', 'remove', n, ...(opts.yes ? ['-y'] : []), ...(opts.deleteHome ? ['--delete-home'] : [])]));
        case 'activities':   return dispatchEach(names.map((n) => ['activity', 'close', n]));
        case 'services':     return dispatchEach(names.map((n) => ['service', 'uninstall', n]));
        case 'capabilities': return dispatchEach(names.map((n) => ['cap', 'remove', n]));
        case 'mounts': {
          const scope = opts.instance ?? process.env['APP_INSTANCE_ID'];
          if (scope) {
            const inst = await instanceScope(scope);
            return dispatch(['mount', 'rm', ...names, '--instance', inst!]);
          }
          for (const n of names) await deleteMountById(n, opts.yes);
          return;
        }
        case 'ports': {
          // Old pair form `<ownerApp> <portId>` still works.
          if (names.length === 2 && (await fetchApps()).some((a) => a.manifest.id === names[0])) {
            return dispatch(['port', 'rm', names[0]!, names[1]!]);
          }
          for (const n of names) await deletePortById(n, opts.yes);
          return;
        }
        case 'sidecars': {
          const instToken = opts.instance ?? process.env['APP_INSTANCE_ID'];
          if (!instToken) fail('aura rm sc <id> -i <instance>');
          const inst = await resolveInstance(instToken);
          for (const n of names) {
            const sc = await resolveSidecar(inst.instanceId, n);
            if (sc.managedBy !== 'os') fail(`${sidecarId(sc)} is app-managed — ${inst.appId} runs it itself; stop it there (or stop the instance)`);
            if (!holdsInstanceIdentity(inst.instanceId)) fail(`deleting an OS sidecar needs ${inst.instanceId}'s token — run this inside the app (aura jump ${inst.instanceId}), or stop the instance`);
            await sidecarApi('DELETE', inst.instanceId, `/${encodeURIComponent(sc.service)}`);
            console.log(`${color.green('✓')} deleted sidecar ${sidecarId(sc)} of ${inst.instanceId}`);
          }
          return;
        }
        default: unsupported('delete', def);
      }
    });

  program
    .command('install <resource> [names...]')
    .description('Install an app from a directory, capabilities, a service, or the @aura/* SDK packages.')
    .option('--registry <url>', 'sdk: override the OCI registry URL')
    .option('--quiet', 'sdk: only print failures')
    .option('--cwd <path>', 'sdk: run from this directory')
    .addHelpText('after', `\nResources: ${[...resourcesFor('install'), 'sdk'].join(', ')}\n` + examples([
      'aura install app ./my-app',
      'aura install cap ripgrep jq',
      'aura install cap                         # picker: what is not installed yet',
      'aura install svc code-server',
      'aura install sdk --quiet',
    ]))
    .action(async (resource: string, names: string[], opts: { registry?: string; quiet?: boolean; cwd?: string }) => {
      if (resource === 'sdk') {
        return dispatch(['sdk', 'install',
          ...(opts.registry ? ['--registry', opts.registry] : []),
          ...(opts.quiet ? ['--quiet'] : []),
          ...(opts.cwd ? ['--cwd', opts.cwd] : [])]);
      }
      const def = resourceOrFail(resource, 'install');
      if (names.length === 0 && def.name === 'capabilities') return installCapsInteractive(def);
      if (names.length === 0) fail(`aura install ${shortName(def)} <name…>`);
      switch (def.name) {
        case 'apps':         return dispatchEach(names.map((n) => ['app', 'install', n]));
        case 'capabilities': return dispatch(['cap', 'install', ...names]);
        case 'services':     return dispatchEach(names.map((n) => ['service', 'install', n]));
        default:             unsupported('install', def);
      }
    });

  for (const [verb, desc] of [
    ['enable', 'Enable apps — re-arm autoStart/warmPool, show them in dock + launcher.'],
    ['disable', 'Disable apps — stop every instance, hide them from dock + launcher.'],
  ] as const) {
    program
      .command(`${verb} <resource> <names...>`)
      .description(desc)
      .addHelpText('after', resourcesLine(verb) + examples([`aura ${verb} app com.aura.notepad`]))
      .action(async (resource: string, names: string[]) => {
        resourceOrFail(resource, verb);
        await dispatchEach(names.map((n) => ['app', verb, n]));
      });
  }

  program
    .command('open <resource> <instance>')
    .description('Open a new window (activity) on a running instance.')
    .option('-d, --data <json>', "JSON passed to the app's onActivityCreate hook")
    .addHelpText('after', resourcesLine('open') + examples(['aura open inst com.aura.notepad', `aura open inst com.aura.notepad -d '{"view":"x"}'`]))
    .action(async (resource: string, instance: string, opts: { data?: string }) => {
      resourceOrFail(resource, 'open');
      const inst = await resolveInstance(instance);
      await dispatch(['activity', 'open', inst.instanceId, ...(opts.data ? ['-d', opts.data] : [])]);
    });

  program
    .command('exec <resource> [name] [cmd...]')
    .description('Shell into an instance (or one of its sidecars with -c); run a command after --. `aura exec master -- <cmd>`: this installation\'s master container (host operator only).')
    .option('-c, --container <sidecar>', 'Target a sidecar of the instance (ID from: aura get inst <id> sidecars)')
    .option('--home <mode>', 'private (default) | app | ephemeral (as aura jump)')
    .option('--system-id <id>', 'With master: the installation (several on one daemon; default $AURA_SYSTEM_ID)')
    .addHelpText('after', resourcesLine('exec') + examples([
      'aura exec inst com.aura.counter',
      'aura exec inst com.aura.counter -- ls -la',
      'aura exec inst com.aura.counter --home app -- id',
      'aura exec inst io.lakner.hermes -c runtime',
      'aura exec inst io.lakner.hermes -c runtime -- hermes --version',
      'aura exec master -- aura setup-code',
    ]))
    .action(async (resource: string, name: string | undefined, cmd: string[], opts: { container?: string; home?: string; systemId?: string }) => {
      if (resource === 'master') {
        // D121 OQ-7: the master by full systemId + verified ownership labels (core runtimes/container/master.ts), no kernel.
        if (opts.container || opts.home) fail('aura exec master takes no -c or --home');
        execInMaster([...(name !== undefined ? [name] : []), ...cmd], opts.systemId ? { systemId: opts.systemId } : {});
        return;
      }
      if (name === undefined) fail(`aura exec ${resource} <name> [-- cmd…]`);
      await execCmd(resource, name, cmd, opts);
    });

  program
    .command('logs <resource> <name>')
    .description('Print the output of an instance (container sandbox), one of its sidecars (-c), or a service.')
    .option('-c, --container <sidecar>', 'Sidecar of the instance')
    .option('-f, --follow', 'Follow new output')
    .option('--tail <n>', 'Only the last n lines')
    .addHelpText('after', resourcesLine('logs') + examples([
      'aura logs inst com.aura.terminal --tail 50',
      'aura logs inst io.lakner.hermes -c runtime --tail 100 -f',
      'aura logs svc sshd -f',
    ]))
    .action(async (resource: string, name: string, opts: { container?: string; follow?: boolean; tail?: string }) => {
      await logsCmd(resource, name, opts);
    });

  program
    .command('grant <resource> [app] [names...]')
    .description('Grant permissions or capabilities to an app (picker when names are omitted), a sidecar template or one running sidecar.')
    .option('-i, --interactive', 'caps: open the picker even when names are given')
    .option('--template <tpl>', "caps: to a services[] template of the app (persistent; capped at the app's tools)")
    .option('--sidecar <name>', 'caps: to one running OS sidecar of <inst|app> (runtime; inside the app)')
    .option('--scope <scope>', "nperm read: which senders — app:<appId>, sender:<senderKey> (comma-separated) or all")
    .option('--include-secret', 'nperm read: secret notifications too')
    .option('--target <app>', 'perms apps.view: the app it may read (D104, app composition)')
    .option('--tools <names>', 'iface: the tools to ask for (default: all the provider lets apps use)')
    .option('--purpose <text>', 'iface: why, shown to the owner as your words')
    .option('--future', 'ctx PREFIX_*: also keys created later (default: only the keys matching now, listed in the approval)')
    .option('--user <id>', 'ctx: the user whose instances get the keys (default: the owner)')
    .addHelpText('after', resourcesLine('grant') + examples([
      'aura grant perms com.aura.terminal apps.mount',
      'aura grant perms io.lakner.marklayer apps.view --target com.aura.sentinel   # read another app',
      'aura grant nperm com.example.dash read --scope app:com.example.notes   # read another app\'s notifications',
      'aura grant caps com.example.hello ripgrep jq',
      'aura grant caps com.example.hello git --template worker    # every worker sidecar',
      'aura grant caps com.example.hello git --sidecar worker-7   # one running sidecar',
      'aura grant iface io.example.chat com.aura.aurashelld/shell  # the owner approves tools + expiry',
      'aura grant perms                                 # interactive',
      'aura grant ctx com.example.app TEAM_API_KEY       # one Context key for this installation (no manifest change)',
      'aura grant ctx com.example.app TEAM_*             # the TEAM_* keys that exist now',
      'aura grant ctx com.example.app TEAM_* --future    # also TEAM_* keys created later',
    ]))
    .action(async (resource: string, app: string | undefined, names: string[], opts: { interactive?: boolean; template?: string; sidecar?: string; scope?: string; includeSecret?: boolean; target?: string; tools?: string; purpose?: string; future?: boolean; user?: string }) => {
      const def = resourceOrFail(resource, 'grant');
      if ((opts.tools !== undefined || opts.purpose !== undefined) && def.name !== 'interfaces') fail('--tools / --purpose only apply to iface');
      if (def.name === 'interfaces' && !opts.template && !opts.sidecar) return grantInterfaceCmd(app, names, opts);
      if (opts.target) return dispatch(['admin', 'grant', ...(app ? [app] : []), ...names, '--target', opts.target]);
      const target = targetedCaps(def, 'grant', app, names, opts);
      if (target === 'template') return dispatch(['cap', 'grant', app!, ...names, '--template', opts.template!]);
      if (target === 'sidecar') return sidecarToolsCmd('grant', app!, opts.sidecar!, names);
      const rest = [...(app ? [app] : []), ...names];
      if (def.name === 'permissions') return dispatch(['app', 'perm', 'grant', ...rest]);
      if (def.name === 'notif-perms') {
        return dispatch(['admin', 'grant', ...rest, ...(opts.scope ? ['--scope', opts.scope] : []), ...(opts.includeSecret ? ['--include-secret'] : [])]);
      }
      if (def.name === 'capabilities') return dispatch(['cap', 'grant', ...rest, ...(opts.interactive ? ['-i'] : [])]);
      if (def.name === 'ctx-grants') return grantContextKeys(app ?? '', names, { ...(opts.user ? { user: opts.user } : {}), future: opts.future === true });
      unsupported('grant', def);
    });

  program
    .command('revoke <resource> <app> <names...>')
    .description('Revoke permissions or capabilities from an app, a sidecar template or one running sidecar.')
    .option('--template <tpl>', 'caps: from a services[] template of the app (persistent)')
    .option('--sidecar <name>', 'caps: runtime grants of one running OS sidecar of <inst|app> (inside the app)')
    .option('--target <app>', 'perms apps.view: the app it may no longer read')
    .option('--user <id>', 'ctx: the user the grant is for (default: the owner)')
    .option('--restart', 'ctx: also restart the running instances that still hold a revoked value (a Terminal restart ends its sessions)')
    .addHelpText('after', resourcesLine('revoke') + examples([
      'aura revoke perms com.aura.terminal apps.mount',
      'aura revoke perms io.lakner.marklayer apps.view --target com.aura.sentinel',
      'aura revoke caps com.example.hello jq            # also gone from every sidecar of the app',
      'aura revoke caps com.example.hello git --template worker',
      'aura revoke caps com.example.hello git --sidecar worker-7',
      'aura revoke iface io.example.chat com.aura.aurashelld/shell',
      'aura revoke ctx com.example.app TEAM_*            # stops injection; lists instances that need a restart',
    ]))
    .action(async (resource: string, app: string, names: string[], opts: { template?: string; sidecar?: string; target?: string; user?: string; restart?: boolean }) => {
      const def = resourceOrFail(resource, 'revoke');
      if (opts.target) return dispatch(['admin', 'revoke', app, ...names, '--target', opts.target]);
      if (def.name === 'interfaces' && !opts.template && !opts.sidecar) return revokeInterfaceCmd(app, names);
      const target = targetedCaps(def, 'revoke', app, names, opts);
      if (target === 'template') return dispatch(['cap', 'revoke', app, ...names, '--template', opts.template!]);
      if (target === 'sidecar') return sidecarToolsCmd('revoke', app, opts.sidecar!, names);
      if (def.name === 'permissions') return dispatch(['app', 'perm', 'revoke', app, ...names]);
      if (def.name === 'notif-perms') return dispatch(['admin', 'revoke', app, ...names]);
      if (def.name === 'capabilities') return dispatch(['cap', 'revoke', app, ...names]);
      if (def.name === 'ctx-grants') {
        return revokeContextKeys(app, names, { ...(opts.user ? { user: opts.user } : {}), restart: opts.restart === true }, (id) => restartInstance(id));
      }
      unsupported('revoke', def);
    });

  program
    .command('set <resource> <value>')
    .description('Change a setting — today: the active theme.')
    .option('--tone <tone>', "themes: 'dark' or 'light' slot", 'dark')
    .addHelpText('after', resourcesLine('set') + examples(['aura set theme nord', 'aura set theme paper --tone light']))
    .action(async (resource: string, value: string, opts: { tone: string }) => {
      resourceOrFail(resource, 'set');
      await dispatch(['theme', 'set', value, '--tone', opts.tone]);
    });

  program
    .command('run <appId>')
    .description('Start an app; prints the new instance id.')
    .addHelpText('after', examples(['aura run com.aura.notepad']))
    .action(async (appId: string) => {
      await dispatch(['app', 'start', appId]);
    });

  program
    .command('api-resources')
    .description('List every resource type with its short names and the verbs it supports.')
    .action(() => {
      console.log(table(RESOURCES.map((r) => ({
        NAME: r.name,
        SHORTNAMES: r.aliases.join(','),
        VERBS: r.verbs.join(','),
        DESCRIPTION: r.description,
      })), ['NAME', 'SHORTNAMES', 'VERBS', 'DESCRIPTION']));
    });
}
