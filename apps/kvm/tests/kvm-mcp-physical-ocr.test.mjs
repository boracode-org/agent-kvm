import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const moduleMocks = process.execArgv.includes('--experimental-test-module-mocks');
const offline = { skip: moduleMocks ? false : 'requires --experimental-test-module-mocks' };
const schema = new Proxy(() => schema, { get: () => schema });
const workers = [];
const workflows = [];
let listener;
let failListen = false;
let workflow;
let registered;
const jpeg = Buffer.from('ffd8ffe000040102ffc0000b080014001e01011100ffd9', 'hex');
const region = [0.2, 0.2, 0.8, 0.8];

if (moduleMocks) {
  mock.module('../lib/resident-ocr.mjs', { namedExports: {
    createResidentOcr() {
      const worker = { calls: [], closed: false, failClose: false,
        async recognize(filename, crop) {
          worker.calls.push({ jpeg: await readFile(filename), crop });
          return { width: 30, height: 20, lines: [], ...(crop ? { crop } : {}) };
        },
        async close() { worker.closed = true; if (worker.failClose) throw new Error('worker close failed'); },
      };
      workers.push(worker);
      return worker;
    },
  } });
  mock.module('../lib/visual-workflow.mjs', { namedExports: {
    validateVisualWorkflow() {},
    async runVisualWorkflow(...args) { workflows.push(args); await workflow?.(...args); },
  } });
  mock.module('node:module', { namedExports: {
    createRequire: () => (name) => {
      if (name === 'zod') return { z: schema };
      if (name.endsWith('/mcp.js')) return { McpServer: class {
        registerTool(name, config, handler) { registered.set(name, handler); }
        async connect() {}
      } };
      if (name.endsWith('/sse.js')) return { SSEServerTransport: class { sessionId = 'offline'; async close() {} } };
      if (name.endsWith('/streamableHttp.js')) return { StreamableHTTPServerTransport: class {} };
      assert.fail(`unexpected dependency ${name}`);
    },
  } });
  mock.module('node:http', { namedExports: {
    createServer(route) {
      listener = new EventEmitter();
      listener.route = route;
      listener.listen = (port, host, ready) => failListen ? listener.emit('error', new Error('offline listen failure')) : ready();
      listener.address = () => ({ port: 12345 });
      listener.close = (done) => done();
      listener.closeAllConnections = () => {};
      return listener;
    },
  } });
}
const launcher = await import('../kvm-mcp.mjs');
const qualifier = await import('../kvm-mcp-qualify.mjs');
const decode = (reply) => JSON.parse(reply.content[0].text);

function tools(options) {
  const handlers = new Map();
  launcher.computerTools({ client: {}, ...options })({
    registerTool(name, config, handler) { handlers.set(name, handler); },
  }, schema);
  return handlers;
}

test('physical OCR validates resident physical-only arms before opening resources', offline, async () => {
  assert.equal(launcher.validatePhysicalOcr(undefined, false, false), undefined);
  for (const arm of ['serial', 'parallel']) {
    assert.equal(launcher.validatePhysicalOcr(arm, true, true), arm);
    for (const [physical, resident] of [[false, true], [true, false], [false, false]]) {
      assert.throws(() => launcher.validatePhysicalOcr(arm, physical, resident), /physical-ocr.*resident.*physical/i);
    }
    for (const change of [{ allowHid: false }, { residentOcr: false }, { chrome: '/browser' }, { document: 'file:///fixture' }]) {
      await assert.rejects(launcher.startKvmMcp({ physicalOcr: arm, allowHid: true, residentOcr: true, ...change }), /physical-ocr/i);
    }
    assert.throws(() => tools({ physicalOcr: arm, allowHid: true, residentOcr: true, browser: {} }), /physical-ocr/i);
  }
  for (const value of ['', 'overlap', null, true]) {
    assert.throws(() => launcher.validatePhysicalOcr(value, true, true), /serial.*parallel/i);
  }
  for (const callbacks of [{}, { recognize: async () => {} }, { recognizeFocused: async () => {} }]) {
    assert.throws(() => tools({ allowHid: true, residentOcr: true, physicalOcr: 'parallel', ...callbacks }), /both resident/i);
  }
});

