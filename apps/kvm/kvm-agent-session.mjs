#!/usr/bin/env node
/**
 * Run a sequence of KVM MCP tool calls against a real, freshly started server
 * (physical input enabled, resident OCR, hard stop) and print each result.
 *
 *   kvm-agent-session.mjs <calls.json> <run-id> [--minutes 15]
 *
 * calls.json is a list of {"tool": "kvm_click_text", "args": {...}}. A string
 * "$receipt" in args is replaced by the newest frameReceipt returned so far, so
 * a plan can chain observe -> act. Stops at the first refused call. Output goes
 * to .science/fast-kvm-perception/evidence/<run-id>/session.json (images stripped).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const { values, positionals } = parseArgs({ allowPositionals: true, options: { minutes: { type: 'string', default: '15' } } });
const [callsFile, runId] = positionals;
assert.ok(callsFile && /^[a-z0-9][a-z0-9-]{0,60}$/.test(runId ?? ''), 'usage: kvm-agent-session.mjs <calls.json> <run-id> [--minutes N]');
const minutes = Number(values.minutes);
assert.ok(Number.isInteger(minutes) && minutes >= 1 && minutes <= 60, '--minutes must be 1-60');
const calls = JSON.parse(await readFile(path.resolve(callsFile), 'utf8'));
assert.ok(Array.isArray(calls) && calls.length > 0 && calls.length <= 100 && calls.every((c) => typeof c?.tool === 'string'));

const monitor = [repo, ...[1, 2, 3].map((n) => path.resolve(repo, ...Array(n).fill('..')))]
  .map((base) => path.join(base, 'monitor')).find((dir) => existsSync(path.join(dir, 'node_modules', '@modelcontextprotocol', 'sdk')));
assert.ok(monitor, 'no monitor/ dependency root with the MCP SDK found');
const vision = path.join(here, 'bin', 'kvm-ocr');
const output = path.join(repo, '.science', 'fast-kvm-perception', 'evidence', runId);
await mkdir(output, { mode: 0o700 });
const windowEnds = new Date(Date.now() + minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

const sdk = createRequire(path.join(monitor, 'package.json'));
const { Client } = sdk('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = sdk('@modelcontextprotocol/sdk/client/streamableHttp.js');
const token = randomBytes(32).toString('hex');
const tokenFile = path.join(output, 'mcp-bearer');
await writeFile(tokenFile, token, { flag: 'wx', mode: 0o600 });
const server = spawn(process.execPath, [path.join(here, 'kvm-mcp.mjs'), '--dependencies', monitor, '--ocr', vision,
  '--output', output, '--token-file', tokenFile, '--port', '0', '--allow-hid', '--window-ends', windowEnds, '--resident-ocr'],
{ stdio: ['ignore', 'pipe', 'inherit'] });
const closed = new Promise((resolve) => server.once('close', resolve));
const lines = createInterface({ input: server.stdout });
const url = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('MCP launcher did not report a port')), 12_000);
  lines.once('line', (line) => {
    clearTimeout(timer);
    const match = /^KVM MCP listening on port ([0-9]+)$/.exec(line);
    if (match) resolve(new URL('/mcp', `http://127.0.0.1:${match[1]}`)); else reject(new Error('unexpected readiness line'));
  });
});

const results = [];
let client;
try {
  client = new Client({ name: 'kvm-agent-session', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, { fetch: (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  } }));
  let receipt;
  for (const call of calls) {
    const args = JSON.parse(JSON.stringify(call.args ?? {}), (_key, value) => (value === '$receipt' ? receipt : value));
    const started = performance.now();
    const response = await client.callTool({ name: call.tool, arguments: args });
    const body = response.content.find(({ type }) => type === 'text')?.text ?? '';
    let parsed;
    try { parsed = JSON.parse(body); } catch { parsed = { raw: body.slice(0, 500) }; }
    if (parsed.frameReceipt) receipt = parsed.frameReceipt;
    const { lines: ocrLines, ...rest } = parsed;
    const entry = { tool: call.tool, args, isError: response.isError === true, ms: Math.round(performance.now() - started),
      result: ocrLines ? { ...rest, lineCount: ocrLines.length, text: ocrLines.map(({ text }) => text).slice(0, 40) } : rest };
    results.push(entry);
    console.log(`${entry.isError ? 'REFUSED' : 'ok'} ${call.tool} ${entry.ms}ms ${JSON.stringify(entry.result).slice(0, 300)}`);
    if (entry.isError) break;
  }
} finally {
  await Promise.allSettled([client?.close()]);
  if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
  await closed;
  lines.close();
  await unlink(tokenFile).catch(() => {});
  await writeFile(path.join(output, 'session.json'), `${JSON.stringify({ windowEnds, results }, null, 2)}\n`, { mode: 0o600 });
}
if (results.some(({ isError }) => isError)) process.exitCode = 2;
