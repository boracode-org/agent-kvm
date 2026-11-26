/** Owned HDMI frame verification and guarded GLKVM input. */
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveKey } from './keys.mjs';

const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const FRAME_SHA = /^[0-9a-f]{64}$/;

export function describeFrame(jpeg) {
  if (!Buffer.isBuffer(jpeg) || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new Error('expected a JPEG HDMI frame');
  }
  let offset = 2;
  while (offset < jpeg.length && jpeg[offset] === 0xff) {
    while (jpeg[offset] === 0xff) offset += 1;
    const marker = jpeg[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > jpeg.length) break;
    const length = jpeg.readUInt16BE(offset);
    if (length < 2 || offset + length > jpeg.length) break;
    if (SOF.has(marker) && length >= 8) {
      const height = jpeg.readUInt16BE(offset + 3);
      const width = jpeg.readUInt16BE(offset + 5);
      if (width && height) return { sha256: createHash('sha256').update(jpeg).digest('hex'), width, height };
    }
    offset += length;
  }
  throw new Error('JPEG HDMI frame has no valid capture dimensions');
}

function requireFrameId(frameId) {
  if (typeof frameId !== 'string' || !FRAME_SHA.test(frameId)) throw new Error('expected a SHA-256 frame ID');
}

async function withVideo(client, operation, signal) {
  signal?.throwIfAborted();
  const socket = await client.openHid({ stream: true, ...(signal ? { signal } : {}) });
  try {
    signal?.throwIfAborted();
    return await operation(socket);
  } finally {
    socket.close();
  }
}

export async function captureFrame(client, signal) {
  signal?.throwIfAborted();
  return withVideo(client, () => {
    signal?.throwIfAborted();
    return client.snapshot(signal ? { signal } : undefined);
  }, signal);
}

async function verifyFrame(capture, frameId, retries, signal) {
  const image = await capture({ retries, ...(signal ? { signal } : {}) });
  signal?.throwIfAborted();
  const current = describeFrame(image);
  if (current.sha256 !== frameId) throw new Error('stale HDMI frame');
  return current;
}

// Use the signed absolute mapping from the device's web client. Source:
// aed67f3a6ae22ff4b60e4536dfe63d7e48a79d1d:apps/kvm/lib/mouse.mjs.
const deviceAxis = (value, extent) => Math.round(value / extent * 65535 - 32768) + 0;

const CLICK_BUTTONS = new Set(['left', 'right', 'middle']);
const MAX_CLICKS = 5;
const MAX_HOLD_MS = 1000;
const MAX_SHORTCUT_KEYS = 6;
const MAX_WHEEL_DELTA = 127;

function clickOptions({ button = 'left', clicks = 1 } = {}) {
  if (!CLICK_BUTTONS.has(button)) throw new Error('click button must be left, right or middle');
  if (!Number.isInteger(clicks) || clicks < 1 || clicks > MAX_CLICKS) {
    throw new Error(`clicks must be an integer from 1 to ${MAX_CLICKS}`);
  }
  return { button, clicks };
}

async function clickWithStream(capture, socket, frameId, x, y, signal, recheck, options) {
  requireFrameId(frameId);
  const { button, clicks } = clickOptions(options);
  async function check(retries) {
    if (!recheck) return verifyFrame(capture, frameId, retries, signal);
    signal?.throwIfAborted();
    const image = await capture({ retries, ...(signal ? { signal } : {}) });
    signal?.throwIfAborted();
    const current = describeFrame(image);
    if (current.sha256 !== frameId) await recheck(image, current);
    signal?.throwIfAborted();
    return current;
  }
  const { width, height, sha256: beforeMove } = await check(2);
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
    throw new Error('click lies outside the HDMI frame');
  }
  signal?.throwIfAborted();
  socket.send({ event_type: 'mouse_move', event: { to: { x: deviceAxis(x, width), y: deviceAxis(y, height) } } });
  await delay(60, undefined, { signal });
  const { sha256: beforePress } = await check(0);
  signal?.throwIfAborted();
  for (let press = 0; press < clicks; press += 1) {
    signal?.throwIfAborted();
    socket.send({ event_type: 'mouse_button', event: { button, state: true } });
    try {
      await delay(60, undefined, { signal });
    } finally {
      socket.send({ event_type: 'mouse_button', event: { button, state: false } });
    }
  }
  if (recheck) return { beforeMove, beforePress };
}

