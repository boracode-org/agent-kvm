# Set up agent-kvm

This guide takes you from a clone to an agent that can read a screen through a KVM and, when you allow it, click and type. About 15 minutes, most of it waiting for installs.

You need:

- a Mac with Node 20 or newer, to run the server (OCR uses Apple's Vision framework);
- a KVM that provides the target's screen and a USB keyboard and mouse. The steps assume one with the kvmd API, such as a GL.iNet Comet or a PiKVM. Only the GL.iNet Comet (GL-RM1) has been tested;
- a target with a display output and a USB port. Use one you can afford to lose the first time;
- an MCP client, such as Claude Code or Codex.

If something fails, each step names what to check. [TROUBLESHOOTING.md](../TROUBLESHOOTING.md) has the full list.

## 1. Install and test

```bash
git clone https://github.com/boracode-org/agent-kvm.git
cd agent-kvm
npm install
make -C apps/kvm
npm test
```

`make` builds `apps/kvm/bin/kvm-ocr`, a small Swift program that reads text from an image with Apple's Vision. It needs the Xcode command line tools (`xcode-select --install`) and nothing from the network.

`npm test` runs the whole suite with fake devices. It needs no KVM. It ends with `pass 552` and `fail 0`; about 16 tests skip, because they need a real KVM or a browser.

Check: `ls apps/kvm/bin/kvm-ocr` prints a path.

## 2. Point it at the KVM

agent-kvm reads its settings from `~/.kvm`. It never takes the password from a flag or an environment variable, so the password cannot appear in a process list.

```bash
mkdir -m 700 -p ~/.kvm
echo glkvm.local > ~/.kvm/host.txt
```

Put the KVM's web password in `~/.kvm/pass.txt` and protect it:

```bash
chmod 600 ~/.kvm/pass.txt
```

`glkvm.local` is the name a GL.iNet Comet answers to out of the box. Use your KVM's address. A bare name is better than an IP: an address given by DHCP changes, and a stale one in `host.txt` is ignored in favour of the default.

Check: `ls -l ~/.kvm` shows `-rw-------` for `pass.txt`. The server refuses a password file that group or others can read.

## 3. Pin the KVM's certificate

```bash
node apps/kvm/kvm-session.mjs info
```

This is the only command that creates a certificate pin. It connects once, records the KVM's TLS certificate fingerprint, and prints the device state. Every later connection refuses to send the password to a KVM whose certificate does not match.

Check: the output includes a line `cert pin` followed by a fingerprint, not `not pinned`.

## 4. Check that you can see the target

```bash
node apps/kvm/kvm-session.mjs screenshot screen.jpg
open screen.jpg
```

Look at the picture. It should be the target's screen. Then run the end-to-end check that an agent would make:

```bash
npm run smoke
```

This starts the MCP server with observation only, connects to it as an MCP client, calls `kvm_observe` and `kvm_ocr`, prints how many lines of text it read, and stops. It sends no input.

Check: the last line is `done: read-only smoke passed`. On our setup it read 63 lines of text from a 1920x1080 frame and took 6.1 seconds.

## 5. Make a token

The server accepts requests only with a bearer token. Make one and keep it private:

```bash
head -c 32 /dev/urandom | xxd -p -c 64 > ~/.kvm/mcp-token
chmod 600 ~/.kvm/mcp-token
```

Check: `wc -c ~/.kvm/mcp-token` prints 65 (64 characters and a newline).

## 6. Start the server, observation only

```bash
mkdir -m 700 -p ~/.kvm/out
node apps/kvm/kvm-mcp.mjs --ocr apps/kvm/bin/kvm-ocr --output ~/.kvm/out \
  --token-file ~/.kvm/mcp-token --port 8766
```

It prints `KVM MCP listening on port 8766`. It listens on `127.0.0.1` only, so no other machine can reach it.

Leave it running in one terminal and open another for the next steps.

## 7. Add it to your agent

The server speaks streamable HTTP at `http://127.0.0.1:8766/mcp`. Every request carries the token as a bearer header.

### Claude Code

```bash
claude mcp add --transport http agent-kvm http://127.0.0.1:8766/mcp \
  --header "Authorization: Bearer $(cat ~/.kvm/mcp-token)"
```

Or in a project's `.mcp.json`. The `type` field is required: without it Claude Code reads the entry as a local process and skips it.

```json
{
  "mcpServers": {
    "agent-kvm": {
      "type": "http",
      "url": "http://127.0.0.1:8766/mcp",
      "headers": { "Authorization": "Bearer ${AGENT_KVM_TOKEN}" }
    }
  }
}
```

### Codex

In `~/.codex/config.toml`. Codex reads the token from an environment variable, so it does not have to be in the file:

```toml
[mcp_servers.agent-kvm]
url = "http://127.0.0.1:8766/mcp"
bearer_token_env_var = "AGENT_KVM_TOKEN"
```

Then export it in the shell you start Codex from:

```bash
export AGENT_KVM_TOKEN="$(cat ~/.kvm/mcp-token)"
```

### Any other MCP client

Add a streamable HTTP server with the URL above and the header `Authorization: Bearer <contents of ~/.kvm/mcp-token>`. If the client asks for a transport, choose "streamable HTTP", not SSE and not stdio.

Check: in your agent, list the MCP tools. You should see `kvm_observe`, `kvm_ocr`, `kvm_watch_screen` and `kvm_wait_for_text`.

## 8. Read the screen

Ask the agent to look at the screen and tell you what is on it. The agent calls `kvm_observe` to capture a frame and `kvm_ocr` to read its text.

Nothing can be clicked yet. There are no input tools.

## 9. Open an input window

When you want the agent to act, restart the server with a window. Input tools exist only inside it.

```bash
node apps/kvm/kvm-mcp.mjs --ocr apps/kvm/bin/kvm-ocr --output ~/.kvm/out \
  --token-file ~/.kvm/mcp-token --port 8766 --allow-hid --window-ends 2026-12-01T18:00:00Z
```

`--window-ends` is a time in UTC. After that moment the server refuses input and goes back to observing. Start with a short window, 10 or 15 minutes, and watch the target's screen while the agent works.

Check: the agent's tool list now also includes `kvm_click_text`, `kvm_run`, `kvm_click`, `kvm_type`, `kvm_press_keys`, `kvm_scroll` and `kvm_type_secret`.

## 10. Make one click

Ask the agent to click a visible button by its text. It calls `kvm_observe`, then `kvm_click_text` with the text and an `expect_text` to confirm the result.

The click is refused, not sent, if the screen changed between the observation and the press. That is the rule the whole server is built around: every action is tied to the frame it was planned on.

## Next

- [TOOLS.md](../TOOLS.md): every tool, its parameters and what it returns.
- [SECRETS.md](SECRETS.md): storing a password so the agent can type it without seeing it.
- [DEVICE.md](../spec/DEVICE.md): other ways to provide frames and input.
- [TROUBLESHOOTING.md](../TROUBLESHOOTING.md): when a step fails.

## What this does not do yet

- OCR needs macOS, so a Linux or Windows host cannot run the server today.
- The control detector is not part of the server.
- Only the GL.iNet GL-RM1 has been tested.
- `kvm_watch_screen` pushes notifications over the open MCP stream. A client that ignores server notifications will not show them.

## Where this came from

Parts of agent-kvm were extracted from Horde, a separate project of ours for running a fleet of machines, which will be open-sourced later. agent-kvm does not need Horde to build or run. <!-- public-ok -->
