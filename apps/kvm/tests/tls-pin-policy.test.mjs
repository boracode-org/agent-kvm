import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';

// KVM_DIR is read at module load; each test file runs in its own process.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-pin-policy-'));
process.env.KVM_DIR = directory;
const pinFile = path.join(directory, 'cert.pin');
const { pinnedConnect, allowFirstUsePinning, pinnedFingerprint } = await import('../lib/tls-pin.mjs');

test.after(() => fs.rmSync(directory, { recursive: true, force: true }));
test.beforeEach(() => {
  fs.rmSync(pinFile, { force: true });
  allowFirstUsePinning(false);
});

function fakeTls(t, fingerprint) {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.getPeerCertificate = () => ({ fingerprint256: fingerprint });
  socket.destroy = t.mock.fn((error) => { socket.destroyed = true; if (error) socket.error = error; });
  t.mock.method(tls, 'connect', (_options, onSecure) => { setImmediate(onSecure); return socket; });
  return socket;
}

const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

test('an unpinned host is refused and no pin is written unless first-use pinning is allowed', async (t) => {
  const socket = fakeTls(t, 'AA:BB');
  const ready = t.mock.fn();
  pinnedConnect({ host: 'glkvm.local', port: 443 }, ready);
  await settle();
  assert.equal(ready.mock.callCount(), 0);
  assert.equal(socket.destroyed, true);
  assert.equal(socket.error.code, 'KVM_CERT_UNPINNED');
  assert.equal(fs.existsSync(pinFile), false);
  assert.equal(pinnedFingerprint('glkvm.local'), null);
});

test('explicit first-use pinning records the pin and continues', async (t) => {
  fakeTls(t, 'AA:BB');
  allowFirstUsePinning(true);
  const ready = t.mock.fn();
  pinnedConnect({ host: 'glkvm.local', port: 443 }, ready);
  await settle();
  assert.equal(ready.mock.callCount(), 1);
  assert.equal(pinnedFingerprint('glkvm.local'), 'AA:BB');
});

test('a matching pin continues and a different certificate is destroyed', async (t) => {
  fs.writeFileSync(pinFile, 'glkvm.local AA:BB\n', { mode: 0o600 });
  let socket = fakeTls(t, 'AA:BB');
  const ready = t.mock.fn();
  pinnedConnect({ host: 'glkvm.local', port: 443 }, ready);
  await settle();
  assert.equal(ready.mock.callCount(), 1);
  assert.equal(socket.destroyed, false);

  t.mock.restoreAll();
  socket = fakeTls(t, 'CC:DD');
  const refused = t.mock.fn();
  pinnedConnect({ host: 'glkvm.local', port: 443 }, refused);
  await settle();
  assert.equal(refused.mock.callCount(), 0);
  assert.equal(socket.error.code, 'KVM_CERT_PIN');
});