function shortcutOptions(keys, { holdMs = 50 } = {}) {
  // `anyFrame` is read by pressKeysWithStream: it only relaxes the frame-identity check.
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_SHORTCUT_KEYS) {
    throw new Error(`shortcut needs 1–${MAX_SHORTCUT_KEYS} keys`);
  }
  if (!Number.isInteger(holdMs) || holdMs < 0 || holdMs > MAX_HOLD_MS) {
    throw new Error(`hold must be an integer from 0 to ${MAX_HOLD_MS} ms`);
  }
  const codes = keys.map((token) => {
    const resolved = typeof token === 'string' ? resolveKey(token) : null;
    if (!resolved || resolved.shift) throw new Error(`unknown key ${JSON.stringify(token)}; use a KeyboardEvent.code name`);
    return resolved.code;
  });
  if (new Set(codes).size !== codes.length) throw new Error('duplicate key in shortcut');
  return { codes, holdMs };
}

async function pressKeysWithStream(capture, socket, frameId, keys, options, signal) {
  requireFrameId(frameId);
  const { codes, holdMs } = shortcutOptions(keys, options);
  // Dismissing something (a menu animates, so its frame never settles) is the one case that may skip the
  // frame-identity check, and Escape cannot commit anything. Enter, modifiers and chords always verify.
  if (options?.anyFrame === true) {
    if (codes.length !== 1 || codes[0] !== 'Escape') throw new Error('any_frame is allowed only for a lone Escape');
  } else {
    await verifyFrame(capture, frameId, 2, signal);
  }
  signal?.throwIfAborted();
  const down = [];
  try {
    for (const key of codes) {
      socket.send({ event_type: 'key', event: { key, state: true } });
      down.push(key);
    }
    if (holdMs > 0) await delay(holdMs, undefined, { signal });
  } finally {
    for (const key of down.reverse()) socket.send({ event_type: 'key', event: { key, state: false } });
  }
}

async function scrollWithStream(capture, socket, frameId, deltaY, signal) {
  requireFrameId(frameId);
  if (!Number.isInteger(deltaY) || deltaY === 0 || Math.abs(deltaY) > MAX_WHEEL_DELTA) {
    throw new Error(`wheel delta must be a non-zero integer within ±${MAX_WHEEL_DELTA}`);
  }
  await verifyFrame(capture, frameId, 2, signal);
  signal?.throwIfAborted();
  socket.send({ event_type: 'mouse_wheel', event: { delta: { x: 0, y: deltaY } } });
}

export function validatePublicText(text) {
  if (typeof text !== 'string' || !text || text.length > 256 || /[^\x20-\x7e]/.test(text)) {
    throw new Error('expected 1–256 printable ASCII characters of public text');
  }
}

async function typeWithStream(client, capture, frameId, text, signal) {
  requireFrameId(frameId);
  validatePublicText(text);
  await verifyFrame(capture, frameId, 2, signal);
  signal?.throwIfAborted();
  await client.print(text, { signal });
}

async function dismissWithStream(capture, socket, frameId, signal, recheck) {
  requireFrameId(frameId);
  if (recheck !== undefined && typeof recheck !== 'function') throw new Error('dismiss requires a fresh-frame check');
  signal?.throwIfAborted();
  const image = await capture({ retries: 2, ...(signal ? { signal } : {}) });
  signal?.throwIfAborted();
  const current = describeFrame(image);
  if (current.sha256 !== frameId) {
    if (!recheck) throw new Error('stale HDMI frame');
    await recheck(image, current);
  }
  signal?.throwIfAborted();
  try {
    socket.send({ event_type: 'key', event: { key: 'Escape', state: true } });
    await delay(60, undefined, { signal });
  } finally {
    socket.send({ event_type: 'key', event: { key: 'Escape', state: false } });
  }
  return { beforeKey: current.sha256 };
}

