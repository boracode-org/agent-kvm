import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runPhysicalAcceptance } from '../lib/physical-acceptance.mjs';

const dependencies = process.env.KVM_MCP_TEST_DEPENDENCIES;
const chrome = process.env.KVM_MCP_TEST_CHROME;
const replay = process.env.KVM_PHYSICAL_REPLAY_DIR;
const ocr = fileURLToPath(new URL('../bin/kvm-ocr', import.meta.url));
const run = promisify(execFile);
const jpeg = Buffer.from('ffd8ffe000040102ffc0000b080014001e01011100ffd9', 'hex');
const timeout = 4000;
const utc = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function content(result) {
  return JSON.parse(result.content[0].text);
}

function accepted(result) {
  assert.ok(!result.isError, result.content[0].text);
  return content(result);
}

function call(client, name, args = {}, options = {}) {
  return client.callTool({ name, arguments: args }, undefined, { timeout, ...options });
}

test('in-process MCP schemas restrict clickPoint to physical visual steps', { skip: !dependencies }, async () => {
  const { computerTools } = await import('../kvm-mcp.mjs');
  const require = createRequire(path.join(dependencies, 'package.json'));
  const { z } = require('zod');
  const tools = new Map();
  computerTools({ client: {}, browser: {}, allowHid: true })({
    registerTool(name, { inputSchema }, handler) { tools.set(name, { schema: z.object(inputSchema), handler }); },
  }, z);
  const step = { action: 'click', anchor: 'Desktop', target: 'Open', expect: 'Opened',
    region: [0, 0, 1, 1], clickPoint: [0.5, 0.5] };
  assert.equal(tools.get('kvm_run').schema.safeParse({ steps: [step] }).success, true);
  assert.equal(tools.get('computer_run_visual').schema.safeParse({ steps: [step] }).success, false);
  const receipt = '12345678-1234-4234-8234-123456789abc';
  assert.equal(tools.get('kvm_click').schema.safeParse({ receipt, x: 15, y: 10, clickPoint: step.clickPoint }).success, false);
  assert.equal(tools.get('kvm_type').schema.safeParse({ receipt, text: 'Public note', clickPoint: step.clickPoint }).success, false);
  for (const name of ['computer_click', 'computer_type']) {
    assert.equal(tools.get(name).schema.safeParse({ observation: 'a'.repeat(64), mark: 'control',
      text: 'Public note', clickPoint: step.clickPoint }).success, false);
  }
  for (const change of [{ region: undefined }, { region: [0, 0, 0.4, 0.4] }, { action: 'type', text: 'Public note' }]) {
    const result = await tools.get('kvm_run').handler({ steps: [{ ...step, ...change }] });
    assert.equal(result.isError, true);
    assert.match(content(result).error, /clickPoint/);
  }
});

test('in-process MCP schemas accept dismiss only in the opt-in physical workflow', { skip: !dependencies }, async () => {
  const { computerTools } = await import('../kvm-mcp.mjs');
  const { z } = createRequire(path.join(dependencies, 'package.json'))('zod');
  function register(options) {
    const tools = new Map();
    computerTools({ client: {}, ...options })({
      registerTool(name, { inputSchema }) { tools.set(name, z.object(inputSchema)); },
    }, z);
    return tools;
  }
  const tools = register({ browser: {}, allowHid: true });
  const step = { action: 'dismiss', anchor: 'Appearance', target: 'Color menu', expect: 'Settings pane',
    region: [0.25, 0.2, 0.6, 0.8], resultRegion: [0, 0, 0.2, 1] };
  const physical = tools.get('kvm_run');
  assert.deepEqual(physical.parse({ steps: [step] }), { steps: [step] });
  assert.equal(tools.get('computer_run_visual').safeParse({ steps: [step] }).success, false);
  assert.equal(tools.get('computer_run').safeParse({ steps: [step] }).success, false);
  for (const action of ['click', 'type']) {
    const original = { ...step, action, ...(action === 'type' ? { text: 'Public note' } : {}) };
    assert.deepEqual(physical.parse({ steps: [original] }), { steps: [original] });
    assert.deepEqual(tools.get('computer_run_visual').parse({ steps: [original] }), { steps: [original] });
  }
  for (const action of ['keys', 'Escape', 'press']) {
    assert.equal(physical.safeParse({ steps: [{ ...step, action }] }).success, false);
  }
  assert.equal(physical.safeParse({ steps: [{ ...step, keys: 'Escape' }] }).success, false);
  for (const options of [{}, { browser: {} }, { allowHid: false, browser: {} }]) {
    assert.equal(register(options).has('kvm_run'), false);
  }
});

