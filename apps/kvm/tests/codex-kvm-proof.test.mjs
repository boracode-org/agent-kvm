import assert from 'node:assert/strict';
import test from 'node:test';
import { runWithClosedInput, scoreCodexKvmCalls, summarizeCodexProgress,
  summarizeCodexToolEvents } from '../lib/codex-kvm-proof.mjs';

const workflowArgs = { steps: [{ action: 'type', text: 'fixture' }] };
const trace = (tool, payload, init = {}) => JSON.stringify({
  type: 'item.completed',
  item: { id: tool, type: 'mcp_tool_call', server: 'agent_kvm_probe', tool, status: 'completed',
    arguments: tool === 'kvm_ocr' ? {} : workflowArgs,
    result: { content: [{ type: 'text', text: JSON.stringify(payload) }] }, error: null, ...init },
});
const ocr = trace('kvm_ocr', { width: 1024, height: 768, lines: [{ text: 'Device control panel' }] });
const workflow = trace('computer_run', { passed: true, steps: ['type', 'click', 'click', 'click'].map((action, index) =>
  ({ step: index + 1, action })) });

test('Codex MCP proof requires actual ordered OCR and completed workflow events', () => {
  const observed = scoreCodexKvmCalls([ocr, workflow].join('\n'), workflowArgs);
  assert.deepEqual(observed, { width: 1024, height: 768, lineCount: 1,
    actions: ['type', 'click', 'click', 'click'] });
});

test('pixel proof accepts only the ordered visual workflow and its two verified clicks', () => {
  const args = { steps: [{ action: 'click' }, { action: 'click' }] };
  const visual = trace('computer_run_visual', { passed: true, steps: [
    { step: 1, action: 'click' }, { step: 2, action: 'click' },
  ] }, { arguments: args });
  const stdout = [ocr, visual].join('\n');
  assert.deepEqual(scoreCodexKvmCalls(stdout, args, 'computer_run_visual').actions, ['click', 'click']);
  assert.throws(() => scoreCodexKvmCalls(stdout, args), /order/);
  assert.throws(() => scoreCodexKvmCalls([ocr, workflow].join('\n'), args, 'computer_run_visual'), /order/);
  const incomplete = trace('computer_run_visual', { passed: true, steps: [{ step: 1, action: 'click' }] }, { arguments: args });
  assert.throws(() => scoreCodexKvmCalls([ocr, incomplete].join('\n'), args, 'computer_run_visual'), /not verified/);
  assert.throws(() => scoreCodexKvmCalls(stdout, args, 'kvm_run'), /unsupported workflow tool/);
  assert.deepEqual(summarizeCodexToolEvents(stdout, args, 'computer_run_visual').calls.map(({ tool }) => tool),
    ['kvm_ocr', 'computer_run_visual']);
});

