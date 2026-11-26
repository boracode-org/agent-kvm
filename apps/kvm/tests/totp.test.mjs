import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { totpCode, readSecret, readPolicy, SecretRefError } from "../lib/secret-store.mjs";

// RFC 6238 appendix B, SHA-1, secret "12345678901234567890" (base32 below). The RFC lists 8 digits; the 6-digit codes are their last six.
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("TOTP matches the RFC 6238 test vectors", () => {
  assert.equal(totpCode(SEED, 59_000), "287082");
  assert.equal(totpCode(SEED, 1_111_111_109_000), "081804");
  assert.equal(totpCode(SEED, 1_234_567_890_000), "005924");
  assert.equal(totpCode(SEED, 2_000_000_000_000), "279037");
});

test("the code is stable inside a 30 s window and changes at the boundary; lowercase and padding are accepted", () => {
  assert.equal(totpCode(SEED, 30_000), totpCode(SEED, 59_999));
  assert.notEqual(totpCode(SEED, 59_999), totpCode(SEED, 60_000));
  assert.equal(totpCode(SEED.toLowerCase() + "====", 59_000), "287082");
});

test("a bad seed or an unsupported algorithm is refused without echoing the seed", () => {
  assert.throws(() => totpCode("not base32!", 0), (e) => e instanceof SecretRefError && !/not base32/.test(e.message));
  assert.throws(() => totpCode("", 0), SecretRefError);
});

function store(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kvm-totp-"));
  fs.chmodSync(dir, 0o700);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body, { mode: 0o600 });
  return dir;
}

test("a secret holding a TOTP seed is typed as the current code, never as the seed", () => {
  const dir = store({ "github-otp": `totp:${SEED}\n`, "github-otp.policy.json": JSON.stringify({ requireText: ["Authentication code"] }) });
  const value = readSecret("github-otp", dir, { now: 40_000 }); // same 30 s window as the RFC vector at T=59
  assert.equal(value, "287082");
  assert.notEqual(value, SEED);
  assert.deepEqual(readPolicy("github-otp", dir).requireText, ["Authentication code"], "the screen policy still gates it");
});

test("an otpauth:// URI works, and only SHA-1 / 6 digits / 30 s are accepted", () => {
  const ok = store({ a: `otpauth://totp/Acme:ron?secret=${SEED}&issuer=Acme&digits=6&period=30\n` });
  assert.equal(readSecret("a", ok, { now: 40_000 }), "287082");
  for (const query of ["algorithm=SHA256", "digits=8", "period=60"]) {
    const bad = store({ b: `otpauth://totp/x?secret=${SEED}&${query}\n` });
    assert.throws(() => readSecret("b", bad, { now: 0 }), SecretRefError, query);
  }
});

test("near the end of a window the next window's code is used, so it is still valid when the page checks it", () => {
  const dir = store({ x: `totp:${SEED}\n` });
  assert.equal(readSecret("x", dir, { now: 10_000 }), totpCode(SEED, 10_000), "20 s left: this window's code");
  assert.equal(readSecret("x", dir, { now: 28_400 }), totpCode(SEED, 28_400), "1.6 s left: still this window");
  assert.equal(readSecret("x", dir, { now: 28_600 }), totpCode(SEED, 30_000), "1.4 s left: take the next code");
  assert.equal(readSecret("x", dir, { now: 29_800 }), totpCode(SEED, 30_000));
});

test("a plain password secret is unchanged", () => {
  const dir = store({ pw: "hunter2\n" });
  assert.equal(readSecret("pw", dir), "hunter2");
});
