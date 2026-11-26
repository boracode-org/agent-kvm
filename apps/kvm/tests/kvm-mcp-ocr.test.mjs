import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computerTools } from '../kvm-mcp.mjs';
import { createResidentOcr } from '../lib/resident-ocr.mjs';
import { observeVisual } from '../lib/visual-profile.mjs';

const dependencies = process.env.KVM_MCP_TEST_DEPENDENCIES;
const filename = fileURLToPath(new URL('../bin/kvm-native-appearance-after-01.jpg', import.meta.url));
const binary = fileURLToPath(new URL('../bin/kvm-ocr', import.meta.url));
const region = [547 / 1920, 713 / 1080, 1034 / 1920, 769 / 1080];
const crop = { x: 547, y: 713, w: 487, h: 56 };
const text = (reply) => JSON.parse(reply.content[0].text);
const realFrame = { skip: !dependencies || !existsSync(filename) };

async function harness(t, recognize) {
  const require = createRequire(path.join(dependencies, 'package.json'));
  const { z } = require('zod');
  const image = await readFile(filename);
  const output = await mkdtemp(path.join(tmpdir(), 'kvm-mcp-ocr-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const events = [];
  const client = {
    token: true,
    async snapshot() { events.push('capture'); return image; },
    async openHid() { return { send() { assert.fail('no HID dispatch allowed'); }, close() {} }; },
    async print() { assert.fail('no text dispatch allowed'); },
  };
  const tools = new Map();
  computerTools({ client, ocr: binary, output, allowHid: true, recognize })({
    registerTool(name, { inputSchema }, handler) { tools.set(name, { schema: z.object(inputSchema), handler }); },
  }, z);
  return { tools, output, events, image, client };
}

test('kvm_ocr normalized region maps to exact crop and retains original hash and session receipt', realFrame, async (t) => {
  const worker = createResidentOcr(binary);
  t.after(() => worker.close());
  for (const recognize of [undefined, worker.recognize]) {
    const { tools, output, image, client } = await harness(t, recognize);
    const ocr = tools.get('kvm_ocr');
    assert.deepEqual(ocr.schema.parse({ region }).region, region);
    const reply = await ocr.handler({ region }, { sessionId: 'owned' });
    assert.ok(!reply.isError, reply.content[0].text);
    const result = text(reply);
    const expected = await observeVisual(binary, filename, undefined, crop);
    assert.deepEqual(result.lines, expected.lines);
    assert.deepEqual([result.width, result.height], [1920, 1080]);
    assert.equal(result.sha256, createHash('sha256').update(image).digest('hex'));
    assert.match(result.frameReceipt, /^[0-9a-f-]{36}$/);
    assert.deepEqual(await readdir(output), []);
    // The cropped observation's receipt keeps the same cross-session refusal.
    const denied = await tools.get('kvm_type').handler({ receipt: result.frameReceipt, text: 'Public' }, { sessionId: 'other' });
    assert.equal(denied.isError, true);
    assert.match(text(denied).error, /fresh HDMI observation/i);
    // Its own session consumes the receipt against the full frame, then refuses
    // an out-of-raster point before any mouse movement or button dispatch.
    const outside = await tools.get('kvm_click').handler({ receipt: result.frameReceipt, x: 1920, y: 0 }, { sessionId: 'owned' });
    assert.equal(outside.isError, true);
    assert.match(text(outside).error, /outside the HDMI frame/i);
    const reused = await tools.get('kvm_type').handler({ receipt: result.frameReceipt, text: 'Public' }, { sessionId: 'owned' });
    assert.match(text(reused).error, /fresh HDMI observation/i);
    const fresh = text(await ocr.handler({ region }, { sessionId: 'owned' }));
    client.snapshot = async () => Buffer.concat([image, Buffer.from('changed')]);
    const stale = await tools.get('kvm_type').handler({ receipt: fresh.frameReceipt, text: 'Public' }, { sessionId: 'owned' });
    assert.equal(stale.isError, true);
    assert.match(text(stale).error, /stale HDMI frame/i);
  }
});

test('kvm_ocr rejects malformed normalized regions before capture or recognition', realFrame, async (t) => {
  const { tools, events } = await harness(t, () => assert.fail('invalid region reached OCR'));
  const ocr = tools.get('kvm_ocr');
  for (const value of [null, [], [0, 0, 1], [0, 0, 1, 1, 1], [-0.1, 0, 1, 1], [0, 0, 1.1, 1],
    [0.5, 0, 0.5, 1], [0.8, 0, 0.2, 1], [0, 1, 1, 0], [NaN, 0, 1, 1], [0, 0, Infinity, 1]]) {
    assert.equal(ocr.schema.safeParse({ region: value }).success, false, String(value));
    const result = await ocr.handler({ region: value });
    assert.equal(result.isError, true);
    assert.match(text(result).error, /region/i);
  }
  assert.deepEqual(events, []);
});

test('opt-in full and focused OCR use one capture and preserve the original session binding', realFrame, async (t) => {
  const calls = [];
  const { tools, events, image, output } = await harness(t, async (file, requestedCrop) => {
    calls.push({ bytes: await readFile(file), crop: requestedCrop });
    return { width: 1920, height: 1080, lines: [{ text: requestedCrop ? 'focused' : 'full' }],
      ...(requestedCrop ? { crop: requestedCrop } : {}) };
  });
  const ocr = tools.get('kvm_ocr');
  assert.equal(ocr.schema.parse({ region, include_full: true }).include_full, true);
  const response = await ocr.handler({ region, include_full: true }, { sessionId: 'owned' });
  assert.ok(!response.isError, response.content[0].text);
  const result = text(response);
  assert.deepEqual(events, ['capture']);
  assert.deepEqual(calls.map((call) => call.crop), [undefined, crop]);
  assert.ok(calls.every((call) => call.bytes.equals(image)));
  assert.equal(result.full.sha256, result.sha256);
  assert.deepEqual([result.full.width, result.full.height], [result.width, result.height]);
  assert.equal(result.full.lines[0].text, 'full');
  assert.equal(result.lines[0].text, 'focused');
  const denied = await tools.get('kvm_type').handler({ receipt: result.frameReceipt, text: 'Public' }, { sessionId: 'other' });
  assert.match(text(denied).error, /fresh HDMI observation/i);
  const consumed = await tools.get('kvm_click').handler({ receipt: result.frameReceipt, x: 1920, y: 0 }, { sessionId: 'owned' });
  assert.match(text(consumed).error, /outside the HDMI frame/i);
  assert.deepEqual(await readdir(output), []);
});

test('full OCR opt-in without a region refuses before capture', realFrame, async (t) => {
  const { tools, events } = await harness(t, () => assert.fail('invalid opt-in reached OCR'));
  const response = await tools.get('kvm_ocr').handler({ include_full: true });
  assert.equal(response.isError, true);
  assert.match(text(response).error, /region/i);
  assert.deepEqual(events, []);
});

test('default and explicitly disabled full OCR keep the existing response shape and single OCR pass', realFrame, async (t) => {
  const calls = [];
  const { tools, events } = await harness(t, async (file, requestedCrop) => {
    calls.push(requestedCrop);
    return { width: 1920, height: 1080, lines: [], ...(requestedCrop ? { crop: requestedCrop } : {}) };
  });
  for (const args of [{}, { region }, { region, include_full: false }]) {
    const response = await tools.get('kvm_ocr').handler(args);
    assert.ok(!response.isError, response.content[0].text);
    assert.equal(Object.hasOwn(text(response), 'full'), false);
  }
  assert.deepEqual(calls, [undefined, crop, crop]);
  assert.deepEqual(events, ['capture', 'capture', 'capture']);
});

test('cropped MCP OCR refuses changed source bytes or mismatched raster without issuing a receipt', realFrame, async (t) => {
  for (const recognize of [
    async (file) => { await writeFile(file, 'changed'); return { width: 1920, height: 1080, lines: [] }; },
    async () => ({ width: 487, height: 56, lines: [] }),
  ]) {
    const { tools, output } = await harness(t, recognize);
    for (const include_full of [undefined, true]) {
      const result = await tools.get('kvm_ocr').handler({ region, include_full });
      assert.equal(result.isError, true);
      assert.match(text(result).error, /changed|match/i);
      assert.equal(text(result).frameReceipt, undefined);
      assert.deepEqual(await readdir(output), []);
    }
  }
});

test('in-process physical MCP workflow forwards focused crops for each changed guard frame', realFrame, async (t) => {
  const anchor = 'Appearance';
  const target = 'Text highlight color';
  const expect = 'Color menu';
  const calls = [];
  const line = (text) => ({ text, bbox: { x: 562, y: 732, w: 116, h: 13 } });
  let verified = false;
  const { tools, client, image, output } = await harness(t, async (file, requestedCrop) => {
    const source = await readFile(file);
    calls.push([source.at(-1), requestedCrop]);
    return { width: 1920, height: 1080, ...(requestedCrop ? { crop: requestedCrop } : {}),
      lines: requestedCrop ? [line(target)] : [line(anchor), line(verified ? expect : 'Text highlight colof')] };
  });
  let captures = 0;
  const input = [];
  client.snapshot = async () => Buffer.concat([image, Buffer.from([captures++])]);
  client.openHid = async () => ({
    send(event) {
      input.push(event.event_type);
      if (event.event_type === 'mouse_button' && event.event.state === false) verified = true;
    },
    close() {},
  });
  const result = await tools.get('kvm_run').handler({ steps: [{ action: 'click', anchor, target, expect, region }] });
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(text(result).passed, true);
  assert.deepEqual(calls, [[0, undefined], [0, crop], [1, undefined], [1, crop], [2, undefined], [2, crop], [3, undefined]]);
  assert.deepEqual(input, ['mouse_move', 'mouse_button', 'mouse_button']);
  assert.deepEqual(await readdir(output), []);
});
