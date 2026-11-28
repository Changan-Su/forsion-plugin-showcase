import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { shotShown, tryShotSize, validateDeck } from '../src/shared/deck.mjs';
import { closeQuietly, createWindows, prepareWindows, previewPng, recordShot, shootWindow, stageWindow, trySteps, windowKey } from '../src/ui/window.mjs';
import { heartbeat } from '../src/ui/heartbeat.mjs';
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

// An in-memory ctx.storage with the host's contract: missing → null / [], write replaces, list = direct children.
function memoryStorage() {
  const files = new Map(), writes = [];
  let clock = 1;
  const kids = (folder) => {
    const prefix = folder ? `${folder}/` : '', seen = new Map();
    for (const [p, v] of files) if (p.startsWith(prefix)) {
      const [name, ...rest] = p.slice(prefix.length).split('/');
      seen.set(name, rest.length ? { name, path: prefix + name, kind: 'folder', size: 0, mtime: 0 } : { name, path: p, kind: 'file', size: v.bytes.byteLength, mtime: v.mtime });
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  };
  const bytes = (data) => typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  return { files, writes,
    async readText(p) { const f = files.get(p); return f ? new TextDecoder().decode(f.bytes) : null; },
    async readBytes(p) { return files.get(p)?.bytes ?? null; },
    async write(p, data) { writes.push(p); files.set(p, { bytes: bytes(data), mtime: clock++ }); },
    async list(folder = '') { return kids(folder); },
    async stat(p) { const f = files.get(p); return f ? { kind: 'file', size: f.bytes.byteLength, mtime: f.mtime } : null; },
    async move(from, to) { if (files.has(to)) throw new Error('target exists'); files.set(to, files.get(from)); files.delete(from); },
    async remove(p) { files.delete(p); },
  };
}

test('the window cache lives under cache/ in the plugin data folder', async () => {
  const storage = memoryStorage();
  const cache = windowCache(storage);
  const key = await windowKey(block, 'light', 'en');
  assert.equal(await cache.read(key), null);
  await cache.write(key, minimalPng(2304, 1536));
  assert.deepEqual(storage.writes, [`cache/window/${key}.png`]);
  assert.equal((await cache.read(key)).byteLength, 33);
  await assert.rejects(cache.read('../escape'), /cache key/u);
  const aborted = AbortSignal.abort();
  await assert.rejects(windowCache(storage, aborted).read(key));
});

test('decks: listing, the change signature, create-only import and output paths stay in the data folder', async () => {
  const { deckSignature, exportPath, importDeck, isOutput, listDecks, loadDeck, phonePath, tryPath, writePng, writeVideo } = await import('../src/ui/workspace.mjs');
  const storage = memoryStorage();
  assert.deepEqual(await listDecks(storage), { decks: [], signature: '' });
  const deck = validate({ ...block });
  const file = (value) => ({ size: JSON.stringify(value).length, text: async () => JSON.stringify(value) });
  await importDeck(storage, file(deck));
  await assert.rejects(importDeck(storage, file(deck)), /already exists/u, 'import never replaces a deck');
  // A deck saved between the check and the publish is not replaced either: the move refuses, the temporary file goes.
  const racing = memoryStorage(), stat = racing.stat;
  racing.stat = async (p) => { const r = await stat(p); if (p === 'decks/example.showcase.json') await racing.write(p, '{"engine":"saved"}'); return r; };
  await assert.rejects(importDeck(racing, file(deck)), /already exists/u);
  assert.equal(await racing.readText('decks/example.showcase.json'), '{"engine":"saved"}');
  assert.deepEqual([...racing.files.keys()], ['decks/example.showcase.json']);
  await storage.write('decks/broken.showcase.json', '{');
  await storage.write('decks/notes.md', '# not a deck');
  const listed = await listDecks(storage);
  assert.deepEqual(listed.decks, [{ id: 'broken', invalid: true }, { id: 'example', title: 'Example', pageCount: 1 }]);
  assert.equal(listed.signature, deckSignature(await storage.list('decks')));
  await storage.write('decks/example.showcase.json', JSON.stringify(deck));
  assert.notEqual(deckSignature(await storage.list('decks')), listed.signature, 'a rewrite changes the signature');
  assert.equal((await loadDeck(storage, 'example')).id, 'example');
  assert.equal(await loadDeck(storage, '../x'), null);
  const id = 'a'.repeat(32);
  assert.equal(exportPath('example', 'p', id), `exports/example-p-${id}.png`);
  assert.equal(tryPath(id), `cache/try/${id}.png`);
  assert.equal(phonePath(id), `cache/phone/${id}.png`);
  assert.equal(isOutput(`exports/example-p-${id}.png`), true);
  assert.equal(isOutput(`Plugins/showcase/exports/example-p-${id}.png`), false);
  const png = { bytes: minimalPng(390, 520), width: 390, height: 520 };
  await writePng(storage, phonePath(id), png, { folder: 'cache/phone' });
  await assert.rejects(writePng(storage, phonePath(id), png, { folder: 'cache/phone' }), /already in use/u);
  await assert.rejects(writePng(storage, `cache/phone/${id}.png`, png), /unavailable/u, 'the folder must match the path');
  await assert.rejects(writePng(storage, exportPath('example', 'p', id), { ...png, width: 391 }), /PNG size/u);
  await assert.rejects(writeVideo(storage, exportPath('example', 'p', id, 'mp4'), new Uint8Array(10)), /Empty/u);
});

test('save to vault copies one export into the work folder once and refuses without a vault', async () => {
  const { saveToVault } = await import('../src/ui/workspace.mjs');
  const storage = memoryStorage();
  const id = 'b'.repeat(32), path = `exports/example-p-${id}.png`;
  await storage.write(path, minimalPng(2160, 2880));
  const vault = new Map();
  let root = '/vault';
  const ctx = { app: { vaultRoot: () => root, workFolder: () => 'Plugins/showcase',
    stat: async p => vault.has(p) ? { kind: 'file', size: vault.get(p).byteLength } : null,
    readBytes: async p => vault.get(p) ?? null,
    writeBytes: async (p, bytes) => { vault.set(p, bytes); } } };
  assert.equal(await saveToVault(ctx, storage, path), `Plugins/showcase/example-p-${id}.png`);
  assert.equal(await saveToVault(ctx, storage, path), `Plugins/showcase/example-p-${id}.png`, 'saving again finds the copy');
  assert.equal(vault.size, 1);
  const sameSize = new Uint8Array(minimalPng(2160, 2880)); sameSize[30] ^= 1;
  vault.set(`Plugins/showcase/example-p-${id}.png`, sameSize);
  await assert.rejects(saveToVault(ctx, storage, path), /Another file/u, 'a different file of the same size is not the copy');
  vault.set(`Plugins/showcase/example-p-${id}.png`, new Uint8Array(3));
  await assert.rejects(saveToVault(ctx, storage, path), /Another file/u);
  // A vault switch while the export is read stops the copy.
  vault.clear();
  const read = storage.readBytes;
  storage.readBytes = async (p) => { const b = await read(p); root = '/other-vault'; return b; };
  await assert.rejects(saveToVault(ctx, storage, path), /vault changed/u);
  assert.equal(vault.size, 0);
  storage.readBytes = read; root = '/vault';
  await assert.rejects(saveToVault(ctx, storage, `cache/try/${id}.png`), /vault/u, 'only exports');
  root = null;
  await assert.rejects(saveToVault(ctx, storage, path), /No local vault/u);
});

test('old decks in the vault are copied once from the work folder, never moved', async () => {
  const { importFromVault, IMPORT_ID } = await import('../src/ui/workspace.mjs');
  const calls = [];
  const storage = { importFromVault: async (opts) => { calls.push(opts); return { status: 'complete', copied: 2, skipped: [] }; } };
  const ctx = { app: { workFolder: () => 'Plugins/showcase' } };
  assert.equal((await importFromVault(ctx, storage)).copied, 2);
  assert.deepEqual(calls, [{ id: IMPORT_ID, from: 'Plugins/showcase/decks', to: 'decks' }]);
  assert.equal((await importFromVault({ app: { workFolder: () => '../x' } }, storage)).status, 'missing');
  assert.equal(calls.length, 1);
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

test('result cards decode plugin-data results and, from older chats, vault results', async () => {
  const { armor } = await import('../tangu-plugins/showcase-engine/src/index.mjs');
  const { decodeResult, decodeVideoResult } = await import('../src/ui/workspace.mjs');
  // Worst case for the size limit: a 4096-character absolute folder made of backticks, which the engine escapes as
  // ` (six characters each) in `file` and `phoneFile`.
  const root = `/${'`'.repeat(4095)}`, id = 'a'.repeat(32);
  const path = `exports/deck-page-${id}.png`;
  const png = { ok: true, store: 'plugin', path, file: `${root}/${path}`, phoneFile: `${root}/cache/phone/${id}.png`, width: 3840, height: 2160, bytes: 4096, warnings: [] };
  assert.ok(armor(png).length > 32_768);
  assert.equal(decodeResult(armor(png))?.file, png.file);
  assert.equal(decodeResult(armor({ ...png, path: `Plugins/showcase/${path}` })), null, 'a plugin result path is relative to the data folder');
  const mp4 = { ...png, path: path.replace(/png$/u, 'mp4'), file: `${root}/${path.replace(/png$/u, 'mp4')}`, width: 2880, height: 1800, durationMs: 9000, format: 'mp4' };
  assert.equal(decodeVideoResult(armor(mp4))?.file, mp4.file);
  // Before 2026-11-27 results were in the vault work folder, keyed to the workspace they were written to.
  const legacy = { ok: true, path: `Plugins/showcase/${path}`, file: `/vault/Plugins/showcase/${path}`, width: 3840, height: 2160, bytes: 4096, warnings: [], workspaceKey: 'b'.repeat(24) };
  assert.equal(decodeResult(armor(legacy))?.path, legacy.path);
  assert.equal(decodeResult(armor({ ...legacy, workspaceKey: undefined })), null);
});

// 11-28 dev run: with the screen locked, a recording overran its deadline (the page's timers stalled) and the worker
// stayed in that job after its deadline and took no other job.
const shotPage = () => validateDeck({ version: 1, id: 'clip', title: 'Clip', data: {}, pages: [{ id: 'todo', kind: 'shot', theme: 'light', locale: 'en',
  stage: { fixture: 'workspace', plugins: [] }, setup: [], steps: [{ action: 'wait', ms: 100 }] }] }).pages[0];
// A ref'd timer: AbortSignal.timeout() alone does not keep node's event loop alive when the stage call never settles.
const deadline = (ms) => { const ac = new AbortController(); setTimeout(() => ac.abort(new DOMException('deadline', 'TimeoutError')), ms); return ac.signal; };
const recordingStage = ({ stop }) => {
  const calls = [];
  const ctx = { stage: { open: async () => ({
    record: async () => { calls.push('record'); return { stop: () => { calls.push('stop'); return stop(); }, pause: async () => {}, resume: async () => {} }; },
    click: async () => ({}), press: async () => ({}),
    close: () => { calls.push('close'); },
  }) } };
  return { ctx, calls };
};

test('a recording whose stop never answers ends with the job, closes the stage and frees the stage lock', async () => {
  const hung = recordingStage({ stop: () => new Promise(() => {}) });
  const windows = createWindows(hung.ctx);
  const started = Date.now();
  // The job deadline falls while the stop hangs (0.1 s step + 1.2 s tail, then stop).
  await assert.rejects(recordShot(hung.ctx, windows, shotPage(), 'light', 'en', deadline(2000)));
  assert.ok(Date.now() - started < 3500, `ended ${Date.now() - started} ms after start, not at the job deadline`);
  assert.deepEqual(hung.calls, ['record', 'stop', 'close'], 'the stop is not asked twice; the stage is closed');
  // The next job gets the stage lock and records.
  const video = { bytes: new Uint8Array(100), mime: 'video/mp4', durationMs: 1000 };
  const ok = recordingStage({ stop: async () => video });
  const clip = await recordShot(ok.ctx, windows, shotPage(), 'light', 'en', deadline(5000));
  assert.equal(clip, video);
});

test('a stop that fails before the deadline is asked once more in cleanup; an open past the deadline is closed when it arrives', async () => {
  let stops = 0;
  const failing = recordingStage({ stop: () => (++stops === 1 ? Promise.reject(new Error('busy')) : Promise.resolve({})) });
  await assert.rejects(recordShot(failing.ctx, createWindows(failing.ctx), shotPage(), 'light', 'en', deadline(5000)));
  assert.deepEqual(failing.calls, ['record', 'stop', 'stop', 'close']);
  // The host queued the open behind a close that hangs: the job ends at its deadline, and the stage that opens later
  // is closed right away.
  let open, closed = 0;
  const queued = { stage: { open: () => new Promise((r) => { open = r; }) } };
  const started = Date.now();
  await assert.rejects(recordShot(queued, createWindows(queued), shotPage(), 'light', 'en', deadline(200)));
  assert.ok(Date.now() - started < 1500, 'the job ended at its deadline while the open was queued');
  open({ close: () => { closed++; } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(closed, 1, 'the late stage is closed');
});

test('closing a stage is bounded: a close that never answers does not hold the caller', async () => {
  const started = Date.now();
  await closeQuietly({ close: () => new Promise(() => {}) }, 50);
  assert.ok(Date.now() - started < 1000);
  await closeQuietly({ close: () => { throw new Error('already closed'); } }, 50);
});

test('the busy heartbeat re-arms after each reply and never uses a repeating timer', async () => {
  const armed = [];
  const timers = { setTimeout: (fn, ms) => { armed.push({ fn, ms }); return armed.length; }, clearTimeout: () => {} };
  let sends = 0, release;
  let clock = 0;
  const stop = heartbeat(() => { sends++; return new Promise((r) => { release = r; }); }, 5000, timers, () => clock);
  assert.equal(armed.length, 1);
  armed[0].fn();
  await Promise.resolve();
  assert.equal(sends, 1);
  assert.equal(armed.length, 1, 'no new timer while the beat is in flight');
  clock += 4000; // the reply took 4 s: the next beat is 1 s away, 5 s after the last send
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(armed.length, 2, 're-armed after the reply');
  assert.equal(armed[1].ms, 1000);
  armed[1].fn();
  await Promise.resolve();
  release(Promise.reject(new Error('engine busy')));
  await new Promise((r) => setImmediate(r));
  assert.equal(armed.length, 3, 'a failed beat re-arms too');
  stop();
  armed[2].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(sends, 2, 'no beat after stop');
});

test('a recording times every hold on the windows clock, never on page timers (11-28: a hidden page stalled them)', async () => {
  const slept = [];
  const clock = {
    kind: 'test', close() {},
    setTimeout: (fn) => { queueMicrotask(fn); return 0; }, clearTimeout() {},
    sleep: async (ms, signal) => { signal?.throwIfAborted(); if (ms > 0) slept.push(ms); },
    timeout: () => new AbortController().signal,
  };
  const video = { bytes: new Uint8Array(100), mime: 'video/mp4', durationMs: 7000 };
  const stage = recordingStage({ stop: async () => video });
  const steps = [{ action: 'wait', ms: 1500 }, { action: 'click', target: 'Storyboard', hold: 2500 }, { action: 'press', key: 'Escape', hold: 1000 }, { action: 'wait', ms: 1000 }];
  const shot = validateDeck({ version: 1, id: 'clip', title: 'Clip', data: {}, pages: [{ id: 'week', kind: 'shot', theme: 'light', locale: 'en',
    stage: { fixture: 'workspace', plugins: [] }, setup: [], steps }] }).pages[0];
  const started = Date.now();
  const clip = await recordShot(stage.ctx, createWindows(stage.ctx, clock), shot, 'light', 'en', deadline(5000));
  assert.equal(clip, video);
  assert.ok(Date.now() - started < 1000, `the ${steps.length} holds (7 s) went to a page timer: ${Date.now() - started} ms`);
  // The holds, the 1.2 s tail, then the bound on closing the stage.
  assert.deepEqual(slept, [1500, shotShown(shot.steps[1]), shotShown(shot.steps[2]), 1000, 1200, 10_000]);
});

test('a stage action that never answers ends with the job; a try run aborted mid-wait does not read the stage', async () => {
  const stuck = recordingStage({ stop: async () => ({}) });
  stuck.ctx.stage.open = (open => async (...a) => ({ ...(await open(...a)), click: () => new Promise(() => {}) }))(stuck.ctx.stage.open);
  const shot = validateDeck({ version: 1, id: 'clip', title: 'Clip', data: {}, pages: [{ id: 'stuck', kind: 'shot', theme: 'light', locale: 'en',
    stage: { fixture: 'workspace', plugins: [] }, setup: [], steps: [{ action: 'click', target: 'Storyboard', hold: 500 }] }] }).pages[0];
  let started = Date.now();
  await assert.rejects(recordShot(stuck.ctx, createWindows(stuck.ctx), shot, 'light', 'en', deadline(300)));
  assert.ok(Date.now() - started < 1500, `a hung click held the job for ${Date.now() - started} ms`);
  assert.equal(stuck.calls.at(-1), 'close');
  const reads = [];
  const trying = { stage: { open: async () => ({ read: async () => { reads.push('read'); return { outline: '' }; }, capture: async () => ({}), close() {} }) } };
  const waiting = validateDeck({ version: 1, id: 'clip', title: 'Clip', data: {}, pages: [{ id: 'wait', kind: 'shot', theme: 'light', locale: 'en',
    stage: { fixture: 'workspace', plugins: [] }, setup: [], steps: [{ action: 'wait', ms: 5000 }] }] }).pages[0];
  started = Date.now();
  await assert.rejects(trySteps(trying, createWindows(trying), waiting, 'light', 'en', deadline(200)));
  assert.ok(Date.now() - started < 1500);
  assert.deepEqual(reads, [], 'cleanup starts at the deadline instead of reading the stage');
});

test('the close bound clears its timer once the close settles', async () => {
  const signals = [];
  const clock = { sleep: (ms, signal) => { signals.push(signal); return new Promise((resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })); } };
  await closeQuietly({ close: async () => {} }, 10_000, clock);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true, 'a fast close cancels the 10 s bound');
});
