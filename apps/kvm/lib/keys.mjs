/**
 * Translate an xdotool-like key sequence into the W3C `KeyboardEvent.code`
 * names the GLKVM HID WebSocket expects.
 *
 * The device builds a USB HID report from the physical key code plus the
 * modifier state, so a shifted character MUST be expressed as an explicit
 * ShiftLeft chord — sending the character alone yields the unshifted key.
 * That is why `(` is `shift+9` here rather than a key in its own right, and
 * why `kvm-session.mjs type` (which goes through /api/hid/print) is the right
 * tool for literal text.
 *
 * Syntax: chords separated by whitespace, modifiers joined by `+`.
 *   "ctrl+alt+Delete"   "Return"   "Escape Down Down Return"   "super+l"
 */

const MODIFIERS = new Map([
  ["ctrl", "ControlLeft"],
  ["control", "ControlLeft"],
  ["alt", "AltLeft"],
  ["opt", "AltLeft"],
  ["option", "AltLeft"],
  ["shift", "ShiftLeft"],
  ["super", "MetaLeft"],
  ["cmd", "MetaLeft"],
  ["command", "MetaLeft"],
  ["meta", "MetaLeft"],
  ["win", "MetaLeft"],
]);

/** xdotool / X11 keysym names that differ from the W3C code name. */
const ALIASES = new Map([
  ["return", "Enter"],
  ["enter", "Enter"],
  ["esc", "Escape"],
  ["escape", "Escape"],
  ["tab", "Tab"],
  ["space", "Space"],
  ["backspace", "Backspace"],
  ["bs", "Backspace"],
  ["delete", "Delete"],
  ["del", "Delete"],
  ["insert", "Insert"],
  ["home", "Home"],
  ["end", "End"],
  ["prior", "PageUp"],
  ["pageup", "PageUp"],
  ["next", "PageDown"],
  ["pagedown", "PageDown"],
  ["up", "ArrowUp"],
  ["down", "ArrowDown"],
  ["left", "ArrowLeft"],
  ["right", "ArrowRight"],
  ["capslock", "CapsLock"],
  ["numlock", "NumLock"],
  ["printscreen", "PrintScreen"],
  ["minus", "Minus"],
  ["equal", "Equal"],
  ["plus", "Equal"],
  ["comma", "Comma"],
  ["period", "Period"],
  ["dot", "Period"],
  ["slash", "Slash"],
  ["backslash", "Backslash"],
  ["semicolon", "Semicolon"],
  ["apostrophe", "Quote"],
  ["quote", "Quote"],
  ["grave", "Backquote"],
  ["backquote", "Backquote"],
  ["bracketleft", "BracketLeft"],
  ["bracketright", "BracketRight"],
  // Bare modifier names are valid keys on their own — "kvm-session keys shift"
  // is the standard way to nudge a sleeping display without altering anything.
  ["shift", "ShiftLeft"],
  ["ctrl", "ControlLeft"],
  ["control", "ControlLeft"],
  ["alt", "AltLeft"],
  ["opt", "AltLeft"],
  ["option", "AltLeft"],
  ["super", "MetaLeft"],
  ["cmd", "MetaLeft"],
  ["command", "MetaLeft"],
  ["meta", "MetaLeft"],
  ["win", "MetaLeft"],
]);

/** Punctuation typed as a literal character, with the shift state it needs. */
const PUNCTUATION = new Map([
  ["-", ["Minus", false]], ["_", ["Minus", true]],
  ["=", ["Equal", false]], ["+", ["Equal", true]],
  ["[", ["BracketLeft", false]], ["{", ["BracketLeft", true]],
  ["]", ["BracketRight", false]], ["}", ["BracketRight", true]],
  ["\\", ["Backslash", false]], ["|", ["Backslash", true]],
  [";", ["Semicolon", false]], [":", ["Semicolon", true]],
  ["'", ["Quote", false]], ['"', ["Quote", true]],
  [",", ["Comma", false]], ["<", ["Comma", true]],
  [".", ["Period", false]], [">", ["Period", true]],
  ["/", ["Slash", false]], ["?", ["Slash", true]],
  ["`", ["Backquote", false]], ["~", ["Backquote", true]],
  ["1", ["Digit1", false]], ["!", ["Digit1", true]],
  ["2", ["Digit2", false]], ["@", ["Digit2", true]],
  ["3", ["Digit3", false]], ["#", ["Digit3", true]],
  ["4", ["Digit4", false]], ["$", ["Digit4", true]],
  ["5", ["Digit5", false]], ["%", ["Digit5", true]],
  ["6", ["Digit6", false]], ["^", ["Digit6", true]],
  ["7", ["Digit7", false]], ["&", ["Digit7", true]],
  ["8", ["Digit8", false]], ["*", ["Digit8", true]],
  ["9", ["Digit9", false]], ["(", ["Digit9", true]],
  ["0", ["Digit0", false]], [")", ["Digit0", true]],
]);

