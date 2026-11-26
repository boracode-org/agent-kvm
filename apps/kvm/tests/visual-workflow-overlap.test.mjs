import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { describeFrame, withFrameControl } from '../lib/frame-control.mjs';
import { runVisualWorkflow } from '../lib/visual-workflow.mjs';

const base = Buffer.from('ffd8ffe000040102ffc0000b080438078001011100ffd9', 'hex');
const frame = (id) => { const image = Buffer.from(base); image[6] = id; return image; };
const line = (text) => ({ text, bbox: { x: 10, y: 10, w: 20, h: 20 } });
const step = { action: 'click', anchor: 'Desktop', target: 'Open', expect: 'Opened' };
const deferred = () => Promise.withResolvers();

function fixture({ candidate = true, capture, recognize } = {}) {
  const controller = new AbortController();
  const report = { steps: [] };
  const events = [];
  const captures = [];
  const recognized = [];
  let activeOcr = 0;
  const client = {
    openHid: async () => ({ send: (event) => events.push(event), close() {} }),
    snapshot: async (options) => {
      const index = captures.length;
      captures.push({ options, at: performance.now() });
      if (index < 3) return frame(0);
      assert.deepEqual(events.at(-1), { event_type: 'mouse_button', event: { button: 'left', state: false } });
      assert.equal(options.retries, 0);
      return capture ? capture(index - 3, options) : frame(index - 2);
    },
  };
  const promise = runVisualWorkflow([step], (operation) => withFrameControl(client, operation), async (image) => {
    assert.equal(activeOcr++, 0, 'OCR must remain serial');
    recognized.push(image[6]);
    try {
      if (image[6]) await recognize?.(image[6]);
      return { ...describeFrame(image), lines: [line('Desktop'), line(image[6] === 3 ? 'Opened' : 'Open')] };
    } finally { activeOcr--; }
  }, report, controller.signal, candidate === 'default' ? undefined : { overlapResultCapture: candidate });
  return { promise, controller, report, captures, recognized, events };
}

test('candidate overlaps one paced next capture with current OCR after release, retaining current-frame result', async () => {
  const next = deferred();
  const ocr = deferred();
  const result = fixture({
    capture: (attempt) => { if (attempt === 1) next.resolve(); return frame(attempt === 0 ? 1 : 3); },
    recognize: async (id) => { if (id === 1) { await next.promise; await ocr.promise; } },
  });
  try {
    await Promise.race([next.promise, delay(700).then(() => assert.fail('next capture did not overlap OCR'))]);
    assert.deepEqual(result.recognized, [0, 1]);
    assert.equal(result.report.steps.length, 0, 'a future successful JPEG cannot authorize current-frame success');
    assert.equal(result.captures.length, 5, 'at most one capture may be pending');
    assert.ok(result.captures[4].at - result.captures[3].at >= 28, 'retain 30ms retry pacing');
  } finally { next.resolve(); ocr.resolve(); }
  await result.promise;
  assert.deepEqual(result.recognized, [0, 1, 3]);
  assert.equal(result.report.steps[0].resultCaptures, 2);
  assert.equal(result.report.steps[0].after, describeFrame(frame(3)).sha256);
});

for (const mode of ['success', 'cancel', 'timeout', 'ocr failure']) {
  test(`candidate aborts pending capture on ${mode} and handles its rejection`, async () => {
    const pending = deferred();
    const aborted = deferred();
    const finishOcr = deferred();
    const reason = new Error(mode);
    const result = fixture({
      capture: (attempt, { signal }) => {
        if (!attempt) return frame(mode === 'success' ? 3 : 1);
        assert.ok(signal instanceof AbortSignal);
        pending.resolve();
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
          aborted.resolve(); reject(new Error('aborted speculative capture'));
        }, { once: true }));
      },
      recognize: async () => { await pending.promise; await finishOcr.promise; if (mode === 'ocr failure') throw reason; },
    });
    const outcome = mode === 'success' ? result.promise : assert.rejects(result.promise, reason);
    try {
      await Promise.race([pending.promise, delay(700).then(() => assert.fail('pending capture never started'))]);
      if (mode === 'cancel' || mode === 'timeout') {
        result.controller.abort(reason);
        await Promise.race([aborted.promise, delay(300).then(() => assert.fail('abort waited for OCR'))]);
      }
    } finally { finishOcr.resolve(); }
    await outcome;
    await aborted.promise;
    assert.equal(result.captures.length, 5);
  });
}

test('candidate preserves three-capture cap and exact absent-frame OCR skips', async () => {
  const result = fixture({ capture: (attempt) => frame(attempt === 0 ? 0 : 1) });
  await assert.rejects(result.promise, /expected visible result/);
  assert.equal(result.captures.length, 6);
  assert.deepEqual(result.recognized, [0, 1, 1]);
  assert.ok(result.captures[4].at - result.captures[3].at >= 28);
  assert.ok(result.captures[5].at - result.captures[4].at >= 28);
});

test('candidate handles an early speculative rejection and propagates it only after current OCR fails', async () => {
  const failed = deferred();
  const result = fixture({
    capture: (attempt) => { if (attempt) { failed.resolve(); throw new Error('capture failed'); } return frame(1); },
    recognize: async () => { await failed.promise; await delay(10); },
  });
  await assert.rejects(result.promise, /capture failed/);
  assert.deepEqual(result.recognized, [0, 1]);
});

test('a rejected speculative capture cannot override current-frame success', async () => {
  const failed = deferred();
  const result = fixture({
    capture: (attempt) => { if (attempt) { failed.resolve(); return Promise.reject(new Error('capture failed')); } return frame(3); },
    recognize: async () => { await failed.promise; await delay(10); },
  });
  await result.promise;
  assert.equal(result.report.steps[0].after, describeFrame(frame(3)).sha256);
  assert.deepEqual(result.recognized, [0, 3]);
});

test('success before the 30ms pace cancels the scheduled capture', async () => {
  const result = fixture({ capture: () => frame(3) });
  await result.promise;
  await delay(40);
  assert.equal(result.captures.length, 4);
});

test('cancellation while awaiting the next capture retains the caller reason', async () => {
  const pending = deferred();
  const reason = new Error('caller deadline expired');
  const result = fixture({
    capture: (attempt, { signal }) => {
      if (!attempt) return frame(1);
      pending.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        reject(new Error('transport aborted'));
      }, { once: true }));
    },
    recognize: () => pending.promise,
  });
  const outcome = assert.rejects(result.promise, reason);
  await pending.promise;
  await delay(0);
  result.controller.abort(reason);
  await outcome;
});

for (const candidate of [false, 'true', 'default']) {
  test(`overlap requires explicit boolean opt-in (${candidate})`, async () => {
    let recognizing = false;
    const result = fixture({ candidate,
      capture: (attempt) => { assert.equal(recognizing, false); return frame(attempt ? 3 : 1); },
      recognize: async () => { recognizing = true; await delay(50); recognizing = false; },
    });
    await result.promise;
    assert.equal(result.captures.length, 5);
  });
}
