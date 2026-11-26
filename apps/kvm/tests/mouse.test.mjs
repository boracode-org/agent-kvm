/**
 * Mouse protocol tests.
 *
 * These lock in the two things that made every earlier click miss:
 *   1. the event NAMES the firmware actually handles (`mouse_move`,
 *      `mouse_button` — there is no `mouse` event), and
 *   2. the 16-bit signed coordinate space with ZERO AT THE CENTRE
 *      (`Ns(px,0,width,-32768,32767)`), not the 0..32767 that an absolute HID
 *      pointer would usually use.
 *
 * Values are checked against the firmware's own converter, transcribed here so
 * a regression in lib/mouse.mjs fails loudly rather than producing off-screen
 * clicks that "look" plausible.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_CAPTURE,
  MOUSE_BUTTONS,
  Mouse,
  buttonEvent,
  moveEvent,
  parseCapture,
  relativeEvent,
  resolveButton,
  toDeviceAxis,
  toDeviceCoords,
  wheelEvent,
} from "../lib/mouse.mjs";

/**
 * The bundle's converter: Ns(v, offset, size, min, max). The `+ 0` normalises
 * the -0 that Math.round yields at the exact centre, matching lib/mouse.mjs —
 * -0 and 0 are the same value on the wire (JSON has no negative zero).
 */
const firmwareScale = (value, offset, size, min, max) =>
  Math.max(min, Math.min(max, Math.round(((value - offset) / size) * (max - min) + min))) + 0;

test("coordinates match the firmware's own converter", () => {
  for (const px of [0, 1, 137, 960, 1919, 1920]) {
    assert.equal(
      toDeviceAxis(px, 1920),
      firmwareScale(px, 0, 1920, -32768, 32767),
      `x=${px} must scale exactly as the device scales it`,
    );
  }
  for (const py of [0, 540, 1080]) {
    assert.equal(toDeviceAxis(py, 1080), firmwareScale(py, 0, 1080, -32768, 32767), `y=${py}`);
  }
});

test("the coordinate space is signed and centred, not 0..32767", () => {
  assert.equal(toDeviceAxis(0, 1920), -32768, "left edge is the signed minimum");
  assert.equal(toDeviceAxis(1920, 1920), 32767, "right edge is the signed maximum");
  assert.equal(toDeviceAxis(960, 1920), 0, "the centre is zero");
  // The regression this guards: a 0..32767 mapping would put the top-left at 0
  // and send the pointer to the middle of the screen instead of the corner.
  assert.notEqual(toDeviceAxis(0, 1920), 0);
});

test("coordinates clamp instead of wrapping off-screen", () => {
  assert.equal(toDeviceAxis(-50, 1920), -32768);
  assert.equal(toDeviceAxis(5000, 1920), 32767);
  assert.equal(toDeviceCoords(99999, 99999).y, 32767);
});

test("degenerate geometry is refused, not silently scaled", () => {
  assert.throws(() => toDeviceAxis(10, 0), RangeError);
  assert.throws(() => toDeviceAxis(NaN, 1920), RangeError);
});

test("event names are the ones the firmware handles", () => {
  assert.deepEqual(moveEvent(-32768, 0), { event_type: "mouse_move", event: { to: { x: -32768, y: 0 } } });
  assert.deepEqual(buttonEvent("left", true), {
    event_type: "mouse_button",
    event: { button: "left", state: true },
  });
  assert.deepEqual(relativeEvent([{ x: 5, y: -5 }]), {
    event_type: "mouse_relative",
    event: { delta: [{ x: 5, y: -5 }] },
  });
  assert.deepEqual(wheelEvent(0, -1), { event_type: "mouse_wheel", event: { delta: { x: 0, y: -1 } } });
});