/**
 * Every key code the GLKVM firmware accepts, taken from the key enum in its own
 * web bundle. A token is only passed through as a raw code when it is in this
 * set: a permissive pattern would let a typo such as "Frobnicate" through as a
 * plausible-looking code, and the device would silently drop it — the worst
 * possible outcome in a boot menu.
 */
const CODES = new Set([
  ...Array.from({ length: 26 }, (_, i) => `Key${String.fromCharCode(65 + i)}`),
  ...Array.from({ length: 10 }, (_, i) => `Digit${i}`),
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  ...Array.from({ length: 10 }, (_, i) => `Numpad${i}`),
  "Minus", "Equal", "Backspace", "Tab", "BracketLeft", "BracketRight", "Backslash",
  "CapsLock", "Semicolon", "Quote", "Enter", "Comma", "Period", "Slash", "Backquote",
  "Space", "Escape", "Insert", "Delete", "Home", "End", "PageUp", "PageDown",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Power", "NumLock",
  "NumpadDivide", "NumpadMultiply", "NumpadSubtract", "NumpadAdd", "NumpadDecimal",
  "NumpadEnter", "ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight",
  "MetaLeft", "MetaRight", "AltLeft", "AltRight", "Win", "PrintScreen",
]);

/**
 * Resolve one key token to `{ code, shift }`.
 * Returns null when the token is not a key this device can express.
 */
export function resolveKey(token) {
  if (token.length === 1) {
    const ch = token;
    if (ch >= "a" && ch <= "z") return { code: `Key${ch.toUpperCase()}`, shift: false };
    if (ch >= "A" && ch <= "Z") return { code: `Key${ch}`, shift: true };
    if (PUNCTUATION.has(ch)) {
      const [code, shift] = PUNCTUATION.get(ch);
      return { code, shift };
    }
    if (ch === " ") return { code: "Space", shift: false };
  }

  const lower = token.toLowerCase();
  if (ALIASES.has(lower)) return { code: ALIASES.get(lower), shift: false };

  const fn = /^f([1-9]|1[0-2])$/.exec(lower);
  if (fn) return { code: `F${fn[1]}`, shift: false };

  const numpad = /^(?:kp_|numpad)([0-9])$/.exec(lower);
  if (numpad) return { code: `Numpad${numpad[1]}`, shift: false };

  // Already a W3C code name (KeyA, Digit4, ArrowUp, ShiftLeft, ...).
  if (CODES.has(token)) return { code: token, shift: false };
  return null;
}

/**
 * Parse a whole sequence into an ordered list of chords.
 * Each chord is `{ modifiers: string[], code: string }`, ready to be replayed
 * as modifier-down, key-down, key-up, modifier-up.
 *
 * Throws on an unrecognised token rather than silently dropping it — a
 * swallowed keystroke in a boot menu is far more expensive than a loud failure.
 */
export function parseSequence(sequence) {
  const chords = [];
  for (const chunk of String(sequence).trim().split(/\s+/).filter(Boolean)) {
    // Split on "+" but keep a literal trailing "+" (as in "shift+plus" vs "ctrl++").
    const parts = chunk.split("+");
    if (chunk.endsWith("+") && parts[parts.length - 1] === "") {
      parts.pop();
      parts[parts.length - 1] = `${parts[parts.length - 1]}+`;
    }

    const modifiers = [];
    let keyToken = null;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const asModifier = MODIFIERS.get(part.toLowerCase());
      if (asModifier && i < parts.length - 1) {
        if (!modifiers.includes(asModifier)) modifiers.push(asModifier);
      } else {
        keyToken = part;
      }
    }

    if (keyToken === null) throw new Error(`key sequence chunk "${chunk}" has no key`);
    const resolved = resolveKey(keyToken);
    if (!resolved) throw new Error(`unknown key "${keyToken}" in sequence chunk "${chunk}"`);

    if (resolved.shift && !modifiers.includes("ShiftLeft")) modifiers.push("ShiftLeft");
    chords.push({ modifiers, code: resolved.code });
  }
  if (!chords.length) throw new Error("empty key sequence");
  return chords;
}

/** Expand chords into the exact ordered key events to put on the HID socket. */
export function chordToEvents(chord) {
  const events = [];
  for (const modifier of chord.modifiers) events.push({ key: modifier, state: true });
  events.push({ key: chord.code, state: true });
  events.push({ key: chord.code, state: false });
  for (const modifier of [...chord.modifiers].reverse()) events.push({ key: modifier, state: false });
  return events;
}
