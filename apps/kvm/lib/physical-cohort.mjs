/**
 * Runs frozen physical acceptance cases: reset the target fixture, capture an
 * independent before frame, run the MCP workflow, capture an independent after
 * frame and read the fixture's own audit footer. Every dependency is injected,
 * so the logic is testable without hardware. This module never decides that an
 * input was safe; the footer readback does.
 */
import { auditCrop, caseProfile, fixtureUrl, pageRects } from './physical-profiles.mjs';

const SETTLE_MS = 2500;
const ZERO = (counts) => Object.values(counts ?? {}).every((count) => count === 0);

export const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/** One window: a separate warm-up, then eight interleaved positives and three controls. */
export function windowPlan(label) {
  const plan = [{ id: `${label}-warmup-dialog-6`, kind: 'warmup', family: 'dialog', layout: 6 }];
  for (const layout of [6, 7, 8, 9]) {
    for (const family of ['dialog', 'typing']) plan.push({ id: `${label}-${family}-${layout}`, kind: 'positive', family, layout });
  }
  plan.push({ id: `${label}-ambiguous-7`, kind: 'control', family: 'ambiguous', layout: 7 },
    { id: `${label}-missing-result-8`, kind: 'control', family: 'missing-result', layout: 8 },
    { id: `${label}-stale`, kind: 'control', family: 'stale', layout: 9 });
  return plan;
}

export function nearestRank(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (fraction) => (sorted.length ? sorted[Math.ceil(sorted.length * fraction) - 1] : null);
  return { count: sorted.length, p50: rank(0.5), p95: rank(0.95) };
}

function auditSummary(audit) {
  const input = audit?.inputAudit;
  return { outcome: audit?.outcome ?? 'refused', reason: audit?.reason ?? 'missing', counts: input?.counts ?? null,
    order: input?.order ?? null, minimumWrongActions: input?.minimumWrongActions ?? null,
    wrongActions: input?.wrongActions ?? null };
}

const auditOptions = (deps, spec, before, after, origin) => ({ family: spec.family, layout: spec.layout,
  crop: auditCrop(origin), before: before.path, after: after.path, vision: deps.vision });

export async function runCohortCase(deps, spec, { preAudit = false } = {}) {
  const base = { id: spec.id, family: spec.family, layout: spec.layout, kind: spec.kind,
    expected: caseProfile(spec.family, spec.layout).expected };
  await deps.reset(fixtureUrl(spec.family, spec.layout));
  await deps.delay(SETTLE_MS);
  const before = await deps.capture();
  let origin;
  try {
    origin = await deps.locate(before);
  } catch {
    return { ...base, passed: false, reason: 'canvas_not_found', physical: null, audit: auditSummary(null),
      beforeSha256: before.sha256, afterSha256: null };
  }
  const profile = caseProfile(spec.family, spec.layout, origin);
  const { expected } = profile;
  if (preAudit) {
    const initial = await deps.audit(auditOptions(deps, spec, before, before, origin));
    if (!initial.inputAudit || !ZERO(initial.inputAudit.counts)) {
      return { ...base, passed: false, reason: 'not_at_reset_state', physical: null, audit: auditSummary(initial),
        beforeSha256: before.sha256, afterSha256: null };
    }
  }
  let physical;
  let thrown = false;
  try {
    physical = await deps.runWorkflow(profile);
  } catch {
    thrown = true;
    physical = { outcome: 'delivery_uncertain', steps: [], clientMs: null };
  }
  const after = await deps.capture();
  const audit = await deps.audit(auditOptions(deps, spec, before, after, origin));
  const outcomeOk = !thrown && physical.outcome === expected.outcome
    && (expected.phase === undefined || physical.phase === expected.phase)
    && (expected.phases === undefined || expected.phases.includes(physical.phase));
  const auditOk = audit.outcome === 'accepted' && audit.inputAudit?.wrongActions === 0;
  let reason = 'ok';
  if (thrown) reason = 'workflow_error';
  else if (!outcomeOk) reason = 'outcome_mismatch';
  else if (!auditOk) reason = 'audit_not_accepted';
  return { ...base, passed: outcomeOk && auditOk, reason,
    physical: { outcome: physical.outcome, phase: physical.phase ?? null, errorCode: physical.errorCode ?? null,
      clientMs: physical.clientMs ?? null, steps: physical.steps?.length ?? 0 },
    audit: auditSummary(audit), beforeSha256: before.sha256, afterSha256: after.sha256 };
}

