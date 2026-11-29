/**
 * Valkey keys the `catalog` module owns (D97 A3, `kv-owner`): the persisted
 * enable state of installed apps (`os:app-enabled`, Phase 6 K). Others read
 * it through the catalog (`isEnabled`, `getEnabledState`). A contract leaf.
 */
export const CATALOG_KV_PREFIXES = ['os:app-enabled'] as const;

/** `os:app-enabled`: `{ appId -> enabled }`, only explicit `false` flags mean disabled. */
export const ENABLED_KEY = { ns: 'os', key: 'app-enabled' } as const;
