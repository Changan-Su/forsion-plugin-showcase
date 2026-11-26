import assert from 'node:assert/strict';
import test from 'node:test';
import { inkRect, inspectLayout } from '../src/ui/layout.mjs';

// Rects, boxes and canvas metrics measured in Chromium on 11-26 (system-ui, line-height 1.14). A 72px headline's
// Range rect is the 84.5px content area and sits 1.5px above an 82px block although no glyph is cut; Thai stacked
// marks reach 10px above the block and are cut.
const metrics = {
  cjk: [70, 15, 56.26, 7.31], // 一眼看清这周
  latin: [73, 16, 56.66, 0.83], // Plan in a note (76px)
  thai: [70, 15, 78.86, 0.56], // สวัสดิ์ ปั่น
  desc: [70, 15, 53.67, 13.09], // jogging gyp
  accent: [70, 15, 67.96, 0], // ÅÉÎ Ñ
};
const asMetrics = ([fontBoundingBoxAscent, fontBoundingBoxDescent, actualBoundingBoxAscent, actualBoundingBoxDescent]) =>
  ({ fontBoundingBoxAscent, fontBoundingBoxDescent, actualBoundingBoxAscent, actualBoundingBoxDescent });
const rect = (top, height, left = 96, right = 488) => ({ left, right, top, bottom: top + height, height });
const box = (top, bottom, left = 96, right = 1824) => ({ left, right, top, bottom, width: right - left, height: bottom - top });

// blocks: [id, box, rects, metrics key or null, className]
function stage(blocks, { scale = 1, canvas = true } = {}) {
  const frame = { left: 0, top: 0, right: 1920 * scale, bottom: 1400 * scale };
  const doc = {
    createRange: () => { let el; return { selectNodeContents: (n) => { el = n; }, getClientRects: () => el.textRects }; },
    createElement: () => ({ getContext: () => (canvas ? { font: '', measureText: (text) => asMetrics(metrics[text]) } : null) }),
    defaultView: { getComputedStyle: () => ({ fontStyle: 'normal', fontWeight: '750', fontSize: '72px', fontFamily: 'system-ui', overflowX: 'hidden', overflowY: 'hidden' }) },
  };
  const children = blocks.map(([id, b, textRects, key, cls = 'sc-text']) => ({
    dataset: { block: id }, classList: { contains: (c) => c === cls }, textContent: key, ownerDocument: doc,
    offsetHeight: (b.bottom - b.top) / scale, getBoundingClientRect: () => b, textRects,
  }));
  return { element: { ownerDocument: doc, children, getBoundingClientRect: () => frame } };
}

test('glyphs that fit do not warn even when the content area pokes past the block', () => {
  const ink = inkRect(rect(82.5, 84.5), asMetrics(metrics.cjk));
  assert.deepEqual([ink.top, ink.bottom].map((v) => Math.round(v * 100) / 100), [96.24, 159.31]);
  assert.equal(inkRect(rect(10, 20), null).top, 10, 'no metrics: the content area, as before');
  assert.deepEqual(inspectLayout(stage([
    ['headline', box(84, 304), [rect(82.5, 84.5)], 'cjk'], // the 11-26 daily deck
    ['latin', box(400, 510), [rect(398.5, 89.5, 96, 521)], 'latin'],
    ['tight', box(540, 622), [rect(538.5, 84.5)], 'cjk'], // block exactly one line tall
    ['desc', box(780, 862), [rect(778.5, 84.5, 96, 459)], 'desc'], // descenders just fit
    ['accent', box(1100, 1182), [rect(1098.5, 84.5, 96, 261)], 'accent'],
  ])).warnings, []);
  // The same headline drawn at 2x: rects and boxes double, canvas metrics stay in layout pixels.
  assert.deepEqual(inspectLayout(stage([['headline', box(168, 608, 192, 3648), [rect(165, 169, 192, 977)], 'cjk']], { scale: 2 })).warnings, []);
});

test('glyphs that are cut still warn', () => {
  assert.deepEqual(inspectLayout(stage([['thai', box(660, 742), [rect(658.5, 84.5, 96, 353)], 'thai']])).warnings, ['text-clipped:thai']);
  const lines = [rect(898.5, 84.5, 96, 358), rect(980.6, 84.5, 96, 358), rect(1062.7, 84.5, 96, 358)];
  assert.deepEqual(inspectLayout(stage([['real', box(900, 982, 96, 396), lines, 'cjk']])).warnings, ['text-clipped:real']);
  assert.deepEqual(inspectLayout(stage([['wide', box(900, 982, 96, 396), [rect(898.5, 84.5, 96, 520)], 'cjk']])).warnings, ['text-clipped:wide']);
  assert.deepEqual(inspectLayout(stage([['off', box(1340, 1422), [rect(1338.5, 84.5)], 'cjk']])).warnings, ['text-outside-page:off']);
});

test('only plain text blocks use glyph ink; other blocks and missing canvas keep the content-area check', () => {
  // A concept card nests other fonts: its content area is measured as before.
  assert.deepEqual(inspectLayout(stage([['concept', box(84, 304), [rect(82.5, 84.5)], 'cjk', 'sc-concept']])).warnings, ['text-clipped:concept']);
  assert.deepEqual(inspectLayout(stage([['headline', box(84, 304), [rect(82.5, 84.5)], 'cjk']], { canvas: false })).warnings, ['text-clipped:headline']);
});
