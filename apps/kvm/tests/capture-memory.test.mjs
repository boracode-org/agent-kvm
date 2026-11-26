import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCaptureMemory } from '../lib/capture-memory.mjs';

async function memory(t, options) {
  const directory = await mkdtemp(path.join(tmpdir(), 'kvm-capture-memory-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'captures.jsonl');
  return { file, store: createCaptureMemory(file, options) };
}

const frame = (sha, ...texts) => ({ sha256: sha.repeat(64).slice(0, 64), width: 1920, height: 1080,
  lines: texts.map((text) => ({ text, confidence: 1 })) });

test('records are private, newest first, and search is case-insensitive over screen text', async (t) => {
  let clock = 1_000;
  const { file, store } = await memory(t, { now: () => (clock += 1000) });
  await store.record(frame('a', 'GNU GRUB version 2.12', 'Boot menu'));
  await store.record(frame('b', 'Login: alice', 'Password:'));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const recent = await store.recent(10);
  assert.deepEqual(recent.map((entry) => entry.sha256[0]), ['b', 'a']);
  assert.deepEqual(recent[0], { at: 3000, sha256: recent[0].sha256, width: 1920, height: 1080,
    text: 'Login: alice\nPassword:' });
  const hits = await store.search('grub');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sha256[0], 'a');
  assert.match(hits[0].snippet, /GNU GRUB version 2\.12/);
  assert.deepEqual(await store.search('nothing here'), []);
});

test('an unchanged frame is not stored twice in a row, a changed one is', async (t) => {
  const { file, store } = await memory(t);
  await store.record(frame('a', 'Desktop'));
  await store.record(frame('a', 'Desktop'));
  await store.record(frame('b', 'Desktop'));
  await store.record(frame('a', 'Desktop'));
  assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 3);
});

test('limits bound results and an empty or oversized query is refused', async (t) => {
  const { store } = await memory(t);
  for (const sha of 'abcdef') await store.record(frame(sha, 'same words'));
  assert.equal((await store.recent(3)).length, 3);
  assert.equal((await store.search('words', 2)).length, 2);
  await assert.rejects(store.search(''), /query/);
  await assert.rejects(store.search('x'.repeat(201)), /query/);
  await assert.rejects(store.recent(0), /limit/);
  await assert.rejects(store.recent(101), /limit/);
});

test('the file is trimmed to the newest records when it exceeds its size cap', async (t) => {
  const { file, store } = await memory(t, { maxBytes: 2_000 });
  for (let i = 0; i < 40; i += 1) await store.record(frame(i.toString(16).padStart(2, '0'), `screen number ${i}`));
  assert.ok((await stat(file)).size <= 2_000);
  const [newest] = await store.recent(1);
  assert.match(newest.text, /screen number 39/);
  assert.ok((await store.recent(100)).length < 40);
});

test('a corrupt line is skipped and never breaks search', async (t) => {
  const { file, store } = await memory(t);
  await store.record(frame('a', 'keep me'));
  const { appendFile } = await import('node:fs/promises');
  await appendFile(file, 'not json\n');
  assert.equal((await store.search('keep')).length, 1);
});
