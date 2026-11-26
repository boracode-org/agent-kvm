# agent-kvm

Let an AI agent see and drive a computer through a KVM: it reads the screen from captured video and sends keyboard and mouse input over USB, with no software on the target. Every action is tied to the frame it was planned on, and is refused if the screen has changed.

It needs a way to get the target's screen and a way to send it input, nothing more (see [the device spec](docs/spec/DEVICE.md)). It has been tested with a GL.iNet Comet (GL-RM1) and a Mac target.

## Quick start

```
npm install
make -C apps/kvm      # OCR helper; needs macOS
npm test              # fake devices, no KVM needed
```

Then follow [the setup guide](docs/guide/SETUP.md) to point it at a KVM and add it to your agent. How passwords and login screens are handled is in [secrets](docs/guide/SECRETS.md), and what you need versus what we tested on is in [hardware](docs/guide/HARDWARE.md).

## What is in it

| Path | What |
|---|---|
| `apps/kvm/kvm-mcp.mjs` | The MCP server: observe, OCR, guarded click, type, keys, scroll, verified multi-step runs, secret typing |
| `apps/kvm/lib/` | The device client (kvmd API), frame receipts, OCR, secret store, input guards |
| `companion/` | Optional Mac app that serves the target's accessibility tree, read-only, when the owner allows it |
| `scripts/ui_eval/` | The control detector: labelling, scoring, cross-validation, training |
| `docs/experiments/` | Preregistered experiments with their results |

## Results so far

On 54 labelled real frames from one Mac, scored with app-grouped cross-validation at IoU 0.5 and confidence 0.5, the detector finds controls with recall 0.933 and precision 0.865 over the whole screen, and 0.857 and 0.719 in the content area. All frames come from one Mac, and a second labeller moved the content-area precision to 0.670. The detector is not yet part of the server.

## Where this came from

Parts of agent-kvm were extracted from Horde, a separate project of ours for running a fleet of machines, which will be open-sourced later. agent-kvm builds and runs without it. <!-- public-ok -->

## Tests

```
npm test                                   # MCP server and device code, 568 tests
python3 -m pytest -q scripts/ui_eval       # detector tools
```
