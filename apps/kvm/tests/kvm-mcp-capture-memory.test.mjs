import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computerTools } from '../kvm-mcp.mjs';

const dependencies = process.env.KVM_MCP_TEST_DEPENDENCIES;
const jpeg = Buffer.from('ffd8ffe000040102ffc0000b080014001e01011100ffd9', 'hex');
const text = (reply) => JSON.parse(reply.content[0].text);

async function harness(t, { memory = true } = {}) {
  const require = createRequire(path.join(dependencies, 'package.json'));
  const { z } = require('zod');
  const output = await mkdtemp(path.join(tmpdir(), 'kvm-mcp-memory-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const client = { token: true, async snapshot() { return jpeg; }, async openHid() { return { send() {}, close() {} }; } };
  const recognize = async (_file, crop) => ({ width: 30, height: 20, ms: 1, ...(crop ? { crop } : {}),
    lines: [{ text: 'GNU GRUB version 2.12', confidence: 1 }, { text: 'Boot menu', confidence: 1 }] });
  const tools = new Map();
  computerTools({ client, ocr: '/usr/bin/false', output, allowHid: false, recognize,
    ...(memory ? { captureMemory: path.join(output, 'captures.jsonl') } : {}) })({
    registerTool(name, { inputSchema }, handler) { tools.set(name, { schema: z.object(inputSchema), handler }); },
  }, z);
  return { tools, output };
}

test('full-frame OCR is remembered and searchable through read-only tools', { skip: !dependencies }, async (t) => {
  const { tools } = await harness(t);
  assert.ok(tools.has('kvm_search_captures') && tools.has('kvm_recent_captures'));
  assert.deepEqual(text(await tools.get('kvm_search_captures').handler({ query: 'grub' })).captures, []);
  const read = text(await tools.get('kvm_ocr').handler({}));
  assert.equal(read.lines.length, 2);
  const found = text(await tools.get('kvm_search_captures').handler({ query: 'GRUB' })).captures;
  assert.equal(found.length, 1);
  assert.equal(found[0].sha256, read.sha256);
  assert.match(found[0].snippet, /GNU GRUB/);
  assert.equal(text(await tools.get('kvm_recent_captures').handler({ limit: 5 })).captures.length, 1);
});

test('a cropped OCR read is not stored as if it were the whole screen', { skip: !dependencies }, async (t) => {
  const { tools } = await harness(t);
  const region = [0, 0, 0.5, 0.5];
  assert.ok(!(await tools.get('kvm_ocr').handler({ region })).isError);
  assert.deepEqual(text(await tools.get('kvm_recent_captures').handler({})).captures, []);
});

test('memory tools and the history file do not exist unless the operator opts in', { skip: !dependencies }, async (t) => {
  const { tools, output } = await harness(t, { memory: false });
  assert.equal(tools.has('kvm_search_captures'), false);
  assert.equal(tools.has('kvm_recent_captures'), false);
  await tools.get('kvm_ocr').handler({});
  assert.deepEqual(await readdir(output), []);
});

test('bad queries and limits are refused by the tool schema', { skip: !dependencies }, async (t) => {
  const { tools } = await harness(t);
  const search = tools.get('kvm_search_captures').schema;
  assert.equal(search.safeParse({ query: '' }).success, false);
  assert.equal(search.safeParse({ query: 'x'.repeat(201) }).success, false);
  assert.equal(search.safeParse({ query: 'ok', limit: 101 }).success, false);
  assert.equal(tools.get('kvm_recent_captures').schema.safeParse({ limit: 0 }).success, false);
});
