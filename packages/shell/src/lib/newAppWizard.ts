/**
 * The launcher's app wizard, browser side: the behaviour of
 * components/shell/NewAppWizard.astro, which holds the markup and the
 * styles. The "New app" tile and "Clone app…" in an app's menu open it
 * (lib/launcherPanel.ts).
 *
 * The steps follow `aura dev new` and `aura dev clone`: Start (clone only:
 * the source, copy its data or not), Identity (display name, package name,
 * launch icon, description, with live checks and a tile and dock preview),
 * Behaviour (new only: shape, instance mode, runtime), Install (scope; new
 * apps also tools and the source mode) and Review (the same command for a
 * Terminal, "Open after creating"). The rail jumps back to any step seen;
 * moving forward checks every step on the way.
 *
 * It is a generic shell dialog (lib/presentation/shellDialog.ts): one
 * question at a time, hidden behind the lock screen, only the owner's own
 * keys, Tab kept inside, the arrows over Cancel / Back / Next, Enter in a
 * field is Next. Esc, the close button and the browser's close request
 * cancel, but first ask inside the dialog when something was typed; while a
 * create runs they wait. The on-screen keyboard reaches the fields
 * (`keyboardHost`).
 *
 * Creating checks with the server first (clone `dryRun`, scaffold `check`),
 * then creates (`/api/admin/clone-app`, `/api/admin/scaffold`); a refusal
 * keeps the dialog open on the step it is about. The launcher and the dock
 * pick the new app up from `app:installed` (lib/appCatalog.ts).
 */
import { createShellDialog, type ShellDialogController } from './presentation/shellDialog.ts';
import { catalogApp, getCatalog } from './appCatalog.ts';
import { getAppsSnapshot } from './appsSnapshot.ts';
import { esc, iconSet } from './iconTemplate.ts';
import { lastPointerKind } from './pointerKind.ts';
import {
  DESC_MAX, cleanDescription, cloneBody, cloneCommand, glyphFor, iconProblem, idProblem, nameProblem, newCommand, scaffoldBody,
  suggestId, type CloneChoice, type KnownApps, type NewChoice, type Shape,
} from './newAppWizardModel.ts';

export type WizardQuestion = { mode: 'new' } | { mode: 'clone'; sourceAppId: string };
export type WizardResult = { created: string } | 'cancelled';

type StepId = 'start' | 'identity' | 'behaviour' | 'install' | 'review';
type Scope = 'user' | 'global';
const FIELDS = ['appId', 'name', 'icon', 'description', 'shape', 'instanceMode', 'sandbox', 'scope', 'tools', 'sourceMode'] as const;
/** The request fields a refusal can name (the scaffold's `field`; the clone's `targetAppId` is `appId`). */
type Field = typeof FIELDS[number];
const STEP_OF_FIELD: Record<Field, StepId> = {
  appId: 'identity', name: 'identity', icon: 'identity', description: 'identity',
  shape: 'behaviour', instanceMode: 'behaviour', sandbox: 'behaviour', scope: 'install', tools: 'install', sourceMode: 'install',
};
const STEP_TITLES: Record<StepId, string> = { start: 'Start', identity: 'Identity', behaviour: 'Behaviour', install: 'Install', review: 'Review' };

interface Card { v: string; label: string; icon: string; desc: string }
const SCOPES: Card[] = [
  { v: 'user', label: 'User', icon: 'user', desc: 'Private to you, in your user data. The usual choice.' },
  { v: 'global', label: 'Global', icon: 'globe', desc: 'Shared with every user on this machine.' },
];
const SHAPES: Card[] = [
  { v: 'activity', label: 'Activity', icon: 'app-window', desc: 'Has a UI. The backend stops when the last window closes.' },
  { v: 'activity-bg', label: 'Activity (background)', icon: 'layers', desc: 'Has a UI. The backend keeps running, like Terminal.' },
  { v: 'service', label: 'Service', icon: 'server', desc: 'Headless, no window. Starts with the OS, like Console.' },
];
const MODES: Card[] = [
  { v: 'single', label: 'Single', icon: 'square', desc: 'One backend; every window shows the same instance.' },
  { v: 'multi', label: 'Multi', icon: 'copy-plus', desc: 'Each launch can start its own instance.' },
];
const SRC_MODES: Card[] = [
  { v: 'closed', label: 'Closed', icon: 'lock', desc: 'Read-only installs; changes go through patches.' },
  { v: 'open', label: 'Open', icon: 'lock-open', desc: 'Installs are writable in place.' },
];
const RUNTIME_ICONS: Record<string, string> = { container: 'box', proot: 'feather' };

