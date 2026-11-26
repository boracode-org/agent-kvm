import { setTimeout as delay } from 'node:timers/promises';
import { describeFrame, validatePublicText } from './frame-control.mjs';
import { choosePhysicalVisualTarget, chooseVisualTarget, validateVisualStep, verifyVisualResult } from './visual-profile.mjs';

const maxResultCaptures = 3;
const elapsed = (start) => Math.round(performance.now() - start);

export function validateVisualWorkflow(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 10) throw new Error('expected 1–10 visual steps');
  for (const [index, step] of steps.entries()) {
    try {
      validateVisualStep(step);
      if (step.action === 'type') {
        validatePublicText(step.text);
        const prior = steps[index - 1];
        if (prior?.action !== 'click' || prior.expect !== step.target) throw new Error('typing requires a verified focus click');
      } else if (!['click', 'dismiss'].includes(step.action) || step.text !== undefined) {
        throw new Error('expected a click, dismiss or public typing action');
      }
    } catch (error) {
      throw new Error(`invalid visual step ${index + 1}: ${error.message}`, { cause: error });
    }
  }
}

async function readResult(control, observe, before, step, signal, beforePress, onSkip, overlap = false) {
  const physical = Boolean(control.clickVisual) || step.action === 'dismiss';
  let failure;
  let resultOcrSkips = 0;
  const lifetime = overlap ? new AbortController() : undefined;
  const captureSignal = lifetime
    ? (signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal)
    : signal;
  let pending;
  try {
    for (let attempt = 1; attempt <= maxResultCaptures; attempt++) {
      signal?.throwIfAborted();
      const captured = pending ? await pending : { image: await control.capture({ retries: 0, afterInput: physical,
        ...(captureSignal ? { signal: captureSignal } : {}) }) };
      pending = undefined;
      signal?.throwIfAborted();
      if (captured.failed) throw captured.error;
      const { image } = captured;
      // Only physical frames already proved to fail the postcondition may bypass Vision.
      // Hash the newly captured bytes; never use cached OCR for changed pixels.
      const sourceFrame = physical ? describeFrame(image) : undefined;
      const digest = sourceFrame?.sha256;
      if (digest && (digest === before.sha256 || digest === beforePress)) {
        resultOcrSkips++;
        onSkip?.();
        failure = new Error(digest === before.sha256
          ? 'screen frame did not change after input'
          : 'expected visible result was absent or ambiguous');
        if (attempt < maxResultCaptures) await delay(30, undefined, { signal });
        continue;
      }
      if (overlap && attempt < maxResultCaptures) {
        // Dispatch has returned (including HID release). Pace the next bounded
        // capture while this changed JPEG is recognized; never run OCR in parallel.
        // Handle rejection immediately, even if current OCR later succeeds/throws.
        pending = delay(30, undefined, { signal: captureSignal })
          .then(() => control.capture({ retries: 0, afterInput: physical, signal: captureSignal }))
          .then((image) => ({ image }), (error) => ({ failed: true, error }));
      }
      const after = await observe(image);
      signal?.throwIfAborted();
      if (after.width !== before.width || after.height !== before.height) throw new Error('screen raster changed after input');
      try {
        if (after.sha256 === before.sha256) throw new Error('screen frame did not change after input');
        verifyVisualResult(after, step, step.resultRegion, step.afterAnchor ?? step.anchor);
        return { observation: after, sourceFrame,
          after: after.sha256, resultCaptures: attempt,
          ...(physical ? { resultOcrSkips } : {}) };
      } catch (error) {
        failure = error;
      }
      if (attempt < maxResultCaptures && !pending) await delay(30, undefined, { signal });
    }
    throw failure;
  } finally {
    lifetime?.abort();
  }
}

