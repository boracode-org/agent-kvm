import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import test from 'node:test';
import tls from 'node:tls';
import { KvmClient, KvmSocket } from '../lib/client.mjs';

const jpeg = Buffer.from('ffd8ffe000040102ffc0000b080438078001011100ffd9', 'hex');
const hash = createHash('sha256').update(jpeg).digest('hex');

test('cancelling a capture destroys the pending TLS demand socket before any snapshot', async (t) => {
  const { captureFrame } = await import('../lib/frame-control.mjs');
  const caller = new AbortController();
  const reason = new Error('desktop window expired while opening video');
  const client = new KvmClient({ cachedOnly: true });
  client.token = 'fixture-token';
  const socket = new EventEmitter();
  socket.destroy = t.mock.fn(() => socket.emit('close'));
  t.mock.method(tls, 'connect', () => socket);
  t.mock.method(client, 'snapshot', () => assert.fail('must not capture on an aborted socket'));
  const refused = assert.rejects(captureFrame(client, caller.signal), (error) => error === reason);
  try {
    caller.abort(reason);
    assert.equal(socket.destroy.mock.callCount(), 1);
    await refused;
    assert.equal(socket.listenerCount('data'), 0);
  } finally {
    if (socket.destroy.mock.callCount() === 0) socket.emit('error', reason);
    await refused.catch(() => {});
  }
});

test('a pre-aborted demand open cannot start TLS or connect to the appliance', async (t) => {
  const client = new KvmClient({ cachedOnly: true });
  const reason = new Error('already cancelled');
  t.mock.method(client, 'connect', () => assert.fail('must not connect'));
  t.mock.method(tls, 'connect', () => assert.fail('must not open a socket'));
  await assert.rejects(client.openHid({ stream: true, signal: AbortSignal.abort(reason) }), (error) => error === reason);
});

test('an upgraded demand socket stays open after the handshake signal is retired', async (t) => {
  const client = new KvmClient({ cachedOnly: true });
  client.token = 'fixture-token';
  const socket = new EventEmitter();
  socket.destroy = t.mock.fn();
  t.mock.method(tls, 'connect', () => socket);
  const caller = new AbortController();
  const opening = client.openHid({ stream: true, signal: caller.signal });
  socket.emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
  await opening;
  caller.abort();
  assert.equal(socket.destroy.mock.callCount(), 0);
  assert.equal(socket.listenerCount('close'), 0);
});

