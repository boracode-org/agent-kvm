# agent-kvm MCP tools reference

agent-kvm is an MCP server that lets an AI agent see and drive a computer through a KVM.
A KVM is a small hardware device that captures the target computer's screen over HDMI
and sends keyboard and mouse input to it over USB. The tested device is the
GL.iNet Comet (GL-RM1). The server is `apps/kvm/kvm-mcp.mjs`.

## The two kinds of tools

**Read tools** are always registered. They capture the screen and read text from it.
They never touch the target computer.

**Input tools** send real keyboard and mouse events to the target computer. They are
registered only when the server runs with `--allow-hid` and a physical input window
(`--window-ends`, a future UTC timestamp). HID means Human Interface Device: the USB
keyboard and mouse channel the KVM uses to type and click on the target. Input is
refused after the window expires with `the server physical window expired`.

**The one rule for input tools:** the agent must first observe the screen with a read
tool and get a `frameReceipt`. A frame receipt is a one-time token bound to the exact
JPEG the agent last saw. Every input tool consumes a receipt and re-captures the frame
just before it acts. If the screen changed since the observation, the input is refused
with `get a fresh HDMI observation first` or `stale HDMI frame`.

Errors come back as JSON text content of the form `{"error": "..."}` with the MCP
`isError` flag set. Known secret strings are replaced with `<REDACTED>` before an
error is returned.

## Tool summary

| Tool | Kind | Purpose | Present |
|---|---|---|---|
| `kvm_observe` | read | Capture the screen, get a receipt | always |
| `kvm_ocr` | read | Read screen text, whole frame or a region | always |
| `kvm_watch_screen` | read | Stream a notification each time the screen changes | always |
| `kvm_wait_for_text` | read | Poll OCR until text appears or disappears | always |
| `kvm_click_text` | input | Find visible text with OCR and click it | `--allow-hid` |
| `kvm_search_captures` | read | Search past OCR reads (local history) | `--capture-memory` |
| `kvm_recent_captures` | read | List recent OCR reads (local history) | `--capture-memory` |
| `kvm_run` | input | Run a verified multi-step click/type/dismiss workflow | `--allow-hid` |
| `kvm_click` | input | Send one guarded click at pixel coordinates | `--allow-hid` |
| `kvm_press_keys` | input | Press one keyboard shortcut | `--allow-hid` |
| `kvm_scroll` | input | Scroll the mouse wheel | `--allow-hid` |
| `kvm_type` | input | Type public text into the focused field | `--allow-hid` |
| `kvm_type_secret` | input | Type a stored secret named by reference | `--allow-hid` |
| `kvm_runtime` | read | Report the configured physical trial arms | `--allow-hid` plus trial flags |

## kvm_observe

Capture the current HDMI frame. This is the first call in any sequence and the source
of every frame receipt. A smaller optional preview image is for planning; action
coordinates always use the full frame.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `include_image` | boolean | no | image omitted | attaches the frame as image content |
| `preview_width` | integer | no | full size | 320 to 1280; used only with `include_image` and only when smaller than the frame width |

Returns:

- `sha256` (string): hash of the JPEG frame.
- `width`, `height` (integers): full frame size in pixels, read from the JPEG itself.
- `timing` (object): `connectMs`, `captureMs`.
- `preview` (object, only when a preview was made): `width`, `height`, `bytes`,
  `sourceBytes`.
- `frameReceipt` (string, only in input mode): a receipt for this frame.
- Image content (only with `include_image`): the JPEG, base64 encoded.

Refuses: a frame without valid capture dimensions (`JPEG HDMI frame has no valid
capture dimensions`), a preview width that did not match the request
(`preview width did not match the request`).

```json
{"include_image": true, "preview_width": 960}
```

## kvm_ocr

Read the text on the screen with optical character recognition (OCR: reading text out
of the image). Returns each OCR line with its bounding box in full-frame pixels.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `region` | number[4] | no | whole frame | normalized 0..1 `[left, top, right, bottom]`, left < right and top < bottom |
| `include_full` | boolean | no | omitted | only with `region`; adds the full-frame read under `full` |

