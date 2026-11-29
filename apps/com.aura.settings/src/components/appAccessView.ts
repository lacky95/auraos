/**
 * Settings → Apps → <app> → Access (D104, owner decision 6): the app-access
 * grants (`apps.view`, `apps.embed`) that involve one app, both ways, with a
 * revoke for each. Renders into the app row's `[data-app-access]` slot from
 * `GET /api/admin/grants` (its `appAccess` list):
 *
 *   Access: may read Sentinel · active                      [REVOKE]
 *           Dashboard may show this inside it · active      [REVOKE]
 *
 * A revoke is the owner's (one click in the Shell's dialog,
 * `DELETE /api/admin/grants … &target=`); it ends outstanding credentials at
 * once, and an embedded frame's sockets close. Granting stays where it
 * starts: the consuming app asks, the owner approves (or the CLI). DOM only;
 * the page wires `actions`.
 */

export interface AppAccessEntry {
  consumer: string;
  permission: string;
  target: string;
  grantedAt: number;
  /** `stale`: an installation changed; `refused`: the target no longer takes this level (embed: no opt-in). */
  state: 'active' | 'stale' | 'refused';
  hint?: string;
}

export interface AppAccessActions {
  revoke(entry: AppAccessEntry): void;
}

const LEVEL_TEXT: Record<string, { mine: string; theirs: string }> = {
  'apps.view': { mine: 'may read', theirs: 'may read this' },
  'apps.embed': { mine: 'may show inside it', theirs: 'may show this inside it' },
};

const STATE_TEXT: Record<AppAccessEntry['state'], string> = {
  active: 'active',
  stale: 'stale: reinstalled, does nothing until granted again',
  refused: 'refused by the target',
};

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The grants that involve `appId`: as the consuming app first, then as the target. */
export function accessOf(appId: string, entries: readonly AppAccessEntry[]): { mine: AppAccessEntry[]; theirs: AppAccessEntry[] } {
  const byTime = (a: AppAccessEntry, b: AppAccessEntry) => a.grantedAt - b.grantedAt;
  return {
    mine: entries.filter((e) => e.consumer === appId).sort(byTime),
    theirs: entries.filter((e) => e.target === appId && e.consumer !== appId).sort(byTime),
  };
}

/** One line of text for a grant, as the app `appId` sees it. */
export function accessText(appId: string, e: AppAccessEntry, names: Readonly<Record<string, string>> = {}): string {
  const level = LEVEL_TEXT[e.permission] ?? { mine: e.permission, theirs: `${e.permission} on this` };
  const name = (id: string) => names[id] ?? id;
  return e.consumer === appId ? `${level.mine} ${name(e.target)}` : `${name(e.consumer)} ${level.theirs}`;
}

/** Render `appId`'s access lines into `slot` (empty when no grant involves it). */
export function renderAppAccess(
  slot: HTMLElement, appId: string, entries: readonly AppAccessEntry[], actions: AppAccessActions,
  names: Readonly<Record<string, string>> = {},
): void {
  const doc = slot.ownerDocument;
  slot.replaceChildren();
  const { mine, theirs } = accessOf(appId, entries);
  const all = [...mine, ...theirs];
  if (all.length === 0) return;
  const panel = el(doc, 'div', 'aa-panel');
  panel.setAttribute('aria-label', 'Access between apps');
  all.forEach((e, i) => {
    const row = el(doc, 'div', 'aa-row');
    row.dataset['permission'] = e.permission;
    row.dataset['consumer'] = e.consumer;
    row.dataset['target'] = e.target;
    row.appendChild(el(doc, 'span', 'aa-label', i === 0 ? 'Access:' : ''));
    row.appendChild(el(doc, 'span', 'aa-what', accessText(appId, e, names)));
    const state = el(doc, 'span', `aa-state${e.state === 'active' ? '' : ' aa-warn'}`, STATE_TEXT[e.state] ?? e.state);
    state.title = [`${e.permission} · ${e.consumer} → ${e.target}`, `since ${new Date(e.grantedAt).toLocaleString()}`, e.hint ?? ''].filter(Boolean).join('\n');
    row.appendChild(state);
    const btn = el(doc, 'button', 'btn aa-revoke', 'REVOKE');
    btn.type = 'button';
    btn.dataset['variant'] = 'danger';
    btn.title = `Revoke ${e.permission} of ${e.consumer} for ${e.target}`;
    btn.addEventListener('click', () => { btn.disabled = true; actions.revoke(e); });
    row.appendChild(btn);
    panel.appendChild(row);
  });
  slot.appendChild(panel);
}
