import assert from 'node:assert/strict';
import test from 'node:test';
import { describeFrame, withFrameControl } from '../lib/frame-control.mjs';
import { runVisualWorkflow } from '../lib/visual-workflow.mjs';

const base = Buffer.from('ffd8ffe000040102ffc0000b080438078001011100ffd9', 'hex');
const frames = Array.from({ length: 4 }, (_, id) => {
  const image = Buffer.from(base);
  image[6] = id;
  return image;
});
const region = [0.25, 0.6, 0.6, 0.8];
const step = { action: 'click', anchor: 'Appearance', target: 'Text highlight color', expect: 'Color menu', region };
const line = (text, x = 562, y = 732) => ({ text, bbox: { x, y, w: 116, h: 13 } });

function harness({ changeFull, changeFocused, visualStep = step, browser = false, cancelFocused } = {}) {
  const events = [], calls = [], report = { steps: [] };
  const controller = new AbortController();
  let index = 0;
  const client = {
    snapshot: async () => frames[Math.min(index++, 3)],
    openHid: async () => ({ send: (value) => events.push(value.event_type), close() {} }),
  };
  const observe = async (image, requestedRegion) => {
    const id = image[6];
    calls.push([id, requestedRegion]);
    const observation = { ...describeFrame(image), lines: requestedRegion ? [line(step.target)]
      : [line(step.anchor, 100, 100), line(id === 3 ? step.expect : 'Text highlight colof')] };
    if (requestedRegion) {
      changeFocused?.(observation, id);
      if (cancelFocused === id) controller.abort(new Error('cancelled during focused OCR'));
    } else changeFull?.(observation, id);
    return observation;
  };
  const control = browser ? (operation) => operation({
    capture: client.snapshot, click: async () => events.push('browser-click'),
  }) : (operation) => withFrameControl(client, operation);
  return { events, calls, report,
    run: () => runVisualWorkflow([visualStep], control, observe, report, controller.signal) };
}

test('bounded physical miss uses focused OCR and reapplies it to both changed guard frames', async () => {
  const h = harness();
  await h.run();
  assert.deepEqual(h.calls, [[0, undefined], [0, region], [1, undefined], [1, region], [2, undefined], [2, region], [3, undefined]]);
  assert.deepEqual(h.events, ['mouse_move', 'mouse_button', 'mouse_button']);
  assert.equal(h.report.steps[0].before, describeFrame(frames[0]).sha256);
});

test('full-frame unique target never needs a focused recognition', async () => {
  const h = harness({ changeFull: (o, id) => { if (id !== 3) o.lines[1].text = step.target; } });
  await h.run();
  assert.deepEqual(h.calls, [[0, undefined], [1, undefined], [2, undefined], [3, undefined]]);
});

for (const [name, change] of [
  ['missing anchor', (o) => o.lines.shift()],
  ['ambiguous anchor', (o) => o.lines.push(line(step.anchor, 100, 100))],
  ['visible result', (o) => o.lines.push(line(step.expect))],
  ['missing retained state', () => {}],
  ['ambiguous target', (o) => o.lines.push(line(step.target), line(step.target))],
  ['target outside the bounded region', (o) => o.lines.push(line(step.target, 100, 500))],
]) {
  test(`focused OCR cannot rescue ${name}`, async () => {
    const h = harness({ changeFull: change,
      visualStep: name === 'missing retained state' ? { ...step, retain: 'Unchanged background' } : step });
    await assert.rejects(h.run());
    assert.deepEqual(h.calls, [[0, undefined]]);
    assert.deepEqual(h.events, []);
  });
}

for (const [name, options] of [
  ['unbounded physical click', { visualStep: { ...step, region: undefined } }],
  ['full-raster region', { visualStep: { ...step, region: [0, 0, 1, 1] } }],
  ['browser click', { browser: true }],
]) {
  test(`focused OCR is unavailable for ${name}`, async () => {
    const h = harness(options);
    await assert.rejects(h.run());
    assert.deepEqual(h.calls, [[0, undefined]]);
    assert.deepEqual(h.events, []);
  });
}

for (const [name, change] of [
  ['wrong source hash', (o) => { o.sha256 = '0'.repeat(64); }],
  ['wrong dimensions', (o) => { o.width++; }],
  ['zero matches', (o) => { o.lines = []; }],
  ['two spatial matches', (o) => { o.lines.push(line(step.target)); }],
  ['out-of-region box', (o) => { o.lines[0].bbox.x = 100; }],
  ['partial box', (o) => { o.lines[0].bbox.x = 450; }],
]) {
  for (const phase of [0, 1, 2]) {
    test(`focused ${name} refuses at frame ${phase}`, async () => {
      const h = harness({ changeFocused: (o, id) => { if (id === phase) change(o); } });
      await assert.rejects(h.run());
      assert.deepEqual(h.events, phase === 2 ? ['mouse_move'] : []);
    });
  }
}

test('changed focused geometry and cancellation preserve the before-press gate', async () => {
  const moved = harness({ changeFocused: (o, id) => { if (id === 2) o.lines[0].bbox.x++; } });
  await assert.rejects(moved.run(), /coordinates changed/);
  assert.deepEqual(moved.events, ['mouse_move']);
  const cancelled = harness({ cancelFocused: 2 });
  await assert.rejects(cancelled.run(), /cancelled during focused/);
  assert.deepEqual(cancelled.events, ['mouse_move']);
});

test('changed guard full-frame preconditions must pass again before focused recognition', async () => {
  for (const phase of [1, 2]) {
    const h = harness({ changeFull: (o, id) => { if (id === phase) o.lines.push(line(step.expect)); } });
    await assert.rejects(h.run(), /already visible/);
    assert.equal(h.calls.some(([id, crop]) => id === phase && crop), false);
    assert.deepEqual(h.events, phase === 2 ? ['mouse_move'] : []);
  }
});