Returns:

- `sha256` (string): hash of the original full JPEG, not the crop.
- `width`, `height` (integers): full frame size.
- `lines` (array): each line has `text`, `confidence`, and `bbox` (`x`, `y`, `w`, `h`
  in pixels of the full raster, top-left origin, even when a region was read).
- `ms` (number): OCR time reported by the engine.
- `crop` (object, only with `region`): the pixel crop `{x, y, w, h}`.
- `full` (object, only with `include_full`): the same shape for the whole frame.
- `frameReceipt` (string, only in input mode).
- `timing` (object): `connectMs`, `captureMs`, `ocrWallMs`, `visionMs`.

Refuses: unordered region edges (`expected ordered OCR region edges`), a region
outside 0..1 or with equal edges (`expected a contained normalized OCR region [left,
top, right, bottom]`), `include_full` without a region (`include_full requires an OCR
region`), and an OCR result that does not match the capture
(`OCR frame did not match the source capture`).

```json
{"region": [0.0, 0.9, 1.0, 1.0]}
```

## kvm_watch_screen

Stream a notification over the open MCP connection (server-sent events) each time the
screen changes, for as long as the call runs. Use it to react to boots, dialogs and
installers without polling. The notification is a logging message with logger `kvm`
and data `{event: "frame", sha256, changes, at}`. While a secret is being typed, and
for two seconds after, notifications go silent so no per-keystroke change is revealed.
This tool is not queued behind other calls; it only reads frames.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `duration_ms` | integer | no | 30000 | 100 to 300000 |
| `interval_ms` | integer | no | 250 | 50 to 5000 |

Returns:

- `watched` (boolean): true.
- `changes` (integer): how many times the frame changed after the first capture.
- `durationMs` (integer): actual watch time.
- `frameReceipt` (string, only in input mode): receipt for the final frame seen.

```json
{"duration_ms": 60000, "interval_ms": 500}
```

## kvm_wait_for_text

Poll OCR until the text is visible, or has disappeared with `absent`. Use it after
boot, install or login steps.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `text` | string | yes | none | 1 to 120 characters |
| `match` | string | no | `contains` | `contains` or `exact` |
| `occurrence` | integer | no | first match | 1 to 50 |
| `region` | number[4] | no | whole frame | normalized 0..1 box |
| `absent` | boolean | no | false | wait for the text to vanish instead |
| `timeout_ms` | integer | no | 10000 | 0 to 60000 |
| `interval_ms` | integer | no | 500 | 200 to 5000 |

Matching ignores case, collapses whitespace and, for `contains`, also ignores removed
spaces between words. Returns:

- `found` (boolean): whether the wait succeeded.
- `timedOut` (boolean, only when not found).
- `polls` (integer): OCR reads performed.
- `elapsedMs` (integer).
- `matches` (integer): how many lines matched on the last poll.
- `frameReceipt` (string, only in input mode): receipt for the last frame read.

```json
{"text": "Login succeeded", "timeout_ms": 20000}
```

## kvm_click_text

Click visible on-screen text found by OCR on the target. No coordinates needed. The
tool polls for the text, moves the pointer aside and looks once more if the text is
hidden, rechecks the target position on a fresh capture just before pressing, and can
wait for an expected result.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `text` | string | yes | none | 1 to 120 characters |
| `match` | string | no | `contains` | `contains` or `exact` |
| `occurrence` | integer | no | first match | 1 to 50 |
| `region` | number[4] | no | whole frame | normalized 0..1 box |
| `button` | string | no | `left` | `left`, `right` or `middle` |
| `clicks` | integer | no | 1 | 1 to 5 |
| `expect_text` | string | no | omitted | 1 to 120 characters; text that should appear afterwards |
| `timeout_ms` | integer | no | 3000 | 0 to 30000; wait for `expect_text` |
| `find_timeout_ms` | integer | no | 1500 | 0 to 10000; wait for the target text |

