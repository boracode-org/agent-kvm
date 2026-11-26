#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { describeFrame } from './lib/frame-control.mjs';
import { runPhysicalAcceptance, runPhysicalCohort, validatePhysicalRepeats, validateWindowEnd } from './lib/physical-acceptance.mjs';
import { validateVisualWorkflow } from './lib/visual-workflow.mjs';
import { validateClickGuardOcr, validateClickObservation, validateDismissObservation, validatePhysicalOcr, validateResultCapture } from './kvm-mcp.mjs';

export function clickGuardOcrLauncherArgs(value, physical) {
  const arm = validateClickGuardOcr(value, physical);
  return arm === undefined ? [] : ['--click-guard-ocr', arm];
}

export async function qualifyClickGuardOcr(client, arm, report) {
  if (arm === undefined) return;
  const runtime = await callRuntime(client);
  report.runtime = runtime;
  assert.equal(runtime?.clickGuardOcr, arm, 'MCP runtime click guard OCR arm did not match the requested arm');
  report.settings.clickGuardOcr = runtime.clickGuardOcr;
  report.checks.push('Authenticated MCP runtime click guard OCR arm matched the requested arm');
}

export function dismissObservationLauncherArgs(value, physical) {
  const arm = validateDismissObservation(value, physical);
  return arm === undefined ? [] : ['--dismiss-observation', arm];
}

export async function qualifyDismissObservation(client, arm, report) {
  if (arm === undefined) return;
  const runtime = await callRuntime(client);
  report.runtime = runtime;
  assert.equal(runtime?.dismissObservation, arm, 'MCP runtime dismiss observation arm did not match the requested arm');
  report.settings.dismissObservation = runtime.dismissObservation;
  report.checks.push('Authenticated MCP runtime dismiss observation arm matched the requested arm');
}

export function physicalOcrLauncherArgs(value, physical, residentOcr) {
  const arm = validatePhysicalOcr(value, physical, residentOcr);
  return arm === undefined ? [] : ['--physical-ocr', arm];
}

export async function qualifyPhysicalOcr(client, arm, report) {
  if (arm === undefined) return;
  const runtime = await callRuntime(client);
  report.runtime = runtime;
  assert.equal(runtime?.physicalOcr, arm, 'MCP runtime physical OCR arm did not match the requested arm');
  report.settings.physicalOcr = runtime.physicalOcr;
  report.checks.push('Authenticated MCP runtime physical OCR arm matched the requested arm');
}

export function resultCaptureLauncherArgs(value, physical) {
  const arm = validateResultCapture(value, physical);
  return arm === undefined ? [] : ['--result-capture', arm];
}

export async function qualifyResultCapture(client, arm, report) {
  if (arm === undefined) return;
  const runtime = await callRuntime(client);
  report.runtime = runtime;
  assert.equal(runtime?.resultCapture, arm, 'MCP runtime result capture arm did not match the requested arm');
  report.settings.resultCapture = runtime.resultCapture;
  report.checks.push('Authenticated MCP runtime result capture arm matched the requested arm');
}

async function callRuntime(client) {
  const result = await client.callTool({ name: 'kvm_runtime', arguments: {} });
  assert.ok(!result.isError, 'MCP runtime receipt was refused');
  return JSON.parse(result.content[0].text);
}

