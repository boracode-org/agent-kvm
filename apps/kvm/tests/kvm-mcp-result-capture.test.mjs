import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mock, test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const calls = [];
const moduleMocks = process.execArgv.includes('--experimental-test-module-mocks');
if (moduleMocks) mock.module('../lib/visual-workflow.mjs', { namedExports: {
  runVisualWorkflow: async (...args) => { calls.push(args); },
  validateVisualWorkflow() {},
} });
const launcher = await import('../kvm-mcp.mjs');
// Schema construction only; no SDK, sockets, OCR or device input in this suite.
const schema = new Proxy(() => schema, { get: () => schema });
function tools(options) {
  const registered = new Map();
  launcher.computerTools({ client: {}, ...options })({
    registerTool(name, config, handler) { registered.set(name, handler); },
  }, schema);
  return registered;
}
const decode = (reply) => JSON.parse(reply.content[0].text);

const wiring = { skip: moduleMocks ? false : 'run with --experimental-test-module-mocks to inspect workflow arguments' };
test('physical arms reach the workflow and runtime receipt; omission retains the default path', wiring, async () => {
  for (const resultCapture of [undefined, 'serial', 'overlap']) {
    const registered = tools({ allowHid: true, resultCapture });
    await registered.get('kvm_run')({ steps: [] });
    assert.deepEqual(calls.at(-1)[5], resultCapture === undefined ? undefined
      : { overlapResultCapture: resultCapture === 'overlap' });
    if (resultCapture === undefined) assert.equal(registered.has('kvm_runtime'), false);
    else assert.deepEqual(decode(await registered.get('kvm_runtime')({})), { resultCapture });
  }
});

test('browser workflow keeps its default trial argument', wiring, async () => {
  const registered = tools({ browser: {} });
  await registered.get('computer_run_visual')({ steps: [] });
  assert.equal(calls.at(-1)[5], undefined);
  assert.equal(registered.has('kvm_runtime'), false);
});

test('result capture accepts only explicit physical serial or overlap arms', () => {
  for (const value of ['serial', 'overlap']) {
    assert.equal(launcher.validateResultCapture(value, true), value);
    assert.throws(() => launcher.validateResultCapture(value, false), /physical/i);
    assert.throws(() => tools({ browser: {}, allowHid: true, resultCapture: value }), /physical/i);
  }
  assert.equal(launcher.validateResultCapture(undefined, false), undefined);
  for (const value of ['', 'parallel', true, null]) {
    assert.throws(() => launcher.validateResultCapture(value, true), /serial.*overlap/i);
  }
});

test('qualifier forwards explicit arms and checks the MCP runtime receipt before recording them', async () => {
  const { resultCaptureLauncherArgs, qualifyResultCapture } = await import('../kvm-mcp-qualify.mjs');
  assert.deepEqual(resultCaptureLauncherArgs(undefined, false), []);
  for (const arm of ['serial', 'overlap']) {
    assert.deepEqual(resultCaptureLauncherArgs(arm, true), ['--result-capture', arm]);
    assert.throws(() => resultCaptureLauncherArgs(arm, false), /physical/i);
    const requests = [];
    const client = { async callTool(request) {
      requests.push(request);
      return { content: [{ text: JSON.stringify({ resultCapture: arm }) }] };
    } };
    const report = { settings: {}, checks: [] };
    await qualifyResultCapture(client, arm, report);
    assert.deepEqual(requests, [{ name: 'kvm_runtime', arguments: {} }]);
    assert.equal(report.settings.resultCapture, arm);
    assert.deepEqual(report.runtime, { resultCapture: arm });
    await assert.rejects(qualifyResultCapture(client, arm === 'serial' ? 'overlap' : 'serial',
      { settings: {}, checks: [] }), /runtime.*arm/i);
  }
  for (const reply of [
    { isError: true, content: [{ text: '{}' }] },
    { content: [{ text: '{}' }] },
    { content: [{ text: 'not JSON' }] },
  ]) {
    const report = { settings: {}, checks: [] };
    await assert.rejects(qualifyResultCapture({ async callTool() { return reply; } }, 'overlap', report));
    assert.equal(report.settings.resultCapture, undefined);
    assert.deepEqual(report.checks, []);
  }
  const client = { callTool() { assert.fail('default must not query a new tool'); } };
  const report = { settings: {}, checks: [] };
  await qualifyResultCapture(client, undefined, report);
  assert.deepEqual(report, { settings: {}, checks: [] });
});

test('both CLIs parse result-capture and refuse invalid or browser arms before resources are opened', async () => {
  const run = promisify(execFile);
  for (const script of ['kvm-mcp.mjs', 'kvm-mcp-qualify.mjs']) {
    const filename = fileURLToPath(new URL(`../${script}`, import.meta.url));
    for (const arm of ['serial', 'overlap', 'invalid']) {
      await assert.rejects(run(process.execPath, [filename, '--result-capture', arm]), (error) => {
        assert.match(error.stderr, arm === 'invalid' ? /requires serial or overlap/i : /requires physical/i);
        assert.doesNotMatch(error.stderr, /unknown option/i);
        return true;
      });
    }
  }
});

test('launcher rejects result-capture mode before loading dependencies or starting Chrome', async () => {
  for (const config of [
    { resultCapture: 'invalid', allowHid: true },
    { resultCapture: 'overlap', allowHid: false },
    { resultCapture: 'serial', allowHid: true, chrome: '/missing/chrome', document: 'file:///fixture' },
  ]) {
    await assert.rejects(launcher.startKvmMcp(config), /result-capture/);
  }
});
