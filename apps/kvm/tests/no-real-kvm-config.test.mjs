import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

// A test that constructs a KvmClient without a pin lookup reads the real ~/.kvm/cert.pin the moment it connects. Such a
// test passes on a machine that has pinned a KVM and fails on a clean one (GitHub CI, 2026-11-28: two tests in
// cached-session.test.mjs). This holds the whole suite to the rule, so a new test cannot reintroduce it.
//
// A client counts as isolated when the line that constructs it gives a pin lookup: `pinLookup` on the same line, a shared
// constant that carries one (`new KvmClient(PINNED)`), or the shared helper `testClient(...)` from fixtures/kvm-client.mjs.

const TESTS = new URL('./', import.meta.url);
const THIS_FILE = 'no-real-kvm-config.test.mjs';

function unguardedLines(text) {
  const pinnedConstants = new Set(
    [...text.matchAll(/const\s+([A-Z][A-Z0-9_]*)\s*=\s*\{[^}]*pinLookup[^}]*\}/g)].map((m) => m[1]),
  );
  return text.split('\n').flatMap((line, i) => {
    if (!/new KvmClient\(/.test(line) || /pinLookup/.test(line)) return [];
    return pinnedConstants.has(line.match(/new KvmClient\((\w+)\)/)?.[1]) ? [] : [i + 1];
  });
}

function usesBareConstruction(text) {
  return unguardedLines(text).length > 0;
}

const files = (await readdir(TESTS))
  .filter((name) => name.endsWith('.test.mjs') && name !== THIS_FILE)
  .sort();

for (const name of files) {
  const text = await readFile(new URL(name, TESTS), 'utf8');
  if (!/new KvmClient\(|testClient\(/.test(text)) continue;
  test(`${name}: every KvmClient has a pin lookup, so no test reads ~/.kvm`, () => {
    assert.ok(!usesBareConstruction(text), `line ${unguardedLines(text).join(', ')} constructs a KvmClient with no pin lookup`);
  });
}

test('the shared helper itself always supplies a pin lookup, even when a caller overrides other options', async () => {
  const { testClient } = await import('./fixtures/kvm-client.mjs');
  const client = testClient({ cachedOnly: false });
  assert.equal(typeof client.connect, 'function');
  const built = testClient({ pinLookup: () => null });
  // The lookup the helper passed is the one the client uses: an unpinned host is refused before any network call.
  await assert.rejects(built.ensureSession(), { code: 'KVM_CERT_UNPINNED' });
});

test('the guard itself flags a client with no pin lookup and accepts an isolated one', () => {
  assert.deepEqual(unguardedLines("const c = new KvmClient({ cachedOnly: true });"), [1]);
  assert.deepEqual(unguardedLines("const c = new KvmClient({ cachedOnly: true, pinLookup: () => 'AA:BB' });"), []);
  assert.deepEqual(unguardedLines("const PINNED = { cachedOnly: true, pinLookup: () => 'AA:BB' };\nconst c = new KvmClient(PINNED);"), []);
  // Importing the helper does not excuse a bare client elsewhere in the same file.
  const mixed = "import { testClient } from './fixtures/kvm-client.mjs';\nconst a = testClient();\nconst b = new KvmClient({});\n";
  assert.deepEqual(unguardedLines(mixed), [3]);
});
