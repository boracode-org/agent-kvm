/**
 * GLKVM client — talks to the device's kvmd-derived REST + WebSocket API directly.
 *
 * Why not a browser: the GLKVM firmware (V1.10.1, RM1) exposes the same API its
 * own SPA uses. `GET /api/streamer/snapshot` returns the raw 1920x1080 HDMI
 * capture as JPEG in ~130 ms, which is both faster and more faithful than
 * screenshotting a WebRTC <video> element through Playwright. Driving the API
 * also keeps the password out of any browser trace, video, or storage-state file.
 *
 * Auth: POST /api/auth/login (form-encoded user/passwd) returns a session token
 * that is then sent as a `token` request header. The token is cached in
 * ~/.kvm/session.json (mode 0600) so repeated invocations skip the login round trip.
 */
import fs from "node:fs";
import https from "node:https";
import crypto from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  SESSION_FILE,
  loadHost,
  loadPassword,
  loadUser,
  redact,
  registerSecret,
} from "./config.mjs";
import { pinnedConnect, pinnedFingerprint } from "./tls-pin.mjs";

const DEFAULT_TIMEOUT_MS = 15000;

// UStreamer HTTP snapshot timestamps are seconds in the device's clock domain.
// Never subtract them from performance.now() (the client's monotonic clock).
function deviceTiming(res) {
  const timestamps = {};
  let available = false;
  let valid = true;
  const fields = [
    ['grab', 'grab-begin-timestamp', 'grab-timestamp'],
    ['encodeBegin', 'encode-begin-timestamp'],
    ['encodeEnd', 'encode-end-timestamp'],
    ['send', 'send-timestamp'],
  ];
  for (const [key, modern, legacy] of fields) {
    const primary = `x-ustreamer-${modern}`;
    const name = res.headers[primary] !== undefined || !legacy ? primary : `x-ustreamer-${legacy}`;
    const value = res.headers[name];
    if (value === undefined) continue;
    available = true;
    let occurrences = 0;
    for (let i = 0; i < (res.rawHeaders?.length ?? 0); i += 2) {
      if (res.rawHeaders[i].toLowerCase() === name) occurrences++;
    }
    if (occurrences > 1 || typeof value !== 'string'
      || !/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
      valid = false;
      continue;
    }
    timestamps[key] = Number(value);
  }
  const ordered = Object.values(timestamps);
  if (ordered.some((value, i) => i > 0 && value < ordered[i - 1])) valid = false;
  const result = { clock: 'device', available, timestamps, valid };
  if (valid) {
    const durations = {};
    for (const [key, begin, end] of [
      ['grabToEncode', 'grab', 'encodeBegin'], ['encode', 'encodeBegin', 'encodeEnd'],
      ['encodeToSend', 'encodeEnd', 'send'],
    ]) {
      if (timestamps[begin] !== undefined && timestamps[end] !== undefined) {
        const ms = (timestamps[end] - timestamps[begin]) * 1000;
        if (Number.isFinite(ms)) durations[key] = ms;
      }
    }
    if (Object.keys(durations).length) result.durationsMs = durations;
  }
  return result;
}

/**
 * The device's certificate is self-signed, so chain validation is replaced by
 * fingerprint pinning in `pinnedConnect` (see lib/tls-pin.mjs). A mismatched
 * certificate destroys the socket before the request is written.
 */
const agent = new https.Agent({ keepAlive: true, maxSockets: 4 });
agent.createConnection = (options) => pinnedConnect(options);

export class KvmError extends Error {
  constructor(message, { status = null, code = "KVM_ERROR" } = {}) {
    super(redact(message));
    this.name = "KvmError";
    this.status = status;
    this.code = code;
  }
}