async function main() {
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  'resident-ocr': { type: 'boolean', default: false }, 'ocr-samples': { type: 'string', default: '0' },
  'physical-profile': { type: 'string' }, 'window-ends': { type: 'string' },
  'physical-repeats': { type: 'string' },
  'result-capture': { type: 'string' },
  'physical-ocr': { type: 'string' },
  'dismiss-observation': { type: 'string' },
  'click-guard-ocr': { type: 'string' },
  'click-observation': { type: 'string' },
} });
const physicalFile = values['physical-profile'];
const clickObservation = validateClickObservation(values['click-observation'], Boolean(physicalFile));
const captureArgs = resultCaptureLauncherArgs(values['result-capture'], Boolean(physicalFile));
const physicalOcrArgs = physicalOcrLauncherArgs(values['physical-ocr'], Boolean(physicalFile), values['resident-ocr']);
const dismissObservationArgs = dismissObservationLauncherArgs(values['dismiss-observation'], Boolean(physicalFile));
const clickGuardOcrArgs = clickGuardOcrLauncherArgs(values['click-guard-ocr'], Boolean(physicalFile));
const [dependencies, ocr, third, fourth] = positionals;
const chrome = physicalFile ? undefined : third;
const output = physicalFile ? third : fourth;
const warmSamples = Number(values['ocr-samples']);
const physicalRepeats = validatePhysicalRepeats(values['physical-repeats']);
const paths = physicalFile ? [dependencies, ocr, output, physicalFile] : [dependencies, ocr, chrome, output];
if (positionals.length !== (physicalFile ? 3 : 4) || !paths.every((file) => file && path.isAbsolute(file))) {
  throw new Error('expected absolute paths for the documented browser or physical qualification mode');
}
assert.ok(Number.isInteger(warmSamples) && warmSamples >= 0 && warmSamples <= 60, '--ocr-samples needs a count from 0 to 60');
assert.ok(physicalFile || values['window-ends'] === undefined, '--window-ends requires --physical-profile');
assert.ok(physicalFile || values['physical-repeats'] === undefined, '--physical-repeats requires --physical-profile');
assert.ok(!physicalFile || warmSamples === 0, '--ocr-samples applies to browser qualification');
const windowEnd = physicalFile ? validateWindowEnd(values['window-ends']) : undefined;
const profileBytes = physicalFile ? await readFile(physicalFile) : undefined;
const physical = profileBytes ? JSON.parse(profileBytes) : undefined;
if (physicalFile) {
  assert.ok(physical && [physical.width, physical.height].every((size) => Number.isInteger(size) && size > 0),
    'physical profile requires the expected HDMI width and height');
  validateVisualWorkflow(physical.steps);
}
await mkdir(output, { mode: 0o700 });
const sdk = createRequire(path.join(dependencies, 'package.json'));
const { Client } = sdk('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = sdk('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { SSEClientTransport } = sdk('@modelcontextprotocol/sdk/client/sse.js');
const token = randomBytes(32).toString('hex');
const tokenFile = path.join(output, 'mcp-test-bearer');
await writeFile(tokenFile, token, { flag: 'wx', mode: 0o600 });
const processUnderTest = spawn(process.execPath, [
  fileURLToPath(new URL('./kvm-mcp.mjs', import.meta.url)), '--dependencies', dependencies,
  '--ocr', ocr, '--output', output, '--token-file', tokenFile, '--port', '0',
  ...(physical ? ['--allow-hid', '--window-ends', values['window-ends']]
    : ['--chrome', chrome, '--document', new URL('./tests/fixtures/browser-control.html', import.meta.url).href]),
  ...(values['resident-ocr'] ? ['--resident-ocr'] : []),
  ...captureArgs,
  ...physicalOcrArgs,
  ...dismissObservationArgs,
  ...clickGuardOcrArgs,
  ...(clickObservation === undefined ? [] : ['--click-observation', clickObservation]),
], { stdio: ['ignore', 'pipe', 'inherit'] });
const ended = new Promise((resolve) => processUnderTest.once('close', resolve));
const outputLines = createInterface({ input: processUnderTest.stdout });
let timer;
const ready = new Promise((resolve, reject) => {
  timer = setTimeout(() => reject(new Error('the MCP launcher did not report a listening port')), 12_000);
  processUnderTest.once('error', reject);
  processUnderTest.once('close', () => reject(new Error('the MCP launcher exited before readiness')));
  outputLines.once('line', (line) => {
    const match = /^KVM MCP listening on port ([0-9]+)$/.exec(line);
    if (!match) reject(new Error('unexpected readiness message from the MCP launcher'));
    else resolve(new URL(`http://127.0.0.1:${match[1]}`));
  });
});
const events = [];
const clients = [];
const headers = { authorization: `Bearer ${token}` };
const verifiedFetch = async (url, init) => {
  const merged = new Headers(init?.headers);
  merged.set('authorization', headers.authorization);
  const result = await fetch(url, { ...init, headers: merged });
  if (result.headers.get('content-type')?.includes('text/event-stream')) events.push(url.toString());
  return result;
};
const report = { passed: false, settings: { residentOcr: values['resident-ocr'], warmSamples }, checks: [] };

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, result.isError ? String(result.content[0]?.text) : undefined);
  return JSON.parse(result.content[0].text);
}

async function measureOcr(client) {
  const started = performance.now();
  const decoded = await call(client, 'kvm_ocr');
  const wallMs = Math.round(performance.now() - started);
  assert.deepEqual([decoded.width, decoded.height], [1920, 1080]);
  assert.ok(decoded.lines.length > 0);
  assert.equal(decoded.frameReceipt, undefined);
  const { width, height, timing } = decoded;
  return { width, height, lines: decoded.lines.length, timing, wallMs };
}

