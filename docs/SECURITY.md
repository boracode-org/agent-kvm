# Security model of agent-kvm

This page says plainly what agent-kvm protects, what it only advises, and what it does not
protect against at all. Every claim about behaviour names the file that implements it. The
tested KVM is a GL.iNet Comet (GL-RM1); the KVM software it runs is kvmd, the PiKVM software.

Terms: MCP is the protocol between an AI agent and the server in `apps/kvm/kvm-mcp.mjs`. HID is
the USB keyboard and mouse channel. OCR means reading text from a captured frame. A TLS
certificate pin is a stored fingerprint of one specific certificate, checked on every
connection. A bearer token is a secret string a client sends with every HTTP request to prove
it is allowed to talk to the server.

## 1. What agent-kvm is and is not

agent-kvm gives an AI agent physical control of a machine. Anything that machine can do, the
agent can do: open its applications, read what is on its screen, change its settings, delete
its files, send what it holds anywhere the machine can reach, and accept or dismiss anything
the machine shows. The input guards below prove that an action matched an observed frame.
They do not make the action safe. Treat every target as a machine the agent can damage.

There is no software on the target. The agent's keyboard, mouse and screen reach the target
through the KVM hardware, so the target needs no agent, no login and no network for the
agent to act on it (README.md, docs/spec/DEVICE.md).

## 2. Trust boundaries

```
   your agent (an MCP client)
        |
        |  HTTP with a bearer token; the server listens on loopback only (127.0.0.1)
        v
   the MCP server (apps/kvm/kvm-mcp.mjs, on a Mac)
        |
        |  HTTPS to the KVM with a pinned certificate; the KVM password
        v
   the KVM (tested: GL.iNet Comet GL-RM1)
        |                                          |
        |  HDMI capture (reads the screen)         |  USB HID (writes keyboard and mouse)
        v                                          v
                    the target (the machine being driven)
```

What each arrow trusts, and what it cannot vouch for:

- **Agent to server.** Whoever holds the bearer token can read the screen and, inside the
  input window, act. The token is the whole of that boundary; there is no per-user identity
  and no approval step (`apps/kvm/kvm-mcp.mjs`).
- **Server to KVM.** Certificate pinning proves the server is talking to the device it pinned,
  not to an impostor on the network. It says nothing about the device's honesty
  (`apps/kvm/lib/tls-pin.mjs`).
- **KVM to target.** Raw physical control. The KVM sees every frame the target shows and every
  keystroke the agent sends, including secret values at the moment they are typed
  (`apps/kvm/lib/client.mjs`, `apps/kvm/AGENTS.md`).
- **Target to the outside.** When the agent is a hosted model, frames and OCR text of the
  screen leave the machine for the model provider. Nothing in agent-kvm controls that path
  (see section 6).

## 3. What is enforced in code

Each item names the file that implements it.

### Loopback-only listener and bearer token
The server binds to `127.0.0.1` and nowhere else; other machines need a separate, deliberate
deployment (`apps/kvm/kvm-mcp.mjs`, `apps/kvm/AGENTS.md`). Every request must carry
`Authorization: Bearer <token>`; the check compares the SHA-256 of the received header against
the SHA-256 of the expected value with `timingSafeEqual`, a constant-time comparison that
does not leak how much of the token matched. A wrong Host header, or an Origin header that
does not match the server origin, is refused with 403 before the token is evaluated. The
token is never accepted on the command line: the server reads it from a file that must be a
regular file, owned by the running user, mode 0600, at most 257 bytes, and not a symlink, and
the token itself must be 32 to 256 characters. A managed proxy for other machines is a
separate deployment (`apps/kvm/kvm-mcp.mjs`, `apps/kvm/AGENTS.md`).

### TLS certificate pinning
The KVM serves a self-signed certificate, so chain validation can never pass. The client
replaces it with pinning: the certificate's SHA-256 fingerprint is recorded in
`~/.kvm/cert.pin` (mode 0600), and every later connection must present exactly that
certificate. On a mismatch the socket is destroyed before the request body, and therefore the
password, is written. A host with no pin is refused at the TLS layer. First-use pinning is
off everywhere except the one deliberate command, `kvm-session.mjs info`; an unattended login
also refuses an unpinned host before the password leaves the process
(`apps/kvm/lib/tls-pin.mjs`, `apps/kvm/lib/client.mjs`, `apps/kvm/kvm-session.mjs`).

### Password file mode check, and no password flag
The KVM password is read only from `~/.kvm/pass.txt`, and only at mode 0600: the loader
refuses a file readable by group or other and names the `chmod` to run. There is no
`--password` flag and no password environment variable, so the password never appears in a
process list (`apps/kvm/lib/config.mjs`, `apps/kvm/AGENTS.md`, `docs/guide/SETUP.md`).

