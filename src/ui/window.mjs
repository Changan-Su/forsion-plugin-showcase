import { FORMATS, pngSize, SHOT_WINDOW, shotHold, shotShown, STAGE_CODES } from '../shared/deck.mjs';
import { issueText, PRESENT_COMMAND, readReport, toBase64 } from './present.mjs';
import { pageClock } from './clock.mjs';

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
// clock (clock.mjs) times step holds and bounded waits; the page's own timers stall while the window is hidden.
export function createWindows(ctx, clock = pageClock) {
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
  return { get, serial, clock };
}

export async function prepareWindows(windows, page, theme, locale, cache, options) {
  const shots = new Map();
  for (const b of page.blocks) if (b.kind === 'window') shots.set(b.id, await windows.get(b, theme ?? page.theme, locale ?? page.locale, cache, options));
  return shots;
}

function pageError(report) {
  const issue = report?.issues?.[0];
  const texts = (report?.issues ?? []).map(issueText);
  const more = report?.more ? [` (+${report.more})`, `（另有 ${report.more} 条）`] : ['', ''];
  const en = texts.length ? texts.map(t => t.en).join('; ') + more[0] : report?.error || 'The stage could not draw this page.';
  const zh = texts.length ? texts.map(t => t.zh).join('；') + more[1] : report?.error || '舞台没能画出这一页。';
  return Object.assign(new Error(en), { en, zh, ...(issue?.code === 'error' && issue.id ? { code: 'error', blockId: issue.id } : {}) });
}

// Draws a page inside a demo stage that includes Showcase itself (present.mjs) and captures it at 2×.
// Nothing is drawn in the user's window, so it works while that window is minimized or covered.
export async function presentPage(ctx, windows, { deck, page, theme, locale, shots }, signal) {
  if (!canStage(ctx)) throw Object.assign(new Error('This export requires a newer Forsion with the demo stage.'), { zh: '导出需要带演示舞台的新版 Forsion。', en: 'This export requires a newer Forsion with the demo stage.' });
  const [width, height] = FORMATS[page.format];
  return windows.serial(async () => {
    let stage, failure, result;
    try {
      check(signal);
      stage = await ctx.stage.open({ includeSelf: true, engine: 'none', theme, locale, window: [width, height, 2] });
      check(signal);
      let report;
      try {
        await stage.command(PRESENT_COMMAND, { deck, pageId: page.id, theme, locale, shots: Object.fromEntries([...shots].map(([id, bytes]) => [id, toBase64(bytes)])) });
      } catch (error) { report = readReport(error); if (!report) throw error; }
      if (!report?.ok) throw pageError(report);
      check(signal);
      const image = await stage.capture({ selector: '.sc-present > .sc-stage' });
      if (image.width !== width * 2 || image.height !== height * 2 || !image.bytes?.length) throw new Error(`The stage returned a ${image.width} × ${image.height} image instead of ${width * 2} × ${height * 2}.`);
      const warnings = [...(report.warnings ?? []), ...(report.more ? [`more-layout-warnings:${report.more}`] : [])];
      result = { bytes: image.bytes, width: image.width, height: image.height, warnings };
    } catch (error) { failure = error; }
    finally { if (stage) await closeQuietly(stage, undefined, windows.clock); }
    if (failure) {
      if (failure.en) throw failure;
      const code = STAGE_CODES.includes(failure.code) ? failure.code : 'error';
      const detail = String(failure.message ?? failure).slice(0, 1000);
      throw Object.assign(new Error(detail), { zh: `舞台出图失败（${code}）：${detail}`, en: `The stage could not export this page (${code}): ${detail}` });
    }
    return result;
  });
}

