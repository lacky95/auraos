// D94: a desktop/CLI update or rebuild prepares its infrastructure inputs before the desktop is touched
// (lib/plannedRestart.ts); inputs that can't be prepared refuse it, and a run that did not launch leaves none behind.
//
//   node tools/run-tests.mjs --only=shell
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SelfUpdater } from '@aura/core';
import { plannedRestart } from '../src/lib/plannedRestart.ts';

const data = mkdtempSync(join(tmpdir(), 'aura-planned-'));
process.env['AURA_DATA_DIR'] = data;
const P = SelfUpdater.prototype;
mock.method(P, 'probe', () => ({ ok: true }) as never);
mock.method(P, 'isRunning', () => false);
mock.method(P, 'preflight', () => ({ blockers: [] }) as never);
const start = mock.method(P, 'start', () => ({ ok: false, reason: 'not here' }) as never);

test('inputs that can\'t be prepared refuse the update and the rebuild before anything happens', async () => {
  mock.method(P, 'prepareBuild', async () => { throw Object.assign(new Error('credential system:INFRA_PROXY can\'t be resolved'), { code: 'infra-credential-unresolved' }); });
  for (const mode of ['update', 'rebuild'] as const) {
    const t0 = Date.now();
    const r = await plannedRestart({ mode });
    assert.ok(!r.ok);
    assert.equal(r.code, 'infra-credential-unresolved');
    assert.match(r.error, /nothing was changed: credential system:INFRA_PROXY/);
    assert.ok(Date.now() - t0 < 1_000, 'before the shells were told to get ready');
  }
  assert.equal(start.mock.callCount(), 0);
});

test('a run that does not launch removes the prepared run dir', async () => {
  const dir = join(data, 'run');
  mkdirSync(dir);
  mock.method(P, 'prepareBuild', async () => ({ file: join(dir, 'compose.build.yml'), dir }));
  const r = await plannedRestart({ mode: 'rebuild' }).catch((err: Error) => ({ ok: false as const, error: err.message }));
  assert.equal(r.ok, false);
  assert.equal(existsSync(dir), false);
});