### Input off by default, and time windows
Observation always works. Input is closed unless the server was started with `--allow-hid`,
and that flag requires a deadline, `--window-ends <YYYY-MM-DDThh:mm:ssZ>`, a future UTC
timestamp. The input tools are only registered when input is on, the frame receipts that
input requires are only created then, and a dispatch is aborted once the deadline passes.
After the deadline the server keeps serving read-only observations and stops issuing input
receipts. A `kvm_run` request can shorten the deadline but never extend it past the server's.
Input already dispatched can still take effect (`apps/kvm/kvm-mcp.mjs`,
`apps/kvm/lib/physical-acceptance.mjs`, `apps/kvm/AGENTS.md`).

### Single-use, session-bound frame receipts
Every input action consumes a receipt that the server issued for one observation. A receipt
works once, expires after 30 seconds, and is bound to the MCP session that observed the
frame. On top of that, the guarded actions re-verify the frame immediately before pressing:
a click re-checks after moving the pointer and refuses before pressing if the frame changed,
and typing re-verifies too (`apps/kvm/lib/frame-receipts.mjs`,
`apps/kvm/lib/frame-control.mjs`).

### Secrets by reference, with policy and audit
`kvm_type_secret` takes a name, never a value. The server reads the value from a private
directory (`~/.kvm/secrets`, mode 0700, files 0600). A secret with no policy file cannot be
typed anywhere: the policy (`<ref>.policy.json`, mode 0600) must list `requireText` words, at
least one of which OCR must see on the observed frame at that moment. The tool refuses if the
screen changed since the receipt's observation. Each use is appended to
`secret-audit.jsonl` with the time, the reference and the session, never the value. While a
secret types, screen-change notifications are muted, and for 2 seconds after, so the field
filling is not streamed character by character. The value is never returned, logged, or put
in an error message (`apps/kvm/lib/secret-store.mjs`, `apps/kvm/kvm-mcp.mjs`,
`docs/guide/SECRETS.md`).

### Redaction of errors
`redact()` scrubs every registered secret from any string, replacing it with `<REDACTED>`.
The password and every session token register themselves as they are loaded. Error objects,
every MCP tool failure, and the launcher's final error line all pass through it, so a secret
value cannot reach a log, a transcript or an exception (`apps/kvm/lib/config.mjs`,
`apps/kvm/lib/client.mjs`, `apps/kvm/kvm-mcp.mjs`). Smoke tests check their own artefacts for
the password and fail if it ever appears (`apps/kvm/AGENTS.md`).

### No power control
The client library exposes no power function: nothing in `apps/kvm/lib/` turns a target on,
off or around. `docs/guide/SECRETS.md` records this as a rule. One honest caveat: the tested
KVM unit has a fingerbot accessory whose own device API can press a power button when the
finger is aligned, documented in `apps/kvm/AGENTS.md`. agent-kvm does not call it; the
endpoint lives in the device firmware, reachable from the KVM's own authenticated API.

## 4. What is only guidance, not code

These are written rules with no enforcing detector. They come from `docs/guide/SECRETS.md`,
section "Only a rule, not code".

- **Logging in to the KVM's web page is yours.** An agent may navigate to the KVM's own web
  page and must then ask you to sign in. It may not type the password into that page by any
  route.
- **Never send input while a dialog may be pending.** A screenshot can show a dialog you are
  part-way through, and a stray key or click can confirm or cancel it on your behalf. There
  is no dialog detector; the 503 error text repeats this rule because the API cannot tell you
  what is on the display (`apps/kvm/lib/client.mjs`).
- **No power control** is both a design limit (section 3) and a standing rule: do not plan a
  recovery around the device's power actuator.

## 5. Known gaps and not built

Stated by the project itself, so you can judge the edges:

- **No proof a field is masked.** `kvm_type_secret` cannot prove the focused field is a
  password field; a control detector that would find password fields does not exist yet, and
  a planned refusal to type into password-like fields is not built. The `requireText` check
  is the only guard (`docs/guide/SECRETS.md`, section "Not yet covered").
- **Text-free screens give OCR nothing.** A screen showing only an Apple logo and a progress
  bar yields no text, so a screen policy cannot be checked there; the tools report brightness
  and darkness instead (`docs/guide/SECRETS.md`, `apps/kvm/AGENTS.md`).
- **The control detector is not part of the server.** It exists as separate labelling and
  training tooling, measured on 54 labelled frames from one Mac, and is not wired into
  input decisions (README.md, `docs/guide/SETUP.md`).
- **The server host must be a Mac.** OCR uses Apple's Vision framework; a non-Mac OCR backend
  is planned and not built (`docs/guide/SETUP.md`, `docs/spec/DEVICE.md`).
