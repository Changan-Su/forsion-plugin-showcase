const clips = /^(auto|scroll|hidden|clip|overlay)$/u;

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
      const text = [...range.getClientRects()];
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