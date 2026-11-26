import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import https from 'node:https';
import { Readable, Writable } from 'node:stream';
import { validateVirtualMediaArgs, virtualMedia, transferVirtualMedia, MAX_ISO_BYTES } from '../lib/virtual-media.mjs';

const state = (name = null, connected = false, rw = false) => ({
  enabled: true, online: true, busy: false,
  storage: { images: { 'rescue & tools.iso': { name: 'rescue & tools.iso', complete: true } } },
  drive: { image: name ? { name } : null, connected, rw, cdrom: true },
});

test('stream transport sets fixed length and cached auth; bounds responses and rejects HTTP failures', async (t) => {
  const bytes = Buffer.from('fixture');
  const requests = [];
  let status = 200;
  let payload = bytes;
  t.mock.method(https, 'request', (url, options) => {
    const sent = [];
    const req = new Writable({ write(chunk, _encoding, callback) { sent.push(Buffer.from(chunk)); callback(); } });
    requests.push({ url, options, sent, req });
    req.on('finish', () => {
      const res = Readable.from([payload]);
      res.statusCode = status;
      req.emit('response', res);
    });
    return req;
  });
  const client = { baseUrl: 'https://owned-fixture.invalid', token: 'owned-fixture-token' };
  const signal = AbortSignal.timeout(1000);
  const downloaded = await transferVirtualMedia(client, '/api/msd/read?image=a.iso', { size: bytes.length, signal });
  assert.equal(downloaded.sha256, createHash('sha256').update(bytes).digest('hex'));
  const file = { createReadStream(options) {
    assert.deepEqual(options, { autoClose: false, start: 0, end: bytes.length - 1 });
    return Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]);
  } };
  payload = Buffer.from('{"ok":true}');
  await transferVirtualMedia(client, '/api/msd/write?image=a.iso', { file, size: bytes.length, signal });
  const write = requests.at(-1);
  assert.equal(write.options.method, 'POST');
  assert.equal(write.options.headers['content-length'], bytes.length);
  assert.equal(write.options.headers.token, client.token);
  assert.equal(write.options.signal, signal);
  assert.equal(typeof write.options.agent.createConnection, 'function');
  assert.deepEqual(Buffer.concat(write.sent), bytes);
  assert.ok(write.req.destroyed);
  payload = Buffer.alloc(65537);
  await assert.rejects(transferVirtualMedia(client, '/api/msd/write', { file, size: bytes.length, signal }), /byte limit/i);
  for (const length of [bytes.length - 1, bytes.length + 1]) {
    payload = Buffer.alloc(length);
    await assert.rejects(transferVirtualMedia(client, '/api/msd/read', { size: bytes.length, signal }), /size|limit/i);
  }
  status = 401;
  await assert.rejects(transferVirtualMedia(client, '/api/msd/write', { file, size: bytes.length, signal }), /401/i);
  await assert.rejects(transferVirtualMedia({ ...client, token: null }, '/api/msd/write', { file, size: bytes.length, signal }), /cached/i);
});

