# agent-kvm architecture

This document describes how agent-kvm works, as the code is written today. Every
claim points at the file that carries it; where something is documented but not
proven by code, we say so.

## 1. What it is, and the one rule

agent-kvm is an MCP server. MCP (Model Context Protocol) is a standard way for an AI agent
to call tools over HTTP. This server gives an agent tools that read the screen of another
computer and send it keyboard and mouse input.

The other computer is driven through a KVM. A KVM (keyboard, video, mouse) is a small
appliance that captures the target's HDMI output and plugs into the target's USB port as a
keyboard and mouse. The target runs no software for us: no agent, no helper, no login. It
can be a Mac, a PC, or a machine sitting in its BIOS or an installer
(`docs/spec/DEVICE.md`).

The one rule: **every input action is tied to the frame it was planned on.** A frame is one
JPEG of the target's screen. The server hashes it (SHA-256) and issues a receipt for it. A
receipt is a single-use token that authorizes one input against that exact frame. Before
input is sent, the server captures a fresh frame and refuses unless its hash is still the
same. If the screen changed between the look and the action, the action does not happen.

This rule lives in `apps/kvm/lib/frame-receipts.mjs` (issue, consume, expire) and
`apps/kvm/lib/frame-control.mjs` (re-check before every event). The intent is that the
agent cannot act on a stale picture of the world, for example clicking OK on a dialog that
has already closed.

## 2. The parts

```
      AI agent (any MCP client)
           |   HTTP on the host's loopback interface,
           |   Authorization: Bearer <token>
           v
  +----------------------+   private temp JPEG,     +--------------------+
  | kvm-mcp.mjs          |   mode 0600, deleted     | kvm-ocr binary     |
  | the MCP server       |----after each read------>| Apple Vision       |
  | lib/frame-receipts.mjs  single-use receipts     | (kvm-ocr.swift,    |
  | lib/frame-control.mjs   frame checks, HID       |  built by Makefile)|
  | lib/secret-store.mjs    secrets by reference    +--------------------+
  | lib/text-target.mjs     choose what to click
  +----------|-----------+
             |  HTTPS to the KVM, self-signed certificate
             |  pinned by lib/tls-pin.mjs
             v
  +----------------------+
  | KVM appliance        |   tested: GL.iNet Comet (GL-RM1), kvmd API
  | lib/client.mjs       |   login, snapshot, HID WebSocket, text print
  +----------|-----------+
       HDMI capture |  USB keyboard + mouse (HID)
                    v                v
              target screen      target input
```

What each box is, in code:

- **The agent** is any MCP client. It connects to `/mcp` (or the older `/sse` and
  `/messages` pair) on the port the server was started with (`kvm-mcp.mjs`).
- **`kvm-mcp.mjs`** registers every tool, runs them one at a time through a serial queue,
  issues and checks receipts, and enforces the input window and secret policy.
- **`kvm-ocr`** is a small Swift command line tool built by `apps/kvm/Makefile` from
  `apps/kvm/kvm-ocr.swift`. It turns a JPEG into JSON text lines with pixel boxes. It is
  not committed; `make -C apps/kvm` builds it.
- **`lib/client.mjs`** is the device client. It logs in to the KVM's kvmd REST API,
  fetches raw JPEG snapshots, and speaks the HID WebSocket for keys and mouse.
- **`lib/tls-pin.mjs`** replaces certificate chain validation with a pinned fingerprint,
  because the appliance serves a self-signed certificate.
- **The KVM** is the appliance. We tested the GL.iNet Comet (GL-RM1). It runs kvmd,
  the PiKVM software, so PiKVM and BliKVM should also work, but they are untested
  (`docs/spec/DEVICE.md`).
- **The target** is whatever the KVM watches. Nothing is installed on it.

## 3. The life of one click

Here is the exact sequence for `kvm_observe` followed by `kvm_click`, and then the
shortcuts `kvm_click_text` takes.

