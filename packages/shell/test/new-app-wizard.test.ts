/**
 * The launcher wizard's rules (lib/newAppWizardModel.ts): the package name
 * suggestion follows the server's id rule, the live checks, and the
 * `aura dev clone` command and route body the review page and the create use.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  APP_ID_RE, cleanDescription, cloneBody, cloneCommand, glyphFor, iconProblem, idProblem, nameProblem, newCommand, scaffoldBody, shellWord, slugOf, suggestId,
} from '../src/lib/newAppWizardModel.ts';

const known = { ids: new Set(['local.notes', 'com.aura.console']), names: new Set(['notes', 'console']) };

test('the id rule is the clone and scaffold routes\' rule', () => {
  // The scaffold route's checks are in lib/approvals/appCreate.ts (validateScaffold).
  for (const file of ['pages/api/admin/clone-app.ts', 'lib/approvals/appCreate.ts']) {
    const src = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.ok(src.includes(`const APP_ID_RE = /${APP_ID_RE.source}/;`), file);
  }
});

test('suggestId: local.<slug>, valid for the server, numbered while taken', () => {
  assert.equal(slugOf('Team Notes!'), 'teamnotes');
  assert.equal(slugOf('3D Viewer'), 'app3dviewer');
  assert.equal(suggestId('Team Notes', known), 'local.teamnotes');
  assert.equal(suggestId('Notes', known), 'local.notes2');
  assert.equal(suggestId('', known), 'local.app');
  for (const n of ['Team Notes', '3D Viewer', 'Ünïcode Äpp', '---']) assert.match(suggestId(n, known), APP_ID_RE);
});

test('checks: name, id and icon', () => {
  assert.equal(nameProblem('  ', known), 'Enter a display name.');
  assert.match(nameProblem('CONSOLE', known), /already exists/);
  assert.equal(nameProblem('Fresh', known), '');
  assert.match(idProblem('local.team-notes', known), /reverse-domain/);
  assert.match(idProblem('com.aura.console', known), /taken/);
  assert.equal(idProblem('local.fresh', known), '');
  assert.match(iconProblem(''), /1 to 3/);
  assert.match(iconProblem('ABCD'), /1 to 3/);
  assert.equal(iconProblem('TN'), '');
  assert.equal(iconProblem('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}A', true), '');
  assert.match(iconProblem('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}A', false), /1 to 3/);
  assert.equal(glyphFor('Team Notes'), 'TN');
  assert.equal(glyphFor('notepad'), 'NOT');
});

test('clone: command and body', () => {
  const c = { sourceAppId: 'com.aura.notepad', appId: 'local.np', name: 'My "Pad"', icon: 'NP', description: cleanDescription('a  \nb  \n\n'), scope: 'user' as const, withData: true };
  assert.equal(c.description, 'a\nb');
  assert.equal(shellWord('plain'), 'plain');
  assert.equal(cloneCommand(c), [
    'aura dev clone com.aura.notepad local.np', '--name "My \\"Pad\\""', '--icon NP', "--description $'a\\nb'", '--scope user', '--with-data', '--non-interactive',
  ].join(' \\\n  '));
  assert.deepEqual(cloneBody(c, true), {
    sourceAppId: 'com.aura.notepad', targetAppId: 'local.np', scope: 'user',
    manifest: { name: 'My "Pad"', icon: 'NP', description: 'a\nb' }, rewriteIds: true, withData: true, dryRun: true,
  });
  assert.equal('dryRun' in cloneBody({ ...c, description: '' }, false), false);
  assert.equal('description' in (cloneBody({ ...c, description: '' }, false)['manifest'] as object), false);
});

test('new: command and body', () => {
  const c = {
    appId: 'local.teamnotes', name: 'Team Notes', icon: 'TN', description: '', shape: 'service' as const, instanceMode: 'multi' as const,
    sandbox: '', tools: ['aura', 'gh'], scope: 'global' as const, sourceMode: 'open' as const,
  };
  assert.equal(newCommand(c), [
    'aura dev new local.teamnotes', '--name "Team Notes"', '--icon TN', '--shape service', '--tools aura,gh', '--scope global', '--source-mode open', '--non-interactive',
  ].join(' \\\n  '));
  assert.deepEqual(scaffoldBody(c, true), {
    appId: 'local.teamnotes', scope: 'global',
    config: { name: 'Team Notes', icon: 'TN', shape: 'service', instanceMode: 'single', tools: ['aura', 'gh'], sourceMode: 'open' },
    check: true,
  });
  const a = { ...c, shape: 'activity' as const, sandbox: 'proot', tools: [] };
  assert.match(newCommand(a), /--instance-mode multi \\\n {2}--sandbox proot \\\n {2}--scope global/);
  assert.equal((scaffoldBody(a, false)['config'] as Record<string, unknown>)['sandbox'], 'proot');
  assert.equal('check' in scaffoldBody(a, false), false);
});
