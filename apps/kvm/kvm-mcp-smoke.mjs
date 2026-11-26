#!/usr/bin/env node
/**
 * Read-only first-run check: start the MCP server against your KVM with observation only, connect as an MCP client,
 * call kvm_observe and kvm_ocr, print what came back, and stop. No input is ever sent to the target.
 *
 *   node apps/kvm/kvm-mcp-smoke.mjs [--ocr apps/kvm/bin/kvm-ocr]
 *
 * Uses the KVM settings in ~/.kvm (see docs/guide/SETUP.md). The bearer token is random, held in memory, and written only to a 0600
 * file in a private temporary folder that is removed afterwards. Exit code 0 means the server answered both tools with a frame and text.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startKvmMcp } from './kvm-mcp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { ocr: { type: 'string', default: path.join(here, 'bin', 'kvm-ocr') } } });

const json = (reply) => JSON.parse(reply.content.find((part) => part.type === 'text')?.text ?? '{}');

async function main() {
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-kvm-smoke-'));
  const token = randomBytes(24).toString('hex');
  await writeFile(path.join(dir, 'token'), token, { mode: 0o600 });
  const started = Date.now();
  const service = await startKvmMcp({ ocr: path.resolve(values.ocr), output: dir, token, port: 0 });
  const client = new Client({ name: 'agent-kvm-smoke', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', service.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const tools = (await client.listTools()).tools.map((t) => t.name);
    console.log(`phase: server up, ${tools.length} tools: ${tools.join(', ')}`);
    const observed = await client.callTool({ name: 'kvm_observe', arguments: {} });
    if (observed.isError) throw new Error(`kvm_observe failed: ${observed.content?.[0]?.text}`);
    console.log(`phase: kvm_observe returned ${observed.content.map((p) => p.type).join(' + ')}`);
    const read = await client.callTool({ name: 'kvm_ocr', arguments: {} });
    if (read.isError) throw new Error(`kvm_ocr failed: ${read.content?.[0]?.text}`);
    const ocr = json(read);
    console.log(`phase: kvm_ocr read ${ocr.lines?.length ?? 0} lines on a ${ocr.width}x${ocr.height} frame in ${ocr.ms} ms`);
    if (!ocr.lines?.length) throw new Error('kvm_ocr returned no text');
    console.log(`done: read-only smoke passed in ${Date.now() - started} ms`);
  } finally {
    await client.close().catch(() => {});
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`kvm-mcp-smoke: ${error.message}`);
  process.exitCode = 1;
});
