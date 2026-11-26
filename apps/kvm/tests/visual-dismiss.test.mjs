import assert from 'node:assert/strict';
import test from 'node:test';
import { describeFrame, withFrameControl } from '../lib/frame-control.mjs';
import { choosePhysicalVisualTarget, chooseVisualTarget, verifyVisualResult } from '../lib/visual-profile.mjs';
import { runVisualWorkflow, validateVisualWorkflow } from '../lib/visual-workflow.mjs';

const base = Buffer.from('ffd8ffe000040102ffc0000b080438078001011100ffd9', 'hex');
const frames = Array.from({ length: 5 }, (_, id) => {
  const image = Buffer.from(base);
  image[6] = id;
  return image;
});
const line = (text, x = 120, y = 240) => ({ text, bbox: { x, y, w: 80, h: 20 } });
const step = { action: 'dismiss', anchor: 'Appearance', target: 'Menu option', expect: 'Pane marker',
  region: [0.4, 0.2, 0.8, 0.7], resultRegion: [0, 0, 0.4, 1] };
const observation = (image, open = image[6] < 2) => ({ ...describeFrame(image),
  lines: [line(step.anchor, 60, 60), line(step.expect), ...(open ? [line(step.target, 1000, 400)] : [])] });
const escape = (state) => ({ event_type: 'key', event: { key: 'Escape', state } });

function fixture({ captures = [frames[0], frames[1], frames[2]], change, cancelCapture, cancelOcr, cancelDown } = {}) {
  const events = [], recognized = [], report = { steps: [] };
  const controller = new AbortController();
  let count = 0, opens = 0, closes = 0;
  const client = {
    snapshot: async () => {
      const image = captures[Math.min(count++, captures.length - 1)];
      if (count === cancelCapture) controller.abort(new Error('cancelled during capture'));
      return image;
    },
    openHid: async () => {
      opens++;
      return { send: (event) => {
        events.push(event);
        if (event.event_type === 'key' && event.event.state && cancelDown) controller.abort(new Error('cancelled after key down'));
      }, close: () => { closes++; } };
    },
  };
  const observe = async (image, crop) => {
    assert.equal(crop, undefined, 'dismissal must inspect the full frame');
    recognized.push(image[6]);
    const current = observation(image);
    change?.(current, image[6]);
    if (image[6] === cancelOcr) controller.abort(new Error('cancelled during OCR'));
    return current;
  };
  return { events, recognized, report, controller, client,
    get captureCount() { return count; }, get opens() { return opens; }, get closes() { return closes; },
    run: (steps = [step], trial) => runVisualWorkflow(steps, (operation) => withFrameControl(client, operation),
      observe, report, controller.signal, trial) };
}

test('dismiss profile scopes the pane marker and requires a unique global menu target', async () => {
  const before = observation(frames[0]);
  before.lines.push(line(step.expect, 1200, 700));
  assert.deepEqual(chooseVisualTarget(before, step, step.resultRegion), { sha256: before.sha256, x: 1040, y: 410 });
  assert.deepEqual(await choosePhysicalVisualTarget(before, step), { sha256: before.sha256, x: 1040, y: 410 });
  const after = observation(frames[2]);
  after.lines.push(line(step.expect, 1200, 700));
  assert.doesNotThrow(() => verifyVisualResult(after, step, step.resultRegion, step.anchor));
});

test('dismiss target selectors require full uncropped OCR', async () => {
  const before = { ...observation(frames[0]), crop: { x: 0, y: 0, w: 1920, h: 1080 } };
  assert.throws(() => chooseVisualTarget(before, step, step.resultRegion), /full|uncropped/i);
  await assert.rejects(choosePhysicalVisualTarget(before, step,
    () => assert.fail('dismiss must not retry with focused OCR')), /full|uncropped/i);
});

test('physical dismiss selector rejects an exact duplicate outside the target region', async () => {
  const before = observation(frames[0]);
  before.lines.push(line(step.target, 200, 700));
  await assert.rejects(choosePhysicalVisualTarget(before, step), /one|ambiguous/i);
});

test('dismiss result requires full uncropped OCR', () => {
  const after = { ...observation(frames[2]), crop: { x: 0, y: 0, w: 768, h: 1080 } };
  assert.throws(() => verifyVisualResult(after, step, step.resultRegion, step.anchor), /full|uncropped/i);
});

