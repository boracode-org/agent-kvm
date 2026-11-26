#!/usr/bin/env node
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { BrowserControl, describeBrowserFrame } from './lib/browser-control.mjs';
import { runVerifiedSteps } from './lib/browser-workflow.mjs';
import { KvmClient } from './lib/client.mjs';
import { redact } from './lib/config.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { createCaptureMemory } from './lib/capture-memory.mjs';
import { chooseTextTarget, findTextMatches, layoutUnchanged } from './lib/text-target.mjs';
import { auditSecretUse, readPolicy, readSecret } from './lib/secret-store.mjs';
import { captureFrame, clickFrame, describeFrame, pressKeysFrame, scrollFrame, typeFrame, withFrameControl } from './lib/frame-control.mjs';
import { createFrameReceipts } from './lib/frame-receipts.mjs';
import { validateWindowEnd } from './lib/physical-acceptance.mjs';
import { createResidentOcr } from './lib/resident-ocr.mjs';
import { normalizedOcrCrop, validateOcrRegion } from './lib/ocr-crop.mjs';
import { observeVisual } from './lib/visual-profile.mjs';
import { runVisualWorkflow } from './lib/visual-workflow.mjs';

const HOST = '127.0.0.1';
const SESSION_LIMIT = 8;
const SESSION_IDLE_MS = 10 * 60_000;
const run = promisify(execFile);
const hash = (text) => createHash('sha256').update(text).digest();
const reply = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

