#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startKvmMcp } from './kvm-mcp.mjs';
import { CodexKvmProofError, probeServer, runWithClosedInput, scoreCodexKvmCalls,
  summarizeCodexProgress, summarizeCodexToolEvents } from './lib/codex-kvm-proof.mjs';

const [dependencies, ocr, chrome, codex, output, ...options] = process.argv.slice(2);
const approveFixtureCalls = options.includes('--approve-fixture-calls');
const pixelDialog = options.includes('--pixel-dialog');
if (new Set(options).size !== options.length || options.some((option) => !['--approve-fixture-calls', '--pixel-dialog'].includes(option))
    || ![dependencies, ocr, chrome, codex, output].every((item) => item && path.isAbsolute(item))) {
  throw new Error('expected absolute Monitor, Vision, Chrome, Codex and new output paths, then optional --approve-fixture-calls and --pixel-dialog');
}

const run = promisify(execFile);
const fixture = new URL('../../.science/fast-kvm-perception/evidence/browser-pixel-live-01/before.png', import.meta.url);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fixtureSha256 = sha(await readFile(fixture));
assert.equal(fixtureSha256, '62005e96e60abb1d1a0d0acaa83df0cd4694e13edc913e06abc7319cc2d7321d',
  'expected the pinned public fixture image');
const profile = JSON.parse(await readFile(new URL('./tests/fixtures/browser-control-workflow.json', import.meta.url), 'utf8'));
const workflowTool = pixelDialog ? 'computer_run_visual' : 'computer_run';
const document = new URL(pixelDialog ? './tests/fixtures/pixel-workflow-ab.html?family=dialog&layout=3'
  : './tests/fixtures/browser-control.html', import.meta.url);
const workflowArgs = { steps: pixelDialog ? [
  { action: 'click', anchor: 'Review console', target: 'Open review', expect: 'Review the order' },
  { action: 'click', anchor: 'Review the order', target: 'Confirm', expect: 'Decision saved',
    retain: 'Background untouched', afterAnchor: 'Review console', region: [0.44, 0.44, 0.91, 0.72] },
] : profile.steps };
const model = 'gpt-6.1-sol';
const bearerName = 'KVM_CODEX_QUALIFICATION_BEARER';
const token = randomBytes(32).toString('hex');
const env = { [bearerName]: token };
for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'CODEX_HOME']) {
  if (process.env[key] !== undefined) env[key] = process.env[key];
}
const provider = ['-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"', '-c', 'cli_auth_credentials_store="auto"'];
const login = await run(codex, [...provider, 'login', 'status'], { env, timeout: 10_000 });
assert.match(login.stdout + login.stderr, /Logged in using ChatGPT/);
const version = (await run(codex, ['--version'], { env, timeout: 10_000 })).stdout.trim();
await mkdir(output, { mode: 0o700 });
const report = { passed: false, requestedModel: model, requestedServiceTier: 'fast', configuredProvider: 'openai',
  loginStatus: 'chatgpt', version, node: process.version, fixtureSha256,
  launcherSha256: sha(await readFile(new URL(import.meta.url))), ocrSha256: sha(await readFile(ocr)),
  capture: 'pinned public fixture replay', browser: 'isolated live Chrome', transport: 'Streamable HTTP',
  codexContext: 'fresh fixture output directory', approveFixtureCalls, workflowTool };
let service;
let verifier;
let phase = 'fixture_setup';
try {
  const converted = path.join(output, 'fixture.jpg');
  await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '100', fileURLToPath(fixture), '--out', converted]);
  const jpeg = await readFile(converted);
  report.jpegSha256 = sha(jpeg);
  const device = {
    async connect() { this.token = true; },
    async openHid() { return { close() {} }; },
    async snapshot() { return jpeg; },
  };
  service = await startKvmMcp({ dependencies, ocr, output, token, port: 0, chrome, residentOcr: true, device,
    allowHid: false, document: document.href });
  const endpoint = new URL('/mcp', service.url);
  const fixtureApprovals = approveFixtureCalls
    ? `,tools={kvm_ocr={approval_mode="approve"},${workflowTool}={approval_mode="approve"}}`
    : '';
  const config = `mcp_servers={${probeServer}={url=${JSON.stringify(endpoint.href)},bearer_token_env_var="${bearerName}",enabled_tools=["kvm_ocr","${workflowTool}"],required=true${fixtureApprovals}}}`;
  const prompt = `Call the ${probeServer} MCP tool kvm_ocr once with {}. Then call ${workflowTool} once with this exact JSON: ${JSON.stringify(workflowArgs)}. These tools use only owned test fixtures. Use no other tools. Report the status briefly.`;
  const started = performance.now();
  phase = 'codex_execution';
  let result;
  try {
    result = await runWithClosedInput(codex, [
      'exec', '--json', '--ephemeral', '--ignore-user-config', '-s', 'read-only', '-m', model,
      '--skip-git-repo-check', '-C', output, '-c', 'project_root_markers=[]', '-c', 'project_doc_max_bytes=0',
      ...provider, '-c', 'service_tier="fast"', '-c', 'model_reasoning_effort="low"', '-c', config,
      '--disable', 'shell_tool', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', prompt,
    ], { cwd: output, env, timeout: 150_000, maxBuffer: 2 ** 22 });
  } catch (error) {
    report.clientFailure = { code: error.code, signal: error.signal, timedOut: error.killed === true,
      progress: summarizeCodexProgress(error.stdout, error.stderr) };
    throw new Error('Codex qualification request did not complete');
  }
  report.clientMs = Math.round(performance.now() - started);
  report.progress = summarizeCodexProgress(result.stdout, result.stderr);
  try {
    report.toolTrace = scoreCodexKvmCalls(result.stdout, workflowArgs, workflowTool);
  } catch (error) {
    report.traceFailureCheck = error instanceof CodexKvmProofError ? error.check : 'unreadable_trace';
    report.traceDiagnostic = summarizeCodexToolEvents(result.stdout, workflowArgs, workflowTool);
  }

  phase = 'independent_browser_readback';
  const sdk = createRequire(path.join(dependencies, 'package.json'));
  const { Client } = sdk('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = sdk('@modelcontextprotocol/sdk/client/streamableHttp.js');
  verifier = new Client({ name: 'kvm-probe-independent-readback', version: '1.0.0' });
  await verifier.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }), { timeout: 5000 });
  const expected = pixelDialog ? { 'fixture-state': JSON.stringify(['open', 'confirm']) }
    : { 'text-state': profile.steps[0].expect.text, 'modal-state': 'confirmed',
    'browser-state': 'accepted', 'background-state': 'untouched' };
  report.readback = {};
  for (const [element_id, text] of Object.entries(expected)) {
    const actual = await verifier.callTool({ name: 'computer_read_text', arguments: { element_id } }, undefined, { timeout: 5000 });
    report.readback[element_id] = !actual.isError && JSON.parse(actual.content[0].text).text === text;
  }
  assert.ok(Object.values(report.readback).every(Boolean), 'independent fixture readback failed');
  phase = 'tool_event_verification';
  assert.ok(report.toolTrace, 'Codex trace did not qualify');
  report.passed = true;
} catch {
  report.failurePhase = phase;
  process.exitCode = 1;
} finally {
  await Promise.allSettled([verifier?.close(), service?.close()]);
  await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
console.log(JSON.stringify(report));
