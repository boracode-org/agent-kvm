import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { captureFrame, withFrameControl } from '../lib/frame-control.mjs';

// Match the existing CLI dispatcher test seam: no config, secrets or network.
const source = fs.readFileSync(new URL('../kvm-session.mjs', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');
async function run(args, { failCapture = false, failWrite = false, stop = false, intervalSignal } = {}) {
  const events = [];
  const writes = [];
  const timers = [];
  const process = new EventEmitter();
  process.argv = ['node', 'kvm-session.mjs', ...args];
  let output = '';
  process.stdout = { write(s) { output += s; } };
  process.stderr = { write() {} };
  let active = false;
  let attempt = 0;
  class Client {
    constructor(options) { events.push(['client', options.cachedOnly]); }
    async connect() { events.push(['connect']); return { reused: true }; }
    async ensureSession(...args) { return this.connect(...args); }
    async openHid(options) {
      assert.equal(options.stream, true);
      assert.equal(active, false);
      active = true;
      events.push(['open']);
      return { close() { active = false; events.push(['close']); } };
    }
    async snapshot() {
      events.push(['snapshot', active]);
      attempt++;
      if (stop) process.emit(stop);
      if (failCapture && attempt === 1) throw new Error('HTTP 503');
      return Buffer.from('legacy jpeg bytes');
    }
  }
  const context = { KvmClient: Client, KvmError: Error, redact: (s) => s,
    captureFrame, withFrameControl, process, path, Date,
    setTimeout(callback, delay) {
      const timer = { delay, cleared: false, fired: false };
      timers.push(timer);
      queueMicrotask(() => {
        if (intervalSignal) process.emit(intervalSignal);
        if (!timer.cleared) { timer.fired = true; callback(); }
      });
      return timer;
    },
    clearTimeout(timer) { timer.cleared = true; },
    fs: { mkdirSync() {}, writeFileSync(file, data) {
      if (failWrite) throw new Error('disk full');
      writes.push([file, data.toString()]);
    } } };
  let error;
  try {
    await vm.runInNewContext(source.slice(0, source.lastIndexOf('\nmain()')) + '\nmain()', context);
  } catch (caught) { error = caught; }
  return { events, writes, output, error, active, process, timers };
}

for (const cached of [false, true]) {
  test(`legacy screenshot demands video and preserves path/session (cached=${cached})`, async () => {
    const r = await run(['screenshot', 'nested/frame.png', ...(cached ? ['--cached-only'] : [])]);
    assert.equal(r.error, undefined);
    assert.deepEqual(r.events, [['client', cached], ['connect'], ['open'], ['snapshot', true], ['close']]);
    assert.deepEqual(r.writes, [['nested/frame.png', 'legacy jpeg bytes']]);
    assert.match(r.output, /^nested\/frame.png 17 bytes \d+ms\n$/);
  });
}
for (const failure of ['failCapture', 'failWrite']) {
  test(`legacy screenshot releases video on ${failure}`, async () => {
    const r = await run(['screenshot', 'frame.jpg'], { [failure]: true });
    assert.ok(r.error);
    assert.deepEqual(r.events.slice(2), [['open'], ['snapshot', true], ['close']]);
    assert.equal(r.active, false);
  });
}
test('finite watch holds one stream through transient failure and all frames', async () => {
  const r = await run(['watch', 'frames', '--limit', '2', '--interval', '0'], { failCapture: true });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.events.slice(2), [['open'], ['snapshot', true], ['snapshot', true], ['snapshot', true], ['close']]);
  assert.equal(r.writes.length, 2);
  assert.match(r.output, /watch stopped after 2 frame\(s\)/);
  assert.equal(r.active, false);
});
test('finite watch skips the nonzero interval after its final frame', async () => {
  const r = await run(['watch', 'frames', '--limit', '2', '--interval', '60']);
  assert.equal(r.error, undefined);
  assert.equal(r.writes.length, 2);
  assert.equal(r.timers.length, 1);
  assert.equal(r.active, false);
  assert.equal(r.process.listenerCount('SIGINT'), 0);
  assert.equal(r.process.listenerCount('SIGTERM'), 0);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`watch interrupts its active interval on ${signal} and removes listeners`, async () => {
    const r = await run(['watch', 'frames', '--limit', '2', '--interval', '60'], { intervalSignal: signal });
    assert.equal(r.error, undefined);
    assert.equal(r.writes.length, 1);
    assert.equal(r.timers.length, 1);
    assert.equal(r.timers[0].cleared, true);
    assert.equal(r.timers[0].fired, false);
    assert.deepEqual(r.events.slice(2), [['open'], ['snapshot', true], ['close']]);
    assert.match(r.output, /watch stopped after 1 frame\(s\)/);
    assert.equal(r.active, false);
    assert.equal(r.process.listenerCount('SIGINT'), 0);
    assert.equal(r.process.listenerCount('SIGTERM'), 0);
  });
}
for (const stop of ['SIGINT', 'SIGTERM']) {
for (const failCapture of [false, true]) {
  test(`watch releases its stream on ${stop}, including capture failure=${failCapture}`, async () => {
    const r = await run(['watch', 'frames', '--limit', '2', '--interval', '0'], { stop, failCapture });
    assert.equal(r.error, undefined);
    assert.deepEqual(r.events.slice(2), [['open'], ['snapshot', true], ['close']]);
    assert.equal(r.active, false);
    assert.equal(r.process.listenerCount('SIGINT'), 0);
    assert.equal(r.process.listenerCount('SIGTERM'), 0);
  });
}
}
