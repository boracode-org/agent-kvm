#!/usr/bin/env node
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { KvmClient } from './lib/client.mjs';
import { redact } from './lib/config.mjs';
import { describeFrame } from './lib/frame-control.mjs';

const START_CODE = Buffer.from([0, 0, 1]);

async function sample(stream, signal) {
  let bytes = 0;
  let annexB = false;
  let tail = Buffer.alloc(0);
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (!annexB) {
        annexB = Buffer.concat([tail, chunk]).includes(START_CODE);
        tail = chunk.subarray(-2);
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  if (!signal.aborted || !bytes || !annexB) throw new Error('a reader did not receive a continuous H.264 stream');
  return { bytes, annexB };
}

async function probe(client, readers, seconds) {
  const abort = new AbortController();
  let timer;
  try {
    const streams = await Promise.all(Array.from({ length: readers }, () => client.openVideo({ signal: abort.signal })));
    const started = performance.now();
    timer = setTimeout(() => abort.abort(), seconds * 1000);
    const frame = async () => {
      await delay(500);
      const captureStart = performance.now();
      const jpeg = describeFrame(await client.snapshot({ retries: 0 }));
      return { ...jpeg, ms: Math.round(performance.now() - captureStart) };
    };
    const [subscriptions, snapshot] = await Promise.all([
      Promise.all(streams.map((stream) => sample(stream, abort.signal))), frame(),
    ]);
    console.log(JSON.stringify({ windowMs: Math.round(performance.now() - started), subscriptions, snapshot }));
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

async function writeVideo(client) {
  const stream = await client.openVideo();
  try {
    await pipeline(stream, process.stdout);
  } catch (error) {
    // A viewer or decoder can close its pipe after taking the frames it needs.
    if (error.code !== 'EPIPE') throw error;
  }
}

async function main([command, count, duration, ...rest]) {
  const readers = Number(count);
  const seconds = Number(duration);
  const streaming = command === 'stream' && count === undefined;
  const sampling = command === 'probe' && [1, 2, 3].includes(readers) && Number.isInteger(seconds)
    && seconds >= 2 && seconds <= 30 && rest.length === 0;
  const timing = command === 'capture-timing' && Number.isInteger(readers) && readers >= 1 && readers <= 30
    && duration === undefined && rest.length === 0;
  if (!streaming && !sampling && !timing) throw new Error('usage: kvm-video.mjs stream | probe <readers 1–3> <seconds 2–30> | capture-timing <count 1–30>');
  const client = new KvmClient({ cachedOnly: true });
  await client.ensureSession();
  const demand = await client.openHid({ stream: true });
  try {
    if (streaming) await writeVideo(client);
    else if (timing) {
      for (let i = 0; i < readers; i++) {
        const { jpeg, timing: captureTiming } = await client.snapshot({ captureTiming: true });
        if (jpeg.length < 2 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) {
          throw new Error('snapshot JPEG is truncated: missing EOI');
        }
        console.log(JSON.stringify({ ...describeFrame(jpeg), bytes: jpeg.length, timing: captureTiming }));
      }
    }
    else await probe(client, readers, seconds);
  } finally {
    demand.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`kvm-video: ${redact(error.message)}`);
  process.exitCode = 1;
});
