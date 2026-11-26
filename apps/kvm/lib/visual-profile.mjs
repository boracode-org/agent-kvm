/** Resolve public labels in an approved visual profile from source pixels. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { validateOcrCrop } from './ocr-crop.mjs';

const run = promisify(execFile);
const textKey = (value) => value.normalize('NFC').trim().replace(/\s+/g, ' ');
const nonemptyText = (value) => typeof value === 'string' && textKey(value).length > 0;
const fullFrame = [0, 0, 1, 1];

export function validateVisualStep(step) {
  const { anchor, target, expect, region = fullFrame, retain, resultRegion = fullFrame, afterAnchor } = step ?? {};
  if (![anchor, target, expect].every(nonemptyText) || new Set([anchor, target, expect].map(textKey)).size !== 3
      || (retain !== undefined && !nonemptyText(retain))) {
    throw new Error('expected distinct anchor, target and verified public result labels');
  }
  if (afterAnchor !== undefined && (!nonemptyText(afterAnchor) || textKey(afterAnchor) === textKey(expect))) {
    throw new Error('expected a post-action anchor distinct from the result');
  }
  for (const box of [region, resultRegion]) {
    if (!Array.isArray(box) || box.length !== 4 || !box.every((entry) => Number.isFinite(entry) && entry >= 0 && entry <= 1)
        || box[0] >= box[2] || box[1] >= box[3]) {
      throw new Error('expected a contained normalized visual region');
    }
  }
  if (step.clickPoint !== undefined) {
    const point = step.clickPoint;
    if (step.action !== 'click' || step.region === undefined || !Array.isArray(point) || point.length !== 2
        || !point.every((entry) => Number.isFinite(entry) && entry >= 0 && entry <= 1)
        || point[0] < region[0] || point[0] > region[2] || point[1] < region[1] || point[1] > region[3]) {
      throw new Error('clickPoint requires a normalized point inside an explicit region on a click step');
    }
  }
}

function matchingLines({ width, height, lines }, label, region = fullFrame) {
  const [left, top, right, bottom] = region;
  const key = textKey(label);
  return lines.filter(({ text, bbox }) => {
    if (!nonemptyText(text) || textKey(text) !== key || !bbox) return false;
    const { x, y, w, h } = bbox;
    return [x, y, w, h].every(Number.isInteger) && w > 0 && h > 0 && x >= left * width
      && y >= top * height && x + w <= right * width && y + h <= bottom * height;
  });
}

function dismissTargetCount(observation, step) {
  if (observation.crop !== undefined) throw new Error('dismiss requires full uncropped OCR');
  return observation.lines.filter(({ text }) => nonemptyText(text) && textKey(text) === textKey(step.target)).length;
}

function validateVisualPreconditions(observation, step, resultRegion) {
  validateVisualStep(step);
  if (step.action === 'dismiss' && dismissTargetCount(observation, step) !== 1) {
    throw new Error('expected one globally matching menu label before dismissal');
  }
  if (matchingLines(observation, step.anchor).length !== 1) throw new Error('expected one visible profile anchor');
  const results = matchingLines(observation, step.expect, resultRegion).length;
  if (step.action === 'dismiss') {
    if (results !== 1) throw new Error('expected pane marker was absent or ambiguous before dismissal');
  } else if (results) throw new Error('expected result was already visible');
  if (step.retain !== undefined && matchingLines(observation, step.retain).length !== 1) {
    throw new Error('expected retained state was absent or ambiguous before input');
  }
}

function targetPosition(observation, matches) {
  if (matches.length !== 1) throw new Error(`expected one visible matching label in profile region, found ${matches.length}`);
  const { x, y, w, h } = matches[0].bbox;
  return { sha256: observation.sha256, x: x + Math.floor(w / 2), y: y + Math.floor(h / 2) };
}

export function chooseVisualTarget(observation, step, resultRegion = fullFrame) {
  validateVisualPreconditions(observation, step, resultRegion);
  const matches = matchingLines(observation, step.target, step.region);
  return targetPosition(observation, matches);
}

/** Physical clicks only: full-frame safety evidence, then at most one bounded retry. */
export async function choosePhysicalVisualTarget(observation, step, recognizeFocused) {
  validateVisualPreconditions(observation, step, step.resultRegion);
  const matches = matchingLines(observation, step.target, step.region);
  const labels = (value) => value.lines.filter(({ text }) => nonemptyText(text) && textKey(text) === textKey(step.target));
  if (matches.length !== 0 || step.action !== 'click' || !step.region
      || step.region.every((edge, index) => edge === fullFrame[index])
      || !recognizeFocused || labels(observation).length !== 0) {
    return targetPosition(observation, matches);
  }
  if (observation.crop !== undefined || !/^[a-f0-9]{64}$/.test(observation.sha256)
      || ![observation.width, observation.height].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('focused recognition requires a full source-bound observation');
  }
  const focused = await recognizeFocused(step.region);
  if (focused.sha256 !== observation.sha256 || focused.width !== observation.width || focused.height !== observation.height) {
    throw new Error('focused OCR frame did not match the full source capture');
  }
  if (matchingLines(focused, step.expect, step.resultRegion).length) throw new Error('expected result was already visible');
  const focusedMatches = matchingLines(focused, step.target, step.region);
  if (labels(focused).length !== 1) throw new Error('expected one focused matching label');
  return targetPosition(observation, focusedMatches);
}

export function verifyVisualResult(observation, step, region = fullFrame, anchor) {
  if (step.action === 'dismiss' && dismissTargetCount(observation, step)) {
    throw new Error('menu label remained visible after dismissal');
  }
  if (anchor !== undefined && matchingLines(observation, anchor).length !== 1) {
    throw new Error('expected post-action anchor was absent or ambiguous');
  }
  if (matchingLines(observation, step.expect, region).length !== 1) throw new Error('expected visible result was absent or ambiguous');
  if (step.retain !== undefined && matchingLines(observation, step.retain).length !== 1) {
    throw new Error('expected retained state was absent or ambiguous after input');
  }
}

async function recognizeOnce(ocr, filename, crop) {
  const args = [filename, '--fast'];
  if (crop !== undefined) args.push('--crop', `${crop.x},${crop.y},${crop.w},${crop.h}`);
  const { stdout } = await run(ocr, args, { timeout: 5000, maxBuffer: 2 ** 20 });
  return JSON.parse(stdout);
}

export async function observeVisual(ocr, filename, recognize, crop) {
  if (crop !== undefined) validateOcrCrop(crop);
  const before = await readFile(filename);
  const result = recognize ? await recognize(filename, crop) : await recognizeOnce(ocr, filename, crop);
  if (!before.equals(await readFile(filename))) throw new Error('the source frame changed during recognition');
  const { width, height, lines, ms } = result ?? {};
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0 || !Array.isArray(lines)) {
    throw new Error('invalid Vision frame observation');
  }
  if (crop !== undefined && (crop.x + crop.w > width || crop.y + crop.h > height
      || !['x', 'y', 'w', 'h'].every((key) => result.crop?.[key] === crop[key]))) {
    throw new Error('OCR crop did not match the full raster request');
  }
  return { sha256: createHash('sha256').update(before).digest('hex'), width, height, lines, ms,
    ...(crop === undefined ? {} : { crop }) };
}
