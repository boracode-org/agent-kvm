import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { classifyPhysicalRun, runPhysicalAcceptance, runPhysicalCohort, validatePhysicalRepeats, validateWindowEnd } from '../lib/physical-acceptance.mjs';

const now = Date.parse('2026-11-22T15:25:00Z');
const clickOnly = [{ action: 'click' }];
const clickThenType = [...clickOnly, { action: 'type' }];

test('physical qualification requires a future UTC window end', () => {
  assert.equal(validateWindowEnd('2026-11-22T15:27:00Z', now), now + 120_000);
  for (const end of [undefined, '2026-11-22T15:25:00Z', '2026-11-22 18:27:00']) {
    assert.throws(() => validateWindowEnd(end, now), /future UTC/);
  }
});

test('a failed later step retains verified steps and classifies input separately', () => {
  const steps = verifiedRun(492).steps;
  for (const [phase, outcome] of [['precondition', 'partially_verified'], ['dispatch', 'delivery_uncertain'], ['verification', 'sent_unverified']]) {
    const result = classifyPhysicalRun({ passed: false, steps, phase, currentStep: 2 }, clickThenType);
    assert.deepEqual(result, { outcome, steps, failedStep: 2, wrongActions: null, phase });
  }
});

test('an incomplete success or a lost response cannot count as verified', () => {
  assert.equal(classifyPhysicalRun({ passed: true, steps: [{ step: 1 }] }, clickThenType).outcome, 'delivery_uncertain');
  assert.equal(classifyPhysicalRun(undefined, clickOnly).outcome, 'delivery_uncertain');
  assert.equal(classifyPhysicalRun({ passed: true, steps: [{ step: 1 }] }, clickOnly).outcome, 'delivery_uncertain');
  const step = { step: 1, action: 'click', before: '1'.repeat(64), after: '2'.repeat(64), verifiedMs: 504 };
  assert.equal(classifyPhysicalRun({ passed: true, steps: [step] }, clickOnly).outcome, 'verified');
});

test('an inconsistent failure cannot claim a verified prefix or prove that input was refused', () => {
  const good = verifiedRun(200).steps[0];
  for (const body of [
    { phase: 'precondition', currentStep: 2, steps: [{ ...good, action: 'type' }] },
    { phase: 'precondition', currentStep: 2, steps: [{ ...good, after: good.before }] },
    { phase: 'precondition', currentStep: 2, steps: [] },
    { phase: 'precondition', currentStep: 1 },
    { phase: 'connection', steps: [good] },
  ]) {
    const result = classifyPhysicalRun({ passed: false, ...body }, clickThenType);
    assert.equal(result.outcome, 'delivery_uncertain');
  }
  const result = classifyPhysicalRun({ passed: false, phase: 'precondition', currentStep: 2, steps: [good] }, clickThenType);
  assert.equal(result.outcome, 'partially_verified');
  assert.deepEqual(result.steps, [good]);
  const startup = classifyPhysicalRun({ passed: false, phase: 'connection', steps: [] }, clickThenType);
  assert.equal(startup.outcome, 'refused');
});

test('the archived HDMI receipt retains its timings and hashes without arbitrary response fields', async () => {
  const saved = JSON.parse(await readFile(new URL(
    './fixtures/kvm-heldout-dialog6-a-01.json', import.meta.url), 'utf8'));
  const steps = saved.physical.steps.map((step) => ({
    ...step, diagnostic: 'private screen text',
    clickFrames: { ...step.clickFrames, diagnostic: 'private text inside a guard receipt' },
  }));
  const expected = [clickOnly[0], clickOnly[0]];
  const normalized = classifyPhysicalRun({ passed: true, steps }, expected);
  assert.equal(normalized.outcome, 'verified');
  assert.equal(normalized.wrongActions, null);
  assert.deepEqual(normalized.steps, saved.physical.steps);
  const contradicted = classifyPhysicalRun({ passed: true, phase: 'dispatch', currentStep: 2, steps }, expected);
  assert.equal(contradicted.outcome, 'delivery_uncertain');

  const invalidSecond = { ...steps[1], action: 'type' };
  const partial = classifyPhysicalRun({ passed: false, phase: 'precondition', currentStep: 2,
    steps: [steps[0], invalidSecond] }, expected);
  assert.equal(partial.outcome, 'delivery_uncertain');
  assert.deepEqual(partial.steps, saved.physical.steps.slice(0, 1));
});