function limitInputWindow(signal, serverEnd, requestedEnd) {
  const now = Date.now();
  if (serverEnd !== undefined && now >= serverEnd) throw new Error('the server physical window expired');
  const end = requestedEnd === undefined ? serverEnd
    : Math.min(serverEnd ?? Infinity, validateWindowEnd(requestedEnd, now));
  if (end === undefined) return signal;
  const deadline = AbortSignal.timeout(Math.min(end - now, 2 ** 31 - 1));
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export function validateResultCapture(value, physical) {
  if (value === undefined) return undefined;
  if (!['serial', 'overlap'].includes(value)) throw new Error('--result-capture requires serial or overlap');
  if (!physical) throw new Error('--result-capture requires physical HID mode without a browser');
  return value;
}

export function validatePhysicalOcr(value, physical, residentOcr) {
  if (value === undefined) return undefined;
  if (!['serial', 'parallel'].includes(value)) throw new Error('--physical-ocr requires serial or parallel');
  if (!physical || !residentOcr) throw new Error('--physical-ocr requires resident OCR in physical HID mode without a browser');
  return value;
}

export function validateDismissObservation(value, physical) {
  if (value === undefined) return undefined;
  if (!['fresh', 'reuse'].includes(value)) throw new Error('--dismiss-observation requires fresh or reuse');
  if (!physical) throw new Error('--dismiss-observation requires physical HID mode without a browser');
  return value;
}

export function validateClickGuardOcr(value, physical) {
  if (value === undefined) return undefined;
  if (!['fresh', 'reuse'].includes(value)) throw new Error('--click-guard-ocr requires fresh or reuse');
  if (!physical) throw new Error('--click-guard-ocr requires physical HID mode without a browser');
  return value;
}

export function validateClickObservation(value, physical) {
  if (value === undefined) return undefined;
  if (!['fresh', 'reuse'].includes(value)) throw new Error('--click-observation requires fresh or reuse');
  if (!physical) throw new Error('--click-observation requires physical HID mode without a browser');
  return value;
}

// Operator-free session: log in from the local credential file when needed.
const connectClient = (client, signal) => (typeof client.ensureSession === 'function'
  ? client.ensureSession(signal ? { signal } : undefined)
  : client.connect(signal ? { signal } : undefined));

export function computerTools({ client, browser, ocr, output, allowHid, recognize, recognizeFocused,
  residentOcr = false, resultCapture, physicalOcr, dismissObservation, clickGuardOcr, clickObservation, physicalWindowEnd,
  captureMemory }) {
  if (captureMemory !== undefined && (typeof captureMemory !== 'string' || !path.isAbsolute(captureMemory))) {
    throw new Error('--capture-memory requires an absolute file path');
  }
  const memory = captureMemory === undefined ? undefined : createCaptureMemory(captureMemory);
  validateResultCapture(resultCapture, allowHid && !browser);
  validatePhysicalOcr(physicalOcr, allowHid && !browser, residentOcr);
  validateDismissObservation(dismissObservation, allowHid && !browser);
  validateClickGuardOcr(clickGuardOcr, allowHid && !browser);
  validateClickObservation(clickObservation, allowHid && !browser);
  if (physicalOcr === 'parallel' && (typeof recognize !== 'function' || typeof recognizeFocused !== 'function')) {
    throw new Error('--physical-ocr parallel requires both resident OCR workers');
  }
  const physicalTrial = [resultCapture, physicalOcr, dismissObservation, clickGuardOcr, clickObservation]
    .every((arm) => arm === undefined) ? undefined : {
    ...(resultCapture === undefined ? {} : { overlapResultCapture: resultCapture === 'overlap' }),
    ...(physicalOcr === undefined ? {} : { parallelOcr: physicalOcr === 'parallel' }),
    ...(dismissObservation === undefined ? {} : { reuseDismissObservation: dismissObservation === 'reuse' }),
    ...(clickGuardOcr === undefined ? {} : { reuseClickGuardOcr: clickGuardOcr === 'reuse' }),
    ...(clickObservation === undefined ? {} : { reuseClickObservation: clickObservation === 'reuse' }),
  };
  const frameReceipts = allowHid ? createFrameReceipts() : undefined;
  const issueFrame = (frame, context) => physicalWindowEnd === undefined || Date.now() < physicalWindowEnd
    ? frameReceipts?.issue(frame.sha256, context?.sessionId) : undefined;
  let queue = Promise.resolve();
  const serial = (operation) => (args, context) => {
    const result = queue.then(() => {
      context?.signal?.throwIfAborted();
      return operation(args, context);
    });
    queue = result.catch(() => {});
    return result.catch((error) => ({ ...reply({ error: redact(error.message) }), isError: true }));
  };

  async function capture(signal) {
    const started = performance.now();
    if (!client.token) await connectClient(client, signal);
    const connected = performance.now();
    let jpeg;
    try {
      jpeg = await captureFrame(client, signal);
    } catch (error) {
      // The appliance expired the cached session between observations.
      if (error?.code !== 'KVM_SESSION_UNAVAILABLE') throw error;
      await connectClient(client, signal);
      jpeg = await captureFrame(client, signal);
    }
    signal?.throwIfAborted();
    const frame = describeFrame(jpeg);
    const timing = { connectMs: Math.round(connected - started), captureMs: Math.round(performance.now() - connected) };
    return { jpeg, frame, timing };
  }

  async function withPrivateFrame(image, operation, extension = 'jpg') {
    const filename = path.join(output, `mcp-frame-${randomUUID()}.${extension}`);
    await writeFile(filename, image, { flag: 'wx', mode: 0o600 });
    try {
      return await operation(filename);
    } finally {
      await unlink(filename);
    }
  }

  async function readVisualFrame(image, frame, extension, region, reader = recognize) {
    const crop = region === undefined ? undefined : normalizedOcrCrop(region, frame.width, frame.height);
    const result = await withPrivateFrame(image, (filename) => observeVisual(ocr, filename, reader, crop), extension);
    if (result.sha256 !== frame.sha256 || result.width !== frame.width || result.height !== frame.height) {
      throw new Error('OCR frame did not match the source capture');
    }
    return result;
  }

  const runVisual = (withControl, observe, trial, serverWindowEnd) => async ({ steps, windowEnds }, context) => {
    const report = { steps: [], passed: false };
    try {
      const signal = limitInputWindow(context?.signal, serverWindowEnd, windowEnds);
      await runVisualWorkflow(steps, (operation) => withControl(operation, signal), observe, report, signal, trial);
      report.passed = true;
      return reply(report);
    } catch (error) {
      return { ...reply({ ...report, error: redact(error.message) }), isError: true };
    }
  };

  // Watchers go silent while a secret is being typed and for a moment after (never reveal per-keystroke changes).
  const SECRET_QUIET_MS = 2000;
  let secretQuietUntil = 0;

  return (server, z) => {
    const register = (name, description, inputSchema, fn) => server.registerTool(name, { description, inputSchema }, serial(fn));
    const currentMark = { observation: z.string().length(64), mark: z.string().max(100), clickPoint: z.never().optional() };
    const region = z.array(z.number().min(0).max(1)).length(4).optional();
    const label = z.string().min(1).max(256);
    const visualStep = { action: z.enum(['click', 'type']), anchor: label, target: label,
      expect: label, text: label.optional(), retain: label.optional(), afterAnchor: label.optional(), region,
      resultRegion: region };
    const visualSteps = { steps: z.array(z.object(visualStep).strict()).min(1).max(10) };
    const physicalSteps = { steps: z.array(z.object({ ...visualStep,
      action: z.enum(['click', 'type', 'dismiss']),
      clickPoint: z.array(z.number().min(0).max(1)).length(2).optional(),
    }).strict()).min(1).max(10) };
    register('kvm_observe', 'Read the authorized HDMI frame. A smaller optional preview is for planning. Action coordinates use the full frame.',
      { include_image: z.boolean().optional(), preview_width: z.number().int().min(320).max(1280).optional() },
      async ({ include_image, preview_width }, context) => {
        const { jpeg, frame, timing } = await capture(context?.signal);
        let image = jpeg;
        let preview;
        if (include_image && preview_width && preview_width < frame.width) {
          image = await withPrivateFrame(jpeg, async (filename) => {
            await run('/usr/bin/sips', ['--resampleWidth', String(preview_width), filename], { timeout: 3000 });
            return readFile(filename);
          });
          const reduced = describeFrame(image);
          if (reduced.width !== preview_width) throw new Error('preview width did not match the request');
          preview = { width: reduced.width, height: reduced.height, bytes: image.length, sourceBytes: jpeg.length };
        }
        context?.signal?.throwIfAborted();
        const frameReceipt = issueFrame(frame, context);
        const result = reply({ ...frame, timing, preview, frameReceipt });
        if (include_image) result.content.push({ type: 'image', mimeType: 'image/jpeg', data: image.toString('base64') });
        return result;
      });
    register('kvm_ocr', 'Read HDMI text with optional normalized region [left, top, right, bottom]. With a region, include_full adds full OCR under full from the same capture. Bounds use full-raster top-left pixels; hash and receipt identify the original JPEG.',
      { region: z.array(z.number().finite().min(0).max(1)).length(4)
        .refine((box) => box[0] < box[2] && box[1] < box[3], 'expected ordered OCR region edges').optional(),
        include_full: z.boolean().optional() },
      async ({ region, include_full }, context) => {
        if (include_full && region === undefined) throw new Error('include_full requires an OCR region');
        if (region !== undefined) validateOcrRegion(region);
        const { jpeg, frame, timing } = await capture(context?.signal);
        const started = performance.now();
        const full = include_full ? await readVisualFrame(jpeg, frame) : undefined;
        context?.signal?.throwIfAborted();
        const result = await readVisualFrame(jpeg, frame, undefined, region);
        context?.signal?.throwIfAborted();
        const wholeScreen = region === undefined ? result : full;
        if (memory && wholeScreen) await memory.record(wholeScreen);
        const frameReceipt = issueFrame(frame, context);
        return reply({ ...result, ...(include_full ? { full } : {}), frameReceipt,
          timing: { ...timing, ocrWallMs: Math.round(performance.now() - started), visionMs: result.ms } });
      });
    // Realtime: stream a notification every time the screen changes, for as long as the call runs.
    // Registered without the serial queue so it never blocks other tools; it only reads frames.
    server.registerTool('kvm_watch_screen', {
      description: 'Stream screen-change events over the open MCP stream (SSE): a notification (logger "kvm", data {event:"frame", sha256, changes, at}) is pushed each time the HDMI frame changes, for up to duration_ms. Returns a frame receipt for the final frame. Use it to react to boots, dialogs and installers without polling.',
      inputSchema: { duration_ms: z.number().int().min(100).max(300_000).optional(), interval_ms: z.number().int().min(50).max(5000).optional() },
    }, async ({ duration_ms = 30_000, interval_ms = 250 }, context) => {
      try {
        const signal = context?.signal;
        const started = performance.now();
        let last; let changes = 0; let latest;
        while (performance.now() - started < duration_ms) {
          signal?.throwIfAborted();
          const { frame } = await capture(signal);
          latest = frame;
          if (frame.sha256 !== last) {
            changes += last === undefined ? 0 : 1;
            last = frame.sha256;
            if (Date.now() < secretQuietUntil) { await delay(interval_ms, undefined, { signal }); continue; }
            await context?.sendNotification?.({ method: 'notifications/message', params: { level: 'info', logger: 'kvm',
              data: { event: 'frame', sha256: frame.sha256, changes, at: new Date().toISOString() } } });
          }
          await delay(interval_ms, undefined, { signal });
        }
        return reply({ watched: true, changes, durationMs: Math.round(performance.now() - started), frameReceipt: latest ? issueFrame(latest, context) : undefined });
      } catch (error) {
        return { ...reply({ error: redact(error.message) }), isError: true };
      }
    });
    const textQuery = { text: z.string().min(1).max(120), match: z.enum(['contains', 'exact']).optional(),
      occurrence: z.number().int().min(1).max(50).optional(), region };
    const readScreen = async (signal) => {
      const { jpeg, frame } = await capture(signal);
      return { frame, observed: await readVisualFrame(jpeg, frame) };
    };
    // Poll the live screen until the text is present (or absent), within a bounded time.
    async function pollText(query, { absent = false, timeoutMs, intervalMs }, signal) {
      const started = performance.now();
      for (let polls = 1; ; polls += 1) {
        const { frame, observed } = await readScreen(signal);
        const matches = findTextMatches(observed.lines, query, frame).length;
        const satisfied = absent ? matches === 0 : matches > 0;
        const elapsedMs = Math.round(performance.now() - started);
        if (satisfied || elapsedMs + intervalMs > timeoutMs) return { satisfied, polls, elapsedMs, matches, frame, observed };
        await delay(intervalMs, undefined, { signal });
      }
    }
    register('kvm_wait_for_text', 'Wait until text is visible on the HDMI screen (or has disappeared with absent), polling OCR for up to timeout_ms. Use it after boot, install or login steps. Returns a frame receipt for the next action.',
      { ...textQuery, absent: z.boolean().optional(), timeout_ms: z.number().int().min(0).max(60_000).optional(),
        interval_ms: z.number().int().min(200).max(5000).optional() },
      async ({ absent, timeout_ms = 10_000, interval_ms = 500, ...query }, context) => {
        const result = await pollText(query, { absent, timeoutMs: timeout_ms, intervalMs: interval_ms }, context?.signal);
        context?.signal?.throwIfAborted();
        return reply({ found: result.satisfied, ...(result.satisfied ? {} : { timedOut: true }), polls: result.polls,
          elapsedMs: result.elapsedMs, matches: result.matches, frameReceipt: issueFrame(result.frame, context) });
      });
    if (allowHid) {
      register('kvm_click_text', 'Click visible on-screen text found by OCR on the authorized physical target: no profile, region or coordinates needed. Refuses absent or ambiguous text (pass occurrence), rechecks the target position just before pressing, and can verify an expected result with expect_text.',
        { ...textQuery, button: z.enum(['left', 'right', 'middle']).optional(), clicks: z.number().int().min(1).max(5).optional(),
          expect_text: z.string().min(1).max(120).optional(), timeout_ms: z.number().int().min(0).max(30_000).optional(),
          find_timeout_ms: z.number().int().min(0).max(10_000).optional() },
        async ({ button, clicks, expect_text, timeout_ms = 3000, find_timeout_ms = 1500, ...query }, context) => {
          const signal = limitInputWindow(context?.signal, physicalWindowEnd);
          // OCR segmentation of dense text (menu bars) can differ between frames: look again before refusing.
          let polled = await pollText(query, { timeoutMs: find_timeout_ms, intervalMs: 300 }, signal);
          if (!polled.satisfied) {
            // The pointer rests on the last thing clicked and can hide the text. Park it at the right edge,
            // mid-height (never a corner: macOS hot corners act on them) and look once more.
            if (!client.token) await connectClient(client, signal);
            const { width, height } = polled.frame;
            await withFrameControl(client, ({ movePointer }) => movePointer(width - 2, Math.round(height / 2), width, height, signal), signal);
            polled = await pollText(query, { timeoutMs: Math.min(find_timeout_ms, 1500), intervalMs: 300 }, signal);
          }
          const { frame, observed } = polled;
          const target = chooseTextTarget(observed.lines, query, frame);
          frameReceipts.invalidate();
          if (!client.token) await connectClient(client, signal);
          await withFrameControl(client, ({ clickVisual }) => clickVisual(frame.sha256, target.x, target.y, signal,
            async (image, current) => {
              const now = (await readVisualFrame(image, current)).lines;
              if (findTextMatches(now, query, current).length === 0) {
                // The pointer now sits on the text and can hide it: accept only if nothing else on screen changed.
                if (layoutUnchanged(observed.lines, now, target, current)) return;
                throw new Error('target disappeared and the screen text changed before input');
              }
              const again = chooseTextTarget(now, { ...query, occurrence: target.occurrence }, current);
              if (Math.abs(again.x - target.x) > 6 || Math.abs(again.y - target.y) > 6) throw new Error('target moved before input');
            }, { ...(button ? { button } : {}), ...(clicks ? { clicks } : {}) }), signal);
          signal?.throwIfAborted();
          const summary = { clicked: true, target: { text: target.text, x: target.x, y: target.y, occurrence: target.occurrence } };
          if (expect_text) {
            const result = await pollText({ text: expect_text }, { timeoutMs: timeout_ms, intervalMs: 400 }, signal);
            return reply({ ...summary, verified: result.satisfied, changed: result.frame.sha256 !== frame.sha256,
              frameReceipt: issueFrame(result.frame, context) });
          }
          const post = (await capture(signal)).frame;
          return reply({ ...summary, changed: post.sha256 !== frame.sha256, frameReceipt: issueFrame(post, context) });
        });
    }
    if (memory) {
      register('kvm_search_captures', 'Search text that earlier full-frame kvm_ocr reads saw on the HDMI screen (newest first). Read-only history, not live state; observe again before acting.',
        { query: z.string().min(1).max(200), limit: z.number().int().min(1).max(100).optional() },
        async ({ query, limit }) => reply({ captures: await memory.search(query, limit) }));
      register('kvm_recent_captures', 'List the most recent distinct full-frame OCR captures from this device (read-only history).',
        { limit: z.number().int().min(1).max(100).optional() },
        async ({ limit }) => reply({ captures: await memory.recent(limit) }));
    }
    if (browser) {
      const visualBrowser = {
        capture: () => browser.screenshot(),
        click: (sha256, x, y, signal) => browser.clickPixel({ sha256, x, y }, signal),
        type: (sha256, text, signal) => browser.typePixel(sha256, text, signal),
      };
      register('computer_run_visual', 'Run click or public typing steps in the owned browser using pixels and visible results.',
        visualSteps, runVisual((operation) => operation(visualBrowser),
          (png) => readVisualFrame(png, describeBrowserFrame(png), 'png')));
      const confirmationShape = z.object({ message: z.string().min(1).max(500), accept: z.boolean() }).optional();
      register('computer_observe', 'List visible controls in the configured owned Chrome document.', {}, async () => reply(await browser.observe()));
      register('computer_click', 'Click a current mark in owned Chrome. An optional confirmation must match the real browser popup.',
        { ...currentMark, confirmation: confirmationShape },
        async ({ observation, mark, confirmation }, context) => {
          if (confirmation) await browser.clickConfirm(observation, mark, confirmation, context?.signal);
          else await browser.click(observation, mark, context?.signal);
          return reply({ sent: true });
        });
      register('computer_type', 'Enter public text into a current marked text field in the owned browser document.',
        { ...currentMark, text: z.string().min(1).max(256) }, async ({ observation, mark, text }, context) => {
          await browser.type(observation, mark, text, context?.signal);
          return reply({ sent: true });
        });
      register('computer_read_text', 'Check an application text result in the owned Chrome document.',
        { element_id: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,127}$/) },
        async ({ element_id }) => reply({ text: await browser.readText(`#${element_id}`) }));
      register('computer_run', 'Run a capped sequence in the owned browser. Stop immediately when a target or application postcondition fails.',
        { steps: z.array(z.object({ action: z.enum(['click', 'type']),
          target: z.object({ role: z.enum(['button', 'textbox']), label: z.string().max(256), modal: z.string().max(256).nullable() }),
          text: z.string().max(256).optional(),
          expect: z.object({ selector: z.string().min(1).max(256), text: z.string().max(512) }),
          confirmation: confirmationShape, clickPoint: z.never().optional() })).min(1).max(30) }, async ({ steps }, context) => {
          const report = { steps: [], passed: false };
          try {
            await runVerifiedSteps(browser, steps, report, context?.signal);
            report.passed = true;
            return reply(report);
          } catch (error) {
            return { ...reply({ ...report, error: redact(error.message) }), isError: true };
          }
        });
    }
    if (allowHid) {
      if (physicalTrial) register('kvm_runtime', 'Read the configured physical trial arms.', {},
        async () => reply({ ...(resultCapture === undefined ? {} : { resultCapture }),
          ...(physicalOcr === undefined ? {} : { physicalOcr }),
          ...(dismissObservation === undefined ? {} : { dismissObservation }),
          ...(clickGuardOcr === undefined ? {} : { clickGuardOcr }),
          ...(clickObservation === undefined ? {} : { clickObservation }) }));
      register('kvm_run', 'Run a verified physical HDMI workflow on the authorized target. Visual clicks recheck changed frames with fresh OCR before moving and pressing. Typing requires an unchanged verified focus frame. Stop at the first failed check.',
        { ...physicalSteps, windowEnds: z.string().length(20).optional() }, runVisual(async (operation, signal) => {
          frameReceipts.invalidate();
          if (!client.token) await connectClient(client, signal);
          signal?.throwIfAborted();
          await withFrameControl(client, operation, signal);
        }, (jpeg, region) => readVisualFrame(jpeg, describeFrame(jpeg), undefined, region,
          physicalOcr === 'parallel' && region !== undefined ? recognizeFocused : recognize), physicalTrial, physicalWindowEnd));
      register('kvm_click', 'Send one guarded click to the authorized physical target. Use fresh observed state to check the outcome.',
        { receipt: z.string().uuid(), x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
          button: z.enum(['left', 'right', 'middle']).optional(), clicks: z.number().int().min(1).max(5).optional(),
          clickPoint: z.never().optional() },
        async ({ receipt, x, y, button, clicks }, context) => {
          const signal = limitInputWindow(context?.signal, physicalWindowEnd);
          const options = { ...(button ? { button } : {}), ...(clicks ? { clicks } : {}) };
          const frame = frameReceipts.consume(receipt, context?.sessionId);
          await clickFrame(client, frame, x, y, signal, options);
          signal?.throwIfAborted();
          return reply({ sent: true });
        });
      register('kvm_press_keys', 'Press one keyboard shortcut (1–6 KeyboardEvent.code names, e.g. ControlLeft, AltLeft, Delete) on the authorized physical target for a frame the caller observed. Keys release in reverse order even on cancel.',
        { receipt: z.string().uuid(), keys: z.array(z.string().min(1).max(32)).min(1).max(6),
          holdMs: z.number().int().min(0).max(1000).optional(), any_frame: z.boolean().optional() },
        async ({ receipt, keys, holdMs, any_frame }, context) => {
          const signal = limitInputWindow(context?.signal, physicalWindowEnd);
          const frame = frameReceipts.consume(receipt, context?.sessionId);
          const options = { ...(holdMs === undefined ? {} : { holdMs }), ...(any_frame ? { anyFrame: true } : {}) };
          await pressKeysFrame(client, frame, keys, options, signal);
          signal?.throwIfAborted();
          return reply({ sent: true });
        });
      register('kvm_scroll', 'Scroll the mouse wheel vertically on the authorized physical target for a frame the caller observed. Negative deltaY scrolls up on most hosts.',
        { receipt: z.string().uuid(), deltaY: z.number().int().min(-127).max(127).refine((n) => n !== 0, 'deltaY must be non-zero') },
        async ({ receipt, deltaY }, context) => {
          const signal = limitInputWindow(context?.signal, physicalWindowEnd);
          const frame = frameReceipts.consume(receipt, context?.sessionId);
          await scrollFrame(client, frame, deltaY, signal);
          signal?.throwIfAborted();
          return reply({ sent: true });
        });
      register('kvm_type', 'Send public text into the focused field of the authorized physical target.',
        { receipt: z.string().uuid(), text: z.string().min(1).max(256), clickPoint: z.never().optional() }, async ({ receipt, text }, context) => {
          const signal = limitInputWindow(context?.signal, physicalWindowEnd);
          const frame = frameReceipts.consume(receipt, context?.sessionId);
          await typeFrame(client, frame, text, signal);
          signal?.throwIfAborted();
          return reply({ sent: true });
        });
      register('kvm_type_secret', 'Type a stored secret, named by reference, into the focused field of the authorized physical target. The value is resolved on the server from the private secret store and is never returned or logged; only the reference name appears in the result.',
        { receipt: z.string().uuid(), ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/) }, async ({ receipt, ref }, context) => {
          const signal = limitInputWindow(context?.signal, physicalWindowEnd);
          const { requireText, match } = readPolicy(ref);
          const value = readSecret(ref);
          const frame = frameReceipts.consume(receipt, context?.sessionId);
          // The policy is judged on the receipt's own frame: the screen read here must be that exact frame,
          // and typeFrame re-verifies it is still current at input time.
          const { frame: seen, observed } = await readScreen(signal);
          if (seen.sha256 !== frame) throw new Error('refused: the screen changed since the observation, observe again');
          const visible = requireText.find((word) => findTextMatches(observed.lines, { text: word, match }, seen).length > 0);
          if (!visible) throw new Error(`refused: none of the words required for ${ref} is visible on the screen`);
          auditSecretUse(ref, context?.sessionId);
          // Screen-change pushes would show the field filling character by character: keep quiet while typing and just after.
          secretQuietUntil = Number.POSITIVE_INFINITY;
          try {
            await typeFrame(client, frame, value, signal);
          } finally {
            secretQuietUntil = Date.now() + SECRET_QUIET_MS;
          }
          signal?.throwIfAborted();
          return reply({ sent: true, ref });
        });
    }
  };
}

