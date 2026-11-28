import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import https from 'node:https';
import test from 'node:test';
import { KvmClient } from '../lib/client.mjs';
import { testClient } from './fixtures/kvm-client.mjs';

test('an expired cached-only session cannot trigger automatic login', async (t) => {
  const client = testClient();
  client.token = 'fixture-token';
  const login = t.mock.method(client, 'login', async () => {
    throw new Error('unexpected automatic login');
  });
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
  await assert.rejects(client.api('/api/streamer/snapshot'), { code: 'KVM_SESSION_UNAVAILABLE' });
  assert.equal(login.mock.callCount(), 0);
});

test('ensureSession never logs in unattended against a host whose certificate is not already pinned', async (t) => {
  const client = new KvmClient({ cachedOnly: true, pinLookup: () => null });
  const connect = t.mock.method(client, 'connect', async () => assert.fail('must not contact an unpinned host at all'));
  const login = t.mock.method(client, 'login', async () => assert.fail('must not send the password to an unpinned host'));
  await assert.rejects(client.ensureSession(), { code: 'KVM_CERT_UNPINNED' });
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(login.mock.callCount(), 0);
});

test('ensureSession refreshes a missing session with an unattended login, never asking the operator', async (t) => {
  const client = new KvmClient({ cachedOnly: true, pinLookup: () => 'AA:BB' });
  t.mock.method(client, 'connect', async () => {
    throw Object.assign(new Error('No valid stored KVM session.'), { code: 'KVM_SESSION_UNAVAILABLE' });
  });
  const login = t.mock.method(client, 'login', async () => { client.token = 'fresh-token'; });
  assert.deepEqual(await client.ensureSession(), { reused: false });
  assert.equal(login.mock.callCount(), 1);
  assert.deepEqual(login.mock.calls[0].arguments[0].unattended, true);
  assert.equal(client.token, 'fresh-token');
});

// Clients come from fixtures/kvm-client.mjs, which always supplies a pin lookup. Without one the client reads the real
// ~/.kvm/cert.pin, so the two ensureSession tests below passed only on a machine that had pinned a KVM and failed on a
// clean one with KVM_CERT_UNPINNED (GitHub CI, 2026-11-28). Pinning itself is tested in tls-pin-policy.test.mjs.

test('ensureSession reuses a working cached session and does not log in', async (t) => {
  const client = testClient();
  t.mock.method(client, 'connect', async () => ({ reused: true }));
  const login = t.mock.method(client, 'login', async () => assert.fail('must not log in'));
  assert.deepEqual(await client.ensureSession(), { reused: true });
  assert.equal(login.mock.callCount(), 0);
});

test('ensureSession surfaces a real credential or network failure instead of hiding it', async (t) => {
  const client = testClient();
  t.mock.method(client, 'connect', async () => { throw Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' }); });
  const login = t.mock.method(client, 'login', async () => assert.fail('must not mask a network failure'));
  await assert.rejects(client.ensureSession(), /EHOSTUNREACH/);
  assert.equal(login.mock.callCount(), 0);
});

// The rule that no test reads the real ~/.kvm is enforced for the whole suite by no-real-kvm-config.test.mjs.

test('a cached-only login without the unattended flag is still refused', async () => {
  const client = testClient();
  await assert.rejects(client.login(), { code: 'KVM_SESSION_UNAVAILABLE' });
});

test('video subscribes to the shared H.264 stream with the cached session', async (t) => {
  const client = testClient();
  client.token = 'fixture-token';
  const stream = new EventEmitter();
  stream.statusCode = 200;
  stream.headers = { 'content-type': 'video/h264' };
  t.mock.method(https, 'request', (url, options, onResponse) => {
    assert.equal(url.pathname, '/streamer/stream');
    assert.equal(url.search, '');
    assert.equal(options.headers.cookie, 'auth_token=fixture-token');
    const req = new EventEmitter();
    req.end = () => onResponse(stream);
    return req;
  });
  assert.equal(await client.openVideo(), stream);
});

function videoFixture(t, statuses, { type = 'video/h264', onResponse } = {}) {
  const client = testClient();
  client.token = 'fixture-token';
  const responses = [];
  t.mock.method(client, 'connect', async () => assert.fail('unexpected authentication'));
  t.mock.method(client, 'openHid', async () => assert.fail('unexpected extra demand'));
  t.mock.method(https, 'request', (url, options, receive) => {
    assert.equal(url.pathname, '/streamer/stream');
    assert.equal(options.headers.cookie, 'auth_token=fixture-token');
    assert.ok(options.agent.createConnection);
    assert.ok(responses.every((res) => res.destroyed));
    const req = new EventEmitter();
    req.end = () => {
      const res = new PassThrough();
      res.statusCode = statuses[Math.min(responses.length, statuses.length - 1)];
      res.headers = { 'content-type': type };
      responses.push(res);
      receive(res);
      onResponse?.(res);
    };
    return req;
  });
  return { client, responses };
}

test('cold H.264 startup retries 502/503, destroys rejections and returns binary stream', async (t) => {
  const { client, responses } = videoFixture(t, [502, 503, 200]);
  const stream = await client.openVideo({ retryDelayMs: 1 });
  assert.equal(responses.length, 3);
  assert.equal(stream, responses[2]);
  assert.equal(stream.destroyed, false);
  const bytes = Buffer.from([0, 0, 1, 255]);
  stream.write(bytes);
  assert.deepEqual(stream.read(), bytes);
  stream.destroy();
});

test('H.264 startup retries are bounded', async (t) => {
  const { client, responses } = videoFixture(t, [502]);
  await assert.rejects(client.openVideo({ retryDelayMs: 1, retries: 10 }), /HTTP 502/);
  assert.equal(responses.length, 3);
  assert.ok(responses.every((res) => res.destroyed));
});

test('aborting before H.264 response headers preserves the signal reason without retry', async (t) => {
  const client = testClient();
  client.token = 'fixture-token';
  const controller = new AbortController();
  const reason = new Error('startup cancelled before headers');
  const requests = t.mock.method(https, 'request', (_url, { signal }) => {
    const req = new EventEmitter();
    req.end = () => {
      signal.addEventListener('abort', () => {
        req.emit('error', Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      }, { once: true });
      controller.abort(reason);
    };
    return req;
  });
  await assert.rejects(client.openVideo({ signal: controller.signal, retryDelayMs: 1 }), (error) => error === reason);
  assert.equal(requests.mock.callCount(), 1);
});

for (const [status, type] of [[401, 'video/h264'], [403, 'video/h264'], [500, 'video/h264'], [200, 'text/html']]) {
  test(`H.264 refuses HTTP ${status} ${type} without retry`, async (t) => {
    const { client, responses } = videoFixture(t, [status], { type });
    await assert.rejects(client.openVideo({ retryDelayMs: 1 }));
    assert.equal(responses.length, 1);
    assert.equal(responses[0].destroyed, true);
  });
}

test('aborting H.264 startup wait prevents another request', async (t) => {
  const controller = new AbortController();
  const { client, responses } = videoFixture(t, [503], {
    onResponse: () => setImmediate(() => controller.abort()),
  });
  await assert.rejects(client.openVideo({ signal: controller.signal, retryDelayMs: 1000 }), { name: 'AbortError' });
  assert.equal(responses.length, 1);
  assert.equal(responses[0].destroyed, true);
});

test('pre-aborted H.264 startup performs no request or authentication', async (t) => {
  const { client, responses } = videoFixture(t, [200]);
  const signal = AbortSignal.abort();
  await assert.rejects(client.openVideo({ signal }), { name: 'AbortError' });
  assert.equal(responses.length, 0);
});
