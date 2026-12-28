// D80 Option A (owner decision 2026-12-07): the notices of the mode switch state the ACTUAL restart scope
// (lib/modeSwitchNotice.ts, from core lifecycle.modeSwitchRestartScope()), in three places:
//   1. before Developer Mode is turned on (the approval's details, Settings at the button and its confirmation, the CLI);
//   2. in Developer Mode, right at the switch-back button (Settings);
//   3. before the switch back runs: an explicit confirmation listing what restarts (Settings' confirm step, then
//      the owner's approval, unchanged: fresh password for convert and developer).
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { enableNotice, scopeLines, switchBackNotice } from '../src/lib/modeSwitchNotice.ts';

const scope = {
  complete: true,
  entries: [
    { instanceId: 'com.aura.counter-233', appId: 'com.aura.counter', kind: 'app' as const, reason: 'developer-mounts' as const, writable: true },
    { instanceId: 'com.aura.terminal-278', appId: 'com.aura.terminal', owner: 'default', kind: 'session' as const, reason: 'developer-mounts' as const, writable: false },
    { instanceId: 'io.proot-1', appId: 'io.proot', kind: 'app' as const, reason: 'kernel-restart' as const, writable: false },
  ],
};

test('the scope lines name every affected session and app, sessions first, writable mounts marked', () => {
  const l = scopeLines(scope);
  assert.match(l[0]!, /^Terminal sessions that end and restart \(1\): com\.aura\.terminal-278 \(a Terminal: its sessions end\)/);
  assert.match(l[1]!, /^Apps that restart \(1\): com\.aura\.counter-233, writable checkout mount/);
  assert.match(l[2]!, /^Restart with AuraOS itself \(1\): io\.proot-1/);
});

test('nothing affected says so; an unreadable or incomplete scope never claims "nothing"', () => {
  assert.deepEqual(scopeLines({ complete: true, entries: [] }), ['No app or Terminal session runs with Developer mounts right now: nothing else restarts.']);
  assert.match(scopeLines(null).join(' '), /could not be listed: every app and Terminal session may restart/);
  assert.match(scopeLines({ complete: false, entries: [] }).join(' '), /more may restart/);
});

test('enable: returning to Normal mode restarts the affected apps and sessions (lifecycle, no host reboot, data kept)', () => {
  const n = enableNotice(scope).join(' ');
  assert.match(n, /Returning to Normal mode later \(Settings TURN OFF, aura mode normal, or aura mode normal --convert\) restarts every app and Terminal session that runs with Developer mounts/);
  assert.match(n, /no host reboot; app data is kept/);
  assert.match(n, /com\.aura\.terminal-278/);
});

test('switch back: convert lists the restarts and the success rule; recording Normal mode says nothing restarts now', () => {
  const c = switchBackNotice(scope, true).join(' ');
  assert.match(c, /read-only release mounts/);
  assert.match(c, /com\.aura\.counter-233, writable checkout mount/);
  assert.match(c, /successful only when no Developer mount is left/);
  // D80/D57 Option A (owner 2026-12-07): turning Developer Mode off in a checkout install restarts the workloads
  // with a WRITABLE checkout mount (read-only code afterwards); never only recorded; no conversion.
  const r = switchBackNotice(scope, false).join(' ');
  assert.match(r, /stays a checkout install/);
  assert.match(r, /writable checkout mount restarts through its normal lifecycle with its code read-only/);
  assert.match(r, /Apps that restart \(1\): com\.aura\.counter-233, writable checkout mount/);
  assert.doesNotMatch(r, /com\.aura\.terminal-278|io\.proot-1/, 'read-only binds and the kernel do not restart on this path');
  assert.match(r, /reported off only when no writable checkout mount is left/);
  const off = switchBackNotice(scope, false, true).join(' ');
  assert.match(off, /Developer Mode is off already, and stays off/);
  assert.doesNotMatch(off, /it stays on/);
});