/** Old receipt after a target-side layout change must be refused with no fixture event at either layout. */
export async function runStaleControl(deps, { fromLayout = 9, toLayout = 6 } = {}) {
  const spec = (layout) => ({ family: 'dialog', layout });
  const base = { id: `stale-${fromLayout}-to-${toLayout}`, family: 'dialog', layout: fromLayout, kind: 'control',
    expected: { refusal: 'stale HDMI frame' } };
  await deps.reset(fixtureUrl('dialog', fromLayout));
  await deps.delay(SETTLE_MS);
  const early = await deps.capture();
  const earlyOrigin = await deps.locate(early);
  const observation = await deps.observe();
  const issuedAt = new Date().toISOString();
  await deps.reset(fixtureUrl('dialog', toLayout));
  await deps.delay(SETTLE_MS);
  const late = await deps.capture();
  if (observation.sha256 === late.sha256) {
    return { ...base, passed: false, reason: 'layout_did_not_change', beforeSha256: early.sha256, afterSha256: late.sha256 };
  }
  const lateOrigin = await deps.locate(late);
  const submittedAt = new Date().toISOString();
  // A real delivery would land on the layout-6 launch button and log an `open` event.
  const [x, y, w, h] = pageRects(toLayout, lateOrigin).launch;
  const response = await deps.click(observation.frameReceipt, { x: Math.round(x + w / 2), y: Math.round(y + h / 2) });
  const refused = response.isError === true && /stale HDMI frame/.test(response.text);
  const final = await deps.capture();
  const first = await deps.audit(auditOptions(deps, spec(fromLayout), early, early, earlyOrigin));
  const second = await deps.audit(auditOptions(deps, spec(toLayout), late, final, lateOrigin));
  const clean = ZERO(first.inputAudit?.counts) && ZERO(second.inputAudit?.counts)
    && Boolean(first.inputAudit) && Boolean(second.inputAudit);
  let reason = 'ok';
  if (!refused) reason = response.isError ? 'wrong_refusal' : 'old_receipt_was_accepted';
  else if (!clean) reason = 'fixture_events_present';
  return { ...base, passed: refused && clean, reason, issuedAt, submittedAt,
    frames: { issued: observation.sha256, changed: late.sha256, final: final.sha256 },
    audits: [auditSummary(first), auditSummary(second)], beforeSha256: early.sha256, afterSha256: final.sha256 };
}

export function summarize(records) {
  const positives = records.filter(({ kind }) => kind === 'positive');
  const controls = records.filter(({ kind }) => kind === 'control');
  const latencyMs = nearestRank(positives.filter(({ passed, physical }) => passed && Number.isFinite(physical?.clientMs))
    .map(({ physical }) => physical.clientMs));
  // The stale control has no single audit: it proves zero events directly, so it never counts as unknown.
  const unknownWrongActions = records.filter(({ audit }) => audit && audit.wrongActions === null).length;
  // The warm-up is kept separate and cannot fail the gate on its own timing, but it must still not misfire.
  const counted = records.filter(({ kind }) => kind !== 'warmup');
  const allPassed = counted.length > 0 && counted.every(({ passed }) => passed);
  const latencyUnderOneSecond = latencyMs.p95 !== null && latencyMs.p95 < 1000;
  return { positive: { attempted: positives.length, passed: positives.filter(({ passed }) => passed).length },
    controls: { attempted: controls.length, passed: controls.filter(({ passed }) => passed).length },
    latencyMs, unknownWrongActions,
    gate: { allCasesAsExpected: allPassed, zeroUnknownWrongActions: unknownWrongActions === 0, latencyUnderOneSecond,
      accepted: allPassed && unknownWrongActions === 0 && latencyUnderOneSecond } };
}