test('early HTTP refusal cancels a backpressured upload immediately', async (t) => {
  let request;
  t.mock.method(https, 'request', () => {
    request = new Writable({ write(_chunk, _encoding, _callback) { /* peer is not reading */ } });
    queueMicrotask(() => {
      const response = Readable.from([]);
      response.statusCode = 409;
      request.emit('response', response);
    });
    return request;
  });
  let timer;
  try {
    await assert.rejects(Promise.race([
      transferVirtualMedia({ baseUrl: 'https://owned-fixture.invalid', token: 'fixture' }, '/api/msd/write', {
        file: { createReadStream: () => Readable.from([Buffer.alloc(32768)]) }, size: 32768,
        signal: AbortSignal.timeout(1000),
      }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('stalled on upload')), 100); }),
    ]), /409/);
  } finally {
    clearTimeout(timer);
    request?.destroy();
  }
});
function client(states) {
  const calls = [];
  return { calls, async json(route, options) {
    calls.push([route, options?.method ?? 'GET']);
    return { ok: true, result: options?.method === 'POST' ? {} : structuredClone(states.shift()) };
  } };
}
test('status only reads stock MSD state', async () => {
  const c = client([state()]);
  assert.deepEqual(await virtualMedia(c, ['status']), state());
  assert.deepEqual(c.calls, [['/api/msd', 'GET']]);
});
test('attach selects an explicit existing image read-only and verifies before and after connection', async () => {
  const image = 'rescue & tools.iso';
  const c = client([state(), state(image), state(image, true)]);
  assert.equal((await virtualMedia(c, ['attach', image])).drive.connected, true);
  assert.deepEqual(c.calls, [
    ['/api/msd', 'GET'],
    ['/api/msd/set_params?image=rescue+%26+tools.iso&rw=0&cdrom=1', 'POST'],
    ['/api/msd', 'GET'], ['/api/msd/set_connected?connected=1', 'POST'], ['/api/msd', 'GET'],
  ]);
});
test('matching detach verifies disconnection without clearing selection', async () => {
  const image = 'rescue & tools.iso';
  const c = client([state(image, true), state(image)]);
  await virtualMedia(c, ['detach', image]);
  assert.deepEqual(c.calls, [['/api/msd', 'GET'], ['/api/msd/set_connected?connected=0', 'POST'], ['/api/msd', 'GET']]);
});
for (const action of ['attach', 'detach']) {
  test(`${action} preserves another selected mount even if disconnected`, async () => {
    const c = client([state('someone-else.iso')]);
    await assert.rejects(virtualMedia(c, [action, 'rescue & tools.iso']), /another|match/i);
    assert.equal(c.calls.length, 1);
  });
}
test('attach refuses missing and incomplete images, busy and malformed states', async () => {
  const incomplete = state(); incomplete.storage.images['rescue & tools.iso'].complete = false;
  for (const s of [incomplete, { ...state(), busy: true }, { ...state(), online: false }, {}, { ...state(), storage: { images: {} } }]) {
    const c = client([s]);
    await assert.rejects(virtualMedia(c, ['attach', 'rescue & tools.iso']));
    assert.equal(c.calls.length, 1);
  }
});
test('no connect follows failed selection readback; no cleanup follows failed final readback', async () => {
  for (const states of [[state(), state('other.iso')], [state(), state('rescue & tools.iso'), state('other.iso', true)]]) {
    const c = client(states);
    await assert.rejects(virtualMedia(c, ['attach', 'rescue & tools.iso']), /verif/i);
    assert.equal(c.calls.filter(([r]) => r.includes('connected=0')).length, 0);
  }
});
test('matching connected read-only attach is idempotent; writable mount is refused', async () => {
  const image = 'rescue & tools.iso';
  const c = client([state(image, true)]);
  await virtualMedia(c, ['attach', image]);
  assert.equal(c.calls.length, 1);
  await assert.rejects(virtualMedia(client([state(image, true, true)]), ['attach', image]));
});
test('invalid or dangerous commands fail before any request', async () => {
  for (const args of [[], ['reset'], ['format'], ['upload', 'x'], ['disable'], ['attach'], ['detach'], ['status', 'x'], ['attach', 'https://x'], ['attach', '../x']]) {
    const c = client([]);
    await assert.rejects(virtualMedia(c, args));
    assert.equal(c.calls.length, 0);
  }
});
test('vendor failure envelope is refused', async () => {
  await assert.rejects(virtualMedia({ json: async () => ({ ok: false, result: {} }) }, ['status']));
});
test('detach must verify both matching selection and disconnection', async () => {
  for (const after of [state('other.iso'), state('rescue & tools.iso', true)]) {
    const c = client([state('rescue & tools.iso', true), after]);
    await assert.rejects(virtualMedia(c, ['detach', 'rescue & tools.iso']), /verif/i);
    assert.equal(c.calls.length, 3);
  }
});
test('mutation rejection stops without a connection or cleanup request', async () => {
  const c = client([state()]);
  const json = c.json.bind(c);
  c.json = async (route, opts) => opts ? { ok: false } : json(route, opts);
  await assert.rejects(virtualMedia(c, ['attach', 'rescue & tools.iso']));
  assert.equal(c.calls.length, 1);
});
test('unsupported options cannot request writable media or other operations', () => {
  for (const options of [{ rw: true }, { format: true }, { cdrom: false }]) {
    assert.throws(() => validateVirtualMediaArgs(['attach', 'rescue.iso'], options));
  }
});
test('CLI validates virtual media before connecting and always requires cached auth', () => {
  const source = fs.readFileSync(new URL('../kvm-session.mjs', import.meta.url), 'utf8');
  assert.match(source, /if \(command === 'virtual-media'\) validateVirtualMediaArgs\(positional, options\);/);
  assert.match(source, /cachedOnly: command === 'virtual-media' \|\|/);
  assert.ok(source.indexOf("if (command === 'virtual-media') validateVirtualMediaArgs") < source.indexOf('await client.connect()'));
});