test('physical OCR and result capture compose their trial and runtime receipt; browser and defaults stay unchanged', offline, async () => {
  for (const physicalOcr of [undefined, 'serial', 'parallel']) {
    for (const resultCapture of [undefined, 'serial', 'overlap']) {
      const handlers = tools({ allowHid: true, residentOcr: true, physicalOcr, resultCapture,
        recognize: async () => {}, recognizeFocused: async () => {} });
      await handlers.get('kvm_run')({ steps: [] });
      const trial = { ...(resultCapture === undefined ? {} : { overlapResultCapture: resultCapture === 'overlap' }),
        ...(physicalOcr === undefined ? {} : { parallelOcr: physicalOcr === 'parallel' }) };
      assert.deepEqual(workflows.at(-1)[5], Object.keys(trial).length ? trial : undefined);
      if (physicalOcr === undefined && resultCapture === undefined) assert.equal(handlers.has('kvm_runtime'), false);
      else assert.deepEqual(decode(await handlers.get('kvm_runtime')({})), {
        ...(resultCapture === undefined ? {} : { resultCapture }), ...(physicalOcr === undefined ? {} : { physicalOcr }),
      });
    }
  }
  const browser = tools({ browser: {}, residentOcr: true });
  await browser.get('computer_run_visual')({ steps: [] });
  assert.equal(workflows.at(-1)[5], undefined);
  assert.equal(browser.has('kvm_runtime'), false);
});

