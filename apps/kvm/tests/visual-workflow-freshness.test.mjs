import assert from 'node:assert/strict';
import test from 'node:test';
import { describeFrame, withFrameControl } from '../lib/frame-control.mjs';
import { runVisualWorkflow } from '../lib/visual-workflow.mjs';

const base = Buffer.from('ffd8ffe000040102ffc0000b080438078001011100ffd9', 'hex');
const frames = Array.from({ length: 4 }, (_, index) => {
  const frame = Buffer.from(base);
  frame[6] = index;
  return frame;
});
const step = { action: 'click', anchor: 'Desktop', target: 'Open', expect: 'Opened' };
const line = (text, x = 10) => ({ text, bbox: { x, y: 10, w: 20, h: 20 } });
const offsetStep = { ...step, region: [0, 0, 0.8, 0.8], clickPoint: [0.5, 0.5] };

for (const [name, grabTimes, refusedAfter] of [
  ['advancing clock', [10, 11, 12, 13], undefined],
  ['duplicate unchanged guard', [10, 10, 12, 13], undefined],
  ['older pre-move frame', [10, 9, 12, 13], 0],
  ['older pre-press frame', [10, 11, 10, 13], 1],
  ['result grabbed before the guard response', [10, 11, 12, 12.1], 3],
  ['changed result reusing the guard timestamp', [10, 11, 12, 12], 3],
  ['missing clock after a timed guard', [10, 11, 12, null], 3],
  ['unchanged result followed by a fresh result', [10, 11, 12, 12, 13], undefined],
]) {
  test(`physical capture ordering handles ${name}`, async () => {
    const events = [];
    const report = { steps: [] };
    let index = 0;
    const client = {
      async snapshot({ captureTiming } = {}) {
        const capture = index++;
        const image = frames[capture < grabTimes.length - 1 ? 0 : 3];
        const grab = grabTimes[capture];
        return captureTiming ? { jpeg: image, timing: { device: {
          available: grab !== null, valid: true, timestamps: grab === null ? {} : { grab, send: grab + 0.2 },
        } } } : image;
      },
      openHid: async () => ({ send: (event) => events.push(event.event_type), close() {} }),
    };
    const observe = async (image) => ({ ...describeFrame(image),
      lines: [line('Desktop'), line(image[6] === 3 ? 'Opened' : 'Open')] });
    const running = runVisualWorkflow([step], (operation) => withFrameControl(client, operation), observe, report);
    if (refusedAfter === undefined) {
      await running;
      assert.equal(report.steps.length, 1);
      assert.equal(report.steps[0].resultCaptures, grabTimes.length - 3);
      assert.equal(events.length, 3);
    } else {
      await assert.rejects(running, /HDMI capture timestamp/);
      assert.equal(events.length, refusedAfter);
      assert.deepEqual(report.steps, []);
    }
  });
}

for (const scenario of ['unchanged', 'moved', 'changed at press', 'cropped result']) {
  test(`physical click observation handoff checks ${scenario}`, async () => {
    const next = { action: 'click', anchor: 'Desktop', target: 'Confirm', expect: 'Confirmed' };
    const events = [];
    const captures = [];
    const recognized = [];
    const report = { steps: [] };
    let clicks = 0;
    let afterFirstCaptures = 0;
    const client = {
      snapshot: async () => {
        let index = 0;
        if (clicks === 1) {
          if (++afterFirstCaptures > (scenario === 'changed at press' ? 2 : 1)
              && (scenario === 'moved' || scenario === 'changed at press')) index = 2;
          else index = 1;
        } else if (clicks === 2) index = 3;
        captures.push(index);
        return frames[index];
      },
      openHid: async () => ({ send(event) {
        events.push(event.event_type);
        if (event.event_type === 'mouse_button' && !event.event.state) clicks++;
      }, close() {} }),
    };
    const observe = async (image) => {
      const index = image[6];
      recognized.push(index);
      const lines = [line('Desktop'), ...[
        [line('Open')], [line('Opened'), line('Confirm')],
        [line('Opened'), line('Confirm', 40)], [line('Confirmed')],
      ][index]];
      return { ...describeFrame(image), lines,
        ...(scenario === 'cropped result' && index === 1 && afterFirstCaptures === 1 ? { crop: {} } : {}) };
    };
    const done = runVisualWorkflow([step, next], (operation) => withFrameControl(client, operation),
      observe, report, undefined, { reuseClickObservation: true });
    if (scenario === 'moved' || scenario === 'changed at press') {
      await assert.rejects(done, /coordinates changed before input/);
      assert.equal(report.steps.length, 1);
      assert.equal(clicks, 1);
      assert.equal(events.length, scenario === 'moved' ? 3 : 4);
      assert.equal(recognized.at(-1), 2);
    } else {
      await done;
      const reused = scenario === 'unchanged';
      assert.equal(report.steps[1].reusedBefore, reused);
      assert.equal(events.length, 6);
      assert.deepEqual(captures, reused ? [0, 0, 0, 1, 1, 1, 3] : [0, 0, 0, 1, 1, 1, 1, 3]);
      assert.deepEqual(recognized, reused ? [0, 1, 3] : [0, 1, 1, 3]);
    }
  });
}

