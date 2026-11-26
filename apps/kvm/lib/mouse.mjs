/**
 * GLKVM mouse protocol.
 *
 * Recovered from the device's own web bundle (`assets/index-*.js`, firmware
 * V1.10.1 RM1), not guessed. There is **no** `event_type:"mouse"` event — an
 * unknown event type is silently dropped by the firmware, which is why clicks
 * sent as `{event_type:"mouse",event:{absolute:[x,y]}}` never landed.
 *
 * The four events the firmware actually handles:
 *
 *   {event_type:"mouse_move",     event:{to:{x,y}}}          absolute, 16-bit
 *   {event_type:"mouse_button",   event:{button,state}}      press/release
 *   {event_type:"mouse_relative", event:{delta:[{x,y},…]}}   relative deltas
 *   {event_type:"mouse_wheel",    event:{delta:{x,y}}}       wheel axis
 *
 * ## Coordinates are 16-bit signed with zero at the CENTRE
 *
 * The bundle's own converter is
 *   `Ns(v, offset, size, min, max) = round((v-offset)/size*(max-min)+min)`
 * called as `Ns(px, 0, width, -32768, 32767)`, i.e.
 *
 *     device = round(px / width * 65535 - 32768)
 *
 * so 0 px -> -32768, width/2 -> ~0, width -> 32767. This is NOT the 0..32767
 * convention most absolute HID pointers use; sending 0..32767 clamps the top
 * half of the screen onto the pointer's far edge.
 *
 * ## Buttons
 *
 * The bundle's map is `[[0,"left"],[1,"middle"],[2,"right"],[3,"up"],[4,"down"]]`
 * — wheel steps are carried as buttons 3 (up) and 4 (down).
 */

/**
 * Button values as they appear on the wire.
 *
 * The firmware's own map is `[[0,"left"],[1,"middle"],[2,"right"],[3,"up"],[4,"down"]]`
 * and it sends `SS.get(e.button)` — the **string**. Its `checkPrimaryButton`
 * compares `event.button === "left"`, which is how we know the wire value is a
 * name and not the index: sending `button: 0` is accepted by the socket and
 * then ignored by the HID layer, so clicks silently do nothing while movement
 * (a different event) keeps working.
 *
 * `up`/`down` are the wheel steps.
 */
export const MOUSE_BUTTONS = Object.freeze({
  left: "left",
  middle: "middle",
  right: "right",
  wheelUp: "up",
  wheelDown: "down",
});

/** DOM button index -> wire name, for callers that think in indices. */
const INDEX_TO_NAME = Object.freeze(["left", "middle", "right", "wheelUp", "wheelDown"]);

/** The streamer's capture geometry; the snapshot is a raw 1920x1080 JPEG. */
export const DEFAULT_CAPTURE = Object.freeze({ width: 1920, height: 1080 });

const INT16_MIN = -32768;
const INT16_MAX = 32767;

const clamp = (value, min, max) => (value < min ? min : value > max ? max : value);

/**
 * Screen pixel -> device coordinate, replicating the firmware's own scaling.
 * `px === width` maps to 32767 and `px === width/2` to 0.
 */
export function toDeviceAxis(px, size) {
  if (!Number.isFinite(px) || !Number.isFinite(size) || size <= 0) {
    throw new RangeError(`cannot scale ${px} against size ${size}`);
  }
  // `+ 0` normalises the -0 that Math.round yields at the exact centre, so the
  // value is canonical in logs and strict comparisons alike.
  return clamp(Math.round((px / size) * 65535 - 32768), INT16_MIN, INT16_MAX) + 0;
}

/** Screen pixel pair -> `{x,y}` in the device's 16-bit signed space. */
export function toDeviceCoords(px, py, capture = DEFAULT_CAPTURE) {
  const { width, height } = capture;
  return { x: toDeviceAxis(px, width), y: toDeviceAxis(py, height) };
}

/** Parse "1920x1080" (also "1920X1080", "1920 1080"). */
export function parseCapture(spec) {
  if (!spec) return DEFAULT_CAPTURE;
  const match = String(spec).match(/^(\d+)\s*[xX,\s]\s*(\d+)$/);
  if (!match) throw new RangeError(`capture must look like 1920x1080, got "${spec}"`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!width || !height) throw new RangeError(`capture dimensions must be positive, got "${spec}"`);
  return { width, height };
}

export const moveEvent = (x, y) => ({
  event_type: "mouse_move",
  event: { to: { x, y } },
});

