#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserControl } from './lib/browser-control.mjs';

const [chrome, output] = process.argv.slice(2);
if (!path.isAbsolute(chrome ?? '') || !path.isAbsolute(output ?? '') || process.argv.length !== 4) {
  throw new Error('usage: browser-qualify.mjs <absolute Chrome binary> <absolute new output directory>');
}

await fs.mkdir(output);
const checks = [];
const browser = await BrowserControl.start(chrome, path.join(output, 'profile'));
const report = { browser: browser.version, input: 'Chrome DevTools input', checks, passed: false };

function mark(observation, role, label) {
  const candidates = observation.controls.filter((control) => control.role === role && control.label === label);
  assert.equal(candidates.length, 1, `expected one ${role} ${label}`);
  return candidates[0].mark;
}

async function capture(name) {
  await fs.writeFile(path.join(output, `${name}.png`), await browser.screenshot());
}

try {
  await browser.navigate(new URL('./tests/fixtures/browser-control.html', import.meta.url));
  let observation = await browser.observe();
  await capture('before');
  const note = 'Public KVM control proof';
  await browser.type(observation.id, mark(observation, 'textbox', 'Public note'), note);
  assert.equal(await browser.readText('#text-state'), note);
  checks.push('Real click and text input reached the fixture input handler');

  observation = await browser.observe();
  const background = mark(observation, 'button', 'Confirm');
  await browser.click(observation.id, mark(observation, 'button', 'Open confirmation'));
  assert.equal(await browser.readText('#modal-state'), 'opened');
  await capture('modal');
  await assert.rejects(browser.click(observation.id, background), /stale observation/);
  assert.equal(await browser.readText('#background-state'), 'untouched');
  checks.push('Opened a real modal and refused the old background mark');

  observation = await browser.observe();
  assert.equal(observation.modal, 'Review note');
  await browser.click(observation.id, mark(observation, 'button', 'Confirm'));
  assert.equal(await browser.readText('#modal-state'), 'confirmed');
  assert.equal(await browser.readText('#background-state'), 'untouched');
  assert.equal((await browser.observe()).modal, null);
  checks.push('Clicked the foreground Confirm and independently verified the modal closed');
  await capture('after');
  observation = await browser.observe();
  await browser.click(observation.id, mark(observation, 'link', 'Leave this document'));
  await assert.rejects(async () => {
    const deadline = performance.now() + 1500;
    do {
      await browser.screenshot();
      await delay(25);
    } while (performance.now() < deadline);
  }, /browser document changed/);
  checks.push('Refused captured pixels after the tab moved to another document');
  report.passed = true;
} finally {
  await browser.close();
  await fs.writeFile(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
}
console.log(JSON.stringify(report));
