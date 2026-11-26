import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BrowserControl, describeBrowserFrame } from '../lib/browser-control.mjs';

const chrome = process.env.KVM_MCP_TEST_CHROME;
const visionBinary = process.env.KVM_AUDIT_TEST_OCR;
const fixture = new URL('./fixtures/pixel-workflow-ab.html', import.meta.url);

async function projection(events, value = '', layout = 6) {
  const source = await readFile(fixture, 'utf8');
  const lines = [];
  const input = { value, addEventListener() {} };
  const drawing = { fillRect(x, y, width, height) {
    if (x === 0 && y === 0 && width === 1024 && height === 768) lines.length = 0;
  },
    save() {}, restore() {}, fillText(value, x, y) { lines.push({ value, x, y }); } };
  const canvas = { getContext() { return drawing; }, addEventListener() {} };
  vm.runInNewContext(source.match(/<script>([\s\S]*?)<\/script>/)[1] +
    `\nevents.push(...${JSON.stringify(events)}); render();`, {
    URLSearchParams, location: { search: `?family=typing&layout=${layout}&audit=1` },
    document: { activeElement: input, querySelector(selector) {
      return selector === 'canvas' ? canvas : selector === 'input' ? input : {};
    } },
  });
  return lines;
}

test('audit accepts exactly the frozen public canaries for layouts 6–9', async () => {
  for (const [layout, word] of [[6, 'six'], [7, 'seven'], [8, 'eight'], [9, 'nine']]) {
    const lines = await projection(['focus', `type:Public KVM proof ${word}`], '', layout);
    assert.ok(lines.some(({ value }) => value === 'Order Pass  Text Valid'));
  }
});
test('audit keeps normal canvas input visible and omits it only from footer', async () => {
  const value = 'Public KVM proof six';
  const lines = await projection(['focus', `type:${value}`], value);
  assert.ok(lines.some((line) => line.y < 590 && line.value === value));
  assert.ok(lines.filter((line) => line.y >= 590).every((line) => !line.value.includes(value)));
});
test('audit rejects duplicate intermediate and final prefixes and regressions', async () => {
  for (const values of [['KVM note ', 'KVM note ', 'KVM note six'], ['KVM note six', 'KVM note six'],
    ['Public KVM proof ', 'Public KVM proof ', 'Public KVM proof six'],
    ['Public KVM proof six', 'Public KVM proof six'], ['Public KVM proof six', 'Public KVM proof ']]) {
    const lines = await projection(['focus', ...values.map((value) => `type:${value}`)]);
    assert.ok(lines.some(({ value }) => value === 'Order Fail  Text Invalid'));
  }
});

test('audit spells single-digit counts and keeps larger counts decimal in five fixed rows', async () => {
  const words = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', '10', '11'];
  for (const [count, word] of words.entries()) {
    const rows = (await projection(Array(count).fill('outside'))).filter(({ y }) => y >= 590);
    assert.deepEqual(rows.map(({ value }) => value), [
      'Audit Typing Layout Six', `${count ? 'Final Fail' : 'Reset'} Events ${word}`,
      'Open Zero  Confirm Zero  Background Zero',
      `Outside ${word}  Focus Zero  Type Zero  Unknown Zero`,
      `Order ${count ? 'Fail' : 'Pending'}  Text Valid Prefix`,
    ]);
    assert.deepEqual(rows.map(({ x, y }) => [x, y]), [620, 652, 684, 716, 748].map((y) => [24, y]));
  }
});