// The MCP SDK and zod are ordinary npm dependencies of this package. `dependencies` only overrides where they are resolved from.
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export async function startKvmMcp({ dependencies = PACKAGE_ROOT, ocr, output, token, port, chrome, document, device,
  allowHid = false, windowEnds, residentOcr = false, resultCapture, physicalOcr, dismissObservation, clickGuardOcr,
  clickObservation, captureMemory }) {
  validateResultCapture(resultCapture, allowHid && !chrome && !document);
  validatePhysicalOcr(physicalOcr, allowHid && !chrome && !document, residentOcr);
  validateDismissObservation(dismissObservation, allowHid && !chrome && !document);
  validateClickGuardOcr(clickGuardOcr, allowHid && !chrome && !document);
  validateClickObservation(clickObservation, allowHid && !chrome && !document);
  const physicalWindowEnd = allowHid ? validateWindowEnd(windowEnds) : undefined;
  if (![dependencies, ocr, output].every((entry) => entry && path.isAbsolute(entry))
      || !Number.isInteger(port) || port < 0 || port > 65535 || !/^[A-Za-z0-9_-]{32,256}$/.test(token ?? '')
      || Boolean(chrome) !== Boolean(document)) throw new Error('invalid MCP launch configuration');
  const sdk = createRequire(path.join(dependencies, 'package.json'));
  const { McpServer } = sdk('@modelcontextprotocol/sdk/server/mcp.js');
  const { SSEServerTransport } = sdk('@modelcontextprotocol/sdk/server/sse.js');
  const { StreamableHTTPServerTransport } = sdk('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const { z } = sdk('zod');
  const expected = hash(`Bearer ${token}`);
  const sessions = new Map();
  const controlSessions = new Map();
  let openingSessions = 0;
  let closing = false;
  const browser = chrome ? await BrowserControl.start(chrome, path.join(output, `mcp-chrome-${randomUUID()}`)) : undefined;
  const resident = residentOcr ? createResidentOcr(ocr) : undefined;
  const focused = physicalOcr === 'parallel' ? createResidentOcr(ocr) : undefined;
  const client = device ?? new KvmClient({ cachedOnly: true });
  const register = computerTools({ client, browser, ocr, output, allowHid, recognize: resident?.recognize,
    recognizeFocused: focused?.recognize, residentOcr, resultCapture, physicalOcr, dismissObservation, clickGuardOcr,
    clickObservation, physicalWindowEnd, captureMemory });
  let url;
  const newProtocol = () => {
    const server = new McpServer({ name: 'agent-kvm', version: '1.0.0' }, { capabilities: { logging: {} } });
    register(server, z);
    return server;
  };
  const status = (response, code) => response.writeHead(code).end();

  async function closeControlSession(id) {
    const entry = controlSessions.get(id);
    if (!entry) return;
    controlSessions.delete(id);
    await entry.transport.close();
  }

  async function controlRequest(req, res) {
    const id = req.headers['mcp-session-id'];
    if (id !== undefined) {
      const entry = controlSessions.get(id);
      if (!entry) return status(res, 404);
      entry.lastSeen = performance.now();
      await entry.transport.handleRequest(req, res);
      return;
    }
    if (req.method !== 'POST') return status(res, 405);
    if (controlSessions.size + openingSessions >= SESSION_LIMIT) {
      const now = performance.now();
      await Promise.allSettled([...controlSessions].filter(([, entry]) => now - entry.lastSeen >= SESSION_IDLE_MS)
        .map(([sessionId]) => closeControlSession(sessionId)));
      if (controlSessions.size + openingSessions >= SESSION_LIMIT) return status(res, 429);
    }
    openingSessions++;
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: false,
      onsessioninitialized: (sessionId) => {
        if (!closing) controlSessions.set(sessionId, { transport, lastSeen: performance.now() });
      },
      onsessionclosed: (sessionId) => { controlSessions.delete(sessionId); } });
    try {
      await newProtocol().connect(transport);
      await transport.handleRequest(req, res);
    } finally {
      openingSessions--;
      if (!controlSessions.has(transport.sessionId)) await transport.close();
    }
  }

  const route = async (req, res) => {
    if (req.headers.host !== url.host || (req.headers.origin && req.headers.origin !== url.origin)) return status(res, 403);
    if (!timingSafeEqual(hash(req.headers.authorization ?? ''), expected)) return status(res, 401);
    if (closing) return status(res, 503);
    const parsed = new URL(req.url, url);
    if (parsed.pathname === '/sse' && req.method === 'GET') {
      if (sessions.size >= SESSION_LIMIT) return status(res, 429);
      const transport = new SSEServerTransport('/messages', res);
      const server = newProtocol();
      sessions.set(transport.sessionId, transport);
      res.once('close', () => sessions.delete(transport.sessionId));
      await server.connect(transport);
    } else if (parsed.pathname === '/messages' && req.method === 'POST') {
      const transport = sessions.get(parsed.searchParams.get('sessionId'));
      if (!transport) return status(res, 404);
      await transport.handlePostMessage(req, res);
    } else if (parsed.pathname === '/mcp') {
      if (allowHid || browser) return controlRequest(req, res);
      if (req.method !== 'POST') return status(res, 405);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: false });
      const server = newProtocol();
      res.once('close', () => { void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } else {
      status(res, 404);
    }
  };
  const listener = createServer((req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent) status(res, 500);
      else res.end();
    });
  });
  try {
    if (browser) await browser.navigate(document);
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, HOST, resolve);
    });
    url = new URL(`http://${HOST}:${listener.address().port}`);
  } catch (error) {
    await Promise.allSettled([resident?.close(), focused?.close(), browser?.close()]);
    throw error;
  }
  return {
    url,
    async close() {
      closing = true;
      await Promise.allSettled([...sessions.values()].map((session) => session.close()));
      await Promise.allSettled([...controlSessions.keys()].map((id) => closeControlSession(id)));
      const closed = new Promise((resolve) => listener.close(resolve));
      listener.closeAllConnections();
      await closed;
      await Promise.all([resident?.close(), focused?.close(), browser?.close()]);
    },
  };
}

