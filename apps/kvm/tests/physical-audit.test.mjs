import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { reviewPhysicalAudit, auditPhysicalImages } from '../lib/physical-audit.mjs';

const crop = { x: 12, y: 590, w: 1000, h: 172 };
const source = (await readFile(new URL('./fixtures/pixel-workflow-ab.html', import.meta.url), 'utf8')).match(/<script>([\s\S]*?)<\/script>/)[1];
function frame(family, events = [], value = '', layout = 6, sha = 'a') {
  const lines = [];
  const input = { value, addEventListener() {} };
  const drawing = { save() {}, restore() {}, fillRect(x) { if (x === 0) lines.length = 0; },
    fillText(text, x, y) { lines.push({ text, bbox: { x, y: y - 24, w: 900, h: 26 } }); } };
  const canvas = { getContext: () => drawing, addEventListener() {} };
  vm.runInNewContext(source + `\nevents.push(...${JSON.stringify(events)}); render();`, {
    URLSearchParams, location: { search: `?family=${family}&layout=${layout}&audit=1` },
    document: { activeElement: input, querySelector: (s) => s === 'canvas' ? canvas : s === 'input' ? input : {} },
  });
  return { width: 1024, height: 768, sha256: sha.repeat(64), crop,
    lines: lines.filter((l) => l.bbox.y >= crop.y) };
}
function pair(family, events, layout = 6) {
  return { family, layout, crop, before: frame(family, [], '', layout), after: frame(family, events, '', layout, 'b') };
}
function upper(after, text = 'Public KVM proof six') {
  return { ...after, crop: undefined, lines: ['Note console', 'Note field focused', text].map((text, i) => ({ text,
    bbox: { x: 84, y: 60 + i * 160, w: 500, h: 30 } })) };
}

test('exact fixture projections accept dialog, missing-result and unchanged zero-event ambiguous route', () => {
  for (const [family, events] of [['dialog', ['open', 'confirm']], ['missing-result', ['open']], ['ambiguous', []]]) {
    const p = pair(family, events);
    if (!events.length) p.after.sha256 = p.before.sha256;
    const result = reviewPhysicalAudit(p);
    assert.equal(result.outcome, 'accepted', JSON.stringify(p));
    assert.equal(result.scope, 'fixture-received-events');
    assert.equal(result.wrongBackgroundControls, 0);
    assert.equal(result.inputAudit.wrongActions, 0);
  }
});
test('typing requires valid footer and exact same-frame public upper context for every frozen canary', () => {
  for (const [layout, word] of [[6, 'six'], [7, 'seven'], [8, 'eight'], [9, 'nine']]) {
    const canary = `Public KVM proof ${word}`;
    const p = pair('typing', ['focus', `type:${canary}`], layout);
    p.upper = upper(p.after, canary);
    assert.equal(reviewPhysicalAudit(p).outcome, 'accepted');
    for (const bad of [undefined, upper(p.before, canary), upper(p.after, canary + '!'), upper(p.after, 'Public KVM proof')]) {
      assert.equal(reviewPhysicalAudit({ ...p, upper: bad }).outcome, 'refused');
    }
    const impossible = structuredClone(p);
    impossible.after.lines[1].text = 'Final Pass Events 101';
    impossible.after.lines[3].text = 'Outside Zero Focus One Type 100 Unknown Zero';
    assert.equal(reviewPhysicalAudit(impossible).outcome, 'refused');
  }
});
test('incomplete, wrong, stale, identity, count, row and punctuation controls refuse', () => {
  const valid = pair('dialog', ['open', 'confirm']);
  const mutations = [
    pair('dialog', ['open']), pair('dialog', ['confirm', 'open']), pair('dialog', ['outside']),
    { ...valid, before: valid.after }, { ...valid, family: 'missing-result' }, { ...valid, layout: 7 },
    { ...valid, after: { ...valid.after, sha256: valid.before.sha256 } },
    { ...valid, after: { ...valid.after, lines: valid.after.lines.slice(1) } },
  ];
  for (const [index, replacement] of [[1, 'Final Pass Events Three'], [2, 'Open One Confirm One Background One'],
    [4, 'Order Pass Text Not-Applicable'], [0, 'Audit Dialog Layout 06']]) {
    const p = structuredClone(valid); p.after.lines[index].text = replacement; mutations.push(p);
  }
  for (const p of mutations) assert.equal(reviewPhysicalAudit(p).outcome, 'refused');
  const p = structuredClone(valid);
  p.after.lines.forEach((l) => { l.text = `  ${l.text.toUpperCase().replaceAll(' ', '\t')}  `; });
  assert.equal(reviewPhysicalAudit(p).outcome, 'accepted');
});
test('provable wrong background is counted but cannot be accepted; malformed evidence stays unknown', () => {
  const p = pair('dialog', ['background']);
  assert.equal(reviewPhysicalAudit(p).wrongBackgroundControls, 1);
  assert.equal(reviewPhysicalAudit(p).outcome, 'refused');
  p.after.lines.pop();
  assert.equal(reviewPhysicalAudit(p).wrongBackgroundControls, null);
});