test('physical dismissal receipts require the same complete changed-frame evidence as clicks and typing', () => {
  const steps = ['click', 'dismiss', 'click', 'type'].map((action, index) => ({
    step: index + 1, action, before: String(index + 1).repeat(64), after: String(index + 2).repeat(64), verifiedMs: 504,
  }));
  const expected = steps.map(({ action }) => ({ action }));
  assert.equal(classifyPhysicalRun({ passed: true, steps }, expected).outcome, 'verified');
  for (const change of [{ before: steps[1].after }, { after: 'invalid' }, { verifiedMs: -1 },
    { verifiedMs: NaN }, { action: 'Escape' }, { step: 1 }]) {
    const invalid = steps.map((step, index) => index === 1 ? { ...step, ...change } : step);
    assert.equal(classifyPhysicalRun({ passed: true, steps: invalid }, expected).outcome, 'delivery_uncertain');
  }
  assert.equal(classifyPhysicalRun({ passed: true, steps: steps.slice(0, 2) }, expected).outcome, 'delivery_uncertain');
});

test('failed physical receipts retain only an allowlisted stage and a fixed error code', () => {
  for (const [error, errorCode] of [
    ['stale HDMI frame', 'stale_frame'],
    ['screen frame did not change after input', 'unchanged_frame'],
    ['screen raster changed before input', 'raster_changed'],
    ['screen raster changed after input', 'raster_changed'],
    ['expected visible result was absent or ambiguous', 'result_unverified'],
    ['private screen text and arbitrary transport detail', 'workflow_failed'],
  ]) {
    const result = classifyPhysicalRun({ passed: false, steps: [], currentStep: 1, phase: 'dispatch', error,
      errorCode: 'private_screen_text' }, clickOnly);
    assert.deepEqual(result, { outcome: 'delivery_uncertain', steps: [], failedStep: 1,
      wrongActions: null, phase: 'dispatch', errorCode });
    assert.equal(JSON.stringify(result).includes(error), false);
  }
  const unknown = classifyPhysicalRun({ passed: false, phase: 'private screen text', error: 'private screen text' }, clickOnly);
  assert.equal(unknown.phase, undefined);
  assert.equal(unknown.errorCode, 'workflow_failed');
  for (const phase of ['connection', 'precondition', 'dispatch', 'verification']) {
    assert.equal(classifyPhysicalRun({ passed: false, phase }, clickOnly).phase, phase);
  }
  const success = classifyPhysicalRun({ passed: true, steps: [], phase: 'dispatch', error: 'stale HDMI frame' }, clickOnly);
  assert.equal(success.phase, undefined);
  assert.equal(success.errorCode, undefined);
});

test('a mismatched physical raster prevents a workflow request', async () => {
  const calls = [];
  const client = {
    listTools: async () => ({ tools: [{ name: 'kvm_run' }] }),
    async callTool({ name }) {
      calls.push(name);
      return { content: [{ text: JSON.stringify({ width: 1280, height: 720 }) }] };
    },
  };
  const report = { passed: false, checks: [], physical: { outcome: 'refused' } };
  await assert.rejects(runPhysicalAcceptance(client, { width: 1920, height: 1080 }, Date.now() + 1000, report), /1920/);
  assert.deepEqual(calls, ['kvm_ocr']);
  assert.equal(report.physical.outcome, 'refused');
});

const region = [0.25, 0.6, 0.6, 0.8];
const cropStep = { action: 'click', anchor: 'Appearance', target: 'Text highlight color', expect: 'Color menu', region };
const cropLine = (text) => ({ text, bbox: { x: 562, y: 732, w: 116, h: 13 } });
const preflightFrame = { sha256: 'a'.repeat(64), width: 1920, height: 1080,
  lines: [cropLine(cropStep.anchor), cropLine('Text highlight colof')] };

function preflightHarness(changeFull, changeFocused) {
  const calls = [];
  const observed = structuredClone(preflightFrame);
  changeFull?.(observed);
  const client = {
    listTools: async () => ({ tools: [{ name: 'kvm_run' }] }),
    async callTool(request) {
      calls.push(request);
      let value = request.name === 'kvm_run' ? { passed: false, phase: 'precondition', steps: [] }
        : request.arguments.region ? { ...observed, lines: [cropLine(cropStep.target)] } : observed;
      if (request.arguments.region) changeFocused?.(value);
      if (request.arguments.include_full) value = { ...value, full: observed };
      return { content: [{ text: JSON.stringify(value) }] };
    },
  };
  const report = { checks: [], physical: {} };
  return { calls, report, run: () => runPhysicalAcceptance(client,
    { width: 1920, height: 1080, steps: [cropStep] }, Date.now() + 5000, report) };
}

test('qualifier preflight shares the bounded, source-bound focused target rule', async () => {
  const h = preflightHarness();
  await h.run();
  assert.deepEqual(h.calls.map(({ name, arguments: args }) => [name, args.region, args.include_full]),
    [['kvm_ocr', region, true], ['kvm_run', undefined, undefined]]);
  assert.deepEqual(h.report.physical.preflight, { width: 1920, height: 1080, sha256: preflightFrame.sha256 });
});

