import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrameReceipts } from '../lib/frame-receipts.mjs';

const hash = 'a'.repeat(64);

test('identical pixels issue distinct single-use receipts', () => {
  const frames = createFrameReceipts();
  const first = frames.issue(hash, 'session');
  assert.equal(frames.consume(first, 'session'), hash);
  const second = frames.issue(hash, 'session');
  assert.notEqual(first, second);
  assert.throws(() => frames.consume(first, 'session'), /fresh HDMI observation/);
  assert.equal(frames.consume(second, 'session'), hash);
  assert.throws(() => frames.consume(second, 'session'), /fresh HDMI observation/);
});

test('session receipts cannot be used by another transport', () => {
  const frames = createFrameReceipts();
  const receipt = frames.issue(hash, 'session');
  assert.throws(() => frames.consume(receipt), /fresh HDMI observation/);
  assert.throws(() => frames.consume(receipt, 'other'), /fresh HDMI observation/);
  assert.equal(frames.consume(receipt, 'session'), hash);
});

test('expired and invalidated stateless receipts refuse', () => {
  let now = 0;
  const frames = createFrameReceipts(() => now);
  const first = frames.issue(hash);
  now = 30_000;
  assert.throws(() => frames.consume(first), /fresh HDMI observation/);
  const second = frames.issue(hash);
  frames.invalidate();
  assert.throws(() => frames.consume(second), /fresh HDMI observation/);
});
