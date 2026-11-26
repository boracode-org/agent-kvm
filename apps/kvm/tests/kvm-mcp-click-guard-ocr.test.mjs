import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mock, test } from 'node:test';
import { promisify } from 'node:util';

const calls = [];
mock.module('../lib/visual-workflow.mjs', { namedExports: {
  runVisualWorkflow: async (...args) => { calls.push(args); }, validateVisualWorkflow() {},
} });
const launcher = await import('../kvm-mcp.mjs');
const qualifier = await import('../kvm-mcp-qualify.mjs');
const schema = new Proxy(() => schema, { get: () => schema });
function tools(options) {
  const registered = new Map();
  launcher.computerTools({ client: {}, ...options })({ registerTool(name, config, handler) {
    registered.set(name, handler);
  } }, schema);
  return registered;
}

test('click guard OCR arms are physical only, independently propagated and attested', async () => {
  for (const clickGuardOcr of [undefined, 'fresh', 'reuse']) {
    assert.equal(launcher.validateClickGuardOcr(clickGuardOcr, true), clickGuardOcr);
    const registered = tools({ allowHid: true, clickGuardOcr });
    await registered.get('kvm_run')({ steps: [] });
    assert.deepEqual(calls.at(-1)[5], clickGuardOcr === undefined ? undefined : { reuseClickGuardOcr: clickGuardOcr === 'reuse' });
    if (clickGuardOcr === undefined) assert.equal(registered.has('kvm_runtime'), false);
    else {
      assert.deepEqual(JSON.parse((await registered.get('kvm_runtime')({})).content[0].text), { clickGuardOcr });
      assert.throws(() => tools({ allowHid: true, browser: {}, clickGuardOcr }), /physical/i);
      await assert.rejects(launcher.startKvmMcp({ clickGuardOcr }), /physical/i);
    }
  }
  for (const value of ['', null, true, 'parallel']) assert.throws(() => launcher.validateClickGuardOcr(value, true), /fresh.*reuse/i);
  const combined = tools({ allowHid: true, clickGuardOcr: 'reuse', dismissObservation: 'fresh', resultCapture: 'serial' });
  await combined.get('kvm_run')({ steps: [] });
  assert.deepEqual(calls.at(-1)[5], { reuseClickGuardOcr: true, reuseDismissObservation: false, overlapResultCapture: false });
});

test('qualifier forwards and requires runtime attestation for both explicit click guard arms', async () => {
  assert.deepEqual(qualifier.clickGuardOcrLauncherArgs(undefined, false), []);
  await qualifier.qualifyClickGuardOcr({ callTool() { assert.fail('default queried runtime'); } }, undefined, {});
  for (const arm of ['fresh', 'reuse']) {
    assert.deepEqual(qualifier.clickGuardOcrLauncherArgs(arm, true), ['--click-guard-ocr', arm]);
    assert.throws(() => qualifier.clickGuardOcrLauncherArgs(arm, false), /physical/i);
    const report = { settings: {}, checks: [] };
    await qualifier.qualifyClickGuardOcr({ async callTool(request) {
      assert.deepEqual(request, { name: 'kvm_runtime', arguments: {} });
      return { content: [{ text: JSON.stringify({ clickGuardOcr: arm }) }] };
    } }, arm, report);
    assert.equal(report.settings.clickGuardOcr, arm);
    assert.equal(report.checks.length, 1);
    for (const reply of [{ content: [{ text: '{}' }] }, { content: [{ text: 'invalid' }] },
      { content: [{ text: JSON.stringify({ clickGuardOcr: arm === 'fresh' ? 'reuse' : 'fresh' }) }] },
      { isError: true, content: [{ text: '{}' }] }]) {
      await assert.rejects(qualifier.qualifyClickGuardOcr({ async callTool() { return reply; } }, arm, { settings: {}, checks: [] }));
    }
  }
});

test('both CLIs recognize and validate click guard OCR before opening resources', async () => {
  for (const script of ['kvm-mcp.mjs', 'kvm-mcp-qualify.mjs']) {
    for (const arm of ['fresh', 'reuse', 'invalid']) {
      await assert.rejects(promisify(execFile)(process.execPath,
        [new URL(`../${script}`, import.meta.url).pathname, '--click-guard-ocr', arm]), (error) => {
        assert.match(error.stderr, arm === 'invalid' ? /requires fresh or reuse/i : /requires physical/i);
        return true;
      });
    }
  }
});
