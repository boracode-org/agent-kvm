#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserControl } from './lib/browser-control.mjs';
import { chooseVisualTarget, observeVisual, validateVisualStep, verifyVisualResult } from './lib/visual-profile.mjs';

async function capture(browser, ocr, output, name, clip) {
  const file = path.join(output, `${name}.png`);
  const started = performance.now();
  const frame = await browser.screenshot(clip);
  const captured = performance.now();
  await fs.writeFile(file, frame, { mode: 0o600 });
  const written = performance.now();
  const result = await observeVisual(ocr, file);
  if (clip && (result.width !== clip.width || result.height !== clip.height)) {
    throw new Error('captured result region did not match the viewport projection');
  }
  return { ...result, timing: { captureMs: Math.round(captured - started),
    saveMs: Math.round(written - captured), ocrWallMs: Math.round(performance.now() - written),
    visionMs: result.ms } };
}

function resultClip({ width, height }, region) {
  if (!region) return;
  const [left, top, right, bottom] = region;
  const x = Math.floor(left * width);
  const y = Math.floor(top * height);
  return { x, y, width: Math.ceil(right * width) - x, height: Math.ceil(bottom * height) - y, scale: 1 };
}

async function main() {
  const [chrome, ocr, filename, output] = process.argv.slice(2);
  if (![chrome, ocr, output].every((entry) => entry && path.isAbsolute(entry)) || !filename || process.argv.length !== 6) {
    throw new Error('usage: browser-visual-run.mjs <Chrome path> <Vision path> <profile.json> <new output path>');
  }
  const profile = JSON.parse(await fs.readFile(filename, 'utf8'));
  if (typeof profile?.url !== 'string' || !profile.url || !Array.isArray(profile.steps)
      || profile.steps.length < 1 || profile.steps.length > 30) throw new Error('expected a URL and 1–30 visual steps');
  profile.steps.forEach(validateVisualStep);
  const url = new URL(profile.url, pathToFileURL(path.resolve(filename)));
  await fs.mkdir(output, { mode: 0o700 });
  const browser = await BrowserControl.start(chrome, path.join(output, 'profile'));
  const report = { browser: browser.version, observation: 'Vision fast on Chrome screenshots', steps: [], passed: false };
  try {
    await browser.navigate(url);
    let current;
    for (const [index, step] of profile.steps.entries()) {
      const start = performance.now();
      let initialCapture;
      if (!current) {
        current = await capture(browser, ocr, output, `${index + 1}-before`);
        initialCapture = current.timing;
      }
      const target = chooseVisualTarget(current, step);
      const dispatch = await browser.clickPixel(target);
      const clip = resultClip(current, step.resultRegion);
      const after = await capture(browser, ocr, output, `${index + 1}-after`, clip);
      verifyVisualResult(after, step);
      report.steps.push({ step: index + 1, target, resultFrame: after.sha256, dispatch, resultCapture: after.timing,
        initialCapture, resultSize: [after.width, after.height],
        verifiedMs: Math.round(performance.now() - start) });
      current = clip ? undefined : after;
    }
    report.passed = true;
  } finally {
    await browser.close();
    await fs.writeFile(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  }
  console.log(JSON.stringify(report));
}

main().catch((error) => {
  console.error(`browser-visual-run: ${error.message}`);
  process.exitCode = 1;
});