test('assistant prose, another server and a failed workflow cannot qualify', () => {
  assert.throws(() => scoreCodexKvmCalls(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Passed' } }), workflowArgs), /expected exactly/);
  const foreign = trace('computer_run', {}, { server: 'another_server' });
  assert.throws(() => scoreCodexKvmCalls([ocr, foreign].join('\n'), workflowArgs), /expected exactly|unexpected/);
  const failure = trace('computer_run', { passed: false, steps: [] });
  assert.throws(() => scoreCodexKvmCalls([ocr, failure].join('\n'), workflowArgs), /workflow was not verified/);
});

test('repeated input calls and wrong OCR fixtures refuse', () => {
  assert.throws(() => scoreCodexKvmCalls([ocr, workflow, workflow].join('\n'), workflowArgs), /expected exactly/);
  const wrong = trace('kvm_ocr', { width: 1024, height: 768, lines: [{ text: 'Other screen' }] });
  assert.throws(() => scoreCodexKvmCalls([wrong, workflow].join('\n'), workflowArgs), /fixture anchor/);
});

test('wrong arguments, unrelated activity and an incomplete invocation refuse', () => {
  const wrongArgs = trace('kvm_ocr', { width: 1024, height: 768, lines: [{ text: 'Device control panel' }] },
    { arguments: { include_image: true } });
  assert.throws(() => scoreCodexKvmCalls([wrongArgs, workflow].join('\n'), workflowArgs), /arguments/);
  const command = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution' } });
  assert.throws(() => scoreCodexKvmCalls([ocr, command, workflow].join('\n'), workflowArgs), /unexpected activity/);
  const unfinished = JSON.parse(workflow);
  unfinished.type = 'item.started';
  unfinished.item.id = 'unexpected-id';
  assert.throws(() => scoreCodexKvmCalls([ocr, workflow, JSON.stringify(unfinished)].join('\n'), workflowArgs), /incomplete/);
});

test('a process that reads piped stdin receives EOF', async () => {
  const result = await runWithClosedInput('/bin/cat', [], { timeout: 1000 });
  assert.equal(result.stdout, '');
});

test('trace failures expose a fixed check identifier without logging event arguments', () => {
  const unexpected = trace('computer_run', {}, { arguments: { text: 'private diagnostic canary' } });
  assert.throws(() => scoreCodexKvmCalls([ocr, unexpected].join('\n'), workflowArgs), (error) => {
    assert.equal(error.check, 'workflow_arguments');
    assert.doesNotMatch(String(error), /private diagnostic canary/);
    return true;
  });
});

test('an interrupted Codex trace retains only progress fields', () => {
  const stdout = ['{"type":"thread.started"}', 'null', ocr, '{'].join('\n');
  assert.deepEqual(summarizeCodexProgress(stdout, 'MCP failed before turn startup'), {
    threadStarted: true, turnStarted: false, completedMcp: 1, startupError: true, rateLimited: false,
  });
});

test('native diagnostics distinguish invocation failure from unrelated activity without saving contents', () => {
  const warning = JSON.stringify({ type: 'item.completed', item: { type: 'error', message: 'opaque canary' } });
  const rejected = trace('computer_run', {}, { status: 'failed', result: null,
    arguments: { steps: [] }, error: { message: 'MCP error -32602: Invalid arguments: opaque canary' } });
  const summary = summarizeCodexToolEvents([ocr, warning, rejected].join('\n'), workflowArgs);
  assert.deepEqual(summary, { unexpectedActivity: ['error'], calls: [
    { tool: 'kvm_ocr', matchingServer: true, matchingArguments: true, status: 'completed', failure: null },
    { tool: 'computer_run', matchingServer: true, matchingArguments: false, status: 'failed', failure: 'invalid_input' },
  ] });
  assert.doesNotMatch(JSON.stringify(summary), /opaque canary/);
});

test('native diagnostics distinguish approval denial and redact the message', () => {
  const denied = trace('kvm_ocr', {}, { status: 'failed', result: null,
    error: { message: 'MCP tool call requires approval, but approval policy is never: opaque canary' } });
  const summary = summarizeCodexToolEvents(denied, workflowArgs);
  assert.equal(summary.calls[0].failure, 'approval');
  assert.doesNotMatch(JSON.stringify(summary), /opaque canary/);
});

test('any CLI error item refuses qualification despite otherwise complete proof', () => {
  const notice = JSON.stringify({ type: 'item.completed', item: { type: 'error',
    message: 'Untrusted project-local configuration is disabled. Run `codex exec --trust` to allow project configuration and MCP servers for this and future chats in the project, including MCP commands outside the sandbox. Explicitly untrusted projects must have their trust setting updated first.' } });
  assert.throws(() => scoreCodexKvmCalls([notice, ocr, workflow].join('\n'), workflowArgs), /unexpected activity/);
  const reroute = JSON.stringify({ type: 'item.completed', item: { type: 'error', message: 'model rerouted: gpt-6.1-sol -> another model (Other)' } });
  assert.throws(() => scoreCodexKvmCalls([reroute, ocr, workflow].join('\n'), workflowArgs), /unexpected activity/);
  for (const type of ['error', 'turn.failed']) {
    const failed = JSON.stringify({ type });
    assert.throws(() => scoreCodexKvmCalls([ocr, workflow, failed].join('\n'), workflowArgs), /CLI turn failed/);
  }
});