/** `GET /api/admin/runtimes`: the enabled runtimes and the default. */
async function fetchRuntimes(): Promise<{ def: string; list: Array<{ id: string; title: string; description: string }> } | null> {
  try {
    const r = await fetch('/api/admin/runtimes');
    if (!r.ok) return null;
    const d = await r.json() as { default?: unknown; runtimes?: Array<{ id?: unknown; title?: unknown; description?: unknown; enabled?: unknown }> };
    const list = (d.runtimes ?? []).filter((x) => x.enabled === true && typeof x.id === 'string')
      .map((x) => ({ id: x.id as string, title: typeof x.title === 'string' ? x.title : x.id as string, description: typeof x.description === 'string' ? x.description : '' }));
    return { def: typeof d.default === 'string' ? d.default : '', list };
  } catch { return null; }
}

/** `GET /api/admin/cap`: the installed capabilities (and built-ins), as `aura dev new` offers them. */
async function fetchTools(): Promise<Array<{ v: string; desc: string }> | null> {
  try {
    const r = await fetch('/api/admin/cap');
    if (!r.ok) return null;
    const d = await r.json() as {
      state?: { capabilities?: Record<string, { installed?: unknown }> };
      registry?: Record<string, { definition?: { description?: unknown; source?: unknown } }>;
    };
    const reg = d.registry ?? {};
    const names = new Set(Object.entries(d.state?.capabilities ?? {}).filter(([, c]) => c.installed === true).map(([n]) => n));
    for (const [n, c] of Object.entries(reg)) if (c.definition?.source === 'builtin') names.add(n);
    return [...names].sort().map((v) => {
      const desc = reg[v]?.definition?.description;
      return { v, desc: typeof desc === 'string' ? desc : '' };
    });
  } catch { return null; }
}

interface RouteReply { ok: boolean; status: number; body: Record<string, unknown> }

async function post(url: string, body: unknown): Promise<RouteReply> {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({})) as Record<string, unknown>;
    return { ok: r.ok && data['ok'] !== false, status: r.status, body: data };
  } catch (err) {
    return { ok: false, status: 0, body: { error: 'network', message: `The shell did not answer (${(err as Error).message}).` } };
  }
}

/** The server's words for a refusal: its message, else its error code. */
function refusal(r: RouteReply): string {
  const m = r.body['message'];
  if (typeof m === 'string' && m) return m;
  const e = r.body['error'];
  return typeof e === 'string' && e ? `Refused: ${e}` : `Refused (HTTP ${r.status}).`;
}

function els() {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const dlg = $<HTMLDialogElement>('new-app-wizard');
  if (!dlg) return null;
  const q = <T extends HTMLElement>(sel: string) => dlg.querySelector<T>(sel)!;
  return {
    dlg,
    title: q('[data-lw-title]'),
    progress: q('[data-lw-progress]'),
    close: q<HTMLButtonElement>('[data-lw-close]'),
    split: q('[data-lw-split]'),
    rail: q('[data-lw-rail]'),
    pane: q('[data-lw-pane]'),
    cloneSrc: q('[data-lw-clone-src]'),
    withData: $<HTMLInputElement>('lw-with-data')!,
    name: $<HTMLInputElement>('lw-name')!,
    id: $<HTMLInputElement>('lw-id')!,
    idState: q('[data-lw-id-state]'),
    icon: $<HTMLInputElement>('lw-icon')!,
    desc: $<HTMLTextAreaElement>('lw-desc')!,
    descCount: q('[data-lw-desc-count]'),
    prevGlyph: q('[data-lw-prev-glyph]'),
    prevName: q('[data-lw-prev-name]'),
    prevId: q('[data-lw-prev-id]'),
    prevDockGlyph: q('[data-lw-prev-dglyph]'),
    prevDockName: q('[data-lw-prev-dname]'),
    scope: q('[data-lw-scope]'),
    titleIcons: [...dlg.querySelectorAll<HTMLElement>('[data-lw-title-icon]')],
    shape: q('[data-lw-shape]'),
    modeWrap: q('[data-lw-mode-wrap]'),
    mode: q('[data-lw-mode]'),
    runtime: q('[data-lw-runtime]'),
    runtimeHint: q('[data-lw-runtime-hint]'),
    tools: q('[data-lw-tools]'),
    toolsCount: q('[data-lw-tools-count]'),
    srcmode: q('[data-lw-srcmode]'),
    newOnly: [...dlg.querySelectorAll<HTMLElement>('[data-lw-new-only]')],
    review: q('[data-lw-review]'),
    cli: q('[data-lw-cli]'),
    cliCopy: q<HTMLButtonElement>('[data-lw-cli-copy]'),
    openAfter: $<HTMLInputElement>('lw-open-after')!,
    openRow: q('[data-lw-open-row]'),
    status: q('[data-lw-status]'),
    statusText: q('[data-lw-status-text]'),
    done: q('[data-lw-done]'),
    error: q('[data-lw-error]'),
    fieldErrors: [...dlg.querySelectorAll<HTMLElement>('[data-lw-field-error]')],
    confirm: q('[data-lw-confirm]'),
    confirmText: q('[data-lw-confirm-text]'),
    keep: q<HTMLButtonElement>('[data-lw-keep]'),
    discard: q<HTMLButtonElement>('[data-lw-discard]'),
    foot: q('[data-lw-foot]'),
    cancel: q<HTMLButtonElement>('[data-lw-cancel]'),
    back: q<HTMLButtonElement>('[data-lw-back]'),
    next: q<HTMLButtonElement>('[data-lw-next]'),
    create: q<HTMLButtonElement>('[data-lw-create]'),
    finish: q<HTMLButtonElement>('[data-lw-finish]'),
  };
}
type Els = NonNullable<ReturnType<typeof els>>;