test('a stale frame dispatches neither pointer input nor public text', async () => {
  const { clickFrame, typeFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  const client = stub(events);
  const stale = '0'.repeat(64);
  await assert.rejects(clickFrame(client, stale, 960, 540), /stale HDMI frame/);
  await assert.rejects(typeFrame(client, stale, 'test'), /stale HDMI frame/);
  assert.deepEqual(events, []);
});

test('the current frame determines absolute coordinates and rejects offscreen clicks', async () => {
  const { clickFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  const client = stub(events);
  await assert.rejects(clickFrame(client, hash, 1920, 540), /outside the HDMI frame/);
  assert.deepEqual(events, []);
  await clickFrame(client, hash, 960, 540);
  assert.deepEqual(events, [
    { event_type: 'mouse_move', event: { to: { x: 0, y: 0 } } },
    { event_type: 'mouse_button', event: { button: 'left', state: true } },
    { event_type: 'mouse_button', event: { button: 'left', state: false } },
  ]);
});

test('the PNG/HTML response guard fails and valid public text uses the print channel', async () => {
  const { describeFrame, typeFrame } = await import('../lib/frame-control.mjs');
  assert.throws(() => describeFrame(Buffer.from('<html>unauthorized</html>')), /JPEG/);
  assert.deepEqual(describeFrame(jpeg), { sha256: hash, width: 1920, height: 1080 });
  const events = [];
  await typeFrame(stub(events), hash, 'public sample');
  assert.deepEqual(events, [{ print: 'public sample' }]);
});

test('a change after pointer movement prevents the mouse press', async () => {
  const { clickFrame } = await import('../lib/frame-control.mjs');
  const events = [];
  const later = Buffer.from(jpeg);
  later[6] ^= 1;
  let captures = 0;
  const client = { ...stub(events), snapshot: async () => captures++ === 0 ? jpeg : later };
  await assert.rejects(clickFrame(client, hash, 960, 540), /stale HDMI frame/);
  assert.deepEqual(events.map((event) => event.event_type), ['mouse_move']);
});

for (const [phase, expectedWrites] of [['press', 1], ['release', 2]]) {
  test(`a closed HID socket before mouse ${phase} cannot report a successful click`, async (t) => {
    const { clickFrame } = await import('../lib/frame-control.mjs');
    let writes = 0;
    const transport = new Writable({ write(_chunk, _encoding, complete) {
      writes++;
      complete();
      if (phase === 'release' && writes === 2) transport.destroy();
    } });
    t.after(() => transport.destroy());
    const socket = new KvmSocket(transport);
    let captures = 0;
    const client = {
      openHid: async () => socket,
      snapshot: async () => {
        if (++captures === 2 && phase === 'press') transport.destroy();
        return jpeg;
      },
    };
    await assert.rejects(clickFrame(client, hash, 960, 540), { code: 'KVM_WS' });
    assert.equal(writes, expectedWrites);
  });
}

test('standalone capture keeps the appliance stream client attached during the snapshot', async () => {
  const { captureFrame } = await import('../lib/frame-control.mjs');
  const client = streamDependentClient();
  assert.deepEqual(await captureFrame(client), jpeg);
  assert.equal(client.attached, false);
});

test('guarded typing keeps the stream attached through frame validation and delivery', async () => {
  const { typeFrame } = await import('../lib/frame-control.mjs');
  const client = streamDependentClient();
  await typeFrame(client, hash, 'public sample');
  assert.equal(client.printed, 'public sample');
  assert.equal(client.attached, false);
});

test('a scope shares one stream across frames and actions and closes on refusal', async () => {
  const { withFrameControl } = await import('../lib/frame-control.mjs');
  const client = streamDependentClient();
  await assert.rejects(withFrameControl(client, async ({ capture, type }) => {
    assert.deepEqual(await capture(), jpeg);
    await type(hash, 'public sample');
    assert.deepEqual(await capture(), jpeg);
    await type('0'.repeat(64), 'stale sample');
  }), /stale HDMI frame/);
  assert.equal(client.attached, false);
  assert.equal(client.printed, 'public sample');
});

test('cancelling at the last frame check prevents a press', async () => {
  const { withFrameControl } = await import('../lib/frame-control.mjs');
  const events = [];
  const controller = new AbortController();
  let captures = 0;
  const client = { ...stub(events), snapshot: async () => {
    if (++captures === 2) controller.abort(new Error('caller cancelled before press'));
    return jpeg;
  } };
  await assert.rejects(withFrameControl(client, ({ click }) => click(hash, 960, 540, controller.signal)), /caller cancelled/);
  assert.deepEqual(events.map((event) => event.event_type), ['mouse_move']);
});

test('already cancelled raw actions never open a stream', async () => {
  const { clickFrame, typeFrame } = await import('../lib/frame-control.mjs');
  const client = { openHid: () => assert.fail('must refuse before opening the stream') };
  const controller = new AbortController();
  controller.abort(new Error('caller cancelled'));
  await assert.rejects(clickFrame(client, hash, 960, 540, controller.signal), /caller cancelled/);
  await assert.rejects(typeFrame(client, hash, 'public sample', controller.signal), /caller cancelled/);
});

for (const action of ['click', 'type']) {
  test(`raw ${action} forwards cancellation to the frame guard`, async () => {
    const { clickFrame, typeFrame } = await import('../lib/frame-control.mjs');
    const caller = new AbortController();
    const stopped = new Error('caller cancelled the capture');
    const entered = Promise.withResolvers();
    let closed = 0;
    const client = {
      snapshot: async ({ signal }) => {
        entered.resolve();
        assert.equal(signal, caller.signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
      openHid: async () => ({ send: () => assert.fail('no HID expected'), close: () => { closed++; } }),
      print: () => assert.fail('no text expected'),
    };
    const done = action === 'click' ? clickFrame(client, hash, 960, 540, caller.signal)
      : typeFrame(client, hash, 'public sample', caller.signal);
    const refused = assert.rejects(done, (error) => error === stopped);
    await entered.promise;
    caller.abort(stopped);
    await refused;
    assert.equal(closed, 1);
  });
}

function streamDependentClient() {
  return {
    attached: false,
    async openHid() {
      assert.equal(this.attached, false);
      this.attached = true;
      return { close: () => { this.attached = false; } };
    },
    async snapshot() {
      assert.equal(this.attached, true);
      return jpeg;
    },
    async print(text) {
      assert.equal(this.attached, true);
      this.printed = text;
    },
  };
}

function stub(events) {
  return {
    snapshot: async () => jpeg,
    openHid: async () => ({ send: (event) => events.push(event), close() {} }),
    print: async (text) => events.push({ print: text }),
  };
}