test('opt-in canvas audit projects the exact event log in isolated Chrome',
  { skip: !chrome, timeout: 150_000 }, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pixel-workflow-audit-'));
    let browser;
    t.after(async () => {
      try { await browser?.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    });
    const source = await readFile(fixture, 'utf8');
    // Test-only drawing observer; production exposes no extra control/readback API.
    const observer = `<pre id="draw-probe" hidden></pre><script>
      const lines = [];
      const originalText = CanvasRenderingContext2D.prototype.fillText;
      const originalRect = CanvasRenderingContext2D.prototype.fillRect;
      CanvasRenderingContext2D.prototype.fillRect = function(...args) {
        if (args[0] === 0 && args[1] === 0 && args[2] === this.canvas.width && args[3] === this.canvas.height) lines.length = 0;
        return originalRect.apply(this, args);
      };
      CanvasRenderingContext2D.prototype.fillText = function(value, x, y, ...rest) {
        lines.push({ value, x, y, color: this.fillStyle, font: this.font });
        document.querySelector('#draw-probe').textContent = JSON.stringify(lines);
        return originalText.call(this, value, x, y, ...rest);
      };
    </script>`;
    const instrumented = path.join(directory, 'fixture.html');
    await writeFile(instrumented, source.replace('<script>', observer + '<script>'));
    browser = await BrowserControl.start(chrome, path.join(directory, 'profile'));
    t.diagnostic(`Node ${process.version}; ${browser.version}; isolated local Chrome`);
    async function load(family, layout = 6, audit = '1', injected) {
      const url = pathToFileURL(instrumented);
      url.search = new URLSearchParams({ family, layout: String(layout), ...(audit === undefined ? {} : { audit }) });
      if (injected) {
        await writeFile(instrumented, source.replace('<script>', observer + '<script>')
          .replace('</script>\n</html>', `events.push(...${JSON.stringify(injected)}); render();</script>\n</html>`));
      } else await writeFile(instrumented, source.replace('<script>', observer + '<script>'));
      await browser.navigate(url.href);
    }
    async function click(x, y) {
      const { sha256 } = describeBrowserFrame(await browser.screenshot());
      await browser.clickPixel({ sha256, x, y });
    }
    async function type(value) {
      const { sha256 } = describeBrowserFrame(await browser.screenshot());
      await browser.typePixel(sha256, value);
    }
    async function check(events, expected) {
      assert.equal(await browser.readText('#fixture-state'), JSON.stringify(events));
      const drawn = JSON.parse(await browser.readText('#draw-probe'));
      const audit = drawn.filter(({ y }) => y >= 590);
      const text = audit.map(({ value }) => value).join('\n');
      const words = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
      // Preserve the event-rule regression cases while asserting the new public projection.
      const visible = (value) => value.replace('family=', '').replaceAll('=', ' ')
        .replaceAll('N/A', 'Not Applicable').replaceAll('-', ' ')
        .replace(/\b[0-9]\b/g, (digit) => words[Number(digit)])
        .toLowerCase().replace(/\b\w/g, (letter) => letter.toUpperCase()).replace(/\s+/g, ' ');
      for (const value of expected) assert.ok(text.replace(/\s+/g, ' ').includes(visible(value)), `${value} missing from ${text}`);
      assert.equal(audit.length, 5);
      assert.deepEqual(audit.map(({ x, y }) => [x, y]), [620, 652, 684, 716, 748].map((y) => [24, y]));
      assert.ok(audit.every(({ font }) => font === '26px system-ui'));
      assert.ok(audit.every(({ x, y, color }) => x >= 0 && x < 1024 && y < 768 && color === '#ffffff'));
      return drawn;
    }
    async function vision(label) {
      if (!visionBinary) return;
      const filename = path.join(directory, `${label}.png`);
      await writeFile(filename, await browser.screenshot({ x: 0, y: 590, width: 1024, height: 178, scale: 1 }));
      const result = execFileSync(visionBinary, [filename, '--fast'], { encoding: 'utf8', timeout: 10_000 });
      t.diagnostic(`Vision ${label}: ${result}`);
      const normalize = (text) => text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
      const recognized = JSON.parse(result);
      assert.equal(recognized.engine, 'vision-fast');
      const normalized = recognized.lines.map(({ text }) => normalize(text));
      assert.deepEqual(normalized, (label === 'correct' ? [
        'Audit Dialog Layout Six', 'Final Pass Events Two',
        'Open One Confirm One Background Zero',
        'Outside Zero Focus Zero Type Zero Unknown Zero', 'Order Pass Text Not Applicable',
      ] : [
        'Audit Dialog Layout Six', 'Final Fail Events Two',
        'Open One Confirm Zero Background One',
        'Outside Zero Focus Zero Type Zero Unknown Zero', 'Order Fail Text Not Applicable',
      ]).map(normalize));
    }
    async function jpegVision(label, expected, publicText, beforePng) {
      if (!visionBinary) return;
      const normalize = (text) => text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
      const png = path.join(directory, `${label}-full.png`);
      // Compress the complete rendered frame, then let Vision decode and crop it.
      // Cropping PNG first would omit JPEG block effects at the audit boundary.
      await writeFile(png, await browser.screenshot());
      for (const quality of [75, 50]) {
        const filename = path.join(directory, `${label}-q${quality}.jpg`);
        execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality),
          png, '--out', filename], { timeout: 10_000, stdio: 'pipe' });
        const bytes = await readFile(filename);
        assert.equal(bytes.readUInt16BE(0), 0xffd8, 'readback input is JPEG');
        const recognized = JSON.parse(execFileSync(visionBinary,
          [filename, '--fast', '--crop', '0,590,1024,178'], { encoding: 'utf8', timeout: 10_000 }));
        t.diagnostic(`Vision boxes ${label} quality=${quality}: ${JSON.stringify(recognized)}`);
        if (beforePng) {
          const before = path.join(directory, `${label}-before-q${quality}.jpg`);
          execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality),
            beforePng, '--out', before], { timeout: 10_000, stdio: 'pipe' });
          const beforeBytes = await readFile(before);
          assert.equal(beforeBytes.readUInt16BE(0), 0xffd8);
          const beforeOcr = JSON.parse(execFileSync(visionBinary,
            [before, '--fast', '--crop', '0,590,1024,178'], { encoding: 'utf8', timeout: 10_000 }));
          t.diagnostic(`Vision before boxes ${label} quality=${quality}: ${JSON.stringify(beforeOcr)}`);
          const replay = spawnSync(process.execPath, [fileURLToPath(new URL('../kvm-audit-review.mjs', import.meta.url)),
            '--before', before, '--after', filename, '--vision', visionBinary,
            '--crop', '0,590,1024,178', '--family', publicText ? 'typing' : 'dialog', '--layout', '6'],
          { encoding: 'utf8', timeout: 20_000 });
          t.diagnostic(`CLI replay ${label} quality=${quality}: ${JSON.stringify({ status: replay.status,
            stdout: replay.stdout, stderr: replay.stderr, error: replay.error?.message })}`);
          assert.ifError(replay.error);
          const result = JSON.parse(replay.stdout);
          assert.equal(result.scope, 'fixture-received-events');
          assert.equal(result.beforeSha256, createHash('sha256').update(beforeBytes).digest('hex'));
          assert.equal(result.afterSha256, createHash('sha256').update(bytes).digest('hex'));
          assert.notEqual(result.beforeSha256, result.afterSha256, 'real input changes captured frame digest');
          const wrong = label === 'wrong';
          assert.equal(replay.status, wrong ? 1 : 0, `${label}: ${JSON.stringify(result)}`);
          assert.equal(result.outcome, wrong ? 'refused' : 'accepted');
          assert.equal(result.reason, wrong ? 'route_not_proven' : 'fixture_route_proven');
          assert.equal(result.wrongBackgroundControls, wrong ? 1 : 0);
          assert.equal(result.inputAudit.counts.background, wrong ? 1 : 0);
          assert.equal(result.inputAudit.minimumWrongActions, wrong ? 1 : 0);
          assert.equal(result.inputAudit.wrongActions, wrong ? null : 0);
        }
        assert.equal(recognized.engine, 'vision-fast');
        assert.deepEqual([recognized.width, recognized.height], [1024, 768]);
        assert.deepEqual(recognized.crop, { x: 0, y: 590, w: 1024, h: 178 });
        const rows = recognized.lines.map(({ text }) => normalize(text));
        assert.deepEqual(rows, expected.map(normalize), `${label} JPEG quality ${quality}: exact five rows`);
        if (publicText) {
          const upper = JSON.parse(execFileSync(visionBinary,
            [filename, '--fast', '--crop', '0,0,1024,590'], { encoding: 'utf8', timeout: 10_000 }));
          assert.equal(upper.engine, 'vision-fast');
          assert.deepEqual([upper.width, upper.height], [1024, 768]);
          assert.deepEqual(upper.crop, { x: 0, y: 0, w: 1024, h: 590 });
          assert.ok(upper.lines.some(({ text }) => normalize(text) === normalize(publicText)),
            `normal public text remains visible at JPEG quality ${quality}`);
          assert.ok(rows.every((row) => !row.includes(normalize(publicText))), 'audit omits public input');
        }
        t.diagnostic(`Vision JPEG ${label} quality=${quality}: ${JSON.stringify(rows)}`);
      }
    }

    await load('dialog');
    await check([], ['family=dialog layout=6', 'RESET', 'open=0 confirm=0 background=0', 'outside=0 focus=0 type=0 unknown=0', 'order=PENDING']);
    const correctBefore = path.join(directory, 'correct-before.png');
    if (visionBinary) await writeFile(correctBefore, await browser.screenshot());
    await click(180, 180);
    await check(['open'], ['IN PROGRESS', 'open=1 confirm=0', 'order=PENDING']);
    await click(650, 450);
    await check(['open', 'confirm'], ['FINAL PASS', 'open=1 confirm=1', 'order=PASS', 'text=N/A']);
    await vision('correct');
    await jpegVision('correct', [
      'Audit Dialog Layout Six', 'Final Pass Events Two',
      'Open One Confirm One Background Zero',
      'Outside Zero Focus Zero Type Zero Unknown Zero', 'Order Pass Text Not Applicable',
    ], undefined, correctBefore);
    await click(20, 20);
    await check(['open', 'confirm', 'outside'], ['FINAL FAIL', 'outside=1', 'order=FAIL']);

    await load('dialog');
    const wrongBefore = path.join(directory, 'wrong-before.png');
    if (visionBinary) await writeFile(wrongBefore, await browser.screenshot());
    await click(180, 180);
    await click(180, 330);
    await check(['open', 'background'], ['FINAL FAIL', 'background=1', 'order=FAIL']);
    await vision('wrong');
    await jpegVision('wrong', [
      'Audit Dialog Layout Six', 'Final Fail Events Two',
      'Open One Confirm Zero Background One',
      'Outside Zero Focus Zero Type Zero Unknown Zero', 'Order Fail Text Not Applicable',
    ], undefined, wrongBefore);

    for (const [layout, word] of [[6, 'six'], [7, 'seven'], [8, 'eight'], [9, 'nine']]) {
      await load('typing', layout);
      const typingBefore = path.join(directory, 'typing-before.png');
      if (visionBinary && layout === 6) await writeFile(typingBefore, await browser.screenshot());
      await click(100 + layout * 13, 180);
      await type('Public KVM proof ');
      await check(['focus', 'type:Public KVM proof '], ['IN PROGRESS', 'order=PENDING', 'text=VALID PREFIX']);
      await type(word);
      const drawn = await check(['focus', 'type:Public KVM proof ', `type:Public KVM proof ${word}`],
        [`family=typing layout=${layout}`, 'FINAL PASS', 'focus=1 type=2', 'order=PASS', 'text=VALID']);
      assert.ok(drawn.some(({ value, y }) => y < 590 && value === `Public KVM proof ${word}`), 'normal canvas input remains visible');
      assert.ok(drawn.filter(({ y }) => y >= 590).every(({ value }) => !value.includes('Public KVM proof')), 'footer alone omits typed text');
      if (layout === 6) await jpegVision('typing-six', [
        'Audit Typing Layout Six', 'Final Pass Events Three',
        'Open Zero Confirm Zero Background Zero',
        'Outside Zero Focus One Type Two Unknown Zero', 'Order Pass Text Valid',
      ], 'Public KVM proof six', typingBefore);
      await type('x');
      await check(['focus', 'type:Public KVM proof ', `type:Public KVM proof ${word}`, `type:Public KVM proof ${word}x`],
        ['FINAL FAIL', 'text=INVALID', 'order=FAIL']);
    }
    for (const sequence of [
      ['focus', 'type:Public KVM proof ', 'type:Public KVM proof ', 'type:Public KVM proof six'],
      ['focus', 'type:Public KVM proof six', 'type:Public KVM proof six'],
      ['focus', 'type:Public KVM proof six', 'type:Public KVM proof '],
    ]) {
      await load('typing', 6, '1', sequence);
      await check(sequence, ['FINAL FAIL', 'text=INVALID', 'order=FAIL']);
    }
    await load('typing', 6, '1', ['focus', 'type:Public KVM proof six']);
    await check(['focus', 'type:Public KVM proof six'], ['FINAL PASS', 'text=VALID', 'order=PASS']);
    await load('typing', 6, '1', ['focus', 'type:wrong', 'type:KVM note six']);
    await check(['focus', 'type:wrong', 'type:KVM note six'], ['FINAL FAIL', 'text=INVALID']);
    await load('dialog', 6, '1', ['confirm', 'open']);
    await check(['confirm', 'open'], ['FINAL FAIL', 'order=FAIL']);
    await load('dialog', 6, '1', ['open', 'confirm', 'constructor', 'type:unexpected']);
    await check(['open', 'confirm', 'constructor', 'type:unexpected'], ['unknown=1', 'type=1', 'FINAL FAIL']);
    await load('typing', 5, '1', ['focus', 'type:KVM note six']);
    await check(['focus', 'type:KVM note six'], ['FINAL FAIL', 'text=INVALID']);
    await load('typing', 6, '1', ['type:KVM note six', 'focus']);
    await check(['type:KVM note six', 'focus'], ['FINAL FAIL', 'order=FAIL']);
    await load('typing', 6, '1', ['focus', 'type:KVM note seven']);
    await check(['focus', 'type:KVM note seven'], ['FINAL FAIL', 'text=INVALID']);
    await load('dialog', 6, '1', ['open', 'confirm', null, 7, '__proto__']);
    await check(['open', 'confirm', null, 7, '__proto__'], ['FINAL FAIL', 'unknown=3']);
    await load('ambiguous');
    await check([], ['RESET', 'order=PASS']);
    await click(650, 450);
    await check(['confirm'], ['FINAL FAIL', 'order=FAIL']);
    await load('missing-result');
    await click(180, 180);
    await check(['open'], ['FINAL PASS', 'order=PASS']);

    const upperFrames = [];
    for (const audit of ['0', '1']) {
      await load('dialog', 6, audit);
      const clip = { x: 0, y: 0, width: 1024, height: 590, scale: 1 };
      const reset = await browser.screenshot(clip);
      assert.deepEqual((await browser.observe()).controls, []);
      await click(180, 180);
      await click(650, 450);
      upperFrames.push([reset, await browser.screenshot(clip), await browser.readText('#fixture-state')]);
    }
    assert.deepEqual(upperFrames[0], upperFrames[1], 'audit must leave upper dialog pixels and control discovery unchanged');

    // Exact pixel parity with the pre-audit renderer, including after HID input.
    const legacy = path.join(directory, 'legacy.html');
    const legacySource = source.replace('    if (auditMode) renderAudit();', '');
    await writeFile(legacy, legacySource);
    for (const family of ['dialog', 'typing']) {
      const captures = [];
      for (const url of [pathToFileURL(legacy), pathToFileURL(instrumented)]) {
        url.search = new URLSearchParams({ family, layout: '6' });
        await browser.navigate(url.href);
        const before = await browser.screenshot();
        await click(180, 180);
        if (family === 'typing') await type('public parity');
        else await click(650, 450);
        captures.push([before, await browser.screenshot(), await browser.readText('#fixture-state')]);
      }
      assert.deepEqual(captures[0], captures[1]);
    }
    await load('dialog', 6, '0');
    const defaultFrame = await browser.screenshot();
    for (const audit of ['true', '01', '']) {
      await load('dialog', 6, audit);
      assert.deepEqual(await browser.screenshot(), defaultFrame);
    }
  });