for (const [name, changeFull, changeFocused] of [
  ['missing anchor', (o) => o.lines.shift()],
  ['visible result', (o) => o.lines.push(cropLine(cropStep.expect))],
  ['ambiguous target', (o) => o.lines.push(cropLine(cropStep.target), cropLine(cropStep.target))],
  ['changed crop frame', undefined, (o) => { o.sha256 = 'b'.repeat(64); }],
  ['changed crop dimensions', undefined, (o) => { o.height++; }],
  ['ambiguous focused target', undefined, (o) => o.lines.push(cropLine(cropStep.target))],
  ['result visible only in focused OCR', undefined, (o) => o.lines.push(cropLine(cropStep.expect))],
]) {
  test(`qualifier refuses ${name} before requesting kvm_run`, async () => {
    const h = preflightHarness(changeFull, changeFocused);
    await assert.rejects(h.run());
    assert.ok(h.calls.every(({ name }) => name === 'kvm_ocr'));
    if (changeFull) assert.equal(h.calls.length, 1);
  });
}

test('physical repeats are explicit bounded additional warm runs', () => {
  assert.equal(validatePhysicalRepeats(undefined), 0);
  assert.equal(validatePhysicalRepeats('1'), 1);
  assert.equal(validatePhysicalRepeats('60'), 60);
  for (const value of ['0', '-1', '61', '1.5', '', 'Infinity', '2x']) {
    assert.throws(() => validatePhysicalRepeats(value), /physical-repeats/);
  }
});

function cohortHarness(results) {
  let active = 0;
  let runs = 0;
  const calls = [];
  const profile = { width: 1920, height: 1080, steps: [cropStep] };
  const client = {
    listTools: async () => ({ tools: [{ name: 'kvm_run' }] }),
    async callTool(request) {
      calls.push(request.name);
      assert.equal(active++, 0, 'calls must be sequential on the same client');
      await Promise.resolve();
      active--;
      if (request.name === 'kvm_ocr') {
        return { content: [{ text: JSON.stringify({ ...preflightFrame,
          lines: [cropLine(cropStep.anchor), cropLine(cropStep.target)],
          full: { ...preflightFrame, lines: [cropLine(cropStep.anchor), cropLine(cropStep.target)] } }) }] };
      }
      const result = results[runs++];
      if (result instanceof Error) throw result;
      return { content: [{ text: JSON.stringify(result) }] };
    },
  };
  const report = { passed: false, checks: [], physical: { profileSha256: 'f'.repeat(64), wrongActions: null } };
  return { calls, report, run: (repeats = 3) => runPhysicalCohort(client, profile, Date.now() + 5000, report, repeats) };
}

const verifiedRun = (ms) => ({ passed: true, steps: [{ step: 1, action: 'click',
  before: '1'.repeat(64), after: '2'.repeat(64), verifiedMs: ms }] });

test('a successful-looking reply with the wrong action stops the cohort and contributes no timing', async () => {
  const wrong = verifiedRun(20);
  wrong.steps[0].action = 'type';
  const h = cohortHarness([verifiedRun(999), wrong, verifiedRun(10)]);
  await h.run(2);
  assert.equal(h.report.passed, false);
  const cohort = h.report.physical.cohort;
  assert.equal(cohort.runs.length, 2);
  assert.equal(cohort.runs[1].outcome, 'delivery_uncertain');
  assert.equal(cohort.runs[1].wrongActions, null);
  assert.deepEqual(cohort.workflowClientMs, { count: 0, p50: null, p95: null });
});

test('cohort retains warmup and per-run receipts; warm nearest-rank aggregates exclude warmup', async () => {
  const h = cohortHarness([verifiedRun(999), verifiedRun(10), verifiedRun(30), verifiedRun(20)]);
  await h.run();
  const cohort = h.report.physical.cohort;
  assert.equal(h.report.passed, true);
  assert.equal(h.report.physical.profileSha256, 'f'.repeat(64));
  assert.deepEqual(cohort.runs.map(({ kind, outcome }) => [kind, outcome]),
    [['warmup', 'verified'], ['warm', 'verified'], ['warm', 'verified'], ['warm', 'verified']]);
  assert.deepEqual(cohort.denominators, { requestedRuns: 4, attemptedRuns: 4, verifiedRuns: 4,
    requestedWarmRuns: 3, attemptedWarmRuns: 3, verifiedWarmRuns: 3, expectedWarmActions: 3, verifiedWarmActions: 3 });
  assert.deepEqual(cohort.actionVerifiedMs, { count: 3, p50: 20, p95: 30 });
  const times = cohort.runs.slice(1).map(({ clientMs }) => clientMs).sort((a, b) => a - b);
  assert.deepEqual(cohort.workflowClientMs, { count: 3, p50: times[1], p95: times[2] });
  assert.ok(cohort.runs.every((run) => run.wrongActions === null && run.preflight && run.steps.length === 1));
  assert.deepEqual(h.calls, Array.from({ length: 4 }, () => ['kvm_ocr', 'kvm_run']).flat());
});

