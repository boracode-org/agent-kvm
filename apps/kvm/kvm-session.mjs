#!/usr/bin/env node
/**
 * kvm-session — unattended driver for the GL.iNet GLKVM at glkvm.local.
 *
 * Subcommands:
 *   screenshot <out.png|out.jpg>   capture the remote HDMI frame (hot path)
 *   keys "<sequence>"              send a key sequence (xdotool-like chords)
 *   type "<text>"                  type literal text on the remote machine
 *   mouse <action> ...             move | click | scroll | drag (absolute pointer)
 *   watch <dir> [--interval 0.5]   loop screenshots into a directory
 *   info                           device/session state (no secrets)
 *   hid                            HID + video state, as JSON
 *   ocr-status                     cached-only stock OCR capability status
 *   logout                         drop the cached session token
 *
 * See apps/kvm/AGENTS.md for the secret-handling contract and measured latencies.
 */
import fs from "node:fs";
import path from "node:path";
import { KvmClient, KvmError } from "./lib/client.mjs";
import { captureFrame, clickFrame, describeFrame, typeFrame, withFrameControl } from "./lib/frame-control.mjs";
import { redact } from "./lib/config.mjs";
import { chordToEvents, parseSequence } from "./lib/keys.mjs";
import { Mouse, parseCapture, resolveButton } from "./lib/mouse.mjs";
import { allowFirstUsePinning, pinnedFingerprint } from "./lib/tls-pin.mjs";
import { validateVirtualMediaArgs, virtualMedia } from './lib/virtual-media.mjs';

const USAGE = `kvm-session — drive the GLKVM unattended

Usage:
  kvm-session.mjs frame-observe <out.jpg>     Save an HDMI frame and print its receipt
  kvm-session.mjs frame-click <x> <y> --frame <sha256>
  kvm-session.mjs frame-type "<public text>" --frame <sha256>
  kvm-session.mjs screenshot <out.jpg>          Capture the remote screen
  kvm-session.mjs keys "<sequence>"             Send keys, e.g. "ctrl+alt+Delete"
  kvm-session.mjs type "<text>"                 Type literal text
  kvm-session.mjs mouse click <x> <y>           Click at a snapshot pixel
  kvm-session.mjs mouse move <x> <y>            Move the pointer only
  kvm-session.mjs mouse scroll <steps>          Wheel: positive scrolls up
  kvm-session.mjs mouse down [--button <name>]  Press and hold (for menus/drags)
  kvm-session.mjs mouse up [--button <name>]    Release a held button
  kvm-session.mjs mouse drag <x1> <y1> <x2> <y2>  Press, drag, release
  kvm-session.mjs watch <dir> [--interval 0.5]  Screenshot loop until killed
  kvm-session.mjs info                          Session + device state
  kvm-session.mjs hid                           HID/video state as JSON
  kvm-session.mjs ocr-status                    Read stock OCR status (cached session only)
  kvm-session.mjs verify-hid                    Prove keys reach the target (types nothing)
  kvm-session.mjs logout                        Forget the cached session
  kvm-session.mjs virtual-media status           Read stock KVMD virtual media state
  kvm-session.mjs virtual-media attach <image>   Attach an existing image as read-only CD-ROM
      [--expect-selected NAME]                  Allow only a matching disconnected prior selection
  kvm-session.mjs virtual-media upload <local.iso> <new-image.iso>
                                                Stream at most 16 GiB in 10 minutes; verify size + SHA-256
  kvm-session.mjs virtual-media verify <local.iso> <existing-image.iso>
                                                Read-only size + SHA-256 comparison; no upload or retry
  kvm-session.mjs virtual-media detach <image>   Disconnect only the matching selected image

Options:
  --cached-only          refuse instead of attempting login
  --interval <seconds>   watch interval (default 0.5)
  --limit <n>            watch: stop after n frames (default: unlimited)
  --delay <ms>           keys: pause between chords (default 40)
  --button <name>        mouse: left (default) | middle | right
  --double               mouse click: two full click cycles
  --size <WxH>           mouse: captured frame geometry (default 1920x1080)

Configuration (never pass the password on the command line):
  ~/.kvm/pass.txt   password, mode 0600  (required)
  ~/.kvm/user.txt   username             (optional, default "admin", or \$KVM_USER)
  ~/.kvm/host.txt   hostname             (optional, default "glkvm.local", or \$KVM_HOST)
`;

