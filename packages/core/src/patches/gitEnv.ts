/**
 * The environment of a git call in a tree an app or its author can write.
 *
 * Such a tree's `.git/config` can name commands (clean filters, textconv,
 * fsmonitor, hooks) that git runs with git's own environment, and the shell's
 * holds secrets (`AURA_CONTEXT_KEY`, tokens). So git gets these names and
 * nothing else: what it needs to run, and the proxy, CA and mirror settings
 * of the infrastructure configuration (os/infra/adapters), so a fetch still
 * works in a restricted network. A leaf: it imports nothing.
 */
const KEPT = [
  'PATH', 'HOME', 'XDG_CONFIG_HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'GIT_CONFIG_SYSTEM',
] as const;

/** Read at each call: the kernel follows a changed infrastructure config in `process.env`. `also`: further names to keep. */
export function gitEnv(also: readonly string[] = []): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of [...KEPT, ...also]) if (process.env[k] !== undefined) out[k] = process.env[k];
  // Nobody can answer a credential prompt.
  return { ...out, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
}
