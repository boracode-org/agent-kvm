import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createResidentOcr } from '../lib/resident-ocr.mjs';
import { observeVisual } from '../lib/visual-profile.mjs';

const binary = fileURLToPath(new URL('../bin/kvm-ocr', import.meta.url));
const filename = fileURLToPath(new URL('../bin/kvm-native-appearance-after-01.jpg', import.meta.url));
const crop = { x: 547, y: 713, w: 487, h: 56 };
const realFrame = { skip: !existsSync(filename) };
const roiFilename = fileURLToPath(new URL('../bin/kvm-native-roi-precheck-01.jpg', import.meta.url));

test('fast Vision reads the ROI precheck label with bounded 2x crop and original-raster boxes', {
  skip: !existsSync(roiFilename),
}, () => {
  for (const args of [
    [roiFilename, '--fast', '--crop', '547,713,487,56'],
    ['--stdio', '--fast'],
  ]) {
    const result = invoke(args, `${JSON.stringify({ path: roiFilename, crop })}\n`);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assertCrop(output);
    assert.deepEqual(output.crop, crop);
    const label = output.lines.find(({ text }) => /^text highlight color$/i.test(text));
    assert.ok(label.bbox.x < 800 && label.bbox.w < crop.w / 2, 'boxes must undo 2x recognition scale');
  }
});

function invoke(args, input) {
  const result = spawnSync(binary, args, { input, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  return result;
}

function content({ ms, ...value }) {
  assert.ok(Number.isInteger(ms) && ms >= 0);
  return value;
}

function assertCrop(result) {
  assert.deepEqual([result.width, result.height], [1920, 1080]);
  assert.ok(result.lines.some(({ text }) => /^text highlight color$/i.test(text)), JSON.stringify(result.lines));
  if (result.engine === 'vision-accurate') {
    assert.ok(result.lines.some(({ text }) => /^automatic$/i.test(text)), JSON.stringify(result.lines));
  }
  assert.ok(result.lines.length >= 2);
  for (const { bbox: { x, y, w, h } } of result.lines) {
    assert.ok(x >= crop.x && y >= crop.y && w > 0 && h > 0);
    assert.ok(x + w <= crop.x + crop.w && y + h <= crop.y + crop.h);
  }
}

test('real appearance crop uses top-left pixels and full-raster boxes in one-shot and stdio', realFrame, () => {
  for (const mode of [[], ['--fast']]) {
    const once = invoke([filename, ...mode, '--crop', '547,713,487,56']);
    assert.equal(once.status, 0, once.stderr);
    const expected = JSON.parse(once.stdout);
    assertCrop(expected);
    const resident = invoke(['--stdio', ...mode], `${JSON.stringify({ path: filename, crop })}\n`);
    assert.equal(resident.status, 0, resident.stderr);
    assert.deepEqual(content(JSON.parse(resident.stdout)), content(expected));
  }
});

test('crop bounds reject rather than clip; stdio recovers after malformed crops', realFrame, () => {
  const invalid = [
    { ...crop, x: -1 }, { ...crop, y: -1 }, { ...crop, w: 0 }, { ...crop, h: 0 },
    { ...crop, x: 1900 }, { ...crop, y: 1070 }, { ...crop, w: 0.5 },
    { ...crop, h: '56' }, { x: 547, y: 713, w: 487 }, null,
    { ...crop, x: Number.MAX_SAFE_INTEGER }, { ...crop, w: Number.MAX_SAFE_INTEGER },
  ];
  const requests = [...invalid.map((value) => ({ path: filename, crop: value })), { path: filename, crop }];
  const result = invoke(['--stdio', '--fast'], `${requests.map(JSON.stringify).join('\n')}\n`);
  assert.equal(result.status, 0, result.stderr);
  const responses = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(responses.length, requests.length);
  for (const response of responses.slice(0, -1)) assert.match(response.error, /request|crop|recognize/i);
  assertCrop(responses.at(-1));
  for (const value of ['-1,713,487,56', '547,713,0,56', '1900,713,487,56', '547,713,487.5,56', '547,713,487', '547,713,487,56,1']) {
    assert.notEqual(invoke([filename, '--crop', value]).status, 0, value);
  }
  assert.notEqual(invoke(['--stdio', '--crop', '547,713,487,56']).status, 0);
});

test('resident provider and one-shot observation preserve the original JPEG hash with crop', realFrame, async (t) => {
  const worker = createResidentOcr(binary);
  t.after(() => worker.close());
  const before = readFileSync(filename);
  const once = await observeVisual(binary, filename, undefined, crop);
  assertCrop(once);
  const resident = await observeVisual(binary, filename, worker.recognize, crop);
  assert.deepEqual(content(resident), content(once));
  assert.equal(once.sha256, createHash('sha256').update(before).digest('hex'));
  assert.deepEqual(readFileSync(filename), before);
  await assert.rejects(worker.recognize(filename, { ...crop, x: -1 }), /crop/i);
  assertCrop(await worker.recognize(filename, crop));
  const full = await worker.recognize(filename);
  assert.ok(full.lines.some(({ bbox }) => bbox.y < crop.y), 'crop must not leak to the next request');
});