function request(baseUrl, pathname, {
  method = "GET", headers = {}, body = null, timeoutMs = DEFAULT_TIMEOUT_MS, responseStream = false, signal, captureTiming = false,
} = {}) {
  const url = new URL(pathname, baseUrl);
  return new Promise((resolve, reject) => {
    const started = captureTiming ? performance.now() : undefined;
    const req = https.request(
      url,
      { method, agent, headers, timeout: timeoutMs, signal },
      (res) => {
        const received = captureTiming ? performance.now() : undefined;
        if (responseStream) {
          resolve(res);
          return;
        }
        const chunks = [];
        res.on("error", (err) => reject(new KvmError(`${method} ${pathname}: ${err.message}`, { code: "KVM_NETWORK" })));
        res.on("aborted", () => reject(new KvmError(`${method} ${pathname}: response aborted`, { code: "KVM_NETWORK" })));
        res.on("close", () => {
          if (!res.complete) reject(new KvmError(`${method} ${pathname}: response closed`, { code: "KVM_NETWORK" }));
        });
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const completed = captureTiming ? performance.now() : undefined;
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            ...(captureTiming ? { timing: {
              clientMs: { scope: 'final-response', requestToHeaders: received - started, headersToComplete: completed - received },
              device: deviceTiming(res),
            } } : {}),
          });
        });
      },
    );
    // Every failure path must terminate: no hang is acceptable in unattended use.
    req.on("timeout", () => {
      req.destroy(new KvmError(`timeout after ${timeoutMs}ms for ${method} ${pathname}`, { code: "KVM_TIMEOUT" }));
    });
    req.on("error", (err) => reject(new KvmError(`${method} ${pathname}: ${err.message}`, { code: "KVM_NETWORK" })));
    if (body) req.write(body);
    req.end();
  });
}

/** Pull the device's own error text out of a kvmd `{ok:false, result:{...}}` body. */
function describeError(body) {
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    return parsed?.result?.error_msg || parsed?.result?.error || body.toString("utf8").slice(0, 200);
  } catch {
    return body.toString("utf8").slice(0, 200);
  }
}

function readSession() {
  try {
    const raw = fs.readFileSync(SESSION_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.token === "string") {
      registerSecret(parsed.token);
      return parsed;
    }
  } catch {
    /* no usable cache */
  }
  return null;
}

