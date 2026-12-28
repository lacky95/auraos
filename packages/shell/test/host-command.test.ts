/**
 * The host commands the shell shows: with this installation's container name for the owner, without it on a page or
 * answer anyone can get (lib/hostCommand.ts, core `hostShellCommand`).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

process.env['AURA_DATA_DIR'] = '/nonexistent';
process.env['AURA_SYSTEM_ID'] = '11111111-2222-4333-8444-555555555555'; // scope 6cd3d3e7 (core test vectors)

const { hostCommand, hostLogs } = await import('../src/lib/hostCommand.ts');
const { authNotice } = await import('../src/lib/authSurface.ts');
const { POLICY_RECOVERY } = await import('../src/lib/securityOptions.ts');

test('the owner\'s texts name this installation\'s container', () => {
  assert.equal(hostCommand('aura mode developer'), 'docker exec -it aura-6cd3d3e7-shell aura mode developer');
  assert.equal(hostLogs(), 'docker logs aura-6cd3d3e7-shell');
  for (const n of ['setup', 'reset', 'reset-sessions-kept'] as const) {
    assert.match(authNotice(n).text, /\. If this was not you, reset the password from the host: docker exec -it aura-6cd3d3e7-shell aura user reset-password <username>$/);
  }
  assert.match(POLICY_RECOVERY('tampered'), /on the host: docker exec -it aura-6cd3d3e7-shell aura admin security reconfirm; `aura root` is off/);
});

test('the setup page (no login) and the accounts refusal (any caller) show the command without the scope', () => {
  const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');
  const page = read('desktop-pages/setup.astro');
  assert.match(page, /core\.hostShellCommand\('aura setup-code'\)/);
  assert.match(page, /core\.hostShellCommand\('aura user reset-password <username>'\)/);
  assert.match(read('lib/usersAdmin.ts'), /core\.hostShellCommand\('aura admin user …'\)/);
  for (const src of [page, read('lib/usersAdmin.ts')]) assert.doesNotMatch(src, /hostCommand\.(?:ts|js)|ownScope|deriveScope/);
});