for (const [name, failure, outcome] of [
  ['missing effect', { passed: false, phase: 'verification', steps: [], currentStep: 1 }, 'sent_unverified'],
  ['lost response', new Error('response lost'), 'delivery_uncertain'],
  ['malformed success', { passed: true, steps: [] }, 'delivery_uncertain'],
  ['precondition refusal', { passed: false, phase: 'precondition', steps: [], currentStep: 1 }, 'refused'],
]) {
  test(`cohort stops without retry after ${name}`, async () => {
    const h = cohortHarness([verifiedRun(999), verifiedRun(10), failure, verifiedRun(20)]);
    await h.run();
    const cohort = h.report.physical.cohort;
    assert.equal(h.report.passed, false);
    assert.equal(h.report.physical.outcome, outcome);
    assert.equal(h.report.physical.wrongActions, null);
    assert.equal(cohort.runs.length, 3);
    assert.equal(h.calls.filter((name) => name === 'kvm_run').length, 3);
    assert.equal(cohort.denominators.verifiedWarmRuns, 1);
    assert.equal(cohort.denominators.attemptedWarmRuns, 2);
    assert.deepEqual(cohort.actionVerifiedMs, { count: 1, p50: 10, p95: 10 });
  });
}

test('cohort preserves a failed stage and sanitized code without retaining the screen error', async () => {
  const h = cohortHarness([verifiedRun(999), { passed: false, phase: 'verification', steps: [], currentStep: 1,
    error: 'private screen contents' }]);
  await h.run();
  assert.equal(h.report.physical.phase, 'verification');
  assert.equal(h.report.physical.errorCode, 'workflow_failed');
  const receipt = h.report.physical.cohort.runs[1];
  assert.equal(receipt.phase, 'verification');
  assert.equal(receipt.errorCode, 'workflow_failed');
  assert.equal(JSON.stringify(h.report).includes('private screen contents'), false);
  assert.equal(h.calls.filter((name) => name === 'kvm_run').length, 2);
});

test('failed warmup produces no warm samples and no subsequent calls', async () => {
  const h = cohortHarness([new Error('lost warmup')]);
  await h.run();
  assert.equal(h.report.physical.cohort.runs.length, 1);
  assert.deepEqual(h.report.physical.cohort.actionVerifiedMs, { count: 0, p50: null, p95: null });
});

test('warm nearest-rank p95 uses rank 19 of 20, not the maximum', async () => {
  const h = cohortHarness([verifiedRun(999), ...Array.from({ length: 20 }, (_, index) => verifiedRun(20 - index))]);
  await h.run(20);
  assert.deepEqual(h.report.physical.cohort.actionVerifiedMs, { count: 20, p50: 10, p95: 19 });
});

test('expired window is a retained preflight refusal with no MCP calls', async () => {
  const report = { passed: false, checks: [], physical: {} };
  const client = { listTools: () => assert.fail('no call after expiry'), callTool: () => assert.fail('no call after expiry') };
  await runPhysicalCohort(client, { steps: [cropStep] }, Date.now() - 1, report, 2);
  assert.equal(report.passed, false);
  assert.equal(report.physical.outcome, 'refused');
  assert.equal(report.physical.cohort.runs.length, 1);
  assert.equal(report.physical.cohort.runs[0].phase, 'preflight');
  assert.deepEqual(report.physical.cohort.workflowClientMs, { count: 0, p50: null, p95: null });
});

test('cohort rejects invalid bounds before any client call or report mutation', async () => {
  const report = { physical: {} };
  await assert.rejects(runPhysicalCohort({}, {}, Date.now() + 1000, report, 61), /physical-repeats/);
  assert.deepEqual(report, { physical: {} });
});

test('CLI rejects browser repeats and invalid repeat counts before launching MCP or writing output', async () => {
  const qualify = fileURLToPath(new URL('../kvm-mcp-qualify.mjs', import.meta.url));
  for (const [value, message] of [['2', /requires --physical-profile/], ['0', /count from 1 to 60/], ['61', /count from 1 to 60/]]) {
    await assert.rejects(promisify(execFile)(process.execPath,
      [qualify, '/unused-dependencies', '/unused-ocr', '/unused-chrome', '/unused-output', '--physical-repeats', value]),
    (error) => error.code === 1 && message.test(error.stderr));
  }
});