test('explicit prior selection permits only a matching disconnected attach', async () => {
  const image = 'rescue & tools.iso';
  const c = client([state('old.iso'), state(image), state(image, true)]);
  await virtualMedia(c, ['attach', image], { 'expect-selected': 'old.iso' });
  assert.equal(c.calls.length, 5);
  for (const before of [state('peer.iso'), state('old.iso', true), state()]) {
    const refused = client([before]);
    await assert.rejects(virtualMedia(refused, ['attach', image], { 'expect-selected': 'old.iso' }));
    assert.equal(refused.calls.length, 1);
  }
  for (const args of [['status'], ['detach', image], ['upload', 'local.iso', image]]) {
    assert.throws(() => validateVirtualMediaArgs(args, { 'expect-selected': 'old.iso' }));
  }
});

test('local upload accepts live GLKVM storage.parts shape, preserves selection and verifies bytes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-media-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'local.iso');
  const bytes = Buffer.from('owned ISO fixture');
  fs.writeFileSync(file, bytes);
  const image = 'new & rescue.iso';
  const before = state('peer.iso');
  // Live GLKVM response: capacity belongs to the root partition, not storage.
  before.storage = {
    downloading: false, images: before.storage.images,
    parts: { '': { free: bytes.length, size: 1000, writable: true } },
    uploading: false,
  };
  const after = structuredClone(before);
  after.storage.images[image] = { complete: true, size: bytes.length };
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const transfers = [];
  const transfer = async (_client, route, options) => {
    transfers.push([route, options]);
    if (options.file) {
      assert.equal(options.size, bytes.length);
      const chunks = [];
      for await (const chunk of options.file.createReadStream({ autoClose: false, start: 0, end: bytes.length - 1 })) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), bytes);
      return { ok: true, result: { image: { name: image, size: bytes.length, written: bytes.length } } };
    }
    return { size: bytes.length, sha256 };
  };
  const c = client([before, after, after]);
  const result = await virtualMedia(c, ['upload', file, image], {}, { transfer });
  assert.equal(result.sha256, sha256);
  assert.equal(result.size, bytes.length);
  assert.match(transfers[0][0], /^\/api\/msd\/write\?image=new\+%26\+rescue.iso&remove_incomplete=0$/);
  assert.match(transfers[1][0], /^\/api\/msd\/read\?image=new\+%26\+rescue.iso&compress=none$/);
  assert.ok(transfers.every(([, opts]) => opts.signal instanceof AbortSignal));
  assert.ok(c.calls.every(([route]) => route === '/api/msd'));

  for (const bad of [before, { ...after, drive: state('changed.iso').drive }]) {
    const refused = client([before, bad]);
    await assert.rejects(virtualMedia(refused, ['upload', file, image], {}, { transfer }));
  }
  await assert.rejects(virtualMedia(client([before, after]), ['upload', file, image], {}, {
    transfer: async (...args) => args[2].file ? transfer(...args) : { size: bytes.length, sha256: 'bad' },
  }), /digest|sha/i);
  for (const initial of [after, { ...before, busy: true }]) {
    await assert.rejects(virtualMedia(client([initial]), ['upload', file, image], {}, {
      transfer: async () => assert.fail('must refuse before writing'),
    }));
  }
  for (const part of [undefined, {}, { free: bytes.length - 1, writable: true },
    { free: '1000', writable: true }, { free: -1, writable: true },
    { free: Number.MAX_SAFE_INTEGER + 1, writable: true },
    ...[false, undefined, 'true', 1].map((writable) => ({ free: 1000, writable }))]) {
    const initial = structuredClone(before);
    initial.storage.parts = part === undefined ? {} : { '': part };
    initial.storage.free = 1000; // Legacy field must never authorize a write.
    const c = client([initial]);
    await assert.rejects(virtualMedia(c, ['upload', file, image], {}, {
      transfer: async () => assert.fail('must refuse before writing'),
    }), /free space|writable/i);
    assert.equal(c.calls.length, 1);
  }
  for (const local of [dir, path.join(dir, 'missing.iso'), 'https://example.test/a.iso']) {
    await assert.rejects(virtualMedia(client([]), ['upload', local, image]));
  }
  const link = path.join(dir, 'linked.iso');
  fs.symlinkSync(file, link);
  await assert.rejects(virtualMedia(client([]), ['upload', link, image]));
  for (const size of [0, MAX_ISO_BYTES + 1]) {
    const bounded = path.join(dir, 'bounded.iso');
    fs.closeSync(fs.openSync(bounded, 'w'));
    fs.truncateSync(bounded, size); // sparse metadata only, no bulk allocation
    const c = client([]);
    await assert.rejects(virtualMedia(c, ['upload', bounded, image]), /16 GiB|nonempty/i);
    assert.equal(c.calls.length, 0);
  }
  for (const writeResult of [{ ok: false }, { ok: true, result: { image: { name: image, size: bytes.length, written: 1 } } }]) {
    const c = client([before]);
    await assert.rejects(virtualMedia(c, ['upload', file, image], {}, { transfer: async () => writeResult }), /response/i);
    assert.equal(c.calls.length, 1);
  }
  const incomplete = structuredClone(after);
  incomplete.storage.images[image].complete = false;
  const wrongSize = structuredClone(after);
  wrongSize.storage.images[image].size++;
  const connectedPeer = structuredClone(after);
  connectedPeer.drive.connected = true;
  for (const changed of [incomplete, wrongSize, connectedPeer]) {
    const c = client([before, changed]);
    await assert.rejects(virtualMedia(c, ['upload', file, image], {}, { transfer }), /verification/i);
    assert.equal(c.calls.length, 2);
  }
  const changedLocal = async (...args) => {
    const result = await transfer(...args);
    if (args[2].file) fs.appendFileSync(file, 'changed');
    return result;
  };
  await assert.rejects(virtualMedia(client([before, after]), ['upload', file, image], {}, { transfer: changedLocal }), /local ISO changed/i);
});