**Step 1: observe.** The agent calls `kvm_observe`.

1. `capture()` connects if needed and calls `client.snapshot()`, which is
   `GET /api/streamer/snapshot` on the KVM and returns one JPEG
   (`lib/client.mjs`).
2. `describeFrame(jpeg)` parses the JPEG's start-of-frame marker for the width and
   height, and hashes the whole JPEG with SHA-256. That hash is the frame identity
   (`lib/frame-control.mjs`).
3. `issueFrame(frame, context)` asks `frameReceipts.issue()` for a receipt:
   a fresh UUID bound to that frame hash, to the calling MCP session id, with a
   30 second expiry (`lib/frame-receipts.mjs`). The receipt id is returned in the
   tool result. Optionally the server also shrinks the JPEG with `sips` into a
   smaller preview and returns that image inline.

**Step 2: click.** The agent calls `kvm_click` with that receipt plus integer pixel
coordinates.

1. `frameReceipts.consume(receipt, sessionId)` checks four things: a receipt exists,
   the id matches, the session id matches, and the 30 seconds have not passed. Any
   miss throws `get a fresh HDMI observation first`. On success the receipt is
   cleared, so it cannot be used twice (`lib/frame-receipts.mjs`).
2. `clickFrame` opens the HID WebSocket and runs the click inside
   `withFrameControl` (`lib/frame-control.mjs`). Before moving the pointer, the
   server captures a fresh frame and compares hashes; a mismatch throws
   `stale HDMI frame` and nothing is sent.
3. The coordinates are bounds-checked against the frame, then sent as an absolute
   `mouse_move`. After a 60 ms pause the frame is checked again, and only then does
   the server send `mouse_button` down/up pairs, one pair per click, 60 ms apart.
4. Capture timestamps from the device (`x-ustreamer-*` headers, read in
   `lib/client.mjs`) must move forward between checks, and a frame that predates
   the input guard's own response is rejected, so an old buffered frame can never
   stand in for the post-input state.
5. The result is `{sent: true}`. The tool description tells the agent to observe
   again to confirm the outcome; `kvm_click` does not claim the click worked.

**Refusals.** An error becomes a JSON body `{error: "<reason>"}` with
`isError: true`, and the reason passes through `redact()` so no secret can ride
along. Common refusal texts come straight from the code: `stale HDMI frame`,
`get a fresh HDMI observation first`, `the server physical window expired`, and
`HDMI capture timestamp did not advance`.

**`kvm_click_text` is the same rule with OCR in the middle.** The agent names visible
text instead of pixels:

1. The server polls OCR until the text appears, within a short find timeout. If the
   pointer is hiding the text, it parks the pointer at the right edge, mid-height,
   and looks once more (`kvm-mcp.mjs`; the comment notes macOS hot corners are
   avoided on purpose).
2. `chooseTextTarget` (`lib/text-target.mjs`) picks one line. Absent text fails with
   a list of what actually is visible. Ambiguous text fails with the candidate
   positions and asks the agent to pass `occurrence`. All existing receipts are
   then invalidated, so nothing observed earlier can still authorize input.
3. The click runs as a *visual click*: just before the button press, the server runs
   OCR on a fresh frame. If the target text is gone, the click may still proceed
   only when the rest of the layout is provably unchanged (the pointer itself can
   occlude the label). If the re-located target moved more than 6 pixels, the click
   is refused: `target moved before input`.
4. Afterwards the server can verify an `expect_text` result, or at least report
   whether the frame hash changed, and it issues a fresh receipt for the next
   action.

Measured on our setup (`docs/guide/HARDWARE.md`): a snapshot takes 101 to 207 ms on a
reused session, and one verified click step (observe, dispatch, read the result) took
908 to 976 ms in a two-step held-out run.

## 4. The device contract

`docs/spec/DEVICE.md` defines a device as any object with:

