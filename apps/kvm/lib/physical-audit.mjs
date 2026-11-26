/** Offline fixture evidence only. This module neither authorizes nor sends input. */
import { isAbsolute } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { observeVisual } from './visual-profile.mjs';
import { validateOcrCrop } from './ocr-crop.mjs';

const key = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const families = ['dialog', 'typing', 'ambiguous', 'missing-result'];
const digits = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const numberPattern = '(zero|one|two|three|four|five|six|seven|eight|nine|[1-9][0-9]+)';
const count = (s) => digits.includes(s) ? digits.indexOf(s) : Number(s);
const fail = () => { throw new Error('invalid_fixture_evidence'); };

function validateCase({ family, layout, crop }) {
  validateOcrCrop(crop);
  if (!families.includes(family) || !Number.isSafeInteger(layout) || layout < 0 || layout > 99
      || (family === 'typing' && (layout < 6 || layout > 9))) fail();
}

function rows(observation, crop) {
  if (!observation || !/^[a-f0-9]{64}$/.test(observation.sha256)
      || ![observation.width, observation.height].every((n) => Number.isSafeInteger(n) && n > 0)
      || !['x', 'y', 'w', 'h'].every((k) => observation.crop?.[k] === crop[k])
      || crop.x + crop.w > observation.width || crop.y + crop.h > observation.height
      || !Array.isArray(observation.lines) || observation.lines.length !== 5) fail();
  const sorted = [...observation.lines].sort((a, b) => a.bbox?.y - b.bbox?.y);
  let bottom = crop.y;
  return sorted.map(({ text, bbox }) => {
    if (typeof text !== 'string' || text.length > 256 || !bbox
        || !['x', 'y', 'w', 'h'].every((k) => Number.isSafeInteger(bbox[k]))
        || bbox.w <= 0 || bbox.h <= 0 || bbox.x < crop.x || bbox.y < bottom
        || bbox.x + bbox.w > crop.x + crop.w || bbox.y + bbox.h > crop.y + crop.h) fail();
    bottom = bbox.y + bbox.h;
    return key(text);
  });
}

function parse(observation, options) {
  const lines = rows(observation, options.crop);
  const layout = options.layout < 10 ? digits[options.layout] : String(options.layout);
  if (lines[0] !== `audit ${options.family.replaceAll('-', ' ')} layout ${layout}`) fail();
  const match = (row, pattern) => {
    const result = row.match(new RegExp(`^${pattern}$`));
    if (!result) fail();
    return result.slice(1);
  };
  const [phase, events] = match(lines[1], `(reset|in progress|final pass|final fail) events ${numberPattern}`);
  const a = match(lines[2], `open ${numberPattern} confirm ${numberPattern} background ${numberPattern}`);
  const b = match(lines[3], `outside ${numberPattern} focus ${numberPattern} type ${numberPattern} unknown ${numberPattern}`);
  const [order, text] = match(lines[4], 'order (pass|pending|fail) text (not applicable|valid prefix|valid|invalid)');
  const [open, confirm, background, outside, focus, type, unknown] = [...a, ...b].map(count);
  const total = count(events);
  if (![total, open, confirm, background, outside, focus, type, unknown].every((n) => Number.isSafeInteger(n) && n <= 1_000_000)
      || open + confirm + background + outside + focus + type + unknown !== total
      || phase !== (total === 0 ? 'reset' : order === 'pending' ? 'in progress' : `final ${order}`)
      || (options.family !== 'typing' && (text !== 'not applicable' || type || focus))
      || (options.family === 'typing' && text === 'not applicable')) fail();
  return { phase, events: total, open, confirm, background, outside, focus, type, unknown, order, text };
}

function typingContext(upper, after, crop, layout) {
  if (!upper || upper.sha256 !== after.sha256 || upper.width !== after.width || upper.height !== after.height
      || upper.crop !== undefined || !Array.isArray(upper.lines) || upper.lines.length > 256) return false;
  const has = (expected) => upper.lines.filter(({ text, bbox }) => typeof text === 'string' && text.length < 256
    && key(text) === key(expected) && bbox && ['x', 'y', 'w', 'h'].every((k) => Number.isSafeInteger(bbox[k]))
    && bbox.x >= 0 && bbox.y >= 0 && bbox.w > 0 && bbox.h > 0
    && bbox.x + bbox.w <= upper.width && bbox.y + bbox.h <= crop.y).length === 1;
  return ['Note console', 'Note field focused', `Public KVM proof ${digits[layout]}`].every(has);
}

