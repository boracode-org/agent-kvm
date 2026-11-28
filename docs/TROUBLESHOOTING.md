# Troubleshooting agent-kvm

agent-kvm lets an AI agent see and drive a computer through a KVM (a keyboard, video, mouse device: it captures the
target's HDMI video and feeds the target a USB keyboard and mouse). This page lists failures whose cause is stated in
the code or the guides. Each entry gives the symptom, the cause, the fix, and the file the behaviour is checked in.

Terms: OCR means reading text out of the captured frame. MCP is the protocol between the agent and the server in
`apps/kvm/kvm-mcp.mjs`. HID is the USB keyboard and mouse channel. The tested KVM is a GL.iNet Comet (GL-RM1).

## Where to look first

1. Run the host checks with no KVM attached: `npm install`, `make -C apps/kvm`, `npm test`. The unit tests use fake
   devices and need no KVM (docs/guide/SETUP.md). If these fail, the problem is on the server host.
2. Check the device path: `node apps/kvm/kvm-session.mjs info` (this also pins the KVM's TLS certificate), then
   `node apps/kvm/kvm-session.mjs screenshot screen.jpg` and open the file. Certificate messages: see "Connecting to
   the KVM". HTTP 503: see "Frames and OCR".
3. Check the MCP path: the server prints `KVM MCP listening on port <port>` when it starts, every request needs an
   `Authorization: Bearer <token>` header, and `npm run smoke` runs one observe and one OCR call with input disabled
   (docs/guide/SETUP.md).

## Setup and build

### `make -C apps/kvm` fails, or `bin/kvm-ocr` is missing
Symptom: the build step fails, or the server cannot start because the OCR helper is absent.
Cause: the helper is compiled from `apps/kvm/kvm-ocr.swift` with Apple's Vision framework. It is machine-specific and
not committed. OCR needs macOS; a Linux or Windows host cannot run the server today.
Fix: build on a Mac with the command line tools installed: `make -C apps/kvm`. No network access is needed.
Checked in: `apps/kvm/Makefile`, `docs/guide/SETUP.md`.

### Tests fail when you run `node --test apps/kvm/tests/*.test.mjs` directly
Symptom: tests that stub modules fail outside `npm test`.
Cause: those tests use Node's module mocking, which needs the `--experimental-test-module-mocks` flag, and the MCP
tests need `KVM_MCP_TEST_DEPENDENCIES` so the SDK and Zod resolve. The `npm test` script sets both.
Fix: run `npm test`.
Checked in: `package.json`, `apps/kvm/tests/kvm-mcp-click-guard-ocr.test.mjs`.

### OCR tests are reported as skipped
Symptom: `kvm-mcp-ocr`, `ocr-crop` or `ocr-stdio` tests skip instead of running.
Cause: `kvm-mcp-ocr.test.mjs` skips unless `KVM_MCP_TEST_DEPENDENCIES` is set and its private fixture frame exists;
`ocr-crop.test.mjs` skips when its fixture JPEGs are absent; `ocr-stdio.test.mjs` needs `KVM_OCR_QUALIFY_IMAGE`
pointing at an owned image.
Fix: build the OCR helper and provide the fixtures, or accept the skips. A skip is not a failure.
Checked in: `apps/kvm/tests/kvm-mcp-ocr.test.mjs`, `apps/kvm/tests/ocr-crop.test.mjs`, `apps/kvm/tests/ocr-stdio.test.mjs`.

### `invalid MCP launch configuration` at startup
Symptom: the server exits with `kvm-mcp: invalid MCP launch configuration`.
Cause: `--dependencies`, `--ocr` and `--output` must be absolute paths; the port must be a whole number from 0 to
65535; the token must be 32 to 256 characters of letters, digits, underscore or dash; `--chrome` requires `--document`
and the reverse.
Fix: pass absolute paths, a token file whose contents match that shape, and both browser flags or neither.
Checked in: `apps/kvm/kvm-mcp.mjs`.

### MCP token-file errors at startup
Symptom: `provide an absolute MCP token-file reference`, or `the MCP token needs a private operator-owned regular file`.
Cause: the first means `--token-file` was missing or relative. The second means the file exists but fails the
private-file check: it must be a regular file, owned by the user running the server, with no group or other permission
bits, at most 257 bytes, and not a symlink (`O_NOFOLLOW`).
Fix: pass the absolute path of a 0600 file you own, holding 32 or more random letters and digits (docs/guide/SETUP.md,
step 5).
Checked in: `apps/kvm/kvm-mcp.mjs`.

### Password file errors at login
Symptom: `KVM password file not found: ~/.kvm/pass.txt`, or `KVM password file ~/.kvm/pass.txt is mode 0644; it must be
0600. Fix with: chmod 600 ~/.kvm/pass.txt`, or `KVM password file ~/.kvm/pass.txt is empty.`
Cause: the file is missing, is readable by group or other (the loader refuses any mode looser than 0600; it was once
found at 0644 in the field), or holds nothing after trimming. There is no password flag and no password environment
variable, by design.
Fix: create the file exactly as the first message suggests (`install -m 600 /dev/null ~/.kvm/pass.txt`, then write the
password), or `chmod 600` the existing one.
Checked in: `apps/kvm/lib/config.mjs`, `apps/kvm/AGENTS.md`.

### The server or tests fail on an old Node
Symptom: syntax or feature errors before anything connects.
Cause: the package declares Node 20 or newer, and the test script needs a Node recent enough for module mocking.
Fix: run Node 20 or newer.
Checked in: `package.json`, `docs/guide/SETUP.md`.

## Connecting to the KVM

### `No pinned TLS certificate for <host>; refusing first contact.`
Symptom: any command refuses with this message, or the MCP server refuses early with `No pinned certificate for
<host>; pin it once with: node apps/kvm/kvm-session.mjs info`.
Cause: the KVM serves a self-signed TLS certificate, so chain validation can never pass. The client replaces it with
pinning: the certificate's SHA-256 fingerprint is stored in `~/.kvm/cert.pin` and every connection must present exactly
that certificate. First-use pinning exists in exactly one command, `info`; every unattended path refuses an unpinned
host before any password or token is sent.
Fix: run `node apps/kvm/kvm-session.mjs info` once, deliberately.
Checked in: `apps/kvm/lib/tls-pin.mjs`, `apps/kvm/lib/client.mjs`, `apps/kvm/kvm-session.mjs`, `docs/guide/SETUP.md`.

### `TLS certificate for <host> does not match the pin in ~/.kvm/cert.pin.`
Symptom: connections refuse with the expected and received fingerprints in the message.
Cause: the device presented a different certificate than the pinned one. The socket is destroyed before the request
body, and therefore the password, is written.
Fix: if the change is expected (a firmware reset regenerates the certificate), delete `~/.kvm/cert.pin` and re-pin with
`info`. If it is not expected, stop: something else is answering on the KVM's address.
Checked in: `apps/kvm/lib/tls-pin.mjs`.

### `KVM rejected the credentials in ~/.kvm/pass.txt (HTTP 401)`
Symptom: login fails with HTTP 401 or 403 in the message.
Cause: the password in the file does not match the KVM's web password.
Fix: correct `~/.kvm/pass.txt`. Once a session exists the client re-logs-in transparently once on any mid-command 401
or 403, so this error normally means the stored password itself is wrong.
Checked in: `apps/kvm/lib/client.mjs`.

### `No valid stored KVM session. Operator authentication is required.`
Symptom: a command or MCP call fails with this message and code `KVM_SESSION_UNAVAILABLE`.
Cause: the client was asked to run cached-only (the MCP server does this) and found no usable cached token, so it
refused to log in silently in the middle of a request. The MCP capture catches this code, refreshes the session once,
and retries.
Fix: run any `kvm-session.mjs` command once so a fresh token is cached in `~/.kvm/session.json`.
Checked in: `apps/kvm/lib/client.mjs`, `apps/kvm/kvm-mcp.mjs`.

### Tools break after the KVM's address changed
Symptom: everything worked, then connections fail after the appliance got a new address.
Cause: the appliance gets its address by DHCP and it drifts. A literal IP address written into `~/.kvm/host.txt` is
ignored by the loader; the default host is the name `glkvm.local`, and only the `KVM_HOST` environment variable pins an
address. A stale recorded address has broken every tool before.
Fix: keep `glkvm.local` in `~/.kvm/host.txt`, or set `KVM_HOST` deliberately. Identity stays the pinned TLS certificate.
Checked in: `apps/kvm/lib/config.mjs`, `apps/kvm/AGENTS.md`.

### Network errors: `timeout after 15000ms for GET /api/...`, `HID WebSocket upgrade refused: ...`
Symptom: a request fails with `KVM_TIMEOUT` or `KVM_NETWORK`, or input fails with `KVM_WS` messages such as
`HID WebSocket upgrade refused: <status>`, `HID WebSocket closed during upgrade`, or
`HID WebSocket is closed or not writable`.
Cause: every network operation has a timeout (15 seconds by default); nothing hangs forever. The WebSocket that
carries keys and mouse events can refuse its upgrade or close; a stale device session token is one cause.
Fix: check that the host name resolves and the appliance is up, and re-run the command so the client re-establishes
its session first.
Checked in: `apps/kvm/lib/client.mjs`.

### `verify-hid` fails: `target keyboard is not online (is the USB cable attached?)` or `caps LED did not change: key events are not reaching the target`
Symptom: `verify-hid` refuses with the first message, or reports the keyboard online and then fails with the second.
Cause: the first means the device's HID state reports the keyboard offline; treat it as one field, not a verdict,
because the fields read false whenever the target has not enumerated the KVM's USB, and `verify-hid` judges from that
same field, so it can report a false negative while the mouse actually clicks. The second means the CapsLock LED round
trip showed no change, so the key-event path is not landing. The `print` (typing) path and the `keys` path are
independent: typing has worked while the key path was dead.
Fix: probe instead of believing a field: check `/api/hid` and test a real click against a visible effect. Before
concluding the keyboard is unusable, test `type` against filesystem ground truth on the target (type a command that
touches a file, then check the file). Reading the screen is not ground truth.
Checked in: `apps/kvm/kvm-session.mjs`, `apps/kvm/AGENTS.md`.

## Frames and OCR

### `no video signal from the target (streamer HTTP 503). The display may be asleep, or a mode change is in flight.`
Symptom: snapshot fails with this message and code `KVM_NO_SIGNAL`, or with `snapshot returned application/json, not an image`.
Cause: three documented reasons. The display is asleep; a display mode change is in flight; or the streamer is idle,
because it produces frames on demand and a standalone snapshot from a client with no live video session can return 503
while the target is perfectly up. Holding an open session and then capturing returned a real frame with no input sent.
A JSON body from the snapshot endpoint is the streamer's refusal, never a frame. Also note: pressing Escape at a login
greeter can put the display to sleep, and the next snapshots then return 503.
Fix: capture again shortly while holding video demand; the guarded commands hold their own on-demand connection during
capture. Never answer a 503 with a key or a click: that is input, and it can confirm or cancel a dialog open on the
console. If a wake key is genuinely needed (a Shift press restores a sleeping display; give it about 5 seconds), it is
still input: never send one while a dialog may be pending.
Checked in: `apps/kvm/lib/client.mjs`, `apps/kvm/AGENTS.md`.

### OCR prints nothing on a boot or logo screen
Symptom: OCR finds no text and the tool answers, for example, `kvm-read: OCR found NO TEXT in this frame.` followed by
a measured verdict such as `NOT blank: dark frame with real content (mean 16.5, extrema 4-247)`.
Cause: a boot, logo or progress screen contains no text to OCR. Silence from OCR is NOT a blank screen: text-absence
and image-absence used to look identical, which caused a real misdiagnosis.
Fix: measure and then look at the JPEG. Never report a screen's condition from OCR emptiness or from the file size.
Checked in: `apps/kvm/AGENTS.md`.

### Fast OCR reads garbage
Symptom: the fast recognition mode returns fragments; it read `, S-eptember` on a clock that the accurate engine read
exactly.
Cause: the fast mode costs about 211 ms but its accuracy is unusable on real screens. The accurate mode costs about
0.7 to 1.1 seconds on a 1920x1080 frame.
Fix: use the default accurate recognition. `--fast` is documented but effectively a trap; do not use it for boot reading.
Checked in: `apps/kvm/AGENTS.md`.

### Console rows arrive split, or adjacent buttons arrive as one line
Symptom: one console line comes back as two entries, or OCR merges neighbouring menu items so their positions cannot
be separated.
Cause: the Vision engine emits one observation per phrase, so a row can arrive as fragments; the OCR wrapper rejoins
fragments by vertical overlap. Dense text such as menu bars can also segment differently between frames.
Fix: for clicking, crop and view the JPEG to get separated coordinates. The wrapper has a `--no-merge` flag to disable
row rejoining.
Checked in: `apps/kvm/AGENTS.md`.

### A screenshot looks fine but clicks do nothing
Symptom: the desktop looks normal, every pixel comparison returns zero change, and input appears dead.
Cause: the streamer serves the last captured frame when the target's HDMI output stops, and a stale frame looks
plausible. A measured case had a menu-bar clock five hours behind the host.
Fix: read the menu-bar clock in the frame and compare it with the host's clock. If the clock is stale, the frame is
stale and is not evidence. Wake the display and capture again; for the keyboard, use `verify-hid`, which needs no
window server.
Checked in: `apps/kvm/AGENTS.md`.

### Frame integrity refusals
Symptom: `OCR frame did not match the source capture`, `expected a JPEG HDMI frame`,
`JPEG HDMI frame has no valid capture dimensions`, `invalid HDMI capture timestamp`,
`missing HDMI capture timestamp`, `HDMI capture timestamp did not advance`, or
`HDMI capture timestamp predates the input guard response`.
Cause: every guarded read re-hashes and re-measures its frame, and refuses when the bytes are not a JPEG, carry no
readable dimensions, no longer match the capture, or carry capture timestamps that go backwards, repeat with different
bytes, or stop arriving after timing has started. Firmware without timestamps skips the timestamp checks.
Fix: capture a fresh frame instead of reusing the bytes. If timestamp errors persist, the device's timestamp headers
are inconsistent; treat the frame as untrustworthy.
Checked in: `apps/kvm/kvm-mcp.mjs`, `apps/kvm/lib/frame-control.mjs`, `apps/kvm/lib/client.mjs`.

## Input

### `(hd0,gpt5)/` arrives as `9hd0,gpt50/` and GRUB answers `invalid file name`
Symptom: typed punctuation lands as unshifted digits and symbols.
Cause: the shift trap. The KVM builds a USB HID report from the physical key code plus the modifier state, so `(`
without an explicit `ShiftLeft` transmits the unshifted key. `apps/kvm/lib/keys.mjs` resolves shifted punctuation
automatically and releases modifiers in reverse order.
Fix: prefer `type` (the device's print channel) for literal text; reserve key chords for what `type` cannot express.
Checked in: `apps/kvm/AGENTS.md`, `apps/kvm/lib/keys.mjs`, `apps/kvm/tests/keys.test.mjs`.

### Typing refusals: `hid/print returned HTTP 400: ...` and `expected 1–256 printable ASCII characters of public text`
Symptom: typing fails with HTTP 400, or refuses with the printable-text message.
Cause: the keymap name must be lowercase (`en-us` works; `en-US` is an HTTP 400 on this firmware). The text itself must
be 1 to 256 printable ASCII characters; control characters and longer text are refused.
Fix: use a lowercase keymap name, and split the text if it is too long.
Checked in: `apps/kvm/lib/client.mjs`, `apps/kvm/lib/frame-control.mjs`, `apps/kvm/AGENTS.md`.

### `unknown key "<token>" in sequence chunk "<chunk>"`
Symptom: a key sequence refuses with this message, or `kvm_press_keys` refuses with `unknown key <token>; use a
KeyboardEvent.code name`.
Cause: an unknown key token is a loud throw, never a silent drop; a swallowed keystroke in a boot menu is more
expensive than an error.
Fix: use key names the firmware accepts; for `kvm_press_keys`, use `KeyboardEvent.code` names such as `ControlLeft`
and `Delete`.
Checked in: `apps/kvm/lib/keys.mjs`, `apps/kvm/lib/frame-control.mjs`.

### Mouse commands are accepted but nothing moves
Symptom: a mouse event is sent without an error and the pointer does not move.
Cause: the firmware silently drops unknown event types. An earlier attempt sent `{event_type:"mouse"}` and a button
event with a numeric index; both were accepted by the socket and did nothing. Buttons go on the wire as names
(`left`, `middle`, `right`), and absolute coordinates are 16-bit signed values with zero at the centre of the screen,
a convention the client library reproduces exactly.
Fix: use the client library's mouse path, which encodes both correctly. An unknown button name there is a loud throw,
not a silent default.
Checked in: `apps/kvm/AGENTS.md`, `apps/kvm/lib/mouse.mjs`, `apps/kvm/tests/mouse.test.mjs`.

### `click lies outside the HDMI frame`
Symptom: a click refuses with this message.
Cause: the x or y coordinate is outside the observed raster.
Fix: use pixel coordinates within the frame you observed.
Checked in: `apps/kvm/lib/frame-control.mjs`.

### `stale HDMI frame`, `get a fresh HDMI observation first`, or `any_frame is allowed only for a lone Escape`
Symptom: an input tool refuses with one of these messages.
Cause: the first means the screen at input time no longer matches the frame the action was planned on; the pointer
route re-verifies after moving and refuses before pressing, and typing re-verifies too, so dynamic screens can cause a
refusal. The second means the frame receipt was already used (it is single-use), expired after 30 seconds, belongs to
a different MCP session, or no receipt is current. The third means `any_frame`, which skips the frame-identity check
for a menu that animates and never settles, was used for something other than a lone Escape; only Escape may use it,
because Escape cannot commit anything, and Enter, modifiers and chords always verify the frame.
Fix: call `kvm_observe` or `kvm_ocr` again and plan the action on the fresh frame and its new `frameReceipt`. Pass a
fresh receipt for anything other than a single Escape.
Checked in: `apps/kvm/lib/frame-control.mjs`, `apps/kvm/lib/frame-receipts.mjs`, `apps/kvm/AGENTS.md`.

### `target moved before input` or `target disappeared and the screen text changed before input`
Symptom: `kvm_click_text` refuses with one of these messages.
Cause: the tool rechecks the target's position immediately before pressing. The text moved, or vanished while the rest
of the screen changed. The pointer can hide small text: the tool parks the pointer at the right edge and looks again,
and proceeds only when the rest of the screen text is unchanged.
Fix: retry; if it persists, observe and click with explicit coordinates.
Checked in: `apps/kvm/kvm-mcp.mjs`, `apps/kvm/lib/text-target.mjs`.

### `the server physical window expired` or `physical qualification requires the window end as a future UTC timestamp`
Symptom: input tools refuse with the first message while observation still works, or startup refuses with the second.
Cause: physical input needs the server started with `--allow-hid` and a deadline `--window-ends`, which must be a
future UTC timestamp in the exact form `YYYY-MM-DDThh:mm:ssZ`. After the deadline the server keeps serving read-only
observations and stops issuing input receipts; in-flight dispatch is aborted. Input already dispatched can still take
effect.
Fix: pass a valid future timestamp, or restart the server with a new window.
Checked in: `apps/kvm/kvm-mcp.mjs`, `apps/kvm/lib/physical-acceptance.mjs`, `apps/kvm/AGENTS.md`.

### Input lands in some boot environments but not others
Symptom: in macOS Recovery the keyboard and mouse report offline and mouse moves change nothing; on another day,
console input worked in a different pre-boot environment.
Cause: whether the target enumerates the KVM's USB depends on which environment it is in and on the state of the
device's USB gadget. A 2026-10-01 measurement said Recovery never enumerates; on 2026-10-02 the Boot Recovery Assistant
accepted clicks. Screen capture keeps working either way, because HDMI is independent of USB.
Fix: probe (`/api/hid` plus a real click) instead of citing a dated line. Recovery-stage steps may need a physical
keyboard; plan for a human there.
Checked in: `apps/kvm/AGENTS.md`.

## Secrets

### `secret <ref> has no policy: it is not allowed to be typed anywhere`
Symptom: `kvm_type_secret` refuses with this message.
Cause: deny by default. Every secret needs a `<ref>.policy.json` file, mode 0600, next to it, with a non-empty
`requireText` list of words that must be visible on the screen at that moment.
Fix: write the policy file. For a login prompt, require text that only the real prompt shows, for example the user name.
Checked in: `apps/kvm/lib/secret-store.mjs`, `docs/guide/SECRETS.md`.

### `policy for <ref> must be mode 0600` / `policy for <ref> is not valid JSON` / `policy for <ref> needs a non-empty requireText list`
Symptom: `kvm_type_secret` refuses with one of these messages.
Cause: the policy file exists but has loose permissions, does not parse, or lacks a usable `requireText` list.
Fix: correct the policy file's mode and contents.
Checked in: `apps/kvm/lib/secret-store.mjs`.

### `secret store directory must be mode 0700` / `secret file <ref> must be mode 0600` / `secret reference not found: <ref>`
Symptom: `kvm_type_secret` refuses with a permission or reference message.
Cause: the secrets directory (default `~/.kvm/secrets`) and each secret file must be private, and the reference must
match 1 to 64 characters of letters, digits, dot, dash or underscore, naming a file that exists. The value must be 1 to
256 printable ASCII characters.
Fix: `chmod 700 ~/.kvm/secrets`, `chmod 600` each file, and use a plain reference for an existing secret.
Checked in: `apps/kvm/lib/secret-store.mjs`.

### `refused: the screen changed since the observation, observe again`
Symptom: `kvm_type_secret` refuses with this message.
Cause: the policy is judged on the receipt's own frame. The tool re-reads the screen and refuses unless the hash still
matches the observation the receipt came from.
Fix: observe again and retry with the new receipt.
Checked in: `apps/kvm/kvm-mcp.mjs`.

### `refused: none of the words required for <ref> is visible on the screen`
Symptom: `kvm_type_secret` refuses with this message.
Cause: none of the policy's `requireText` words was found by OCR on the observed frame. Typing a password into the
wrong window fails this check.
Fix: navigate to the real prompt first, observe, then type the secret.
Checked in: `apps/kvm/kvm-mcp.mjs`, `docs/guide/SECRETS.md`.

### `only SHA-1, 6-digit, 30-second one-time codes are supported`
Symptom: typing a one-time code secret refuses with this message, or with `the one-time-code seed is not valid base32`.
Cause: a secret holding `totp:<base32 seed>` or an `otpauth://totp/` URI is typed as the current six-digit code. Only
SHA-1, 6 digits and a 30 second period are supported; anything else is refused rather than guessed.
Fix: store the seed in a supported form.
Checked in: `apps/kvm/lib/secret-store.mjs`.

### A secret was typed but nothing seems to have happened
Symptom: `kvm_type_secret` returns only `{sent, ref}` and the screen-change feed goes quiet.
Cause: the value never comes back, and screen-change notifications are muted while it types and for 2 seconds after,
so the field filling is not pushed character by character.
Fix: read the next frame with `kvm_ocr` to confirm. A click or a typed key being accepted does not prove a login
happened.
Checked in: `apps/kvm/kvm-mcp.mjs`, `docs/guide/SECRETS.md`.

## The server itself

### HTTP status codes from the MCP server: 401, 403, 404, 429
Symptom: the agent gets one of these statuses with no body.
Cause: 401 means the `Authorization: Bearer <token>` header is missing or wrong (the check compares the SHA-256 of the
header against the expected value in constant time). 403 means the Host header does not match the server's own URL
host, or an Origin header, when present, does not match the server origin. 404 means the session id in the URL or the
`mcp-session-id` header names no current session. 429 means the limit of 8 concurrent sessions is full; idle sessions
are reclaimed after 10 minutes when the limit is hit.
Fix: send the token from the file the server reads with `--token-file`; connect to the exact loopback URL the server
printed; reopen the stream for a fresh session id; release control sessions with an HTTP DELETE or wait.
Checked in: `apps/kvm/kvm-mcp.mjs`, `docs/guide/SETUP.md`.

### `kvm_watch_screen` returns no notifications
Symptom: the watcher returns frames but no `notifications/message` events arrive.
Cause: notifications ride the open SSE or Streamable HTTP stream. Observation-only mode uses stateless HTTP, which has
no stream. Frame change is a hash event, not text: follow a push with `kvm_ocr` or `kvm_wait_for_text`.
Fix: run the watcher over a streaming transport, and read the screen after a push.
Checked in: `apps/kvm/kvm-mcp.mjs`, `apps/kvm/AGENTS.md`.

### Startup fails and prints `kvm-mcp: <message>`
Symptom: the launcher exits 1 and prints one redacted line.
Cause: the launcher prints the first error through the redaction filter, so secret values never appear. The message is
normally one of the setup errors above.
Fix: read the message and apply the matching fix above.
Checked in: `apps/kvm/kvm-mcp.mjs`, `apps/kvm/lib/config.mjs`.

### Reading device state yields `{}` silently
Symptom: a state query returns an empty object with no error.
Cause: the state event names are `hid` and `streamer`. Reading with `hid_state` or `streamer_state` silently yields
nothing.
Fix: use the event names the firmware actually emits.
Checked in: `apps/kvm/AGENTS.md`.

### Snapshots 503 forever after calling `POST /api/streamer/reset`
Symptom: after a reset that returned `{"ok":true}`, every snapshot returns 503 and the device logs that it cannot
connect to the streamer socket.
Cause: on this firmware reset is a stop, not a restart, and nothing supervises the streamer service. A measured case
killed the streamer permanently until the device's own init script restarted it.
Fix: recover over SSH with the device's init script (`/etc/init.d/S98kvmd-media restart`) and judge success by the
snapshot returning a JPEG, not by the pidfile. Do not reach for reset to diagnose; read the streamer state fields first.
Checked in: `apps/kvm/AGENTS.md`.

### Asking the device's daemon for its version started a second daemon
Symptom: a diagnostic ran `kvmd --version` on the appliance and a duplicate daemon appeared beside the running one.
Cause: on this firmware the flag starts a daemon instead of printing a version.
Fix: never invoke a daemon's own binary to ask it a question. Get versions read-only over the API with
`kvm-session.mjs info`.
Checked in: `apps/kvm/AGENTS.md`.

## Not on this page

A symptom whose cause is not stated in the code or the guides is deliberately absent. If you hit one, capture the
exact error text and the frame, then add the entry with its cause.