test('D80/D57 route: switching off in a checkout install enforces read-only code, verified; not safe = the recorded mode back + D105 refusal', () => {
  const src = readFileSync(new URL('../src/pages/api/admin/system-mode.ts', import.meta.url), 'utf8');
  const off = src.slice(src.indexOf("const detached = await detachWorkspaceMounts();"));
  const at = (x: string) => off.indexOf(x);
  assert.ok(at("writeSystemMode('normal')") < at('lifecycle.enforceReadOnlyCode()'), 'recorded, then enforced');
  // What is put back, and the answers, run in system-mode.test.ts.
  assert.ok(at("restart.state !== 'safe'") < at('writeSystemMode(before.configured ??'), 'not safe: the recorded mode is put back');
  assert.match(off, /\}, 409\);/, 'a refusal, never ok');
  assert.ok(at('writeSystemMode(before.configured ??') < at('return json({ ok: true'), 'success only after the verification');
  assert.doesNotMatch(off.slice(0, at('return json({ ok: true')), /postConvert|moveToDevBranch/, 'no silent conversion; checkout changes untouched');
});

// Owner D80 fault point Option A (2026-12-07): no product fault hook, so the failed-transition semantics of this
// route are pinned here. Never a false Normal: a restart that throws is 'unknown' (never safe), every non-safe
// state puts the recorded mode back and refuses, and the only success response is the one after the safe check.
test('D80/D57 route never reports Normal falsely: a throwing restart is unknown, the one ok:true sits behind the safe check', () => {
  const src = readFileSync(new URL('../src/pages/api/admin/system-mode.ts', import.meta.url), 'utf8');
  const off = src.slice(src.indexOf('const detached = await detachWorkspaceMounts();'), src.indexOf('export const POST'));
  const at = (x: string) => off.indexOf(x);
  const caught = off.slice(at('catch (err)'), at("if (restart.state !== 'safe')"));
  assert.ok(at('catch (err)') > at('lifecycle.enforceReadOnlyCode()') && caught.length > 0, 'the restart is guarded');
  assert.match(caught, /state: 'unknown'/, 'a throwing restart is unknown');
  assert.doesNotMatch(caught, /state: 'safe'/, 'never safe by default');
  assert.match(caught, /error: 'mode-switch-unverified'/, 'with a D105 body');
  assert.equal(off.split('ok: true').length - 1, 1, 'exactly one success response');
  const refusal = off.slice(at("if (restart.state !== 'safe')"), at('return json({ ok: true'));
  assert.match(refusal, /writeSystemMode\(before\.configured \?\? 'normal'\)[\s\S]*ok: false[\s\S]*mode: back\.mode[\s\S]*\}, 409\);/, 'refusal: the recorded mode back, its mode returned, 409');
  assert.doesNotMatch(refusal, /ok: true/);
  assert.equal(off.split("writeSystemMode('normal')").length - 1, 1, 'Normal is recorded once, before the enforcement, and undone on refusal');
});

