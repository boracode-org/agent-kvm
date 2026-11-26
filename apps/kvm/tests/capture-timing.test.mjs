import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import vm from 'node:vm';
import test from 'node:test';
import { KvmClient } from '../lib/client.mjs';

const jpeg = Buffer.from([255, 216, 255, 192, 0, 8, 8, 0, 2, 0, 3, 0, 255, 217]);
const names = ['grab-begin', 'encode-begin', 'encode-end', 'send'];
const headers = (values) => Object.fromEntries(values.map((v, i) => [`x-ustreamer-${names[i]}-timestamp`, v]));

test('opt-in capture timing, header controls and unchanged failure/default semantics', async (t) => {
  const client = new KvmClient({ cachedOnly: true });
  client.token = 'fixture-token';
  let extra = headers(['10', '10.1', '10.2', '10.3']);
  let raw;
  let statuses = [200];
  let event;
  let calls = 0;
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  t.mock.method(https, 'request', (_url, options, receive) => {
    calls++;
    const req = new EventEmitter();
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = statuses.shift() ?? 200;
      res.headers = { 'content-type': 'image/jpeg', ...extra };
      res.rawHeaders = raw;
      clock += 2;
      receive(res);
      if (event) { res.emit(event, new Error('truncated')); return; }
      res.emit('data', jpeg);
      clock += 3;
      res.complete = true;
      res.emit('end');
      if (res.statusCode === 503) clock += 700;
    };
    return req;
  });
  assert.deepEqual(await client.snapshot(), jpeg);
  const result = await client.snapshot({ captureTiming: true });
  assert.deepEqual(result.jpeg, jpeg);
  assert.deepEqual(result.timing.clientMs, { scope: 'final-response', requestToHeaders: 2, headersToComplete: 3 });
  assert.equal(result.timing.snapshotMs, 5);
  assert.equal(result.timing.attempts, 1);
  assert.equal(result.timing.device.available, true);
  assert.ok(Math.abs(result.timing.device.durationsMs.encode - 100) < 1e-6);
  for (const value of ['NaN', 'Infinity', '', '1, 2', ['1', '2'], 'oops']) {
    extra = headers(['10', value, '10.2', '10.3']);
    const { timing } = await client.snapshot({ captureTiming: true });
    assert.equal(timing.device.valid, false);
    assert.equal(timing.device.available, true);
    assert.equal(timing.device.durationsMs, undefined);
    assert.equal(timing.device.timestamps.encodeBegin, undefined);
  }
  extra = { 'x-ustreamer-grab-timestamp': '1', 'x-ustreamer-encode-begin-timestamp': '2',
    'x-ustreamer-encode-end-timestamp': '3', 'x-ustreamer-send-timestamp': '4', authorization: 'private' };
  assert.equal((await client.snapshot({ captureTiming: true })).timing.device.timestamps.grab, 1);
  raw = ['X-UStreamer-Grab-Timestamp', '1', 'x-ustreamer-grab-timestamp', '1'];
  assert.equal((await client.snapshot({ captureTiming: true })).timing.device.valid, false);
  raw = undefined;
  extra = headers(['10', '9', '11', '12']);
  assert.equal((await client.snapshot({ captureTiming: true })).timing.device.durationsMs, undefined);
  extra = {};
  const absent = (await client.snapshot({ captureTiming: true })).timing.device;
  assert.deepEqual(absent.timestamps, {});
  assert.equal(absent.available, false);
  extra = { authorization: 'private', 'x-ustreamer-unlisted-timestamp': '1' };
  assert.equal((await client.snapshot({ captureTiming: true })).timing.device.available, false);
  extra = { 'x-ustreamer-send-timestamp': 'bad' };
  const invalid = (await client.snapshot({ captureTiming: true })).timing.device;
  assert.equal(invalid.available, true);
  assert.equal(invalid.valid, false);
  extra = { ...headers(['10', '11', '12', '13']), 'x-ustreamer-grab-timestamp': '1' };
  assert.equal((await client.snapshot({ captureTiming: true })).timing.device.timestamps.grab, 10);
  extra = { 'content-type': 'text/plain' };
  await assert.rejects(client.snapshot({ captureTiming: true }), /not an image/);
  extra = {};
  statuses = [503, 200];
  const before = calls;
  const retried = await client.snapshot({ captureTiming: true, retryDelayMs: 0 });
  assert.equal(retried.timing.snapshotMs, 710);
  assert.equal(retried.timing.attempts, 2);
  assert.deepEqual(retried.timing.clientMs, { scope: 'final-response', requestToHeaders: 2, headersToComplete: 3 });
  assert.equal(calls - before, 2);
  statuses = [503];
  await assert.rejects(client.snapshot({ captureTiming: true, retries: 0 }), { code: 'KVM_NO_SIGNAL' });
  statuses = [401];
  await assert.rejects(client.snapshot({ captureTiming: true }), { code: 'KVM_SESSION_UNAVAILABLE' });
  for (event of ['error', 'aborted', 'close']) {
    await assert.rejects(client.snapshot({ captureTiming: true }), { code: 'KVM_NETWORK' });
  }
  event = undefined;
  await assert.rejects(client.snapshot({ captureTiming: true, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

const source = fs.readFileSync(new URL('../kvm-video.mjs', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
async function run(args, failure = false, frame = jpeg) {
  const events = [];
  const output = [];
  let active = false;
  class Client {
    constructor(options) { assert.equal(options.cachedOnly, true); events.push('client'); }
    async connect() { events.push('connect'); }
    async ensureSession(...args) { return this.connect(...args); }
    async openHid(options) {
      assert.equal(options.stream, true); events.push('open');
      return { close() { events.push('close'); } };
    }
    async snapshot(options) {
      assert.equal(active, false); active = true;
      assert.equal(options.captureTiming, true);
      events.push('snapshot');
      await Promise.resolve(); active = false;
      if (failure) throw new Error('capture failed');
      return { jpeg: frame, timing: { clientMs: { requestToHeaders: 2, headersToComplete: 3 } } };
    }
  }
  let error;
  try {
    await vm.runInNewContext(source.slice(0, source.lastIndexOf('\nmain(process.argv')) + '\nmain(args)', {
      args, KvmClient: Client, Buffer, performance, console: { log: (s) => output.push(JSON.parse(s)) },
      describeFrame: () => ({ width: 3, height: 2, sha256: 'fixture-hash' }),
    });
  } catch (caught) { error = caught; }
  return { events, output, error };
}
test('capture-timing CLI is bounded, serial, cached-only and closes its single demand', async () => {
  const result = await run(['capture-timing', '2']);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.events, ['client', 'connect', 'open', 'snapshot', 'snapshot', 'close']);
  assert.equal(result.output.length, 2);
  assert.deepEqual(Object.keys(result.output[0]).sort(), ['bytes', 'height', 'sha256', 'timing', 'width']);
  assert.equal(result.output[0].bytes, jpeg.length);
  assert.equal((await run(['capture-timing', '30'])).output.length, 30);
  assert.match((await run(['capture-timing', '1'], true)).error.message, /capture failed/);
  assert.equal((await run(['capture-timing', '1'], true)).events.at(-1), 'close');
  const truncated = await run(['capture-timing', '1'], false, jpeg.subarray(0, -2));
  assert.match(truncated.error?.message ?? '', /JPEG.*EOI/i);
  assert.deepEqual(truncated.output, []);
  assert.equal(truncated.events.at(-1), 'close');
  for (const args of [[], ['0'], ['31'], ['1.5'], ['NaN'], ['2', 'extra']]) {
    const invalid = await run(['capture-timing', ...args]);
    assert.ok(invalid.error);
    assert.deepEqual(invalid.events, []);
  }
});
