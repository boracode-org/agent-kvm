import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import test from 'node:test';
import { KvmClient } from '../lib/client.mjs';

test('snapshot forwards abort to HTTPS and settles when an in-flight JPEG is cancelled', async (t) => {
  const client = new KvmClient({ cachedOnly: true });
  client.token = 'fixture-token';
  const controller = new AbortController();
  const reason = new Error('desktop window expired');
  let receivedSignal;
  t.mock.method(https, 'request', (_url, options, onResponse) => {
    receivedSignal = options.signal;
    const req = new EventEmitter();
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { 'content-type': 'image/jpeg' };
      onResponse(res);
      options.signal?.addEventListener('abort', () => {
        res.emit('error', new Error('capture cancelled'));
        req.emit('error', new Error('capture cancelled'));
      }, { once: true });
    };
    return req;
  });
  const result = client.snapshot({ retries: 0, signal: controller.signal });
  const rejection = assert.rejects(result, (error) => error === reason);
  assert.equal(receivedSignal, controller.signal);
  controller.abort(reason);
  await rejection;
});

for (const event of ['error', 'aborted', 'close']) {
  test(`snapshot handles response ${event} without hanging or unhandled errors`, async (t) => {
    const client = new KvmClient({ cachedOnly: true });
    client.token = 'fixture-token';
    t.mock.method(https, 'request', (_url, _options, onResponse) => {
      const req = new EventEmitter();
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-type': 'image/jpeg' };
        onResponse(res);
        res.emit(event, new Error('truncated JPEG'));
      };
      return req;
    });
    await assert.rejects(client.snapshot({ retries: 0 }), { code: 'KVM_NETWORK' });
  });
}

test('snapshot aborts retry pacing without issuing another request', async (t) => {
  const client = new KvmClient({ cachedOnly: true });
  const controller = new AbortController();
  const api = t.mock.method(client, 'api', async () => {
    setImmediate(() => controller.abort(new Error('cancel retry')));
    return { status: 503 };
  });
  await assert.rejects(client.snapshot({ signal: controller.signal, retryDelayMs: 500 }), /abort|cancel/i);
  assert.equal(api.mock.callCount(), 1);
});

test('a pre-aborted snapshot cannot connect or request', async (t) => {
  const client = new KvmClient({ cachedOnly: true });
  const connect = t.mock.method(client, 'connect', async () => assert.fail('must not connect'));
  const request = t.mock.method(https, 'request', () => assert.fail('must not request'));
  await assert.rejects(client.snapshot({ signal: AbortSignal.abort(new Error('already cancelled')) }), /already cancelled/);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(request.mock.callCount(), 0);
});

for (const phase of ['connect', 'login']) {
  test(`snapshot cancellation propagates through ${phase}`, async (t) => {
    const client = new KvmClient();
    const controller = new AbortController();
    const reason = new Error('cancel authentication');
    if (phase === 'login') {
      client.token = 'fixture-token';
      t.mock.method(https, 'request', (_url, _options, onResponse) => {
        const req = new EventEmitter();
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 401;
          res.headers = {};
          onResponse(res);
          res.emit('end');
        };
        return req;
      });
    }
    t.mock.method(client, phase, async (options) => {
      assert.equal(options?.signal, controller.signal);
      controller.abort(reason);
      options.signal.throwIfAborted();
    });
    await assert.rejects(client.snapshot({ retries: 0, signal: controller.signal }), reason);
  });
}
