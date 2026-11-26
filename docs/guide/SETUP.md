# Set up agent-kvm

You need a Mac with Node 20 or newer to run the server, and a KVM that gives you the target's screen and a USB keyboard and mouse. The steps use a kvmd KVM such as a GL.iNet Comet. Other routes are in [the device spec](../spec/DEVICE.md).

1. Install and test:

   ```
   npm install
   make -C apps/kvm
   npm test
   ```

   `make` builds `apps/kvm/bin/kvm-ocr`, the OCR helper that uses Apple's Vision framework. `npm test` runs the whole suite with fake devices and needs no KVM. Expect 0 failures.
2. Tell it where the KVM is. Put the host name in `~/.kvm/host.txt` (for example `glkvm.local`) and the KVM's web password in `~/.kvm/pass.txt`. Set `chmod 600 ~/.kvm/pass.txt`, or the server refuses to read it. There is no password flag or environment variable, so the password never appears in a process list.
3. Pin the KVM's certificate once: `node apps/kvm/kvm-session.mjs info`.
4. Check you can see the target: `node apps/kvm/kvm-session.mjs screenshot screen.jpg`, then open the file. Then run `npm run smoke`: it starts the MCP server with observation only, calls `kvm_observe` and `kvm_ocr` as a client would, and stops. It sends no input. On our setup it read 63 lines of text from a 1920x1080 frame and finished in about 6 seconds.
5. Make a token for the agent: write 32 or more random letters and digits to a file with mode 0600.
6. Create a private output folder (`mkdir -m 700 -p ~/.kvm/out`), then start the server, observation only:

   ```
   node apps/kvm/kvm-mcp.mjs --ocr "$PWD/apps/kvm/bin/kvm-ocr" --output "$HOME/.kvm/out" --token-file "$HOME/.kvm/mcp-token" --port 8766
   ```

   It listens on loopback only. Every request needs `Authorization: Bearer <token>`. The endpoint is `http://127.0.0.1:8766/mcp`.
7. To let the agent click and type, add `--allow-hid --window-ends 2026-12-01T18:00:00Z`. Input works until that time, then the server goes back to observing.
8. Add it to your agent as a streamable HTTP MCP server at that URL with that header. We have run it with our own MCP client config. A per-client recipe (Claude Code, Codex, Cursor) is not written yet.
9. Try it on a throwaway target: `kvm_observe`, then `kvm_ocr`, then `kvm_click_text` on a visible button.

## What this does not do yet

- OCR needs macOS. A Linux or Windows host cannot run the server today.
- The control detector is not part of the server.
- Only the GL.iNet GL-RM1 has been tested.

## Where this came from

Parts of agent-kvm were extracted from Horde, a separate project of ours for running a fleet of machines, which will be open-sourced later. agent-kvm does not need Horde to build or run. <!-- public-ok -->
