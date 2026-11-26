#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describeFrame } from './lib/frame-control.mjs';
import { chooseVisualTarget, observeVisual } from './lib/visual-profile.mjs';

try {
  const [ocr, jpeg, filename, index] = process.argv.slice(2);
  if (!path.isAbsolute(ocr ?? '') || !jpeg || !filename || !/^[1-9][0-9]*$/.test(index ?? '') || process.argv.length !== 6) {
    throw new Error('usage: frame-find.mjs <Vision path> <frame.jpg> <profile.json> <step number>');
  }
  const step = JSON.parse(await readFile(filename, 'utf8')).steps?.[Number(index) - 1];
  if (!step) throw new Error('profile does not contain that visual step');
  const frame = describeFrame(await readFile(jpeg));
  const observation = await observeVisual(ocr, jpeg);
  if (observation.sha256 !== frame.sha256 || observation.width !== frame.width || observation.height !== frame.height) {
    throw new Error('recognized pixels do not match the HDMI frame');
  }
  console.log(JSON.stringify(chooseVisualTarget(observation, step)));
} catch (error) {
  console.error(`frame-find: ${error.message}`);
  process.exitCode = 1;
}