| Member | Meaning |
|---|---|
| `snapshot()` | one fresh JPEG (or PNG) frame of the target's screen |
| `openHid()` | a channel with `send(event)` and `close()` for keyboard and absolute mouse events |
| `token` | truthy once the device session is authenticated |

`startKvmMcp` takes an optional `device` argument and falls back to a real
`KvmClient` (`kvm-mcp.mjs`: `const client = device ?? new KvmClient({cachedOnly: true})`).
The test suite injects fake devices and never touches a KVM.

How `lib/client.mjs` implements the contract against the kvmd API:

- **Login.** `POST /api/auth/login` with form-encoded credentials returns a session
  token. The token is cached in `~/.kvm/session.json`, written with mode 0600 via a
  temp file and rename, so the file is never briefly world-readable.
- **Session reuse.** `connect()` validates the cached token with a cheap
  `GET /api/auth/check` and skips login when it still works. A cached-only client
  refuses to log in and reports `KVM_SESSION_UNAVAILABLE`; the MCP server uses
  `ensureSession()`, which may log in from the local credential file so a refresh
  never needs a human.
- **`snapshot()`.** `GET /api/streamer/snapshot` returns the raw JPEG. A 503 is
  retried with a delay, and if it persists the error text tells the caller to
  capture again and read the image, and never to send input to probe a possibly
  sleeping display.
- **`openHid()`.** A WebSocket to `/api/ws` carrying the auth token. The WebSocket
  client is hand-written RFC 6455 over `tls.connect` (`KvmSocket` in
  `lib/client.mjs`), so the self-signed certificate exception stays scoped to this
  one connection instead of being set process-wide. Keys and moves go as JSON text
  frames; a binary frame path exists because the vendor's own client uses packed
  bytes for buttons.
- **`print(text)`** is `POST /api/hid/print`, which types literal text through the
  device's own paste path. The text is the request body, never a URL or command
  line argument.

**TLS pinning** (`lib/tls-pin.mjs`). The appliance serves a self-signed certificate
that cannot pass chain validation. Rather than disabling verification globally, the
client pins: the SHA-256 fingerprint of the presented certificate is stored in
`~/.kvm/cert.pin` (mode 0600), and every later connection must present exactly that
certificate or the socket is destroyed before the request body, and therefore the
password, is written.

- A pin is created in exactly one place: `kvm-session.mjs info` calls
  `allowFirstUsePinning(true)` before connecting. Every other entry point, including
  the MCP server, runs with first-use pinning off, so no unattended path can ever
  create a pin.
- Without a pin, connections fail with `KVM_CERT_UNPINNED`, and `ensureSession()`
  checks the pin lookup before any network contact at all.
- After a legitimate firmware reset regenerates the certificate, the operator
  deletes `~/.kvm/cert.pin` and pins again deliberately.

## 5. Serialisation and concurrency

All registered tools share one queue. The `serial` helper in `kvm-mcp.mjs` chains
each call onto a promise: the next tool call starts only when the previous one
settled, and a failure is swallowed by the queue so one bad call cannot block the
rest. The point is physical input: two tools must never interleave moves and
clicks, and an observation must not land in the middle of a guarded click.

`kvm_watch_screen` is the one tool registered outside the queue
(`server.registerTool` directly, with a comment saying it never blocks other tools
because it only reads frames). It polls `capture()` on its own loop for up to five
minutes and pushes a notification each time the frame hash changes, so an agent
can react to a boot or a dialog without polling. It does not send input, so it can
run alongside the queued tools; it consumes capture bandwidth while it runs, and
it goes silent while a secret is being typed (see section 7).

Transport-level concurrency is capped at 8 sessions (`SESSION_LIMIT`), and a
streamable session idle for 10 minutes is reaped; when the cap is hit the server
returns 429 rather than queueing sessions forever.

## 6. OCR

OCR (optical character recognition) turns the frame into text lines with pixel
boxes; it is how the agent reads the screen and how the server verifies its clicks.

