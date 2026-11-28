import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// docs/guide/SECRETS.md says a test asserts that the client exposes no power control. Until 2026-11-27 no such test
// existed: the claim was true only because nobody had added the function. This makes it a rule the code enforces.
// The KVM's ATX header lets a caller start, stop and reset the target's power. A mistaken or hostile call there is the
// one input no later check can undo, so the public client must not contain the route at all.

const SOURCES = ['../lib/client.mjs', '../kvm-session.mjs', '../kvm-mcp.mjs', '../lib/virtual-media.mjs'];
// Every kvmd route that switches or resets power, and the words a wrapper would have to use.
const FORBIDDEN = [/streamer\/reset/, /\/atx\b/, /atx\/(on|off|click|reset)/i, /\bpower_(on|off|click|reset)\b/i, /gpio\/power/i];
const methodNames = (text) => [...text.matchAll(/^\s{2}(?:async\s+)?([a-zA-Z][\w]*)\s*\([^)]*\)\s*\{/gm)].map((m) => m[1]);
const powerMethods = (names) => names.filter((name) => /power|atx|reset|reboot|shutdown/i.test(name));

test('the guard itself catches a power route and a power method, so its silence means something', () => {
  for (const added of ['this.api("/api/atx/click")', 'await this.api("/api/streamer/reset")', 'POST /api/atx/off', 'power_on()', '/api/gpio/power']) {
    assert.ok(FORBIDDEN.some((pattern) => pattern.test(added)), `the guard would miss: ${added}`);
  }
  const fake = 'class K {\n  async snapshot() {\n  }\n  async powerOff() {\n  }\n  async hardReset() {\n  }\n}\n';
  assert.deepEqual(powerMethods(methodNames(fake)), ['powerOff', 'hardReset']);
});

for (const source of SOURCES) {
  test(`${source} contains no power or reset route`, async () => {
    const text = await readFile(new URL(source, import.meta.url), 'utf8');
    for (const pattern of FORBIDDEN) {
      assert.doesNotMatch(text, pattern, `${source} must not reach a power or reset route; a KVM can hard-reset a machine through it`);
    }
  });
}

test('the public client has no method that switches power', async () => {
  const text = await readFile(new URL('../lib/client.mjs', import.meta.url), 'utf8');
  const methods = methodNames(text);
  assert.ok(methods.includes('snapshot') && methods.includes('openHid'), 'the method scan found the client methods');
  assert.deepEqual(powerMethods(methods), []);
});
