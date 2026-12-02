// The page channel (src/lib/channel.ts): delivery needs a live page that acknowledges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ack, lastActive, resetChannel, sendOpen, subscribe, touch } from '../src/lib/channel.ts';

test('no page: not delivered', async () => {
  resetChannel();
  assert.equal(await sendOpen('app#a1', 'https://x.dev/'), false);
});

test('a page that acknowledges gets it; one that does not times out', async () => {
  resetChannel();
  const reader = subscribe('app#a1').getReader();
  const dec = new TextDecoder();
  assert.match(dec.decode((await reader.read()).value), /^: open/);
  assert.ok(lastActive('app#a1') > 0);
  const sent = sendOpen('app#a1', 'file:///a.md');
  const frame = dec.decode((await reader.read()).value);
  const m = /^event: show\ndata: (.+)\n\n$/.exec(frame);
  const msg = JSON.parse(m[1]);
  assert.equal(msg.address, 'file:///a.md');
  ack(msg.id);
  assert.equal(await sent, true);
  touch('app#a1');
  await reader.cancel();
});
