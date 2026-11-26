import assert from 'node:assert/strict';
import { choosePhysicalVisualTarget } from './visual-profile.mjs';

/** Omitted preserves one-run qualification; N requests N additional warm runs. */
export function validatePhysicalRepeats(value) {
  if (value === undefined) return 0;
  const count = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
  assert.ok(Number.isInteger(count) && count <= 60, '--physical-repeats needs a count from 1 to 60');
  return count;
}

function nearestRank(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (fraction) => sorted.length ? sorted[Math.ceil(sorted.length * fraction) - 1] : null;
  return { count: sorted.length, p50: rank(0.5), p95: rank(0.95) };
}

/** Reuse one connected MCP client and an existing cyclic profile, never replay failed input.
 * The initial run warms the resident server. Only fully verified warm runs contribute
 * latency samples; workflowClientMs includes the MCP request and excludes OCR preflight.
 * Cyclic state is checked by the existing first-target preflight before every run.
 */
export async function runPhysicalCohort(client, profile, windowEnd, report, repeats) {
  repeats = validatePhysicalRepeats(String(repeats));
  const cohort = { runs: [] };
  report.physical.cohort = cohort;
  const summarize = () => {
    const warm = cohort.runs.slice(1);
    const verified = warm.filter(({ outcome }) => outcome === 'verified');
    const actions = verified.flatMap(({ steps }) => steps.map(({ verifiedMs }) => verifiedMs));
    cohort.denominators = { requestedRuns: repeats + 1, attemptedRuns: cohort.runs.length,
      verifiedRuns: cohort.runs.filter(({ outcome }) => outcome === 'verified').length,
      requestedWarmRuns: repeats, attemptedWarmRuns: warm.length, verifiedWarmRuns: verified.length,
      expectedWarmActions: repeats * profile.steps.length, verifiedWarmActions: actions.length };
    cohort.actionVerifiedMs = nearestRank(actions);
    cohort.workflowClientMs = nearestRank(verified.map(({ clientMs }) => clientMs));
  };
  report.passed = false;
  summarize();
  for (let index = 0; index <= repeats; index++) {
    const run = { passed: false, checks: [], physical: {
      outcome: 'refused', wrongActions: null, steps: [], clientMs: null, preflight: null,
    } };
    // Append before awaiting so a refused preflight still has a durable report slot.
    const receipt = run.physical;
    Object.assign(receipt, { run: index + 1, kind: index === 0 ? 'warmup' : 'warm' });
    cohort.runs.push(receipt);
    try {
      await runPhysicalAcceptance(client, profile, windowEnd, run);
    } catch {
      // Preflight exceptions occur before dispatch; runPhysicalAcceptance classifies
      // every lost/invalid workflow response as delivery_uncertain instead.
      receipt.outcome = 'refused';
      receipt.phase = 'preflight';
    }
    Object.assign(report.physical, receipt);
    summarize();
    if (!run.passed) return;
  }
  report.passed = true;
}

export function validateWindowEnd(value, now = Date.now()) {
  const end = typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) ? Date.parse(value) : NaN;
  if (!(end > now) || new Date(end).toISOString().replace('.000Z', 'Z') !== value) {
    throw new Error('physical qualification requires the window end as a future UTC timestamp');
  }
  return end;
}

// Exact known errors become bounded codes; unknown text never enters a receipt.
const physicalFailureCodes = new Map([
  ['stale HDMI frame', 'stale_frame'],
  ['screen frame did not change after input', 'unchanged_frame'],
  ['screen raster changed before input', 'raster_changed'],
  ['screen raster changed after input', 'raster_changed'],
  ['expected visible result was absent or ambiguous', 'result_unverified'],
]);

const isFrameHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isTiming = (value) => Number.isFinite(value) && value >= 0;

function physicalStepReceipt(receipt, expected, number) {
  if (!receipt || !expected) return undefined;
  const { step, action, before, after, verifiedMs } = receipt;
  if (step !== number || action !== expected.action || !isFrameHash(before) || !isFrameHash(after)
      || before === after || !isTiming(verifiedMs)) return undefined;

  const clean = { step, action, before, after, verifiedMs };
  for (const key of ['observeMs', 'dispatchMs', 'resultMs']) {
    if (isTiming(receipt[key])) clean[key] = receipt[key];
  }
  for (const key of ['resultCaptures', 'resultOcrSkips']) {
    if (Number.isSafeInteger(receipt[key]) && receipt[key] >= 0) clean[key] = receipt[key];
  }
  for (const key of ['reusedBefore', 'reusedClickGuardOcr']) {
    if (typeof receipt[key] === 'boolean') clean[key] = receipt[key];
  }
  const { beforeMove, beforePress } = receipt.clickFrames ?? {};
  const { beforeKey } = receipt.dismissFrames ?? {};
  if (action === 'click' && isFrameHash(beforeMove) && isFrameHash(beforePress)) {
    clean.clickFrames = { beforeMove, beforePress };
  }
  if (action === 'dismiss' && isFrameHash(beforeKey)) clean.dismissFrames = { beforeKey };
  return clean;
}

