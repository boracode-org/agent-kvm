import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mock, test } from 'node:test';
import { promisify } from 'node:util';

const calls = [];
mock.module('../lib/visual-workflow.mjs', { namedExports: {
  runVisualWorkflow: async (...args) => { calls.push(args); },
  validateVisualWorkflow() {},
} });
const launcher = await import('../kvm-mcp.mjs');
const qualifier = await import('../kvm-mcp-qualify.mjs');
const schema = new Proxy(() => schema, { get: () => schema });
function tools(options) {
  const registered = new Map();
  launcher.computerTools({ client: {}, ...options })({
    registerTool(name, config, handler) { registered.set(name, handler); },
  }, schema);
  return registered;
}
const decode = (reply) => JSON.parse(reply.content[0].text);

test('dismiss observation validates explicit physical fresh or reuse only', () => {
  assert.equal(launcher.validateDismissObservation(undefined, false), undefined);
  for (const value of ['fresh', 'reuse']) {
    assert.equal(launcher.validateDismissObservation(value, true), value);
    assert.throws(() => launcher.validateDismissObservation(value, false), /physical/i);
    assert.throws(() => tools({ browser: {}, allowHid: true, dismissObservation: value }), /physical/i);
  }
  for (const value of ['', 'serial', true, null]) {
    assert.throws(() => launcher.validateDismissObservation(value, true), /fresh.*reuse/i);
  }
});

test('explicit arms attest runtime and propagate only reuseDismissObservation', async () => {
  for (const dismissObservation of [undefined, 'fresh', 'reuse']) {
    const registered = tools({ allowHid: true, dismissObservation });
    await registered.get('kvm_run')({ steps: [] });
    assert.deepEqual(calls.at(-1)[5], dismissObservation === undefined ? undefined
      : { reuseDismissObservation: dismissObservation === 'reuse' });
    if (dismissObservation === undefined) assert.equal(registered.has('kvm_runtime'), false);
    else assert.deepEqual(decode(await registered.get('kvm_runtime')({})), { dismissObservation });
  }
});

test('dismiss trial composes with existing arms without changing them or browser defaults', async () => {
  const registered = tools({ allowHid: true, dismissObservation: 'reuse', resultCapture: 'serial',
    physicalOcr: 'parallel', residentOcr: true, recognize() {}, recognizeFocused() {} });
  await registered.get('kvm_run')({ steps: [] });
  assert.deepEqual(calls.at(-1)[5], { overlapResultCapture: false, parallelOcr: true, reuseDismissObservation: true });
  assert.deepEqual(decode(await registered.get('kvm_runtime')({})),
    { resultCapture: 'serial', physicalOcr: 'parallel', dismissObservation: 'reuse' });
  const browser = tools({ browser: {} });
  await browser.get('computer_run_visual')({ steps: [] });
  assert.equal(calls.at(-1)[5], undefined);
  assert.equal(browser.has('kvm_runtime'), false);
});

test('qualifier forwards and attests explicit dismiss arms', async () => {
  assert.deepEqual(qualifier.dismissObservationLauncherArgs(undefined, false), []);
  for (const arm of ['fresh', 'reuse']) {
    assert.deepEqual(qualifier.dismissObservationLauncherArgs(arm, true), ['--dismiss-observation', arm]);
    assert.throws(() => qualifier.dismissObservationLauncherArgs(arm, false), /physical/i);
    const requests = [];
    const client = { async callTool(request) {
      requests.push(request);
      return { content: [{ text: JSON.stringify({ dismissObservation: arm }) }] };
    } };
    const report = { settings: {}, checks: [] };
    await qualifier.qualifyDismissObservation(client, arm, report);
    assert.deepEqual(requests, [{ name: 'kvm_runtime', arguments: {} }]);
    assert.deepEqual(report.runtime, { dismissObservation: arm });
    assert.equal(report.settings.dismissObservation, arm);
    assert.equal(report.checks.length, 1);
    await assert.rejects(qualifier.qualifyDismissObservation(client, arm === 'fresh' ? 'reuse' : 'fresh',
      { settings: {}, checks: [] }), /runtime.*arm/i);
  }
});

test('qualifier rejects refused missing and malformed attestations; default makes no request', async () => {
  for (const reply of [{ isError: true, content: [{ text: '{}' }] },
    { content: [{ text: '{}' }] }, { content: [{ text: 'not JSON' }] }]) {
    const report = { settings: {}, checks: [] };
    await assert.rejects(qualifier.qualifyDismissObservation({ async callTool() { return reply; } }, 'reuse', report));
    assert.equal(report.settings.dismissObservation, undefined);
    assert.deepEqual(report.checks, []);
  }
  const report = { settings: {}, checks: [] };
  await qualifier.qualifyDismissObservation({ callTool() { assert.fail('default queried runtime'); } }, undefined, report);
  assert.deepEqual(report, { settings: {}, checks: [] });
});

test('both CLIs validate before opening resources', async () => {
  for (const script of ['kvm-mcp.mjs', 'kvm-mcp-qualify.mjs']) {
    for (const arm of ['fresh', 'reuse', 'invalid']) {
      await assert.rejects(promisify(execFile)(process.execPath,
        [new URL(`../${script}`, import.meta.url).pathname, '--dismiss-observation', arm]), (error) => {
        assert.match(error.stderr, arm === 'invalid' ? /requires fresh or reuse/i : /requires physical/i);
        assert.doesNotMatch(error.stderr, /unknown option/i);
        return true;
      });
    }
  }
});

test('launcher refuses invalid or browser dismiss configuration before dependencies', async () => {
  for (const config of [{ dismissObservation: 'invalid', allowHid: true },
    { dismissObservation: 'reuse' }, { dismissObservation: 'fresh', allowHid: true, chrome: '/missing', document: 'file:///fixture' }]) {
    await assert.rejects(launcher.startKvmMcp(config), /dismiss-observation/i);
  }
});