The engine is `apps/kvm/kvm-ocr.swift`, built by `make` into `apps/kvm/bin/kvm-ocr`.
It uses Apple's Vision framework (`VNRecognizeTextRequest`), needs no network, and
prints one JSON line: width, height, elapsed ms, and lines with text, confidence,
and a pixel bounding box. Language correction is off so console text stays literal.

Three facts about how the server calls it:

- **Private temp frame.** `withPrivateFrame` in `kvm-mcp.mjs` writes the JPEG to the
  `--output` directory as `mcp-frame-<uuid>.jpg` with mode 0600 and the exclusive
  `wx` flag, runs the OCR read, and unlinks the file in a `finally` block. The
  frame never lives in a shared temp directory.
- **Frame binding.** `observeVisual` (`lib/visual-profile.mjs`) re-reads the file
  after recognition and refuses if the bytes changed, then re-checks that the
  result's hash and dimensions match the capture the server is acting on. OCR can
  never silently describe a different frame than the one that will be clicked.
- **Region crops.** `kvm_ocr` takes an optional region as normalized coordinates
  `[left, top, right, bottom]`, each 0 to 1 (`lib/ocr-crop.mjs` validates the box
  and converts it to integer pixels with floor/ceil). The Swift tool crops, upscales
  the crop 2x for recognition (requests above 4,194,304 pixels are refused rather
  than silently scaled), and reports boxes back in the original raster's
  coordinates.

**Invocations.** There are two. The one-shot path spawns the binary per read
(`recognizeOnce` in `lib/visual-profile.mjs`, 5 second timeout, 1 MiB output cap).
The resident path, enabled with `--resident-ocr`, keeps one process alive
(`lib/resident-ocr.mjs`): the binary is launched with `--stdio --fast`, requests are
newline-delimited JSON on stdin, one request at a time, with an 8 KiB request cap,
1 MiB response cap, and a 5 second timeout that kills the worker.

**`--fast` and accuracy.** Both server paths run Vision at the fast recognition
level: the one-shot path always appends `--fast`, and the resident worker launches
with it. The accurate level exists in the Swift tool but the server never selects
it. The matching layer compensates for engine noise rather than tuning Vision:
lines are compared case-insensitively, whitespace-collapsed, and also with all
spaces removed, because some OCR engines drop spaces between words
(`lib/text-target.mjs`).

**Rows.** The Swift tool sorts lines top to bottom, then left to right, treating
lines within 8 pixels of vertical offset as one row. Matching in
`lib/text-target.mjs` orders matches the same way and aims a click at the matched
word's position along its line, proportionally by character count. That aim assumes
even character widths; the code flags it `approximate` and the live recheck must
still agree before any press.

## 7. Secrets

The model is secrets by reference: the agent names a secret, it never sees the
value. `docs/guide/SECRETS.md` separates what the code enforces from what is only a
rule, and this section keeps that split.

Enforced in code (`lib/secret-store.mjs`, `lib/config.mjs`, `kvm-mcp.mjs`):

- The KVM password is read from `~/.kvm/pass.txt` only. The loader refuses a file
  that is not mode 0600, and there is no flag or environment variable for the
  password.
- `kvm_type_secret {receipt, ref}` types a stored secret. `ref` must match
  `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`: a name, never a value.
- A secret without a policy is refused. Each secret needs a `<ref>.policy.json`
  next to it, mode 0600, with a non-empty `requireText` list. Before typing, the
  server reads the screen and requires that at least one of those words is visible,
  on the exact frame your receipt names; the screen hash must still equal the
  receipt's hash, and the typing path re-verifies the frame at input time. Typing a
  password into the wrong window fails this check.
- The value never comes back. The result is `{sent, ref}`.
- Every use is appended to `secret-audit.jsonl` as time, reference, and MCP session
  id, never the value (`auditSecretUse`).
- Screen-change notifications from `kvm_watch_screen` are muted from the moment
  typing starts until 2 seconds after it ends, so a watcher cannot show the field
  filling character by character.
