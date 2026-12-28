// The source half of `aura dev publish` (commands/dev-source.ts `pushSource`):
// what is checked for runtime data and secrets before anything is pushed.
//
//   pnpm --filter @aura/cli test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pushSource } from '../src/commands/dev-source.js';
import { lintTrackedRuntimeData } from '../src/lib/apphost-lint.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
  { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

function app(): { dir: string; remote: string } {
  const root = mkdtempSync(join(tmpdir(), 'aura-devpublish-'));
  const dir = join(root, 'app'), remote = join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(join(dir, 'app.manifest.json'), JSON.stringify({ id: 'com.example.pub', name: 'Pub', version: '1.0.0' }));
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'one');
  return { dir, remote };
}

/** What `fail` printed, or null when the push went through. */
function pushError(dir: string, remote: string): string | null {
  const { exit } = process, { error } = console;
  const said: string[] = [];
  console.error = (m: string) => { said.push(m); };
  process.exit = (() => { throw new Error('exit'); }) as never;
  try { pushSource(dir, remote, () => {}); return null; }
  catch (err) { if ((err as Error).message !== 'exit') throw err; return said.join('\n'); }
  finally { process.exit = exit; console.error = error; }
}

test('dev publish: tags are pushed, so a secret only a tag has refuses the push; an ordinary tagged app goes out', () => {
  const { dir, remote } = app();
  git(dir, 'tag', 'v1.0.0');
  assert.equal(pushError(dir, remote), null);
  assert.equal(git(remote, 'tag'), 'v1.0.0');

  git(dir, 'checkout', '-q', '--detach');
  writeFileSync(join(dir, 'secrets.json'), '{}');
  git(dir, 'add', 'secrets.json'); git(dir, 'commit', '-qm', 'oops'); git(dir, 'tag', 'old'); git(dir, 'checkout', '-q', 'main');
  assert.match(pushError(dir, remote) ?? '', /dev publish refused: com\.example\.pub has 1 tracked file.*secrets\.json/);
  assert.equal(git(remote, 'tag'), 'v1.0.0', 'nothing more was pushed');
});

test('a repository git cannot read: validate warns', () => {
  const { dir } = app();
  rmSync(join(dir, '.git', 'HEAD'));
  const [f, ...rest] = lintTrackedRuntimeData(dir, 'com.example.pub');
  assert.equal(rest.length, 0);
  assert.equal(f?.severity, 'warn');
  assert.match(f?.message ?? '', /git could not read its tracked files/);
});