test('real descriptor survives transport cleanup through final stat for a 921600-byte upload', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-media-descriptor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = path.join(dir, 'local.iso');
  const bytes = Buffer.alloc(921600, 0x5a);
  fs.writeFileSync(local, bytes);
  const image = 'new.iso';
  const before = state('peer.iso');
  before.storage.parts = { '': { free: bytes.length, writable: true } };
  const after = structuredClone(before);
  after.storage.images[image] = { complete: true, size: bytes.length };
  const routes = [];
  let sent = 0;
  let chunks = 0;
  const sentHash = createHash('sha256');
  t.mock.method(https, 'request', (url, options) => {
    routes.push([url.pathname, options.method]);
    const req = new Writable({ write(chunk, _encoding, callback) {
      sent += chunk.length;
      chunks++;
      assert.ok(chunk.length <= 65536, 'upload remains bounded');
      sentHash.update(chunk);
      setImmediate(callback); // Exercise actual stream backpressure and fd lifetime.
    } });
    req.on('finish', () => {
      const payload = options.method === 'POST'
        ? Buffer.from(JSON.stringify({ ok: true, result: { image: { name: image, size: bytes.length, written: sent } } }))
        : bytes;
      const response = Readable.from([payload]);
      response.statusCode = 200;
      req.emit('response', response);
    });
    return req;
  });
  let handle;
  const transfer = async (...args) => {
    if (args[2].file) handle = args[2].file;
    return transferVirtualMedia(...args);
  };
  const c = { ...client([before, after, after]), baseUrl: 'https://owned-fixture.invalid', token: 'fixture' };
  const result = await virtualMedia(c, ['upload', local, image], {}, { transfer });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.deepEqual(result, { image, size: 921600, sha256 });
  assert.equal(sent, 921600);
  assert.ok(chunks > 1);
  assert.equal(sentHash.digest('hex'), sha256);
  assert.equal(handle.fd, -1, 'owner closes the descriptor after final stat');
  assert.deepEqual(routes, [['/api/msd/write', 'POST'], ['/api/msd/read', 'GET']]);
  assert.deepEqual(c.calls, Array.from({ length: 3 }, () => ['/api/msd', 'GET']));
});

