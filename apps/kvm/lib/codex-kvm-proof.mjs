import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';

export const probeServer = 'agent_kvm_probe';
const exec = promisify(execFile);
const workflowActions = { computer_run: ['type', 'click', 'click', 'click'], computer_run_visual: ['click', 'click'] };
const allowedActivity = new Set(['mcp_tool_call', 'agent_message', 'reasoning', 'todo_list']);
const diagnosticActivity = new Set(['error', 'command_execution', 'file_change', 'collab_tool_call', 'web_search']);

export function runWithClosedInput(executable, args, options) {
  const pending = exec(executable, args, options);
  pending.child.stdin.end();
  return pending;
}

function readableEvents(stdout) {
  const events = [];
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === 'object') events.push(event);
    } catch { /* A stopped process can leave a partial JSON line. */ }
  }
  return events;
}

export function summarizeCodexProgress(stdout = '', stderr = '') {
  const events = readableEvents(stdout);
  return {
    threadStarted: events.some(({ type }) => type === 'thread.started'),
    turnStarted: events.some(({ type }) => type === 'turn.started'),
    completedMcp: events.filter(({ type, item }) => type === 'item.completed' && item?.type === 'mcp_tool_call').length,
    startupError: /MCP.*(?:failed|error|timeout)/i.test(stderr),
    rateLimited: /(?:429|rate limit)/i.test(stderr),
  };
}

function callFailure(item, status) {
  if (!item.error && status !== 'failed') return null;
  const message = typeof item.error?.message === 'string' ? item.error.message : '';
  if (/(?:requires approval|interactive approval|cancelled before approval|rejected MCP tool call)/i.test(message)) return 'approval';
  if (/-32602|invalid (?:arguments|input|params)/i.test(message)) return 'invalid_input';
  if (/(?:session|transport|connection|timeout|HTTP)/i.test(message)) return 'transport';
  return 'other';
}

export function summarizeCodexToolEvents(stdout, workflowArgs, workflowTool = 'computer_run') {
  const workflowTools = ['kvm_ocr', workflowTool];
  const items = readableEvents(stdout).filter(({ item }) => item);
  const unexpectedActivity = [...new Set(items.filter(({ item }) => !allowedActivity.has(item.type))
    .map(({ item }) => diagnosticActivity.has(item.type) ? item.type : 'other'))];
  const calls = items.filter(({ type, item }) => type === 'item.completed' && item.type === 'mcp_tool_call')
    .slice(0, 8).map(({ item }) => {
      const tool = workflowTools.includes(item.tool) ? item.tool : 'other';
      const status = ['completed', 'failed', 'in_progress'].includes(item.status) ? item.status : 'other';
      return { tool, status, failure: callFailure(item, status), matchingServer: item.server === probeServer,
        matchingArguments: tool !== 'other' && isDeepStrictEqual(item.arguments, tool === 'kvm_ocr' ? {} : workflowArgs) };
    });
  return { unexpectedActivity, calls };
}

export class CodexKvmProofError extends Error {
  constructor(check, message) {
    super(message);
    this.check = check;
  }
}

function requireProof(condition, check, message) {
  if (!condition) throw new CodexKvmProofError(check, message);
}

export function scoreCodexKvmCalls(stdout, workflowArgs, workflowTool = 'computer_run') {
  requireProof(Object.hasOwn(workflowActions, workflowTool), 'workflow_tool', 'unsupported workflow tool');
  const workflowTools = ['kvm_ocr', workflowTool];
  const events = stdout.trim().split('\n').filter(Boolean).map(JSON.parse);
  requireProof(!events.some(({ type }) => type === 'error' || type === 'turn.failed'),
    'turn_failed', 'CLI turn failed');
  const items = events.filter(({ item }) => item);
  requireProof(items.every(({ item }) => allowedActivity.has(item.type)),
    'activity', 'unexpected activity in Codex event trace');
  const mcp = items.filter(({ item }) => item.type === 'mcp_tool_call');
  requireProof(mcp.every(({ item }) => item.server === probeServer), 'server', 'unexpected MCP server in Codex event trace');
  const calls = mcp.filter(({ type }) => type === 'item.completed')
    .map(({ item }) => item);
  requireProof(calls.length === 2, 'call_count',
    'expected exactly two completed events from the qualification MCP server');
  requireProof(isDeepStrictEqual(calls.map(({ tool }) => tool), workflowTools),
    'call_order', 'unexpected order of qualification calls');
  const completed = new Set(calls.map(({ id }) => id));
  requireProof(mcp.every(({ item }) => completed.has(item.id)), 'incomplete_call', 'incomplete MCP invocation');
  requireProof(isDeepStrictEqual(calls[0].arguments, {}), 'ocr_arguments', 'unexpected OCR arguments');
  requireProof(isDeepStrictEqual(calls[1].arguments, workflowArgs), 'workflow_arguments', 'unexpected browser workflow arguments');
  const [ocr, workflow] = calls.map((item) => {
    requireProof(item.status === 'completed' && !item.error && !item.result?.isError,
      `${item.tool}_status`, 'MCP tool did not complete');
    const text = item.result?.content?.find((entry) => entry.type === 'text')?.text;
    requireProof(typeof text === 'string', `${item.tool}_receipt`, 'MCP tool did not return a text receipt');
    return JSON.parse(text);
  });
  requireProof(ocr.width === 1024 && ocr.height === 768, 'ocr_dimensions', 'unexpected OCR dimensions');
  requireProof(Array.isArray(ocr.lines) && ocr.lines.some(({ text }) => text === 'Device control panel'), 'ocr_anchor',
    'OCR did not contain the owned fixture anchor');
  const actions = workflowActions[workflowTool];
  requireProof(workflow.passed === true && Array.isArray(workflow.steps) && workflow.steps.length === actions.length
    && workflow.steps.every(({ step, action }, index) => step === index + 1 && action === actions[index]),
  'workflow_steps', 'browser workflow was not verified');
  return { width: ocr.width, height: ocr.height, lineCount: ocr.lines.length, actions };
}
