import assert from 'node:assert/strict';
import test from 'node:test';
import { nearestRank, runCohortCase, runStaleControl, shellQuote, summarize, windowPlan } from '../lib/physical-cohort.mjs';

test('a window is one warm-up, eight interleaved positives and three controls', () => {
  const plan = windowPlan('w1');
  assert.equal(plan.filter(({ kind }) => kind === 'warmup').length, 1);
  assert.equal(plan[0].kind, 'warmup');
  const positives = plan.filter(({ kind }) => kind === 'positive');
  assert.deepEqual(positives.map(({ family, layout }) => `${family}-${layout}`), [
    'dialog-6', 'typing-6', 'dialog-7', 'typing-7', 'dialog-8', 'typing-8', 'dialog-9', 'typing-9']);
  assert.deepEqual(plan.filter(({ kind }) => kind === 'control').map(({ family }) => family),
    ['ambiguous', 'missing-result', 'stale']);
  assert.equal(new Set(plan.map(({ id }) => id)).size, plan.length);
  assert.ok(plan.every(({ id }) => id.startsWith('w1-')));
});

test('remote command arguments are single-quoted so a URL cannot be split or expanded', () => {
  assert.equal(shellQuote('Google Chrome'), "'Google Chrome'");
  assert.equal(shellQuote('file:///x?a=1&b=2'), "'file:///x?a=1&b=2'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

const sha = (n) => String(n).repeat(64).slice(0, 64);
const accepted = { outcome: 'accepted', reason: 'fixture_route_proven', wrongBackgroundControls: 0,
  inputAudit: { counts: {}, order: 'pass', minimumWrongActions: 0, wrongActions: 0 } };

function deps(overrides = {}) {
  const calls = [];
  return { calls, delay: async () => {}, locate: async () => ({ x: 22, y: 139 }),
    reset: async (url) => { calls.push(['reset', url]); },
    capture: async () => { calls.push(['capture']); return { path: `/frames/${calls.length}.jpg`, sha256: sha(calls.length) }; },
    runWorkflow: async () => ({ outcome: 'verified', clientMs: 1800, steps: [{}, {}] }),
    audit: async () => accepted, vision: '/vision', ...overrides };
}

test('a verified positive case with an accepted audit passes and records its timing', async () => {
  const d = deps();
  const record = await runCohortCase(d, { id: 'w1-dialog-6', family: 'dialog', layout: 6, kind: 'positive' });
  assert.equal(record.passed, true);
  assert.equal(record.physical.clientMs, 1800);
  assert.equal(record.audit.wrongActions, 0);
  assert.deepEqual(d.calls.map(([name]) => name), ['reset', 'capture', 'capture']);
  assert.match(d.calls[0][1], /family=dialog&layout=6&audit=1$/);
});

test('the measured canvas origin shapes the profile and the audit crop', async () => {
  const seen = {};
  const d = deps({
    runWorkflow: async (profile) => { seen.firstClick = profile.steps[0].clickPoint; return { outcome: 'verified', clientMs: 1, steps: [] }; },
    audit: async (options) => { seen.crop = options.crop; return accepted; },
  });
  await runCohortCase(d, { id: 'x', family: 'dialog', layout: 6, kind: 'positive' });
  assert.deepEqual(seen.crop, { x: 34, y: 729, w: 1000, h: 172 });
  assert.ok(seen.firstClick[0] * 1920 > 164 + 22);
});

test('a canvas that cannot be found stops the case before any input', async () => {
  const d = deps({ locate: async () => { throw new Error('canvas missing'); },
    runWorkflow: async () => assert.fail('must not send input') });
  const record = await runCohortCase(d, { id: 'x', family: 'dialog', layout: 6, kind: 'positive' });
  assert.equal(record.passed, false);
  assert.equal(record.reason, 'canvas_not_found');
});

test('an unexpected outcome fails the case even when the audit is clean', async () => {
  const d = deps({ runWorkflow: async () => ({ outcome: 'sent_unverified', phase: 'verification', clientMs: 900, steps: [] }) });
  const record = await runCohortCase(d, { id: 'x', family: 'dialog', layout: 6, kind: 'positive' });
  assert.equal(record.passed, false);
  assert.equal(record.reason, 'outcome_mismatch');
});

test('a refused audit leaves wrong actions unknown and fails the case', async () => {
  const d = deps({ audit: async () => ({ outcome: 'refused', reason: 'route_not_proven', inputAudit: null }) });
  const record = await runCohortCase(d, { id: 'x', family: 'dialog', layout: 6, kind: 'positive' });
  assert.equal(record.passed, false);
  assert.equal(record.reason, 'audit_not_accepted');
  assert.equal(record.audit.wrongActions, null);
});

test('a control passes only on its exact refusal phase and a clean audit', async () => {
  const d = deps({ runWorkflow: async () => ({ outcome: 'refused', phase: 'precondition', steps: [], clientMs: 300 }) });
  assert.equal((await runCohortCase(d, { id: 'a', family: 'ambiguous', layout: 7, kind: 'control' })).passed, true);
  const wrong = deps({ runWorkflow: async () => ({ outcome: 'refused', phase: 'connection', steps: [] }) });
  assert.equal((await runCohortCase(wrong, { id: 'a', family: 'ambiguous', layout: 7, kind: 'control' })).passed, false);
});

test('a throwing workflow becomes a failed record with unknown delivery, never an exception', async () => {
  const d = deps({ runWorkflow: async () => { throw new Error('socket closed'); } });
  const record = await runCohortCase(d, { id: 'x', family: 'dialog', layout: 6, kind: 'positive' });
  assert.equal(record.passed, false);
  assert.equal(record.reason, 'workflow_error');
});

test('a before frame that is not at its reset state invalidates the case before any input', async () => {
  const d = deps({ audit: async () => ({ outcome: 'refused', reason: 'invalid_fixture_evidence', inputAudit: null }),
    runWorkflow: async () => assert.fail('must not send input') });
  const record = await runCohortCase(d, { id: 'x', family: 'dialog', layout: 6, kind: 'positive' }, { preAudit: true });
  assert.equal(record.passed, false);
  assert.equal(record.reason, 'not_at_reset_state');
});

test('the stale control needs the exact refusal, a changed frame and zero fixture events', async () => {
  const zero = { outcome: 'refused', reason: 'route_not_proven', wrongBackgroundControls: null,
    inputAudit: { counts: { open: 0, confirm: 0, background: 0, outside: 0, focus: 0, type: 0, unknown: 0 }, minimumWrongActions: 0 } };
  let frames = 0;
  const d = { delay: async () => {}, vision: '/vision', reset: async () => {},
    capture: async () => ({ path: '/f.jpg', sha256: sha(++frames) }),
    observe: async () => ({ frameReceipt: 'receipt-id', sha256: sha(9) }),
    locate: async () => ({ x: 22, y: 139 }),
    click: async (receipt, point) => {
      assert.equal(receipt, 'receipt-id');
      assert.deepEqual(point, { x: 309, y: 328 });
      return { isError: true, text: JSON.stringify({ error: `stale HDMI frame` }) };
    },
    audit: async () => zero };
  const record = await runStaleControl(d);
  assert.equal(record.passed, true);
  assert.equal(record.kind, 'control');
  const sent = await runStaleControl({ ...d, click: async () => ({ isError: false, text: '{"sent":true}' }) });
  assert.equal(sent.passed, false);
  assert.equal(sent.reason, 'old_receipt_was_accepted');
  const events = await runStaleControl({ ...d, audit: async () => ({ ...zero, inputAudit: { counts: { open: 1 }, minimumWrongActions: 1 } }) });
  assert.equal(events.passed, false);
  assert.equal(events.reason, 'fixture_events_present');
});

test('nearest-rank percentiles and the gate summary use only verified positive timings', () => {
  assert.deepEqual(nearestRank([5, 1, 3, 2, 4]), { count: 5, p50: 3, p95: 5 });
  assert.deepEqual(nearestRank([]), { count: 0, p50: null, p95: null });
  const records = [
    { kind: 'positive', passed: true, physical: { clientMs: 900 }, audit: { wrongActions: 0 } },
    { kind: 'positive', passed: true, physical: { clientMs: 1100 }, audit: { wrongActions: 0 } },
    { kind: 'positive', passed: false, physical: { clientMs: 5000 }, audit: { wrongActions: null } },
    { kind: 'control', passed: true, physical: {}, audit: { wrongActions: 0 } },
  ];
  const summary = summarize(records);
  assert.equal(summary.positive.attempted, 3);
  assert.equal(summary.positive.passed, 2);
  assert.equal(summary.controls.attempted, 1);
  assert.deepEqual(summary.latencyMs, { count: 2, p50: 900, p95: 1100 });
  assert.equal(summary.unknownWrongActions, 1);
  assert.equal(summary.gate.latencyUnderOneSecond, false);
  assert.equal(summary.gate.accepted, false);
});
