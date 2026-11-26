/**
 * Pure targeting of visible text from Vision OCR lines. No capture, no input:
 * the caller still owns frame identity, the live recheck and the click.
 * Boxes are source pixels; anything malformed or outside the raster is ignored
 * rather than clamped, so a bad box can never produce a click point.
 */
const MAX_HINT_LINES = 12;

export const normalizeText = (value) => String(value ?? '').replace(/[\s ]+/g, ' ').trim().toLowerCase();

// Some OCR engines (RapidOCR) drop the spaces between words, so lines are compared without any.
const compact = (value) => normalizeText(value).replace(/ /g, '');

function validBox(bbox, frame) {
  if (!bbox) return false;
  const { x, y, w, h } = bbox;
  return [x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 && x >= 0 && y >= 0
    && x + w <= frame.width && y + h <= frame.height;
}

function inRegion(bbox, region, frame) {
  if (!region) return true;
  const [left, top, right, bottom] = region;
  const cx = (bbox.x + bbox.w / 2) / frame.width;
  const cy = (bbox.y + bbox.h / 2) / frame.height;
  return cx >= left && cx <= right && cy >= top && cy <= bottom;
}

/** Every matching line, ordered top to bottom then left to right. */
export function findTextMatches(lines, { text, match = 'contains', region }, frame) {
  const wanted = compact(text);
  if (!wanted) throw new Error('text must not be empty');
  return (lines ?? [])
    .filter((line) => typeof line?.text === 'string' && validBox(line.bbox, frame) && inRegion(line.bbox, region, frame))
    .filter((line) => (match === 'exact' ? compact(line.text) === wanted : compact(line.text).includes(wanted)))
    .sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
}

const center = ({ x, y, w, h }) => [Math.round(x + w / 2), Math.round(y + h / 2)];

const POINTER_ZONE = 160;
const POSITION_SLACK = 6;
const MIN_REFERENCE_LINES = 3;

/**
 * The pointer moves onto the text it is about to click and can hide it from OCR, so a
 * missing target is not proof that the screen changed. Accept only if every line that is
 * clear of the pointer zone is still there, with the same text, at the same place.
 */
export function layoutUnchanged(before, after, target, frame) {
  const zone = Math.min(POINTER_ZONE, frame.width * 0.2);
  const near = (bbox) => bbox.x < target.x + zone && bbox.x + bbox.w > target.x - zone
    && bbox.y < target.y + zone && bbox.y + bbox.h > target.y - zone;
  const reference = (before ?? []).filter((line) => typeof line?.text === 'string' && validBox(line.bbox, frame) && !near(line.bbox));
  if (reference.length < MIN_REFERENCE_LINES) return false;
  const current = (after ?? []).filter((line) => typeof line?.text === 'string' && validBox(line.bbox, frame));
  // OCR is noisy (a clock ticks, "Bookmarks" reads as "Bookwrks"): tolerate small text edits and a few misses.
  const kept = reference.filter((line) => current.some((other) => similar(other.text, line.text)
    && Math.abs(other.bbox.x - line.bbox.x) <= POSITION_SLACK && Math.abs(other.bbox.y - line.bbox.y) <= POSITION_SLACK));
  return kept.length / reference.length >= MIN_KEPT_FRACTION;
}

const MIN_KEPT_FRACTION = 0.85;
const MIN_SIMILARITY = 0.8;

function similar(a, b) {
  const x = normalizeText(a);
  const y = normalizeText(b);
  if (x === y) return true;
  const row = Array.from({ length: y.length + 1 }, (_, index) => index);
  for (let i = 1; i <= x.length; i += 1) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= y.length; j += 1) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (x[i - 1] === y[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return 1 - row[y.length] / Math.max(x.length, y.length, 1) >= MIN_SIMILARITY;
}

/** The one line to act on, or a teaching error that tells the agent what is actually visible. */
export function chooseTextTarget(lines, query, frame) {
  const matches = findTextMatches(lines, query, frame);
  if (matches.length === 0) {
    const seen = (lines ?? []).filter((line) => typeof line?.text === 'string' && validBox(line.bbox, frame)
      && inRegion(line.bbox, query.region, frame)).slice(0, MAX_HINT_LINES).map((line) => JSON.stringify(line.text));
    throw new Error(`text ${JSON.stringify(query.text)} not found on screen; visible lines: ${seen.join(', ') || 'none'}`);
  }
  const { occurrence } = query;
  if (occurrence === undefined && matches.length > 1) {
    const where = matches.map((line, index) => `#${index + 1} ${JSON.stringify(line.text)} at (${center(line.bbox).join(',')})`);
    throw new Error(`ambiguous: ${matches.length} matches for ${JSON.stringify(query.text)}: ${where.join('; ')}; pass occurrence`);
  }
  const index = (occurrence ?? 1) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= matches.length) {
    throw new Error(`occurrence ${occurrence} requested but only ${matches.length} matched`);
  }
  const line = matches[index];
  const [centerX, y] = center(line.bbox);
  // Vision reports whole lines (a menu bar is one line). For a word inside a longer
  // line, aim proportionally along the line; this assumes even character widths, so
  // the result is flagged approximate and the live recheck still has to agree.
  // Keep the spaces when the line really has them (they take width); otherwise use the space-free form.
  const spaced = normalizeText(line.text).includes(normalizeText(query.text));
  const haystack = spaced ? normalizeText(line.text) : compact(line.text);
  const needle = spaced ? normalizeText(query.text) : compact(query.text);
  const start = haystack.indexOf(needle);
  const approximate = haystack !== needle && start >= 0;
  const x = approximate
    ? Math.round(line.bbox.x + line.bbox.w * (start + needle.length / 2) / haystack.length)
    : centerX;
  return { text: line.text, x, y, bbox: line.bbox, occurrence: index + 1, matches: matches.length, approximate };
}
