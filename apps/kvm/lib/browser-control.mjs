/** Input and observation for an owned Chrome process. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validatePublicText } from './frame-control.mjs';

const COMMAND_TIMEOUT_MS = 5000;
const VIEWPORT = { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false };

class ChromePipe {
  #sequence = 0;
  #pending = new Map();
  #eventHandlers = new Map();
  #buffer = '';
  #failure;
  #exit;

  constructor(executable, profile) {
    this.process = spawn(executable, [
      '--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      `--user-data-dir=${profile}`, '--remote-debugging-pipe', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    this.#exit = new Promise((resolve) => this.process.once('close', resolve));
    this.process.once('error', (error) => this.#fail(error));
    this.process.once('close', () => this.#fail(new Error('owned Chrome process exited')));
    this.process.stdio[3].on('error', (error) => this.#fail(error));
    this.process.stdio[4].on('error', (error) => this.#fail(error));
    this.process.stdio[4].setEncoding('utf8');
    this.process.stdio[4].on('data', (chunk) => this.#receive(chunk));
  }

  #fail(error) {
    this.#failure ??= error;
    for (const request of this.#pending.values()) request.reject(this.#failure);
    this.#pending.clear();
  }

  #receive(chunk) {
    this.#buffer += chunk;
    let boundary = this.#buffer.indexOf('\0');
    while (boundary >= 0) {
      const data = this.#buffer.slice(0, boundary);
      this.#buffer = this.#buffer.slice(boundary + 1);
      boundary = this.#buffer.indexOf('\0');
      let reply;
      try {
        reply = JSON.parse(data);
      } catch {
        this.#fail(new Error('invalid message from Chrome pipe'));
        return;
      }
      if (typeof reply.method === 'string') {
        this.#eventHandlers.get(reply.sessionId)?.(reply.method, reply.params);
        continue;
      }
      const request = this.#pending.get(reply.id);
      if (!request) continue;
      this.#pending.delete(reply.id);
      if (reply.error) request.reject(new Error(`${request.method}: ${reply.error.message}`));
      else request.resolve(reply.result);
    }
  }

  onEvents(sessionId, handler) {
    this.#eventHandlers.set(sessionId, handler);
  }

  async send(method, params = {}, sessionId) {
    if (this.#failure) throw this.#failure;
    const id = ++this.#sequence;
    let timeout;
    try {
      return await new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`${method}: Chrome response timed out`)), COMMAND_TIMEOUT_MS);
        this.#pending.set(id, { method, resolve, reject });
        this.process.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
      });
    } finally {
      clearTimeout(timeout);
      this.#pending.delete(id);
    }
  }

  async close() {
    if (this.process.exitCode === null && this.process.signalCode === null) {
      await this.send('Browser.close').catch(() => {});
      const exited = await Promise.race([this.#exit.then(() => true), delay(1500, false, { ref: false })]);
      if (!exited) {
        this.process.kill('SIGTERM');
        const terminated = await Promise.race([this.#exit.then(() => true), delay(1500, false, { ref: false })]);
        if (!terminated) this.process.kill('SIGKILL');
      }
    }
    await this.#exit;
  }
}

function captureControls() {
  globalThis.kvmNodeIds ??= new WeakMap();
  globalThis.kvmNextNodeId ??= 0;
  const normalized = (value) => (value ?? '').trim().replace(/\s+/g, ' ');
  const visible = (element) => {
    const style = getComputedStyle(element);
    return style.visibility === 'visible' && style.display !== 'none' && Number(style.opacity) > 0
      && element.getClientRects().length > 0;
  };
  const modals = [...document.querySelectorAll('dialog:modal, [aria-modal="true"]')].filter(visible);
  const active = modals[0];
  const controls = [];
  const scope = active ?? document;
  const query = 'button, a[href], input[type="text"], input:not([type]), textarea';
  if (modals.length <= 1) for (const element of scope.querySelectorAll(query)) {
    if (!visible(element) || element.closest('[inert], [aria-hidden="true"], [aria-disabled="true"]')
        || element.matches(':disabled') || element.readOnly) continue;
    const role = element.matches('button') ? 'button' : element.matches('a') ? 'link' : 'textbox';
    const label = normalized(element.getAttribute('aria-label')
      || [...(element.labels ?? [])].map((label) => label.innerText).join(' ')
      || (role !== 'textbox' ? element.innerText : ''));
    const { x, y, width, height } = element.getBoundingClientRect();
    const centerX = x + width / 2;
    const centerY = y + height / 2;
    if (!label || !element.contains(document.elementFromPoint(centerX, centerY))) continue;
    if (!globalThis.kvmNodeIds.has(element)) globalThis.kvmNodeIds.set(element, ++globalThis.kvmNextNodeId);
    controls.push({ node: globalThis.kvmNodeIds.get(element), role, label, x: centerX, y: centerY,
      focused: document.activeElement === element });
  }
  return {
    url: document.URL,
    documentStart: performance.timeOrigin,
    viewport: [innerWidth, innerHeight, devicePixelRatio],
    modal: modals.length > 1 ? 'ambiguous modal state' : active ? normalized(active.getAttribute('aria-label')) : null,
    controls,
  };
}

export function describeBrowserFrame(frame) {
  const { width, height } = VIEWPORT;
  if (frame.length < 24 || frame.readUInt32BE(16) !== width || frame.readUInt32BE(20) !== height) {
    throw new Error('unexpected browser screenshot dimensions');
  }
  return { width, height, sha256: createHash('sha256').update(frame).digest('hex') };
}

export class BrowserControl {
  #pipe;
  #session;
  #context;
  #frameId;
  #loaderId;
  #documentUrl;
  #dialog;

  constructor(pipe, session, version) {
    this.#pipe = pipe;
    this.#session = session;
    this.version = version;
    pipe.onEvents(session, (method, params) => {
      if (method === 'Page.javascriptDialogOpening') this.#dialog = params;
      if (method === 'Page.javascriptDialogClosed') this.#dialog = undefined;
    });
  }

  static async start(executable, profile) {
    if (!path.isAbsolute(executable) || !path.isAbsolute(profile)) throw new Error('use absolute Chrome/profile paths');
    await mkdir(profile);
    const pipe = new ChromePipe(executable, profile);
    try {
      const version = await pipe.send('Browser.getVersion');
      const { targetId } = await pipe.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
      const browser = new BrowserControl(pipe, sessionId, version.product);
      await browser.#send('Page.enable');
      await browser.#send('Emulation.setDeviceMetricsOverride', VIEWPORT);
      return browser;
    } catch (error) {
      await pipe.close();
      throw error;
    }
  }

  #send(method, params) {
    return this.#pipe.send(method, params, this.#session);
  }

  async #evaluate(expression) {
    const reply = await this.#send('Runtime.evaluate', { expression, returnByValue: true, contextId: this.#context });
    if (reply.exceptionDetails) throw new Error('browser observation failed');
    return reply.result.value;
  }

  async navigate(url) {
    const target = new URL(url);
    if (!['file:', 'http:', 'https:'].includes(target.protocol) || target.username || target.password) {
      throw new Error('unsupported browser navigation');
    }
    this.#context = undefined;
    const result = await this.#send('Page.navigate', { url: target.href });
    if (result.errorText) throw new Error('browser navigation failed');
    const deadline = Date.now() + COMMAND_TIMEOUT_MS;
    do {
      const state = await this.#evaluate('[document.URL, document.readyState]');
      if (state[0] === target.href && state[1] === 'complete') {
        const world = await this.#send('Page.createIsolatedWorld', { frameId: result.frameId, worldName: 'kvm-observer' });
        const { frameTree } = await this.#send('Page.getFrameTree');
        const { id, url, urlFragment, loaderId } = frameTree.frame;
        if (id !== result.frameId || `${url}${urlFragment ?? ''}` !== target.href) {
          throw new Error('browser document changed during navigation');
        }
        this.#context = world.executionContextId;
        this.#frameId = id;
        this.#loaderId = loaderId;
        this.#documentUrl = target.href;
        return;
      }
      await delay(25);
    } while (Date.now() < deadline);
    throw new Error('requested browser document did not become ready');
  }

  async observe() {
    if (this.#context === undefined) throw new Error('navigate to an owned document before observing');
    if (this.#dialog) throw new Error('a browser dialog is already open');
    const snapshot = await this.#evaluate(`(${captureControls.toString()})()`);
    const effective = snapshot.controls.map(({ focused: _focused, ...control }) => control);
    const id = createHash('sha256').update(JSON.stringify({ ...snapshot, controls: effective, session: this.#session })).digest('hex');
    return { ...snapshot, id, controls: snapshot.controls.map((control, index) => ({ ...control, mark: `${id}:${index}` })) };
  }

  async #current(observationId, mark) {
    const observation = await this.observe();
    if (observation.id !== observationId) throw new Error('stale observation');
    const control = observation.controls.find((entry) => entry.mark === mark);
    if (!control) throw new Error('no current control for mark');
    return control;
  }

  async #clickAt({ x, y }, signal) {
    signal?.throwIfAborted();
    const position = { x, y, button: 'left', clickCount: 1 };
    await this.#send('Input.dispatchMouseEvent', { ...position, type: 'mousePressed' });
    await this.#send('Input.dispatchMouseEvent', { ...position, type: 'mouseReleased' });
  }

  async click(observationId, mark, signal) {
    const control = await this.#current(observationId, mark);
    if (control.role === 'textbox') throw new Error('use type to focus a text field');
    await this.#clickAt(control, signal);
    signal?.throwIfAborted();
  }

  async #waitForDialog(signal) {
    const deadline = performance.now() + 1500;
    do {
      signal?.throwIfAborted();
      if (this.#dialog) return this.#dialog;
      await delay(15, undefined, { signal });
    } while (performance.now() < deadline);
    throw new Error('expected browser confirmation did not open');
  }

  async clickConfirm(observationId, mark, { message, accept }, signal) {
    if (typeof message !== 'string' || !message || typeof accept !== 'boolean') {
      throw new Error('an exact browser confirmation message and decision are required');
    }
    const control = await this.#current(observationId, mark);
    if (control.role !== 'button' || this.#dialog) throw new Error('expected a button with no browser dialog open');
    const click = this.#clickAt(control, signal);
    const pendingDialog = this.#waitForDialog(signal);
    const dialog = await Promise.race([pendingDialog, click.then(() => pendingDialog)]);
    if (dialog !== this.#dialog || dialog.type !== 'confirm' || dialog.frameId !== this.#frameId
        || dialog.url !== this.#documentUrl || dialog.message !== message) {
      throw new Error('browser confirmation did not match the declared document, type and message');
    }
    signal?.throwIfAborted();
    await this.#send('Page.handleJavaScriptDialog', { accept });
    await click;
    signal?.throwIfAborted();
  }

  async type(observationId, mark, text, signal) {
    if (typeof text !== 'string' || !text || text.length > 256 || /[\p{Cc}]/u.test(text)) {
      throw new Error('expected 1–256 characters of public text');
    }
    const control = await this.#current(observationId, mark);
    if (control.role !== 'textbox') throw new Error('selected control is not a text field');
    await this.#clickAt(control, signal);
    signal?.throwIfAborted();
    if (!(await this.#current(observationId, mark)).focused) throw new Error('selected text field did not receive focus');
    signal?.throwIfAborted();
    await this.#send('Input.insertText', { text });
    signal?.throwIfAborted();
  }

  readText(selector) {
    return this.#evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  }

  async #assertCurrentDocument() {
    if (this.#context === undefined) throw new Error('navigate to an owned document before capturing');
    const { frameTree } = await this.#send('Page.getFrameTree').catch((error) => {
      throw new Error('browser document changed or became unavailable', { cause: error });
    });
    if (frameTree.frame.id !== this.#frameId || frameTree.frame.loaderId !== this.#loaderId) {
      throw new Error('browser document changed before capture');
    }
  }

  async screenshot(clip) {
    await this.#assertCurrentDocument();
    const { data } = await this.#send('Page.captureScreenshot', { format: 'png', clip });
    await this.#assertCurrentDocument();
    return Buffer.from(data, 'base64');
  }

  async #checkPixelFrame(sha256, signal) {
    signal?.throwIfAborted();
    const { sha256: current } = describeBrowserFrame(await this.screenshot());
    signal?.throwIfAborted();
    if (current !== sha256 || this.#dialog) throw new Error('browser pixels changed before input');
  }

  async clickPixel({ sha256, x, y }, signal) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= VIEWPORT.width || y >= VIEWPORT.height) {
      throw new Error('pixel is outside the browser viewport');
    }
    const started = performance.now();
    await this.#checkPixelFrame(sha256, signal);
    signal?.throwIfAborted();
    const verified = performance.now();
    await this.#clickAt({ x, y }, signal);
    return { guardMs: Math.round(verified - started), inputMs: Math.round(performance.now() - verified) };
  }

  async typePixel(sha256, text, signal) {
    validatePublicText(text);
    await this.#checkPixelFrame(sha256, signal);
    signal?.throwIfAborted();
    await this.#send('Input.insertText', { text });
  }

  close() {
    return this.#pipe.close();
  }
}
