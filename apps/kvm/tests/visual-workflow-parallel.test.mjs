import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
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

function fixture({ trial = { parallelOcr: true }, visualStep = step, fullTarget = false,
  change, captures = frames, browser = false } = {}) {
  const calls = [], events = [], report = { steps: [] }, controller = new AbortController();
  let index = 0, active = 0;
  const client = {
    snapshot: async () => {
      assert.equal(active, 0, 'both OCR reads must settle before the next capture');
      assert.ok(index < captures.length);
      return captures[index++];
    },
    openHid: async () => ({ send: ({ event_type }) => events.push(event_type), close() {} }),
  };
  const observe = async (image, crop) => {
    const id = image[6];
    calls.push([id, crop]);
    assert.equal(image.equals(frames[id]), true, 'OCR receives the source JPEG');
    active++;
    try {
      const observation = { ...describeFrame(image), lines: crop ? [line(step.target)]
        : [line(step.anchor, 100, 100), line(id === 3 ? step.expect : fullTarget ? step.target : 'Text highlight colof')] };
      await change?.(observation, id, crop, controller);
      return observation;
    } finally { active--; }
  };
  const control = browser ? (operation) => operation({ capture: client.snapshot,
    click: async () => events.push('browser-click') }) : (operation) => withFrameControl(client, operation);
  return { calls, events, report, controller,
    run: () => runVisualWorkflow([visualStep], control, observe, report, controller.signal, trial) };
}

for (const first of ['full', 'crop']) {
  test(`parallel OCR starts both reads on every initial/changed guard JPEG (${first} finishes first)`, async () => {
    const waiting = new Map();
    const h = fixture({ change: async (_o, id, crop) => {
      if (id === 3) return;
      let pair = waiting.get(id);
      if (!pair) { pair = {}; waiting.set(id, pair); }
      const name = crop ? 'crop' : 'full';
      pair[name] = true;
      await turn();
      assert.deepEqual(pair, { full: true, crop: true }, 'both reads must start together');
      if (name !== first) await turn();
    } });
    await h.run();
    assert.deepEqual(h.calls, [[0, undefined], [0, region], [1, undefined], [1, region], [2, undefined], [2, region], [3, undefined]]);
    assert.deepEqual(h.events, ['mouse_move', 'mouse_button', 'mouse_button']);
    assert.equal(h.report.ocrCalls, 7);
    assert.equal(h.report.ocrReuses, 0);
    assert.deepEqual(h.report.steps[0].clickFrames, {
      beforeMove: describeFrame(frames[1]).sha256, beforePress: describeFrame(frames[2]).sha256,
    });
  });
}

for (const phase of [0, 1, 2]) {
  for (const [name, mutate] of [
    ['hash', (o) => { o.sha256 = '0'.repeat(64); }],
    ['raster', (o) => { o.width++; }],
    ['cropped full observation', (o) => { o.crop = { x: 0, y: 0, w: 10, h: 10 }; }],
    ['anchor', (o) => { o.lines.shift(); }],
    ['visible result', (o) => { o.lines.push(line(step.expect)); }],
    ['ambiguous target', (o) => { o.lines.push(line(step.target), line(step.target)); }],
    ['out-of-region target', (o) => { o.lines.push(line(step.target, 100, 500)); }],
  ]) {
    test(`parallel full-frame ${name} refuses at frame ${phase} despite a valid crop`, async () => {
      const h = fixture({ fullTarget: ['hash', 'raster', 'cropped full observation'].includes(name),
        change: (o, id, crop) => { if (id === phase && !crop) mutate(o); } });
      await assert.rejects(h.run());
      assert.deepEqual(h.events, phase === 2 ? ['mouse_move'] : []);
    });
  }
  for (const [name, mutate] of [
    ['hash', (o) => { o.sha256 = '0'.repeat(64); }],
    ['raster', (o) => { o.height++; }],
    ['ambiguous target', (o) => { o.lines.push(line(step.target)); }],
    ['moved target', (o) => { o.lines[0].bbox.x++; }],
  ]) {
    if (phase === 0 && name === 'moved target') continue;
    test(`parallel fallback ${name} refuses at frame ${phase}`, async () => {
      const h = fixture({ change: (o, id, crop) => { if (id === phase && crop) mutate(o); } });
      await assert.rejects(h.run());
      assert.deepEqual(h.events, phase === 2 ? ['mouse_move'] : []);
    });
  }
}

test('parallel crop failure or invalid identity is ignored when full-frame target succeeds', async () => {
  for (const reject of [false, true]) {
    const h = fixture({ fullTarget: true, change: (o, _id, crop) => {
      if (crop) { if (reject) throw new Error('crop worker failed'); o.sha256 = '0'.repeat(64); }
    } });
    await h.run();
    assert.equal(h.calls.filter(([, crop]) => crop).length, 3);
    assert.equal(h.report.steps.length, 1);
  }
});

test('parallel crop failure propagates through the existing target-miss fallback', async () => {
  const reason = new Error('crop worker failed');
  const h = fixture({ change: (_o, _id, crop) => { if (crop) throw reason; } });
  await assert.rejects(h.run(), reason);
  assert.deepEqual(h.events, []);
});

for (const phase of [0, 1, 2]) {
  for (const early of ['full failure', 'crop failure', 'cancel full', 'cancel crop']) {
    test(`parallel ${early} drains the other read at frame ${phase}`, async () => {
      const gate = Promise.withResolvers();
      const reason = new Error(early);
      const h = fixture({ change: async (_o, id, crop, controller) => {
        if (id !== phase) return;
        if (!crop) {
          if (early === 'full failure') throw reason;
          if (early === 'cancel full') controller.abort(reason);
          await gate.promise;
        } else {
          if (early === 'crop failure') throw reason;
          if (early === 'cancel crop') controller.abort(reason);
          await gate.promise;
        }
      } });
      let settled = false;
      const outcome = assert.rejects(h.run(), reason).finally(() => { settled = true; });
      // Guard frame 2 follows the adapter's paced mouse movement.
      for (let retry = 0; retry < 100 && !h.calls.some(([id]) => id === phase); retry++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await turn();
      try {
        assert.equal(h.calls.some(([id, crop]) => id === phase && crop), true);
        assert.equal(settled, false, 'workflow must await both settlements even on failure/cancel');
      } finally { gate.resolve(); }
      await outcome;
      assert.deepEqual(h.events, phase === 2 ? ['mouse_move'] : []);
    });
  }
}

test('parallel trial retains the exact-hash guard fast path', async () => {
  const h = fixture({ captures: [frames[0], frames[0], frames[0], frames[3]] });
  await h.run();
  assert.deepEqual(h.calls, [[0, undefined], [0, region], [3, undefined]]);
  assert.equal(h.report.ocrCalls, 3);
});

for (const parallelOcr of [undefined, false, 'true']) {
  test(`parallel requires boolean opt-in (${parallelOcr})`, async () => {
    const h = fixture({ fullTarget: true, trial: { parallelOcr } });
    await h.run();
    assert.deepEqual(h.calls, [[0, undefined], [1, undefined], [2, undefined], [3, undefined]]);
  });
}

for (const [name, options] of [
  ['browser', { browser: true }],
  ['unbounded', { visualStep: { ...step, region: undefined } }],
  ['full raster', { visualStep: { ...step, region: [0, 0, 1, 1] } }],
]) {
  test(`parallel excludes ${name} clicks`, async () => {
    const h = fixture({ ...options, fullTarget: true });
    await h.run();
    assert.equal(h.calls.some(([, crop]) => crop), false);
  });
}
