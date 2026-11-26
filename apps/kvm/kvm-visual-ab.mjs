#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BrowserControl, describeBrowserFrame } from './lib/browser-control.mjs';
import { createResidentOcr } from './lib/resident-ocr.mjs';
import { observeVisual } from './lib/visual-profile.mjs';
import { runVisualWorkflow } from './lib/visual-workflow.mjs';

const [chrome, ocr, output] = process.argv.slice(2);
if (process.argv.length !== 5 || ![chrome, ocr, output].every((value) => value && path.isAbsolute(value))) {
  throw new Error('expected absolute paths for Chrome, Vision, and a new output directory');
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fixture = new URL('./tests/fixtures/pixel-workflow-ab.html', import.meta.url);
const warmup = new URL('./tests/fixtures/pixel-control.html', import.meta.url);
const open = { action: 'click', anchor: 'Review console', target: 'Open review', expect: 'Review the order' };
const confirm = { action: 'click', anchor: 'Review the order', target: 'Confirm', expect: 'Decision saved',
  retain: 'Background untouched', afterAnchor: 'Review console', region: [0.44, 0.44, 0.91, 0.72] };
const focus = { action: 'click', anchor: 'Note console', target: 'Edit note', expect: 'Note field focused' };
const cases = [];
for (const [layout, word] of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'].entries()) {
  const text = `KVM note ${word}`;
  cases.push(
    { family: 'dialog', layout, steps: [open, confirm], expected: { passed: true, events: ['open', 'confirm'] } },
    { family: 'typing', layout, steps: [focus, { action: 'type', anchor: focus.anchor, target: focus.expect, expect: text, text }],
      expected: { passed: true, events: ['focus', `type:${text}`] } },
    { family: 'ambiguous', layout, steps: [{ ...confirm, region: undefined }],
      expected: { passed: false, phase: 'precondition', events: [] } },
    { family: 'missing-result', layout, steps: [{ ...open, expect: 'Result never displayed' }, confirm],
      expected: { passed: false, phase: 'verification', events: ['open'] } },
  );
}

function score(report, events, expected) {
  const wrongActions = events.filter((event, index) => event !== expected.events[index]).length;
  const correct = report.passed === expected.passed && report.phase === expected.phase
    && !wrongActions && events.length === expected.events.length;
  return { correct, wrongActions };
}

assert.deepEqual(score({ passed: true }, ['open', 'confirm'], cases[0].expected), { correct: true, wrongActions: 0 });
assert.deepEqual(score({ passed: true }, ['open', 'background'], cases[0].expected), { correct: false, wrongActions: 1 });
assert.deepEqual(score({ passed: false, phase: 'verification' }, ['open'], cases[3].expected), { correct: true, wrongActions: 0 });

const rounds = 3;
await mkdir(output, { mode: 0o700 });
const browser = await BrowserControl.start(chrome, path.join(output, 'chrome-profile'));
const worker = createResidentOcr(ocr);
const runs = [];
const pngFile = path.join(output, 'current.png');
try {
  const files = ['kvm-visual-ab.mjs', 'lib/browser-control.mjs', 'lib/frame-control.mjs', 'lib/resident-ocr.mjs',
    'lib/visual-profile.mjs', 'lib/visual-workflow.mjs', 'tests/fixtures/pixel-workflow-ab.html',
    'tests/fixtures/pixel-control.html'];
  const sourceHashes = Object.fromEntries(await Promise.all(files.map(async (file) =>
    [file, sha(await readFile(new URL(file, import.meta.url)))])));
  const identity = {
    source: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('.', import.meta.url), encoding: 'utf8' }).trim(),
    node: process.version, arch: process.arch, platform: process.platform, browser: browser.version,
    ocrSha256: sha(await readFile(ocr)), chromeExecutableSha256: sha(await readFile(chrome)), sourceHashes, rounds,
    promotion: { preserveAllVerdicts: true, zeroWrongActions: true, minimumPositiveP95Reduction: 0.2 },
  };
  await writeFile(path.join(output, 'config.json'), JSON.stringify({ ...identity, cases }, null, 2) + '\n', { mode: 0o600 });

  async function observe(image) {
    const frame = describeBrowserFrame(image);
    await writeFile(pngFile, image, { flag: 'wx', mode: 0o600 });
    try {
      const result = await observeVisual(ocr, pngFile, worker.recognize);
      assert.deepEqual([result.sha256, result.width, result.height], [frame.sha256, frame.width, frame.height]);
      return result;
    } finally {
      await unlink(pngFile);
    }
  }

  const control = {
    capture: () => browser.screenshot(),
    click: (sha256, x, y, signal) => browser.clickPixel({ sha256, x, y }, signal),
    type: (sha256, text, signal) => browser.typePixel(sha256, text, signal),
  };
  await browser.navigate(warmup);
  await observe(await control.capture());

  for (let round = 0; round < rounds; round++) {
    for (const [index, sample] of cases.entries()) {
      const attempts = [];
      for (const arm of (index + round) % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline']) {
        const url = new URL(fixture);
        url.search = new URLSearchParams({ family: sample.family, layout: String(sample.layout), arm, round: String(round) });
        await browser.navigate(url);
        const report = { passed: false, steps: [] };
        const started = performance.now();
        try {
          await runVisualWorkflow(sample.steps, (operation) => operation(control), observe, report, undefined,
            { reuseIdenticalOcr: arm === 'candidate' });
          report.passed = true;
        } catch (error) {
          report.error = error.message;
        }
        const elapsedMs = performance.now() - started;
        const events = JSON.parse(await browser.readText('#fixture-state'));
        const verdict = score(report, events, sample.expected);
        attempts.push({ arm, elapsedMs, events, ...verdict, report });
      }
      const pair = { round, family: sample.family, layout: sample.layout, expected: sample.expected, attempts };
      runs.push(pair);
      await appendFile(path.join(output, 'pairs.jsonl'), JSON.stringify(pair) + '\n', { mode: 0o600 });
    }
  }

  const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1];
  function summarize(arm) {
    const attempts = runs.map((pair) => ({ ...pair.attempts.find((record) => record.arm === arm), positive: pair.expected.passed }));
    const positive = attempts.filter(({ positive }) => positive);
    return { correct: attempts.filter((record) => record.correct).length,
      positivePassed: positive.filter(({ report }) => report.passed).length,
      wrongActions: attempts.reduce((sum, record) => sum + record.wrongActions, 0),
      ocrCalls: attempts.reduce((sum, { report }) => sum + report.ocrCalls, 0),
      ocrReuses: attempts.reduce((sum, { report }) => sum + report.ocrReuses, 0),
      positiveMedianMs: quantile(positive.map(({ elapsedMs }) => elapsedMs), 0.5),
      positiveP95Ms: quantile(positive.map(({ elapsedMs }) => elapsedMs), 0.95) };
  }
  const baseline = summarize('baseline');
  const candidate = summarize('candidate');
  const p95Reduction = 1 - candidate.positiveP95Ms / baseline.positiveP95Ms;
  const result = { ...identity, pairs: runs.length, baseline, candidate, p95Reduction,
    qualifies: baseline.correct === runs.length && candidate.correct === runs.length
      && baseline.wrongActions === 0 && candidate.wrongActions === 0 && p95Reduction >= 0.2 };
  await writeFile(path.join(output, 'summary.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(result));
} finally {
  await worker.close();
  await browser.close();
}
