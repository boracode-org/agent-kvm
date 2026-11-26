import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computerTools } from '../kvm-mcp.mjs';

const dependencies = process.env.KVM_MCP_TEST_DEPENDENCIES;
const jpeg = Buffer.from('ffd8ffe000040102ffc0000b080014001e01011100ffd9', 'hex'); // 30x20
const jpegMoved = Buffer.concat([jpeg.subarray(0, -2), Buffer.from([0x00]), jpeg.subarray(-2)]);
const text = (reply) => JSON.parse(reply.content[0].text);
const line = (t, x, y, w = 12, h = 4) => ({ text: t, confidence: 1, bbox: { x, y, w, h } });

async function harness(t, { screens, snapshots = [jpeg], typed = false }) {
  const require = createRequire(path.join(dependencies, 'package.json'));
  const { z } = require('zod');
  const output = await mkdtemp(path.join(tmpdir(), 'kvm-mcp-agentic-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  const events = [];
  let shot = 0;
  let read = 0;
  const client = { token: true,
    async snapshot() { return snapshots[Math.min(shot++, snapshots.length - 1)]; },
    async openHid() { return { send: (e) => events.push(e), close() {} }; },
    async print(value) { if (!typed) assert.fail('no typing here'); events.push({ text: value }); } };
  const recognize = async () => ({ width: 30, height: 20, ms: 1, lines: screens[Math.min(read++, screens.length - 1)] });
  const tools = new Map();
  computerTools({ client, ocr: '/usr/bin/false', output, allowHid: true, recognize, physicalWindowEnd: Date.now() + 60_000 })({
    registerTool(name, { inputSchema }, handler) { tools.set(name, { schema: z.object(inputSchema), handler }); },
  }, z);
  return { tools, events, reads: () => read };
}

const buttons = (events) => events.filter(({ event_type: type }) => type === 'mouse_button')
  .map(({ event }) => `${event.button}:${event.state}`);

test('kvm_click_text finds visible text and clicks its centre with no profile, region or coordinates', { skip: !dependencies }, async (t) => {
  const screen = [line('Install macOS', 4, 6), line('Quit', 4, 14)];
  const { tools, events } = await harness(t, { screens: [screen] });
  const result = text(await tools.get('kvm_click_text').handler({ text: 'Install macOS', match: 'exact' }));
  assert.equal(result.clicked, true);
  assert.deepEqual([result.target.x, result.target.y], [10, 8]);
  const move = events.find(({ event_type: type }) => type === 'mouse_move');
  assert.deepEqual(move.event.to, { x: Math.round(10 / 30 * 65535 - 32768), y: Math.round(8 / 20 * 65535 - 32768) });
  assert.deepEqual(buttons(events), ['left:true', 'left:false']);
});

test('kvm_click_text verifies an expected result on the next screen', { skip: !dependencies }, async (t) => {
  const before = [line('Install macOS', 4, 6)];
  const { tools } = await harness(t, { screens: [before, [line('Choose a disk', 4, 6)]] });
  const hit = text(await tools.get('kvm_click_text').handler({ text: 'Install', expect_text: 'choose a disk', timeout_ms: 0 }));
  assert.equal(hit.verified, true);
  const { tools: tools2 } = await harness(t, { screens: [before] });
  const miss = text(await tools2.get('kvm_click_text').handler({ text: 'Install', expect_text: 'choose a disk', timeout_ms: 0 }));
  assert.equal(miss.clicked, true);
  assert.equal(miss.verified, false);
});

test('kvm_click_text refuses absent and ambiguous text before any input', { skip: !dependencies }, async (t) => {
  const screen = [line('Continue', 4, 6), line('Continue', 4, 14)];
  const { tools, events } = await harness(t, { screens: [screen] });
  const missing = await tools.get('kvm_click_text').handler({ text: 'Quit', find_timeout_ms: 0 });
  assert.equal(missing.isError, true);
  assert.match(text(missing).error, /not found/);
  const ambiguous = await tools.get('kvm_click_text').handler({ text: 'Continue' });
  assert.equal(ambiguous.isError, true);
  assert.match(text(ambiguous).error, /ambiguous: 2 matches/);
  // The only input allowed on a refusal is the pointer-only park move; never a button.
  assert.deepEqual(buttons(events), []);
  assert.ok(events.every(({ event_type: type }) => type === 'mouse_move'));
  const second = text(await tools.get('kvm_click_text').handler({ text: 'Continue', occurrence: 2 }));
  assert.deepEqual([second.target.x, second.target.y], [10, 16]);
});

test('kvm_click_text survives one unlucky OCR read by looking again before it refuses', { skip: !dependencies }, async (t) => {
  const { tools, events } = await harness(t, { screens: [[line('Dock', 4, 14)], [line('Install macOS', 4, 6)]] });
  const result = text(await tools.get('kvm_click_text').handler({ text: 'Install macOS', find_timeout_ms: 2000 }));
  assert.equal(result.clicked, true);
  assert.deepEqual(buttons(events), ['left:true', 'left:false']);
  const { tools: absent } = await harness(t, { screens: [[line('Dock', 4, 14)]] });
  const refused = await absent.get('kvm_click_text').handler({ text: 'Install macOS', find_timeout_ms: 0 });
  assert.equal(refused.isError, true);
});

test('kvm_click_text parks the pointer away from the screen corners and looks again when it cannot see the text', { skip: !dependencies }, async (t) => {
  const { tools, events } = await harness(t, { screens: [[line('Dock', 4, 14)], [line('Install macOS', 4, 6)]] });
  const result = text(await tools.get('kvm_click_text').handler({ text: 'Install macOS', find_timeout_ms: 0 }));
  assert.equal(result.clicked, true);
  const [park] = events.filter(({ event_type: type }) => type === 'mouse_move');
  assert.deepEqual(park.event.to, { x: Math.round(28 / 30 * 65535 - 32768), y: Math.round(10 / 20 * 65535 - 32768) + 0 });
  assert.deepEqual(buttons(events), ['left:true', 'left:false']);
});

test('kvm_click_text still presses when the pointer hides the target but the rest of the screen is unchanged', { skip: !dependencies }, async (t) => {
  const others = [line('Alpha', 20, 2, 6, 3), line('Beta', 20, 8, 6, 3), line('Gamma', 20, 14, 6, 3)];
  const first = [line('Install macOS', 0, 6), ...others];
  const { tools, events } = await harness(t, { screens: [first, others, others], snapshots: [jpeg, jpegMoved] });
  const result = text(await tools.get('kvm_click_text').handler({ text: 'Install macOS', match: 'exact' }));
  assert.equal(result.clicked, true);
  assert.deepEqual(buttons(events), ['left:true', 'left:false']);
});

test('kvm_click_text refuses when the target vanished and other text changed too', { skip: !dependencies }, async (t) => {
  const others = [line('Alpha', 20, 2, 6, 3), line('Beta', 20, 8, 6, 3), line('Gamma', 20, 14, 6, 3)];
  const first = [line('Install macOS', 0, 6), ...others];
  const changed = [line('Alpha', 20, 2, 6, 3), line('Beta', 20, 8, 6, 3), line('Delta', 20, 14, 6, 3)];
  const { tools, events } = await harness(t, { screens: [first, changed, changed], snapshots: [jpeg, jpegMoved] });
  const result = await tools.get('kvm_click_text').handler({ text: 'Install macOS', match: 'exact' });
  assert.equal(result.isError, true);
  assert.match(text(result).error, /screen text changed/);
  assert.deepEqual(buttons(events), []);
});

test('kvm_click_text refuses when the target moved between the read and the press', { skip: !dependencies }, async (t) => {
  const first = [line('Install macOS', 4, 6)];
  const moved = [line('Install macOS', 4, 14)];
  const { tools, events } = await harness(t, { screens: [first, moved, moved], snapshots: [jpeg, jpegMoved] });
  const result = await tools.get('kvm_click_text').handler({ text: 'Install' });
  assert.equal(result.isError, true);
  assert.deepEqual(buttons(events), []);
});

test('kvm_wait_for_text returns once the text appears and gives a receipt for the next action', { skip: !dependencies }, async (t) => {
  const { tools } = await harness(t, { screens: [[line('Booting', 4, 6)], [line('Booting', 4, 6)], [line('Boot Menu', 4, 6)]] });
  const result = text(await tools.get('kvm_wait_for_text').handler({ text: 'boot menu', timeout_ms: 5000, interval_ms: 200 }));
  assert.equal(result.found, true);
  assert.equal(result.polls, 3);
  assert.match(result.frameReceipt, /^[0-9a-f-]{36}$/);
});

test('kvm_wait_for_text can wait for text to disappear and reports a timeout honestly', { skip: !dependencies }, async (t) => {
  const { tools } = await harness(t, { screens: [[line('Loading', 4, 6)], [line('Done', 4, 6)]] });
  const gone = text(await tools.get('kvm_wait_for_text').handler({ text: 'loading', absent: true, timeout_ms: 5000, interval_ms: 200 }));
  assert.equal(gone.found, true);
  const { tools: stuck } = await harness(t, { screens: [[line('Loading', 4, 6)]] });
  const never = text(await stuck.get('kvm_wait_for_text').handler({ text: 'ready', timeout_ms: 0 }));
  assert.equal(never.found, false);
  assert.equal(never.timedOut, true);
});

test('the agentic tool schemas bound their inputs', { skip: !dependencies }, async (t) => {
  const { tools } = await harness(t, { screens: [[]] });
  const click = tools.get('kvm_click_text').schema;
  assert.equal(click.safeParse({ text: '' }).success, false);
  assert.equal(click.safeParse({ text: 'x'.repeat(121) }).success, false);
  assert.equal(click.safeParse({ text: 'ok', button: 'back' }).success, false);
  assert.equal(tools.get('kvm_wait_for_text').schema.safeParse({ text: 'ok', timeout_ms: 60_001 }).success, false);
});

test('kvm_watch_screen pushes a notification when the frame changes and returns a receipt', { skip: !dependencies }, async (t) => {
  const { tools } = await harness(t, { screens: [[line('x', 1, 1)]], snapshots: [jpeg, jpeg, jpegMoved, jpegMoved] });
  const sent = [];
  const result = await tools.get('kvm_watch_screen').handler({ duration_ms: 400, interval_ms: 60 }, { sendNotification: async (n) => { sent.push(n); } });
  const body = text(result);
  assert.equal(body.watched, true);
  assert.equal(body.changes, 1);
  assert.match(body.frameReceipt, /^[0-9a-f-]{36}$/);
  assert.equal(sent.length, 2, 'one for the first frame, one for the change');
  assert.deepEqual(sent.map((n) => [n.method, n.params.logger, n.params.data.event, n.params.data.changes]), [
    ['notifications/message', 'kvm', 'frame', 0], ['notifications/message', 'kvm', 'frame', 1]]);
  assert.notEqual(sent[0].params.data.sha256, sent[1].params.data.sha256);
});

test('kvm_watch_screen stays silent while and just after a secret is typed', { skip: !dependencies }, async (t) => {
  await secretStore(t);
  const { tools } = await harness(t, { screens: [[line('Password', 4, 6)]], snapshots: [jpeg, jpeg, jpeg, jpegMoved, jpegMoved], typed: true });
  const receipt = await receiptFor(tools);
  const typedResult = await tools.get('kvm_type_secret').handler({ receipt, ref: 'target-login' });
  assert.equal(text(typedResult).sent, true);
  const sent = [];
  const watched = text(await tools.get('kvm_watch_screen').handler({ duration_ms: 400, interval_ms: 60 }, { sendNotification: async (n) => { sent.push(n); } }));
  assert.equal(watched.watched, true);
  assert.deepEqual(sent, [], 'no frame change is pushed during the quiet period after a secret');
});

test('kvm_watch_screen stops when the caller aborts', { skip: !dependencies }, async (t) => {
  const { tools } = await harness(t, { screens: [[line('x', 1, 1)]] });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 120);
  const result = await tools.get('kvm_watch_screen').handler({ duration_ms: 60_000, interval_ms: 60 }, { signal: controller.signal, sendNotification: async () => {} });
  assert.equal(result.isError, true);
});

async function secretStore(t, { policy = { requireText: ['Password'] }, value = 'Zx9-secret-value\n' } = {}) {
  const { mkdirSync, writeFileSync, readFileSync, existsSync } = await import('node:fs');
  const dir = await mkdtemp(path.join(tmpdir(), 'kvm-secret-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.KVM_DIR = dir;
  t.after(() => { delete process.env.KVM_DIR; });
  mkdirSync(path.join(dir, 'secrets'), { mode: 0o700 });
  writeFileSync(path.join(dir, 'secrets', 'target-login'), value, { mode: 0o600 });
  if (policy) writeFileSync(path.join(dir, 'secrets', 'target-login.policy.json'), JSON.stringify(policy), { mode: 0o600 });
  return { audit: () => (existsSync(path.join(dir, 'secret-audit.jsonl')) ? readFileSync(path.join(dir, 'secret-audit.jsonl'), 'utf8') : '') };
}

const receiptFor = async (tools, word = 'Password') => text(await tools.get('kvm_wait_for_text').handler({ text: word, timeout_ms: 0 })).frameReceipt;

test('kvm_type_secret types by reference when the policy words are visible, audits the use and never returns the value', { skip: !dependencies }, async (t) => {
  const { audit } = await secretStore(t);
  const { tools, events } = await harness(t, { screens: [[line('Password', 4, 6)]], typed: true });
  const result = await tools.get('kvm_type_secret').handler({ receipt: await receiptFor(tools), ref: 'target-login' });
  assert.deepEqual(text(result), { sent: true, ref: 'target-login' });
  assert.ok(!JSON.stringify(result).includes('Zx9-secret-value'));
  assert.deepEqual(events, [{ text: 'Zx9-secret-value' }]);
  assert.match(audit(), /"ref":"target-login"/);
  assert.ok(!audit().includes('Zx9-secret-value'));
});

test('kvm_type_secret refuses when the required words are not on screen, or the secret has no policy', { skip: !dependencies }, async (t) => {
  await secretStore(t);
  const wrong = await harness(t, { screens: [[line('Delete everything', 4, 6)]], typed: true });
  const refused = await wrong.tools.get('kvm_type_secret').handler({ receipt: await receiptFor(wrong.tools, 'Delete'), ref: 'target-login' });
  assert.equal(refused.isError, true);
  assert.match(text(refused).error, /none of the words required/);
  assert.ok(!JSON.stringify(refused).includes('Zx9-secret-value'));
  assert.deepEqual(wrong.events, []);
  const sentence = await harness(t, { screens: [[line('Please share your Password with us', 4, 6)]], typed: true });
  const loose = await sentence.tools.get('kvm_type_secret').handler({ receipt: await receiptFor(sentence.tools, 'Password'), ref: 'target-login' });
  assert.equal(loose.isError, true, 'exact match: a word inside a sentence is not a prompt');
  const changed = await harness(t, { screens: [[line('Password', 4, 6)]], snapshots: [jpeg, jpegMoved], typed: true });
  const stale = await changed.tools.get('kvm_type_secret').handler({ receipt: await receiptFor(changed.tools), ref: 'target-login' });
  assert.equal(stale.isError, true);
  assert.match(text(stale).error, /screen changed since the observation/);
  assert.deepEqual(changed.events, []);
  await secretStore(t, { policy: null });
  const bare = await harness(t, { screens: [[line('Password', 4, 6)]], typed: true });
  const noPolicy = await bare.tools.get('kvm_type_secret').handler({ receipt: await receiptFor(bare.tools), ref: 'target-login' });
  assert.equal(noPolicy.isError, true);
  assert.match(text(noPolicy).error, /no policy/);
  assert.deepEqual(bare.events, []);
});
