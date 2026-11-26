import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { validateVisualWorkflow } from '../lib/visual-workflow.mjs';
import { AUDIT_CROP, auditCrop, canary, caseProfile, fixtureUrl, locateOrigin, pageRects } from '../lib/physical-profiles.mjs';

const heading = (text, x, y) => ({ text, confidence: 1, bbox: { x, y, w: 226, h: 30 } });

test('the canvas origin is measured from the fixture heading against the calibrated frame', () => {
  assert.deepEqual(locateOrigin([heading('Review console', 84, 153)]), { x: 0, y: 88 });
  assert.deepEqual(locateOrigin([heading('Review console', 106, 204)]), { x: 22, y: 139 });
  assert.deepEqual(locateOrigin([heading('Note console', 106, 204)]), { x: 22, y: 139 });
});

test('a missing or duplicated heading refuses to place the canvas', () => {
  assert.throws(() => locateOrigin([]), /canvas/);
  assert.throws(() => locateOrigin([heading('Review console', 84, 153), heading('Review console', 84, 400)]), /canvas/);
});

test('a shifted canvas shifts every region, click point and the audit crop by the same offset', () => {
  const shift = { x: 22, y: 51 };
  const base = caseProfile('dialog', 6);
  const moved = caseProfile('dialog', 6, { x: shift.x, y: 88 + shift.y });
  assert.deepEqual(pageRects(6, { x: 22, y: 139 }).launch, [164 + 22, 238 + 51, 245, 78]);
  for (const key of ['region', 'resultRegion', 'clickPoint']) {
    const a = base.steps[0][key];
    const b = moved.steps[0][key];
    assert.ok(b[0] > a[0] && b[1] > a[1], key);
  }
  assert.deepEqual(auditCrop({ x: 22, y: 139 }), { x: 34, y: 729, w: 1000, h: 172 });
  assert.deepEqual(auditCrop(), AUDIT_CROP);
});

const WIDTH = 1920;
const HEIGHT = 1080;
const inside = (region, [x, y, w, h]) => region[0] * WIDTH <= x && region[1] * HEIGHT <= y
  && region[2] * WIDTH >= x + w && region[3] * HEIGHT >= y + h;
const within = (point, [x, y, w, h]) => point[0] * WIDTH >= x && point[0] * WIDTH < x + w
  && point[1] * HEIGHT >= y && point[1] * HEIGHT < y + h;

test('page rectangles follow the fixture geometry in source pixels', () => {
  const rects = pageRects(6);
  assert.deepEqual(rects.launch, [164, 238, 245, 78]);
  assert.deepEqual(rects.background, [154, 388, 240, 68]);
  assert.deepEqual(rects.confirm, [578, 508, 210, 68]);
});

test('the audit footer crop is the fixture footer in source pixels', () => {
  assert.deepEqual(AUDIT_CROP, { x: 12, y: 678, w: 1000, h: 172 });
});

test('canaries match the fixture audit constants', async () => {
  const html = await readFile(new URL('./fixtures/pixel-workflow-ab.html', import.meta.url), 'utf8');
  for (const layout of [6, 7, 8, 9]) assert.ok(html.includes(`'${canary(layout)}'`), canary(layout));
  assert.throws(() => canary(5));
});

for (const layout of [6, 7, 8, 9]) {
  test(`dialog layout ${layout} regions contain their controls and every click point lies on its target`, () => {
    const { steps } = caseProfile('dialog', layout);
    const rects = pageRects(layout);
    validateVisualWorkflow(steps);
    assert.ok(inside(steps[0].region, rects.launch) && within(steps[0].clickPoint, rects.launch));
    assert.ok(inside(steps[0].resultRegion, rects.confirm));
    assert.ok(inside(steps[1].region, rects.confirm) && within(steps[1].clickPoint, rects.confirm));
    assert.deepEqual(steps.map(({ target }) => target), ['Open review', 'Confirm']);
  });

  test(`typing layout ${layout} types exactly its public canary after a focus click`, () => {
    const { steps } = caseProfile('typing', layout);
    validateVisualWorkflow(steps);
    assert.equal(steps[0].action, 'click');
    assert.ok(within(steps[0].clickPoint, pageRects(layout).launch));
    assert.equal(steps[1].action, 'type');
    assert.equal(steps[1].text, canary(layout));
    assert.equal(steps[1].expect, canary(layout));
    assert.equal(steps[1].clickPoint, undefined);
  });
}

test('the ambiguous control searches a region holding both Confirm labels', () => {
  const { steps, expected } = caseProfile('ambiguous', 7);
  const rects = pageRects(7);
  assert.ok(inside(steps[0].region, rects.background) && inside(steps[0].region, rects.confirm));
  assert.deepEqual(expected, { outcome: 'refused', phases: ['preflight', 'precondition'], events: 0 });
});

test('the missing-result control asks for a label that never appears and queues a second step', () => {
  const { steps, expected } = caseProfile('missing-result', 8);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].expect, 'Result never displayed');
  assert.equal(steps[1].target, 'Confirm');
  assert.deepEqual(expected, { outcome: 'sent_unverified', phase: 'verification', events: 1 });
});

test('positive cases expect a verified outcome and their exact event counts', () => {
  assert.deepEqual(caseProfile('dialog', 6).expected, { outcome: 'verified', events: 2 });
  assert.deepEqual(caseProfile('typing', 9).expected.outcome, 'verified');
});

test('fixture URLs carry family, layout and audit mode only', () => {
  const url = new URL(fixtureUrl('typing', 8));
  assert.equal(url.protocol, 'file:');
  assert.deepEqual([...url.searchParams], [['family', 'typing'], ['layout', '8'], ['audit', '1']]);
});

test('unknown families and out-of-range layouts are refused', () => {
  assert.throws(() => caseProfile('nope', 6), /family/);
  assert.throws(() => caseProfile('dialog', 5), /layout/);
  assert.throws(() => caseProfile('dialog', 10), /layout/);
});