export function withFrameControl(client, operation, signal) {
  return withVideo(client, (socket) => {
    let previous;
    let beforeInput;
    async function capture({ afterInput = false, ...options } = {}) {
      const snapshot = await client.snapshot({ ...options, captureTiming: true });
      options.signal?.throwIfAborted();
      const jpeg = Buffer.isBuffer(snapshot) ? snapshot : snapshot.jpeg;
      const timing = snapshot.timing?.device;
      const { grab, send } = timing?.timestamps ?? {};
      if (timing?.available && !timing.valid) throw new Error('invalid HDMI capture timestamp');
      if (!Number.isFinite(grab) || grab <= 0) {
        if (previous) throw new Error('missing HDMI capture timestamp');
        return jpeg;
      }
      if (previous && (grab < previous.grab || (grab === previous.grab && !previous.jpeg.equals(jpeg)))) {
        throw new Error('HDMI capture timestamp did not advance');
      }
      // Identical pre-input bytes may reach the usual unchanged-frame retry.
      // An apparent result from before the pre-input response may not reach OCR.
      if (afterInput && beforeInput && grab <= beforeInput.send && !beforeInput.jpeg.equals(jpeg)) {
        throw new Error('HDMI capture timestamp predates the input guard response');
      }
      previous = { grab, send: send ?? grab, jpeg: Buffer.from(jpeg) };
      return jpeg;
    }
    async function dispatched(pending) {
      const outcome = await pending;
      beforeInput = previous;
      return outcome;
    }
    return operation({
      capture,
      click: (frameId, x, y, signal, options) => dispatched(clickWithStream(capture, socket, frameId, x, y, signal, undefined, options)),
      clickVisual: (frameId, x, y, signal, recheck, options) => {
        if (typeof recheck !== 'function') throw new Error('visual click requires a fresh-frame check');
        return dispatched(clickWithStream(capture, socket, frameId, x, y, signal, recheck, options));
      },
      type: (frameId, text, signal) => dispatched(typeWithStream(client, capture, frameId, text, signal)),
      // Pointer-only move, no button: used to uncover text the pointer is sitting on.
      movePointer: async (x, y, width, height, signal) => {
        socket.send({ event_type: 'mouse_move', event: { to: { x: deviceAxis(x, width), y: deviceAxis(y, height) } } });
        await delay(120, undefined, { signal });
      },
      pressKeys: (frameId, keys, options, signal) => dispatched(pressKeysWithStream(capture, socket, frameId, keys, options, signal)),
      scroll: (frameId, deltaY, signal) => dispatched(scrollWithStream(capture, socket, frameId, deltaY, signal)),
      dismiss: (frameId, signal, recheck) => dispatched(dismissWithStream(capture, socket, frameId, signal, recheck)),
    });
  }, signal);
}

export async function clickFrame(client, frameId, x, y, signal, options) {
  requireFrameId(frameId);
  clickOptions(options);
  signal?.throwIfAborted();
  return withFrameControl(client, ({ click }) => click(frameId, x, y, signal, options), signal);
}

export async function pressKeysFrame(client, frameId, keys, options, signal) {
  requireFrameId(frameId);
  shortcutOptions(keys, options);
  signal?.throwIfAborted();
  return withFrameControl(client, ({ pressKeys }) => pressKeys(frameId, keys, options, signal), signal);
}

export async function scrollFrame(client, frameId, deltaY, signal) {
  requireFrameId(frameId);
  signal?.throwIfAborted();
  return withFrameControl(client, ({ scroll }) => scroll(frameId, deltaY, signal), signal);
}

export async function typeFrame(client, frameId, text, signal) {
  requireFrameId(frameId);
  validatePublicText(text);
  signal?.throwIfAborted();
  return withFrameControl(client, ({ type }) => type(frameId, text, signal), signal);
}
