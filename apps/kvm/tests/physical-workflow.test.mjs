import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runVisualWorkflow } from '../lib/visual-workflow.mjs';
import { createResidentOcr } from '../lib/resident-ocr.mjs';
import { observeVisual } from '../lib/visual-profile.mjs';

const fieldRegion = [0.45, 0.2, 0.9, 0.9];
const click = { action: 'click', anchor: 'Owned KVM fixture', target: 'Edit', expect: 'Note focused', region: fieldRegion };
const type = { action: 'type', anchor: 'Owned KVM fixture', target: 'Note focused', expect: 'Public note', text: 'Public note' };
const frame = (id, ...entries) => ({
  sha256: id.repeat(64), width: 1920, height: 1080,
  lines: [['Owned KVM fixture', 50, 50], ...entries].map(([text, x, y]) => ({ text, bbox: { x, y, w: 120, h: 24 } })),
});
const start = frame('1', ['Edit', 200, 440], ['Edit', 1000, 440]);
const focused = frame('2', ['Note focused', 1000, 500]);
const completed = frame('3', ['Public note', 1000, 550]);

function harness(frames, observe = async (value) => value) {
  const events = [];
  const report = { passed: false, steps: [] };
  const withControl = async (operation) => {
    events.push(['open']);
    try {
      return await operation({
        capture: async () => {
          const observation = frames.shift();
          assert.ok(observation);
          return observation;
        },
        click: async (frameId, x, y) => events.push(['click', frameId, x, y]),
        type: async (frameId, text) => events.push(['type', frameId, text]),
      });
    } finally {
      events.push(['close']);
    }
  };
  return { events, report, run: (steps, signal, options) => runVisualWorkflow(steps, withControl, observe, report, signal, options) };
}

test('physical workflow verifies scoped click and public typing in one connection', async () => {
  const { events, report, run } = harness([start, focused, focused, completed]);
  await run([click, type]);
  assert.deepEqual(events, [['open'], ['click', start.sha256, 1060, 452], ['type', focused.sha256, type.text], ['close']]);
  assert.deepEqual(report.steps.map(({ action, before, after }) => [action, before, after]), [
    ['click', start.sha256, focused.sha256], ['type', focused.sha256, completed.sha256],
  ]);
  assert.ok(report.steps.every(({ verifiedMs }) => Number.isInteger(verifiedMs) && verifiedMs >= 0));
  assert.equal(report.currentStep, undefined);
});

test('byte-identical OCR reuse still captures each screen and rereads changed pixels', async () => {
  const frames = ['first', 'focused', 'focused', 'finished'];
  const observed = new Map([['first', start], ['focused', focused], ['finished', completed]]);
  const calls = [];
  const inputs = frames.map((value) => Buffer.from(value));
  const { run, events, report } = harness(inputs, async (bytes) => {
    calls.push(bytes.toString());
    return observed.get(bytes.toString());
  });
  await run([click, type], undefined, { reuseIdenticalOcr: true });
  assert.deepEqual(calls, ['first', 'focused', 'finished']);
  assert.equal(inputs.length, 0);
  assert.deepEqual(events.map(([name]) => name), ['open', 'click', 'type', 'close']);
  assert.deepEqual([report.ocrCalls, report.ocrReuses], [3, 1]);
});

test('an observer cannot mutate the retained comparison bytes', async () => {
  const frames = ['first', 'focused', 'focused', 'finished'].map((value) => Buffer.from(value));
  const observed = new Map([['first', start], ['focused', focused], ['finished', completed]]);
  const { run, report } = harness(frames, async (bytes) => {
    const observation = observed.get(bytes.toString());
    bytes.fill(0);
    return observation;
  });
  await run([click, type], undefined, { reuseIdenticalOcr: true });
  assert.deepEqual([report.ocrCalls, report.ocrReuses], [3, 1]);
});

test('changed focus pixels are recognized with reuse enabled and prevent typing', async () => {
  const moved = frame('7', ['Note focused', 1100, 500]);
  const observed = new Map([['first', start], ['focused', focused], ['moved', moved]]);
  const calls = [];
  const { run, events } = harness([...observed.keys()].map((value) => Buffer.from(value)), async (bytes) => {
    const key = bytes.toString();
    calls.push(key);
    return observed.get(key);
  });
  await assert.rejects(run([click, type], undefined, { reuseIdenticalOcr: true }), /focus frame changed/);
  assert.deepEqual(calls, ['first', 'focused', 'moved']);
  assert.deepEqual(events.map(([name]) => name), ['open', 'click', 'close']);
});

test('a moved click target uses the newest geometry with reuse enabled', async () => {
  const save = { action: 'click', anchor: click.anchor, target: 'Save', expect: 'Public note' };
  const beforeMove = frame('2', ['Note focused', 1000, 500], ['Save', 500, 460]);
  const afterMove = frame('7', ['Note focused', 1000, 500], ['Save', 900, 460]);
  const observed = new Map([['first', start], ['next', beforeMove], ['moved', afterMove], ['finished', completed]]);
  const { run, events } = harness([...observed.keys()].map((value) => Buffer.from(value)),
    async (bytes) => observed.get(bytes.toString()));
  await run([click, save], undefined, { reuseIdenticalOcr: true });
  assert.deepEqual(events.at(2), ['click', afterMove.sha256, 960, 472]);
});