Returns:

- `clicked` (boolean): true.
- `target` (object): `text` (the OCR line), `x`, `y` (click point, full-frame pixels),
  `occurrence`.
- `verified` (boolean, only with `expect_text`): whether the expected text appeared.
- `changed` (boolean): whether the frame changed after the click.
- `frameReceipt` (string): receipt for the post-click frame.

Refuses:

- Text not on screen, with a list of what is visible:
  `text "Settings" not found on screen; visible lines: "Wi-Fi", "Bluetooth"`.
- Ambiguous text: `ambiguous: 2 matches for "OK": #1 "OK" at (512,300); #2 "OK" at
  (900,700); pass occurrence`.
- A bad occurrence: `occurrence 3 requested but only 2 matched`.
- The target moving before input: `target moved before input`.
- The target vanishing while other text also changed:
  `target disappeared and the screen text changed before input`.

```json
{"text": "Shut Down", "expect_text": "Are you sure"}
```

## kvm_search_captures

Search text that earlier full-frame `kvm_ocr` reads saw on this screen, newest first.
This is opt-in local history (a private file the operator enables with
`--capture-memory`), not live state. Observe again before acting on a hit.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `query` | string | yes | none | 1 to 200 characters, case-insensitive |
| `limit` | integer | no | 10 | 1 to 100 |

Returns `captures`, an array newest first. Each entry has `at` (timestamp),
`sha256`, `width`, `height`, `text` (the whole frame's text, lines joined by
newlines) and `snippet` (the matching line, up to 200 characters).

Refuses: `query must be 1–200 characters`, `limit must be an integer from 1 to 100`.

```json
{"query": "grub", "limit": 5}
```

## kvm_recent_captures

List the most recent distinct full-frame OCR captures from this device, newest first.
Read-only history from the same opt-in local file.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `limit` | integer | no | 10 | 1 to 100 |

Returns `captures`, an array. Each entry has `at`, `sha256`, `width`, `height`,
`text`.

```json
{"limit": 20}
```

## kvm_run

Run a verified workflow of 1 to 10 steps on the target. Click steps find their target
text by OCR and recheck a fresh capture just before pressing. Type steps require the
previous click to have verified the focused field. Dismiss steps press Escape when
exactly one matching menu label is on screen. The workflow stops at the first failed
check and reports what it verified so far.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `steps` | array | yes | none | 1 to 10 steps |
| `windowEnds` | string | no | server window | 20 characters, future UTC `YYYY-MM-DDTHH:MM:SSZ` |

Each step object (all fields optional unless listed):

| Field | Type | Rules |
|---|---|---|
| `action` | string | `click`, `type` or `dismiss` |
| `anchor` | string | 1 to 256 characters; a label that must be visible before the step |
| `target` | string | 1 to 256 characters; the label to click, type into or dismiss |
| `expect` | string | 1 to 256 characters; the result label that must appear after |
| `anchor`, `target`, `expect` | combined | must be distinct (`expected distinct anchor, target and verified public result labels`) |
| `text` | string | `type` only; 1 to 256 printable ASCII characters |
| `retain` | string | optional label that must stay visible before and after |
| `afterAnchor` | string | optional post-action anchor, distinct from `expect` |
| `region` | number[4] | optional normalized search box for the target |
| `resultRegion` | number[4] | optional normalized box where `expect` must appear |
| `clickPoint` | number[2] | optional normalized point inside an explicit `region`, click steps only |

A `type` step must directly follow a `click` step whose `expect` equals the type
step's `target`; otherwise it is refused with `typing requires a verified focus click`.

Returns a report:

- `passed` (boolean).
- `steps` (array): one receipt per completed step: `step` (number), `action`,
  `before` and `after` (frame hashes), `resultCaptures`, `resultOcrSkips` (physical
  only), `clickFrames` (`beforeMove`, `beforePress`) for clicks, `dismissFrames`
  (`beforeKey`) for dismissals, and timings `observeMs`, `dispatchMs`, `resultMs`,
  `verifiedMs`. When trial arms are configured, steps can also carry `reusedBefore`
  and `reusedClickGuardOcr` booleans.
