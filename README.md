<p align="center">
  <img src="docs/assets/icon-256.png" alt="agent-kvm" width="128" height="128">
</p>

<h1 align="center">agent-kvm</h1>

<p align="center">Let an AI agent see and drive a computer through a KVM.</p>

<p align="center">
  <a href="docs/guide/SETUP.md">Set up</a> ·
  <a href="docs/TOOLS.md">Tools</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="docs/SECURITY.md">Security</a> ·
  <a href="https://boracode.ai/blog/finding-controls-on-a-real-mac-screen">Blog post</a>
</p>

A KVM is a small box that captures a computer's HDMI output and sends back keyboard and mouse input over USB. An agent behind one gets a picture of the screen and nothing else. There is no accessibility tree, no DOM, and no agent software on the target. To press a button, it has to find the button in the pixels.

agent-kvm is an [MCP](https://modelcontextprotocol.io) server that gives an agent that ability, with one rule at its centre:

> **Every action is tied to the frame it was planned on.** An input tool needs a receipt from a fresh observation, and the server re-checks the screen before it presses anything. If the screen has changed, the action is refused, not clicked.

It works on anything with a display output and a USB port: a Mac, a Windows or Linux PC, a machine sitting in a BIOS menu, an installer or a login screen.

## What it does

| | |
|---|---|
| **See** | Capture the screen as a JPEG, read its text with OCR, watch for changes, wait until text appears |
| **Act** | Click, type, press keys, scroll, and run a multi-step workflow that checks its own result |
| **Stay safe** | Input is off until you open a time window. Secrets are typed by reference and never shown to the agent. Nothing has power control |
| **Fit in** | Any MCP client: Claude Code, Codex, Cursor, or your own |

Fourteen tools are exposed. Four are read-only and always available; the rest exist only while an input window is open. The full reference is in [docs/TOOLS.md](docs/TOOLS.md).

| Read-only, always on | Input, inside a window |
|---|---|
| `kvm_observe` frame, hash, receipt | `kvm_click_text` click text found by OCR |
| `kvm_ocr` text with pixel boxes | `kvm_run` up to 10 verified steps |
| `kvm_watch_screen` push on every change | `kvm_click`, `kvm_type`, `kvm_press_keys`, `kvm_scroll` |
| `kvm_wait_for_text` poll until text shows | `kvm_type_secret` a stored secret, by reference |

## Why the receipt matters

An agent that clicks from an old screenshot clicks the wrong thing when a dialog opens or a page scrolls. agent-kvm makes that a refusal instead.

```
agent                      agent-kvm                     KVM                 target
  |  kvm_observe  ------------->  |                          |                    |
  |                             |  GET /api/streamer/... -> |  HDMI capture      |
  |  <- frame, hash, receipt     |                          |                    |
  |                             |                          |                    |
  |  kvm_click(receipt, x, y) -> |                          |                    |
  |                             |  frame unchanged?         |                    |
  |                             |  yes: HID click --------> |  USB keyboard/mouse --> button pressed
  |                             |  no:  refused            |                    |
  |  <- { sent: true }          |                          |                    |
```

A receipt is single-use, belongs to one session, and expires after 30 seconds.

## Quick start

You need a Mac with Node 20 or newer, and a KVM that exposes the [kvmd](https://docs.pikvm.org/api/) API, such as a GL.iNet Comet or a PiKVM. Only the GL.iNet Comet (GL-RM1) has been tested.

```bash
git clone https://github.com/boracode-org/agent-kvm.git
cd agent-kvm
npm install
make -C apps/kvm     # builds the OCR helper with Apple's Vision framework
npm test             # 552 tests with fake devices; no KVM needed
```

Then tell it where the KVM is and check that you can see the target:

```bash
echo glkvm.local > ~/.kvm/host.txt       # your KVM's address
# put the KVM's web password in ~/.kvm/pass.txt, then: chmod 600 ~/.kvm/pass.txt
node apps/kvm/kvm-session.mjs info       # pins the KVM's certificate once
npm run smoke                            # starts the server read-only, observes, OCRs, stops
```

Start the server. Observation only:

```bash
mkdir -m 700 -p ~/.kvm/out
head -c 32 /dev/urandom | xxd -p -c 64 > ~/.kvm/mcp-token && chmod 600 ~/.kvm/mcp-token
node apps/kvm/kvm-mcp.mjs --ocr apps/kvm/bin/kvm-ocr --output ~/.kvm/out \
  --token-file ~/.kvm/mcp-token --port 8766
```

Add it to your agent. Claude Code:

```bash
claude mcp add --transport http agent-kvm http://127.0.0.1:8766/mcp \
  --header "Authorization: Bearer $(cat ~/.kvm/mcp-token)"
```

Codex, in `~/.codex/config.toml`. The token comes from an environment variable, so it never has to sit in the file:

```toml
[mcp_servers.agent-kvm]
url = "http://127.0.0.1:8766/mcp"
bearer_token_env_var = "AGENT_KVM_TOKEN"
```

To let the agent act, restart the server with a time window. Input works until that time, then the server goes back to observing:

```bash
node apps/kvm/kvm-mcp.mjs --ocr apps/kvm/bin/kvm-ocr --output ~/.kvm/out \
  --token-file ~/.kvm/mcp-token --port 8766 --allow-hid --window-ends 2026-12-01T18:00:00Z
```

Try it on a machine you can afford to lose: ask the agent to call `kvm_observe`, then `kvm_ocr`, then `kvm_click_text` on a visible button.

The full guide, including what to do when something fails, is in [docs/guide/SETUP.md](docs/guide/SETUP.md) and [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## What you need

Two things: a way to get the target's screen, and a way to send it keyboard and mouse input. No particular KVM, no particular Mac, no GPU.

| | Requirement | What we tested on |
|---|---|---|
| KVM | anything that provides frames and input | GL.iNet Comet GL-RM1, 1080p60 |
| Target | a display output and a USB port | Mac Studio (M2 Ultra) |
| Server | a Mac with Node 20+, because OCR uses Apple's Vision | Apple Silicon Mac |
| Detector | any CPU or GPU with PyTorch | AMD Strix Halo integrated GPU |

Other ways to provide frames and input, and which are built, are in [docs/spec/DEVICE.md](docs/spec/DEVICE.md). A PiKVM should work because it runs the same kvmd software, but that is untested.

## Passwords and login screens

The agent never sees a password. It names one by a reference such as `target-login`, and the server types it only if the screen it just read shows the prompt you specified. The value is never returned, never logged, and every use is written to an audit file.

```
agent: kvm_type_secret { receipt, ref: "target-login" }
          |
          v
  server reads ~/.kvm/secrets/target-login            (mode 0600)
  server reads ~/.kvm/secrets/target-login.policy.json (requireText: ["Password"])
  server OCRs the receipt's frame: is "Password" on screen?
          |                                   |
          no: refused                         yes: types the value over USB
                                              |
                                    result: { sent: true, ref: "target-login" }
                                    audit:  time, ref, session. Never the value
```

What is enforced in code, what is only guidance, and what is not covered yet: [docs/guide/SECRETS.md](docs/guide/SECRETS.md) and [docs/SECURITY.md](docs/SECURITY.md).

## Measured

Measured on a Mac against a GL.iNet Comet capturing 1920x1080. Warm figures are the floor of repeated runs.

| Step | Time |
|---|---|
| Capture one frame | 101 to 207 ms |
| Type 8 characters | 125 ms |
| OCR, whole frame | 693 to 1088 ms |
| One verified click (observe, click, check the result) | 908 to 976 ms |
| A local vision-language model answering one question about the screen | 25 to 27 s |

The last row is why a small detector exists. See [docs/experiments](docs/experiments/2026-11-26-finetune-and-weight-edit/RESULTS.md).

## The control detector

OCR finds anything with text on it. It misses icons, disclosure triangles and empty text fields. For those there is a small object detector (D-FINE small, Apache-2.0) that finds four kinds of control in a screenshot.

It was trained on public data, then on real frames captured through the KVM from one Mac, and scored on apps it never saw:

| Model | Finds | Of its boxes that are right |
|---|---|---|
| Public data only | 2.7% | |
| Public data, then fine-tuned on real frames | **86.2%** | at least 70% |
| The same fine-tune, with its weight change replaced by a random step of the same size | 0.4% | |
| UI-DETR-1, an existing open detector, untrained on our frames | 51.6% at its loosest threshold | 13.9% |

Two things we tried did not help. Editing the weights directly scored below the plain fine-tune, whether by interpolating, extrapolating or averaging. And starting from an existing detector found only half the controls. The gain comes from fine-tuning on real screens. The study is preregistered and every arm is reported: [docs/experiments](docs/experiments/2026-11-26-finetune-and-weight-edit/RESULTS.md).

**The detector is not yet called by the server.** It is scored offline. Wiring it in is the next piece of work.

## How far each claim has climbed

| Claim | Evidence |
|---|---|
| The server starts, refuses an unauthenticated call, lists its tools | 552 Node tests with fake devices |
| It reads a real screen through a real KVM | `npm run smoke` on a GL.iNet Comet: 63 lines of text from one 1920x1080 frame in 6.1 s |
| It clicks and verifies the result on a real machine | a two-step run on a Mac: 908 to 976 ms per verified step |
| The detector finds controls | 54 real frames, every frame scored by a model that never trained on its app |
| The detector runs inside the server | not built |
| Another KVM, another target, another operating system | untested |

## Status

Released under Apache-2.0. Working and tested on one KVM and one Mac. The design puts no limit on the KVM or the target. We have only one of each to try it on, so reports from other hardware are welcome.

Not built yet: the detector inside the server, a non-macOS OCR backend (so today the server host must be a Mac), VNC, a capture card with a USB HID emulator, and driving a KVM's own web viewer.

## Where this came from

Parts of agent-kvm were extracted from Horde, a separate project of ours for running a fleet of machines, which will be open-sourced later. agent-kvm builds and runs without it. <!-- public-ok -->

## License

[Apache-2.0](LICENSE)

<p align="center"><sub>Made by <a href="https://boracode.ai">Boracode Lab</a> in Kampala.</sub></p>
