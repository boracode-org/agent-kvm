import { KvmError } from './client.mjs';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import https from 'node:https';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { pinnedConnect } from './tls-pin.mjs';

export const MAX_ISO_BYTES = 16 * 1024 ** 3;
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

function validName(image) {
  return typeof image === 'string' && image.trim() && image === image.trim() &&
    !/[\\\x00-\x1f\x7f:]/.test(image) && !image.startsWith('/') &&
    !image.split('/').some((part) => !part || part === '.' || part === '..');
}

// Stock KVMD v4.82 contract (no firmware-specific upload/format/disable APIs):
// https://github.com/pikvm/kvmd/blob/v4.82/kvmd/apps/kvmd/api/msd.py
// GET /api/msd; POST /api/msd/set_params; POST /api/msd/set_connected.
// Mutations have no conditional-write API: readback detects competing changes,
// but callers must serialize appliance ownership. Never roll back over a peer.
export function validateVirtualMediaArgs(args, options = {}) {
  const [action, image] = args;
  const localIso = action === 'upload' || action === 'verify';
  if (Object.keys(options).some((key) => key !== 'cached-only' && !(key === 'expect-selected' && action === 'attach')) ||
      (Object.hasOwn(options, 'expect-selected') && !validName(options['expect-selected'])) ||
      !['status', 'attach', 'detach', 'upload', 'verify'].includes(action) ||
      args.length !== (action === 'status' ? 1 : localIso ? 3 : 2)) {
    throw new KvmError('virtual-media: use status, attach <image> [--expect-selected NAME], detach <image>, upload <local.iso> <new-image.iso>, or verify <local.iso> <existing-image.iso>');
  }
  if (action !== 'status' && !validName(localIso ? args[2] : image)) {
    throw new KvmError('virtual-media requires an explicit existing image name, not a URL or filesystem path');
  }
  if (localIso && (typeof image !== 'string' || !image || /[:\x00-\x1f\x7f]/.test(image) ||
      !/\.iso$/i.test(image) || !/\.iso$/i.test(args[2]))) {
    throw new KvmError('Upload/verify requires a local ISO path and a .iso storage name; URLs are refused');
  }
}

// Streaming transport is scoped here: never logs in or retries a write, and uses
// the same certificate pin and cached token as the ordinary client.
export async function transferVirtualMedia(client, route, { file, size, signal }) {
  if (!client.token) throw new KvmError('Upload requires a valid cached session');
  const url = new URL(route, client.baseUrl);
  if (url.protocol !== 'https:') throw new KvmError('Virtual media requires pinned HTTPS');
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (options) => pinnedConnect(options);
  const req = https.request(url, {
    method: file ? 'POST' : 'GET', agent, signal,
    headers: { token: client.token, ...(file ? {
      'content-type': 'application/octet-stream', 'content-length': size,
    } : {}) },
  });
  let res;
  const response = new Promise((resolve, reject) => {
    req.once('response', (incoming) => {
      res = incoming;
      if (incoming.statusCode !== 200) {
        const error = new KvmError(`Virtual media transfer returned HTTP ${incoming.statusCode}`);
        incoming.destroy();
        req.destroy(error);
        reject(error);
      } else resolve(incoming);
    });
    req.once('error', reject);
  });
  const source = file?.createReadStream({ autoClose: false, start: 0, end: size - 1 });
  const sending = source ? pipeline(source, req, { signal }) : Promise.resolve(req.end());
  // Observe both promises immediately, including an early HTTP refusal.
  try {
    [res] = await Promise.all([response, sending]);
    if (res.statusCode !== 200) throw new KvmError(`Virtual media transfer returned HTTP ${res.statusCode}`);
    const hash = createHash('sha256');
    const chunks = [];
    let received = 0;
    for await (const chunk of res) {
      received += chunk.length;
      if (received > (file ? 65536 : size)) throw new KvmError('Virtual media response exceeds byte limit');
      if (file) chunks.push(chunk); else hash.update(chunk);
    }
    if (file) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (received !== size) throw new KvmError('Downloaded image size mismatch');
    return { size: received, sha256: hash.digest('hex') };
  } finally {
    // Explicit destroy closes a FileHandle-backed stream even with autoClose:false.
    // Keep a successfully consumed handle open for the owner's final stat; still
    // tear down an interrupted source on refusal, timeout or cancellation.
    if (source && !source.readableEnded) source.destroy();
    res?.destroy();
    req.destroy();
    agent.destroy();
  }
}

function selection(state) {
  return JSON.stringify([state.drive.image?.name ?? null, state.drive.connected, state.drive.rw, state.drive.cdrom]);
}