test("buttons go on the wire as NAMES, not indices", () => {
  // The regression this guards: `{button: 0}` is accepted by the socket and
  // ignored by the HID layer, so every click silently does nothing.
  assert.deepEqual(MOUSE_BUTTONS, {
    left: "left",
    middle: "middle",
    right: "right",
    wheelUp: "up",
    wheelDown: "down",
  });
  assert.equal(resolveButton(undefined), "left", "default is left");
  assert.equal(resolveButton("right"), "right");
  assert.equal(resolveButton("WheelUp"), "up", "lookup is case-insensitive");
  assert.equal(resolveButton(0), "left", "DOM index 0 is accepted for convenience");
  assert.equal(resolveButton(4), "down");
  assert.throws(() => resolveButton("primary"), RangeError, "an unknown button must throw, never default");
  assert.throws(() => resolveButton(9), RangeError);
});

test("capture geometry parses in the shapes an operator types", () => {
  assert.deepEqual(parseCapture(undefined), DEFAULT_CAPTURE);
  assert.deepEqual(parseCapture("2560x1440"), { width: 2560, height: 1440 });
  assert.deepEqual(parseCapture("2560X1440"), { width: 2560, height: 1440 });
  assert.throws(() => parseCapture("big"), RangeError);
  assert.throws(() => parseCapture("0x0"), RangeError);
});

/** A socket stub that records everything sent, so sequences can be asserted. */
function recordingSocket() {
  const sent = [];
  return { sent, send: (event) => sent.push(event) };
}

test("click is move, press, release — in that order", async () => {
  const socket = recordingSocket();
  const mouse = new Mouse(socket, { settleMs: 0 });
  await mouse.click(960, 540);
  assert.deepEqual(
    socket.sent.map((e) => e.event_type),
    ["mouse_move", "mouse_button", "mouse_button"],
  );
  assert.deepEqual(socket.sent[0].event.to, { x: 0, y: 0 }, "the centre of the frame is device 0,0");
  assert.equal(socket.sent[1].event.state, true, "press first");
  assert.equal(socket.sent[2].event.state, false, "then release");
});

test("double click sends two full cycles", async () => {
  const socket = recordingSocket();
  const mouse = new Mouse(socket, { settleMs: 0 });
  await mouse.click(100, 100, { double: true });
  const presses = socket.sent.filter((e) => e.event_type === "mouse_button" && e.event.state === true);
  assert.equal(presses.length, 2);
});

test("drag presses once and releases once", async () => {
  const socket = recordingSocket();
  const mouse = new Mouse(socket, { settleMs: 0 });
  await mouse.drag(0, 0, 100, 100, { steps: 4 });
  const buttons = socket.sent.filter((e) => e.event_type === "mouse_button");
  assert.equal(buttons.length, 2, "exactly one press and one release");
  assert.equal(buttons[0].event.state, true);
  assert.equal(buttons[1].event.state, false);
  const moves = socket.sent.filter((e) => e.event_type === "mouse_move");
  assert.equal(moves.length, 5, "the start point plus one move per step");
  assert.deepEqual(moves.at(-1).event.to, toDeviceCoords(100, 100));
});

test("scroll uses the firmware's wheel buttons and sign convention", async () => {
  const up = recordingSocket();
  await new Mouse(up, { settleMs: 0 }).scroll(3);
  assert.equal(up.sent.filter((e) => e.event_type === "mouse_button" && e.event.button === "up").length, 6,
    "three steps = three press/release pairs of wheel-up");

  const down = recordingSocket();
  await new Mouse(down, { settleMs: 0 }).scroll(-2);
  assert.equal(down.sent.filter((e) => e.event_type === "mouse_button" && e.event.button === "down").length, 4,
    "negative steps use wheel-down");
});

test("a custom capture size rescales the same pixel", () => {
  // 2560x1440 is the display; the streamer still captures 1920x1080, so a
  // caller who passes the display size must get the display-space mapping.
  assert.equal(toDeviceCoords(1280, 720, { width: 2560, height: 1440 }).x, 0);
  assert.equal(toDeviceCoords(960, 540, DEFAULT_CAPTURE).x, 0);
});