- **Only one KVM is tested.** The GL.iNet GL-RM1 is the only tested KVM. PiKVM and BliKVM run
  the same kvmd software and are expected to work but are untested. Driving a KVM through its
  own web viewer is untested. Capture card plus HID emulator, VNC, the local screen, and
  NanoKVM or JetKVM are not built (`docs/spec/DEVICE.md`, `docs/guide/HARDWARE.md`).
- **Detection is only proven on one target.** The detector was trained on macOS screens from
  one machine; its measurements ran on a separate GPU machine (the training machine here).
  It is untested on other targets, on a Mac's GPU or Neural Engine, and on anything running on
  the KVM's own processor. OCR and the guarded input tools do not depend on the target's OS
  (README.md, `docs/guide/HARDWARE.md`).
- **Optional companion app.** The release includes an optional Mac app that serves the
  target's accessibility tree, read-only, when the owner allows it. It is a second observer
  of the screen and should be installed only when you want it (README.md).

## 6. Threats this design does NOT address

Be clear-eyed about each of these. The controls in section 3 do not stop them.

- **A malicious agent holding the token inside its window.** The bearer token grants full
  observation to anyone who has it, and inside the input window it grants action. The frame
  guards prove an action matched an observed frame; they cannot prove the action is what you
  wanted. The secret policy checks a word on the screen, but the agent chooses what is on the
  screen: it can navigate the target to the real login page, observe, and then legally type
  the stored secret there. The audit log records such a use; nothing prevents it. Keep the
  window short and watch the screen (section 3 files, section 7).
- **Anyone who can read `~/.kvm` as your user.** The file modes (0600 password, 0600 token,
  0700 secrets, 0600 session and pin files) protect against other users on the Mac. They do
  not protect the contents from code running as you, from root, or from a backup of your home
  directory. That reader gets the KVM password, the MCP bearer token, the cached session
  token, every stored secret value, and, if you enabled capture memory, a history of OCR text
  read off the screen (`apps/kvm/lib/config.mjs`, `apps/kvm/lib/secret-store.mjs`,
  `apps/kvm/kvm-mcp.mjs`).
- **A compromised KVM.** The device sits in the middle by design. Pinning proves you are
  talking to that device; it cannot prove the device is honest. Malicious firmware sees every
  frame, every keystroke, and every secret at the moment it is typed, because the typing
  channel is the KVM's own print path. It can also serve stale or fabricated frames and
  fabricate the capture timestamps the guards trust, as long as its own story is internally
  consistent. A compromised KVM is out of scope of every control on this page; replace the
  device, delete `~/.kvm/cert.pin`, and re-pin on the replacement
  (`apps/kvm/lib/tls-pin.mjs`, `apps/kvm/lib/frame-control.mjs`).
- **Frames leaving the machine.** When the agent is a hosted model, everything the agent sees
  goes to the model provider: JPEG frames from `kvm_observe`, OCR text, and the content of
  any screen the agent reads. agent-kvm has no control over that channel and cannot redact
  the target's screen. If the screen shows material that must not leave your network, do not
  point a hosted-model agent at it.
- **Input already in flight.** The window deadline and cancellation stop further input, but
  an action already dispatched can still take effect; the docs say to inspect the current
  screen before retrying after a lost response (`apps/kvm/AGENTS.md`,
  `apps/kvm/kvm-mcp.mjs`).

## 7. Checklist for safe use

1. **Try a throwaway target first.** The setup guide's own last step is to test on a target
   you can afford to lose (`docs/guide/SETUP.md`).
2. **Use a short input window.** Start observation-only. Add `--allow-hid` with the nearest
   sensible `--window-ends`, and let it expire (`docs/guide/SETUP.md`).
3. **Never point it at a machine with data you cannot lose.** Assume the agent can do
   anything that machine can do (section 1).
4. **Watch the screen while it acts.** `kvm_watch_screen` pushes a notification on every
   frame change over a streaming transport; follow pushes with `kvm_ocr`
   (`apps/kvm/kvm-mcp.mjs`).
5. **Keep the bearer token in a 0600 file.** The server refuses anything looser
   (`apps/kvm/kvm-mcp.mjs`, `docs/guide/SETUP.md`).
6. **Pin the certificate**, with `kvm-session.mjs info`, and re-pin only after a deliberate
   change (`apps/kvm/lib/tls-pin.mjs`, `docs/guide/SETUP.md`).
7. **Review the secret audit log.** `~/.kvm/secret-audit.jsonl` records every secret typing
   with its time, reference and session. Read it after sessions that used secrets
   (`apps/kvm/lib/secret-store.mjs`).
8. **Never type a secret while a dialog may be pending**, and read the next frame to confirm
   what actually happened (`docs/guide/SECRETS.md`).

## 8. Reporting a vulnerability

Please open a private security advisory through GitHub's private vulnerability reporting on
this project's repository. That keeps details out of public issues until a fix is ready.
There is no separate security email address or disclosure policy published with this
repository; use the GitHub channel above.
