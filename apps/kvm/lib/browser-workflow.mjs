import { setTimeout as delay } from 'node:timers/promises';

const VERIFY_TIMEOUT_MS = 1500;

export function validateSteps(steps) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 30) {
    throw new Error('expected 1–30 workflow steps');
  }
  for (const [index, step] of steps.entries()) {
    const { action, target, text, expect, confirmation } = step ?? {};
    const click = action === 'click' && target?.role === 'button';
    const type = action === 'type' && target?.role === 'textbox' && typeof text === 'string'
      && text.length > 0 && text.length <= 256 && !/[\p{Cc}]/u.test(text);
    const validConfirmation = confirmation === undefined || (click && typeof confirmation?.message === 'string'
      && confirmation.message && typeof confirmation.accept === 'boolean');
    if ((!click && !type) || !validConfirmation || typeof target?.label !== 'string' || !target.label.trim()
        || !(target.modal === null || (typeof target.modal === 'string' && target.modal.trim()))
        || typeof expect?.selector !== 'string' || !expect.selector.trim() || typeof expect.text !== 'string') {
      throw new Error(`invalid target or postcondition in step ${index + 1}`);
    }
  }
}

async function verifyTransition(browser, { selector, text }, signal) {
  const deadline = performance.now() + VERIFY_TIMEOUT_MS;
  do {
    signal?.throwIfAborted();
    const value = await browser.readText(selector);
    signal?.throwIfAborted();
    if (value === text) return;
    await delay(30, undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error('expected application state did not appear');
}

async function runStep(browser, step, signal) {
  signal?.throwIfAborted();
  const observation = await browser.observe();
  signal?.throwIfAborted();
  if (observation.modal !== step.target.modal) throw new Error('unexpected modal state before input');
  const matches = observation.controls.filter(({ role, label }) => role === step.target.role && label === step.target.label);
  if (matches.length !== 1) throw new Error(`expected one visible matching control, found ${matches.length}`);
  const previous = await browser.readText(step.expect.selector);
  signal?.throwIfAborted();
  if (previous === step.expect.text) {
    throw new Error('expected application state was already present before input');
  }
  const { mark } = matches[0];
  if (step.action === 'type') await browser.type(observation.id, mark, step.text, signal);
  else if (step.confirmation) await browser.clickConfirm(observation.id, mark, step.confirmation, signal);
  else await browser.click(observation.id, mark, signal);
  await verifyTransition(browser, step.expect, signal);
}

export async function runVerifiedSteps(browser, steps, report, signal) {
  validateSteps(steps);
  for (const [index, step] of steps.entries()) {
    report.currentStep = index + 1;
    const start = performance.now();
    try {
      await runStep(browser, step, signal);
    } catch (error) {
      throw new Error(`workflow stopped at step ${index + 1}: ${error.message}`, { cause: error });
    }
    report.steps.push({ step: index + 1, action: step.action, verifiedMs: Math.round(performance.now() - start) });
  }
  delete report.currentStep;
}