- Time-based codes: a secret whose stored value is `totp:<base32 seed>` or an
  `otpauth://totp/...` URI is typed as the current RFC 6238 code, computed at the
  moment of typing. Only SHA-1, 6 digits, and a 30 second period are supported;
  anything else is refused. Near the end of a window the next window's code is used
  so the code cannot expire in flight.
- Secret files live in a directory of mode 0700, each file mode 0600, values 1 to
  256 printable ASCII characters.

Only a rule, not code (from `docs/guide/SECRETS.md`):

- The agent must not log in to the KVM's own web page; it should ask the operator
  to sign in.
- No power control exists in the client, and a test asserts that absence.
- "Never send input while a dialog may be pending" is written guidance; there is no
  dialog detector.
- `kvm_type_secret` does not prove the focused field is masked. `requireText` is
  the guard until the detector can find password fields.

## 8. Input windows

Nothing in the default server sends input. The HID (Human Interface Device: the USB
keyboard and mouse protocol) tools exist only when the server is started with
`--allow-hid`: `kvm_click`, `kvm_click_text`, `kvm_press_keys`, `kvm_scroll`,
`kvm_type`, `kvm_type_secret`, `kvm_run`, and the trial status tool `kvm_runtime`.
The receipt store itself is only created when `allowHid` is set.

`--window-ends` adds a deadline. `validateWindowEnd` (`lib/physical-acceptance.mjs`)
accepts only a strict future UTC timestamp in `YYYY-MM-DDTHH:MM:SSZ` form. Once it
passes:

- `limitInputWindow` throws `the server physical window expired` before any input
  tool does anything.
- `issueFrame` stops issuing receipts for new observations, so no new action can be
  authorized even if a tool call slips through.
- The server has returned to observation only. Restarting it is a deliberate act.

A caller may pass a shorter `windowEnds` to `kvm_run`; `limitInputWindow` takes the
minimum of the two deadlines and turns it into an abort signal, so a step that
outlives the window is cancelled mid-run.

## 9. Server launch and configuration

The server is started as
`node apps/kvm/kvm-mcp.mjs --ocr <binary> --output <dir> --token-file <file> --port 8766`;
every flag comes from the `parseArgs` block in `kvm-mcp.mjs`:

| Flag | Meaning |
|---|---|
| `--dependencies` | absolute directory the MCP SDK and zod are resolved from |
| `--ocr` | absolute path to the `kvm-ocr` binary |
| `--output` | absolute directory for private temp frames (and the browser profile when `--chrome` is on) |
| `--port` | TCP port, integer 0 to 65535, default 8766 |
| `--token-file` | absolute path to the bearer token file; must be a regular file, mode 0600, owned by the server's user, at most 257 bytes, opened with `O_NOFOLLOW` |
| `--chrome` + `--document` | run the owned-browser tools against a Chrome page; both or neither |
| `--allow-hid` | enable the physical input tools (default false) |
| `--window-ends` | UTC deadline after which input is refused |
| `--resident-ocr` | keep one Vision worker alive instead of spawning per read |
| `--result-capture` | physical trial arm: `serial` or `overlap` result capture |
| `--physical-ocr` | physical trial arm: `serial` or `parallel` OCR (parallel needs resident OCR) |
| `--dismiss-observation` | physical trial arm: `fresh` or `reuse` observation before a dismiss |
| `--click-guard-ocr` | physical trial arm: `fresh` or `reuse` click guard OCR |
| `--click-observation` | physical trial arm: `fresh` or `reuse` click observation |
| `--capture-memory` | absolute path to a local file where full-frame OCR history is recorded, enabling `kvm_search_captures` and `kvm_recent_captures` |

The five trial arms exist for paired latency measurement; each requires physical
HID mode without a browser, and omitting all of them keeps the plain serial path.

Files under `~/.kvm` (the directory can be moved with `KVM_DIR`; names and purpose
from `lib/config.mjs`, `lib/tls-pin.mjs`, `lib/secret-store.mjs`):

