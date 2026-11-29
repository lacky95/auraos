/**
 * The idle desktop costs the main thread nothing it doesn't show. The shell
 * and every app frame share that thread (always on iPad), so a CSS animation
 * that keeps running in a closed panel, or a boot import nobody uses until
 * a panel opens, is taken from the apps too.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (rel: string) => readFileSync(new URL(`../src/components/shell/${rel}`, import.meta.url), 'utf-8');
const noComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const scriptOf = (astro: string) => astro.slice(astro.lastIndexOf('<script>'));

test('the Process Manager pulses only while its panel is open, and never under reduced motion', () => {
  const pm = src('ProcessManager.astro');
  const dot = noComments(pm).match(/\.pm-toggle\[data-has-instances="true"\]::after\s*\{[^}]*\}/)?.[0] ?? '';
  assert.match(dot, /animation:\s*pm-pulse[^;]*\s\d+;/, 'the badge dot pulses a few times, not forever');
  assert.doesNotMatch(dot, /infinite/);
  assert.match(pm, /\.pm-panel\[aria-hidden="true"\] \* \{ animation: none !important; \}/);
  assert.match(pm, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.pm-toggle\[data-has-instances="true"\]::after,\s*\.pm-panel \*/);
});

test('the reload-pending chip stops pulsing after a few seconds', () => {
  const chip = [...noComments(src('StatusBar.astro')).matchAll(/\.reload-pending-chip\s*\{[^}]*\}/g)]
    .map((m) => m[0]).find((r) => r.includes('animation')) ?? '';
  assert.match(chip, /animation:\s*aura-reload-pending-pulse/);
  assert.doesNotMatch(chip, /infinite/);
});

test("the shell's React islands use the OS icon sprite, not @aura/ui's full Lucide map", () => {
  for (const f of ['AboutDialog.tsx', 'ViewportSettingsDialog.tsx', 'nativeDialog.tsx', 'keyboard/AuraKeyboard.tsx']) {
    assert.doesNotMatch(src(f), /from '@aura\/ui'/, f);
  }
});

test('every sprite icon the islands name is in the curated sprite', () => {
  const core = readFileSync(new URL('../../core/src/theme/IconManager.ts', import.meta.url), 'utf-8');
  const list = core.slice(core.indexOf('CURATED_ICONS'), core.indexOf('];', core.indexOf('CURATED_ICONS')));
  const curated = new Set([...list.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]));
  const names = ['AboutDialog.tsx', 'keyboard/AuraKeyboard.tsx']
    .flatMap((f) => [...src(f).matchAll(/<Icon name=(?:"([a-z0-9-]+)"|\{[^}]*\})/g)].flatMap((m) => m[1] ? [m[1]] : [...m[0].matchAll(/[?:]\s*'([a-z0-9-]+)'/g)].map((x) => x[1])));
  assert.ok(names.length >= 8, `found ${names.length}`);
  for (const n of names) assert.ok(curated.has(n!), n);
});

test('the Process Manager loads its list code on the first open, not at boot', () => {
  const pm = scriptOf(src('ProcessManager.astro'));
  assert.match(pm, /import\('\.\/processManagerPanel\.ts'\)/);
  assert.doesNotMatch(pm, /^\s*import \{[^}]*\} from '\.\/processManagerPanel\.ts'/m, 'only a type import is static');
  assert.match(pm, /claimEarlyClicks\('procman'/, 'a click before boot still opens the panel');
});

test('the notification center loads its list code on the first open, not at boot', () => {
  const nc = scriptOf(src('notifications/NotificationCenter.astro'));
  assert.match(nc, /import\('\.\/notificationCenter\.ts'\)/);
  assert.doesNotMatch(nc, /^\s*import /m);
});

test('the status bar re-fits only when what it shows of the workspaces changed', () => {
  const sb = src('StatusBar.astro');
  assert.match(sb, /if \(key === barKey\) return;/);
});

test('the clock and the inspector poll skip ticks while the tab is hidden', () => {
  assert.match(src('StatusBar.astro'), /setInterval\(\(\) => \{ if \(!document\.hidden\) tick\(\); \}, 1000\)/);
  assert.match(src('processManagerPanel.ts'), /if \(document\.hidden\) return;\n\s*for \(const id of expanded\)/);
});
