import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

const jpeg = Buffer.from('ffd8ffe000040102ffc0000b080438078001011100ffd9', 'hex');
const hash = createHash('sha256').update(jpeg).digest('hex');
const stale = '0'.repeat(64);

function stub(events) {
  return {
    snapshot: async () => jpeg,
    openHid: async () => ({ send: (event) => events.push(event), close() {} }),
    print: async (text) => events.push({ print: text }),
  };
}

test('a stale frame blocks shortcuts and scrolling before any HID event', async () => {
  const { pressKeysFrame, scrollFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  await assert.rejects(pressKeysFrame(stub(events), stale, ['ControlLeft', 'KeyA']), /stale HDMI frame/);
  await assert.rejects(scrollFrame(stub(events), stale, -3), /stale HDMI frame/);
  assert.deepEqual(events, []);
});

test('a shortcut presses keys in order and releases them in reverse', async () => {
  const { pressKeysFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  await pressKeysFrame(stub(events), hash, ['ControlLeft', 'AltLeft', 'Delete'], { holdMs: 0 });
  assert.deepEqual(events, [
    { event_type: 'key', event: { key: 'ControlLeft', state: true } },
    { event_type: 'key', event: { key: 'AltLeft', state: true } },
    { event_type: 'key', event: { key: 'Delete', state: true } },
    { event_type: 'key', event: { key: 'Delete', state: false } },
    { event_type: 'key', event: { key: 'AltLeft', state: false } },
    { event_type: 'key', event: { key: 'ControlLeft', state: false } },
  ]);
});

test('a shortcut can opt out of the pixel-identical frame check because keys have no target coordinates', async () => {
  const { pressKeysFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  await pressKeysFrame(stub(events), stale, ['Escape'], { holdMs: 0, anyFrame: true });
  assert.deepEqual(events.map(({ event }) => `${event.key}:${event.state}`), ['Escape:true', 'Escape:false']);
  await assert.rejects(pressKeysFrame(stub([]), stale, ['Escape'], { holdMs: 0 }), /stale HDMI frame/);
});

test('the frame-check opt-out is refused for anything but a lone Escape', async () => {
  const { pressKeysFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  for (const keys of [['Enter'], ['ControlLeft', 'AltLeft', 'Delete'], ['Escape', 'Enter'], ['Space'], ['MetaLeft', 'KeyQ']]) {
    await assert.rejects(pressKeysFrame(stub(events), stale, keys, { holdMs: 0, anyFrame: true }), /only for a lone Escape/);
  }
  assert.deepEqual(events, []);
});

test('keys are released when the hold is cancelled mid-shortcut', async () => {
  const { pressKeysFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  const caller = new AbortController();
  const pending = pressKeysFrame(stub(events), hash, ['ShiftLeft'], { holdMs: 500 }, caller.signal);
  setTimeout(() => caller.abort(new Error('window ended')), 40);
  await assert.rejects(pending, /abort/i);
  assert.deepEqual(events.at(-1), { event_type: 'key', event: { key: 'ShiftLeft', state: false } });
  assert.equal(events.filter((e) => e.event.state === true).length, 1);
});

test('unknown, duplicate, empty and oversized shortcuts are refused before input', async () => {
  const { pressKeysFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  const client = stub(events);
  await assert.rejects(pressKeysFrame(client, hash, ['NotAKey']), /unknown key/);
  await assert.rejects(pressKeysFrame(client, hash, ['KeyA', 'KeyA']), /duplicate key/);
  await assert.rejects(pressKeysFrame(client, hash, []), /1–6 keys/);
  await assert.rejects(pressKeysFrame(client, hash, Array(7).fill('F1')), /1–6 keys/);
  await assert.rejects(pressKeysFrame(client, hash, ['KeyA'], { holdMs: 1001 }), /hold/);
  assert.deepEqual(events, []);
});

test('scrolling sends one bounded vertical wheel event for the verified frame', async () => {
  const { scrollFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  await scrollFrame(stub(events), hash, -3);
  assert.deepEqual(events, [{ event_type: 'mouse_wheel', event: { delta: { x: 0, y: -3 } } }]);
  await assert.rejects(scrollFrame(stub(events), hash, 0), /wheel delta/);
  await assert.rejects(scrollFrame(stub(events), hash, 1.5), /wheel delta/);
  await assert.rejects(scrollFrame(stub(events), hash, 128), /wheel delta/);
  assert.equal(events.length, 1);
});

test('right and middle buttons and repeat counts reach the pointer, left single stays default', async () => {
  const { clickFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  await clickFrame(stub(events), hash, 960, 540, undefined, { button: 'right', clicks: 2 });
  assert.deepEqual(events.filter((e) => e.event_type === 'mouse_button'), [
    { event_type: 'mouse_button', event: { button: 'right', state: true } },
    { event_type: 'mouse_button', event: { button: 'right', state: false } },
    { event_type: 'mouse_button', event: { button: 'right', state: true } },
    { event_type: 'mouse_button', event: { button: 'right', state: false } },
  ]);
  assert.equal(events.filter((e) => e.event_type === 'mouse_move').length, 1);
  await assert.rejects(clickFrame(stub([]), hash, 960, 540, undefined, { button: 'back' }), /button/);
  await assert.rejects(clickFrame(stub([]), hash, 960, 540, undefined, { clicks: 6 }), /clicks/);
});
