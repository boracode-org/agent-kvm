import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

// Exercise the CLI dispatcher with no configuration, credentials or transport access.
const source = fs.readFileSync(new URL('../kvm-session.mjs', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');
async function run(args, response, failure) {
  const calls = [];
  let output = '';
  class Client {
    constructor(options) { calls.push(['client', options.cachedOnly]); }
    async connect() { calls.push(['connect']); return { reused: true }; }
    async json(route, options) {
      calls.push([route, options?.method ?? 'GET']);
      if (failure) throw failure;
      return response;
    }
  }
  const context = { KvmClient: Client, KvmError: Error, redact: (s) => s,
    process: { argv: ['node', 'kvm-session.mjs', ...args],
      stdout: { write(s) { output += s; } }, stderr: { write() {} } } };
  const execute = () => vm.runInNewContext(source.slice(0, source.lastIndexOf('\nmain()')) + '\nmain()', context);
  try { await execute(); return { calls, output }; }
  catch (error) { return { calls, output, error: error.message }; }
}
const stock = (engine = {}) => ({ ok: true, result: {
  enabled: true, ...engine, langs: { default: ['eng'], available: ['eng', 'rus'] },
  text: 'PRIVATE', token: 'PRIVATE',
} });

test('ocr-status uses only cached auth and stock GET, with an allowlisted result', async () => {
  const r = await run(['ocr-status'], stock({ engine: 'tesseract' }));
  assert.equal(r.error, undefined);
  assert.deepEqual(r.calls, [['client', true], ['connect'], ['/api/streamer/ocr', 'GET']]);
  assert.deepEqual(JSON.parse(r.output), { enabled: true, engine: 'tesseract',
    langs: { default: ['eng'], available: ['eng', 'rus'] } });
  assert.doesNotMatch(r.output, /PRIVATE|token|text/);
});
test('older firmware explicitly reports absent engine, including disabled OCR', async () => {
  const body = stock();
  body.result.enabled = false;
  body.result.langs = { default: [], available: [] };
  const r = await run(['ocr-status', '--cached-only'], body);
  assert.equal(r.error, undefined);
  assert.deepEqual(JSON.parse(r.output), { enabled: false, engine: null, langs: { default: [], available: [] } });
});
test('arguments cannot select a path, capture text or alter device state', async () => {
  for (const args of [['/api/other'], ['--capture'], ['--engine', 'other'], ['--cached-only', 'false']]) {
    const r = await run(['ocr-status', ...args], stock());
    assert.ok(r.error);
    assert.deepEqual(r.calls, []);
    assert.equal(r.output, '');
  }
});
test('malformed or failed responses never escape through output or error text', async () => {
  for (const body of [null, {}, { ok: false, result: stock().result },
    { ok: true, result: { ...stock().result, enabled: 'PRIVATE' } },
    stock({ engine: 'PRIVATE\ncredential' }),
    { ok: true, result: { ...stock().result, langs: { default: ['eng'], available: ['PRIVATE\n'] } } }]) {
    const r = await run(['ocr-status'], body);
    assert.match(r.error ?? '', /OCR status unavailable/i);
    assert.equal(r.output, '');
    assert.doesNotMatch(r.error, /PRIVATE/);
  }
  const r = await run(['ocr-status'], null, new Error('PRIVATE raw response'));
  assert.match(r.error ?? '', /OCR status unavailable/i);
  assert.doesNotMatch(r.error, /PRIVATE/);
  assert.equal(r.output, '');
});
