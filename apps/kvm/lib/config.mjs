/**
 * Configuration + secret loading for the GLKVM driver.
 *
 * SECRET CONTRACT (see apps/kvm/AGENTS.md):
 *   - The KVM password is read from ~/.kvm/pass.txt into process memory ONLY.
 *   - It is never printed, logged, placed in argv, or written anywhere.
 *   - Every human-readable string this module emits passes through `redact()`.
 *   - The file must be mode 0600; `loadPassword` refuses a world/group-readable file.
 */
import fs from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import os from "node:os";

export const KVM_DIR = process.env.KVM_DIR || path.join(os.homedir(), ".kvm");

const PASS_FILE = path.join(KVM_DIR, "pass.txt");
const USER_FILE = path.join(KVM_DIR, "user.txt");
const HOST_FILE = path.join(KVM_DIR, "host.txt");
export const SESSION_FILE = path.join(KVM_DIR, "session.json");

/** Strings that must never reach stdout/stderr. Populated as secrets are loaded. */
const SECRETS = new Set();

/** Register a value as secret so `redact` will scrub it from any output. */
export function registerSecret(value) {
  if (typeof value === "string" && value.length >= 4) SECRETS.add(value);
}

/**
 * Scrub every registered secret out of a string. Use on ALL error messages and
 * diagnostics before they are written to a stream, a file, or an exception.
 */
export function redact(input) {
  let out = String(input);
  for (const secret of SECRETS) out = out.split(secret).join("<REDACTED>");
  return out;
}

function readTrimmed(file) {
  return fs.readFileSync(file, "utf8").replace(/\r?\n$/, "").trim();
}

/**
 * Read the KVM password from ~/.kvm/pass.txt.
 *
 * Returns the secret. The caller must not log, print, or persist it.
 * Throws if the file is missing, empty, or has permissions looser than 0600.
 */
export function loadPassword() {
  let stat;
  try {
    stat = fs.statSync(PASS_FILE);
  } catch {
    throw new Error(
      `KVM password file not found: ${PASS_FILE}\n` +
        `Create it with:  install -m 600 /dev/null ${PASS_FILE}  then write the password into it.`,
    );
  }

  // 0o777 masks off the file-type bits; anything beyond owner rw is a refusal.
  const mode = stat.mode & 0o777;
  if (mode & 0o077) {
    throw new Error(
      `KVM password file ${PASS_FILE} is mode ${mode.toString(8).padStart(4, "0")}; ` +
        `it must be 0600. Fix with: chmod 600 ${PASS_FILE}`,
    );
  }

  const password = readTrimmed(PASS_FILE);
  if (!password) throw new Error(`KVM password file ${PASS_FILE} is empty.`);
  registerSecret(password);
  return password;
}

/**
 * Username for the KVM. Not a secret: the GLKVM web UI has no username field
 * and the SPA hardcodes "admin", but keep it configurable for other firmware.
 * Precedence: $KVM_USER > ~/.kvm/user.txt > "admin".
 */
export function loadUser() {
  if (process.env.KVM_USER) return process.env.KVM_USER.trim();
  try {
    const user = readTrimmed(USER_FILE);
    if (user) return user;
  } catch {
    /* file is optional */
  }
  return "admin";
}

/**
 * Base URL of the KVM. Never hardcode an IP (repo rule): mDNS name first,
 * then an operator-supplied override.
 * Precedence: $KVM_HOST > a host NAME in ~/.kvm/host.txt > "glkvm.local".
 * The appliance is DHCP and its address has drifted many times, so an IP
 * written to host.txt goes stale and silently breaks every tool (2026-11-23:
 * .208 recorded, appliance at .209). A literal IP in the file is ignored;
 * only an explicit $KVM_HOST can pin one.
 */
const stripScheme = (value) => value.replace(/^https?:\/\//, "").replace(/\/+$/, "");

export function loadHost() {
  let host = "glkvm.local";
  if (process.env.KVM_HOST) {
    host = stripScheme(process.env.KVM_HOST.trim());
  } else {
    try {
      const fromFile = stripScheme(readTrimmed(HOST_FILE) ?? "");
      if (fromFile && !isIP(fromFile.replace(/^\[|\]$/g, ""))) host = fromFile;
    } catch {
      /* file is optional */
    }
  }
  return { host, baseUrl: `https://${host}` };
}