test('invalid later step is refused before opening the device', async () => {
  const { events, run } = harness([]);
  await assert.rejects(run([click, { ...type, text: 'bad\ninput' }]), /public text/i);
  assert.deepEqual(events, []);
});

test('ambiguous target and existing result refuse before dispatch', async () => {
  const duplicate = harness([start]);
  await assert.rejects(duplicate.run([{ ...click, region: undefined }]), /matching label.*found 2/);
  assert.deepEqual(duplicate.events, [['open'], ['close']]);
  assert.equal(duplicate.report.phase, 'precondition');
  const existing = harness([frame('4', ['Edit', 1000, 440], ['Note focused', 1000, 500])]);
  await assert.rejects(existing.run([click]), /result was already visible/);
  assert.deepEqual(existing.events, [['open'], ['close']]);
});

test('postcondition retries observation only and stops remaining actions', async () => {
  const outside = frame('4', ['Note focused', 200, 500]);
  const { events, report, run } = harness([start, start, outside, outside]);
  await assert.rejects(run([{ ...click, resultRegion: fieldRegion }, type]), /visible result/);
  assert.deepEqual(events, [['open'], ['click', start.sha256, 1060, 452], ['close']]);
  assert.equal(report.currentStep, 1);
  assert.equal(report.phase, 'verification');
  assert.deepEqual(report.steps, []);
});

test('result region scopes before and after checks to the approved dialog', async () => {
  const background = frame('4', ['Edit', 1000, 440], ['Note focused', 200, 500]);
  const result = frame('6', ['Note focused', 200, 500], ['Note focused', 1000, 500]);
  const { events, run } = harness([background, result]);
  await run([{ ...click, resultRegion: fieldRegion }]);
  assert.deepEqual(events, [['open'], ['click', background.sha256, 1060, 452], ['close']]);
});

test('missing retained state cannot be accepted after input', async () => {
  const guarded = frame('5', ['Edit', 1000, 440], ['Background untouched', 100, 650]);
  const { events, run } = harness([guarded, focused, focused, focused]);
  await assert.rejects(run([{ ...click, retain: 'Background untouched' }]), /retained state/);
  assert.deepEqual(events, [['open'], ['click', guarded.sha256, 1060, 452], ['close']]);
});

test('cancelled workflow never dispatches an action after observation', async () => {
  const controller = new AbortController();
  const { events, run } = harness([start, focused], async (value) => {
    controller.abort(new Error('caller cancelled'));
    return value;
  });
  await assert.rejects(run([click], controller.signal), /caller cancelled/);
  assert.deepEqual(events, [['open'], ['close']]);
});

test('typing requires workflow-established focus and refuses a changed focus frame', async () => {
  const direct = harness([]);
  await assert.rejects(direct.run([type]), /verified focus click/);
  assert.deepEqual(direct.events, []);
  const moved = frame('7', ['Note focused', 1000, 500]);
  const { events, run } = harness([start, focused, moved, completed]);
  await assert.rejects(run([click, type]), /focus frame changed/);
  assert.deepEqual(events, [['open'], ['click', start.sha256, 1060, 452], ['close']]);
});

test('success requires the expected application context after input', async () => {
  const otherScreen = { ...focused, lines: focused.lines.slice(1) };
  const { events, run } = harness([start, otherScreen, otherScreen, otherScreen]);
  await assert.rejects(run([click]), /post-action anchor/);
  assert.deepEqual(events, [['open'], ['click', start.sha256, 1060, 452], ['close']]);

  const transitioned = { ...otherScreen, lines: [...otherScreen.lines, { text: 'Owned editor', bbox: { x: 50, y: 50, w: 120, h: 24 } }] };
  const expected = harness([start, transitioned]);
  await expected.run([{ ...click, afterAnchor: 'Owned editor' }]);
  assert.equal(expected.report.steps.length, 1);
});

const replayDirectory = process.env.KVM_PHYSICAL_REPLAY_DIR;
if (replayDirectory) {
  test('replay a real dialog sequence through the physical workflow Vision checks', async (t) => {
    assert.ok(path.isAbsolute(replayDirectory));
    const profile = JSON.parse(await readFile(new URL('./fixtures/pixel-control-profile.json', import.meta.url), 'utf8'));
    const steps = profile.steps.map((step) => ({ ...step, action: 'click', afterAnchor: 'Device control panel' }));
    const paths = ['before.png', '1-after.png', '1-after.png', '2-after.png'].map((file) => path.join(replayDirectory, file));
    const binary = fileURLToPath(new URL('../bin/kvm-ocr', import.meta.url));
    const worker = createResidentOcr(binary);
    t.after(() => worker.close());
    const { events, report, run } = harness(paths, (file) => observeVisual(binary, file, worker.recognize));
    await run(steps);
    assert.deepEqual(events.map(([action]) => action), ['open', 'click', 'click', 'close']);
    assert.equal(report.steps[0].after, report.steps[1].before);
    assert.ok(report.steps.every(({ before, after, resultCaptures }) => before !== after && resultCaptures === 1));
    t.diagnostic(JSON.stringify({ frames: report.steps.map(({ before, after }) => ({ before, after })), dispatch: 'replay' }));
  });
}
