import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createResidentOcr } from '../lib/resident-ocr.mjs';

const binary = fileURLToPath(new URL('../bin/kvm-ocr', import.meta.url));

function blankBitmap() {
  const size = 128;
  const image = Buffer.alloc(54 + size * size * 3, 255);
  image.fill(0, 0, 54);
  image.write('BM');
  image.writeUInt32LE(image.length, 2);
  image.writeUInt32LE(54, 10);
  image.writeUInt32LE(40, 14);
  image.writeUInt32LE(size, 18);
  image.writeUInt32LE(size, 22);
  image.writeUInt16LE(1, 26);
  image.writeUInt16LE(24, 28);
  return image;
}

function invoke(args, input) {
  const result = spawnSync(binary, args, { input, encoding: 'utf8', timeout: 15000, maxBuffer: 2 ** 20 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split('\n').map(JSON.parse);
}

function observation({ ms, ...content }) {
  assert.ok(Number.isInteger(ms) && ms >= 0);
  return content;
}

test('Vision stdio preserves one-shot output and continues after an invalid frame', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'kvm-ocr-stdio-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bitmap = join(directory, 'blank.bmp');
  writeFileSync(bitmap, blankBitmap());
  const filename = process.env.KVM_OCR_QUALIFY_IMAGE || bitmap;
  const [oneShot] = invoke([filename, '--fast']);
  const [first, malformed, unreadable, next] = invoke(['--stdio', '--fast'], [
    JSON.stringify({ path: filename }),
    '{',
    JSON.stringify({ path: join(directory, 'missing.bmp') }),
    JSON.stringify({ path: filename }),
    '',
  ].join('\n'));
  assert.deepEqual(observation(first), observation(oneShot));
  assert.match(malformed.error, /request/i);
  assert.match(unreadable.error, /image/i);
  assert.deepEqual(observation(next), observation(oneShot));
});

test('resident MCP provider preserves Vision output across requests and closes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'kvm-ocr-resident-'));
  const worker = createResidentOcr(binary);
  t.after(async () => {
    await worker.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const bitmap = join(directory, 'blank.bmp');
  writeFileSync(bitmap, blankBitmap());
  const filename = process.env.KVM_OCR_QUALIFY_IMAGE || bitmap;
  const [oneShot] = invoke([filename, '--fast']);
  const first = worker.recognize(filename);
  await assert.rejects(worker.recognize(filename), /in flight/i);
  assert.deepEqual(observation(await first), observation(oneShot));
  await assert.rejects(worker.recognize(join(directory, 'missing.bmp')), /image/i);
  await assert.rejects(worker.recognize(`/${'é'.repeat(8192)}`), /size/i);
  assert.deepEqual(observation(await worker.recognize(filename)), observation(oneShot));
  await worker.close();
  await assert.rejects(worker.recognize(filename), /closed/i);
});

test('resident MCP provider handles early worker exit and permits a fresh request', async (t) => {
  const worker = createResidentOcr('/usr/bin/false');
  t.after(() => worker.close());
  await assert.rejects(worker.recognize('/first.jpg'), /exited/i);
  await assert.rejects(worker.recognize('/second.jpg'), /exited/i);
});

test('resident MCP provider refuses a frame that misses its deadline', async (t) => {
  const worker = createResidentOcr(binary, { timeoutMs: 0 });
  t.after(() => worker.close());
  await assert.rejects(worker.recognize('/first.jpg'), /timed out/i);
  await assert.rejects(worker.recognize('/second.jpg'), /timed out/i);
});

const qualificationImage = process.env.KVM_OCR_QUALIFY_IMAGE;
if (qualificationImage) {
  test('measure matched one-shot and resident windows on the owned frame', (t) => {
    const frameHash = createHash('sha256').update(readFileSync(qualificationImage)).digest('hex');
    const count = 6;
    const input = `${Array(count).fill(JSON.stringify({ path: qualificationImage })).join('\n')}\n`;
    const oneShot = () => invoke([qualificationImage, '--fast'])[0];
    const reference = observation(oneShot());
    assert.ok(reference.lines.length > 0, 'the qualification image needs visible text');
    const sequence = [false, true, true, false, false, true];
    const windows = sequence.map((resident) => {
      const began = performance.now();
      const responses = resident ? invoke(['--stdio', '--fast'], input) : Array.from({ length: count }, oneShot);
      const elapsedMs = performance.now() - began;
      assert.equal(responses.length, count);
      for (const frame of responses) assert.deepEqual(observation(frame), reference);
      return { resident, count, elapsedMs, visionMs: responses.map(({ ms }) => ms) };
    });
    assert.equal(createHash('sha256').update(readFileSync(qualificationImage)).digest('hex'), frameHash);
    t.diagnostic(JSON.stringify({ frameHash, engine: reference.engine, windows }));
  });
}