for (const [name, change] of [
  ['missing menu', (o) => { o.lines = o.lines.filter(({ text }) => text !== step.target); }],
  ['ambiguous menu', (o) => o.lines.push(line(step.target, 1100, 500))],
  ['duplicate menu outside region', (o) => o.lines.push(line(step.target, 200, 700))],
  ['cropped OCR', (o) => { o.crop = { x: 0, y: 0, w: 1920, h: 1080 }; }],
  ['missing pane', (o) => { o.lines = o.lines.filter(({ text }) => text !== step.expect); }],
  ['ambiguous pane', (o) => o.lines.push(line(step.expect, 200, 500))],
  ['missing anchor', (o) => { o.lines.shift(); }],
  ['ambiguous anchor', (o) => o.lines.push(line(step.anchor, 200, 60))],
  ['menu outside region', (o) => { o.lines.at(-1).bbox.x = 200; }],
  ['pane outside resultRegion', (o) => { o.lines[1].bbox.x = 1200; }],
]) {
  for (const phase of [0, 1]) {
    test(`dismiss refuses ${name} in ${phase ? 'fresh guard' : 'initial frame'} before any input`, async () => {
      const h = fixture({ change: (o, id) => { if (id === phase) change(o); } });
      await assert.rejects(h.run());
      assert.deepEqual(h.events, []);
      assert.equal(h.report.steps.length, 0);
      assert.equal(h.closes, 1);
    });
  }
}

test('dismiss validates its action and refuses text and clickPoint', () => {
  assert.doesNotThrow(() => validateVisualWorkflow([step]));
  for (const change of [{ text: 'public' }, { clickPoint: [0.5, 0.5] }, { target: step.expect }, { action: 'keys' }]) {
    assert.throws(() => validateVisualWorkflow([{ ...step, ...change }]));
  }
});

test('unsupported dismiss adapter refuses the whole workflow before earlier click input or capture', async () => {
  for (const dismiss of [undefined, true, 'Escape']) {
    await assert.rejects(runVisualWorkflow([
      { action: 'click', anchor: 'Appearance', target: 'Open menu', expect: 'Menu option' }, step,
    ], async (operation) => operation({ dismiss,
      capture: () => assert.fail('unsupported adapter must refuse before capture'),
      click: () => assert.fail('unsupported adapter must refuse before any input'),
    }), () => assert.fail('unsupported adapter must refuse before OCR'), { steps: [] }), /dismiss.*physical|physical.*dismiss/i);
  }
});

test('dismiss sends only one Escape down/up over the existing connection after fresh semantic recheck', async () => {
  const h = fixture();
  await h.run();
  assert.deepEqual(h.events, [escape(true), escape(false)]);
  assert.deepEqual(h.recognized, [0, 1, 2]);
  assert.equal(h.opens, 1);
  assert.equal(h.closes, 1);
  assert.equal(h.report.steps[0].action, 'dismiss');
  assert.equal(h.report.steps[0].before, describeFrame(frames[0]).sha256);
  assert.equal(h.report.steps[0].after, describeFrame(frames[2]).sha256);
  assert.equal(h.report.steps[0].dismissFrames.beforeKey, describeFrame(frames[1]).sha256);
  assert.equal(h.report.phase, undefined);
});

test('dismiss exact digest path still captures immediately before Escape without another OCR', async () => {
  const h = fixture({ captures: [frames[0], frames[0], frames[2]] });
  await h.run();
  assert.equal(h.captureCount, 3);
  assert.deepEqual(h.recognized, [0, 2]);
  assert.deepEqual(h.events, [escape(true), escape(false)]);
});

test('guarded dismiss permits exact digests without recheck and refuses stale digests without one', async () => {
  const h = fixture({ captures: [frames[0], frames[1]] });
  await withFrameControl(h.client, ({ dismiss }) => dismiss(describeFrame(frames[0]).sha256));
  await assert.rejects(withFrameControl(h.client, ({ dismiss }) => dismiss(describeFrame(frames[0]).sha256)), /stale HDMI frame/);
  assert.deepEqual(h.events, [escape(true), escape(false)]);
});

test('guarded dismiss validates frame ID and recheck before snapshot or input', async () => {
  const h = fixture();
  await assert.rejects(withFrameControl(h.client, ({ dismiss }) => dismiss('invalid')), /SHA-256/);
  await assert.rejects(withFrameControl(h.client, ({ dismiss }) => dismiss(describeFrame(frames[0]).sha256, undefined, true)), /check/);
  assert.equal(h.captureCount, 0);
  assert.deepEqual(h.events, []);
});

