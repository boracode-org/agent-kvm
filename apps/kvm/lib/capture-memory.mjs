/**
 * Opt-in local history of what OCR read from the HDMI frame, so an agent can
 * ask "when did GRUB last appear" without re-capturing. Idea from the
 * NanoKVM-Go "Memory Fabric" feature; reimplemented here (it is GPL-3.0).
 *
 * Screen text can contain secrets. The file is 0600, lives where the caller
 * puts it, is capped in size, and is never created unless the operator
 * launches the server with a capture-memory path.
 */
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const MAX_QUERY = 200;
const MAX_LIMIT = 100;
const SNIPPET = 200;

function checkLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new Error(`limit must be an integer from 1 to ${MAX_LIMIT}`);
}

function parse(content) {
  const entries = [];
  for (const line of content.split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.sha256 === 'string' && typeof entry.text === 'string') entries.push(entry);
    } catch {
      // A torn or foreign line must not hide the rest of the history.
    }
  }
  return entries;
}

export function createCaptureMemory(file, { now = Date.now, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  let writes = Promise.resolve();
  let lastSha;
  let primed = false;

  async function load() {
    try {
      return parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async function append(line) {
    await appendFile(file, line, { mode: 0o600 });
    const content = await readFile(file, 'utf8');
    if (Buffer.byteLength(content) <= maxBytes) return;
    const kept = [];
    let size = 0;
    for (const entry of parse(content).reverse()) {
      const text = `${JSON.stringify(entry)}\n`;
      if (size + Buffer.byteLength(text) > maxBytes / 2) break;
      kept.unshift(text);
      size += Buffer.byteLength(text);
    }
    await writeFile(`${file}.tmp`, kept.join(''), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }

  return {
    record({ sha256, width, height, lines }) {
      const run = async () => {
        if (!primed) {
          lastSha = (await load()).at(-1)?.sha256;
          primed = true;
        }
        if (sha256 === lastSha) return false;
        const entry = { at: now(), sha256, width, height, text: lines.map((line) => line.text).join('\n') };
        await append(`${JSON.stringify(entry)}\n`);
        lastSha = sha256;
        return true;
      };
      const result = writes.then(run);
      writes = result.catch(() => {});
      return result;
    },
    async recent(limit = 10) {
      checkLimit(limit);
      return (await load()).reverse().slice(0, limit);
    },
    async search(query, limit = 10) {
      if (typeof query !== 'string' || !query.trim() || query.length > MAX_QUERY) {
        throw new Error(`query must be 1–${MAX_QUERY} characters`);
      }
      checkLimit(limit);
      const needle = query.toLowerCase();
      const hits = [];
      for (const entry of (await load()).reverse()) {
        const match = entry.text.split('\n').find((line) => line.toLowerCase().includes(needle));
        if (match === undefined) continue;
        hits.push({ ...entry, snippet: match.slice(0, SNIPPET) });
        if (hits.length === limit) break;
      }
      return hits;
    },
  };
}
