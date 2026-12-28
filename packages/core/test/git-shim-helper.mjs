// A `git` first on PATH that records the environment of every call and can be
// told to fail for one subcommand, then runs the real git. For the tests of
// what git gets (patches/gitEnv.ts) and of what happens when it fails.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DUMMY = {
  AURA_CONTEXT_KEY: 'dummy-context-key', AURA_INSTANCE_TOKEN: 'dummy-token', SOME_APP_SECRET: 'dummy-secret',
  HTTPS_PROXY: 'http://proxy.test:3128', no_proxy: 'internal.test', SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt', GIT_CONFIG_SYSTEM: '/dev/null',
};

/** Run `fn` with the shim and the dummy variables set: what each git call got, as `{ NAME: value }`, and `fn`'s result. */
export async function withGitShim(fn, { fail = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aura-gitshim-'));
  const log = join(dir, 'env.log');
  const real = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
  writeFileSync(join(dir, 'git'), `#!/bin/sh
{ echo '== call'; env; } >> '${log}'
for a in "$@"; do if [ -n '${fail}' ] && [ "$a" = '${fail}' ]; then echo 'fatal: shim' >&2; exit 128; fi; done
exec '${real}' "$@"
`);
  chmodSync(join(dir, 'git'), 0o755);
  const set = { ...DUMMY, PATH: `${dir}:${process.env.PATH}` };
  const before = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
  Object.assign(process.env, set);
  try {
    const result = await fn();
    const calls = (existsSync(log) ? readFileSync(log, 'utf-8') : '').split('== call\n').slice(1)
      .map((c) => Object.fromEntries(c.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])));
    return { result, calls };
  } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

/** What is wrong with the calls' environments: a secret in one, or a setting git needs missing. Empty when all is well. */
export function envFaults(calls) {
  const out = new Set(calls.length ? [] : ['git was not called']);
  for (const c of calls) {
    for (const k of ['AURA_CONTEXT_KEY', 'AURA_INSTANCE_TOKEN', 'SOME_APP_SECRET']) if (k in c) out.add(`${k} reaches git`);
    for (const k of ['PATH', 'HOME', 'HTTPS_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'GIT_CONFIG_SYSTEM', 'GIT_TERMINAL_PROMPT']) if (!(k in c)) out.add(`${k} is missing`);
  }
  return [...out];
}
