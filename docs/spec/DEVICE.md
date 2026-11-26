# What agent-kvm needs from a device

agent-kvm needs two things from the machine it drives: a way to see the screen and a way to send keyboard and mouse input. It does not care which computer is on the other end, which KVM provides the picture, or how much memory the host has.

## The contract

A device is any object with these methods. The MCP server takes one as `device`, and the tests use a fake one.

| Method | Returns | Meaning |
|---|---|---|
| `snapshot()` | a JPEG or PNG buffer | one fresh frame of the target's screen |
| `openHid()` | `{ send(event), close() }` | a channel for keyboard and absolute-mouse events |
| `token` | truthy when authenticated | the device session is ready |

Everything else (OCR, the detector, frame receipts, the stale-frame refusal, secrets, the audit log) is built on these, so it works the same for every device.

## Ways to provide it

| Route | Frames | Input | Status |
|---|---|---|---|
| A KVM with the kvmd API (GL.iNet Comet, PiKVM, BliKVM) | `GET /api/streamer/snapshot` | `POST /api/hid/print` for text and the `/api/ws` WebSocket for keys and mouse, after `POST /api/auth/login` (read in `apps/kvm/lib/client.mjs`) | GL.iNet GL-RM1 tested. GL.iNet runs kvmd, the PiKVM software, so PiKVM and BliKVM should work but are untested. |
| A KVM's own web viewer in a browser | screenshots of the viewer page | the viewer's own keyboard and mouse | untested for KVM viewers. The browser driver (`--chrome`, `--document`) exists for approved web pages. This route needs no KVM API and no KVM login by the agent: the operator signs in once. |
| A capture card plus a USB HID emulator | UVC capture (AVFoundation or V4L2) | a microcontroller that acts as a USB keyboard and mouse | not built |
| VNC or RFB | framebuffer updates | RFB key and pointer events | not built |
| The local screen, for testing | the OS screenshot API | OS input events | not built |
| NanoKVM, JetKVM | MJPEG or WebRTC | their own APIs | not built |

## What the target can be

Anything with a display output and a USB port: a Mac, a Windows or Linux PC, a server in BIOS or an installer. The detector was trained on macOS screens, so its numbers hold for macOS. Other systems are untested for detection. OCR and the guarded input tools do not depend on the target's OS.

## What the host running the server needs

Node 20 or newer. OCR currently uses Apple's Vision framework, so today the server host must be a Mac (any Apple Silicon or Intel Mac on a recent macOS). A non-Mac OCR backend is planned and not built. The detector runs with PyTorch on any CPU or GPU, and is not part of the server yet.

## What we learned from others

- The kvmd HTTP API documented by [PiKVM](https://docs.pikvm.org/api/) is the closest thing to a common KVM interface.
- [kvm-pilot](https://github.com/DustinTrap/kvm-pilot) (Apache-2.0) uses a driver plugin per device, a fake driver for tests, and a read-only, dry-run, allow trust ladder. agent-kvm's fake device in tests is the same idea.
- [agentkvm](https://github.com/mahseven/agentkvm) refuses an action unless a look happened in the last 60 seconds. agent-kvm's single-use frame receipts are a stricter form of the same guard.
