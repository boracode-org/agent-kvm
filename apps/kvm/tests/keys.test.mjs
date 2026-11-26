/**
 * Key-sequence parsing tests.
 *
 * The shift cases are the important ones. The KVM builds a USB HID report from
 * the physical key plus the modifier state, so a shifted character that is sent
 * without an explicit ShiftLeft arrives unshifted: "(hd0,gpt5)/" becomes
 * "9hd0,gpt50/" and GRUB answers "invalid file name". These tests lock that in.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { chordToEvents, parseSequence, resolveKey } from "../lib/keys.mjs";

test("letters map to physical key codes, uppercase implies shift", () => {
  assert.deepEqual(resolveKey("a"), { code: "KeyA", shift: false });
  assert.deepEqual(resolveKey("Z"), { code: "KeyZ", shift: true });
});

test("shifted punctuation resolves to its unshifted physical key plus shift", () => {
  assert.deepEqual(resolveKey("("), { code: "Digit9", shift: true });
  assert.deepEqual(resolveKey("9"), { code: "Digit9", shift: false });
  assert.deepEqual(resolveKey("?"), { code: "Slash", shift: true });
  assert.deepEqual(resolveKey("/"), { code: "Slash", shift: false });
});

test("xdotool keysym names are accepted", () => {
  assert.equal(resolveKey("Return").code, "Enter");
  assert.equal(resolveKey("Escape").code, "Escape");
  assert.equal(resolveKey("Prior").code, "PageUp");
  assert.equal(resolveKey("Down").code, "ArrowDown");
  assert.equal(resolveKey("F10").code, "F10");
});

test("bare modifier names are usable as keys (waking a sleeping display)", () => {
  assert.equal(resolveKey("shift").code, "ShiftLeft");
  assert.equal(resolveKey("ctrl").code, "ControlLeft");
});

test("chords split modifiers from the key", () => {
  assert.deepEqual(parseSequence("ctrl+alt+Delete"), [
    { modifiers: ["ControlLeft", "AltLeft"], code: "Delete" },
  ]);
});

test("a shifted character adds ShiftLeft to the chord automatically", () => {
  assert.deepEqual(parseSequence("("), [{ modifiers: ["ShiftLeft"], code: "Digit9" }]);
});

test("an explicit shift modifier is not duplicated", () => {
  assert.deepEqual(parseSequence("shift+("), [{ modifiers: ["ShiftLeft"], code: "Digit9" }]);
});

test("whitespace separates independent chords", () => {
  const chords = parseSequence("Escape Down Down Return");
  assert.equal(chords.length, 4);
  assert.deepEqual(chords.map((c) => c.code), ["Escape", "ArrowDown", "ArrowDown", "Enter"]);
});

test("events are emitted as modifier-down, key-down, key-up, modifier-up", () => {
  const [chord] = parseSequence("ctrl+c");
  assert.deepEqual(chordToEvents(chord), [
    { key: "ControlLeft", state: true },
    { key: "KeyC", state: true },
    { key: "KeyC", state: false },
    { key: "ControlLeft", state: false },
  ]);
});

test("modifiers are released in reverse order", () => {
  const [chord] = parseSequence("ctrl+alt+Delete");
  const events = chordToEvents(chord);
  assert.deepEqual(events.at(-2), { key: "AltLeft", state: false });
  assert.deepEqual(events.at(-1), { key: "ControlLeft", state: false });
});

test("an unknown key is a loud failure, never a silently dropped keystroke", () => {
  assert.throws(() => parseSequence("Frobnicate"), /unknown key/);
  assert.throws(() => parseSequence(""), /empty key sequence/);
});
