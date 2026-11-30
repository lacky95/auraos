// D117.3 (owner Q7): tool grants are enforced or no tools are given. The
// legacy symlink mode (the whole store at /aura/all-tools, grants advisory)
// is never picked automatically: a volume that can't hardlink, or a mirror
// that is not ready, refuses a start with tool grants
// (tool-allowlist-unenforceable, D105) and leaves nothing runnable behind.
// @security-test inv.tool-grants-enforced
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  provisionAllowlist, currentToolsMode, toolAllowlistProblem, toolchainMirrorBin, ToolAllowlistUnenforceable,
} from '../dist/app-manager/tool-provision.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'aura-tools-enf-'));

test('the runners always build hardlink-mode args: the whole store is never mounted automatically', () => {
  const dataDir = tmp();
  assert.equal(currentToolsMode(dataDir), 'hardlink');
  assert.equal(toolAllowlistProblem(dataDir), 'mirror-empty');
});

test('a mirror that is not ready refuses a start with tool grants (D105), never a fallback', () => {
  const dataDir = tmp();
  const dir = join(dataDir, 'aura', 'runtime', 'inst-1', 'tools');
  assert.throws(() => provisionAllowlist({ dataDir, dir, tools: ['git'], legacyStoreBin: toolchainMirrorBin(dataDir) }), (e) => {
    assert.ok(e instanceof ToolAllowlistUnenforceable);
    assert.deepEqual([e.status, e.code, e.body.category, e.problem], [503, 'tool-allowlist-unenforceable', 'enforcement-failed', 'mirror-empty']);
    assert.ok(e.message.includes(dataDir), 'names the affected volume');
    return true;
  });
});

test('a refused refresh leaves nothing runnable behind (a revoke on a broken volume still removes access)', () => {
  const dataDir = tmp();
  const dir = join(dataDir, 'aura', 'runtime', 'inst-2', 'tools');
  mkdirSync(join(dir, '.bin'), { recursive: true });
  writeFileSync(join(dir, 'git'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(dir, '.bin', 'git'), 'ELF', { mode: 0o755 });
  assert.throws(() => provisionAllowlist({ dataDir, dir, tools: ['git'], legacyStoreBin: toolchainMirrorBin(dataDir) }), ToolAllowlistUnenforceable);
  assert.deepEqual(readdirSync(dir), ['.bin']);
  assert.deepEqual(readdirSync(join(dir, '.bin')), []);
});

test('an app without tool grants starts with an empty allowlist', () => {
  const dataDir = tmp();
  const dir = join(dataDir, 'aura', 'runtime', 'inst-3', 'tools');
  const res = provisionAllowlist({ dataDir, dir, tools: [], legacyStoreBin: toolchainMirrorBin(dataDir) });
  assert.equal(res.mode, 'hardlink');
  assert.deepEqual(res.linked, []);
  assert.ok(existsSync(dir));
});

test('OD2: a system app (the System Terminal, tools *) is refused the same way; no exception', () => {
  const dataDir = tmp();
  const dir = join(dataDir, 'aura', 'runtime', 'com.aura.terminal-1', 'tools');
  assert.throws(() => provisionAllowlist({ dataDir, dir, tools: ['*'], legacyStoreBin: toolchainMirrorBin(dataDir) }), ToolAllowlistUnenforceable);
});

test('OD2: the no-hardlinks refusal names the volume and the missing filesystem capability', () => {
  const e = new ToolAllowlistUnenforceable('no-hardlinks', '/data');
  assert.match(e.message, /data volume \(\/data\) does not support hardlinks/);
  assert.ok(e.body.hint);
});

test('a ready mirror hardlinks the granted tool only', () => {
  const dataDir = tmp();
  const bin = toolchainMirrorBin(dataDir);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'git'), 'ELF git', { mode: 0o755 });
  writeFileSync(join(bin, 'curl'), 'ELF curl', { mode: 0o755 });
  assert.equal(toolAllowlistProblem(dataDir), null);
  const dir = join(dataDir, 'aura', 'runtime', 'inst-4', 'tools');
  const res = provisionAllowlist({ dataDir, dir, tools: ['git'], legacyStoreBin: bin });
  assert.equal(res.mode, 'hardlink');
  assert.deepEqual(res.linked, ['git']);
});
