/**
 * Secrets by reference for typing into the physical target (Fleet Law 5).
 *
 * The agent names a secret (`target-login`); this module reads the value from a
 * private directory (default `$KVM_DIR/secrets`, 0700, files 0600) that the
 * operator or a secret manager fills. The value is returned only to the typing call and is
 * never echoed, logged or placed in an error message. Nobody types a secret by hand.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KVM_DIR } from './config.mjs';

export class SecretRefError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SecretRefError';
    this.code = 'KVM_SECRET_REF';
  }
}

const stateDir = () => process.env.KVM_DIR || KVM_DIR;
export const secretsDir = () => process.env.KVM_SECRETS_DIR || path.join(stateDir(), 'secrets');
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Deny by default: a secret is typeable only when `<ref>.policy.json` (0600, next to it) lists
 * `requireText`, words at least one of which must be visible on the observed screen
 * (for example a login prompt's "Password"). A secret with no policy cannot be typed anywhere.
 */
export function readPolicy(ref, dir = secretsDir()) {
  readSecret(ref, dir);
  const file = path.join(dir, `${ref}.policy.json`);
  let mode;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    throw new SecretRefError(`secret ${ref} has no policy: it is not allowed to be typed anywhere`);
  }
  if (mode & 0o077) throw new SecretRefError(`policy for ${ref} must be mode 0600`);
  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new SecretRefError(`policy for ${ref} is not valid JSON`);
  }
  const words = policy?.requireText;
  if (!Array.isArray(words) || !words.length || words.some((w) => typeof w !== 'string' || !w.trim() || w.length > 120)) {
    throw new SecretRefError(`policy for ${ref} needs a non-empty requireText list`);
  }
  // Exact line match by default: "Password" must be a whole OCR line, not a word inside a sentence or a URL.
  const match = policy.match === 'contains' ? 'contains' : 'exact';
  return { requireText: words, match };
}

/** Append-only record of each use: when, which reference, which MCP session. Never the value. */
export function auditSecretUse(ref, sessionId, dir = stateDir()) {
  const file = path.join(dir, 'secret-audit.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ref, session: sessionId ?? null })}\n`, { mode: 0o600 });
}

// ---- one-time codes (RFC 6238) -----------------------------------------------------------------------------------
// A secret whose file holds `totp:<base32 seed>` or an `otpauth://totp/...?secret=<base32>` URI is typed as the CURRENT
// code, computed here at the moment of typing. The seed never leaves this module and the code is never returned to a
// caller that could show it: the same rule as a password. Only SHA-1, 6 digits and a 30 s period are supported (what
// authenticator apps and nearly every site use); anything else is refused rather than guessed.

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const TOTP_PERIOD_S = 30;
const TOTP_NEAR_END_MS = 1500;

function base32Decode(text) {
  const clean = text.replace(/=+$/, "").replace(/\s+/g, "").toUpperCase();
  if (!clean || /[^A-Z2-7]/.test(clean)) throw new SecretRefError("the one-time-code seed is not valid base32");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

/** The 6-digit code for a base32 seed at `nowMs` (RFC 6238, HMAC-SHA1, 30 s). Errors never contain the seed. */
export function totpCode(seed, nowMs = Date.now()) {
  const key = base32Decode(String(seed));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / TOTP_PERIOD_S)));
  const mac = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(binary % 1_000_000).padStart(6, "0");
}

/** The seed from a stored value, or null when the value is an ordinary secret. Refuses unsupported parameters. */
function totpSeedFrom(value) {
  if (value.startsWith("totp:")) return value.slice(5).trim();
  if (!value.startsWith("otpauth://totp/")) return null;
  let url;
  try { url = new URL(value); } catch { throw new SecretRefError("the otpauth URI is not valid"); }
  const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toUpperCase();
  const digits = Number(url.searchParams.get("digits") ?? 6);
  const period = Number(url.searchParams.get("period") ?? TOTP_PERIOD_S);
  if (algorithm !== "SHA1" || digits !== 6 || period !== TOTP_PERIOD_S) throw new SecretRefError("only SHA-1, 6-digit, 30-second one-time codes are supported");
  const seed = url.searchParams.get("secret");
  if (!seed) throw new SecretRefError("the otpauth URI has no secret");
  return seed;
}

export function readSecret(ref, dir = secretsDir(), { now = Date.now() } = {}) {
  if (typeof ref !== 'string' || !REF.test(ref)) throw new SecretRefError('secret reference must be a plain name of 1-64 letters, digits, dot, dash or underscore');
  let dirMode;
  try {
    dirMode = fs.statSync(dir).mode & 0o777;
  } catch {
    throw new SecretRefError(`secret store not found: ${path.basename(dir)}`);
  }
  if (dirMode & 0o077) throw new SecretRefError('secret store directory must be mode 0700');
  const file = path.join(dir, ref);
  let mode;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    throw new SecretRefError(`secret reference not found: ${ref}`);
  }
  if (mode & 0o077) throw new SecretRefError(`secret file ${ref} must be mode 0600`);
  const value = fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  if (!value || value.length > 256 || /[^\x20-\x7e]/.test(value)) throw new SecretRefError(`secret ${ref} must be 1-256 printable ASCII characters`);
  const seed = totpSeedFrom(value);
  if (seed === null) return value;
  // Near the end of a window the code could expire before the page checks it: use the next window's code instead.
  const remainingMs = TOTP_PERIOD_S * 1000 - (now % (TOTP_PERIOD_S * 1000));
  return totpCode(seed, remainingMs < TOTP_NEAR_END_MS ? now + remainingMs : now);
}
