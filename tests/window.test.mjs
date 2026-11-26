import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { tryShotSize, validateDeck } from '../src/shared/deck.mjs';
import { createWindows, prepareWindows, previewPng, shootWindow, stageWindow, trySteps, windowKey } from '../src/ui/window.mjs';
import { windowCache } from '../src/ui/workspace.mjs';

const block = { id: 'calendar', kind: 'window', box: [704, 216, 1152, 768], stage: {
  fixture: 'workspace', plugins: ['forsion-calendar'], engine: 'scripted', clock: '2026-11-20T10:00',
}, steps: [{ action: 'space', id: 'Calendar' }] };
const page = { id: 'p', format: '16:9', theme: 'light', locale: 'en', blocks: [block] };
const validate = b => validateDeck({ version: 1, id: 'example', title: 'Example', data: {}, pages: [{ ...page, blocks: [b] }] });
const minimalPng = (w, h) => {
  const bytes = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  bytes.writeUInt32BE(w, 16);
  bytes.writeUInt32BE(h, 20);
  return bytes;
};
const stub = () => {
  const calls = [], cached = new Map();
  const cache = { read: key => cached.get(key) ?? null, write: (key, bytes) => { cached.set(key, bytes); } };
  const ctx = { stage: { open: async options => {
    calls.push(['open', options]);
    return {
      space: id => calls.push(['space', id]),
      capture: selector => { calls.push(['capture', selector]); return { bytes: minimalPng(options.window[0] * 2, options.window[1] * 2) }; },
      close: () => calls.push(['close']),
    };
  } } };
  return { calls, cached, cache, ctx, windows: createWindows(ctx) };
};

test('window validates only package fixture IDs, a local clock and the six bounded operations', () => {
  validate({ ...block, capture: { selector: 'main' }, steps: [ ...block.steps,
    { action: 'command', id: 'a:b' }, { action: 'click', target: 'css:#one' }, { action: 'type', text: '', append: false },
    { action: 'press', key: 'Mod+P' }, { action: 'scroll', dy: -80 },
  ] });
  for (const change of [
    { stage: { ...block.stage, fixture: '../workspace' } }, { stage: { ...block.stage, fixture: 'fixtures/workspace' } },
    { stage: { ...block.stage, plugins: ['https://example.org'] } }, { stage: { ...block.stage, plugins: ['calendar', 'calendar'] } },
    { stage: { ...block.stage, engine: 'none' } }, { stage: { ...block.stage, clock: '2026-02-30T10:00' } },
    { stage: { ...block.stage, clock: '2026-11-20T10:00Z' } }, { stage: { ...block.stage, includeSelf: true } },
    { steps: Array.from({ length: 21 }, () => block.steps[0]) }, { steps: [{ action: 'record' }] },
    { steps: [{ action: 'command', id: 'x', args: { path: '/tmp' } }] }, { steps: [{ action: 'click', target: '' }] },
    { steps: [{ action: 'type', text: 'x', append: 1 }] }, { steps: [{ action: 'scroll', dy: 5.5 }] },
    { capture: { rect: [0, 0, 10, 10] } }, { capture: { selector: '', rect: [] } },
  ]) assert.throws(() => validate({ ...block, ...change }), /calendar/u);
});

test('full-window ratio is exact at 2×, including sizes that need to grow', () => {
  assert.deepEqual(stageWindow(block), [1152, 768, 2]);
  assert.deepEqual(stageWindow({ ...block, box: [0, 0, 128, 80] }), [768, 480, 2]);
  assert.throws(() => stageWindow({ ...block, box: [0, 0, 1, 600] }), { code: 'window-size', blockId: block.id });
});