async function verifyOrUpload(client, local, image, transfer, action) {
  const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  // NOFOLLOW refuses symlinks; NONBLOCK prevents a named pipe from hanging open.
  const file = await open(local, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size < 1 || stat.size > MAX_ISO_BYTES) {
      throw new KvmError('ISO must be a nonempty regular file of at most 16 GiB');
    }
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false, start: 0, end: stat.size - 1, signal })) hash.update(chunk);
    const sha256 = hash.digest('hex');
    const before = await readState(client, signal);
    assertUsable(before);
    const verifyStored = (state) => {
      assertUsable(state);
      if (selection(state) !== selection(before) || state.storage?.images?.[image]?.complete !== true ||
          state.storage.images[image].size !== stat.size) {
        throw new KvmError('Stored size or peer selection verification failed; inspect status before retrying');
      }
    };
    if (action === 'upload') {
      if (!before.storage?.images || Object.hasOwn(before.storage.images, image) || before.drive.image?.name === image) {
        throw new KvmError('Upload requires a new, unselected image; refusing overwrite');
      }
      const part = before.storage.parts?.[''];
      if (part?.writable !== true) {
        throw new KvmError('Virtual media root partition is not writable or unknown');
      }
      if (!Number.isSafeInteger(part.free) || part.free < stat.size) {
        throw new KvmError('Insufficient or unknown virtual media free space');
      }
      const params = new URLSearchParams({ image, remove_incomplete: '0' });
      const result = await transfer(client, `/api/msd/write?${params}`, { file, size: stat.size, signal });
      if (result?.ok !== true || result.result?.image?.name !== image ||
          result.result.image.size !== stat.size || result.result.image.written !== stat.size) {
        throw new KvmError('Upload response verification failed; inspect status before retrying');
      }
      verifyStored(await readState(client, signal));
    } else {
      verifyStored(before);
    }
    const downloaded = await transfer(client, `/api/msd/read?${new URLSearchParams({ image, compress: 'none' })}`, { size: stat.size, signal });
    if (downloaded.size !== stat.size || downloaded.sha256 !== sha256) throw new KvmError('Downloaded ISO SHA-256 digest mismatch');
    const final = await file.stat();
    if (final.size !== stat.size || final.mtimeMs !== stat.mtimeMs || final.ctimeMs !== stat.ctimeMs) {
      throw new KvmError('Local ISO changed during upload/verify');
    }
    verifyStored(await readState(client, signal));
    return { image, size: stat.size, sha256 };
  } finally {
    await file.close();
  }
}

async function request(client, route, options) {
  const response = await client.json(route, options);
  if (response?.ok !== true) throw new KvmError('Virtual media request failed');
  return response.result;
}

async function readState(client, signal) {
  const state = await request(client, '/api/msd', signal ? { signal } : undefined);
  if (!state || typeof state.enabled !== 'boolean' || typeof state.online !== 'boolean' ||
      typeof state.busy !== 'boolean') throw new KvmError('Unrecognized virtual media state');
  return state;
}

function assertUsable(state) {
  if (!state.enabled || !state.online || state.busy || !state.drive ||
      typeof state.drive.connected !== 'boolean' || typeof state.drive.rw !== 'boolean' ||
      typeof state.drive.cdrom !== 'boolean' ||
      !(state.drive.image === null || (typeof state.drive.image?.name === 'string' && state.drive.image.name))) {
    throw new KvmError('Virtual media unavailable, busy, or unrecognized; refusing changes');
  }
}

function assertMatch(state, image, connected, readOnly = false) {
  assertUsable(state);
  if (state.drive.image?.name !== image || state.drive.connected !== connected ||
      (readOnly && (state.drive.rw !== false || state.drive.cdrom !== true))) {
    throw new KvmError('Virtual media state verification failed; inspect status before retrying');
  }
}

export async function virtualMedia(client, args, options = {}, { transfer = transferVirtualMedia } = {}) {
  validateVirtualMediaArgs(args, options);
  const [action, image] = args;
  if (action === 'upload' || action === 'verify') return verifyOrUpload(client, image, args[2], transfer, action);
  let state = await readState(client);
  if (action === 'status') return state;
  assertUsable(state);
  const selected = state.drive.image?.name;
  const expected = options['expect-selected'];
  if (expected !== undefined && (selected !== expected || state.drive.connected)) {
    throw new KvmError('Expected selection must match the current disconnected image');
  }
  if (selected && selected !== image && expected === undefined) throw new KvmError('Another image is selected; refusing to change its mount');
  if (action === 'detach') {
    if (selected !== image) throw new KvmError('Detach requires a matching selected image');
    if (!state.drive.connected) return state;
    await request(client, '/api/msd/set_connected?connected=0', { method: 'POST' });
    state = await readState(client);
    assertMatch(state, image, false);
    return state;
  }
  const stored = state.storage?.images;
  if (!stored || !Object.hasOwn(stored, image) || stored[image]?.complete !== true) {
    throw new KvmError('Image must already exist and be complete in virtual media storage');
  }
  if (state.drive.connected) {
    assertMatch(state, image, true, true);
    return state;
  }
  const params = new URLSearchParams({ image, rw: '0', cdrom: '1' });
  await request(client, `/api/msd/set_params?${params}`, { method: 'POST' });
  state = await readState(client);
  assertMatch(state, image, false, true);
  await request(client, '/api/msd/set_connected?connected=1', { method: 'POST' });
  state = await readState(client);
  assertMatch(state, image, true, true);
  return state;
}