async function fixture(t, options = {}) {
  assert.ok(path.isAbsolute(dependencies));
  const directory = await mkdtemp(path.join(tmpdir(), 'kvm-mcp-hid-'));
  const clients = [];
  let service;
  t.after(async () => {
    try {
      await Promise.allSettled(clients.map((client) => client.close()));
      await service?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const { env } = process;
  const oldDirectory = env.KVM_DIR;
  env.KVM_DIR = directory;
  let startKvmMcp;
  try {
    ({ startKvmMcp } = await import('../kvm-mcp.mjs'));
  } finally {
    if (oldDirectory === undefined) delete env.KVM_DIR;
    else env.KVM_DIR = oldDirectory;
  }

  const require = createRequire(path.join(dependencies, 'package.json'));
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const bearer = randomBytes(32).toString('hex');
  const events = [];
  const device = {
    async connect() { this.token = true; },
    async snapshot() { return jpeg; },
    async openHid() { return { send: (value) => events.push(value), close() {} }; },
    async print(text) { events.push({ text }); },
  };
  service = await startKvmMcp({ dependencies, output: directory, ocr: '/usr/bin/false', token: bearer,
    port: 0, allowHid: true, windowEnds: utc(Date.now() + 60_000), device, ...options });
  const authenticatedFetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${bearer}`);
    return fetch(url, { ...init, headers });
  };

  async function connect(endpoint, afterSend, eventsStream) {
    const Base = endpoint === '/sse' ? SSEClientTransport : StreamableHTTPClientTransport;
    class ObservedTransport extends Base {
      async send(message, options) {
        try {
          await super.send(message, options);
        } catch (error) {
          afterSend?.(message, error);
          throw error;
        }
        afterSend?.(message);
      }
    }
    const client = new Client({ name: 'hid-contract-test', version: '1.0.0' });
    clients.push(client);
    const probeFetch = async (url, init) => {
      if (eventsStream && init?.method === 'GET') {
        const signal = AbortSignal.any([init.signal, eventsStream.signal]);
        const response = await authenticatedFetch(url, { ...init, signal });
        if (response.ok) eventsStream.opened.resolve();
        return response;
      }
      return authenticatedFetch(url, init);
    };
    await client.connect(new ObservedTransport(new URL(endpoint, service.url), { fetch: probeFetch }), { timeout });
    return client;
  }

  return { connect, device, directory, events };
}

async function observe(client) {
  const frame = accepted(await call(client, 'kvm_observe'));
  assert.deepEqual([frame.width, frame.height], [30, 20]);
  assert.match(frame.frameReceipt, /^[0-9a-f-]{36}$/);
  return frame;
}

async function refuse(client, tool, args) {
  const response = await call(client, tool, args);
  assert.equal(response.isError, true);
  assert.match(content(response).error, /get a fresh HDMI observation/);
}

test('MCP exposes clickPoint only for physical workflow clicks and refuses raw overrides',
  { skip: !dependencies, timeout: 15_000 }, async (t) => {
    const { connect, events } = await fixture(t);
    const client = await connect('/mcp');
    const tools = (await client.listTools()).tools;
    const schema = tools.find(({ name }) => name === 'kvm_run').inputSchema;
    assert.equal(schema.properties.steps.items.properties.clickPoint.type, 'array');
    const frame = await observe(client);
    for (const [name, args] of [
      ['kvm_click', { receipt: frame.frameReceipt, x: 15, y: 10, clickPoint: [0.5, 0.5] }],
      ['kvm_type', { receipt: frame.frameReceipt, text: 'Public note', clickPoint: [0.5, 0.5] }],
      ['kvm_run', { steps: [{ action: 'click', anchor: 'Desktop', target: 'Open', expect: 'Opened', clickPoint: [0.5, 0.5] }] }],
      ['kvm_run', { steps: [{ action: 'click', anchor: 'Desktop', target: 'Open', expect: 'Opened',
        region: [0, 0, 0.4, 0.4], clickPoint: [0.5, 0.5] }] }],
    ]) assert.equal((await call(client, name, args)).isError, true);
    assert.deepEqual(events, []);
    assert.deepEqual(accepted(await call(client, 'kvm_click', { receipt: frame.frameReceipt, x: 15, y: 10 })), { sent: true });
  });

test('HID-enabled MCP enforces real SSE session ownership and one-time receipts', { skip: !dependencies, timeout: 15_000 }, async (t) => {
  const { connect, events } = await fixture(t);
  const owner = await connect('/sse');
  const other = await connect('/sse');
  const streamable = await connect('/mcp');
  const secondStreamable = await connect('/mcp');
  const frame = await observe(owner);
  const click = { receipt: frame.frameReceipt, x: 15, y: 10 };
  await refuse(other, 'kvm_click', click);
  await refuse(streamable, 'kvm_click', click);
  assert.deepEqual(events, []);
  assert.deepEqual(accepted(await call(owner, 'kvm_click', click)), { sent: true });
  await refuse(owner, 'kvm_click', click);

  const next = await observe(streamable);
  assert.equal(next.sha256, frame.sha256);
  assert.notEqual(next.frameReceipt, frame.frameReceipt);
  await refuse(streamable, 'kvm_click', click);
  const type = { receipt: next.frameReceipt, text: 'Public note' };
  await refuse(owner, 'kvm_type', type);
  await refuse(secondStreamable, 'kvm_type', type);
  assert.deepEqual(accepted(await call(streamable, 'kvm_type', type)), { sent: true });
  await refuse(streamable, 'kvm_type', type);
  assert.deepEqual(events, [
    { event_type: 'mouse_move', event: { to: { x: 0, y: 0 } } },
    { event_type: 'mouse_button', event: { button: 'left', state: true } },
    { event_type: 'mouse_button', event: { button: 'left', state: false } },
    { text: 'Public note' },
  ]);
});

test('MCP shortcuts, wheel and right-click consume one-time receipts and reach HID in order',
  { skip: !dependencies, timeout: 15_000 }, async (t) => {
    const { connect, events } = await fixture(t);
    const client = await connect('/mcp');
    const tools = (await client.listTools()).tools.map(({ name }) => name);
    for (const name of ['kvm_press_keys', 'kvm_scroll']) assert.ok(tools.includes(name), name);

    const keys = { receipt: (await observe(client)).frameReceipt, keys: ['ControlLeft', 'AltLeft', 'Delete'], holdMs: 0 };
    assert.deepEqual(accepted(await call(client, 'kvm_press_keys', keys)), { sent: true });
    await refuse(client, 'kvm_press_keys', keys);

    const scroll = { receipt: (await observe(client)).frameReceipt, deltaY: -3 };
    assert.deepEqual(accepted(await call(client, 'kvm_scroll', scroll)), { sent: true });
    await refuse(client, 'kvm_scroll', scroll);

    const right = { receipt: (await observe(client)).frameReceipt, x: 15, y: 10, button: 'right', clicks: 2 };
    assert.deepEqual(accepted(await call(client, 'kvm_click', right)), { sent: true });

    const bad = (await observe(client)).frameReceipt;
    for (const [name, args] of [['kvm_press_keys', { receipt: bad, keys: ['NotAKey'] }],
      ['kvm_scroll', { receipt: bad, deltaY: 0 }], ['kvm_click', { receipt: bad, x: 1, y: 1, button: 'back' }]]) {
      assert.equal((await call(client, name, args)).isError, true, name);
    }
    assert.deepEqual(events.map(({ event_type: type, event }) => (type === 'key' || type === 'mouse_button'
      ? `${type}:${event.key ?? event.button}:${event.state}` : type)), [
      'key:ControlLeft:true', 'key:AltLeft:true', 'key:Delete:true',
      'key:Delete:false', 'key:AltLeft:false', 'key:ControlLeft:false',
      'mouse_wheel',
      'mouse_move',
      'mouse_button:right:true', 'mouse_button:right:false', 'mouse_button:right:true', 'mouse_button:right:false',
    ]);
  });

test('kvm_type_secret is registered only with the physical HID tools',
  { skip: !dependencies, timeout: 15_000 }, async (t) => {
    const { connect } = await fixture(t);
    const client = await connect('/mcp');
    assert.ok((await client.listTools()).tools.some(({ name }) => name === 'kvm_type_secret'));
  });

for (const endpoint of ['/sse', '/mcp']) {
  test(`kvm_watch_screen pushes a realtime notification over ${endpoint}`, { skip: !dependencies, timeout: 20_000 }, async (t) => {
    const { connect } = await fixture(t);
    const client = await connect(endpoint);
    const { createRequire } = await import('node:module');
    const require = createRequire(path.join(dependencies, 'package.json'));
    const { LoggingMessageNotificationSchema } = require('@modelcontextprotocol/sdk/types.js');
    const pushed = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => { pushed.push(n.params); });
    const result = await call(client, 'kvm_watch_screen', { duration_ms: 300, interval_ms: 60 });
    const body = accepted(result);
    assert.equal(body.watched, true);
    assert.ok(pushed.length >= 1, 'a notification arrived on the open stream');
    assert.equal(pushed[0].logger, 'kvm');
    assert.equal(pushed[0].data.event, 'frame');
  });
}

test('observation-only Streamable HTTP remains stateless',{ skip: !dependencies, timeout: 15_000 }, async (t) => {
  const { connect, events } = await fixture(t, { allowHid: false });
  const client = await connect('/mcp');
  assert.equal(client.transport.sessionId, undefined);
  const result = accepted(await call(client, 'kvm_observe'));
  assert.equal(result.frameReceipt, undefined);
  assert.deepEqual(events, []);
});

test('physical MCP startup requires an explicit future end time', async () => {
  const { startKvmMcp } = await import('../kvm-mcp.mjs');
  for (const windowEnds of [undefined, '2000-01-01T00:00:00Z']) {
    await assert.rejects(startKvmMcp({ allowHid: true, windowEnds }), /future UTC timestamp/);
  }
});

test('the server deadline stops in-flight HID and leaves both transports read-only',
  { skip: !dependencies, timeout: 15_000 }, async (t) => {
    const windowEnds = utc(Date.now() + 3200);
    const { connect, device, events } = await fixture(t, { windowEnds });
    const streamable = await connect('/mcp');
    const legacy = await connect('/sse');
    const raw = { receipt: (await observe(streamable)).frameReceipt, x: 15, y: 10 };
    const snapshot = device.snapshot;
    let captures = 0;
    device.snapshot = async () => {
      captures++;
      await delay(Math.max(0, Date.parse(windowEnds) - Date.now() + 20));
      return jpeg;
    };
    const inFlight = await call(streamable, 'kvm_click', raw);
    assert.equal(captures, 1);
    assert.equal(inFlight.isError, true);
    assert.deepEqual(events, []);
    device.snapshot = snapshot;
    for (const client of [streamable, legacy]) {
      const read = accepted(await call(client, 'kvm_observe'));
      assert.equal(read.frameReceipt, undefined);
      const later = utc(Date.now() + 60_000);
      for (const [name, args] of [
        ['kvm_click', raw],
        ['kvm_type', { receipt: raw.receipt, text: 'Public note' }],
        ['kvm_run', { steps: [{ action: 'click', target: 'Open', anchor: 'Desktop', expect: 'Opened' }] }],
        ['kvm_run', { steps: [{ action: 'click', target: 'Open', anchor: 'Desktop', expect: 'Opened' }], windowEnds: later }],
      ]) {
        const result = await call(client, name, args);
        assert.equal(result.isError, true);
        assert.match(content(result).error, /physical window expired/);
      }
    }
    assert.deepEqual(events, []);
  });

test('Streamable control sessions release their slots on client DELETE', { skip: !dependencies, timeout: 15_000 }, async (t) => {
  const { connect } = await fixture(t);
  for (let attempt = 0; attempt < 9; attempt++) {
    const client = await connect('/mcp');
    assert.match(client.transport.sessionId, /^[0-9a-f-]{36}$/);
    await client.transport.terminateSession();
    await client.close();
  }
});

function browserFixture(t, name) {
  return fixture(t, { allowHid: false, residentOcr: true, chrome, ocr,
    document: new URL(`./fixtures/${name}.html`, import.meta.url).href });
}

async function dialogSteps() {
  const profile = JSON.parse(await readFile(new URL('./fixtures/pixel-control-profile.json', import.meta.url), 'utf8'));
  return profile.steps.map((step) => ({ ...step, action: 'click', afterAnchor: 'Device control panel' }));
}

test('Streamable MCP resolves a duplicate-label canvas dialog from pixels', { skip: !dependencies || !chrome, timeout: 20_000 }, async (t) => {
  const { connect, events } = await browserFixture(t, 'pixel-control');
  const client = await connect('/mcp');
  assert.deepEqual(accepted(await call(client, 'computer_observe')).controls, []);
  const report = accepted(await call(client, 'computer_run_visual', { steps: await dialogSteps() }));
  assert.equal(report.passed, true);
  assert.deepEqual(report.steps.map(({ action }) => action), ['click', 'click']);
  assert.ok(report.steps.every(({ before, after }) => before !== after));
  assert.deepEqual(events, []);
  t.diagnostic(JSON.stringify({ transport: 'streamable', journey: 'canvas dialog', steps: report.steps }));
});

test('MCP click observation verifies Vision readback with both simulated HID arms',
  { skip: !dependencies || !replay, timeout: 15_000 }, async (t) => {
  const fresh = await replayClickObservation(t, 'fresh');
  const reuse = await replayClickObservation(t, 'reuse');
  assert.deepEqual(reuse.events, fresh.events);
  assert.deepEqual(reuse.frames, fresh.frames);
  assert.equal(reuse.ocrCalls, fresh.ocrCalls - 1);
});

async function replayClickObservation(t, clickObservation) {
  assert.ok(path.isAbsolute(replay));
  const { connect, device, directory, events } = await fixture(t, { ocr, residentOcr: true, clickObservation });
  const frames = await Promise.all(['before', '1-after', '2-after'].map(async (name) => {
    const converted = path.join(directory, `${name}.jpg`);
    await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '100', path.join(replay, `${name}.png`), '--out', converted]);
    return readFile(converted);
  }));
  let index = 0;
  let opens = 0;
  let closes = 0;
  const captures = [];
  device.snapshot = async () => { captures.push(index); return frames[index]; };
  device.openHid = async () => {
    opens++;
    return {
      send(event) {
        events.push(event);
        if (event.event_type === 'mouse_button' && event.event.state === false) index++;
      },
      close() { closes++; },
    };
  };
  const client = await connect('/sse');
  assert.deepEqual(accepted(await call(client, 'kvm_runtime')), { clickObservation });
  const steps = await dialogSteps();
  const expired = await call(client, 'kvm_run', { steps, windowEnds: '2000-01-01T00:00:00Z' });
  assert.equal(expired.isError, true);
  assert.match(content(expired).error, /future UTC/);
  assert.deepEqual([opens, closes, events.length], [0, 0, 0]);
  const qualification = { passed: false, checks: [], physical: {} };
  await runPhysicalAcceptance(client, { width: 1024, height: 768, steps }, Date.now() + timeout, qualification);
  assert.equal(qualification.passed, true);
  const report = qualification.physical;
  assert.deepEqual(report.steps.map(({ action, resultCaptures }) => [action, resultCaptures]), [['click', 1], ['click', 1]]);
  assert.equal(report.steps[0].after, report.steps[1].before);
  assert.deepEqual(report.steps.map(({ reusedBefore }) => reusedBefore), [false, clickObservation === 'reuse']);
  assert.deepEqual(captures, clickObservation === 'reuse' ? [0, 0, 0, 0, 1, 1, 1, 2] : [0, 0, 0, 0, 1, 1, 1, 1, 2]);
  assert.equal(report.outcome, 'verified');
  assert.deepEqual([index, opens, closes], [2, 2, 2]);
  assert.deepEqual(events.map(({ event_type }) => event_type), [
    'mouse_move', 'mouse_button', 'mouse_button', 'mouse_move', 'mouse_button', 'mouse_button',
  ]);
  t.diagnostic(JSON.stringify({ transport: 'legacy-sse', journey: 'simulated HID dialog',
    clickObservation, captures: captures.length - 1, ocrCalls: report.ocrCalls, events: events.length, steps: report.steps }));
  return { events, ocrCalls: report.ocrCalls,
    frames: report.steps.map(({ before, after, clickFrames }) => ({ before, after, clickFrames })) };
}

test('authenticated SSE click guard OCR A/B replay preserves captures and HID',
  { skip: !dependencies || !replay, timeout: 30_000 }, async (t) => {
    assert.ok(path.isAbsolute(replay));
    const { describeFrame } = await import('../lib/frame-control.mjs');
    const results = [];
    for (const clickGuardOcr of ['fresh', 'reuse']) {
      const { connect, device, directory, events } = await fixture(t, { ocr, residentOcr: true, clickGuardOcr });
      const [original, result] = await Promise.all(['before', '1-after'].map(async (name) => {
        const converted = path.join(directory, `${name}.jpg`);
        await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '100',
          path.join(replay, `${name}.png`), '--out', converted]);
        return readFile(converted);
      }));
      assert.deepEqual(original.subarray(0, 2), Buffer.from([0xff, 0xd8]));
      // A legal COM segment changes the encoded bytes without changing image pixels.
      const comment = Buffer.from('click guard replay');
      const header = Buffer.alloc(4);
      header.writeUInt16BE(0xfffe, 0);
      header.writeUInt16BE(comment.length + 2, 2);
      const changed = Buffer.concat([original.subarray(0, 2), header, comment, original.subarray(2)]);
      assert.notDeepEqual(changed, original);
      const frames = [original, changed, Buffer.from(changed), result];
      const captures = [];
      device.snapshot = async () => {
        assert.ok(captures.length < frames.length, 'unexpected extra capture');
        const frame = frames[captures.length];
        captures.push(describeFrame(frame).sha256);
        return frame;
      };
      const client = await connect('/sse');
      assert.deepEqual(accepted(await call(client, 'kvm_runtime')), { clickGuardOcr });
      const report = accepted(await call(client, 'kvm_run', { steps: [(await dialogSteps())[0]] }, { timeout: 15_000 }));
      assert.equal(report.passed, true);
      assert.deepEqual(captures, frames.map((frame) => describeFrame(frame).sha256));
      assert.equal(captures.length, 4);
      const step = report.steps[0];
      assert.equal(report.steps.length, 1);
      assert.equal(step.before, captures[0]);
      assert.equal(step.after, captures[3]);
      assert.deepEqual(step.clickFrames, { beforeMove: captures[1], beforePress: captures[2] });
      assert.equal(step.reusedClickGuardOcr, clickGuardOcr === 'reuse');
      assert.deepEqual(events.map(({ event_type }) => event_type), ['mouse_move', 'mouse_button', 'mouse_button']);
      assert.deepEqual(events.slice(1), [
        { event_type: 'mouse_button', event: { button: 'left', state: true } },
        { event_type: 'mouse_button', event: { button: 'left', state: false } },
      ]);
      results.push({ report, events, captures });
    }
    const [fresh, candidate] = results;
    assert.deepEqual(candidate.events, fresh.events);
    assert.deepEqual(candidate.captures, fresh.captures);
    for (const key of ['before', 'after', 'clickFrames']) {
      assert.deepEqual(candidate.report.steps[0][key], fresh.report.steps[0][key]);
    }
    // This saved dialog needs focused OCR: each guarded pass is full + crop.
    const counts = results.map(({ report }) => report.ocrCalls);
    if (fresh.report.ocrCalls === 4) assert.deepEqual(counts, [4, 3]);
    else assert.deepEqual(counts, [7, 5]);
    assert.equal(fresh.report.ocrCalls - candidate.report.ocrCalls, counts[0] === 4 ? 1 : 2);
    assert.deepEqual(results.map(({ report }) => report.ocrReuses), [0, 1]);
    t.diagnostic(JSON.stringify({ transport: 'authenticated-sse', ocrCalls: counts,
      savedGuardedPasses: 1, captures: 4, events: candidate.events }));
  });

test('Legacy MCP enters public text after a visual focus transition', { skip: !dependencies || !chrome, timeout: 20_000 }, async (t) => {
  const { connect, events } = await browserFixture(t, 'pixel-typing-control');
  const client = await connect('/sse');
  assert.deepEqual(accepted(await call(client, 'computer_observe')).controls, []);
  const anchor = 'Owned note fixture';
  const focus = 'Note field focused';
  const text = 'Verified public note';
  const open = { action: 'click', anchor, target: 'Edit note', expect: focus };
  const type = { action: 'type', anchor, target: focus, expect: text, text };
  const report = accepted(await call(client, 'computer_run_visual', { steps: [open, type] }));
  assert.equal(report.passed, true);
  assert.deepEqual(report.steps.map(({ action }) => action), ['click', 'type']);
  assert.equal(accepted(await call(client, 'computer_read_text', { element_id: 'fixture-state' })).text, text);
  assert.deepEqual(events, []);
  t.diagnostic(JSON.stringify({ transport: 'legacy-sse', journey: 'canvas typing', steps: report.steps }));
});

test('a cancelled SSE request queued behind capture never reaches HID', { skip: !dependencies, timeout: 15_000 }, async (t) => {
  const { connect, device, events } = await fixture(t);
  const queued = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const client = await connect('/sse', (message) => {
    if (message.method === 'tools/call' && message.params.name === 'kvm_type') queued.resolve();
    if (message.method === 'notifications/cancelled') cancelled.resolve();
  });
  const frame = await observe(client);
  const snapshot = device.snapshot.bind(device);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  device.snapshot = async () => {
    entered.resolve();
    await release.promise;
    throw new Error('controlled capture failure');
  };
  const blocker = call(client, 'kvm_observe');
  const controller = new AbortController();
  try {
    await entered.promise;
    const input = { receipt: frame.frameReceipt, text: 'Public note' };
    const refused = assert.rejects(call(client, 'kvm_type', input, { signal: controller.signal }), /cancelled/);
    await queued.promise;
    controller.abort(new Error('caller cancelled'));
    await refused;
    await cancelled.promise;
    device.snapshot = snapshot;
    release.resolve();
    assert.equal((await blocker).isError, true);
    assert.deepEqual(accepted(await call(client, 'kvm_type', input)), { sent: true });
    assert.deepEqual(events, [{ text: 'Public note' }]);
  } finally {
    release.resolve();
  }
});

for (const endpoint of ['/sse', '/mcp']) {
  test(`${endpoint} reports a known closed HID socket instead of a successful click`,
    { skip: !dependencies, timeout: 15_000 }, async (t) => {
      const { connect, device, events } = await fixture(t);
      const { KvmSocket } = await import('../lib/client.mjs');
      const client = await connect(endpoint);
      const frame = await observe(client);
      const open = device.openHid;
      const transport = new Writable({ write() { assert.fail('closed transport cannot accept input'); } });
      transport.destroy();
      device.openHid = async () => new KvmSocket(transport);
      const result = await call(client, 'kvm_click', { receipt: frame.frameReceipt, x: 15, y: 10 });
      assert.equal(result.isError, true);
      assert.match(content(result).error, /HID WebSocket is closed or not writable/);
      device.openHid = open;
      await observe(client);
      assert.deepEqual(events, []);
    });

  for (const [tool, method] of [
    ['kvm_run', 'snapshot'], ['kvm_observe', 'snapshot'], ['kvm_ocr', 'snapshot'],
    ['kvm_run', 'openHid'], ['kvm_observe', 'openHid'],
  ]) test(`${endpoint} cancellation interrupts ${tool} ${method} and frees the input queue`,
    { skip: !dependencies, timeout: 15_000 }, async (t) => {
      const { connect, device, events } = await fixture(t);
      const client = await connect(endpoint);
      const entered = Promise.withResolvers();
      const interrupted = Promise.withResolvers();
      const cleanup = Promise.withResolvers();
      const controller = new AbortController();
      const original = device[method];
      device[method] = async ({ signal } = {}) => {
        entered.resolve(signal);
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            interrupted.resolve();
            reject(signal.reason);
          }, { once: true });
          void cleanup.promise.then(() => reject(new Error('fixture cleanup')));
        });
      };
      const steps = [{ action: 'click', anchor: 'Desktop', target: 'Open', expect: 'Opened' }];
      const refused = assert.rejects(call(client, tool, tool === 'kvm_run' ? { steps } : {}, { signal: controller.signal }), /cancelled/);
      try {
        const operationSignal = await entered.promise;
        controller.abort(new Error('caller cancelled'));
        await refused;
        assert.ok(operationSignal instanceof AbortSignal);
        await interrupted.promise;
        device[method] = original;
        await observe(client);
        assert.deepEqual(events, []);
      } finally {
        controller.abort(new Error('caller cancelled'));
        cleanup.resolve();
      }
    });
}

for (const interruptStream of [false, true]) {
  const condition = interruptStream ? 'after the event stream disconnects' : 'while the frame guard is waiting';
  test(`Streamable HTTP delivers cancellation ${condition}`,
  { skip: !dependencies, timeout: 15_000 }, async (t) => {
    const { connect, device, events } = await fixture(t);
    const cancelled = Promise.withResolvers();
    const streamController = new AbortController();
    const eventsStream = interruptStream ? { signal: streamController.signal, opened: Promise.withResolvers() } : undefined;
    const client = await connect('/mcp', (message, error) => {
      if (message.method === 'notifications/cancelled') cancelled.resolve(error);
    }, eventsStream);
    if (eventsStream) await eventsStream.opened.promise;
    const frame = await observe(client);
    const snapshot = device.snapshot.bind(device);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    device.snapshot = async () => {
      entered.resolve();
      await release.promise;
      return snapshot();
    };
    const controller = new AbortController();
    const input = { receipt: frame.frameReceipt, text: 'Public note' };
    const refused = assert.rejects(call(client, 'kvm_type', input, { signal: controller.signal }), /cancelled/);
    try {
      await entered.promise;
      if (eventsStream) {
        streamController.abort();
        await client.listTools(undefined, { timeout });
      }
      controller.abort(new Error('caller cancelled'));
      await refused;
      assert.ifError(await cancelled.promise);
      device.snapshot = snapshot;
      release.resolve();
      await observe(client);
      assert.deepEqual(events, []);
    } finally {
      if (!controller.signal.aborted) controller.abort(new Error('caller cancelled before test cleanup'));
      release.resolve();
    }
  });
}
