/**
 * Valkey keys the `app-hosts` module owns (D97 A3, `kv-owner`): App Host
 * records, installations and host claims (`AppHostRegistry`). The `grant:`
 * keys it mentions belong to `auth` (review misalignment 3: a reference in a
 * comment, no access). A contract leaf.
 */
export const APP_HOSTS_KV_PREFIXES = ['apphost:', 'hosts:'] as const;

/** Where an installation's record lives (named by the D64 options registry for `app-run-as`). */
export const APP_INSTALLATION_KEY_DOC = 'apphost:install:<installationId>';

/** The accepted manifest hosts set (AppHostRegistry), as the D64 options registry names it. */
export const APP_MANIFEST_HOSTS_KEY = 'apphost:manifest-hosts';
/** One scanned App Host key of a user-id re-key: a string's value, or a hash's fields. */
export type AppHostUserEntry =
  | { key: string; type: 'string'; value: string }
  | { key: string; type: 'hash'; fields: Readonly<Record<string, string>> };

/** What replaces one entry: the old key is deleted, then `key` written (`from === key`: rewritten in place). */
export type AppHostUserWrite =
  | { from: string; key: string; type: 'string'; value: string }
  | { from: string; key: string; type: 'hash'; fields: Record<string, string> };

/**
 * D116 M2 (the owner's `default` → UUIDv7): the App Host keys that name `fromId` as their user, rewritten
 * for `toId`. Data in, data out (like auth's `rekeyUserGrants`): the user-id migration writes the result in
 * its one transaction, so an installation is never bound under both ids. The formats (`AppHostRegistry.ts`):
 *   apphost:bind:<scope>:<userId>:<appId>   renamed; the value (the installation id) unchanged
 *   apphost:install:<id>                    `userId`
 *   apphost:hosts:<id>                      the field `user:<userId>` and its record's `instanceScope.userId`
 *   apphost:label:<label>                   `scopeKey` `user:<userId>` (a tombstone names no user)
 * Every other user's entries, and every other key, are left out (unchanged). A hosts hash that already
 * holds the new id's scope throws (the caller refuses; a bind key's target is the caller's check).
 */
export function rekeyAppHostUser(entries: Iterable<AppHostUserEntry>, fromId: string, toId: string): AppHostUserWrite[] {
  const fromScope = `user:${fromId}`;
  const toScope = `user:${toId}`;
  const parse = (raw: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(raw) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
    } catch { return null; }
  };
  const rescoped = (rec: Record<string, unknown>): Record<string, unknown> | null => {
    const s = rec.instanceScope as { kind?: unknown; userId?: unknown } | undefined;
    return s?.kind === 'user' && s.userId === fromId ? { ...rec, instanceScope: { ...s, userId: toId } } : null;
  };
  const out: AppHostUserWrite[] = [];
  for (const e of entries) {
    if (e.type === 'string') {
      const bind = /^apphost:bind:([^:]+):([^:]+):(.+)$/.exec(e.key);
      if (bind) {
        if (bind[2] === fromId) out.push({ from: e.key, key: `apphost:bind:${bind[1]}:${toId}:${bind[3]}`, type: 'string', value: e.value });
        continue;
      }
      const rec = parse(e.value);
      if (!rec) continue;
      if (e.key.startsWith('apphost:install:') && rec.userId === fromId) {
        out.push({ from: e.key, key: e.key, type: 'string', value: JSON.stringify({ ...rec, userId: toId }) });
      } else if (e.key.startsWith('apphost:label:') && rec.scopeKey === fromScope) {
        out.push({ from: e.key, key: e.key, type: 'string', value: JSON.stringify({ ...rec, scopeKey: toScope }) });
      }
      continue;
    }
    if (!e.key.startsWith('apphost:hosts:')) continue;
    if (fromScope in e.fields && toScope in e.fields) throw new Error(`${e.key} holds hosts for both ${fromScope} and ${toScope}`);
    let changed = false;
    const fields: Record<string, string> = {};
    for (const [f, raw] of Object.entries(e.fields)) {
      const rec = parse(raw);
      const next = rec && rescoped(rec);
      if (f !== fromScope && !next) { fields[f] = raw; continue; }
      changed = true;
      fields[f === fromScope ? toScope : f] = next ? JSON.stringify(next) : raw;
    }
    if (changed) out.push({ from: e.key, key: e.key, type: 'hash', fields });
  }
  return out;
}
