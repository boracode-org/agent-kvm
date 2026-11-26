import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseTextTarget, findTextMatches, layoutUnchanged, normalizeText } from '../lib/text-target.mjs';

const line = (text, x, y, w = 80, h = 20) => ({ text, confidence: 1, bbox: { x, y, w, h } });
const lines = [line('Install macOS Tahoe', 100, 200), line('Reinstall macOS', 100, 300), line('Disk Utility', 100, 400),
  line('Safari', 900, 40), line('Continue', 600, 700, 120, 30)];
const FRAME = { width: 1920, height: 1080 };

test('text normalisation ignores case, spacing and surrounding punctuation noise', () => {
  assert.equal(normalizeText('  Install   macOS Tahoe '), 'install macos tahoe');
});

test('an engine that drops spaces between words still matches the words the agent asks for', () => {
  const dropped = [line('MonNov236:12PM', 1000, 8, 150, 14), line('Pairedvisual workflowfixture', 100, 66, 300, 16), line('Install macOS', 100, 200)];
  assert.equal(findTextMatches(dropped, { text: 'Mon Nov 23' }, FRAME).length, 1);
  assert.equal(findTextMatches(dropped, { text: 'paired visual workflow fixture', match: 'exact' }, FRAME).length, 1);
  assert.equal(findTextMatches(dropped, { text: 'Install macOS', match: 'exact' }, FRAME).length, 1);
  assert.equal(findTextMatches(dropped, { text: 'Nov 24' }, FRAME).length, 0);
  // Aim proportionally inside the line even when its spaces are missing.
  const target = chooseTextTarget(dropped, { text: 'workflow' }, FRAME);
  assert.ok(target.approximate && target.x > 100 && target.x < 400);
});

test('contains matching finds every line holding the text, exact requires the whole line', () => {
  assert.equal(findTextMatches(lines, { text: 'macos' }, FRAME).length, 2);
  assert.equal(findTextMatches(lines, { text: 'macos', match: 'exact' }, FRAME).length, 0);
  assert.equal(findTextMatches(lines, { text: 'Disk Utility', match: 'exact' }, FRAME).length, 1);
});

test('a unique match targets the centre of its box in source pixels', () => {
  const target = chooseTextTarget(lines, { text: 'Continue' }, FRAME);
  assert.deepEqual([target.x, target.y], [660, 715]);
  assert.equal(target.text, 'Continue');
});

test('a word inside a longer line is aimed at proportionally, so a menu bar item is not clicked at the line centre', () => {
  const bar = [line('Chrome File Edit View History Bookmarks', 36, 8, 390, 17)];
  const target = chooseTextTarget(bar, { text: 'View' }, FRAME);
  // "view" sits at characters 17-21 of 39: centre 19/39 of the width.
  assert.equal(target.approximate, true);
  assert.equal(target.x, Math.round(36 + 390 * (17 + 2) / 39));
  assert.equal(target.y, 17);
  const whole = chooseTextTarget(bar, { text: 'Chrome File Edit View History Bookmarks', match: 'exact' }, FRAME);
  assert.equal(whole.approximate, false);
  assert.equal(whole.x, 231);
});

test('a target hidden under the pointer is accepted only while the rest of the screen text is unchanged', () => {
  const before = [line('Chrome File Edit View History', 36, 8, 390, 17), line('Mon Nov 23', 1758, 8), line('Dock', 800, 1050),
    line('Review console', 100, 200), line('Decision pending', 100, 600)];
  const target = { x: 222, y: 17, bbox: before[0].bbox };
  // The pointer now covers the menu: that line is gone or re-split, everything else is where it was.
  const hidden = [line('Chrome', 36, 8, 50, 17), line('History', 280, 8, 60, 17), ...before.slice(1)];
  assert.equal(layoutUnchanged(before, hidden, target, FRAME), true);
  const changed = [...hidden.slice(0, 2), line('Mon Nov 23', 1758, 8), line('Dock', 800, 1050), line('Review console', 100, 200),
    line('Decision saved', 100, 600)];
  assert.equal(layoutUnchanged(before, changed, target, FRAME), false);
  const shifted = hidden.map((l) => (l.text === 'Review console' ? line('Review console', 100, 260) : l));
  assert.equal(layoutUnchanged(before, shifted, target, FRAME), false);
});

test('OCR noise and a ticking clock do not count as the screen changing, a real change still does', () => {
  const ref = [line('Mon Nov 23 4:47 PM', 1758, 8, 145, 14), line('Bookmarks Profiles Tab', 320, 8, 200, 17),
    line('Review console', 100, 200, 220, 28), line('Decision pending', 100, 600, 250, 30), line('Dock label', 800, 1050)];
  const target = { x: 222, y: 17, bbox: line('View', 200, 8, 40, 17).bbox };
  const noisy = [line('Mon Nov 23 4:48 PM', 1758, 8, 145, 14), line('Bookwrks Profiles Tab', 320, 8, 200, 17),
    ...ref.slice(2)];
  assert.equal(layoutUnchanged(ref, noisy, target, FRAME), true);
  const really = [...noisy.slice(0, 2), line('Review console', 100, 200, 220, 28), line('Decision saved', 100, 600, 250, 30),
    line('Install now', 800, 1050)];
  assert.equal(layoutUnchanged(ref, really, target, FRAME), false);
});

test('too little surrounding text is weak evidence and never counts as unchanged', () => {
  const before = [line('Open', 100, 100), line('Other', 500, 500)];
  assert.equal(layoutUnchanged(before, before, { x: 110, y: 110, bbox: before[0].bbox }, FRAME), false);
});

test('no match is refused with the nearest visible lines so an agent can recover', () => {
  assert.throws(() => chooseTextTarget(lines, { text: 'Quit' }, FRAME), (error) => {
    assert.match(error.message, /not found/);
    assert.match(error.message, /Continue/);
    return true;
  });
});

test('several matches are ambiguous until an occurrence is chosen, ordered top to bottom then left to right', () => {
  assert.throws(() => chooseTextTarget(lines, { text: 'macos' }, FRAME), /ambiguous: 2 matches/);
  assert.equal(chooseTextTarget(lines, { text: 'macos', occurrence: 1 }, FRAME).text, 'Install macOS Tahoe');
  assert.equal(chooseTextTarget(lines, { text: 'macos', occurrence: 2 }, FRAME).text, 'Reinstall macOS');
  assert.throws(() => chooseTextTarget(lines, { text: 'macos', occurrence: 3 }, FRAME), /only 2/);
});

test('a normalised region limits the search', () => {
  const upper = [0, 0, 1, 0.25];
  assert.throws(() => chooseTextTarget(lines, { text: 'Disk Utility', region: upper }, FRAME), /not found/);
  assert.equal(chooseTextTarget(lines, { text: 'Install', region: upper }, FRAME).text, 'Install macOS Tahoe');
});

test('malformed boxes and empty queries never produce a click point', () => {
  assert.throws(() => chooseTextTarget([{ text: 'Go', bbox: { x: -5, y: 0, w: 10, h: 10 } }], { text: 'Go' }, FRAME), /not found/);
  assert.throws(() => chooseTextTarget([{ text: 'Go' }], { text: 'Go' }, FRAME), /not found/);
  assert.throws(() => chooseTextTarget(lines, { text: '   ' }, FRAME), /text/);
});

test('a box that overflows the raster is ignored', () => {
  assert.throws(() => chooseTextTarget([line('Edge', 1900, 10, 100, 20)], { text: 'Edge' }, FRAME), /not found/);
});