| File | Purpose |
|---|---|
| `pass.txt` | KVM password, mode 0600 enforced, read into memory only |
| `user.txt` | optional username, default `admin`, or `$KVM_USER` |
| `host.txt` | optional host name, default `glkvm.local`, or `$KVM_HOST`; a literal IP address in the file is ignored because appliance addresses drift, only `$KVM_HOST` can pin one |
| `session.json` | cached KVM session token, mode 0600 |
| `cert.pin` | pinned TLS certificate fingerprint per host, mode 0600 |
| `secrets/` | secret store directory, mode 0700, with one `<ref>` value file and one `<ref>.policy.json` per secret |
| `secret-audit.jsonl` | append-only record of secret use |

No real values from these files appear in this document.

## 10. Security model

- **Listen address.** The server binds the host's loopback interface only
  (`HOST` in `kvm-mcp.mjs`), so it is reachable from the machine it runs on, not
  from the network.
- **Bearer token.** Every request must carry `Authorization: Bearer <token>`. The
  comparison is `timingSafeEqual` over SHA-256 digests of the header and the
  expected value, so token checking does not leak length or prefix information by
  timing. The token is read once at startup from the token file in section 9.
- **Host and origin checks.** A request whose `Host` header does not match the
  server's own address gets 403, as does a request carrying an `Origin` header that
  does not match. A request with no `Origin` header is accepted; browsers always
  send one, so this admits non-browser clients while refusing cross-origin browser
  calls.
- **Session caps.** 8 concurrent sessions, 10 minute idle reaping, 429 when full.
- **Redaction.** `redact()` (`lib/config.mjs`) scrubs every registered secret out of
  any string before it is returned or printed. The password, the session token, and
  one-time codes are registered as they are loaded, and `KvmError` redacts its
  message at construction.
- **What is never logged or persisted:** the KVM password (read into memory, never
  written anywhere), secret values (returned only as `{sent, ref}`), one-time code
  seeds, and the relay credentials the device pushes on its WebSocket (the `hid`
  command in `kvm-session.mjs` whitelists which device events it prints for
  exactly this reason).
- **Temp frames.** OCR frames are written 0600 into the operator-owned `--output`
  directory and deleted after each read.
- **Error text from the device** is pulled from the kvmd JSON body and truncated;
  unknown error text never enters a physical run receipt
  (`lib/physical-acceptance.mjs` maps known failure strings to fixed codes).

## 11. The detector

The detector is a separate body of work under `scripts/ui_eval/`: Python tools for
labelling frames, scoring predicted UI element boxes, cross-validation, and
training. It predicts where controls (buttons, text fields, and similar) are on a
screen. `scripts/ui_eval/detect.py` runs either a classical OpenCV detector or a
YOLO11l UI-element model over frames and writes predictions for
`scripts/ui_eval/score_boxes.py`.

The server does not call the detector. Both `README.md` and `docs/guide/SETUP.md`
state it is not part of the server yet. Today the server's screen understanding is
OCR plus the targeting rules in `lib/text-target.mjs`.

Measured results, from `docs/experiments/2026-11-26-finetune-and-weight-edit/RESULTS.md`.
The primary metric is recall at precision 0.70 or better, in the content area (5 to
92 percent of frame height), on 54 real frames from one Mac, 24 apps, 3 app-grouped
folds, IoU 0.5:

| Arm | What it is | Score |
|---|---|---|
| W0 | start weights, public data only | 0.027 |
| B0 | baseline: per-fold fine-tune on the real frames | 0.862 |
| Z1b / Z1d | random steps of half and full fine-tune size | 0.003 / 0.004 |
| W1a to W1c | 0.25, 0.5, 0.75 of the fine-tune direction | 0.066, 0.195, 0.795 |
| W2a / W2b | extrapolation past the fine-tune (1.25x, 1.5x) | 0.536 / 0.455 |
| W3 | soup of the three fold models | 0.951, not a result: it leaks test frames |