test('verify hashes an existing ISO read-only without free space or selection changes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-media-verify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = path.join(dir, 'local.iso');
  const bytes = Buffer.from('existing ISO contents');
  fs.writeFileSync(local, bytes);
  const image = 'existing & rescue.iso';
  const before = state('peer.iso', true);
  before.storage.parts = { '': { free: 0, writable: false } };
  before.storage.images[image] = { complete: true, size: bytes.length };
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const transfers = [];
  const transfer = async (_client, route, options) => {
    transfers.push(route);
    assert.equal(options.file, undefined);
    assert.equal(options.size, bytes.length);
    assert.ok(options.signal instanceof AbortSignal);
    return { size: bytes.length, sha256 };
  };
  t.mock.method(https, 'request', (url, options) => {
    transfers.push(`${url.pathname}${url.search}`);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers['content-length'], undefined);
    const req = new Writable({ write() { assert.fail('verify cannot send a body'); } });
    req.on('finish', () => {
      const response = Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]);
      response.statusCode = 200;
      req.emit('response', response);
    });
    return req;
  });
  const c = { ...client([before, before]), baseUrl: 'https://owned-fixture.invalid', token: 'fixture' };
  assert.deepEqual(await virtualMedia(c, ['verify', local, image]), { image, size: bytes.length, sha256 });
  assert.deepEqual(transfers, ['/api/msd/read?image=existing+%26+rescue.iso&compress=none']);
  assert.deepEqual(c.calls, [['/api/msd', 'GET'], ['/api/msd', 'GET']]);

  for (const entry of [undefined, { complete: false, size: bytes.length }, { complete: true, size: bytes.length + 1 }]) {
    const bad = structuredClone(before);
    delete bad.storage.images[image];
    if (entry) bad.storage.images[image] = entry;
    const refused = client([bad]);
    await assert.rejects(virtualMedia(refused, ['verify', local, image], {}, {
      transfer: async () => assert.fail('invalid existing image must not be downloaded'),
    }), /stored|size|complete/i);
    assert.equal(refused.calls.length, 1);
  }
  for (const downloaded of [{ size: bytes.length, sha256: 'wrong' }, { size: 1, sha256 }]) {
    await assert.rejects(virtualMedia(client([before]), ['verify', local, image], {}, {
      transfer: async () => downloaded,
    }), /digest|sha/i);
  }
  for (const after of [{ ...before, drive: state('changed.iso').drive }, { ...before, storage: { images: {} } }]) {
    const changed = client([before, after]);
    await assert.rejects(virtualMedia(changed, ['verify', local, image], {}, { transfer }), /verification/i);
    assert.ok(changed.calls.every(([, method]) => method === 'GET'));
  }
  await assert.rejects(virtualMedia(client([before]), ['verify', local, image], {}, {
    transfer: async (...args) => {
      fs.appendFileSync(local, 'changed');
      return transfer(...args);
    },
  }), /local ISO changed/i);
});

test('verify validates ISO names and options before any request', async () => {
  for (const args of [['verify'], ['verify', 'local.iso'], ['verify', 'local.iso', '../existing.iso'],
    ['verify', 'https://example.test/local.iso', 'existing.iso'], ['verify', 'local.txt', 'existing.iso'],
    ['verify', 'local.iso', 'existing.txt'], ['verify', 'local.iso', 'existing.iso', 'extra']]) {
    const c = client([]);
    await assert.rejects(virtualMedia(c, args));
    assert.equal(c.calls.length, 0);
  }
  assert.throws(() => validateVirtualMediaArgs(['verify', 'local.iso', 'existing.iso'], { 'expect-selected': 'peer.iso' }));
});

test('cancellation destroys a backpressured real file stream without retrying', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-media-abort-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = path.join(dir, 'local.iso');
  fs.writeFileSync(local, Buffer.alloc(921600));
  const handle = await fs.promises.open(local, 'r');
  t.after(() => handle.close());
  const controller = new AbortController();
  let source;
  let closed;
  let request;
  let requests = 0;
  t.mock.method(https, 'request', () => {
    requests++;
    request = new Writable({ write(_chunk, _encoding, _callback) {
      controller.abort(); // The peer stalls after accepting the first chunk.
    } });
    return request;
  });
  await assert.rejects(transferVirtualMedia({ baseUrl: 'https://owned-fixture.invalid', token: 'fixture' }, '/api/msd/write', {
    file: { createReadStream(options) {
      source = handle.createReadStream(options);
      closed = new Promise((resolve) => source.once('close', resolve));
      return source;
    } },
    size: 921600, signal: controller.signal,
  }), /abort/i);
  await closed;
  assert.equal(requests, 1);
  assert.equal(source.destroyed, true);
  assert.equal(request.destroyed, true);
  assert.equal(handle.fd, -1);
});
