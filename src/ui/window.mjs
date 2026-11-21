import { pngSize, STAGE_CODES } from '../shared/deck.mjs';

const maxBytes = 64 * 1024 * 1024;
const canStage = ctx => typeof ctx.stage?.open === 'function';
export { canStage };

function blockError(block, code, zh, en) {
  return Object.assign(new Error(`Block ${block.id}: ${en}`), {
    code, blockId: block.id, en: `Block ${block.id}: ${en}`, zh: `块 ${block.id}：${zh}`,
  });
}
const upgrade = b => blockError(b, 'unsupported', '需要新版 Forsion。', 'This window block requires a newer Forsion.');

export function stageWindow(block) {
  const [, , bw, bh] = block.box;
  // Prefer the block's own visual scale (including responsive layout) where it fits.
  let best;
  for (let height = 480; height <= 2400; height++) {
    const exact = bw * height / bh, width = Math.round(exact);
    if (width >= 640 && width <= 3840 && Math.abs(exact - width) < 1e-9 && (!best || Math.abs(height - bh) < Math.abs(best[1] - bh))) best = [width, height, 2];
  }
  if (best) return best;
  throw blockError(block, 'window-size', '比例无法容纳在 640–3840 × 480–2400 的舞台内。请调整块尺寸。',
    'No exact window fits this aspect ratio within 640–3840 × 480–2400 CSS pixels. Adjust the block size.');
}

const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
};
export async function windowKey(block, theme, locale) {
  const { stage, ...rest } = block;
  const text = JSON.stringify(canonical([1, { ...rest, stage: { engine: 'none', ...stage } }, theme, locale]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), b => b.toString(16).padStart(2, '0')).join('');
}

function validPng(bytes, block, dimensions = stageWindow(block)) {
  if (!bytes || bytes.byteLength > maxBytes) return false;
  try {
    const { width, height } = pngSize(bytes);
    return block.capture ? (width <= dimensions[0] * 2 && height <= dimensions[1] * 2)
      : (width === dimensions[0] * 2 && height === dimensions[1] * 2);
  } catch { return false; }
}

const actions = {
  space: (s, a) => s.space(a.id),
  command: (s, a) => s.command(a.id),
  click: (s, a) => s.click(a.target),
  type: (s, a) => s.type(a.text, { target: a.target, append: a.append }),
  press: (s, a) => s.press(a.key),
  scroll: (s, a) => s.scroll(a.target, a.dy),
};

const check = signal => signal?.throwIfAborted();
export async function shootWindow(ctx, block, theme, locale, signal) {
  if (!canStage(ctx)) throw upgrade(block);
  const window = stageWindow(block);
  let stage, phase = 'open', result, failure;
  try {
    check(signal);
    const { fixture, plugins, engine = 'none', clock } = block.stage;
    stage = await ctx.stage.open({ fixture: `fixtures/${fixture}`, plugins, engine, ...(clock ? { clock } : {}), theme, locale, window });
    for (const [i, step] of block.steps.entries()) {
      check(signal);
      phase = `step ${i + 1} (${step.action})`;
      await actions[step.action](stage, step);
    }
    check(signal);
    phase = 'capture';
    result = (await stage.capture(block.capture)).bytes;
    if (!validPng(result, block, window)) throw new Error('The stage did not return a PNG of the expected size.');
    check(signal);
  } catch (error) { failure = error; }
  finally {
    if (stage) try { await stage.close(); } catch (error) { if (!failure) { failure = error; phase = 'close'; } }
  }
  if (failure) {
    const code = STAGE_CODES.includes(failure.code) ? failure.code : failure.name === 'TimeoutError' ? 'timeout' : 'error';
    const detail = String(failure.message ?? failure).slice(0, 1000);
    if (code === 'unsupported') throw upgrade(block);
    throw blockError(block, code, `舞台 ${phase} 失败（${code}）：${detail}`, `Stage ${phase} failed (${code}): ${detail}`);
  }
  check(signal);
  return result;
}

// Serialize explicit captures, including ones dispatched by an engine job. Web Locks
// also coordinate separate app renderers where available. Never race open with abort:
// a late open could otherwise leave a live stage with no owner to close it.
export function createWindows(ctx) {
  let tail = Promise.resolve();
  function serial(run) {
    const task = tail.then(() => navigator.locks?.request ? navigator.locks.request('showcase-stage', run) : run());
    tail = task.catch(() => {});
    return task;
  }
  async function get(block, theme, locale, cache, { mode = 'preview', signal } = {}) {
    if (!canStage(ctx)) throw upgrade(block);
    stageWindow(block);
    const key = await windowKey(block, theme, locale);
    const read = async () => {
      check(signal);
      const bytes = await cache.read(key);
      check(signal);
      return validPng(bytes, block) ? bytes : null;
    };
    if (mode !== 'retake') {
      const bytes = await read();
      if (bytes || mode === 'preview') return bytes;
      if (mode === 'cached') throw blockError(block, 'window-not-captured', '请先点这一块的「拍一张」，再导出。', 'Click “Take a shot” on this block before exporting.');
    }
    return serial(async () => {
      if (mode !== 'retake') { const bytes = await read(); if (bytes) return bytes; }
      const bytes = await shootWindow(ctx, block, theme, locale, signal);
      try { await cache.write(key, bytes); } catch (error) {
        throw blockError(block, 'error', `截图缓存写入失败：${error.message}`, `Could not save the screenshot cache: ${error.message}`);
      }
      return bytes;
    });
  }
  return { get };
}

export async function prepareWindows(windows, page, theme, locale, cache, options) {
  const shots = new Map();
  for (const b of page.blocks) if (b.kind === 'window') shots.set(b.id, await windows.get(b, theme ?? page.theme, locale ?? page.locale, cache, options));
  return shots;
}
