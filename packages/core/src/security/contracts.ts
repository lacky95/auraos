/**
 * Leaf contracts of the `security` module (D97: imports no other core module
 * at runtime), for modules that must not import the options registry
 * (auth's GrantStore would close an auth <-> security cycle).
 */
/**
 * D120 invariant: the Context key names a per-installation Context key grant
 * (`context.key:<KEY|PREFIX_*>`) never reaches. A wildcard never matches one,
 * and neither an exact grant nor a wildcard selector may name one: the
 * kernel's own env (`AURA_*`, `APP_*`, `OS_API_BASE`, the identity and the
 * process env a spawn sets) and loader/runtime hooks (`LD_*`, `NODE_OPTIONS`,
 * …). An entry ending in `_` is a prefix, every other entry one exact name.
 */
export const CONTEXT_PROTECTED_KEYS_INVARIANT = 'inv.context-protected-keys';
export const CONTEXT_PROTECTED_KEYS: readonly string[] = Object.freeze([
  'AURA_', 'APP_', 'LD_', 'DOCKER_',
  'OS_API_BASE', 'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'HOSTNAME', 'PWD', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL',
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_ENV', 'PORT', 'TMPDIR',
]);

/** Whether a Context key name is protected (D120, `inv.context-protected-keys`). */
export function isProtectedContextKey(key: string): boolean {
  return CONTEXT_PROTECTED_KEYS.some((p) => (p.endsWith('_') ? key.startsWith(p) : key === p));
}
