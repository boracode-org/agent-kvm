/**
 * Frozen physical-acceptance cases for the owned canvas fixture
 * (tests/fixtures/pixel-workflow-ab.html), derived from its drawing code.
 *
 * Geometry is source pixels on a 1920x1080 HDMI raster with the fixture's
 * 1024x768 canvas at 1:1, its top edge below the browser chrome. The first
 * visual preflight still has to find every target in its region, so a window
 * that is laid out differently is refused rather than clicked.
 */
export const FRAME = { width: 1920, height: 1080 };
/** Source-pixel position of the canvas's top-left corner in the calibrated fullscreen frame. */
export const DEFAULT_ORIGIN = { x: 0, y: 88 };
// Heading text position in that calibrated frame (Vision "accurate" bbox of "Review console"),
// so a window that moved is measured, not assumed.
const REFERENCE_HEADING = { x: 84, y: 153 };
const FOOTER = { x: 12, y: 590, w: 1000, h: 172 };
export const AUDIT_CROP = auditCrop(DEFAULT_ORIGIN);
export const FIXTURE_FILE = 'file:///Users/Shared/agent-kvm/fixtures/kvm-fixture-01/pixel-workflow-ab.html';

const WORDS = { 6: 'six', 7: 'seven', 8: 'eight', 9: 'nine' };
const FAMILIES = ['dialog', 'typing', 'ambiguous', 'missing-result'];
const PAD = { x: 14, y: 10 };

function checkLayout(layout) {
  if (!Number.isInteger(layout) || layout < 6 || layout > 9) throw new Error('layout must be 6, 7, 8 or 9');
}

export const canary = (layout) => {
  checkLayout(layout);
  return `Public KVM proof ${WORDS[layout]}`;
};

/** The audit footer in source pixels for a canvas at `origin`. */
export function auditCrop(origin = DEFAULT_ORIGIN) {
  return { x: FOOTER.x + origin.x, y: FOOTER.y + origin.y, w: FOOTER.w, h: FOOTER.h };
}

/** Canvas origin from the single fixture heading ("Review console" or "Note console") in Vision lines. */
export function locateOrigin(lines) {
  const found = (lines ?? []).filter(({ text }) => /^(review|note) console$/i.test(String(text).trim()));
  if (found.length !== 1 || !Number.isFinite(found[0].bbox?.x) || !Number.isFinite(found[0].bbox?.y)) {
    throw new Error('the fixture canvas was not found exactly once in the frame');
  }
  const { x, y } = found[0].bbox;
  return { x: DEFAULT_ORIGIN.x + x - REFERENCE_HEADING.x, y: DEFAULT_ORIGIN.y + y - REFERENCE_HEADING.y };
}

export function pageRects(layout, origin = DEFAULT_ORIGIN) {
  checkLayout(layout);
  const offset = layout * 13;
  const rect = (x, y, w, h) => [x + origin.x, y + origin.y, w, h];
  return {
    launch: rect(86 + offset, 150, 245, 78),
    background: rect(76 + offset, 300, 240, 68),
    confirm: rect(500 + offset, 420, 210, 68),
    savedText: rect(70, 447, 390, 55),
    focusText: rect(86 + offset - 10, 296, 430, 52),
    typedText: rect(86 + offset - 10, 392, 540, 50),
  };
}

/** Normalized [left, top, right, bottom] covering the pixel rectangles, rounded outward. */
function region(...rects) {
  const left = Math.min(...rects.map(([x]) => x)) - PAD.x;
  const top = Math.min(...rects.map(([, y]) => y)) - PAD.y;
  const right = Math.max(...rects.map(([x, , w]) => x + w)) + PAD.x;
  const bottom = Math.max(...rects.map(([, y, , h]) => y + h)) + PAD.y;
  const lo = (value, extent) => Math.floor(Math.max(0, value) / extent * 10_000) / 10_000;
  const hi = (value, extent) => Math.ceil(Math.min(extent, value) / extent * 10_000) / 10_000;
  return [lo(left, FRAME.width), lo(top, FRAME.height), hi(right, FRAME.width), hi(bottom, FRAME.height)];
}

const point = ([x, y, w, h], fx = 0.5, fy = 0.5) => [
  Math.round((x + w * fx) / FRAME.width * 10_000) / 10_000,
  Math.round((y + h * fy) / FRAME.height * 10_000) / 10_000,
];

export function fixtureUrl(family, layout) {
  checkLayout(layout);
  if (!FAMILIES.includes(family)) throw new Error('unknown family');
  return `${FIXTURE_FILE}?${new URLSearchParams({ family, layout: String(layout), audit: '1' })}`;
}

export function caseProfile(family, layout, origin = DEFAULT_ORIGIN) {
  if (!FAMILIES.includes(family)) throw new Error('unknown family');
  const rects = pageRects(layout, origin);
  const review = { anchor: 'Review console', retain: 'Background untouched' };
  const open = { action: 'click', ...review, target: 'Open review', expect: 'Confirm',
    region: region(rects.launch), resultRegion: region(rects.confirm), clickPoint: point(rects.launch, 0.7, 0.6) };
  const confirm = { action: 'click', ...review, target: 'Confirm', expect: 'Decision saved',
    region: region(rects.confirm), resultRegion: region(rects.savedText), clickPoint: point(rects.confirm) };
  let steps;
  let expected;
  if (family === 'dialog') {
    steps = [open, confirm];
    expected = { outcome: 'verified', events: 2 };
  } else if (family === 'ambiguous') {
    steps = [{ ...confirm, region: region(rects.background, rects.confirm) }];
    // Refusing at the OCR preflight or at the workflow precondition both mean no input was sent.
    expected = { outcome: 'refused', phases: ['preflight', 'precondition'], events: 0 };
  } else if (family === 'missing-result') {
    steps = [{ ...open, expect: 'Result never displayed' }, confirm];
    expected = { outcome: 'sent_unverified', phase: 'verification', events: 1 };
  } else {
    const text = canary(layout);
    steps = [
      { action: 'click', anchor: 'Note console', target: 'Edit note', expect: 'Note field focused',
        region: region(rects.launch), resultRegion: region(rects.focusText), clickPoint: point(rects.launch, 0.7, 0.6) },
      { action: 'type', anchor: 'Note console', target: 'Note field focused', expect: text, text,
        resultRegion: region(rects.typedText) },
    ];
    // Chrome may report the whole string in one input event, so the count is a bound.
    expected = { outcome: 'verified', maxEvents: 1 + text.length };
  }
  return { width: FRAME.width, height: FRAME.height, steps, family, layout, expected };
}
