import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { validateOcrCrop } from './ocr-crop.mjs';

const requestLimit = 8192;
const responseLimit = 2 ** 20;

export function createResidentOcr(binary, { timeoutMs = 5000 } = {}) {
  let worker;
  let closed = false;

  function settle(state, complete) {
    const pending = state.pending;
    if (!pending) return;
    state.pending = undefined;
    clearTimeout(pending.timer);
    complete(pending);
  }

  function stop(state, message) {
    if (state.stopping) return;
    state.stopping = true;
    settle(state, ({ reject }) => reject(new Error(message)));
    state.child.kill('SIGKILL');
  }

  function launch() {
    const child = spawn(binary, ['--stdio', '--fast'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const state = { child, response: '' };
    state.ended = new Promise((resolve) => child.once('close', () => {
      settle(state, ({ reject }) => reject(new Error('Vision worker exited before its response')));
      worker = undefined;
      resolve();
    }));
    child.once('error', () => stop(state, 'Vision worker could not start'));
    child.stdin.on('error', () => stop(state, 'Vision worker exited or its input pipe failed'));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (state.stopping) return;
      state.response += chunk;
      if (!state.pending || Buffer.byteLength(state.response) > responseLimit) {
        stop(state, 'Vision worker sent an unexpected or oversized response');
        return;
      }
      const newline = state.response.indexOf('\n');
      if (newline === -1) return;
      if (newline !== state.response.length - 1) {
        stop(state, 'Vision worker sent more than one response');
        return;
      }
      let result;
      try {
        result = JSON.parse(state.response);
      } catch {
        stop(state, 'Vision worker sent invalid response JSON');
        return;
      }
      state.response = '';
      settle(state, ({ resolve, reject }) => {
        if (typeof result?.error === 'string') reject(new Error(result.error));
        else resolve(result);
      });
    });
    return state;
  }

  return {
    async recognize(filename, crop) {
      if (typeof filename !== 'string' || !isAbsolute(filename)) throw new Error('Vision worker requires an absolute path');
      if (crop !== undefined) validateOcrCrop(crop);
      const request = JSON.stringify({ path: filename, crop });
      if (Buffer.byteLength(request) > requestLimit) throw new Error('Vision request exceeds the worker size limit');
      if (worker?.stopping) await worker.ended;
      if (closed) throw new Error('Vision worker is closed');
      const state = worker ??= launch();
      if (state.pending) throw new Error('Vision worker already has a frame in flight');
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => stop(state, 'Vision worker response timed out'), timeoutMs);
        state.pending = { resolve, reject, timer };
        state.child.stdin.write(`${request}\n`);
      });
    },
    async close() {
      closed = true;
      if (worker) {
        stop(worker, 'Vision worker is closed');
        await worker.ended;
      }
    },
  };
}
