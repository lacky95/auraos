/**
 * Launcher tags (owner decision D1):
 *
 *   • Built-in tags come from the manifest `category`, shown with a readable
 *     name. Read-only: they can't be renamed, deleted, moved or assigned.
 *   • User tags are the per-user pref `launcher-tags` (D4):
 *     `{ tags: string[]; assigned: Record<appId, string[]> }`, `tags` in
 *     display order. Rename (onto an existing tag only after the user's yes:
 *     a merge), delete, move, and per-app checkboxes.
 *
 * Boot data is the launcher's SSR blob `#launcher-tags-state`
 * ({ value, userId }); other tabs follow through `kv:changed`.
 */
import { putUserPref, watchUserPref } from './userPrefSync.ts';

export const LAUNCHER_TAGS_PREF = 'launcher-tags';

export interface UserTags {
  tags: string[];
  assigned: Record<string, string[]>;
}

/** Manifest category → built-in tag, in strip order. */
export const BUILTIN_TAGS: ReadonlyArray<readonly [category: string, label: string]> = [
  ['system', 'System'],
  ['developer', 'Development'],
  ['productivity', 'Productivity'],
  ['communication', 'Communication'],
  ['media', 'Media'],
  ['game', 'Games'],
  ['utility', 'Utilities'],
];
const BUILTIN_LABEL = new Map(BUILTIN_TAGS);
const BUILTIN_NAMES = new Set(BUILTIN_TAGS.map(([, l]) => l.toLowerCase()));

export function builtinTag(category: string): string {
  return BUILTIN_LABEL.get(category) ?? category.charAt(0).toUpperCase() + category.slice(1);
}
export function isBuiltinTag(tag: string): boolean {
  return BUILTIN_NAMES.has(tag.toLowerCase());
}
/** Trimmed, single spaces: how a typed tag name is stored. */
export function cleanTagName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').slice(0, 24);
}

/** A stored value made safe: unknown shapes become empty, duplicates go. */
export function normalizeUserTags(v: unknown): UserTags {
  const o = (v && typeof v === 'object' ? v : {}) as { tags?: unknown; assigned?: unknown };
  const tags = Array.isArray(o.tags)
    ? [...new Set(o.tags.filter((t): t is string => typeof t === 'string').map(cleanTagName).filter((t) => t && !isBuiltinTag(t)))]
    : [];
  const assigned: Record<string, string[]> = {};
  if (o.assigned && typeof o.assigned === 'object') {
    for (const [id, list] of Object.entries(o.assigned as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const mine = [...new Set(list.filter((t): t is string => typeof t === 'string' && tags.includes(t)))];
      if (mine.length) assigned[id] = mine;
    }
  }
  return { tags, assigned };
}

// ── Pure operations (return a new value) ───────────────────────────────

/** The user tag `name` stands for, whatever its capitalization (`not` skipped). */
export function existingUserTag(s: UserTags, name: string, not = ''): string {
  const n = cleanTagName(name).toLowerCase();
  return s.tags.find((t) => t !== not && t.toLowerCase() === n) ?? '';
}

/** Renames `from` to `to`; onto an existing tag the two merge (ask first). */
export function renameTag(s: UserTags, from: string, to: string): UserTags {
  const target = existingUserTag(s, to, from) || cleanTagName(to);
  if (!target || target === from || isBuiltinTag(target)) return s;
  const merge = s.tags.includes(target);
  const tags = merge ? s.tags.filter((t) => t !== from) : s.tags.map((t) => (t === from ? target : t));
  const assigned: Record<string, string[]> = {};
  for (const [id, list] of Object.entries(s.assigned)) assigned[id] = [...new Set(list.map((t) => (t === from ? target : t)))];
  return { tags, assigned };
}

export function deleteTag(s: UserTags, tag: string): UserTags {
  const assigned: Record<string, string[]> = {};
  for (const [id, list] of Object.entries(s.assigned)) {
    const left = list.filter((t) => t !== tag);
    if (left.length) assigned[id] = left;
  }
  return { tags: s.tags.filter((t) => t !== tag), assigned };
}

export function moveTag(s: UserTags, tag: string, dir: -1 | 1): UserTags {
  const i = s.tags.indexOf(tag);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= s.tags.length) return s;
  const tags = [...s.tags];
  [tags[i], tags[j]] = [tags[j]!, tags[i]!];
  return { ...s, tags };
}

export function toggleTag(s: UserTags, appId: string, tag: string): UserTags {
  if (!s.tags.includes(tag)) return s;
  const mine = s.assigned[appId] ?? [];
  const next = mine.includes(tag) ? mine.filter((t) => t !== tag) : [...mine, tag];
  const assigned = { ...s.assigned };
  if (next.length) assigned[appId] = next; else delete assigned[appId];
  return { ...s, assigned };
}

/** Gives `appId` the tag `name`, creating it unless it exists (any capitalization). */
export function addTag(s: UserTags, appId: string, name: string): UserTags {
  const clean = cleanTagName(name);
  if (!clean || isBuiltinTag(clean)) return s;
  const tag = existingUserTag(s, clean) || clean;
  const tags = s.tags.includes(tag) ? s.tags : [...s.tags, tag];
  const mine = s.assigned[appId] ?? [];
  return { tags, assigned: mine.includes(tag) ? s.assigned : { ...s.assigned, [appId]: [...mine, tag] } };
}

// ── Live store ─────────────────────────────────────────────────────────

type Listener = (s: UserTags) => void;
const listeners = new Set<Listener>();
let state: UserTags = { tags: [], assigned: {} };
let started = false;

function start(): void {
  if (started) return;
  started = true;
  let userId: string | null = null;
  const el = document.getElementById('launcher-tags-state');
  if (el?.textContent) {
    try {
      const boot = JSON.parse(el.textContent) as { value?: unknown; userId?: unknown };
      state = normalizeUserTags(boot.value);
      userId = typeof boot.userId === 'string' ? boot.userId : null;
    } catch { /* empty tags */ }
  }
  watchUserPref(LAUNCHER_TAGS_PREF, userId, (value) => {
    const next = normalizeUserTags(value);
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    for (const fn of listeners) fn(state);
  });
}

export function getUserTags(): UserTags {
  start();
  return state;
}

/** Applies an operation, stores the result and tells the listeners. */
export function updateUserTags(op: (s: UserTags) => UserTags): UserTags {
  start();
  const next = op(state);
  if (next === state) return state;
  state = next;
  for (const fn of listeners) fn(state);
  void putUserPref(LAUNCHER_TAGS_PREF, state);
  return state;
}

export function onUserTags(fn: Listener): () => void {
  start();
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