test('preview stays passive, manual export refuses a missing shot, and fill reuses the canonical cache', async () => {
  const { calls, cached, cache, windows } = stub();
  assert.equal(await windows.get(block, 'light', 'en', cache), null);
  await assert.rejects(windows.get(block, 'light', 'en', cache, { mode: 'cached' }), { code: 'window-not-captured', blockId: block.id });
  assert.deepEqual(calls, []);
  const other = { ...block, id: 'another', capture: { selector: '.calendar' } };
  const result = await prepareWindows(windows, { ...page, blocks: [block, other] }, undefined, undefined, cache, { mode: 'fill' });
  assert.equal(result.size, 2);
  assert.deepEqual(calls.map(([op]) => op), ['open', 'space', 'capture', 'close', 'open', 'space', 'capture', 'close']);
  assert.deepEqual(calls[0][1], { fixture: 'fixtures/workspace', plugins: ['forsion-calendar'], engine: 'scripted', clock: block.stage.clock, theme: 'light', locale: 'en', window: [1152, 768, 2] });
  assert.deepEqual(calls[6][1], { selector: '.calendar' });
  const reordered = { ...block, stage: { clock: block.stage.clock, plugins: block.stage.plugins, engine: 'scripted', fixture: 'workspace' } };
  assert.equal(await windowKey(reordered, 'light', 'en'), [...cached.keys()][0]);
  assert.equal(await windows.get(reordered, 'light', 'en', cache, { mode: 'fill' }), result.get(block.id));
  assert.equal(await windows.get(block, 'dark', 'en', cache), null);
  assert.equal(await windows.get(block, 'light', 'zh', cache), null);
  assert.equal(await windows.get({ ...block, label: 'Changed' }, 'light', 'en', cache), null);
  assert.equal(calls.length, 8);
  await windows.get(block, 'light', 'en', cache, { mode: 'retake' });
  assert.equal(calls.length, 12);
});

test('parallel callers serialize and reuse the shot produced by the first caller', async () => {
  const { calls, cache, windows } = stub();
  const fill = () => windows.get(block, 'light', 'en', cache, { mode: 'fill' });
  const [a, b] = await Promise.all([fill(), fill()]);
  assert.equal(a, b);
  assert.deepEqual(calls.map(([op]) => op), ['open', 'space', 'capture', 'close']);
});

test('old host and real stage codes remain block errors; failure closes once and does not cache', async () => {
  await assert.rejects(shootWindow({}, block, 'light', 'en'), { code: 'unsupported', blockId: block.id });
  for (const code of ['denied', 'busy', 'timeout', 'plugin-missing', 'fixture-invalid']) {
    const { ctx, cached, cache, windows } = stub();
    ctx.stage.open = async () => { throw Object.assign(new Error('From host'), { code }); };
    await assert.rejects(windows.get(block, 'light', 'en', cache, { mode: 'fill' }), { code, blockId: block.id });
    assert.equal(cached.size, 0);
  }
  const { ctx, cached, cache, windows } = stub();
  let closes = 0;
  ctx.stage.open = async () => ({ space: async () => {}, capture: async () => ({ bytes: minimalPng(12, 34) }), close: () => { closes++; } });
  await assert.rejects(windows.get(block, 'light', 'en', cache, { mode: 'fill' }), { code: 'error', blockId: block.id });
  assert.equal(closes, 1);
  assert.equal(cached.size, 0);
  ctx.stage.open = async () => ({ space: () => { throw Object.assign(new Error('Action timed out'), { code: 'timeout' }); }, close: () => { closes++; } });
  await assert.rejects(windows.get(block, 'light', 'en', cache, { mode: 'fill' }), { code: 'timeout', blockId: block.id });
  assert.equal(closes, 2);
});

test('an open resolving after abort is closed and does not start replay', async () => {
  const stop = new AbortController(), calls = [];
  const ctx = { stage: { async open() {
    stop.abort();
    return { space: () => calls.push('space'), close: () => calls.push('close') };
  } } };
  await assert.rejects(shootWindow(ctx, block, 'light', 'en', stop.signal));
  assert.deepEqual(calls, ['close']);
});

test('the disk cache stays in the active work folder and rejects stale workspace access', async () => {
  let root = 'test-vault';
  const paths = [];
  const ctx = { app: { vaultRoot: () => root, workFolder: () => 'Plugins/showcase',
    readBytes: async path => { paths.push(path); return null; }, writeBytes: async path => { paths.push(path); } } };
  const cache = windowCache(ctx, { root, workFolder: 'Plugins/showcase', workPath: null });
  const key = await windowKey(block, 'light', 'en');
  assert.equal(await cache.read(key), null);
  await cache.write(key, minimalPng(2304, 1536));
  assert.deepEqual(paths, Array(2).fill(`Plugins/showcase/.window-cache/${key}.png`));
  root = 'other';
  await assert.rejects(cache.write(key, new Uint8Array()), /workspace changed/iu);
  assert.equal(paths.length, 2);
});

