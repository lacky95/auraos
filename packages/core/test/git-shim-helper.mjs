// A `git` first on PATH that records the environment of every call and can be
// told to fail for one subcommand, then runs the real git. For the tests of
// what git gets (patches/gitEnv.ts) and of what happens when it fails.
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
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
  // Root may run git as the owner of a tree.
  chmodSync(dir, 0o755);
  writeFileSync(log, '');
  chmodSync(log, 0o666);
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
    const calls = (readFileSync(log, 'utf-8')).split('== call\n').slice(1)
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

/**
 * Name programs in a repository's own config for every way git starts one while reading: a clean filter, fsmonitor,
 * textconv, an external diff, gpg.program, hooks and the transport of a partial clone (a missing object is fetched). Each writes its name and uid. `ran()`: which did, as `name uid`.
 */
export function plantPrograms(repo) {
  const dir = mkdtempSync(join(tmpdir(), 'aura-planted-'));
  // Another user than the test's may run them, and must be able to leave its name.
  chmodSync(dir, 0o777);
  const log = join(dir, 'ran');
  const program = (name, body) => {
    writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $(id -u)" >> '${log}'\n${body}\n`, { mode: 0o755 });
    return join(dir, name);
  };
  const set = (k, v) => execFileSync('git', ['-C', repo, 'config', k, v]);
  set('filter.p.clean', program('filter', 'cat'));
  set('diff.p.textconv', program('textconv', 'cat "$1"'));
  set('diff.external', program('external', ''));
  set('core.fsmonitor', program('fsmonitor', ''));
  set('gpg.program', program('gpg', 'exit 1'));
  set('log.showSignature', 'true');
  set('core.repositoryFormatVersion', '1');
  set('extensions.partialClone', 'planted');
  set('remote.planted.url', dir);
  set('remote.planted.promisor', 'true');
  set('remote.planted.uploadpack', program('transport', 'exit 1'));
  set('core.hooksPath', dir);
  program('post-index-change', '');
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  appendFileSync(join(repo, '.git', 'info', 'attributes'), '* filter=p diff=p\n');
  return {
    reset: () => rmSync(log, { force: true }),
    ran: () => [...new Set((existsSync(log) ? readFileSync(log, 'utf-8') : '').split('\n').filter(Boolean))].sort(),
  };
}

/**
 * Make `trees` an author's own. The tests run as an ordinary user, whose trees they are already, and as root: then
 * they go to uid 4321, `top` lets that user reach them, and git's index is brought up to date as that user.
 */
export function toAuthor(top, ...trees) {
  if (process.getuid?.() !== 0) return;
  chmodSync(top, (statSync(top).mode & 0o7777) | 0o055);
  for (const tree of trees) {
    execFileSync('chown', ['-hR', '4321:4321', tree]);
    if (existsSync(join(tree, '.git'))) execFileSync('git', ['-C', tree, 'status'], { uid: 4321, gid: 4321, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: '/nonexistent' } });
  }
}

/** Replace HEAD with the same commit carrying a (bogus) signature. */
export function signHead(repo) {
  const run = (args, input) => execFileSync('git', ['-C', repo, ...args], { input }).toString();
  const [head, ...body] = run(['cat-file', 'commit', 'HEAD']).split('\n\n');
  const signed = `${head}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n bogus\n -----END PGP SIGNATURE-----\n\n${body.join('\n\n')}`;
  run(['update-ref', 'HEAD', run(['hash-object', '-t', 'commit', '-w', '--stdin'], signed).trim()]);
}

/**
 * Who writes to `parent` exchanges `<parent>/<name>/d` for a link to a directory elsewhere, as soon as somebody
 * begins to delete in it. `lost()`: how many files elsewhere are gone. Await it before the removal.
 */
export async function exchangeDuringRemoval(parent, name) {
  const COUNT = 1500;
  const elsewhere = mkdtempSync(join(tmpdir(), 'aura-elsewhere-'));
  const doomed = join(parent, name, 'd'), link = join(parent, 'exchanged');
  for (let i = 0; i < COUNT; i++) {
    mkdirSync(join(elsewhere, `k${i}`)); writeFileSync(join(elsewhere, `k${i}`, 'f'), '');
    mkdirSync(join(doomed, `k${i}`), { recursive: true });
  }
  symlinkSync(elsewhere, link);
  // renameat2(RENAME_EXCHANGE), by a process inside the tree: moving it away first changes nothing.
  const child = spawn('perl', ['-e', '$|=1; ($a, $b, $n) = @ARGV; print "go"; while (opendir(D, $a)) { $c = () = readdir(D); closedir D; '
    + `if ($c < ${COUNT + 2}) { syscall($n + 0, -100, $a, -100, $b, 2); last } }`, 'd', link, process.arch === 'arm64' ? '276' : '316'], { cwd: join(parent, name), stdio: ['ignore', 'pipe', 'inherit'] });
  const done = new Promise((r) => { child.on('exit', r); });
  await new Promise((r) => { child.stdout.once('data', r); });
  return { lost: async () => { await done; rmSync(link, { recursive: true, force: true }); return COUNT - readdirSync(elsewhere).filter((k) => existsSync(join(elsewhere, k, 'f'))).length; } };
}