let dialog: ShellDialogController<WizardQuestion, WizardResult> | null = null;

/** Open the wizard (queued behind another shell dialog). Without its markup: 'cancelled'. */
export function openAppWizard(q: WizardQuestion): Promise<WizardResult> {
  return dialog ? dialog.ask(q) : Promise.resolve('cancelled');
}

/** Wire the dialog in this document. Call once. */
export function initAppWizard(): void {
  const found = els();
  if (!found || dialog) return;
  const e: Els = found;
  const icon = iconSet('lw-icons');

  // ── state of the open question ───────────────────────────────────────
  const w = {
    q: null as WizardQuestion | null,
    step: 0,
    seen: 0,
    idTouched: false,
    iconTouched: false,
    dirty: false,
    scope: 'user' as Scope,
    shape: 'activity' as Shape,
    mode: 'single' as 'single' | 'multi',
    runtime: '',
    tools: new Set<string>(),
    srcMode: 'closed' as 'closed' | 'open',
    runtimes: null as { def: string; list: Array<{ id: string; title: string; description: string }> } | null | 'loading',
    toolList: null as Array<{ v: string; desc: string }> | null | 'loading',
    phase: 'edit' as 'edit' | 'busy' | 'done',
    created: '',
    known: { ids: new Set<string>(), names: new Set<string>() } as KnownApps,
  };
  const isNew = () => w.q?.mode === 'new';
  const steps = (): StepId[] => (isNew() ? ['identity', 'behaviour', 'install', 'review'] : ['start', 'identity', 'install', 'review']);
  const cur = (): StepId => steps()[w.step]!;
  const sourceId = () => (w.q?.mode === 'clone' ? w.q.sourceAppId : '');
  const source = () => (w.q?.mode === 'clone' ? catalogApp(w.q.sourceAppId) : undefined);

  /** New app: the runtimes and tools to choose from, once per question. */
  function loadOptions(): void {
    const q = w.q;
    w.runtimes = 'loading';
    w.toolList = 'loading';
    void fetchRuntimes().then((r) => { if (w.q !== q) return; w.runtimes = r; if (!r?.list.some((x) => x.id === w.runtime)) w.runtime = ''; if (w.phase === 'edit') render(); });
    void fetchTools().then((t) => {
      if (w.q !== q) return;
      w.toolList = t;
      // Picked names the shell doesn't offer drop out (the default `aura` among them).
      if (t) w.tools = new Set([...w.tools].filter((n) => t.some((x) => x.v === n)));
      if (w.phase === 'edit') render();
    });
  }

  /** Every installed app: the catalog now (UI apps), the full list (services too) when it arrives. */
  function loadKnown(): void {
    const fill = (list: ReadonlyArray<{ id?: unknown; name?: unknown }>) => {
      const ids = new Set(w.known.ids);
      const names = new Set(w.known.names);
      for (const a of list) {
        if (typeof a.id === 'string') ids.add(a.id);
        if (typeof a.name === 'string') names.add(a.name.toLowerCase());
      }
      w.known = { ids, names };
    };
    w.known = { ids: new Set(), names: new Set() };
    fill(getCatalog());
    void getAppsSnapshot().then((list) => {
      fill(list.map((a) => a.manifest ?? {}));
      if (w.q && w.phase === 'edit') renderIdentity();
    }).catch(() => { /* the catalog and the server's own check remain */ });
  }

  const descValue = () => cleanDescription(e.desc.value);
  function cloneChoice(): CloneChoice {
    return {
      sourceAppId: sourceId(), appId: e.id.value.trim(), name: e.name.value.trim(), icon: e.icon.value.trim(),
      description: descValue(), scope: w.scope, withData: e.withData.checked,
    };
  }
  function newChoice(): NewChoice {
    return {
      appId: e.id.value.trim(), name: e.name.value.trim(), icon: e.icon.value.trim(), description: descValue(),
      shape: w.shape, instanceMode: w.mode, sandbox: w.runtime, tools: [...w.tools], scope: w.scope, sourceMode: w.srcMode,
    };
  }
  const runtimeCards = (): Card[] => {
    const r = w.runtimes && w.runtimes !== 'loading' ? w.runtimes : null;
    const def = r?.list.find((x) => x.id === r.def);
    return [
      { v: '', label: def ? `Default (${def.title})` : 'Default', icon: 'settings', desc: 'Follow the Runtime Settings default. Recommended.' },
      ...(r?.list ?? []).map((x) => ({ v: x.id, label: x.title, icon: RUNTIME_ICONS[x.id] ?? 'box', desc: x.description })),
    ];
  };

  /** What keeps a step from moving on, and the field it is about. */
  function problem(step: StepId): { msg: string; field: Field } | null {
    if (step !== 'identity') return null;
    const name = nameProblem(e.name.value, w.known);
    if (name) return { msg: name, field: 'name' };
    const id = idProblem(e.id.value.trim(), w.known);
    if (id) return { msg: id, field: 'appId' };
    // The scaffold counts what a person sees (graphemes), the clone route UTF-16 units.
    const ic = iconProblem(e.icon.value, isNew());
    return ic ? { msg: ic, field: 'icon' } : null;
  }

  // ── rendering ────────────────────────────────────────────────────────
  const cards = (items: Card[], value: string, group: string) =>
    items.map((o) => `<button type="button" class="lw-card" role="radio" aria-checked="${o.v === value}" tabindex="${o.v === value ? 0 : -1}" data-lw-group="${group}" data-v="${esc(o.v)}">${icon(o.icon)}<span class="lw-card-name">${esc(o.label)}</span><span class="lw-card-desc">${esc(o.desc)}</span></button>`).join('');

  function railNote(step: StepId): string {
    if (step === 'start') return `Clone of ${source()?.name ?? sourceId()}`;
    if (step === 'identity') return e.name.value.trim() || 'Name, package, icon';
    if (step === 'behaviour') return w.shape === 'service' ? 'Service' : `${w.shape === 'activity' ? 'Activity' : 'Activity bg'} · ${w.mode}`;
    const scope = w.scope === 'user' ? 'User' : 'Global';
    if (step === 'install') return isNew() ? `${scope} · ${w.tools.size} tool${w.tools.size === 1 ? '' : 's'}` : `${scope} scope`;
    return 'Check and create';
  }

  function render(): void {
    const list = steps();
    const step = cur();
    e.rail.innerHTML = list.map((s, i) => {
      const state = w.phase === 'done' ? 'done' : i === w.step ? 'current' : i <= w.seen ? 'done' : 'todo';
      return `<button type="button" class="lw-step" data-lw-step="${i}" data-state="${state}"${state === 'todo' || w.phase !== 'edit' ? ' disabled' : ''}${state === 'current' ? ' aria-current="step"' : ''}>`
        + `<span class="lw-step-n">${state === 'done' && (i < w.step || w.phase === 'done') ? icon('check') : i + 1}</span>`
        + `<span class="lw-step-text"><span class="lw-step-title">${STEP_TITLES[s]}</span><span class="lw-step-note">${esc(railNote(s))}</span></span></button>`;
    }).join('');
    e.progress.textContent = w.phase === 'done' ? 'DONE' : `STEP ${w.step + 1} / ${list.length}`;
    for (const page of e.pane.querySelectorAll<HTMLElement>('[data-lw-page]')) page.hidden = w.phase === 'done' || page.dataset['lwPage'] !== step;
    e.done.hidden = w.phase !== 'done';

    const src = source();
    e.cloneSrc.innerHTML = `<span class="lo-app-initial">${esc(src?.glyph ?? '?')}</span>`
      + `<span class="lw-clone-text"><b>${esc(src?.name ?? sourceId())}</b><span>${esc(sourceId())}</span></span>`
      + `<span class="lw-hint">The clone gets its own package name and is an independent app. ${e.withData.checked ? "The source's app data is copied too." : 'It starts with empty app data.'}</span>`;
    e.scope.innerHTML = cards(SCOPES, w.scope, 'scope');
    for (const el of e.newOnly) el.hidden = !isNew();
    if (isNew()) renderNew();
    renderIdentity();
    const row = (k: string, v: string) => `<dt>${k}</dt><dd>${v}</dd>`;
    const chips = (l: string[]) => (l.length ? l.map((t) => `<span class="lw-chip">${esc(t)}</span>`).join('') : '<i>none</i>');

    if (step === 'review' && isNew()) {
      const c = newChoice();
      e.review.innerHTML = [
        row('Name', `<span class="lw-glyph">${esc(c.icon)}</span>${esc(c.name)}`),
        row('Package', esc(c.appId)),
        row('Description', c.description ? esc(c.description) : '<i>Scaffolded by aura dev new. (default)</i>'),
        row('Shape', esc(SHAPES.find((x) => x.v === c.shape)!.label)),
        ...(c.shape === 'service' ? [] : [row('Instances', c.instanceMode)]),
        row('Runtime', esc(runtimeCards().find((x) => x.v === c.sandbox)?.label ?? c.sandbox)),
        row('Tools', chips(c.tools)),
        row('Source mode', c.sourceMode),
        row('Scope', c.scope),
      ].join('');
      e.cli.textContent = newCommand(c);
    } else if (step === 'review') {
      const c = cloneChoice();
      e.review.innerHTML = [
        row('Name', `<span class="lw-glyph">${esc(c.icon)}</span>${esc(c.name)}`),
        row('Package', esc(c.appId)),
        row('Description', c.description ? esc(c.description) : `<i>The source's${src?.description ? `: ${esc(src.description)}` : ''}</i>`),
        row('Start', esc(`Clone of ${c.sourceAppId}`)),
        row('App data', c.withData ? 'Copied from the source' : 'Empty'),
        row('Scope', c.scope),
      ].join('');
      e.cli.textContent = cloneCommand(c);
    }
    // A service has no window to open.
    e.openRow.hidden = isNew() && w.shape === 'service';
    const last = w.step === list.length - 1;
    const busy = w.phase === 'busy';
    e.back.hidden = w.step === 0 || w.phase === 'done';
    e.next.hidden = last || w.phase === 'done';
    e.create.hidden = !last || w.phase === 'done';
    e.cancel.hidden = w.phase === 'done';
    e.finish.hidden = w.phase !== 'done';
    for (const b of [e.back, e.next, e.create, e.cancel, e.close]) b.disabled = busy;
    e.split.toggleAttribute('inert', busy);
    e.status.hidden = !busy;
    e.dlg.toggleAttribute('data-busy', busy);
  }

  /** New app: Behaviour and the tools and source mode of Install. */
  function renderNew(): void {
    e.shape.innerHTML = cards(SHAPES, w.shape, 'shape');
    e.modeWrap.hidden = w.shape === 'service';
    e.mode.innerHTML = cards(MODES, w.mode, 'mode');
    e.runtime.innerHTML = cards(runtimeCards(), w.runtime, 'runtime');
    e.runtimeHint.textContent = w.runtimes === 'loading' ? 'Loading the runtimes…' : w.runtimes ? '' : 'The runtime list could not be read; the app follows the Runtime Settings default.';
    e.srcmode.innerHTML = cards(SRC_MODES, w.srcMode, 'srcmode');
    const list = w.toolList;
    e.tools.innerHTML = list === 'loading' ? '<p class="lw-hint">Loading the tools…</p>'
      : !list ? '<p class="lw-hint">The tool list could not be read. Add tools later with aura grant caps.</p>'
      : !list.length ? '<p class="lw-hint">No tools are installed.</p>'
      : list.map((t) => `<button type="button" class="lw-tool" role="checkbox" aria-checked="${w.tools.has(t.v)}" data-lw-tool="${esc(t.v)}"${t.desc ? ` title="${esc(t.desc)}"` : ''}>`
        + `<span class="lw-check-box" aria-hidden="true">${icon('check')}</span><span class="lw-tool-name">${esc(t.v)}</span></button>`).join('');
    e.toolsCount.textContent = `${w.tools.size} selected`;
  }

  /** Identity: the live package check and the tile and dock preview. */
  function renderIdentity(): void {
    const id = e.id.value.trim();
    const p = id ? idProblem(id, w.known) : '';
    e.idState.dataset['ok'] = id ? String(!p) : '';
    e.idState.innerHTML = id ? icon(p ? 'x' : 'check') : '';
    e.idState.title = id ? (p || 'Available') : '';
    e.id.setAttribute('aria-invalid', String(!!p));
    const name = e.name.value.trim() || 'App name';
    const glyph = e.icon.value.trim() || glyphFor(name);
    e.prevGlyph.textContent = glyph;
    e.prevDockGlyph.textContent = glyph;
    e.prevName.textContent = name;
    e.prevDockName.textContent = name;
    e.prevId.textContent = id || 'local.app';
    e.descCount.textContent = `${e.desc.value.length} / ${DESC_MAX}`;
    const note = e.rail.querySelector<HTMLElement>(`[data-lw-step="${steps().indexOf('identity')}"] .lw-step-note`);
    if (note) note.textContent = railNote('identity');
  }

  /** One message: next to its field when the step shows one for it, else under the step. */
  function showError(msg: string, field?: Field | null): void {
    for (const slot of e.fieldErrors) slot.textContent = '';
    for (const input of [e.name, e.icon, e.desc]) input.removeAttribute('aria-invalid');
    e.error.textContent = '';
    if (!msg) { renderIdentity(); return; }
    const slot = field ? e.fieldErrors.find((x) => x.dataset['lwFieldError'] === field && !x.closest('[hidden]')) : undefined;
    if (slot) slot.textContent = msg; else e.error.textContent = msg;
    const input = field ? FIELD_INPUT[field]?.() : null;
    input?.setAttribute('aria-invalid', 'true');
  }
  const FIELD_INPUT: Partial<Record<Field, () => HTMLElement>> = { name: () => e.name, appId: () => e.id, icon: () => e.icon, description: () => e.desc };
  /** The control a choice field's refusal puts the focus on: its picked card, the first tool. */
  function groupFocus(field: Field): HTMLElement | null {
    const box = ({ shape: e.shape, instanceMode: e.mode, sandbox: e.runtime, scope: e.scope, sourceMode: e.srcmode, tools: e.tools } as Partial<Record<Field, HTMLElement>>)[field];
    return box?.querySelector<HTMLElement>('[aria-checked="true"]') ?? box?.querySelector<HTMLElement>('button') ?? null;
  }
  /** Stop on `s` and say what is wrong there. */
  function stopAt(s: number, p: { msg: string; field?: Field | null }): void {
    w.step = s;
    render();
    showError(p.msg, p.field);
    focusStep(p.field);
  }

  /** Focus into the current step. A finger gets the step itself: a field would pop the on-screen keyboard. */
  function focusStep(field?: Field | null): void {
    const page = e.pane.querySelector<HTMLElement>(`[data-lw-page="${cur()}"]`);
    if (!page) return;
    const s = cur();
    const touch = lastPointerKind() === 'touch';
    const fieldInput = field ? FIELD_INPUT[field]?.() : null;
    const target = s === 'identity' ? (touch ? page : fieldInput ?? e.name)
      : s === 'start' ? e.next
      : s === 'review' ? e.create
      : (field ? groupFocus(field) : null) ?? page.querySelector<HTMLElement>('[aria-checked="true"]') ?? page;
    target.focus({ preventScroll: true });
    if (target instanceof HTMLInputElement) target.select();
    e.pane.scrollTop = 0;
  }

  function goStep(i: number): void {
    // Moving forward checks every step on the way.
    for (let s = w.step; s < i; s++) {
      const p = problem(steps()[s]!);
      if (p) { stopAt(s, p); return; }
    }
    w.step = Math.max(0, Math.min(i, steps().length - 1));
    w.seen = Math.max(w.seen, w.step);
    showError('');
    render();
    focusStep();
  }
  const next = () => { if (w.phase === 'edit') { if (cur() === 'review') void create(); else goStep(w.step + 1); } };

  // ── create ───────────────────────────────────────────────────────────
  /** The field a refusal is about: the route's `field`, else what its error code names. */
  function fieldOf(r: RouteReply): Field | null {
    const f = typeof r.body['field'] === 'string' ? r.body['field'].replace(/^config\./, '') : '';
    if (f === 'targetAppId') return 'appId';
    if ((FIELDS as readonly string[]).includes(f)) return f as Field;
    const code = r.body['error'];
    if (code === 'exists' || code === 'invalid-app-id' || code === 'same-target') return 'appId';
    if (code === 'invalid-icon') return 'icon';
    if (code === 'scope-immutable' || code === 'unknown-scope' || code === 'invalid-scope') return 'scope';
    if (code === 'runtime-unavailable') return 'sandbox';
    if (code === 'tool-not-installed') return 'tools';
    return null;
  }
  function failed(r: RouteReply): void {
    w.phase = 'edit';
    const field = fieldOf(r);
    const at = field ? STEP_OF_FIELD[field] : null;
    stopAt(at && steps().includes(at) ? steps().indexOf(at) : w.step, { msg: refusal(r), field });
  }

  async function create(): Promise<void> {
    for (let s = 0; s < steps().length; s++) {
      const p = problem(steps()[s]!);
      if (p) { stopAt(s, p); return; }
    }
    const q = w.q!;
    const nc = isNew() ? newChoice() : null;
    const cc = isNew() ? null : cloneChoice();
    const url = nc ? '/api/admin/scaffold' : '/api/admin/clone-app';
    const body = (dry: boolean) => (nc ? scaffoldBody(nc, dry) : cloneBody(cc!, dry));
    w.phase = 'busy';
    showError('');
    e.statusText.textContent = 'Checking with the server…';
    render();
    e.status.focus({ preventScroll: true });
    const check = await post(url, body(true));
    if (w.q !== q) return;
    if (!check.ok) { failed(check); return; }
    e.statusText.textContent = nc ? 'Creating the app and installing its dependencies. This can take a minute…' : `Copying ${source()?.name ?? cc!.sourceAppId}…`;
    const r = await post(url, body(false));
    if (w.q !== q) return;
    if (!r.ok) { failed(r); return; }
    const c = nc ?? cc!;
    succeeded(c.appId, c.name, r.body);
  }

  /** Created. Without anything to tell, the dialog closes; else it says what the server noted. */
  function succeeded(appId: string, name: string, body: Record<string, unknown>): void {
    w.created = appId;
    const notes = Array.isArray(body['warnings']) ? body['warnings'].filter((x): x is string => typeof x === 'string') : [];
    // The scaffold landed but its dependencies did not install: the app is there, say why it may not start yet.
    if (typeof body['installError'] === 'string' && body['installError']) notes.unshift(`Dependencies were not installed: ${body['installError']}`);
    if (!notes.length) { finish(); return; }
    w.phase = 'done';
    const dest = typeof body['dest'] === 'string' ? body['dest'] : '';
    e.done.innerHTML = `<p class="lw-done-title">${icon('check')}<span>${esc(name)} was created</span></p>`
      + (dest ? `<p class="lw-hint">In <code>${esc(dest)}</code></p>` : '')
      + `<div class="lw-sec"><span class="lw-sec-bar"></span><h4>Notes from the server</h4><span class="lw-sec-rule"></span></div>`
      + `<ul class="lw-notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`;
    e.finish.textContent = e.openAfter.checked && !e.openRow.hidden ? 'Open app' : 'Done';
    render();
    e.finish.focus({ preventScroll: true });
  }

  function finish(): void {
    const id = w.created;
    const open = e.openAfter.checked && !e.openRow.hidden;
    dialog!.answer({ created: id });
    if (!open) return;
    const win = window as unknown as { auraLaunchApp?: (id: string) => void; auraCloseLauncher?: () => void };
    if (typeof win.auraLaunchApp === 'function') { win.auraLaunchApp(id); win.auraCloseLauncher?.(); }
  }

  // ── cancel, with the inline discard question ─────────────────────────
  const confirming = () => !e.confirm.hidden;
  function setConfirm(on: boolean): void {
    e.confirm.hidden = !on;
    e.split.toggleAttribute('inert', on || w.phase === 'busy');
    e.foot.toggleAttribute('inert', on);
    e.dlg.querySelector<HTMLElement>('[data-lw-head]')?.toggleAttribute('inert', on);
    (on ? e.keep : e.next.hidden ? e.create : e.next).focus({ preventScroll: true });
  }
  /**
   * Esc, Cancel, the close button, the browser's close request: true when it
   * was held here (a create runs, or the discard question comes up or goes).
   */
  function holdCancel(): boolean {
    if (w.phase === 'busy') return true;
    if (confirming()) { setConfirm(false); return true; }
    if (w.phase === 'edit' && w.dirty) {
      e.confirmText.textContent = isNew() ? 'Discard this new app? What you entered is lost.' : 'Discard this clone? What you entered is lost.';
      setConfirm(true);
      return true;
    }
    return false;
  }
  const cancelAnswer = (): WizardResult => (w.created ? { created: w.created } : 'cancelled');
  function requestCancel(): void { if (!holdCancel()) dialog!.answer(cancelAnswer()); }

  // Before the controller's own listeners (it wires them on the first ask):
  // the same target and phase, so these run first and may hold the key.
  window.addEventListener('keydown', (ev) => {
    if (!e.dlg.open || !dialog?.shown() || !ev.isTrusted || ev.isComposing) return;
    if ((ev.key === 'Escape' || ev.key === 'Esc') && holdCancel()) { ev.preventDefault(); ev.stopImmediatePropagation(); }
  }, { capture: true });
  e.dlg.addEventListener('cancel', (ev) => {
    if (holdCancel()) { ev.preventDefault(); ev.stopImmediatePropagation(); }
  });

  dialog = createShellDialog<WizardQuestion, WizardResult>({
    id: 'app-wizard',
    dialog: () => e.dlg,
    keyboardHost: true,
    present: (q) => {
      const src = q.mode === 'clone' ? catalogApp(q.sourceAppId) : undefined;
      Object.assign(w, {
        q, step: 0, seen: 0, idTouched: false, iconTouched: false, dirty: false, scope: 'user', phase: 'edit', created: '',
        shape: 'activity', mode: 'single', runtime: '', tools: new Set(['aura']), srcMode: 'closed',
      });
      loadKnown();
      if (q.mode === 'new') loadOptions();
      e.title.textContent = q.mode === 'new' ? 'NEW APP' : 'CLONE APP';
      for (const i of e.titleIcons) i.hidden = i.dataset['lwTitleIcon'] !== q.mode;
      if (q.mode === 'new') {
        e.name.value = '';
        e.id.value = '';
        e.icon.value = '';
        e.desc.placeholder = 'What it does';
      } else {
        e.name.value = src ? `${src.name} Copy`.slice(0, e.name.maxLength) : '';
        e.id.value = suggestId(e.name.value, w.known);
        e.icon.value = (src?.glyph ?? glyphFor(e.name.value)).slice(0, 3);
        e.desc.placeholder = src?.description ? `Same as the source: ${src.description}` : "Same as the source's";
      }
      e.desc.value = '';
      e.withData.checked = false;
      e.openAfter.checked = true;
      e.openRow.hidden = false;
      e.confirm.hidden = true;
      for (const el of [e.split, e.foot]) el.removeAttribute('inert');
      showError('');
      render();
    },
    answers: () => (confirming() ? [e.keep, e.discard] : [e.cancel, e.back, e.next, e.create, e.finish].filter((b) => !b.hidden && !b.disabled)),
    initialFocus: () => (!isNew() ? e.next : lastPointerKind() === 'touch' ? e.pane.querySelector<HTMLElement>('[data-lw-page="identity"]') : e.name),
    cancel: cancelAnswer,
    primary: next,
  });

  // ── input ────────────────────────────────────────────────────────────
  e.name.addEventListener('input', () => {
    if (!w.idTouched) e.id.value = suggestId(e.name.value, w.known);
    if (!w.iconTouched) e.icon.value = e.name.value.trim() ? glyphFor(e.name.value) : '';
    showError('');
    renderIdentity();
  });
  e.id.addEventListener('input', () => { w.idTouched = true; showError(''); renderIdentity(); });
  e.icon.addEventListener('input', () => { w.iconTouched = true; showError(''); renderIdentity(); });
  e.desc.addEventListener('input', () => renderIdentity());
  e.withData.addEventListener('change', () => render());
  // Any edit counts: Esc asks before it throws it away.
  e.dlg.addEventListener('input', () => { if (w.phase === 'edit') w.dirty = true; });
  // Enter is a new line in the description; Ctrl+Enter moves on like Enter elsewhere.
  e.desc.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && ev.isTrusted) { ev.preventDefault(); next(); }
  });

  e.dlg.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    const card = t.closest<HTMLElement>('[data-lw-group]');
    if (card) {
      const v = card.dataset['v']!;
      const g = card.dataset['lwGroup'];
      if (g === 'scope' && (v === 'user' || v === 'global')) w.scope = v;
      else if (g === 'shape' && (v === 'activity' || v === 'activity-bg' || v === 'service')) w.shape = v;
      else if (g === 'mode' && (v === 'single' || v === 'multi')) w.mode = v;
      else if (g === 'runtime') w.runtime = v;
      else if (g === 'srcmode' && (v === 'closed' || v === 'open')) w.srcMode = v;
      w.dirty = true;
      render();
      e.dlg.querySelector<HTMLElement>(`[data-lw-group="${g}"][data-v="${CSS.escape(v)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const tool = t.closest<HTMLElement>('[data-lw-tool]')?.dataset['lwTool'];
    if (tool) {
      if (w.tools.has(tool)) w.tools.delete(tool); else w.tools.add(tool);
      w.dirty = true;
      render();
      e.tools.querySelector<HTMLElement>(`[data-lw-tool="${CSS.escape(tool)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const step = t.closest<HTMLElement>('[data-lw-step]')?.dataset['lwStep'];
    if (step !== undefined) goStep(Number(step));
  });
  // Arrow keys move between the cards of a group (radio-group behaviour).
  e.dlg.addEventListener('keydown', (ev) => {
    const card = (ev.target as HTMLElement).closest<HTMLElement>('[data-lw-group]');
    if (!card || !ev.isTrusted || !['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(ev.key)) return;
    ev.preventDefault();
    const group = [...e.dlg.querySelectorAll<HTMLElement>(`[data-lw-group="${card.dataset['lwGroup']}"]`)];
    const i = group.indexOf(card) + (ev.key === 'ArrowRight' || ev.key === 'ArrowDown' ? 1 : -1);
    group[(i + group.length) % group.length]?.click();
  });

  e.next.addEventListener('click', () => goStep(w.step + 1));
  e.back.addEventListener('click', () => { w.step = Math.max(0, w.step - 1); showError(''); render(); focusStep(); });
  e.create.addEventListener('click', () => { void create(); });
  e.finish.addEventListener('click', finish);
  e.cancel.addEventListener('click', requestCancel);
  e.close.addEventListener('click', requestCancel);
  e.keep.addEventListener('click', () => setConfirm(false));
  e.discard.addEventListener('click', () => { e.confirm.hidden = true; dialog!.answer('cancelled'); });
  e.cliCopy.addEventListener('click', async () => {
    let ok = true;
    try { await navigator.clipboard.writeText(e.cli.textContent ?? ''); } catch { ok = false; }
    e.cliCopy.dataset['copied'] = ok ? 'ok' : 'fail';
    e.cliCopy.title = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => { delete e.cliCopy.dataset['copied']; e.cliCopy.title = 'Copy command'; }, 1200);
  });
}