export const buttonEvent = (button, state) => ({
  event_type: "mouse_button",
  event: { button, state },
});

export const relativeEvent = (deltas) => ({
  event_type: "mouse_relative",
  event: { delta: deltas },
});

export const wheelEvent = (x, y) => ({
  event_type: "mouse_wheel",
  event: { delta: { x, y } },
});

/** Case-insensitive name -> wire value, so `wheelup`, `WheelUp` and `left` all work. */
const BUTTON_LOOKUP = new Map(
  Object.entries(MOUSE_BUTTONS).map(([name, wire]) => [name.toLowerCase(), wire]),
);

/**
 * Resolve a button name (or a DOM-style index) into the wire value the
 * firmware expects. An unknown name is a loud throw, never a silent drop: a
 * swallowed click in a menu is far more expensive than an error.
 */
export function resolveButton(name) {
  if (name === undefined || name === null) return MOUSE_BUTTONS.left;
  if (typeof name === "number") {
    // Accept the DOM indices too (0=left, 1=middle, 2=right, 3=up, 4=down) —
    // operators and the browser's own MouseEvent both speak this way.
    if (Number.isInteger(name) && name >= 0 && name < INDEX_TO_NAME.length) {
      return MOUSE_BUTTONS[INDEX_TO_NAME[name]];
    }
    throw new RangeError(`button index must be 0-4, got ${name}`);
  }
  const key = String(name).toLowerCase();
  if (!BUTTON_LOOKUP.has(key)) {
    throw new RangeError(`unknown button "${name}" (expected left|middle|right|wheelUp|wheelDown)`);
  }
  return BUTTON_LOOKUP.get(key);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Drive the mouse over an open HID socket. Every method is just a sequence of
 * the four wire events above, with the pauses a real pointing device would have
 * (a press and release in the same millisecond is a plausible click to macOS,
 * but the gap makes it reliable across guests).
 */
export class Mouse {
  constructor(socket, { capture = DEFAULT_CAPTURE, settleMs = 60 } = {}) {
    this.socket = socket;
    this.capture = capture;
    this.settleMs = settleMs;
  }

  /** Absolute move to a pixel in the captured frame. */
  async moveTo(px, py) {
    const { x, y } = toDeviceCoords(px, py, this.capture);
    this.socket.send(moveEvent(x, y));
    await sleep(this.settleMs);
    return { x, y };
  }

  /** Relative nudge — the fallback when the guest ignores absolute reports. */
  async moveBy(dx, dy) {
    this.socket.send(relativeEvent([{ x: dx, y: dy }]));
    await sleep(this.settleMs);
  }

  async down(button = "left") {
    this.socket.send(buttonEvent(resolveButton(button), true));
    await sleep(this.settleMs);
  }

  async up(button = "left") {
    this.socket.send(buttonEvent(resolveButton(button), false));
    await sleep(this.settleMs);
  }

  /** Move, press, release. `double` sends two full click cycles. */
  async click(px, py, { button = "left", double = false } = {}) {
    await this.moveTo(px, py);
    const clicks = double ? 2 : 1;
    for (let i = 0; i < clicks; i++) {
      await this.down(button);
      await this.up(button);
      if (i < clicks - 1) await sleep(70);
    }
    return toDeviceCoords(px, py, this.capture);
  }

  /** Press at one point, move, release at another. */
  async drag(fromX, fromY, toX, toY, { button = "left", steps = 8 } = {}) {
    await this.moveTo(fromX, fromY);
    await this.down(button);
    for (let i = 1; i <= steps; i++) {
      await this.moveTo(
        fromX + ((toX - fromX) * i) / steps,
        fromY + ((toY - fromY) * i) / steps,
      );
    }
    await this.up(button);
  }

  /**
   * Wheel steps. `steps > 0` scrolls up, `steps < 0` scrolls down — carried as
   * the firmware's wheel buttons (3 up / 4 down), each a press+release.
   */
  async scroll(steps, { axis = "vertical" } = {}) {
    const count = Math.abs(Math.round(steps));
    const button = steps > 0 ? "wheelUp" : "wheelDown";
    for (let i = 0; i < count; i++) {
      await this.down(button);
      await this.up(button);
      await sleep(30);
    }
    // Belt and braces: also emit the axis event the bundle defines, in case a
    // firmware build routes only that one to the guest.
    const amount = steps > 0 ? 1 : -1;
    this.socket.send(axis === "horizontal" ? wheelEvent(amount, 0) : wheelEvent(0, amount));
    await sleep(this.settleMs);
  }
}