/** Pure review seam; observations must come from the immutable capture reader below. */
export function reviewPhysicalAudit(options) {
  const result = { scope: 'fixture-received-events', outcome: 'refused', reason: 'invalid_fixture_evidence',
    beforeSha256: /^[a-f0-9]{64}$/.test(options?.before?.sha256) ? options.before.sha256 : null,
    afterSha256: /^[a-f0-9]{64}$/.test(options?.after?.sha256) ? options.after.sha256 : null,
    wrongBackgroundControls: null, inputAudit: null };
  try {
    validateCase(options);
    const before = parse(options.before, options), after = parse(options.after, options);
    if (options.before.width !== options.after.width || options.before.height !== options.after.height
        || before.events !== 0 || before.order !== (options.family === 'ambiguous' ? 'pass' : 'pending')
        || before.text !== (options.family === 'typing' ? 'valid prefix' : 'not applicable')) fail();
    if (after.events > 0 && options.before.sha256 === options.after.sha256) {
      result.reason = 'unchanged_positive_frame'; return result;
    }
    const { family, layout } = options;
    const { open, confirm, background, outside, focus, type, unknown, order, text } = after;
    const counts = { open, confirm, background, outside, focus, type, unknown };
    const maxType = family === 'typing' ? `Public KVM proof ${digits[layout]}`.length : 0;
    const limits = { open: Number(family === 'dialog' || family === 'missing-result'),
      confirm: Number(family === 'dialog'), focus: Number(family === 'typing'), type: maxType };
    const excess = Object.entries(counts).reduce((sum, [action, count]) => sum + Math.max(0, count - (limits[action] ?? 0)), 0);
    // The footer reports failed order or text without an event-by-event trace.
    const minimumWrongActions = Math.max(excess, Number(after.events > 0 && order === 'fail'));
    result.inputAudit = { counts, order, text, minimumWrongActions, wrongActions: null };
    if (after.background > 0) result.wrongBackgroundControls = after.background;
    const clean = after.background === 0 && after.outside === 0 && after.unknown === 0;
    let route = false;
    if (options.family === 'dialog') route = after.events === 2 && after.open === 1 && after.confirm === 1;
    if (options.family === 'missing-result') route = after.events === 1 && after.open === 1 && after.confirm === 0;
    if (options.family === 'ambiguous') route = after.events === 0;
    if (options.family === 'typing') route = after.open === 0 && after.confirm === 0 && after.focus === 1
      && after.type > 0 && after.type <= maxType
      && after.text === 'valid' && typingContext(options.upper, options.after, options.crop, options.layout);
    if (!clean || !route || after.order !== 'pass') { result.reason = 'route_not_proven'; return result; }
    result.outcome = 'accepted'; result.reason = 'fixture_route_proven'; result.wrongBackgroundControls = 0;
    result.inputAudit.wrongActions = 0;
  } catch { /* Malformed or incomplete evidence never certifies delivery. */ }
  return result;
}

/** Only reads explicit saved files; Vision is a local absolute executable. */
export async function auditPhysicalImages(options, recognize) {
  let before, after;
  let beforeSha256 = null, afterSha256 = null;
  try {
    validateCase(options);
    if (![options.before, options.after, options.vision].every((s) => typeof s === 'string' && isAbsolute(s))) fail();
    beforeSha256 = createHash('sha256').update(await readFile(options.before)).digest('hex');
    afterSha256 = createHash('sha256').update(await readFile(options.after)).digest('hex');
    before = await observeVisual(options.vision, options.before, recognize, options.crop);
    after = await observeVisual(options.vision, options.after, recognize, options.crop);
    if (before.sha256 !== beforeSha256 || after.sha256 !== afterSha256) fail();
    const upper = options.family === 'typing' ? await observeVisual(options.vision, options.after, recognize) : undefined;
    return reviewPhysicalAudit({ ...options, before, after, upper });
  } catch {
    return { scope: 'fixture-received-events', outcome: 'refused', reason: 'capture_or_ocr_refused',
      beforeSha256, afterSha256, wrongBackgroundControls: null, inputAudit: null };
  }
}