- `connectMs`, `workflowMs` (integers).
- `ocrCalls`, `ocrReuses` (only when trial arms are configured).
- On failure: `error`, `currentStep`, and `phase` (`connection`, `precondition`,
  `dispatch` or `verification`).

Common refusals: `expected 1–10 visual steps`, `expected one visible profile anchor`,
`expected result was already visible`, `expected visible result was absent or
ambiguous`, `screen frame did not change after input`, `screen raster changed before
input`, `visual target coordinates changed before input`, and
`invalid visual step N: ...` for a malformed step.

```json
{"steps": [
  {"action": "click", "anchor": "System Settings", "target": "Network",
   "expect": "Wi-Fi", "region": [0.0, 0.0, 0.3, 1.0]},
  {"action": "click", "anchor": "Wi-Fi", "target": "Other",
   "expect": "Network Name"},
  {"action": "type", "anchor": "Network Name", "target": "Network Name",
   "expect": "Network Name", "text": "office-laser"}
]}
```

Note the third step: its `target` must equal the previous click's `expect`, and its
`text` must be plain printable ASCII.

## kvm_click

Send one guarded click at pixel coordinates. The tool verifies the observed frame is
still current before it moves the pointer, and again before it presses.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `receipt` | string (UUID) | yes | none | from a fresh observe |
| `x` | integer | yes | none | 0 or more, inside the frame |
| `y` | integer | yes | none | 0 or more, inside the frame |
| `button` | string | no | `left` | `left`, `right` or `middle` |
| `clicks` | integer | no | 1 | 1 to 5 |

Returns `{sent: true}`.

Refuses: an expired, used, foreign or stale receipt (`get a fresh HDMI observation
first`), a frame that changed (`stale HDMI frame`), coordinates outside the capture
(`click lies outside the HDMI frame`), a bad button (`click button must be left,
right or middle`) and a bad count (`clicks must be an integer from 1 to 5`).

```json
{"receipt": "1b2f6a58-3d21-4a55-9f0c-8e3d51a72b40", "x": 1147, "y": 538}
```

## kvm_press_keys

Press one keyboard shortcut: 1 to 6 key codes pressed together, for a frame the
caller observed. Keys release in reverse order even if the call is cancelled. Key
names are W3C `KeyboardEvent.code` names (see Key names below).

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `receipt` | string (UUID) | yes | none | from a fresh observe |
| `keys` | string array | yes | none | 1 to 6 names, each 1 to 32 characters, no duplicates |
| `holdMs` | integer | no | 50 | 0 to 1000 |
| `any_frame` | boolean | no | false | allowed only for a lone `Escape` |

With `any_frame` the frame-identity check is skipped. That is allowed only for a lone
Escape, because Escape cannot commit anything and some menus animate so their frame
never settles. Modifiers and all other chords always verify.

Returns `{sent: true}`.

Refuses: a bad receipt (`get a fresh HDMI observation first`), a stale frame
(`stale HDMI frame`), a wrong count (`shortcut needs 1–6 keys`), a bad hold
(`hold must be an integer from 0 to 1000 ms`), an unusable key name
(`unknown key "Foo"; use a KeyboardEvent.code name`), a repeated key
(`duplicate key in shortcut`) and `any_frame` misuse
(`any_frame is allowed only for a lone Escape`).

```json
{"receipt": "1b2f6a58-3d21-4a55-9f0c-8e3d51a72b40", "keys": ["ControlLeft", "AltLeft", "Delete"]}
```

## kvm_scroll

Scroll the mouse wheel vertically, for a frame the caller observed. Negative
`deltaY` scrolls up on most hosts.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `receipt` | string (UUID) | yes | none | from a fresh observe |
| `deltaY` | integer | yes | none | -127 to 127, must be non-zero |

Returns `{sent: true}`.