for (const [captureIndex, phase, eventsBeforeAbort] of [
  [0, 'observation', []],
  [1, 'pre-move guard', []],
  [2, 'pre-press guard', ['mouse_move']],
  [3, 'serial result', ['mouse_move', 'mouse_button', 'mouse_button']],
]) {
  test(`a stalled ${phase} capture aborts and releases the demand connection`, async () => {
    const caller = new AbortController();
    const stopped = new Error('desktop window expired');
    const entered = Promise.withResolvers();
    const events = [];
    const recognized = [];
    const report = { steps: [] };
    let capture = 0;
    let closed = 0;
    const client = {
      snapshot: async ({ signal } = {}) => {
        const index = capture++;
        if (index !== captureIndex) return frames[index];
        entered.resolve();
        assert.equal(signal, caller.signal, 'the capture must receive the caller signal');
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
      openHid: async () => ({ send: (event) => events.push(event), close: () => { closed++; } }),
    };
    const observe = async (frame) => {
      recognized.push(frame[6]);
      return { ...describeFrame(frame), lines: [line('Desktop'), line('Open')] };
    };
    const done = runVisualWorkflow([step], (operation) => withFrameControl(client, operation), observe, report, caller.signal);
    const refused = assert.rejects(done, (error) => error === stopped);
    await entered.promise;
    caller.abort(stopped);
    await refused;
    assert.deepEqual(events.map(({ event_type }) => event_type), eventsBeforeAbort);
    if (captureIndex === 3) assert.equal(events.at(-1).event.state, false);
    assert.equal(recognized.length, captureIndex);
    assert.deepEqual(report.steps, []);
    assert.equal(closed, 1);
  });
}

test('physical clickPoint changes only HID location and preserves fresh label center checks', async () => {
  const result = await run(undefined, undefined, 2, frames, offsetStep);
  await result.promise;
  assert.deepEqual(result.events[0], { event_type: 'mouse_move', event: { to: { x: 0, y: 0 } } });
  assert.deepEqual(result.recognized, [0, 1, 2, 3]);
  for (const phase of [1, 2]) {
    const moved = await run((o) => { o.lines[1].bbox.x++; }, undefined, phase, frames, offsetStep);
    await assert.rejects(moved.promise, /coordinates changed/);
    assert.deepEqual(moved.events.map(({ event_type }) => event_type), phase === 1 ? [] : ['mouse_move']);
  }
});

test('browser workflow rejects clickPoint before capture or input', async () => {
  await assert.rejects(runVisualWorkflow([offsetStep], async (operation) => operation({
    capture: async () => assert.fail('browser must refuse before capture'),
    click: async () => assert.fail('browser must refuse input'),
  }), async () => {}, { steps: [] }), /physical/);
});

test('normalized corner clickPoints stay in the physical raster', async () => {
  for (const [point, axis] of [[0, -32768], [1, undefined]]) {
    const result = await run(undefined, undefined, 2, frames, {
      ...step, region: [0, 0, 1, 1], clickPoint: [point, point],
    });
    await result.promise;
    const { width, height } = describeFrame(frames[0]);
    const deviceAxis = (extent) => Math.round((extent - 1) / extent * 65535 - 32768);
    assert.deepEqual(result.events[0].event.to, { x: axis ?? deviceAxis(width), y: axis ?? deviceAxis(height) });
  }
});

async function run(change, cancel, changeAt = 2, captures = frames, visualStep = step, trial, onCapture) {
  const events = [];
  const recognized = [];
  const report = { steps: [] };
  const controller = new AbortController();
  let index = 0;
  const client = {
    snapshot: async () => { onCapture?.(index, controller); return captures[Math.min(index++, captures.length - 1)]; },
    openHid: async () => ({ send: (event) => events.push(event), close() {} }),
  };
  const observe = async (frame, region) => {
    const id = frame[6];
    recognized.push(id);
    if (id === cancel) controller.abort(new Error('cancelled in OCR'));
    const lines = id === 3 ? [line('Desktop'), line('Opened')] : [line('Desktop'), line('Open')];
    const observation = { ...describeFrame(frame), lines };
    if (id === changeAt && change) change(observation, region);
    return observation;
  };
  const promise = runVisualWorkflow([visualStep], (operation) => withFrameControl(client, operation), observe, report, controller.signal, trial);
  return { promise, events, recognized, report, get captureCount() { return index; } };
}

test('click guard OCR reuse keeps captures, HID and verification identical with 4 -> 3 OCR calls', async () => {
  const results = [];
  for (const reuseClickGuardOcr of [undefined, false, true]) {
    const result = await run(undefined, undefined, 2, [frames[0], frames[1], Buffer.from(frames[1]), frames[3]], step,
      reuseClickGuardOcr === undefined ? undefined : { reuseClickGuardOcr });
    await result.promise;
    results.push(result);
    assert.equal(result.captureCount, 4);
    assert.deepEqual(result.recognized, reuseClickGuardOcr ? [0, 1, 3] : [0, 1, 1, 3]);
    assert.equal(result.report.steps[0].reusedClickGuardOcr, reuseClickGuardOcr);
    if (reuseClickGuardOcr !== undefined) assert.equal(result.report.ocrCalls, reuseClickGuardOcr ? 3 : 4);
  }
  for (const result of results.slice(1)) {
    assert.deepEqual(result.events, results[0].events);
    assert.deepEqual(result.report.steps[0].clickFrames, results[0].report.steps[0].clickFrames);
    assert.equal(result.report.steps[0].after, results[0].report.steps[0].after);
  }
});

test('opt-in click guard OCR refuses changed prepress and invalid first-guard OCR', async () => {
  for (const phase of [1, 2]) {
    for (const change of [
      (o) => { o.lines.push(line('Open')); },
      (o) => { o.sha256 = '0'.repeat(64); },
      (o) => { o.lines[1].bbox.x++; },
      (o) => { o.crop = { x: 0, y: 0, w: 10, h: 10 }; },
    ]) {
      const result = await run(change, undefined, phase, frames, step, { reuseClickGuardOcr: true });
      await assert.rejects(result.promise);
      assert.deepEqual(result.events.map(({ event_type }) => event_type), phase === 1 ? [] : ['mouse_move']);
    }
  }
});

test('opt-in identical prepress still refuses cancellation after its independent capture', async () => {
  const result = await run(undefined, undefined, 2, [frames[0], frames[1], frames[1], frames[3]], step,
    { reuseClickGuardOcr: true }, (index, controller) => { if (index === 2) controller.abort(new Error('window expired')); });
  await assert.rejects(result.promise, /window expired/);
  assert.equal(result.captureCount, 3);
  assert.deepEqual(result.events.map(({ event_type }) => event_type), ['mouse_move']);
});

test('opt-in guard reuse requires successful source-bound focused OCR and coordinates', async () => {
  for (const invalid of [false, true]) {
    const result = await run((o, region) => {
      if (!region) o.lines.pop();
      else if (invalid) o.sha256 = '0'.repeat(64);
    }, undefined, 1, [frames[0], frames[1], frames[1], frames[3]],
    { ...step, region: [0, 0, 0.8, 0.8] }, { reuseClickGuardOcr: true });
    if (invalid) {
      await assert.rejects(result.promise, /focused OCR frame/);
      assert.deepEqual(result.events, []);
    } else {
      await result.promise;
      assert.deepEqual(result.recognized, [0, 1, 1, 3]);
      assert.equal(result.captureCount, 4);
      assert.equal(result.report.steps[0].reusedClickGuardOcr, true);
    }
  }
});

test('opt-in guard cache never crosses click steps', async () => {
  const captures = [frames[0], frames[1], frames[1], frames[3], frames[0], frames[1], frames[1], frames[3]];
  const recognized = [];
  const events = [];
  const report = { steps: [] };
  const client = {
    snapshot: async () => { assert.ok(captures.length); return captures.shift(); },
    openHid: async () => ({ send: (event) => events.push(event), close() {} }),
  };
  await runVisualWorkflow([step, step], (operation) => withFrameControl(client, operation), async (image) => {
    recognized.push(image[6]);
    return { ...describeFrame(image), lines: [line('Desktop'), line(image[6] === 3 ? 'Opened' : 'Open')] };
  }, report, undefined, { reuseClickGuardOcr: true });
  assert.deepEqual(recognized, [0, 1, 3, 0, 1, 3]);
  assert.equal(captures.length, 0);
  assert.equal(events.length, 6);
  assert.deepEqual(report.steps.map(({ reusedClickGuardOcr }) => reusedClickGuardOcr), [true, true]);
});

test('visual clicks requalify changing pixels before movement and press with raw hashes retained', async () => {
  const result = await run();
  await result.promise;
  assert.deepEqual(result.recognized, [0, 1, 2, 3]);
  assert.deepEqual(result.events.map(({ event_type }) => event_type), ['mouse_move', 'mouse_button', 'mouse_button']);
  assert.deepEqual(result.report.steps[0].clickFrames, {
    beforeMove: describeFrame(frames[1]).sha256,
    beforePress: describeFrame(frames[2]).sha256,
  });
  assert.equal(result.report.steps[0].before, describeFrame(frames[0]).sha256);
  assert.equal(result.report.steps[0].resultOcrSkips, 0);
});

for (const [name, change] of [
  ['moved target', (o) => { o.lines[1].bbox.x++; }],
  ['missing anchor', (o) => { o.lines.shift(); }],
  ['ambiguous anchor', (o) => { o.lines.push(line('Desktop')); }],
  ['ambiguous target', (o) => { o.lines.push(line('Open')); }],
  ['already visible result', (o) => { o.lines.push(line('Opened')); }],
  ['changed raster', (o) => { o.width++; }],
  ['unbound OCR', (o) => { o.sha256 = '0'.repeat(64); }],
]) {
  for (const phase of [1, 2]) {
    test(`visual click refuses ${name} before ${phase === 1 ? 'movement' : 'press'}`, async () => {
      const result = await run(change, undefined, phase);
      await assert.rejects(result.promise);
      assert.deepEqual(result.events.map(({ event_type }) => event_type), phase === 1 ? [] : ['mouse_move']);
    });
  }
}

test('cancellation during fresh OCR prevents pressing', async () => {
  const result = await run(undefined, 2);
  await assert.rejects(result.promise, /cancelled in OCR/);
  assert.deepEqual(result.events.map(({ event_type }) => event_type), ['mouse_move']);
});

test('identical guard frames keep the exact-hash fast path without extra OCR', async () => {
  const result = await run(undefined, undefined, 2, [frames[0], frames[0], frames[0], frames[3]]);
  await result.promise;
  assert.deepEqual(result.recognized, [0, 3]);
  assert.deepEqual(result.report.steps[0].clickFrames, {
    beforeMove: describeFrame(frames[0]).sha256, beforePress: describeFrame(frames[0]).sha256,
  });
});

test('physical results skip OCR for both verified absent frames and still capture each retry', async () => {
  const result = await run(undefined, undefined, 2,
    [frames[0], frames[1], frames[2], frames[0], frames[2], frames[3]]);
  await result.promise;
  assert.deepEqual(result.recognized, [0, 1, 2, 3]);
  assert.equal(result.report.steps[0].resultCaptures, 3);
  assert.equal(result.report.steps[0].resultOcrSkips, 2);
  assert.equal(result.captureCount, 6);
});

test('physical unchanged results exhaust the same budget without OCR or success', async () => {
  const result = await run(undefined, undefined, 2,
    [frames[0], frames[1], frames[2], frames[2]]);
  await assert.rejects(result.promise, /expected visible result was absent or ambiguous/);
  assert.deepEqual(result.recognized, [0, 1, 2]);
  assert.equal(result.report.steps.length, 0);
  assert.equal(result.captureCount, 6);
});

test('physical skipped result OCR increments existing trial counters exactly', async () => {
  const result = await run(undefined, undefined, 2,
    [frames[0], frames[1], frames[2], frames[0], frames[2], frames[3]], step,
    { reuseIdenticalOcr: false });
  await result.promise;
  assert.equal(result.report.ocrCalls, 4);
  assert.equal(result.report.ocrReuses, 2);
  assert.equal(result.report.steps[0].resultOcrSkips, 2);
});

test('changed result dimensions and cancellation still refuse verification', async () => {
  const resized = await run((o) => { o.width++; }, undefined, 3);
  await assert.rejects(resized.promise, /screen raster changed after input/);
  const cancelled = await run(undefined, 3);
  await assert.rejects(cancelled.promise, /cancelled in OCR/);
});

test('software result captures still OCR identical pre-action bytes', async () => {
  const captures = [frames[0], frames[0], frames[3]];
  const recognized = [];
  const report = { steps: [] };
  await runVisualWorkflow([step], async (operation) => operation({
    capture: async () => captures.shift(), click: async () => {},
  }), async (image) => {
    recognized.push(image[6]);
    return { ...describeFrame(image), lines: [line('Desktop'), line(image[6] === 3 ? 'Opened' : 'Open')] };
  }, report);
  assert.deepEqual(recognized, [0, 0, 3]);
  assert.equal(Object.hasOwn(report.steps[0], 'resultOcrSkips'), false);
});

test('changed physical results still receive OCR on every retry', async () => {
  const changed = Buffer.from(frames[1]);
  changed[6] = 4;
  const result = await run(undefined, undefined, 2,
    [frames[0], frames[1], frames[2], changed, changed, frames[3]]);
  await result.promise;
  assert.deepEqual(result.recognized, [0, 1, 2, 4, 4, 3]);
});

test('fresh OCR enforces retained state before pressing', async () => {
  const result = await run((o) => { o.lines = o.lines.filter(({ text }) => text !== 'Open'); }, undefined, 2,
    frames, { ...step, retain: 'Open' });
  await assert.rejects(result.promise, /retained state/);
  assert.deepEqual(result.events.map(({ event_type }) => event_type), ['mouse_move']);
});

test('visual requalification never relaxes the typing dispatch hash guard', async () => {
  const captures = [frames[0], frames[1], frames[2], frames[3], frames[2]];
  const events = [];
  const client = {
    snapshot: async () => { assert.ok(captures.length); return captures.shift(); },
    openHid: async () => ({ send: (event) => events.push(event), close() {} }),
    print: async () => assert.fail('changed pixels cannot authorize typing'),
  };
  const observe = async (image) => ({ ...describeFrame(image),
    lines: [line('Desktop'), line(image[6] === 3 ? 'Opened' : 'Open')] });
  const report = { steps: [] };
  await assert.rejects(runVisualWorkflow([
    step, { action: 'type', anchor: 'Desktop', target: 'Opened', expect: 'Typed', text: 'Typed' },
  ], (operation) => withFrameControl(client, operation), observe, report), /stale HDMI frame/);
  assert.equal(report.steps.length, 1);
  assert.equal(report.currentStep, 2);
  assert.deepEqual(events.map(({ event_type }) => event_type), ['mouse_move', 'mouse_button', 'mouse_button']);
});

test('physical consecutive typing reuses verified result OCR but captures again inside dispatch', async () => {
  const typed = Buffer.from(frames[3]);
  typed[6] = 4;
  const captures = [frames[0], frames[0], frames[0], frames[3], frames[3], typed];
  const recognized = [];
  const prints = [];
  let captureCount = 0;
  const client = {
    snapshot: async () => { captureCount++; assert.ok(captures.length); return captures.shift(); },
    openHid: async () => ({ send() {}, close() {} }),
    print: async (text) => { assert.equal(captureCount, 5); prints.push(text); },
  };
  const observe = async (image) => {
    recognized.push(image[6]);
    return { ...describeFrame(image), lines: [line('Desktop'), line(image[6] === 4 ? 'Typed' : image[6] === 3 ? 'Opened' : 'Open')] };
  };
  const report = { steps: [] };
  await runVisualWorkflow([
    step, { action: 'type', anchor: 'Desktop', target: 'Opened', expect: 'Typed', text: 'Typed' },
  ], (operation) => withFrameControl(client, operation), observe, report);
  assert.deepEqual(recognized, [0, 3, 4]);
  assert.deepEqual(report.steps.map(({ resultOcrSkips }) => resultOcrSkips), [0, 0]);
  assert.equal(captureCount, 6);
  assert.deepEqual(prints, ['Typed']);
  assert.equal(report.steps[1].before, report.steps[0].after);
});

test('nonphysical consecutive typing still captures and recognizes its precondition', async () => {
  const captures = [frames[0], frames[3], frames[2]];
  const recognized = [];
  await assert.rejects(runVisualWorkflow([
    step, { action: 'type', anchor: 'Desktop', target: 'Opened', expect: 'Typed', text: 'Typed' },
  ], async (operation) => operation({
    capture: async () => captures.shift(),
    click: async () => {},
    type: async () => assert.fail('changed focus must refuse browser typing'),
  }), async (image) => {
    recognized.push(image[6]);
    return { ...describeFrame(image), lines: [line('Desktop'), line(image[6] === 0 ? 'Open' : 'Opened')] };
  }, { steps: [] }), /focus frame changed/);
  assert.deepEqual(recognized, [0, 3, 2]);
});