async function readToken(filename) {
  if (!filename || !path.isAbsolute(filename)) throw new Error('provide an absolute MCP token-file reference');
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const details = await file.stat();
    if (!details.isFile() || details.size > 257 || details.uid !== process.getuid() || (details.mode & 0o077) !== 0) {
      throw new Error('the MCP token needs a private operator-owned regular file');
    }
    return (await file.readFile('utf8')).trim();
  } finally {
    await file.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    dependencies: { type: 'string' }, ocr: { type: 'string' }, output: { type: 'string' },
    port: { type: 'string', default: '8766' }, 'token-file': { type: 'string' },
    chrome: { type: 'string' }, document: { type: 'string' }, 'allow-hid': { type: 'boolean', default: false },
    'window-ends': { type: 'string' },
    'resident-ocr': { type: 'boolean', default: false },
    'result-capture': { type: 'string' },
    'physical-ocr': { type: 'string' },
    'dismiss-observation': { type: 'string' },
    'click-guard-ocr': { type: 'string' },
    'click-observation': { type: 'string' },
    'capture-memory': { type: 'string' },
  } });
  const resultCapture = validateResultCapture(values['result-capture'], values['allow-hid'] && !values.chrome && !values.document);
  const physicalOcr = validatePhysicalOcr(values['physical-ocr'], values['allow-hid'] && !values.chrome && !values.document,
    values['resident-ocr']);
  const dismissObservation = validateDismissObservation(values['dismiss-observation'],
    values['allow-hid'] && !values.chrome && !values.document);
  const clickGuardOcr = validateClickGuardOcr(values['click-guard-ocr'],
    values['allow-hid'] && !values.chrome && !values.document);
  const clickObservation = validateClickObservation(values['click-observation'],
    values['allow-hid'] && !values.chrome && !values.document);
  if (values['allow-hid']) validateWindowEnd(values['window-ends']);
  const service = await startKvmMcp({ ...values, port: Number(values.port), token: await readToken(values['token-file']),
    allowHid: values['allow-hid'], windowEnds: values['window-ends'], residentOcr: values['resident-ocr'],
    resultCapture, physicalOcr, dismissObservation, clickGuardOcr, clickObservation,
    captureMemory: values['capture-memory'] });
  console.log(`KVM MCP listening on port ${service.url.port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void service.close(); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((error) => {
  console.error(`kvm-mcp: ${redact(error.message)}`);
  process.exitCode = 1;
});
