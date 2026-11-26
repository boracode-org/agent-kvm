import assert from 'node:assert/strict';
import test from 'node:test';
import { computerTools } from '../kvm-mcp.mjs';
import { BrowserControl } from '../lib/browser-control.mjs';

const schema = new Proxy(() => schema, { get: () => schema });
const cancellation = 'fixture request cancelled';

function register(browser) {
  const tools = new Map();
  computerTools({ client: {}, browser })({
    registerTool(name, _options, handler) { tools.set(name, handler); },
  }, schema);
  return tools;
}

test('a cancelled semantic workflow stops before the next browser input', async () => {
  const abort = new AbortController();
  const clicks = [];
  const browser = {
    async observe() {
      return { id: 'current', modal: null, controls: [{ role: 'button', label: 'Open', mark: 'open' }] };
    },
    async click(_id, mark) { clicks.push(mark); },
    async readText() {
      if (clicks.length === 1) {
        abort.abort(new Error(cancellation));
        return 'Opened';
      }
      return 'Closed';
    },
  };
  const step = { action: 'click', target: { role: 'button', label: 'Open', modal: null },
    expect: { selector: '#state', text: 'Opened' } };
  const result = await register(browser).get('computer_run')({
    steps: [step, { ...step, expect: { selector: '#state', text: 'Second result' } }],
  }, { signal: abort.signal });
  assert.deepEqual(clicks, ['open']);
  assert.equal(result.isError, true);
  const receipt = JSON.parse(result.content[0].text);
  assert.equal(receipt.passed, false);
  assert.deepEqual(receipt.steps, []);
  assert.match(receipt.error, /fixture request cancelled/);
});

const url = 'file:///owned-browser-fixture.html';

async function browserFixture(role, onMouseRelease) {
  let handleEvent;
  let focused = false;
  const sent = [];
  const pipe = {
    onEvents(_session, handler) { handleEvent = handler; },
    async send(method, params) {
      sent.push({ method, params });
      if (method === 'Page.navigate') return { frameId: 'frame' };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', url, loaderId: 'loader' } } };
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        focused = true;
        onMouseRelease(handleEvent);
      }
      if (method === 'Runtime.evaluate') return { result: { value: params.contextId
        ? { url, modal: null, controls: [{ role, label: 'Control', x: 20, y: 20, focused }] }
        : [url, 'complete'] } };
      return {};
    },
  };
  const browser = new BrowserControl(pipe, 'session', 'fixture');
  await browser.navigate(url);
  const { id: observation, controls } = await browser.observe();
  return { browser, sent, target: { observation, mark: controls[0].mark } };
}

test('cancellation after focusing a field releases the pointer but sends no text', async () => {
  const abort = new AbortController();
  const { browser, sent, target } = await browserFixture('textbox', () => abort.abort(new Error(cancellation)));
  const reply = await register(browser).get('computer_type')({ ...target, text: 'Public text' }, { signal: abort.signal });
  assert.deepEqual(sent.filter(({ method }) => method === 'Input.dispatchMouseEvent').map(({ params }) => params.type),
    ['mousePressed', 'mouseReleased']);
  assert.ok(!sent.some(({ method }) => method === 'Input.insertText'));
  assert.equal(reply.isError, true);
});

test('cancellation at an opened confirmation leaves the decision untouched', async () => {
  const abort = new AbortController();
  const message = 'Apply the fixture choice?';
  const { browser, sent, target } = await browserFixture('button', (event) => {
    event('Page.javascriptDialogOpening', { type: 'confirm', message, frameId: 'frame', url });
    abort.abort(new Error(cancellation));
  });
  const reply = await register(browser).get('computer_click')({
    ...target, confirmation: { message, accept: true },
  }, { signal: abort.signal });
  assert.ok(!sent.some(({ method }) => method === 'Page.handleJavaScriptDialog'));
  assert.equal(reply.isError, true);
});