test('bundled fixture supplies invented classic calendar rows and scripted chat', async () => {
  const load = async name => JSON.parse(await readFile(new URL(`../fixtures/workspace/${name}`, import.meta.url), 'utf8'));
  const calendar = await load('human/CALENDAR.db');
  assert.equal(calendar.version, 2);
  assert.equal(calendar.source, undefined);
  assert.deepEqual(calendar.columns.map(c => [c.id, c.type]), [['name', 'text'], ['date', 'calendarDate']]);
  assert.equal(calendar.rows.find(r => r.cells.name === 'Launch review').cells.date, '2026-11-20T14:00/2026-11-20T15:00');
  assert((await load('engine.json')).runs[0].events.some(event => event.type === 'token'));
});

// 11-26 Codex review: the host relays a command's error in at most 300 characters, so the stage copy's report must fit.
test('present reports fit the 300-character relay and still parse', async () => {
  const { fitReport, issueText, readReport, REPORT } = await import('../src/ui/present.mjs');
  const id = (n) => `block-${String(n).padStart(2, '0')}-${'x'.repeat(52)}`;
  const ok = fitReport({ ok: true, width: 1920, height: 1080, warnings: [`overlap:${id(1)}:${id(2)}`, `overlap:${id(3)}:${id(4)}`, `text-clipped:${id(5)}`] });
  const relayed = `stage command failed: ${REPORT}${JSON.stringify(ok)}`.slice(0, 300);
  const back = readReport(new Error(relayed));
  assert.equal(back.ok, true);
  assert.equal(back.width, 1920);
  assert.equal(back.warnings.length + back.more, 3);
  const bad = fitReport({ ok: false, issues: [1, 2, 3, 4].map((n) => ({ id: id(n), code: 'cropped' })) });
  const failed = readReport(new Error(`${REPORT}${JSON.stringify(bad)}`.slice(0, 300)));
  assert.equal(failed.ok, false);
  assert.equal(failed.issues[0].code, 'cropped');
  assert.equal(failed.issues.length + failed.more, 4);
  assert.match(issueText(failed.issues[0]).en, /clipped/u);
  assert.deepEqual(readReport(new Error(`${REPORT}{"ok":true,"wid`)), { ok: false, error: 'The stage report was cut off.' });
});

test('a demo stage is recognised by its stage info, not by any sandbox', async () => {
  const { insideStage } = await import('../src/ui/present.mjs');
  const saved = globalThis.tangu;
  try {
    globalThis.tangu = { sandbox: { self: { pluginId: 'showcase' } } };
    assert.equal(insideStage({}), false, 'the plugin development sandbox runs Showcase as usual');
    globalThis.tangu = { sandbox: { self: { pluginId: 'showcase', stage: { window: { width: 1440, height: 900, scale: 2 } } } } };
    assert.equal(insideStage({}), true);
    assert.equal(insideStage({ stage: { open() {} } }), false);
  } finally { globalThis.tangu = saved; }
});

test('a wait step takes neither hold nor cut; trimmed clicks show at least 800 ms', async () => {
  const { shotShown } = await import('../src/shared/deck.mjs');
  const shot = (steps) => validateDeck({ version: 1, id: 'w', title: 'w', data: {}, pages: [{ id: 'p', kind: 'shot', theme: 'light', locale: 'en', stage: { fixture: 'workspace', plugins: [] }, steps }] });
  assert.throws(() => shot([{ action: 'wait', ms: 500, cut: true }]));
  assert.throws(() => shot([{ action: 'wait', ms: 500, hold: 100 }]));
  assert.ok(shot([{ action: 'wait', ms: 500 }]));
  assert.equal(shotShown({ action: 'click', target: 'x', hold: 100 }), 800);
  assert.equal(shotShown({ action: 'press', key: 'Enter', hold: 0 }), 300);
  assert.equal(shotShown({ action: 'press', key: 'Enter' }), 900);
});

