// The setup wizard's layout contract (D108 W1, WizardStyles.astro): in a small window the actions (NEXT, APPLY) stay
// reachable. The body is the one scrolling region (it may shrink below its content and then scrolls); the header,
// the steps and the actions do not shrink. Regression: R4 RC10 vol-c87453fa77cf, a tiled ~500x450 window where a
// disabled profile's long reason overflowed the body onto NEXT (the body had min-height: 0 and no overflow).
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/components/setup/WizardStyles.astro', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '');

function rule(selector: string): Record<string, string> {
  const m = new RegExp(`(?:^|[}\\s])${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(m, `${selector} has a rule`);
  const out: Record<string, string> = {};
  for (const d of (m[1] ?? '').split(';')) {
    const i = d.indexOf(':');
    if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
  }
  return out;
}

test('wizard body scrolls inside the window instead of overflowing onto the actions', () => {
  const body = rule('.wz-body');
  assert.equal(body['min-height'], '0', 'the body may shrink below its content');
  assert.match(body['overflow'] ?? body['overflow-y'] ?? '', /^(auto|scroll)$/, 'a shrunk body scrolls (never overflows visibly)');
  assert.match(body['overflow-wrap'] ?? '', /^(anywhere|break-word)$/, 'long reason words wrap inside the body');
});

test('wizard actions and steps keep their size, so NEXT/APPLY stay in the window', () => {
  assert.equal(rule('.wz-actions')['flex-shrink'], '0');
  assert.equal(rule('.wz-steps')['flex-shrink'], '0');
  const root = rule('.wz-root');
  assert.match(root['display'] ?? '', /flex/);
  assert.match(root['flex-direction'] ?? '', /column/);
});
