/**
 * The pure side of the launcher tags (lib/launcherTags.ts is the live store):
 * the stored shape, its normalization and the operations, each returning a
 * new value (or the same one when nothing changes).
 *
 * Pref `launcher-tags` (D4):
 *   `{ tags: string[]; assigned: Record<appId, string[]>; order?: string[] }`
 *   • `tags`: the user's tags, in display order among themselves.
 *   • `assigned`: each app's user tags.
 *   • `order` (optional, owner 2026-12-30): the strip order the user dragged,
 *     built-in and user tags alike, by name. Names it doesn't know are
 *     skipped (an uninstalled category keeps its place for when it returns);
 *     tags it doesn't name follow in the default order. A document without
 *     it shows the default order, so older values keep working.
 */

export interface UserTags {
  tags: string[];
  assigned: Record<string, string[]>;
  order?: string[];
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
/** Cap on stored `order` entries, so remembered names can't pile up. */
const ORDER_MAX = 200;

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
  const o = (v && typeof v === 'object' ? v : {}) as { tags?: unknown; assigned?: unknown; order?: unknown };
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
  if (!Array.isArray(o.order)) return { tags, assigned };
  const order = [...new Set(o.order.filter((t): t is string => typeof t === 'string').map(cleanTagName).filter(Boolean))].slice(0, ORDER_MAX);
  return { tags, assigned, order };
}

// ── Strip order ────────────────────────────────────────────────────────

/**
 * `defaults` (every tag the strip shows, in default order) rearranged by
 * `order`: the names it lists first, in its order, then the rest of
 * `defaults` as they were. Names in `order` that `defaults` lacks are skipped.
 */
export function mergeOrder(defaults: readonly string[], order: readonly string[] | undefined): string[] {
  if (!order?.length) return [...defaults];
  const shown = new Set(defaults);
  const head = [...new Set(order)].filter((t) => shown.has(t));
  const placed = new Set(head);
  return [...head, ...defaults.filter((t) => !placed.has(t))];
}

/** `list` with the item at `from` moved to index `to` (clamped). */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const [it] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(to, out.length)), 0, it!);
  return out;
}

/**
 * The strip's tags in display order: the built-in tags the shown apps have
 * (`builtins`, in their default order), then the user's, rearranged by the
 * stored `order`.
 */
export function stripOrder(s: UserTags, builtins: readonly string[]): string[] {
  return mergeOrder([...builtins, ...s.tags], s.order);
}

/**
 * Moves `tag` to index `to` of the strip (`stripOrder(s, builtins)`). The
 * stored `order` becomes the new strip plus the names it held that are not
 * shown now; `tags` follows, so the user tags keep the same order among
 * themselves for a reader that ignores `order`.
 */
export function placeTag(s: UserTags, builtins: readonly string[], tag: string, to: number): UserTags {
  const strip = stripOrder(s, builtins);
  const from = strip.indexOf(tag);
  if (from < 0) return s;
  const next = moveItem(strip, from, to);
  if (next.every((t, i) => t === strip[i])) return s;
  const shown = new Set(next);
  const order = [...next, ...(s.order ?? []).filter((t) => !shown.has(t))].slice(0, ORDER_MAX);
  const rank = new Map(next.map((t, i) => [t, i]));
  const tags = [...s.tags].sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
  return { ...s, tags, order };
}

/** Moves `tag` one place left (-1) or right (1) in the strip. */
export function moveTag(s: UserTags, builtins: readonly string[], tag: string, dir: -1 | 1): UserTags {
  const at = stripOrder(s, builtins).indexOf(tag);
  return at < 0 || at + dir < 0 ? s : placeTag(s, builtins, tag, at + dir);
}

// ── User tag operations ────────────────────────────────────────────────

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
  if (!s.order) return { tags, assigned };
  // A merge keeps the target's place; a plain rename keeps the tag's.
  const order = merge ? s.order.filter((t) => t !== from) : s.order.map((t) => (t === from ? target : t));
  return { tags, assigned, order };
}

export function deleteTag(s: UserTags, tag: string): UserTags {
  const assigned: Record<string, string[]> = {};
  for (const [id, list] of Object.entries(s.assigned)) {
    const left = list.filter((t) => t !== tag);
    if (left.length) assigned[id] = left;
  }
  const tags = s.tags.filter((t) => t !== tag);
  return s.order ? { tags, assigned, order: s.order.filter((t) => t !== tag) } : { tags, assigned };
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
  return { ...s, tags, assigned: mine.includes(tag) ? s.assigned : { ...s.assigned, [appId]: [...mine, tag] } };
}