test('try previews: at most 1280 px wide at 1x, and a capture already that size is kept as is', async () => {
  assert.deepEqual(tryShotSize(), [1280, 800]);
  assert.deepEqual(tryShotSize([1696, 700]), [1280, 528]);
  assert.deepEqual(tryShotSize([800, 600]), [800, 600]);
  const same = minimalPng(800, 600);
  assert.deepEqual(await previewPng({ bytes: same }, [800, 600], {}), { bytes: same, width: 800, height: 600 });
  const drawn = [];
  let closed = false;
  const env = {
    createImageBitmap: async (blob) => { drawn.push(['decode', blob.type, blob.size]); return { close: () => { closed = true; } }; },
    OffscreenCanvas: class {
      constructor(w, h) { drawn.push(['canvas', w, h]); }
      getContext() { return { set imageSmoothingQuality(v) { drawn.push(['quality', v]); }, drawImage: (_b, x, y, w, h) => drawn.push(['draw', x, y, w, h]) }; }
      async convertToBlob(o) { drawn.push(['encode', o.type]); return new Blob([minimalPng(1280, 528)]); }
    },
  };
  const big = minimalPng(3392, 1400);
  const out = await previewPng({ bytes: big }, tryShotSize([1696, 700]), env);
  assert.deepEqual([out.width, out.height], [1280, 528]);
  assert.deepEqual(drawn, [['decode', 'image/png', big.length], ['canvas', 1280, 528], ['quality', 'high'], ['draw', 0, 0, 1280, 528], ['encode', 'image/png']]);
  assert.equal(closed, true);
});

test('try steps shrink the capture only when the engine reserved a preview size', async () => {
  const trial = validateDeck({ version: 1, id: 'try', title: 'try', data: {}, pages: [{ id: 'try', kind: 'shot', theme: 'light', locale: 'en',
    stage: { fixture: 'workspace', plugins: [] }, setup: [], steps: [{ action: 'space', id: 'calendar' }], window: [800, 500] }] }).pages[0];
  const ctx = { stage: { open: async (options) => ({
    space: () => {}, read: async () => ({ outline: '[e1] main' }), close: () => {},
    capture: async () => ({ bytes: minimalPng(options.window[0] * 2, options.window[1] * 2) }),
  }) } };
  // An older engine sends no preview size and verifies the 2x capture as it is.
  const old = await trySteps(ctx, createWindows(ctx), trial, 'light', 'en');
  assert.equal(old.ok, true, old.error);
  assert.deepEqual([old.image.bytes.readUInt32BE(16), old.image.bytes.readUInt32BE(20)], [1600, 1000]);
  // With a preview size it already matches: the 1x capture at that size is passed through without decoding.
  const ctx1x = { stage: { open: async (options) => ({
    space: () => {}, read: async () => ({ outline: '' }), close: () => {},
    capture: async () => ({ bytes: minimalPng(options.window[0], options.window[1]) }),
  }) } };
  const fresh = await trySteps(ctx1x, createWindows(ctx1x), trial, 'light', 'en', undefined, [800, 500]);
  assert.deepEqual([fresh.image.width, fresh.image.height], [800, 500]);
});

test('a result card still decodes with the longest escaped absolute path', async () => {
  const { armor } = await import('../tangu-plugins/showcase-engine/src/index.mjs');
  const { decodeResult, decodeVideoResult } = await import('../src/ui/workspace.mjs');
  // Worst case: a 4096-character vault root and a 1024-character work folder made of backticks, which the engine
  // escapes as ` (six characters each), in both `path` and `file`.
  const folder = '`'.repeat(1024), root = `/${'`'.repeat(4095)}`;
  const path = `${folder}/exports/deck-page-${'a'.repeat(32)}.png`;
  const png = { ok: true, path, file: `${root}/${path}`, width: 3840, height: 2160, bytes: 4096, warnings: [], workspaceKey: 'a'.repeat(24) };
  assert.ok(armor(png).length > 32_768);
  assert.equal(decodeResult(armor(png))?.file, png.file);
  const mp4 = { ...png, path: path.replace(/png$/u, 'mp4'), file: `${root}/${path.replace(/png$/u, 'mp4')}`, width: 2880, height: 1800, durationMs: 9000, format: 'mp4' };
  assert.equal(decodeVideoResult(armor(mp4))?.file, mp4.file);
});