Refuses: a bad receipt (`get a fresh HDMI observation first`), a stale frame
(`stale HDMI frame`) and a bad delta (`wheel delta must be a non-zero integer within
±127`).

```json
{"receipt": "1b2f6a58-3d21-4a55-9f0c-8e3d51a72b40", "deltaY": -3}
```

## kvm_type

Send public text into the focused field of the target, for a frame the caller
observed. The frame is re-verified immediately before typing.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `receipt` | string (UUID) | yes | none | from a fresh observe |
| `text` | string | yes | none | 1 to 256 printable ASCII characters |

Returns `{sent: true}`.

Refuses: a bad receipt (`get a fresh HDMI observation first`), a stale frame
(`stale HDMI frame`) and non-printable or over-long text
(`expected 1–256 printable ASCII characters of public text`).

```json
{"receipt": "1b2f6a58-3d21-4a55-9f0c-8e3d51a72b40", "text": "office-laser"}
```

## kvm_type_secret

Type a stored secret, named by reference, into the focused field. The value is read
on the server from a private secret store and is never returned, logged or placed in
an error message; only the reference name appears in the result. A one-time code
secret (a file holding `totp:<base32 seed>` or an `otpauth://totp/...` URI) is
computed at the moment of typing; only SHA-1, 6 digits and a 30 second period are
supported.

Before typing, the tool reads the screen again and requires:

1. The new capture must be the exact frame the receipt names. Otherwise:
   `refused: the screen changed since the observation, observe again`.
2. At least one word from the secret's `requireText` policy must be visible (for
   example a login prompt's "Password"). Otherwise:
   `refused: none of the words required for <ref> is visible on the screen`.

Each use is appended to a private audit log (when, which reference, which session).
Screen-change notifications go silent during typing and for two seconds after.

| Parameter | Type | Required | Default | Limits |
|---|---|---|---|---|
| `receipt` | string (UUID) | yes | none | from a fresh observe |
| `ref` | string | yes | none | 1 to 64 characters, letters, digits, dot, dash, underscore; must start alphanumeric |

Policy errors (a secret with no policy file cannot be typed anywhere):
`secret <ref> has no policy: it is not allowed to be typed anywhere`,
`policy for <ref> must be mode 0600`, `policy for <ref> is not valid JSON`,
`policy for <ref> needs a non-empty requireText list`. Store errors:
`secret reference not found: <ref>`, `secret file <ref> must be mode 0600`,
`secret store directory must be mode 0700`, `secret <ref> must be 1-256 printable
ASCII characters`.

Returns `{sent: true, ref}`.

```json
{"receipt": "1b2f6a58-3d21-4a55-9f0c-8e3d51a72b40", "ref": "target-login"}
```

## kvm_runtime

Read the configured physical trial arms. This tool exists only when the server runs
in input mode with at least one measurement trial flag (`--result-capture`,
`--physical-ocr`, `--dismiss-observation`, `--click-guard-ocr` or
`--click-observation`). No parameters. Returns only the arms that are set, under the
names `resultCapture`, `physicalOcr`, `dismissObservation`, `clickGuardOcr`,
`clickObservation`.

```json
{}
```

## Browser-only tools

When the server is launched with `--chrome` and `--document`, five more tools are
registered: `computer_observe`, `computer_click`, `computer_type`,
`computer_read_text`, `computer_run`, plus `computer_run_visual`. These drive a
browser page the server owns. They never touch the KVM, the HDMI capture or the
physical target, and they need no receipts. They act on accessibility marks in the
owned page (an observation id plus a mark name), with optional click confirmation,
and `computer_run` verifies each step's expected text and stops at the first failure.

## Key names

`kvm_press_keys` takes W3C `KeyboardEvent.code` names, the physical key names a
browser would report. The full accepted set, from `apps/kvm/lib/keys.mjs`:

- Letters and digits: `KeyA` to `KeyZ`, `Digit0` to `Digit9`.
- Function keys: `F1` to `F12`.
- Numpad: `Numpad0` to `Numpad9`, `NumpadDivide`, `NumpadMultiply`, `NumpadSubtract`,
  `NumpadAdd`, `NumpadDecimal`, `NumpadEnter`.
- Named keys: `Enter`, `Escape`, `Tab`, `Space`, `Backspace`, `Delete`, `Insert`,
  `Home`, `End`, `PageUp`, `PageDown`, `ArrowUp`, `ArrowDown`, `ArrowLeft`,
  `ArrowRight`, `CapsLock`, `NumLock`, `PrintScreen`, `Power`, `Minus`, `Equal`,
  `Comma`, `Period`, `Slash`, `Backquote`, `Backslash`, `BracketLeft`,
  `BracketRight`, `Semicolon`, `Quote`.
- Modifiers: `ShiftLeft`, `ShiftRight`, `ControlLeft`, `ControlRight`, `AltLeft`,
  `AltRight`, `MetaLeft`, `MetaRight`, `Win`.

Lowercase aliases are also accepted and mapped: `return` or `enter` to `Enter`,
`esc` to `Escape`, `pageup`/`pagedown`, `up`/`down`/`left`/`right` to the arrow
codes, single letters `a` to `z` to `KeyA` to `KeyZ`, and a single space to `Space`.

A token that would need Shift, such as an uppercase letter or punctuation like `!`
or `(`, is refused with `unknown key "!"; use a KeyboardEvent.code name`. To type a
shifted character as part of text, use `kvm_type`, not a chord. To send a shifted
keystroke, list `ShiftLeft` in the `keys` array yourself.

## Coordinates

Two coordinate systems are used, and the tool descriptions state which one applies:

- **Pixels of the full captured frame.** Click coordinates (`kvm_click`, and the
  `x`, `y` in `kvm_click_text` results) and OCR line `bbox` values are pixels with a
  top-left origin. The frame size comes from the JPEG itself; on the tested KVM
  (GL.iNet Comet, GL-RM1) it is 1920x1080, as recorded in the preflight of the
  stored qualification fixture. `kvm_click` refuses coordinates outside the frame.
- **Normalized regions.** OCR `region`, workflow `region`, `resultRegion` and
  `clickPoint` are fractions 0..1 in `[left, top, right, bottom]` (and `[x, y]` for
  `clickPoint`). The zod schemas in `kvm-mcp.mjs` enforce the 0..1 range and
  ordering, and `lib/ocr-crop.mjs` converts a region to a pixel crop.

## Receipts

Frame receipts come from `apps/kvm/lib/frame-receipts.mjs`.

- **Issued** with every successful read: `kvm_observe`, `kvm_ocr`,
  `kvm_watch_screen` (final frame), `kvm_wait_for_text` (last polled frame) and
  `kvm_click_text` (post-click frame). In read-only mode no receipts exist and the
  field is absent.
- **Lifetime: 30 seconds** from issue. An expired receipt is refused.
- **One valid receipt at a time.** A new observation replaces the previous receipt,
  so an older observation's receipt stops working immediately.
- **Single use.** Consuming a receipt deletes it. The same receipt cannot send two
  inputs; the second attempt gets `get a fresh HDMI observation first`.
- **Session bound.** A receipt works only in the MCP session that observed the
  frame. Another session's receipt is refused with the same message.
- **Consumed by** `kvm_click`, `kvm_press_keys`, `kvm_scroll`, `kvm_type` and
  `kvm_type_secret`.
- **Voided early.** `kvm_click_text` and `kvm_run` invalidate all outstanding
  receipts right before they dispatch input, so a receipt from before those calls
  cannot be reused.
- Even with a valid receipt, the input layer re-captures the frame and refuses with
  `stale HDMI frame` if the screen changed between the observation and the input.

## Worked example

An agent logs into a device console and confirms it worked. Six calls.

**1. See the screen.**

```json
{"include_image": false}
```

Reply:

```json
{"sha256": "9f1c44d0e6a24b3c8d5f07a1b2e9c6d4f8a3b5c7d9e1f2a4b6c8d0e2f4a6b8c0",
 "width": 1920, "height": 1080,
 "timing": {"connectMs": 4, "captureMs": 126},
 "frameReceipt": "1b2f6a58-3d21-4a55-9f0c-8e3d51a72b40"}
```

**2. Click the login button by its text and wait for the form.**

```json
{"text": "Log In", "expect_text": "Password", "timeout_ms": 8000}
```

Reply:

```json
{"clicked": true,
 "target": {"text": "Log In", "x": 1147, "y": 538, "occurrence": 1},
 "verified": true, "changed": true,
 "frameReceipt": "0d81c3a7-5b64-4f92-a1e7-2c9d84b6f531"}
```

**3. Type the username into the focused field.**

```json
{"receipt": "0d81c3a7-5b64-4f92-a1e7-2c9d84b6f531", "text": "admin"}
```

Reply: `{"sent": true}`

**4. Press Tab, then type the password by reference (the secret store holds the
value; the "Password" prompt on screen satisfies the policy).** Two calls, each
with a fresh receipt from a new observe, because a receipt is single use:

```json
{"receipt": "3f7a9c21-8e45-4d0b-b6a9-7e1c52d3f804", "keys": ["Tab"]}
```

Reply: `{"sent": true}`

```json
{"receipt": "a52e1f0b-9c38-47ad-8e62-4b0d96c7a135", "ref": "target-login"}
```

Reply: `{"sent": true, "ref": "target-login"}`

**5. Press Enter to submit, after observing again.**

```json
{"receipt": "c9d4b283-1f57-4e0a-93b8-6a2e51d0c749", "keys": ["Return"]}
```

Reply: `{"sent": true}`

**6. Confirm the result.**

```json
{"text": "Dashboard", "timeout_ms": 15000}
```

Reply:

```json
{"found": true, "polls": 3, "elapsedMs": 1042, "matches": 1,
 "frameReceipt": "6e0b4d97-2a83-4c15-9f7e-8d3b06a9c241"}
```

A cleaner alternative for steps 1 and 2 is `kvm_run`, which verifies each step and
returns per-step timings in one call.

## Measured timings

All numbers below were measured, not estimated. The first table is from
`apps/kvm/AGENTS.md`, section "Measured latencies", measured 2026-09-05 from a Mac
client against the live GL-RM1 KVM on the network. Warm figures are the floor of
repeated runs, not a first-run pair. Totals include Node startup of the CLI client.

| Operation | Network / compute | Total wall |
|---|---|---|
| Cold login (certificate pin plus info) | 220 ms login | 0.51 to 0.57 s |
| Screenshot, session reused | 101 to 207 ms (typically about 120 ms) | 0.45 s |
| Sustained 0.5 s watch loop | 101 to 124 ms per frame | keeps up with 0.5 s |
| Type 8 characters | 125 ms | not recorded |
| One key chord | one round trip | about 0.4 s |
| OCR, Vision accurate, 1920x1080 | 693 to 1088 ms | 1.0 to 1.4 s |
| OCR, Vision fast | about 211 ms | 0.25 s, accuracy unusable |
| OCR, tesseract | about 880 ms CPU | about 1.9 s |
| Vision-language model question (35B model on the controlled computer) | not recorded | 25 to 27 s |

The second measurement is the stored qualification fixture
(`apps/kvm/tests/fixtures/kvm-heldout-dialog6-a-01.json`), a recorded 2026-11-22 run
of `kvm_run` on the tested KVM at 1920x1080 with two verified click steps and the
resident OCR worker enabled:

| Measurement | Value |
|---|---|
| Click step 1: observe / dispatch / result | 226 / 437 / 313 ms |
| Click step 1, verified end to end | 976 ms |
| Click step 2: observe / dispatch / result | 171 / 411 / 326 ms |
| Click step 2, verified end to end | 908 ms |
| Whole two-step workflow, measured at the MCP client | 1932 ms |