const out = (line) => process.stdout.write(`${line}\n`);
const err = (line) => process.stderr.write(`${redact(line)}\n`);

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        options[key] = true;
      } else {
        options[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

function timestampName() {
  // Sortable, filesystem-safe, second+millisecond resolution for watch frames.
  return new Date().toISOString().replace(/[:.]/g, "-").replace("Z", "");
}

async function cmdScreenshot(client, positional) {
  const target = positional[0];
  if (!target) throw new KvmError("screenshot needs an output path");
  const started = Date.now();
  const jpeg = await captureFrame(client);
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(target, jpeg);
  out(`${target} ${jpeg.length} bytes ${Date.now() - started}ms`);
}

async function cmdKeys(client, positional, options) {
  const sequence = positional.join(" ");
  if (!sequence.trim()) throw new KvmError("keys needs a sequence, e.g. \"ctrl+alt+Delete\"");
  const chords = parseSequence(sequence);
  const delay = Number(options.delay ?? 40);

  const socket = await client.openHid();
  try {
    for (const chord of chords) {
      for (const event of chordToEvents(chord)) {
        socket.send({ event_type: "key", event });
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    // The socket is fire-and-forget; give the device a moment to drain before closing.
    await new Promise((resolve) => setTimeout(resolve, 150));
  } finally {
    socket.close();
  }
  out(`sent ${chords.length} chord(s): ${chords.map((c) => [...c.modifiers, c.code].join("+")).join(" ")}`);
}

async function cmdType(client, positional) {
  const text = positional.join(" ");
  if (!text) throw new KvmError("type needs text");
  const started = Date.now();
  await client.print(text);
  out(`typed ${text.length} character(s) in ${Date.now() - started}ms`);
}

/**
 * Mouse control over the HID WebSocket.
 *
 * The coordinates are snapshot pixels (the 1920x1080 frame `screenshot`
 * writes), converted to the device's 16-bit signed space by lib/mouse.mjs.
 * The protocol itself — event names, scaling, button numbers — was recovered
 * from the device's web bundle; see that module's header.
 */
async function cmdMouse(client, positional, options) {
  const [action, ...rest] = positional;
  if (!action) throw new KvmError("mouse needs an action: move | click | scroll | drag");

  const capture = parseCapture(options.size);
  const numbers = rest.map(Number);
  const bad = numbers.findIndex((n) => !Number.isFinite(n));
  if (bad !== -1) throw new KvmError(`mouse ${action}: "${rest[bad]}" is not a number`);
  const need = (count, shape) => {
    if (numbers.length < count) throw new KvmError(`mouse ${action} needs ${shape}`);
  };

  const socket = await client.openHid();
  try {
    const mouse = new Mouse(socket, { capture });
    switch (action) {
      case "move": {
        need(2, "an x and a y, e.g. `mouse move 960 540`");
        const at = await mouse.moveTo(numbers[0], numbers[1]);
        out(`moved to ${numbers[0]},${numbers[1]} (device ${at.x},${at.y})`);
        break;
      }
      case "click": {
        need(2, "an x and a y, e.g. `mouse click 960 540`");
        const button = resolveButton(options.button); // loud throw on a typo
        const double = options.double === true || options.double === "true";
        await mouse.click(numbers[0], numbers[1], { button: options.button ?? "left", double });
        out(`${double ? "double-click" : "click"} ${options.button ?? "left"} at ${numbers[0]},${numbers[1]}`);
        break;
      }
      case "down": {
        const button = options.button ?? "left";
        resolveButton(button); // loud throw on a typo
        await mouse.down(button);
        out(`pressed ${button}`);
        break;
      }
      case "up": {
        const button = options.button ?? "left";
        resolveButton(button);
        await mouse.up(button);
        out(`released ${button}`);
        break;
      }
      case "scroll": {
        need(1, "a step count, e.g. `mouse scroll -5`");
        await mouse.scroll(numbers[0]);
        out(`scrolled ${numbers[0]} step(s) ${numbers[0] > 0 ? "up" : "down"}`);
        break;
      }
      case "drag": {
        need(4, "x1 y1 x2 y2, e.g. `mouse drag 100 100 400 400`");
        await mouse.drag(numbers[0], numbers[1], numbers[2], numbers[3]);
        out(`dragged ${numbers[0]},${numbers[1]} -> ${numbers[2]},${numbers[3]}`);
        break;
      }
      default:
        throw new KvmError(`unknown mouse action "${action}" (expected move | click | scroll | drag)`);
    }
    // The socket is fire-and-forget; let the device drain before closing.
    await new Promise((resolve) => setTimeout(resolve, 150));
  } finally {
    socket.close();
  }
}

async function cmdWatch(client, positional, options) {
  const dir = positional[0];
  if (!dir) throw new KvmError("watch needs an output directory");
  fs.mkdirSync(dir, { recursive: true });

  const interval = Math.max(0, Number(options.interval ?? 0.5)) * 1000;
  const limit = options.limit ? Number(options.limit) : Infinity;

  let running = true;
  let wakeInterval;
  const stop = () => {
    running = false;
    wakeInterval?.();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  let frame = 0;
  try {
    await withFrameControl(client, async ({ capture }) => {
      while (running && frame < limit) {
        const started = Date.now();
        try {
          const jpeg = await capture();
          const file = path.join(dir, `${timestampName()}.jpg`);
          fs.writeFileSync(file, jpeg);
          frame++;
          out(`${file} ${jpeg.length} ${Date.now() - started}ms`);
        } catch (error) {
          // A transient capture failure must not end an overnight watch.
          err(`watch: ${error.message}`);
        }
        const remaining = interval - (Date.now() - started);
        if (running && frame < limit && remaining > 0) {
          await new Promise((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              wakeInterval = undefined;
              resolve();
            };
            const timer = setTimeout(finish, remaining);
            wakeInterval = finish;
          });
        }
      }
    });
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  out(`watch stopped after ${frame} frame(s)`);
}

async function cmdInfo(client, reused) {
  const info = await client.json("/api/info");
  const result = info.result || {};
  const meta = result.meta || {};
  out(`host              ${client.host}`);
  out(`session           ${reused ? "reused cached token" : "new login"}`);
  out(`cert pin          ${pinnedFingerprint(client.host) || "not pinned"}`);
  out(`hostname          ${meta.server?.host ?? "-"}`);
  out(`platform          ${result.hw?.platform?.model ?? result.system?.kvmd?.version ?? "-"}`);
  out(`kvmd version      ${result.system?.kvmd?.version ?? "-"}`);
  out(`streamer          ${result.system?.streamer?.version ?? "-"}`);
}

/**
 * Collect the device's own state events. The firmware pushes a burst of them
 * immediately after the socket opens, so a short collection window is enough.
 * Only the whitelisted event types are surfaced: the device also emits TURN
 * relay credentials on this socket, which must not be printed.
 */
async function collectState(socket, wanted, windowMs = 2500) {
  const state = {};
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, windowMs);
    socket.onMessage((msg) => {
      if (!wanted.has(msg.event_type)) return;
      state[msg.event_type] = msg.event;
      if (Object.keys(state).length === wanted.size) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return state;
}

async function cmdHid(client) {
  const socket = await client.openHid();
  try {
    const state = await collectState(socket, new Set(["hid", "streamer"]));
    out(JSON.stringify(state, null, 2));
  } finally {
    socket.close();
  }
}

async function cmdOcrStatus(client) {
  // Stock contract: gl-inet/glkvm main, kvmd/apps/kvmd/api/streamer.py
  // GET /streamer/ocr -> ocr.py get_state(), under the JSON result wrapper.
  // Do not use the snapshot OCR/text route or return additional device fields.
  const body = await client.json('/api/streamer/ocr', { method: 'GET' });
  const state = body?.result;
  const identifier = (value) => typeof value === 'string' && /^[a-zA-Z0-9_+-]{1,64}$/.test(value);
  const languages = (value) => Array.isArray(value) && value.length <= 256 && value.every(identifier);
  if (body?.ok !== true || typeof state?.enabled !== 'boolean' ||
      !languages(state.langs?.default) || !languages(state.langs?.available) ||
      (state.engine !== undefined && !identifier(state.engine))) {
    throw new KvmError('OCR status unavailable: invalid stock response');
  }
  out(JSON.stringify({ enabled: state.enabled, engine: state.engine ?? null,
    langs: { default: [...state.langs.default], available: [...state.langs.available] } }));
}

/**
 * Prove that key events actually reach the target machine, without typing
 * anything anywhere. Toggling CapsLock makes the target's USB HID stack report
 * a new LED state back to the KVM; observing that flip — and flipping it back —
 * is end-to-end evidence that is safe to run against a locked login screen.
 */
async function cmdVerifyHid(client) {
  const socket = await client.openHid();
  try {
    const before = await collectState(socket, new Set(["hid"]));
    const initial = before.hid?.keyboard?.leds?.caps;
    if (initial === undefined) throw new KvmError("device did not report keyboard LED state");
    if (!before.hid?.keyboard?.online) throw new KvmError("target keyboard is not online (is the USB cable attached?)");
    out(`keyboard online   yes`);
    out(`caps LED before   ${initial}`);

    const observe = (timeoutMs) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        socket.onMessage((msg) => {
          if (msg.event_type === "hid" && msg.event?.keyboard?.leds?.caps !== undefined) {
            clearTimeout(timer);
            resolve(msg.event.keyboard.leds.caps);
          }
        });
      });

    const toggle = async () => {
      const pending = observe(4000);
      socket.send({ event_type: "key", event: { key: "CapsLock", state: true } });
      socket.send({ event_type: "key", event: { key: "CapsLock", state: false } });
      return pending;
    };

    const flipped = await toggle();
    if (flipped === null || flipped === initial) {
      throw new KvmError("caps LED did not change: key events are not reaching the target");
    }
    out(`caps LED after    ${flipped}  <- keystroke reached the target`);

    // Always restore the original state; leaving CapsLock on would be a surprise.
    const restored = await toggle();
    out(`caps LED restored ${restored}`);
    if (restored !== initial) throw new KvmError("could not restore the original CapsLock state");
    out("HID verified: key events reach the remote machine (nothing was typed)");
  } finally {
    socket.close();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === "-h" || command === "--help" || command === "help") {
    process.stdout.write(USAGE);
    return 0;
  }

  const { positional, options } = parseArgs(argv.slice(1));
  if (options['cached-only'] !== undefined && options['cached-only'] !== true) {
    throw new KvmError('--cached-only takes no value');
  }
  if (command === 'virtual-media') validateVirtualMediaArgs(positional, options);

  if (command === 'ocr-status') {
    if (positional.length || Object.keys(options).some((key) => key !== 'cached-only')) {
      throw new KvmError('ocr-status accepts only --cached-only, without a value');
    }
    try {
      const client = new KvmClient({ cachedOnly: true });
      await client.connect();
      await cmdOcrStatus(client);
    } catch {
      // JSON parsing and transport errors may contain private response content.
      throw new KvmError('OCR status unavailable; check the stored session and stock endpoint');
    }
    return 0;
  }

  if (command === "logout") {
    const { SESSION_FILE } = await import("./lib/config.mjs");
    fs.rmSync(SESSION_FILE, { force: true });
    out("cached session removed");
    return 0;
  }

  const guarded = ['frame-observe', 'frame-click', 'frame-type'].includes(command);
  const explicitCachedOnly = options['cached-only'] === true;
  const client = new KvmClient({ cachedOnly: command === 'virtual-media' || guarded || explicitCachedOnly });
  // An explicit --cached-only is honoured; otherwise refresh the session
  // without an operator (the credential file is local and 0600).
  // `info` is the one deliberate place a certificate pin may be created.
  const pinning = command === 'info';
  if (pinning) allowFirstUsePinning(true);
  const { reused } = explicitCachedOnly || pinning ? await client.connect() : await client.ensureSession();

  switch (command) {
    case 'virtual-media':
      out(JSON.stringify(await virtualMedia(client, positional, options), null, 2));
      return 0;
    case 'frame-observe': {
      if (positional.length !== 1 || !/\.jpe?g$/i.test(positional[0])) throw new KvmError('provide one new JPEG path');
      const frame = await captureFrame(client);
      const receipt = describeFrame(frame);
      fs.writeFileSync(positional[0], frame, { flag: 'wx', mode: 0o600 });
      out(JSON.stringify(receipt));
      return 0;
    }
    case 'frame-click': {
      if (positional.length !== 2 || !positional.every((value) => /^\d+$/.test(value))) {
        throw new KvmError('provide two nonnegative integer frame coordinates');
      }
      await clickFrame(client, options.frame, Number(positional[0]), Number(positional[1]));
      out('Pointer events sent. Verify the target transition with a new observation.');
      return 0;
    }
    case 'frame-type': {
      if (positional.length !== 1) throw new KvmError('provide one public text String');
      await typeFrame(client, options.frame, positional[0]);
      out('Print submitted. Verify the target text with a new observation.');
      return 0;
    }
    case "screenshot":
      await cmdScreenshot(client, positional);
      return 0;
    case "keys":
      await cmdKeys(client, positional, options);
      return 0;
    case "type":
      await cmdType(client, positional);
      return 0;
    case "mouse":
      await cmdMouse(client, positional, options);
      return 0;
    case "watch":
      await cmdWatch(client, positional, options);
      return 0;
    case "info":
      await cmdInfo(client, reused);
      return 0;
    case "hid":
      await cmdHid(client);
      return 0;
    case "verify-hid":
      await cmdVerifyHid(client);
      return 0;
    default:
      err(`unknown command "${command}"`);
      process.stdout.write(USAGE);
      return 2;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    // `redact` guarantees no secret can escape through an error path.
    err(`kvm-session: ${error.message}`);
    process.exit(1);
  });
