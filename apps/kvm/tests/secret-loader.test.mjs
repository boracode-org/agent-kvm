/**
 * The secret loader is the security boundary of this tool, so it gets the
 * strictest tests: the password must load correctly, a loose-permission file
 * must be refused, and NOTHING may reach stdout, stderr, or an error message.
 *
 * Run: node --test apps/kvm/tests/
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PASSWORD = "correct-horse-battery-staple-9271";

/** Build a throwaway ~/.kvm with a given password-file mode. */
function makeKvmDir(mode = 0o600, { password = PASSWORD, user, host } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kvm-test-"));
  fs.writeFileSync(path.join(dir, "pass.txt"), `${password}\n`, { mode });
  fs.chmodSync(path.join(dir, "pass.txt"), mode);
  if (user !== undefined) fs.writeFileSync(path.join(dir, "user.txt"), `${user}\n`);
  if (host !== undefined) fs.writeFileSync(path.join(dir, "host.txt"), `${host}\n`);
  return dir;
}

/**
 * Import config.mjs with KVM_DIR pointed at a fixture, capturing everything the
 * module writes to stdout/stderr during load and use. A cache-busting query
 * string is required because ESM modules are cached per-specifier and KVM_DIR
 * is read at module scope.
 */
async function withConfig(dir, env, fn) {
  const originalDir = process.env.KVM_DIR;
  const originalUser = process.env.KVM_USER;
  const originalHost = process.env.KVM_HOST;
  process.env.KVM_DIR = dir;
  if (env?.KVM_USER === undefined) delete process.env.KVM_USER;
  else process.env.KVM_USER = env.KVM_USER;
  if (env?.KVM_HOST === undefined) delete process.env.KVM_HOST;
  else process.env.KVM_HOST = env.KVM_HOST;

  const written = [];
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk, ...rest) => {
    written.push(String(chunk));
    return outWrite(chunk, ...rest);
  };
  process.stderr.write = (chunk, ...rest) => {
    written.push(String(chunk));
    return errWrite(chunk, ...rest);
  };

  try {
    const config = await import(`../lib/config.mjs?case=${encodeURIComponent(dir)}`);
    return await fn(config, written);
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
    if (originalDir === undefined) delete process.env.KVM_DIR;
    else process.env.KVM_DIR = originalDir;
    if (originalUser === undefined) delete process.env.KVM_USER;
    else process.env.KVM_USER = originalUser;
    if (originalHost === undefined) delete process.env.KVM_HOST;
    else process.env.KVM_HOST = originalHost;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("loads the password from a 0600 file", async () => {
  await withConfig(makeKvmDir(0o600), {}, (config) => {
    assert.equal(config.loadPassword(), PASSWORD);
  });
});

test("loading the password prints nothing to stdout or stderr", async () => {
  await withConfig(makeKvmDir(0o600), {}, (config, written) => {
    config.loadPassword();
    assert.deepEqual(written, [], "the secret loader must be completely silent");
  });
});

test("refuses a group- or world-readable password file", async () => {
  await withConfig(makeKvmDir(0o644), {}, (config) => {
    assert.throws(() => config.loadPassword(), /must be 0600/);
  });
});

test("the refusal message never contains the password", async () => {
  await withConfig(makeKvmDir(0o644), {}, (config) => {
    try {
      config.loadPassword();
      assert.fail("expected a refusal");
    } catch (error) {
      assert.ok(!error.message.includes(PASSWORD), "error message leaked the secret");
      assert.ok(!String(error.stack).includes(PASSWORD), "stack trace leaked the secret");
    }
  });
});

test("refuses a missing password file with actionable guidance", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kvm-test-"));
  await withConfig(dir, {}, (config) => {
    assert.throws(() => config.loadPassword(), /not found/);
  });
});

test("refuses an empty password file", async () => {
  await withConfig(makeKvmDir(0o600, { password: "" }), {}, (config) => {
    assert.throws(() => config.loadPassword(), /empty/);
  });
});

test("redact scrubs the loaded secret from arbitrary strings", async () => {
  await withConfig(makeKvmDir(0o600), {}, (config) => {
    config.loadPassword();
    const leaky = `POST failed for user=admin passwd=${PASSWORD} retrying`;
    const safe = config.redact(leaky);
    assert.ok(!safe.includes(PASSWORD));
    assert.match(safe, /<REDACTED>/);
  });
});

test("redact scrubs every occurrence, not just the first", async () => {
  await withConfig(makeKvmDir(0o600), {}, (config) => {
    config.loadPassword();
    const safe = config.redact(`${PASSWORD} and again ${PASSWORD}`);
    assert.ok(!safe.includes(PASSWORD));
    assert.equal(safe.split("<REDACTED>").length - 1, 2);
  });
});

test("username defaults to admin and is overridable by file and env", async () => {
  await withConfig(makeKvmDir(0o600), {}, (config) => {
    assert.equal(config.loadUser(), "admin");
  });
  await withConfig(makeKvmDir(0o600, { user: "operator" }), {}, (config) => {
    assert.equal(config.loadUser(), "operator");
  });
  await withConfig(makeKvmDir(0o600, { user: "operator" }), { KVM_USER: "envuser" }, (config) => {
    assert.equal(config.loadUser(), "envuser", "env must win over the file");
  });
});

test("host defaults to glkvm.local and never hardcodes an IP", async () => {
  await withConfig(makeKvmDir(0o600), {}, (config) => {
    const { host, baseUrl } = config.loadHost();
    assert.equal(host, "glkvm.local");
    assert.equal(baseUrl, "https://glkvm.local");
  });
});

test("host override accepts a bare host or a full URL", async () => {
  await withConfig(makeKvmDir(0o600, { host: "https://kvm.example/" }), {}, (config) => {
    assert.equal(config.loadHost().baseUrl, "https://kvm.example");
  });
  await withConfig(makeKvmDir(0o600), { KVM_HOST: "192.0.2.9" }, (config) => {
    assert.equal(config.loadHost().baseUrl, "https://192.0.2.9");
  });
});

test("a literal IP left in host.txt is a stale DHCP lease and never overrides glkvm.local", async () => {
  await withConfig(makeKvmDir(0o600, { host: "192.0.2.208" }), {}, (config) => {
    assert.equal(config.loadHost().baseUrl, "https://glkvm.local");
  });
  await withConfig(makeKvmDir(0o600, { host: "https://192.0.2.208/" }), {}, (config) => {
    assert.equal(config.loadHost().host, "glkvm.local");
  });
  // An explicit environment override is a deliberate choice and still wins.
  await withConfig(makeKvmDir(0o600, { host: "192.0.2.208" }), { KVM_HOST: "192.0.2.9" }, (config) => {
    assert.equal(config.loadHost().host, "192.0.2.9");
  });
});

test("the source file contains no hardcoded IP address", async () => {
  // Repo rule: hosts resolve through config, never a literal address in code.
  const source = fs.readFileSync(new URL("../lib/config.mjs", import.meta.url), "utf8");
  assert.ok(!/\b\d{1,3}(\.\d{1,3}){3}\b/.test(source), "config.mjs must not hardcode an IP");
});