test('the route: GET ?scope=1 carries the scope and the three notices; the approvals list them; their levels are unchanged', () => {
  const src = readFileSync(new URL('../src/pages/api/admin/system-mode.ts', import.meta.url), 'utf8');
  assert.match(src, /searchParams\.get\('scope'\) === '1' && !systemModeState\(\)\.release \? await scopeView\(\)/);
  assert.match(src, /notices: \{ enable: enableNotice\(scope\), switchBack: switchBackNotice\(scope, false, systemModeState\(\)\.configured !== 'developer'\), convert: switchBackNotice\(scope, true\) \}/);
  const dev = src.slice(src.indexOf("title: 'Turn on Developer Mode'") - 200, src.indexOf("title: 'Turn on Developer Mode'") + 900);
  assert.match(dev, /level: 'fresh'/, 'Developer Mode on: fresh password, unchanged');
  assert.match(dev, /\.\.\.enableNotice\(await readRestartScope/);
  assert.match(src, /switchBackNotice\(await readRestartScope\(\(\) => core\.getAppManager\(\)\), true\);\s*return postConvert\(ctx, liveReleaseDeps\(\), tree, compositionOf\(process\.env\), notice\)/);
  const admin = readFileSync(new URL('../src/lib/release/releaseAdmin.ts', import.meta.url), 'utf8');
  // The whole function, up to its closing brace: not a number of characters, which it outgrows.
  const conv = /export async function postConvert\([\s\S]*?\n}\n/.exec(admin)?.[0] ?? '';
  assert.match(conv, /action: 'admin\.change', level: 'fresh'/, 'convert: fresh password, unchanged');
  assert.match(conv, /\.\.\.restartNotice,/);
});

// ── Settings → System (UI) ─────────────────────────────────────────────────

const page = readFileSync(new URL('../../../apps/com.aura.settings/src/pages/system.astro', import.meta.url), 'utf8');

test('Settings: the restart notice sits right at the switch button, painted from the real scope (GET ?scope=1)', () => {
  const head = page.slice(page.indexOf('<span class="sys-title"><Icon name="terminal" /> Developer mode</span>'), page.indexOf('<p class="sys-note">\n        In Developer Mode'));
  assert.match(head, /id="btn-toggle"/);
  assert.match(head, /id="sys-restart-notice" data-notice="restart"/, 'in the same section, directly under the button');
  assert.match(page, /\/api\/admin\/system-mode\?scope=1/);
  assert.match(page, /title: 'Switching back to Normal mode:', lines: n \? \[\.\.\.n\.switchBack\]/, 'Developer Mode: the switch-back notice');
  assert.match(page, /title: 'Before you turn Developer Mode on:', lines: n \? \[\.\.\.n\.enable\]/, 'Normal mode: the notice before enabling');
  assert.match(page, /The restart scope could not be read\./, 'never silent when the scope is unknown');
});

test('Settings: no switch request leaves before the explicit confirmation listing what restarts', () => {
  assert.match(page, /id="sys-confirm" data-confirm="mode-switch" hidden/);
  assert.match(page, /id="btn-confirm"[^>]*>CONFIRM</);
  assert.match(page, /id="btn-cancel"[^>]*>CANCEL</);
  const handler = page.slice(page.indexOf("toggle.addEventListener('click'"), page.indexOf("$('btn-recheck')"));
  // Both directions go through confirmSwitch with the notice lines; the PUT runs only inside its callback.
  assert.equal((handler.match(/confirmSwitch\(/g) ?? []).length, 2);
  for (const put of handler.matchAll(/change\('PUT'/g)) {
    const before = handler.slice(0, put.index);
    assert.ok(before.lastIndexOf('confirmSwitch(') > before.lastIndexOf('if (state.mode') , 'the PUT is inside the confirmation callback');
  }
  const branch = page.slice(page.indexOf("$('btn-branch')"));
  assert.ok(branch.indexOf('confirmSwitch(') < branch.indexOf("change('PUT'"), 'the move-to-branch switch is confirmed too');
  const confirm = page.slice(page.indexOf("$('btn-confirm').addEventListener"), page.indexOf("$('btn-cancel').addEventListener"));
  assert.match(confirm, /go\?\.\(\)/, 'CONFIRM runs the switch, which then asks for the owner\'s approval as before');
  assert.match(page, /Your password confirms it in the next step/);
});

test('D80 switch-off on a fresh checkout: the builds are checked in Developer Mode, before detaching, recording Normal or restarting; a refusal is 409 mode untouched', () => {
  const src = readFileSync(new URL('../src/pages/api/admin/system-mode.ts', import.meta.url), 'utf8');
  const put = src.slice(src.indexOf('export const PUT'), src.indexOf('export const POST'));
  const at = (x: string) => put.indexOf(x);
  assert.ok(at('lifecycle.prepareReadOnlyCode()') > 0);
  assert.ok(at('lifecycle.prepareReadOnlyCode()') < at('const detached = await detachWorkspaceMounts();'));
  assert.ok(at('if (needsBuild)') < at("writeSystemMode('normal')"));
  assert.match(put.slice(at('if (needsBuild)'), at('const detached')), /ok: false, \.\.\.\(alreadyOff \? stillNormalBuildRefusal\(needsBuild\) : needsBuild\), mode: systemModeState\(\)\.mode[\s\S]*\}, 409\);/);
  const caught = put.slice(at('lifecycle.prepareReadOnlyCode()'), at('if (needsBuild)'));
  assert.match(caught, /catch \(err\)[\s\S]*error: 'mode-switch-needs-build'/, 'a throwing check refuses, never passes');
});
