/**
 * Certificate pinning for the GLKVM.
 *
 * The device is an appliance serving a self-signed certificate that cannot be
 * replaced with a CA-issued one, so ordinary chain validation can never pass.
 * Simply setting `rejectUnauthorized: false` would leave the login password
 * exposed to any machine that can answer on the KVM's address.
 *
 * Instead we do trust-on-first-use pinning: the first connection records the
 * SHA-256 fingerprint of the presented certificate in ~/.kvm/cert.pin (0600),
 * and every later connection must present exactly that certificate. The
 * connection is torn down on mismatch *before* the request body — and therefore
 * the password — is written.
 *
 * To re-pin after a legitimate firmware reset that regenerates the certificate,
 * delete ~/.kvm/cert.pin. Do that only when the change is expected.
 */
import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { KVM_DIR } from "./config.mjs";

const PIN_FILE = path.join(KVM_DIR, "cert.pin");

function readPins() {
  try {
    const pins = new Map();
    for (const line of fs.readFileSync(PIN_FILE, "utf8").split("\n")) {
      const [host, fingerprint] = line.trim().split(/\s+/);
      if (host && fingerprint) pins.set(host, fingerprint);
    }
    return pins;
  } catch {
    return new Map();
  }
}

function writePin(host, fingerprint) {
  const pins = readPins();
  pins.set(host, fingerprint);
  const body = [...pins].map(([h, f]) => `${h} ${f}`).join("\n") + "\n";
  fs.mkdirSync(KVM_DIR, { recursive: true });
  const tmp = `${PIN_FILE}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, PIN_FILE);
}

export class CertificatePinError extends Error {
  constructor(host, expected, actual) {
    super(
      `TLS certificate for ${host} does not match the pin in ${PIN_FILE}.\n` +
        `  expected ${expected}\n  received ${actual}\n` +
        "Refusing to send credentials. If the KVM's certificate was legitimately " +
        `regenerated (firmware reset), delete ${PIN_FILE} and re-pin.`,
    );
    this.name = "CertificatePinError";
    this.code = "KVM_CERT_PIN";
  }
}

export class CertificateUnpinnedError extends Error {
  constructor(host) {
    super(
      `No pinned TLS certificate for ${host}; refusing first contact. ` +
        "Pin it once, deliberately, with: node apps/kvm/kvm-session.mjs info",
    );
    this.name = "CertificateUnpinnedError";
    this.code = "KVM_CERT_UNPINNED";
  }
}

// Trust-on-first-use is OFF unless a caller explicitly turns it on, so no
// unattended path (MCP, video, cached-only, refresh) can ever create a pin.
let firstUsePinning = false;
export function allowFirstUsePinning(allowed) {
  firstUsePinning = allowed === true;
}

/**
 * `tls.connect` with fingerprint pinning. Chain validation is disabled (a
 * self-signed appliance certificate can never satisfy it) and replaced with an
 * exact-certificate check that runs at handshake time.
 */
export function pinnedConnect(options, onReady) {
  const host = options.host;
  const socket = tls.connect({ ...options, rejectUnauthorized: false }, () => {
    const cert = socket.getPeerCertificate();
    const actual = cert && cert.fingerprint256;
    if (!actual) {
      socket.destroy(new Error(`no certificate presented by ${host}`));
      return;
    }
    const expected = readPins().get(host);
    if (!expected) {
      if (!firstUsePinning) {
        socket.destroy(new CertificateUnpinnedError(host));
        return;
      }
      writePin(host, actual);
    } else if (expected !== actual) {
      socket.destroy(new CertificatePinError(host, expected, actual));
      return;
    }
    if (onReady) onReady(socket);
  });
  return socket;
}

/** Fingerprint currently pinned for a host, or null when not yet pinned. */
export function pinnedFingerprint(host) {
  return readPins().get(host) || null;
}