The study's conclusions: the gain comes from fine-tuning on real frames (0.027
before, 0.862 after); the direction of the weight change matters, not its size; and
no weight edit beat the plain fine-tune. Stated limits: the noise floor is
unmeasured, one random seed, the remaining training arms stopped on a thermal guard
on the training machine, and 54 frames from one Mac with mostly one labeller.

`README.md` adds detection numbers on the same frames: recall 0.933 and precision
0.865 over the whole screen, 0.857 and 0.719 in the content area, and 0.670
content-area precision when a second labeller relabelled. The detector was trained
on macOS screens, so its numbers hold for macOS; other target systems are untested
for detection (`docs/spec/DEVICE.md`).

## 12. Repository map

```
apps/kvm/                 the server and everything it needs
  kvm-mcp.mjs             MCP server: tools, serial queue, receipts, launch config
  kvm-session.mjs         operator CLI: screenshot, keys, type, mouse, watch, info
                          (info is the one place a certificate pin is created), logout
  kvm-ocr.swift           Vision OCR helper, built by Makefile to bin/kvm-ocr
  kvm-mcp-smoke.mjs       smoke run: observe and OCR only, no input
  lib/client.mjs          kvmd device client: login, snapshot, HID WebSocket, print
  lib/tls-pin.mjs         certificate pinning
  lib/config.mjs          ~/.kvm paths, secret registry, redact()
  lib/frame-control.mjs   frame hashing, guarded input, capture timestamp checks
  lib/frame-receipts.mjs  single-use 30 second receipts
  lib/secret-store.mjs    secret refs, policies, audit log, TOTP codes
  lib/ocr-crop.mjs        normalized region to pixel crop
  lib/resident-ocr.mjs    long-lived Vision worker over stdio
  lib/text-target.mjs     match visible text, choose a click point
  lib/visual-profile.mjs  step preconditions, target choice, result verification
  lib/visual-workflow.mjs multi-step verified runs (kvm_run, computer_run_visual)
  lib/keys.mjs, lib/mouse.mjs  key names and absolute pointer scaling
  lib/browser-*.mjs       owned-browser tools and verified step runs
  lib/capture-memory.mjs  opt-in local history of OCR reads
  lib/virtual-media.mjs   attach/verify/detach a CD-ROM image on the KVM
  lib/physical-*.mjs      acceptance runs and latency cohorts for physical trials
  tests/                  the test suite; fake devices, no KVM needed
companion/                optional Mac app serving the target's accessibility tree,
                          read-only, when the owner allows it
scripts/ui_eval/          the detector: labelling, scoring, folds, training
docs/spec/DEVICE.md       the device contract and alternative routes
docs/guide/               setup, secrets, hardware notes
docs/experiments/         preregistered experiments with results
package.json              two runtime dependencies: the MCP SDK and zod
```

The Node code is zero-dependency apart from those two, and `npm test` runs against
fake devices, so the suite needs no KVM.

## 13. What is not built

From the route table in `docs/spec/DEVICE.md`, these device routes are specified but
not implemented: a capture card plus a USB HID emulator (UVC capture in, a
microcontroller acting as keyboard and mouse); VNC or RFB (framebuffer updates in,
RFB key and pointer events out); driving the local screen directly, for testing;
and NanoKVM and JetKVM device support.

Also not built, stated in the same spec and the guides:

- A non-Mac OCR backend. OCR uses Apple's Vision framework, so today the server
  host must be a Mac.
- The detector is not part of the server.
- Driving a KVM through its own web viewer in the owned browser: the browser driver
  exists for approved web pages, but that route is untested for KVM viewers.
- PiKVM and BliKVM are expected to work (they run kvmd) but are untested.
- A refusal to type into a password-like field is planned and not implemented;
  `requireText` is the guard today.
- Per-client setup recipes for specific MCP client configs are not written yet.