async function qualifyBrowser(current, url) {
  const names = (await current.listTools()).tools.map(({ name }) => name);
  assert.ok(['kvm_ocr', 'computer_click', 'computer_run', 'computer_run_visual'].every((name) => names.includes(name)));
  assert.ok(!names.some((name) => ['kvm_click', 'kvm_type', 'kvm_run'].includes(name)));
  report.ocr = await measureOcr(current);
  report.warmOcr = [];
  for (let sample = 0; sample < warmSamples; sample++) report.warmOcr.push(await measureOcr(current));
  report.checks.push('Real GLKVM JPEG was processed through Vision and returned by MCP');

  const initial = await call(current, 'computer_observe');
  assert.ok(initial.controls.some(({ label }) => label === 'Public note'));
  const workflow = JSON.parse(await readFile(new URL('./tests/fixtures/browser-control-workflow.json', import.meta.url), 'utf8'));
  const note = `HDMI ${report.ocr.width}x${report.ocr.height} checked`;
  workflow.steps[0].text = note;
  workflow.steps[0].expect.text = note;
  const chain = await call(current, 'computer_run', { steps: workflow.steps });
  assert.equal(chain.steps.length, 4);
  assert.equal((await call(current, 'computer_read_text', { element_id: 'text-state' })).text, note);
  assert.equal((await call(current, 'computer_read_text', { element_id: 'modal-state' })).text, 'confirmed');
  assert.equal((await call(current, 'computer_read_text', { element_id: 'browser-state' })).text, 'accepted');
  report.chain = chain;
  report.checks.push('The live HDMI OCR result drove a four-step browser chain with independent text and dialog verification');

  const bad = { ...workflow.steps[1], expect: { selector: '#modal-state', text: 'state that never appears' } };
  const refused = await current.callTool({ name: 'computer_run', arguments: { steps: [bad, workflow.steps[2]] } });
  assert.equal(refused.isError, true);
  assert.equal(JSON.parse(refused.content[0].text).currentStep, 1);
  assert.equal((await call(current, 'computer_read_text', { element_id: 'modal-state' })).text, 'opened');
  assert.equal((await call(current, 'computer_read_text', { element_id: 'background-state' })).text, 'untouched');
  report.checks.push('A deliberately failed first postcondition stopped the remaining step and left the open dialog unchanged');

  const legacy = new Client({ name: 'kvm-sse-proof', version: '1.0.0' });
  clients.push(legacy);
  await legacy.connect(new SSEClientTransport(new URL('/sse', url), { fetch: verifiedFetch }));
  assert.ok((await legacy.listTools()).tools.some(({ name }) => name === 'kvm_ocr'));
  report.legacyOcr = await measureOcr(legacy);
  const overview = await legacy.callTool({ name: 'kvm_observe', arguments: { include_image: true, preview_width: 800 } });
  assert.ok(!overview.isError);
  const frame = JSON.parse(overview.content[0].text);
  assert.deepEqual([frame.width, frame.height], [1920, 1080]);
  assert.equal(frame.frameReceipt, undefined);
  const { width, height } = describeFrame(Buffer.from(overview.content[1].data, 'base64'));
  assert.deepEqual([width, height], [800, 450]);
  assert.ok(frame.preview.bytes < frame.preview.sourceBytes);
  report.preview = frame.preview;
  assert.ok(events.some((url) => new URL(url).pathname === '/mcp'));
  assert.ok(events.some((url) => new URL(url).pathname === '/sse'));
  report.checks.push('Both Streamable HTTP SSE and legacy HTTP+SSE were exercised by the official client');
  report.passed = true;
}

async function qualifyPhysical(current) {
  report.physical = { outcome: 'refused', wrongActions: null, windowEnds: values['window-ends'], expectedSteps: physical.steps.length,
    profileSha256: createHash('sha256').update(profileBytes).digest('hex') };
  if (physicalRepeats) await runPhysicalCohort(current, physical, windowEnd, report, physicalRepeats);
  else await runPhysicalAcceptance(current, physical, windowEnd, report);
  if (!report.passed) process.exitCode = 2;
}

try {
  const url = await ready.finally(() => clearTimeout(timer));
  assert.equal((await fetch(new URL('/mcp', url))).status, 401);
  assert.equal((await fetch(new URL('/mcp', url), { headers: { ...headers, origin: 'https://example.invalid' } })).status, 403);
  report.checks.push('Unauthenticated and foreign-origin requests were refused');
  const current = new Client({ name: 'kvm-live-proof', version: '1.0.0' });
  clients.push(current);
  await current.connect(new StreamableHTTPClientTransport(new URL('/mcp', url), { fetch: verifiedFetch }));
  await qualifyResultCapture(current, values['result-capture'], report);
  await qualifyPhysicalOcr(current, values['physical-ocr'], report);
  await qualifyDismissObservation(current, values['dismiss-observation'], report);
  await qualifyClickGuardOcr(current, values['click-guard-ocr'], report);
  if (clickObservation !== undefined) {
    const runtime = await callRuntime(current);
    assert.equal(runtime?.clickObservation, clickObservation, 'MCP runtime click observation arm did not match the requested arm');
    report.runtime = runtime;
    report.settings.clickObservation = runtime.clickObservation;
    report.checks.push('Authenticated MCP runtime click observation arm matched the requested arm');
  }
  if (physical) await qualifyPhysical(current);
  else await qualifyBrowser(current, url);
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  if (processUnderTest.exitCode === null && processUnderTest.signalCode === null) processUnderTest.kill('SIGTERM');
  await ended;
  outputLines.close();
  await unlink(tokenFile);
  await writeFile(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
}
console.log(JSON.stringify(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
