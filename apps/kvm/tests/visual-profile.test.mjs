import assert from 'node:assert/strict';
import test from 'node:test';

const observation = {
  sha256: 'a'.repeat(64), width: 1000, height: 800,
  lines: [line('Review note', 480, 310), line('Confirm', 100, 300), line('Confirm', 500, 420)],
};
const step = { anchor: 'Review note', target: 'Confirm', expect: 'Decision saved' };

test('clickPoint requires a click and explicit containing region', async () => {
  const { validateVisualStep, chooseVisualTarget } = await import('../lib/visual-profile.mjs');
  const scoped = { ...step, action: 'click', region: [0.4, 0.3, 0.9, 0.75], clickPoint: [0.8, 0.6] };
  assert.doesNotThrow(() => validateVisualStep(scoped));
  assert.deepEqual(chooseVisualTarget(observation, scoped), { sha256: observation.sha256, x: 550, y: 430 });
  for (const change of [
    { region: undefined }, { action: 'type' }, { clickPoint: [0.2, 0.6] },
    { clickPoint: [0.8, 0.8] }, { clickPoint: [NaN, 0.6] },
    { clickPoint: [Infinity, 0.6] }, { clickPoint: [1.1, 0.6] },
    { clickPoint: [0.8] }, { clickPoint: { x: 0.8, y: 0.6 } },
  ]) assert.throws(() => validateVisualStep({ ...scoped, ...change }), /clickPoint/);
});

function line(text, x, y) {
  return { text, bbox: { x, y, w: 100, h: 20 } };
}

test('visible duplicate labels refuse unless the operator profile has a unique scoped match', async () => {
  const { chooseVisualTarget } = await import('../lib/visual-profile.mjs');
  assert.throws(() => chooseVisualTarget(observation, step), /found 2/);
  assert.deepEqual(chooseVisualTarget(observation, { ...step, region: [0.4, 0.3, 0.9, 0.75] }), {
    sha256: observation.sha256, x: 550, y: 430,
  });
});

test('a missing anchor or a pre-existing expected result refuses input', async () => {
  const { chooseVisualTarget } = await import('../lib/visual-profile.mjs');
  assert.throws(() => chooseVisualTarget(observation, { ...step, anchor: 'Different dialog' }), /anchor/);
  const completed = { ...observation, lines: [...observation.lines, line('Decision saved', 100, 500)] };
  assert.throws(() => chooseVisualTarget(completed, step), /already visible/);
});

test('partial or out-of-raster target boxes cannot authorize a position', async () => {
  const { chooseVisualTarget } = await import('../lib/visual-profile.mjs');
  assert.throws(() => chooseVisualTarget(observation, { ...step, region: [0.55, 0.3, 0.9, 0.75] }), /found 0/);
  const invalid = { ...observation, lines: [observation.lines[0], line('Confirm', 950, 420)] };
  assert.throws(() => chooseVisualTarget(invalid, step), /found 0/);
});

test('a result verification crop must lie inside the original viewport', async () => {
  const { validateVisualStep } = await import('../lib/visual-profile.mjs');
  assert.doesNotThrow(() => validateVisualStep({ ...step, resultRegion: [0.1, 0.2, 0.5, 0.6] }));
  assert.throws(() => validateVisualStep({ ...step, resultRegion: [0.1, 0.2, 1.1, 0.6] }), /region/);
});

test('focused OCR refuses an already visible result before returning coordinates, scoped to resultRegion', async () => {
  const { choosePhysicalVisualTarget } = await import('../lib/visual-profile.mjs');
  const full = { ...observation, lines: [observation.lines[0]] };
  const scoped = { ...step, action: 'click', region: [0.4, 0.3, 0.9, 0.75], resultRegion: [0.4, 0.3, 0.9, 0.75] };
  const focused = { ...full, lines: [line('Confirm', 500, 420), line('Decision saved', 600, 500)] };
  await assert.rejects(choosePhysicalVisualTarget(full, scoped, async () => focused), /already visible/i);
  const outsideResult = { ...focused, lines: [focused.lines[0], line('Decision saved', 100, 100)] };
  assert.deepEqual(await choosePhysicalVisualTarget(full, scoped, async () => outsideResult),
    { sha256: full.sha256, x: 550, y: 430 });
  await assert.rejects(choosePhysicalVisualTarget(full, { ...scoped, resultRegion: undefined }, async () => outsideResult), /already visible/i);
});