function writeSession(session) {
  // Write with 0600 from the start: never create the file world-readable, even briefly.
  const tmp = `${SESSION_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, SESSION_FILE);
}

export class KvmClient {
  #cachedOnly;
  #pinLookup;

  constructor({ cachedOnly = false, pinLookup = pinnedFingerprint } = {}) {
    const { host, baseUrl } = loadHost();
    this.host = host;
    this.baseUrl = baseUrl;
    this.token = null;
    this.#cachedOnly = cachedOnly;
    this.#pinLookup = pinLookup;
  }

  #assertLoginAllowed() {
    if (this.#cachedOnly) {
      throw new KvmError('No valid stored KVM session. Operator authentication is required.', {
        code: 'KVM_SESSION_UNAVAILABLE',
      });
    }
  }

  /**
   * Establish a session. Reuses the cached token when it still validates, so the
   * common path costs one cheap GET instead of a full login.
   */
  async connect({ signal } = {}) {
    signal?.throwIfAborted();
    const cached = readSession();
    if (cached && cached.host === this.host && (await this.#tokenWorks(cached.token, signal))) {
      signal?.throwIfAborted();
      this.token = cached.token;
      return { reused: true };
    }
    signal?.throwIfAborted();
    this.#assertLoginAllowed();
    await this.login({ signal });
    return { reused: false };
  }

  /**
   * Operator-free session: reuse the cached token, else log in from
   * ~/.kvm/pass.txt. Cached-only clients refuse to log in silently in the
   * middle of a request; this is the explicit step their callers run first
   * (operator directive 2026-11-23: refresh must never need a human).
   * Real failures (network, wrong credentials) are not masked.
   */
  async ensureSession({ signal } = {}) {
    // Checked before ANY network contact: neither the cached token nor the
    // password goes to a host whose certificate is not already pinned. The TLS
    // layer enforces the same rule, so this is a fast, clear early refusal.
    if (!this.#pinLookup(this.host)) {
      throw new KvmError(
        `No pinned certificate for ${this.host}; pin it once with: node apps/kvm/kvm-session.mjs info`,
        { code: 'KVM_CERT_UNPINNED' },
      );
    }
    try {
      return await this.connect({ signal });
    } catch (error) {
      if (error?.code !== 'KVM_SESSION_UNAVAILABLE') throw error;
    }
    await this.login({ signal, unattended: true });
    return { reused: false };
  }

  async #tokenWorks(token, signal) {
    try {
      const res = await request(this.baseUrl, "/api/auth/check", { headers: { token }, timeoutMs: 5000, signal });
      return res.status === 200;
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }

  /**
   * Full login. The password is read here, held in a local, sent over TLS, and
   * never stored or logged. Only the returned session token is persisted.
   */
  async login({ signal, unattended = false } = {}) {
    signal?.throwIfAborted();
    if (!unattended) this.#assertLoginAllowed();
    const password = loadPassword();
    const body = new URLSearchParams({ user: loadUser(), passwd: password }).toString();

    const res = await request(this.baseUrl, "/api/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "content-length": Buffer.byteLength(body),
      },
      body,
      signal,
    });
    signal?.throwIfAborted();

    if (res.status === 401 || res.status === 403) {
      throw new KvmError("KVM rejected the credentials in ~/.kvm/pass.txt (HTTP " + res.status + ")", {
        status: res.status,
        code: "KVM_AUTH",
      });
    }
    if (res.status !== 200) {
      throw new KvmError(`login failed with HTTP ${res.status}`, { status: res.status, code: "KVM_AUTH" });
    }

    let token;
    try {
      const parsed = JSON.parse(res.body.toString("utf8"));
      token = parsed?.result?.token ?? parsed?.token;
    } catch {
      throw new KvmError("login response was not JSON", { code: "KVM_AUTH" });
    }
    if (!token) throw new KvmError("login response contained no session token", { code: "KVM_AUTH" });

    registerSecret(token);
    this.token = token;
    writeSession({ host: this.host, token, created: new Date().toISOString() });
  }

  /** Authenticated request that transparently re-logs-in once if the session expired. */
  async api(pathname, opts = {}) {
    opts.signal?.throwIfAborted();
    if (!this.token) await this.connect({ signal: opts.signal });
    opts.signal?.throwIfAborted();
    let res = await request(this.baseUrl, pathname, {
      ...opts,
      headers: { ...(opts.headers || {}), token: this.token },
    });
    opts.signal?.throwIfAborted();
    if (res.status === 401 || res.status === 403) {
      this.#assertLoginAllowed();
      await this.login({ signal: opts.signal });
      opts.signal?.throwIfAborted();
      res = await request(this.baseUrl, pathname, {
        ...opts,
        headers: { ...(opts.headers || {}), token: this.token },
      });
    }
    return res;
  }

  async json(pathname, opts = {}) {
    const res = await this.api(pathname, opts);
    if (res.status !== 200) throw new KvmError(`${pathname} returned HTTP ${res.status}`, { status: res.status });
    return JSON.parse(res.body.toString("utf8"));
  }

  /**
   * Raw JPEG of the current HDMI frame. This is the hot path.
   *
   * A 503 can mean an idle streamer, missing video or a mode change. The caller
   * can keep a video client attached while retrying a cold capture.
   */
  async snapshot({ retries = 2, retryDelayMs = 700, signal, captureTiming = false } = {}) {
    const started = captureTiming ? performance.now() : undefined;
    let attempts = 0;
    let res;
    for (let attempt = 0; attempt <= retries; attempt++) {
      signal?.throwIfAborted();
      attempts++;
      res = await this.api("/api/streamer/snapshot", { signal, ...(captureTiming ? { captureTiming: true } : {}) })
        .catch((error) => {
          signal?.throwIfAborted();
          throw error;
        });
      signal?.throwIfAborted();
      if (res.status !== 503) break;
      if (attempt < retries) await delay(retryDelayMs, undefined, { signal });
    }

    if (res.status === 503) {
      throw new KvmError(
        "no video signal from the target (streamer HTTP 503). The display may be asleep, or a " +
          "mode change is in flight. Capture again shortly and READ the image. Do NOT send input " +
          "to probe it: a wake key or a click IS input, and it can confirm or cancel an operator " +
          'dialog that is open on the console — see apps/kvm/AGENTS.md, "Input is refused by default".',
        { status: 503, code: "KVM_NO_SIGNAL" },
      );
    }
    if (res.status !== 200) throw new KvmError(`snapshot returned HTTP ${res.status}`, { status: res.status });
    const type = res.headers["content-type"] || "";
    if (!type.startsWith("image/")) throw new KvmError(`snapshot returned ${type}, not an image`);
    return captureTiming ? { jpeg: res.body, timing: {
      ...res.timing, snapshotMs: performance.now() - started, attempts,
    } } : res.body;
  }

  /** Subscribe without buffering; caller holds its existing video demand through startup. */
  async openVideo({ retryDelayMs = 700, signal } = {}) {
    signal?.throwIfAborted();
    if (!this.token) await this.connect({ signal });
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const response = await request(this.baseUrl, '/streamer/stream', {
        headers: { cookie: `auth_token=${encodeURIComponent(this.token)}` },
        timeoutMs: 8000, responseStream: true, signal,
      }).catch((error) => {
        signal?.throwIfAborted();
        throw error;
      });
      if (signal?.aborted) {
        response.destroy();
        signal.throwIfAborted();
      }
      const mediaType = (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (response.statusCode === 200 && mediaType === 'video/h264') return response;
      response.destroy();
      // A cold capture can briefly leave the appliance proxy without an upstream.
      if ((response.statusCode === 502 || response.statusCode === 503) && attempt < 2) {
        await delay(retryDelayMs, undefined, { signal });
        continue;
      }
      throw new KvmError(`shared H.264 stream unavailable (HTTP ${response.statusCode})`);
    }
  }

  /**
   * Type literal text on the remote machine via the device's HID "paste" path.
   * The text is sent as the request body, so it never appears in a URL or argv.
   */
  async print(text, { keymap = "en-us", signal } = {}) {
    // Keymap names are lowercase on this firmware ("en-us"); "en-US" is a 400.
    const body = Buffer.from(text, "utf8");
    const res = await this.api(`/api/hid/print?limit=0&keymap=${encodeURIComponent(keymap)}`, {
      method: "POST",
      headers: { "content-type": "text/plain", "content-length": body.length },
      body,
      timeoutMs: 60000,
      signal,
    });
    if (res.status !== 200) {
      throw new KvmError(`hid/print returned HTTP ${res.status}: ${describeError(res.body)}`, { status: res.status });
    }
  }

  /** Open the HID WebSocket used for individual key up/down events. */
  async openHid({ stream, signal } = {}) {
    signal?.throwIfAborted();
    if (!this.token) await this.connect({ signal });
    signal?.throwIfAborted();
    return KvmSocket.open(this.host, this.token, { stream, signal });
  }
}

/**
 * Minimal RFC6455 client over `tls.connect`.
 *
 * Written by hand rather than pulled from npm for two reasons: this repo's
 * Node code is zero-runtime-dependency, and a hand-rolled socket lets the
 * self-signed-certificate exemption stay scoped to this one connection instead
 * of being applied process-wide via NODE_TLS_REJECT_UNAUTHORIZED.
 */
export class KvmSocket {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.handlers = new Set();
    socket.on("data", (chunk) => this.#onData(chunk));
  }

  static async open(host, token, { timeoutMs = 10000, stream, signal } = {}) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString("base64");
      const socket = pinnedConnect({ host, port: 443, servername: isIP(host) ? undefined : host }, () => {
        if (signal?.aborted) return;
        socket.write(
          `GET /api/ws?auth_token=${encodeURIComponent(token)}${stream ? '&stream=1' : ''} HTTP/1.1\r\n` +
            `Host: ${host}\r\n` +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Key: ${key}\r\n` +
            "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });

      const timer = setTimeout(() => refuse(new KvmError("timed out opening the HID WebSocket", { code: "KVM_TIMEOUT" })), timeoutMs);
      const onAbort = () => refuse(signal.reason);
      const onClose = () => refuse(new KvmError("HID WebSocket closed during upgrade", { code: "KVM_WS" }));
      let pending = true;

      function finishOpening() {
        if (!pending) return false;
        pending = false;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        socket.removeListener("data", onHandshake);
        socket.removeListener("close", onClose);
        return true;
      }

      function refuse(error) {
        if (!finishOpening()) return;
        reject(error);
        socket.destroy();
      }

      let handshake = Buffer.alloc(0);
      function onHandshake(chunk) {
        handshake = Buffer.concat([handshake, chunk]);
        const end = handshake.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = handshake.subarray(0, end).toString("latin1");
        if (!/^HTTP\/1\.1 101/i.test(head)) {
          const status = head.split("\r\n")[0];
          refuse(new KvmError(`HID WebSocket upgrade refused: ${status}`, { code: "KVM_WS" }));
          return;
        }
        finishOpening();
        const ws = new KvmSocket(socket);
        const rest = handshake.subarray(end + 4);
        if (rest.length) ws.#onData(rest);
        resolve(ws);
      }

      socket.on("data", onHandshake);
      socket.once("close", onClose);
      socket.on("error", (err) => refuse(new KvmError(`HID WebSocket: ${err.message}`, { code: "KVM_WS" })));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  onMessage(fn) {
    this.handlers.add(fn);
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this.#readFrame();
      if (!frame) return;
      if (frame.opcode === 0x8) {
        this.close();
        return;
      }
      if (frame.opcode !== 0x1) continue;
      let parsed;
      try {
        parsed = JSON.parse(frame.payload.toString("utf8"));
      } catch {
        continue;
      }
      for (const fn of this.handlers) fn(parsed);
    }
  }

  /** Decode one server frame (server->client frames are never masked). */
  #readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const opcode = buf[0] & 0x0f;
    let length = buf[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < 4) return null;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return null;
      length = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    if (buf.length < offset + length) return null;
    const payload = buf.subarray(offset, offset + length);
    this.buffer = buf.subarray(offset + length);
    return { opcode, payload };
  }

  send(obj) {
    this.sendRaw(Buffer.from(JSON.stringify(obj), "utf8"), 0x1);
  }

  /**
   * Send a BINARY WebSocket frame (opcode 0x2).
   *
   * The firmware's own client encodes HID over the datachannel — and over the
   * API WebSocket as its fallback — as packed bytes (`Ps()` in the bundle),
   * not JSON: `[0, state, <name>…]` for a button, `[3, xHi, xLo, yHi, yLo]` for
   * an absolute move. Text frames (JSON) are what this client uses for keys and
   * moves; binary is how the vendor drives buttons.
   */
  sendBinary(bytes) {
    this.sendRaw(Buffer.from(bytes), 0x2);
  }

  sendRaw(payload, opcode) {
    if (this.socket.destroyed || !this.socket.writable || this.socket.writableEnded) {
      throw new KvmError("HID WebSocket is closed or not writable", { code: "KVM_WS" });
    }
    const mask = crypto.randomBytes(4);
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  close() {
    try {
      this.socket.end();
    } catch {
      /* already gone */
    }
  }
}