// A stage call that ends with the job: the host's own limits are longer (a recording may take 90 s to stop), and a
// worker still waiting on a job that already timed out takes no other job (11-28 dev run: a recording overran its
// deadline and the next call failed). The stage itself is closed in each finally below.
export const within = (promise, signal) => !signal ? promise : new Promise((resolve, reject) => {
  if (signal.aborted) { Promise.resolve(promise).catch(() => {}); reject(signal.reason); return; } // the call already started
  const stop = () => reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
});
// Closing is best effort and bounded: the host stops an idle stage itself, and opens the next one only after stopping
// the previous one.
const CLOSE_MS = 10_000;
export const closeQuietly = (stage, ms = CLOSE_MS, clock = pageClock) => race(Promise.resolve().then(() => stage.close()).catch(() => {}), ms, clock);
// Settles with `work` or after ms, whichever is first; the bound's timer is cleared either way.
const race = (work, ms, clock) => {
  const bound = new AbortController();
  return Promise.race([work, clock.sleep(ms, bound.signal).catch(() => {})]).finally(() => bound.abort());
};
const openFor = (ctx, page, theme, locale) => {
  const { fixture, plugins, engine = 'none', clock } = page.stage;
  const [width, height] = page.window ?? SHOT_WINDOW;
  return ctx.stage.open({ fixture: `fixtures/${fixture}`, plugins, engine, ...(clock ? { clock } : {}), theme, locale, window: [width, height, 2] });
};
// Opening ends with the job too (the host may queue it behind a close that hangs); a stage that opens after that is
// closed right away.
const openWithin = (ctx, page, theme, locale, signal, clock) => {
  const opening = openFor(ctx, page, theme, locale);
  return within(opening, signal).catch((error) => {
    if (signal?.aborted) opening.then((late) => closeQuietly(late, undefined, clock), () => {});
    throw error;
  });
};
async function act(stage, step, n, signal, clock) {
  try {
    if (step.action === 'wait') { await clock.sleep(step.ms, signal); return { did: `waited ${step.ms} ms`, target: '' }; }
    return await within(actions[step.action](stage, step), signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Object.assign(new Error(`Step ${n} (${step.action}) failed: ${String(error?.message ?? error).slice(0, 600)}`), { stageCode: error?.code });
  }
}
function stageFailure(failure, what) {
  if (failure?.en) return failure;
  const code = STAGE_CODES.includes(failure?.code ?? failure?.stageCode) ? (failure.code ?? failure.stageCode) : failure?.name === 'TimeoutError' ? 'timeout' : 'error';
  const detail = String(failure?.message ?? failure).slice(0, 1000);
  return Object.assign(new Error(detail), { zh: `舞台${what}失败（${code}）：${detail}`, en: `The stage could not ${what === '录像' ? 'record this shot' : 'run these steps'} (${code}): ${detail}` });
}

// Records a shot page: setup steps first, then the recorded steps with their holds. Nothing touches the user's window.
export async function recordShot(ctx, windows, page, theme, locale, signal) {
  if (!canStage(ctx)) throw stageFailure(new Error('This Forsion has no demo stage.'), '录像');
  const clock = windows.clock ?? pageClock;
  return windows.serial(async () => {
    let stage, rec, failure, result, stopping = false;
    try {
      signal?.throwIfAborted(); // the job may have ended while waiting for the stage lock
      stage = await openWithin(ctx, page, theme, locale, signal, clock);
      signal?.throwIfAborted();
      for (const [i, step] of (page.setup ?? []).entries()) { signal?.throwIfAborted(); await act(stage, step, `setup ${i + 1}`, signal, clock); }
      rec = await within(stage.record({ fps: 30, cursor: page.cursor ?? true, format: 'mp4' }), signal);
      // Hosts that can pause a recording (2026-11-26+) show each step for its hold and cut the rest of the stage's
      // settle time (about 1.5 s per action), so the clip moves at the pace of the What's new clips. Older hosts record
      // everything: the hold then lingers after the settle, and a cut step is recorded like any other.
      const canCut = typeof rec.pause === 'function' && typeof rec.resume === 'function';
      for (const [i, step] of page.steps.entries()) {
        signal?.throwIfAborted();
        if (!canCut || step.action === 'wait') {
          await act(stage, step, i + 1, signal, clock);
          await clock.sleep(shotHold(step), signal);
          continue;
        }
        if (step.cut === true) {
          await within(rec.pause(), signal);
          await act(stage, step, i + 1, signal, clock);
          await within(rec.resume(), signal);
          await clock.sleep(shotHold(step), signal);
          continue;
        }
        let acted = false;
        const acting = act(stage, step, i + 1, signal, clock);
        acting.then(() => { acted = true; }, () => { acted = true; });
        await clock.sleep(shotShown(step), signal);
        if (acted) { await acting; continue; }
        await within(rec.pause(), signal);
        await acting; // a failure leaves the recording paused; the finally below stops it
        await within(rec.resume(), signal);
      }
      await clock.sleep(1200, signal);
      stopping = true; // a stop that outlives the job is not asked twice: closing the stage ends the recording
      const video = await within(rec.stop(), signal); rec = null;
      if (!video?.bytes?.length) throw new Error('The stage returned an empty recording.');
      // Saved as .mp4: a host that can only encode WebM falls back to it, so refuse rather than mislabel the file.
      if (!/^video\/mp4\b/u.test(video.mime ?? '')) throw new Error(`This Forsion recorded ${video.mime || 'an unknown format'}, not MP4.`);
      // The host stops a recording at 120 s and still returns it; a clip that long lost its end.
      if (video.durationMs >= 119_000) throw new Error('The recording reached the 120-second limit and lost its end. Split the shot.');
      result = video;
    } catch (error) { failure = error; }
    finally {
      // Bounded: a stalled stop must not keep the stage (and the stage lock) for the host's 90-second timeout.
      if (rec && !(stopping && signal?.aborted)) try { await race(rec.stop(), 5000, clock); } catch { /* closing the stage ends it too */ }
      if (stage) await closeQuietly(stage, undefined, clock);
    }
    if (failure) throw stageFailure(failure, '录像');
    return result;
  });
}

// Shrinks a stage capture (2x, or 1x on a 1x display) to the try_steps preview size the engine reserved (tryShotSize).
export async function previewPng(image, [width, height], env = globalThis) {
  const size = pngSize(image.bytes);
  if (size.width === width && size.height === height) return { bytes: image.bytes, width, height };
  const bitmap = await env.createImageBitmap(new Blob([image.bytes], { type: 'image/png' }));
  try {
    const canvas = new env.OffscreenCanvas(width, height);
    const g = canvas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return { bytes: new Uint8Array(await blob.arrayBuffer()), width, height };
  } finally { bitmap.close?.(); }
}

// Runs steps without recording and reports what each did, the final outline and a screenshot (showcase_try_steps).
export async function trySteps(ctx, windows, page, theme, locale, signal, previewSize) {
  if (!canStage(ctx)) throw stageFailure(new Error('This Forsion has no demo stage.'), '试走');
  const clock = windows.clock ?? pageClock;
  return windows.serial(async () => {
    const steps = [];
    let stage, error, outline = '', image;
    try {
      signal?.throwIfAborted(); // the job may have ended while waiting for the stage lock
      stage = await openWithin(ctx, page, theme, locale, signal, clock);
      signal?.throwIfAborted();
      const all = [...(page.setup ?? []).map((s, i) => [s, `setup ${i + 1}`]), ...page.steps.map((s, i) => [s, i + 1])];
      for (const [k, [step, n]] of all.entries()) {
        signal?.throwIfAborted();
        try {
          const done = await act(stage, step, n, signal, clock);
          steps.push({ step: k + 1, did: String(done?.did ?? '').slice(0, 500), target: String(done?.target ?? '').slice(0, 500) });
        } catch (e) { if (signal?.aborted) throw e; error = e.message; steps.push({ step: k + 1, error: String(e.message).slice(0, 2000) }); break; }
      }
      outline = String((await within(stage.read(), signal)).outline ?? '').slice(0, 12_000);
      if (!error) { const raw = await within(stage.capture(), signal); image = previewSize ? await previewPng(raw, previewSize) : raw; }
    } catch (e) { if (signal?.aborted) throw e; error ??= stageFailure(e, '试走').en; }
    finally { if (stage) await closeQuietly(stage, undefined, clock); }
    return { ok: !error, steps, outline, image, error };
  });
}