async function serviceFixture(t, physicalOcr, changes = {}) {
  workers.length = 0;
  registered = new Map();
  workflow = undefined;
  const output = await mkdtemp(path.join(tmpdir(), 'kvm-physical-ocr-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const token = 'offline-fixture-bearer-reference-12345';
  const windowEnds = new Date(Date.now() + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const service = await launcher.startKvmMcp({ dependencies: '/offline/deps', ocr: '/offline/ocr', output,
    token, port: 0, allowHid: true, windowEnds, residentOcr: true, physicalOcr,
    device: { token: true, async snapshot() { return jpeg; }, async openHid() {
      return { send() { assert.fail('HID is forbidden'); }, close() {} };
    } }, ...changes });
  t.after(() => service.close());
  const response = new EventEmitter();
  response.writeHead = (code) => { assert.fail(`offline registration refused: ${code}`); };
  listener.route({ method: 'GET', url: '/sse', headers: { host: service.url.host, authorization: `Bearer ${token}` } }, response);
  return { service, output };
}

test('parallel mode owns a second worker only for cropped physical kvm_run reads, keeping preflight serial', offline, async (t) => {
  const { output } = await serviceFixture(t, 'parallel');
  assert.equal(workers.length, 2);
  workflow = async (steps, control, observe) => {
    const [full, focused] = await Promise.all([observe(jpeg), observe(jpeg, region)]);
    assert.equal(full.sha256, focused.sha256);
    assert.deepEqual([full.width, full.height], [focused.width, focused.height]);
  };
  assert.ok(!(await registered.get('kvm_run')({ steps: [] })).isError);
  assert.equal(workers[0].calls.length, 1);
  assert.equal(workers[0].calls[0].crop, undefined);
  assert.equal(workers[1].calls.length, 1);
  assert.ok(workers[1].calls[0].crop);
  assert.ok(workers.every((worker) => worker.calls[0].jpeg.equals(jpeg)));
  const preflight = await registered.get('kvm_ocr')({ region, include_full: true });
  assert.ok(!preflight.isError, preflight.content[0].text);
  assert.equal(workers[0].calls.length, 3);
  assert.equal(workers[0].calls[1].crop, undefined);
  assert.ok(workers[0].calls[2].crop);
  assert.equal(workers[1].calls.length, 1);
  assert.deepEqual(await readdir(output), []);
});

test('serial and omitted arms keep one resident worker and route all OCR through it', offline, async (t) => {
  for (const arm of [undefined, 'serial']) {
    const { service } = await serviceFixture(t, arm);
    assert.equal(workers.length, 1);
    workflow = async (steps, control, observe) => { await observe(jpeg); await observe(jpeg, region); };
    assert.ok(!(await registered.get('kvm_run')({ steps: [] })).isError);
    assert.equal(workers[0].calls.length, 2);
    await service.close();
    assert.ok(workers.every((worker) => worker.closed));
  }
});

test('omitting resident OCR and the trial creates no resident workers or runtime tool', offline, async (t) => {
  await serviceFixture(t, undefined, { residentOcr: false });
  assert.equal(workers.length, 0);
  assert.equal(registered.has('kvm_runtime'), false);
});

test('both workers close on shutdown even when one close rejects', offline, async (t) => {
  const { service } = await serviceFixture(t, 'parallel');
  workers[0].failClose = true;
  await assert.rejects(service.close(), /close failed/i);
  assert.equal(workers.length, 2);
  assert.ok(workers.every((worker) => worker.closed));
  workers[0].failClose = false;
});

test('failed startup closes both owned workers', offline, async (t) => {
  failListen = true;
  try { await assert.rejects(serviceFixture(t, 'parallel'), /offline listen failure/); }
  finally { failListen = false; }
  assert.equal(workers.length, 2);
  assert.ok(workers.every((worker) => worker.closed));
});

test('qualifier forwards physical OCR and records only a matching authenticated arm', offline, async () => {
  assert.deepEqual(qualifier.physicalOcrLauncherArgs(undefined, false, false), []);
  for (const arm of ['serial', 'parallel']) {
    assert.deepEqual(qualifier.physicalOcrLauncherArgs(arm, true, true), ['--physical-ocr', arm]);
    assert.throws(() => qualifier.physicalOcrLauncherArgs(arm, false, true), /physical-ocr/i);
    assert.throws(() => qualifier.physicalOcrLauncherArgs(arm, true, false), /physical-ocr/i);
    const requests = [];
    const report = { settings: {}, checks: [] };
    await qualifier.qualifyPhysicalOcr({ async callTool(request) {
      requests.push(request);
      return { content: [{ text: JSON.stringify({ physicalOcr: arm, resultCapture: 'serial' }) }] };
    } }, arm, report);
    assert.deepEqual(requests, [{ name: 'kvm_runtime', arguments: {} }]);
    assert.equal(report.settings.physicalOcr, arm);
    assert.deepEqual(report.runtime, { physicalOcr: arm, resultCapture: 'serial' });
    for (const reply of [{ content: [{ text: '{}' }] }, { content: [{ text: 'not JSON' }] },
      { content: [{ text: JSON.stringify({ physicalOcr: arm === 'serial' ? 'parallel' : 'serial' }) }] },
      { isError: true, content: [{ text: '{}' }] }]) {
      const refused = { settings: {}, checks: [] };
      await assert.rejects(qualifier.qualifyPhysicalOcr({ async callTool() { return reply; } }, arm, refused));
      assert.equal(refused.settings.physicalOcr, undefined);
      assert.deepEqual(refused.checks, []);
    }
  }
  const report = { settings: {}, checks: [] };
  await qualifier.qualifyPhysicalOcr({ callTool() { assert.fail('default must not query runtime'); } }, undefined, report);
  assert.deepEqual(report, { settings: {}, checks: [] });
});

test('both CLIs reject invalid or nonresident physical OCR flags before dependencies or credentials', async () => {
  for (const script of ['kvm-mcp.mjs', 'kvm-mcp-qualify.mjs']) {
    for (const arm of ['invalid', 'serial', 'parallel']) {
      await assert.rejects(promisify(execFile)(process.execPath, [fileURLToPath(new URL(`../${script}`, import.meta.url)),
        '--physical-ocr', arm]), (error) => {
        assert.match(error.stderr, arm === 'invalid' ? /physical-ocr.*serial.*parallel/i : /physical-ocr.*resident.*physical/i);
        assert.doesNotMatch(error.stderr, /unknown option/i);
        return true;
      });
    }
  }
});

test('both CLIs accept resident physical-only arms before requiring launch paths', async () => {
  for (const arm of ['serial', 'parallel']) {
    for (const script of ['kvm-mcp.mjs', 'kvm-mcp-qualify.mjs']) {
      const windowEnds = new Date(Date.now() + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const physical = script === 'kvm-mcp.mjs' ? ['--allow-hid', '--window-ends', windowEnds]
        : ['--physical-profile', '/offline/profile.json'];
      await assert.rejects(promisify(execFile)(process.execPath, [fileURLToPath(new URL(`../${script}`, import.meta.url)),
        '--physical-ocr', arm, '--resident-ocr', ...physical]), (error) => {
        assert.match(error.stderr, script === 'kvm-mcp.mjs' ? /absolute MCP token-file/i : /expected absolute paths/i);
        assert.doesNotMatch(error.stderr, /unknown option|physical-ocr requires/i);
        return true;
      });
    }
  }
});
