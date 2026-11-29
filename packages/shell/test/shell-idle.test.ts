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