export function classifyPhysicalRun(result, expectedSteps) {
  const steps = [];
  const rawSteps = result?.steps;
  if (Array.isArray(rawSteps)) {
    for (const [index, receipt] of rawSteps.entries()) {
      const step = physicalStepReceipt(receipt, expectedSteps[index], index + 1);
      if (!step) break;
      steps.push(step);
    }
  }
  const validPrefix = Array.isArray(rawSteps) && steps.length === rawSteps.length;
  const failedStep = validPrefix && result?.passed === false && steps.length < expectedSteps.length
    && result.currentStep === steps.length + 1 ? result.currentStep : undefined;
  const atConnection = validPrefix && steps.length === 0 && result?.currentStep === undefined;
  let outcome = 'delivery_uncertain';
  if (result?.passed === true && validPrefix && steps.length === expectedSteps.length
      && result.currentStep === undefined && result.phase === undefined) outcome = 'verified';
  if (result?.passed === false) {
    if ((result.phase === 'connection' && atConnection) || (result.phase === 'precondition' && failedStep !== undefined)) {
      outcome = steps.length ? 'partially_verified' : 'refused';
    }
    if (result.phase === 'verification' && failedStep !== undefined) outcome = 'sent_unverified';
  }
  const failure = {};
  if (result?.passed === false) {
    if (['connection', 'precondition', 'dispatch', 'verification'].includes(result.phase)) failure.phase = result.phase;
    if (typeof result.error === 'string') failure.errorCode = physicalFailureCodes.get(result.error) ?? 'workflow_failed';
  }
  const counts = {};
  if (outcome === 'verified') {
    for (const key of ['ocrCalls', 'ocrReuses']) {
      if (Number.isSafeInteger(result[key]) && result[key] >= 0) counts[key] = result[key];
    }
  }
  return { outcome, steps, failedStep, wrongActions: null, ...failure, ...counts };
}

export async function runPhysicalAcceptance(client, profile, windowEnd, report) {
  const remaining = windowEnd - Date.now();
  if (remaining <= 0) throw new Error('the exclusive desktop window expired before preflight');
  const signal = AbortSignal.timeout(Math.min(remaining, 2 ** 31 - 1));
  assert.ok((await client.listTools(undefined, { signal })).tools.some(({ name }) => name === 'kvm_run'));
  const first = profile.steps?.[0];
  const focused = first?.action === 'click' && first.region
    && !first.region.every((edge, index) => edge === [0, 0, 1, 1][index]);
  const preflight = await client.callTool({ name: 'kvm_ocr',
    arguments: focused ? { region: first.region, include_full: true } : {} }, undefined, { signal });
  if (preflight.isError) throw new Error('physical OCR preflight was refused');
  const result = JSON.parse(preflight.content[0].text);
  const observed = focused ? result.full : result;
  if (!observed) throw new Error('physical OCR preflight requires the full source observation');
  assert.deepEqual([observed.width, observed.height], [profile.width, profile.height]);
  await choosePhysicalVisualTarget(observed, profile.steps[0], async (region) => {
    signal.throwIfAborted();
    assert.deepEqual(region, first.region);
    return result;
  });
  report.physical.preflight = { width: observed.width, height: observed.height, sha256: observed.sha256 };
  report.checks.push('The physical raster and first visual target passed preflight');
  signal.throwIfAborted();
  const started = performance.now();
  let workflow;
  try {
    const windowEnds = new Date(windowEnd).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const response = await client.callTool({ name: 'kvm_run', arguments: { steps: profile.steps, windowEnds } }, undefined, { signal });
    const body = JSON.parse(response.content[0].text);
    if (response.isError !== true || body.passed !== true) workflow = body;
  } catch {
    // The device may have received input after the client lost its response.
  }
  Object.assign(report.physical, classifyPhysicalRun(workflow, profile.steps), {
    clientMs: Math.round(performance.now() - started),
  });
  report.passed = report.physical.outcome === 'verified';
}