for (const [name, change] of [
  ['unbound hash', (o) => { o.sha256 = '0'.repeat(64); }],
  ['unbound height', (o) => { o.height++; }],
  ['unbound width', (o) => { o.width++; }],
]) {
  test(`dismiss refuses ${name} at the changed guard before Escape`, async () => {
    const h = fixture({ change: (o, id) => { if (id === 1) change(o); } });
    await assert.rejects(h.run(), /source capture|raster changed/);
    assert.deepEqual(h.events, []);
  });
}

test('dismiss refuses a changed physical raster before Escape', async () => {
  const resized = Buffer.from(frames[1]);
  resized.writeUInt16BE(1280, 15);
  const h = fixture({ captures: [frames[0], resized] });
  await assert.rejects(h.run(), /raster changed/);
  assert.deepEqual(h.events, []);
});

for (const options of [{ cancelCapture: 2 }, { cancelOcr: 1 }]) {
  test(`dismiss cancellation at ${options.cancelCapture ? 'fresh capture' : 'fresh OCR'} prevents Escape`, async () => {
    const h = fixture(options);
    await assert.rejects(h.run(), /cancelled/);
    assert.deepEqual(h.events, []);
    assert.equal(h.closes, 1);
  });
}

test('already cancelled dismiss does not capture or send input', async () => {
  const h = fixture();
  h.controller.abort(new Error('cancelled before input'));
  await assert.rejects(withFrameControl(h.client, ({ dismiss }) => dismiss(describeFrame(frames[0]).sha256, h.controller.signal)), /cancelled/);
  assert.equal(h.captureCount, 0);
  assert.deepEqual(h.events, []);
});

test('cancellation after Escape down releases the key and prevents verification or the next step', async () => {
  const h = fixture({ cancelDown: true });
  await assert.rejects(h.run([step, step]), /cancelled|aborted/i);
  assert.deepEqual(h.events, [escape(true), escape(false)]);
  assert.equal(h.captureCount, 2);
  assert.equal(h.closes, 1);
  assert.equal(h.report.steps.length, 0);
});

for (const [name, change] of [
  ['menu still visible', (o) => o.lines.push(line(step.target, 1000, 400))],
  ['duplicate menu still visible', (o) => o.lines.push(line(step.target, 1000, 400), line(step.target, 1100, 500))],
  ['menu relocated outside region', (o) => o.lines.push(line(step.target, 200, 700))],
  ['cropped OCR', (o) => { o.crop = { x: 0, y: 0, w: 768, h: 1080 }; }],
  ['missing pane', (o) => { o.lines = o.lines.filter(({ text }) => text !== step.expect); }],
  ['ambiguous pane', (o) => o.lines.push(line(step.expect, 200, 500))],
  ['missing anchor', (o) => { o.lines.shift(); }],
]) {
  test(`dismiss cannot verify ${name} or proceed to another action`, async () => {
    const h = fixture({ change: (o, id) => { if (id === 2) change(o); } });
    await assert.rejects(h.run([step, step]));
    assert.deepEqual(h.events, [escape(true), escape(false)]);
    assert.equal(h.captureCount, 5, 'retry only result captures within the three-capture cap');
    assert.equal(h.report.steps.length, 0);
  });
}

test('dismiss rejects unchanged original and fresh guard frames without rerunning OCR', async () => {
  const h = fixture({ captures: [frames[0], frames[1], frames[0], frames[1], frames[1]] });
  await assert.rejects(h.run());
  assert.deepEqual(h.recognized, [0, 1]);
  assert.deepEqual(h.events, [escape(true), escape(false)]);
  assert.equal(h.captureCount, 5);
});

test('dismiss retries result observation and retains exact skip accounting', async () => {
  const h = fixture({ captures: [frames[0], frames[1], frames[0], frames[1], frames[2]] });
  await h.run([step], { reuseIdenticalOcr: true });
  assert.deepEqual(h.recognized, [0, 1, 2]);
  assert.deepEqual(h.events, [escape(true), escape(false)]);
  assert.equal(h.report.steps[0].resultCaptures, 3);
  assert.equal(h.report.steps[0].resultOcrSkips, 2);
  assert.equal(h.report.ocrCalls, 3);
  assert.equal(h.report.ocrReuses, 2);
});

test('consecutive dismiss steps independently capture and guard their current menu', async () => {
  const h = fixture({ captures: [frames[0], frames[0], frames[2], frames[1], frames[1], frames[3]] });
  await h.run([step, step]);
  assert.deepEqual(h.events, [escape(true), escape(false), escape(true), escape(false)]);
  assert.deepEqual(h.recognized, [0, 2, 1, 3]);
  assert.equal(h.captureCount, 6);
  assert.equal(h.opens, 1);
  assert.equal(h.report.steps.length, 2);
});

