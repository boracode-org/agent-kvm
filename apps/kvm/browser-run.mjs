#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserControl } from './lib/browser-control.mjs';
import { runVerifiedSteps, validateSteps } from './lib/browser-workflow.mjs';

async function main() {
  const [chrome, filename, output] = process.argv.slice(2);
  if (!path.isAbsolute(chrome ?? '') || !filename || !path.isAbsolute(output ?? '') || process.argv.length !== 5) {
    throw new Error('usage: browser-run.mjs <absolute Chrome binary> <workflow.json> <absolute new output directory>');
  }
  const workflow = JSON.parse(await fs.readFile(filename, 'utf8'));
  if (typeof workflow?.url !== 'string' || !workflow.url) throw new Error('expected a document URL');
  validateSteps(workflow.steps);
  const url = new URL(workflow.url, pathToFileURL(path.resolve(filename)));
  await fs.mkdir(output, { mode: 0o700 });
  const report = { passed: false, steps: [] };
  let browser;
  try {
    browser = await BrowserControl.start(chrome, path.join(output, 'profile'));
    report.browser = browser.version;
    await browser.navigate(url);
    await runVerifiedSteps(browser, workflow.steps, report);
    report.passed = true;
  } finally {
    try {
      await browser?.close();
    } finally {
      await fs.writeFile(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    }
  }
  console.log(JSON.stringify(report));
}

main().catch((error) => {
  console.error(`browser-run: ${error.message}`);
  process.exitCode = 1;
});
