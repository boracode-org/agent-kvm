import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSecret, SecretRefError } from '../lib/secret-store.mjs';

function store(files = {}, mode = 0o600) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvm-secrets-'));
  fs.chmodSync(dir, 0o700);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body, { mode });
  return dir;
}

test('a reference resolves to the stored value without its trailing newline', () => {
  assert.equal(readSecret('target-login', store({ 'target-login': 'p@ss w0rd\n' })), 'p@ss w0rd');
});

test('references are plain names: traversal, separators and odd characters are refused', () => {
  const dir = store({ ok: 'x' });
  for (const ref of ['../ok', 'a/b', '.hidden', '', 'a b', 'x'.repeat(65), 'ok\u0000']) {
    assert.throws(() => readSecret(ref, dir), SecretRefError, JSON.stringify(ref));
  }
});

test('a missing reference, loose file mode or loose directory mode is refused without echoing the value', () => {
  assert.throws(() => readSecret('nope', store()), /not found/);
  assert.throws(() => readSecret('loose', store({ loose: 'secret-value-123' }, 0o644)), (e) => /0600/.test(e.message) && !e.message.includes('secret-value-123'));
  const dir = store({ ok: 'x' });
  fs.chmodSync(dir, 0o755);
  assert.throws(() => readSecret('ok', dir), /0700/);
});

test('values must be 1-256 printable ASCII characters', () => {
  assert.throws(() => readSecret('e', store({ e: '\n' })), /printable ASCII/);
  assert.throws(() => readSecret('u', store({ u: 'pässword' })), /printable ASCII/);
  assert.throws(() => readSecret('l', store({ l: 'a'.repeat(257) })), /printable ASCII/);
});