// Paired physical measurement may opt in with trial.overlapResultCapture === true.
// trial.parallelOcr pairs full/crop reads only for bounded physical click guards.
// Omitting either switch preserves its serial path; OCR reuse is a separate lever.
export async function runVisualWorkflow(steps, withControl, observe, report, signal, trial) {
  validateVisualWorkflow(steps);
  signal?.throwIfAborted();
  let previous;
  if (trial) {
    report.ocrCalls = 0;
    report.ocrReuses = 0;
  }
  async function recognize(image) {
    if (Buffer.isBuffer(image) && previous?.image.equals(image)) {
      report.ocrReuses++;
      return previous.observation;
    }
    report.ocrCalls++;
    const retained = trial.reuseIdenticalOcr && Buffer.isBuffer(image) ? Buffer.from(image) : undefined;
    const observation = await observe(retained ? Buffer.from(retained) : image);
    if (retained) previous = { image: retained, observation };
    return observation;
  }
  const observeFrame = trial ? recognize : observe;
  const workflowStarted = performance.now();
  report.phase = 'connection';
  await withControl(async (control) => {
    if (steps.some((step) => step.action === 'dismiss') && typeof control.dismiss !== 'function') {
      throw new Error('dismiss is supported only by a physical dismissal adapter');
    }
    if (steps.some((step) => step.clickPoint !== undefined) && !control.clickVisual) {
      throw new Error('clickPoint is supported only for physical visual clicks');
    }
    report.connectMs = elapsed(workflowStarted);
    let verifiedResult;
    let verifiedResultFrame;
    for (const [index, step] of steps.entries()) {
      report.currentStep = index + 1;
      report.phase = 'precondition';
      signal?.throwIfAborted();
      const started = performance.now();
      // Physical typing still captures and checks the exact full-frame hash
      // inside control.type immediately before print. Reuse only the preceding
      // click's verified observation, avoiding a duplicate workflow capture/OCR.
      const reuseFocus = control.clickVisual && step.action === 'type' && steps[index - 1]?.action === 'click';
      const observationTrial = control.clickVisual && (step.action === 'click' ? trial?.reuseClickObservation
        : step.action === 'dismiss' ? trial?.reuseDismissObservation : undefined);
      let reusedTarget;
      if (observationTrial === true && steps[index - 1]?.action === 'click') {
        try {
          if (verifiedResult?.crop === undefined && verifiedResultFrame
              && verifiedResult.sha256 === verifiedResultFrame.sha256
              && verifiedResult.width === verifiedResultFrame.width
              && verifiedResult.height === verifiedResultFrame.height) {
            reusedTarget = chooseVisualTarget(verifiedResult, step, step.resultRegion);
          }
        } catch {
          // An ineligible prior result is only a missed optimization. Observe afresh.
        }
      }
      const reusedBefore = reusedTarget !== undefined;
      const image = reuseFocus || reusedBefore ? undefined : await control.capture(signal ? { signal } : undefined);
      signal?.throwIfAborted();
      const parallelOcr = Boolean(control.clickVisual) && step.action === 'click' && trial?.parallelOcr === true
        && step.region && !step.region.every((edge, index) => edge === [0, 0, 1, 1][index]);
      async function pairedObservation(source, frame = describeFrame(source), initial = false) {
        signal?.throwIfAborted();
        report.ocrCalls += initial ? 1 : 2;
        // Both workers must drain, including after rejection/cancellation. A crop
        // outcome is consumed only by choosePhysicalVisualTarget's fallback.
        const [full, focused] = await Promise.allSettled([
          Promise.resolve().then(() => initial ? observeFrame(source) : observe(source)),
          Promise.resolve().then(() => observe(source, step.region)),
        ]);
        signal?.throwIfAborted();
        if (full.status === 'rejected') throw full.reason;
        const current = full.value;
        if (current.crop !== undefined || current.sha256 !== frame.sha256
            || current.width !== frame.width || current.height !== frame.height) {
          throw new Error('OCR frame did not match the full source capture');
        }
        return { observation: current, focused };
      }
      const paired = parallelOcr && !reusedBefore ? await pairedObservation(image, undefined, true) : undefined;
      const before = reuseFocus || reusedBefore ? verifiedResult : paired ? paired.observation : await observeFrame(image);
      if (step.action === 'type' && before.sha256 !== report.steps.at(-1)?.after) throw new Error('the verified focus frame changed');
      async function focusedTarget(observation, source, pairedFocused) {
        return choosePhysicalVisualTarget(observation, step, async (region) => {
          signal?.throwIfAborted();
          if (pairedFocused) {
            if (pairedFocused.status === 'rejected') throw pairedFocused.reason;
            return pairedFocused.value;
          }
          if (trial) report.ocrCalls++;
          const focused = await observe(source, region);
          signal?.throwIfAborted();
          return focused;
        });
      }
      const { sha256, x, y } = reusedTarget ?? (control.clickVisual
        ? await focusedTarget(before, image, paired?.focused) : chooseVisualTarget(before, step, step.resultRegion));
      signal?.throwIfAborted();
      const ready = performance.now();

      async function recheckObservation(image, frame, paired) {
        signal?.throwIfAborted();
        // Changed pixels require fresh, source-bound OCR, including in reuse trials.
        if (trial && !paired) report.ocrCalls++;
        const current = paired ? paired.observation : await observe(image);
        signal?.throwIfAborted();
        if (current.sha256 !== frame.sha256 || current.width !== frame.width || current.height !== frame.height) {
          throw new Error('OCR frame did not match the source capture');
        }
        if (current.width !== before.width || current.height !== before.height) throw new Error('screen raster changed before input');
        return current;
      }

      report.phase = 'dispatch';
      let clickFrames;
      let dismissFrames;
      let reusedClickGuardOcr = false;
      if (step.action === 'type') await control.type(sha256, step.text, signal);
      else if (step.action === 'dismiss') {
        dismissFrames = await control.dismiss(sha256, signal, async (image, frame) => {
          const current = await recheckObservation(image, frame);
          chooseVisualTarget(current, step, step.resultRegion);
        });
      }
      else if (control.clickVisual) {
        const clickX = step.clickPoint ? Math.min(before.width - 1, Math.floor(step.clickPoint[0] * before.width)) : x;
        const clickY = step.clickPoint ? Math.min(before.height - 1, Math.floor(step.clickPoint[1] * before.height)) : y;
        if (step.clickPoint && (clickX < step.region[0] * before.width || clickX > step.region[2] * before.width
            || clickY < step.region[1] * before.height || clickY > step.region[3] * before.height)) {
          throw new Error('clickPoint raster position lies outside the explicit region');
        }
        // Scoped to this click only. frame.sha256 is independently computed by
        // the capture guard, before OCR can mutate either its input or result.
        let qualifiedGuardSha;
        clickFrames = await control.clickVisual(sha256, clickX, clickY, signal, async (image, frame) => {
          signal?.throwIfAborted();
          const sourceSha = frame.sha256;
          if (trial?.reuseClickGuardOcr === true && qualifiedGuardSha === sourceSha) {
            reusedClickGuardOcr = true;
            report.ocrReuses++;
            return;
          }
          const paired = parallelOcr ? await pairedObservation(image, frame) : undefined;
          const current = await recheckObservation(image, frame, paired);
          if ((reusedBefore || trial?.reuseClickGuardOcr === true) && current.crop !== undefined) {
            throw new Error('click reuse requires a full source-bound guard observation');
          }
          const target = await focusedTarget(current, image, paired?.focused);
          if (target.x !== x || target.y !== y) throw new Error('visual target coordinates changed before input');
          signal?.throwIfAborted();
          if (trial?.reuseClickGuardOcr === true) qualifiedGuardSha = sourceSha;
        });
      }
      else await control.click(sha256, x, y, signal);
      const dispatched = performance.now();

      report.phase = 'verification';
      const { observation, sourceFrame, ...result } = await readResult(control, observeFrame, before, step, signal,
        dismissFrames?.beforeKey ?? clickFrames?.beforePress, trial ? () => { report.ocrReuses++; } : undefined,
        Boolean(control.clickVisual) && trial?.overlapResultCapture === true);
      verifiedResult = observation;
      verifiedResultFrame = sourceFrame;
      report.steps.push({ step: index + 1, action: step.action, before: sha256, ...result,
        ...(observationTrial !== undefined ? { reusedBefore } : {}),
        ...(control.clickVisual && step.action === 'click' && trial?.reuseClickGuardOcr !== undefined ? { reusedClickGuardOcr } : {}),
        ...(clickFrames ? { clickFrames } : {}),
        ...(dismissFrames ? { dismissFrames } : {}),
        observeMs: Math.round(ready - started), dispatchMs: Math.round(dispatched - ready),
        resultMs: elapsed(dispatched), verifiedMs: elapsed(started) });
    }
  });
  report.workflowMs = elapsed(workflowStarted);
  delete report.currentStep;
  delete report.phase;
}
