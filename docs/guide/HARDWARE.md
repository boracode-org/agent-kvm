# Hardware: what you need, and what we tested on

## What you need

- **A way to see the target's screen and send it keyboard and mouse input.** Any KVM or capture route that provides both works in principle. The contract and the routes are in [the device spec](../spec/DEVICE.md).
- **A target with a display output and a USB port.** Any Mac or PC, including one sitting in a BIOS screen or an installer.
- **A Mac to run the server**, for now, because OCR uses Apple's Vision framework. Any recent Mac works. Memory and chip do not matter for the server.

Nothing here needs a particular KVM model, a particular Mac, or a GPU.

## What we tested on

These are the machines behind the numbers in our reports, so a reader can judge them. They are not requirements.

| Role | Machine |
|---|---|
| KVM | GL.iNet Comet GL-RM1 (Rockchip RV1126, 1 GB, firmware V1.10.1), capturing 1920x1080 at 60 fps |
| Target | Mac Studio (Apple M2 Ultra) on macOS 27.2 |
| Server and OCR host | an Apple Silicon Mac on macOS 26 |
| Detector training and timing | AMD Strix Halo integrated GPU (gfx1151), ROCm torch 2.9.1 |

Measured on that KVM: a screenshot takes 101 to 207 ms on a reused session. A verified click (observe, dispatch, read the result) took 908 to 976 ms per step in a two-step held-out run (`apps/kvm/tests/fixtures/kvm-heldout-dialog6-a-01.json`).

## Not tested

- Any KVM other than the GL-RM1, including PiKVM, which runs the same kvmd software.
- Driving a KVM through its own web viewer.
- Any target other than that Mac for detection. OCR and input do not depend on the target's OS.
- The detector on a Mac's GPU or Neural Engine, and anything on the KVM's own processor. The RV1126 chip is rated 2.0 TOPS for neural networks by CNX Software, but GL.iNet's datasheet lists no NPU.
