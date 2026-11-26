import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startKvmMcp } from '../kvm-mcp.mjs';

const jpeg = Buffer.from('ffd8ffe000040102ffc0000b080014001e01011100ffd9', 'hex');
const token = 'a'.repeat(40);
const device = { token: true, async snapshot() { return jpeg; }, async openHid() { return { send() {}, close() {} }; } };

async function started(t) {
  const output = await mkdtemp(path.join(tmpdir(), 'agent-kvm-standalone-'));
  const service = await startKvmMcp({ ocr: '/usr/bin/false', output, token, port: 0, device });
  t.after(async () => { await service.close(); await rm(output, { recursive: true, force: true }); });
  return service;
}

async function call(service, body) {
  const response = await fetch(new URL('/mcp', service.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

test('the server starts from this package alone, with no dependency folder, and names itself agent-kvm', async (t) => {
  const service = await started(t);
  const reply = await call(service, { jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  assert.equal(reply.status, 200);
  assert.match(reply.text, /"name":"agent-kvm"/);
  assert.doesNotMatch(reply.text, /"name":"(?!agent-kvm")[^"]*kvm"/, 'no other server name, such as the one used before extraction');
});

test('a request without the bearer token is refused', async (t) => {
  const service = await started(t);
  const response = await fetch(new URL('/mcp', service.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.ok([401, 403].includes(response.status));
});

test('the observation tools are listed and no input tool exists without the operator window', async (t) => {
  const service = await started(t);
  const reply = await call(service, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.match(reply.text, /kvm_observe/);
  assert.doesNotMatch(reply.text, /kvm_click"|kvm_type"|kvm_press_keys/);
});
