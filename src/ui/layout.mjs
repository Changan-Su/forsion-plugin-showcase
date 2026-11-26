const clips = /^(auto|scroll|hidden|clip|overlay)$/u;

// A Range rect is the font's content area (ascent + descent). With the stage's tight line-height (1.14) that is taller
// than the line box, so it pokes a pixel or two past a text block while no glyph is cut (11-26: every CJK and Latin
// headline warned text-clipped and the director re-rendered three times to clear it). Compare the glyph ink instead:
// canvas measureText says how far the glyphs reach above and below the baseline (actualBoundingBox*) and where the
// content area ends (fontBoundingBox*). Stacked marks (Thai) reach past the content area and still warn when cut.
// The metrics are for the whole text, so every line gets the tallest glyph's reach: never a missed clip, at worst a
// warning a line could have avoided. scale = drawn size / layout size of the block.
export function inkRect(rect, metrics, scale = 1) {
  const m = metrics ?? {};
  if (![m.fontBoundingBoxAscent, m.fontBoundingBoxDescent, m.actualBoundingBoxAscent, m.actualBoundingBoxDescent].every(Number.isFinite)) return rect;
  return { left: rect.left, right: rect.right, top: rect.top + (m.fontBoundingBoxAscent - m.actualBoundingBoxAscent) * scale,
    bottom: rect.bottom - (m.fontBoundingBoxDescent - m.actualBoundingBoxDescent) * scale };
}

function textMetrics(doc, block) {
  try {
    const g = doc.createElement('canvas').getContext('2d');
    const css = doc.defaultView.getComputedStyle(block);
    g.font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    return g.measureText(block.textContent);
  } catch { return null; } // no canvas: fall back to the content area, as before
}

export function inspectLayout(stage) {
  const frame = stage.element.getBoundingClientRect();
  const doc = stage.element.ownerDocument;
  const blocks = [...stage.element.children].filter(el => !el.classList.contains('sc-background'));
  const warnings = [], cropped = [];
  const outside = (inner, outer) => inner.left < outer.left - 1 || inner.top < outer.top - 1 ||
    inner.right > outer.right + 1 || inner.bottom > outer.bottom + 1;
  for (const [i, block] of blocks.entries()) {
    const id = block.dataset.block;
    const box = block.getBoundingClientRect();
    if (block.classList.contains('sc-native')) {
      // Measure the clipping containers too, not just the frame: editors and
      // tables can hide their overflow inside a nested scrollport.
      for (const el of [block, ...block.querySelectorAll('*')]) {
        if (!el.clientWidth || !el.clientHeight) continue;
        const css = doc.defaultView.getComputedStyle(el);
        if ((clips.test(css.overflowX) && el.scrollWidth > el.clientWidth + 1) ||
            (clips.test(css.overflowY) && el.scrollHeight > el.clientHeight + 1)) {
          cropped.push(id);
          break;
        }
      }
    } else {
      // Range measures text past its container's clip (including scaled panels).
      const range = doc.createRange();
      range.selectNodeContents(block);
      // Only plain text blocks: a composite block (concept card) nests other fonts and line heights.
      const metrics = block.classList.contains('sc-text') ? textMetrics(doc, block) : null;
      const scale = block.offsetHeight ? box.height / block.offsetHeight : 1; // the stage may be drawn scaled
      const text = [...range.getClientRects()].map(rect => inkRect(rect, metrics, scale));
      if (text.some(rect => outside(rect, frame))) warnings.push(`text-outside-page:${id}`);
      else if (text.some(rect => outside(rect, box))) warnings.push(`text-clipped:${id}`);
    }
    for (const other of blocks.slice(0, i)) {
      const rect = other.getBoundingClientRect();
      if (Math.min(rect.right, box.right) - Math.max(rect.left, box.left) > 1 &&
          Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top) > 1) {
        warnings.push(`overlap:${other.dataset.block}:${id}`);
      }
    }
  }
  return { cropped, warnings };
}