const openMenu = { action: 'click', anchor: step.anchor, target: 'Open menu', expect: step.target };
function clickDismissFixture(options = {}) {
  return fixture({ ...options, captures: [frames[0], ...(options.captures ?? [frames[0], frames[0], frames[1], frames[1], frames[2]])],
    change: (o, id) => {
      if (id === 0) o.lines = [line(step.anchor, 60, 60), line('Open menu')];
      options.change?.(o, id);
    } });
}

test('reuse dismiss trial uses the preceding physical click result and still captures before key and after', async () => {
  const h = clickDismissFixture();
  await h.run([openMenu, step], { reuseDismissObservation: true });
  assert.equal(h.captureCount, 6);
  assert.deepEqual(h.recognized, [0, 1, 2]);
  assert.equal(h.report.steps[1].reusedBefore, true);
  assert.equal(h.report.steps[0].reusedBefore, undefined);
  assert.equal(h.report.steps[1].dismissFrames.beforeKey, describeFrame(frames[1]).sha256);
  assert.deepEqual(h.events.slice(-2), [escape(true), escape(false)]);
});

for (const [name, change] of [
  ['missing pane', (o) => { o.lines = o.lines.filter(({ text }) => text !== step.expect); }],
  ['cropped result', (o) => { o.crop = { x: 0, y: 0, w: 1920, h: 1080 }; }],
  ['invalid digest', (o) => { o.sha256 = 'invalid'; }],
  ['unbound digest', (o) => { o.sha256 = '0'.repeat(64); }],
]) {
  test(`reuse dismiss falls back to fresh capture for ${name}`, async () => {
    const h = clickDismissFixture({ captures: [frames[0], frames[0], frames[1], frames[4], frames[4], frames[2]],
      change: (o, id) => { if (id === 1) change(o); if (id === 4) o.lines.push(line(step.target, 1000, 400)); } });
    await h.run([openMenu, step], { reuseDismissObservation: true });
    assert.equal(h.report.steps[1].reusedBefore, false);
    assert.equal(h.captureCount, 7);
    assert.deepEqual(h.recognized, [0, 1, 4, 2]);
  });
}

test('reused dismiss refuses a changed frame failing the full semantic guard before Escape', async () => {
  const h = clickDismissFixture({ captures: [frames[0], frames[0], frames[1], frames[2]] });
  await assert.rejects(h.run([openMenu, step], { reuseDismissObservation: true }), /menu|matching/i);
  assert.equal(h.report.steps.length, 1);
  assert.deepEqual(h.recognized, [0, 1, 2]);
  assert.equal(h.events.some((event) => event.event_type === 'key'), false);
});

test('reused dismiss recognizes a changed JPEG with the full semantic guard', async () => {
  const h = clickDismissFixture({ captures: [frames[0], frames[0], frames[1], frames[4], frames[2]],
    change: (o, id) => { if (id === 4) o.lines.push(line(step.target, 1000, 400)); } });
  await h.run([openMenu, step], { reuseDismissObservation: true });
  assert.equal(h.report.steps[1].reusedBefore, true);
  assert.deepEqual(h.recognized, [0, 1, 4, 2]);
  assert.equal(h.captureCount, 6);
  assert.deepEqual(h.events.slice(-2), [escape(true), escape(false)]);
});

test('reuse dismiss trial never reuses another workflow or a preceding dismissal result', async () => {
  const h = fixture({ captures: [frames[0], frames[0], frames[2], frames[1], frames[1], frames[3]] });
  await h.run([step, step], { reuseDismissObservation: true });
  assert.deepEqual(h.report.steps.map(({ reusedBefore }) => reusedBefore), [false, false]);
  assert.equal(h.captureCount, 6);
  const next = fixture();
  await next.run([step], { reuseDismissObservation: true });
  assert.equal(next.report.steps[0].reusedBefore, false);
  assert.equal(next.captureCount, 3);
});

for (const trial of [undefined, { reuseDismissObservation: false }]) {
  test(`dismiss preserves default capture ordering with trial ${JSON.stringify(trial)}`, async () => {
    const h = clickDismissFixture({ captures: [frames[0], frames[0], frames[1], frames[1], frames[1], frames[2]] });
    await h.run([openMenu, step], trial);
    assert.equal(h.captureCount, 7);
    assert.deepEqual(h.recognized, [0, 1, 1, 2]);
    assert.equal(h.report.steps[1].reusedBefore, trial ? false : undefined);
  });
}
