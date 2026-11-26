import { randomUUID } from 'node:crypto';

export function createFrameReceipts(now = () => performance.now()) {
  let current;
  return {
    issue(sha256, sessionId) {
      current = { id: randomUUID(), sha256, sessionId, expires: now() + 30_000 };
      return current.id;
    },
    consume(receipt, sessionId) {
      if (!current || current.id !== receipt || current.sessionId !== sessionId || now() >= current.expires) {
        throw new Error('get a fresh HDMI observation first');
      }
      const { sha256 } = current;
      current = undefined;
      return sha256;
    },
    invalidate() {
      current = undefined;
    },
  };
}