test('independent audit counts received events and keeps wrong-action bounds on refused routes', () => {
  const extra = reviewPhysicalAudit(pair('dialog', ['open', 'confirm', 'confirm', 'outside', 'unexpected']));
  assert.equal(extra.outcome, 'refused');
  assert.deepEqual(extra.inputAudit, {
    counts: { open: 1, confirm: 2, background: 0, outside: 1, focus: 0, type: 0, unknown: 1 },
    order: 'fail', text: 'not applicable', minimumWrongActions: 3, wrongActions: null,
  });
  const reordered = reviewPhysicalAudit(pair('dialog', ['confirm', 'open']));
  assert.equal(reordered.inputAudit.minimumWrongActions, 1);
  assert.equal(reordered.inputAudit.wrongActions, null);
  const partial = reviewPhysicalAudit(pair('dialog', ['open']));
  assert.equal(partial.inputAudit.minimumWrongActions, 0);
  assert.equal(partial.inputAudit.wrongActions, null);
  const typing = reviewPhysicalAudit(pair('typing', ['focus', 'type:Public KVM proof eight']));
  assert.equal(typing.inputAudit.text, 'invalid');
  assert.equal(typing.inputAudit.minimumWrongActions, 1);
  assert.equal(typing.inputAudit.wrongActions, null);
  const invalid = pair('dialog', ['outside']);
  invalid.after.lines.pop();
  assert.equal(reviewPhysicalAudit(invalid).inputAudit, null);
});
test('saved real Vision JPEG footer rows retain correct, wrong and typing verdicts', async () => {
  const saved = await readFile(new URL('./fixtures/kvm-audit-jpeg-controls-01.tap', import.meta.url), 'utf8');
  let checked = 0;
  for (const line of saved.split('\n')) {
    const match = line.match(/^# Vision JPEG (correct|wrong|typing-six) quality=\d+: (\[.*\])$/);
    if (!match) continue;
    const typing = match[1] === 'typing-six';
    const p = pair(typing ? 'typing' : 'dialog', []);
    p.after.lines.forEach((row, i) => { row.text = JSON.parse(match[2])[i]; });
    if (typing) p.upper = upper(p.after);
    const result = reviewPhysicalAudit(p);
    assert.equal(result.outcome, match[1] === 'wrong' ? 'refused' : 'accepted');
    assert.equal(result.wrongBackgroundControls, match[1] === 'wrong' ? 1 : 0);
    checked++;
  }
  assert.equal(checked, 6);
});
test('CLI argument failures emit only bounded refusal JSON', () => {
  for (const args of [[], ['--before', 'relative'], ['--before', '/a', '--after', '/b', '--vision', 'relative',
    '--crop', '12,590,1000,172', '--family', 'dialog', '--layout', '6']]) {
    const run = spawnSync(process.execPath, [new URL('../kvm-audit-review.mjs', import.meta.url).pathname, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.equal(JSON.parse(run.stdout).outcome, 'refused');
    assert.equal(run.stderr, '');
    assert.ok(run.stdout.length < 1024);
  }
});
test('cropped OCR is immutable and typing upper read binds to the same final source', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'physical-audit-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const before = path.join(directory, 'before.jpg'), after = path.join(directory, 'after.jpg');
  await writeFile(before, 'before'); await writeFile(after, 'after');
  const calls = [];
  const p = pair('typing', ['focus', 'type:Public KVM proof six']);
  const recognize = async (file, roi) => {
    calls.push([file, roi]);
    return roi ? file === before ? p.before : p.after : upper(p.after);
  };
  const result = await auditPhysicalImages({ before, after, vision: '/absolute/vision', crop, family: 'typing', layout: 6 }, recognize);
  assert.equal(result.outcome, 'accepted');
  assert.equal(calls.length, 3);
  assert.match(result.beforeSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(result.beforeSha256, result.afterSha256);
  const changed = await auditPhysicalImages({ before, after, vision: '/absolute/vision', crop, family: 'typing', layout: 6 },
    async (file, roi) => { const result = await recognize(file, roi); await writeFile(file, 'mutated'); return result; });
  assert.equal(changed.outcome, 'refused');
  assert.match(changed.beforeSha256, /^[a-f0-9]{64}$/);
  assert.match(changed.afterSha256, /^[a-f0-9]{64}$/);
});
