import css from './stage.css';
import { FORMATS, isId, isShot, localText, MAX_RENDER_BUDGET, pngSize, renderBudget, validateDeck, STAGE_CODES } from '../shared/deck.mjs';
import { availableComponents, mountStage, node, tr } from './stage.mjs';
import {
  DECKS, decodeResult, decodeVideoResult, deckSignature, exportPath, importDeck, importFromVault, isLegacyOutput, legacyKeyOf,
  legacySame, legacySnapshot, listDecks, loadDeck, phonePath, saveToVault, tryPath, windowCache, writePng, writeVideo,
} from './workspace.mjs';
import { createWindows, prepareWindows, presentPage, previewPng, recordShot, trySteps } from './window.mjs';
import { heartbeat } from './heartbeat.mjs';
import { createClock, pageClock } from './clock.mjs';
import { insideStage, present, PRESENT_COMMAND } from './present.mjs';

const title = { zh: '演示工作室', en: 'Showcase' };
const intro = { zh: '导入演示稿 JSON，或请演示导演新建一份。', en: 'Import a demo deck JSON or ask the Showcase Director to make one.' };
const noDeck = { zh: '还没有演示稿', en: 'No demo decks yet' };
const suffix = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
const appLocale = ctx => ctx.getLocale?.() === 'en' ? 'en' : 'zh';
const t = (ctx, zh, en) => tr(appLocale(ctx), zh, en);
const warnings = (ctx, codes) => [
  codes?.includes('host-theme-mismatch') && t(ctx, '舞台明暗与宿主不同；原生组件仍跟随宿主。', 'Stage and host appearance differ; native components keep the host appearance.'),
  codes?.includes('host-locale-mismatch') && t(ctx, '稿件语言与宿主不同；原生控件文案仍跟随宿主。', 'Deck and host languages differ; native controls keep the host language.'),
  ...(Array.isArray(codes) ? codes.flatMap(code => {
    const [kind, id, other] = code.split(':');
    if (kind === 'overlap') return [t(ctx, `块 ${id} 与 ${other} 重叠。`, `Blocks ${id} and ${other} overlap.`)];
    if (kind === 'text-outside-page') return [t(ctx, `块 ${id} 的文字超出画幅。`, `Text in ${id} extends past the page.`)];
    if (kind === 'text-clipped') return [t(ctx, `块 ${id} 的文字超出块边界。`, `Text in ${id} extends past its block.`)];
    if (kind === 'more-layout-warnings') return [t(ctx, `另有 ${id} 条排版警告。`, `${id} more layout warnings.`)];
    return [];
  }) : []),
].filter(Boolean).join(' ');
// The plugin data folder (Forsion 2.14.3-beta.3+). Without it (web, older hosts) Showcase only explains what it needs.
const storageOf = ctx => ['readText', 'readBytes', 'write', 'list', 'stat'].every(k => typeof ctx.storage?.[k] === 'function') ? ctx.storage : null;
const needsStorage = { zh: '演示工作室需要桌面版 Forsion 2.14.3-beta.3 或更新版本。', en: 'Showcase needs the Forsion desktop app, version 2.14.3-beta.3 or newer.' };

async function render(ctx, windows, options, storage, output, signal, deadlineAt) {
  const page = validateDeck(options.deck).pages.find(p => p.id === options.pageId);
  if (!page) throw new Error('Page not found');
  const theme = options.theme ?? page.theme, locale = options.locale ?? page.locale;
  const shots = await prepareWindows(windows, page, theme, locale, windowCache(storage, signal), { mode: deadlineAt ? 'fill' : 'cached', signal });
  const png = await presentPage(ctx, windows, { deck: options.deck, page, theme, locale, shots }, signal);
  await writePng(storage, output, png, { signal, deadlineAt });
  return png;
}

const within = (promise, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const stop = () => reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
});
// The preview size the engine reserved (try screenshot, phone copy); undefined from an older engine.
const previewSize = (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n > 0 && n <= 4096) ? v : undefined;
// Opt-in timing trace for the desktop worker (devtools: localStorage['showcase.trace'] = '1', then reload): each wait
// on the clock (asked / took), job start and end and the page's visibility go to cache/trace.json in the plugin data
// folder, written by the heartbeat and at the end of each job. The 11-28 locked-screen diagnosis was read from it.
function workerTrace(storage, clock) {
  let on = false;
  try { on = globalThis.localStorage?.getItem('showcase.trace') === '1'; } catch { /* storage refused */ }
  if (!on) return { add() {}, flush() {} };
  const rows = [];
  const add = (what, extra) => { rows.push([what, Math.round(performance.now()), document.visibilityState, extra ?? null]); if (rows.length > 2000) rows.splice(0, 500); };
  const sleep = clock.sleep;
  clock.sleep = (ms, signal) => { const t = performance.now(); return sleep(ms, signal).then(() => add('sleep', { ms, took: Math.round(performance.now() - t) })); };
  return { add, flush: () => storage.write('cache/trace.json', JSON.stringify(rows)).catch(() => {}) };
}

// clock (clock.mjs) keeps the worker's timers running on time while the window is hidden.
function pollEngine(ctx, windows, storage, clock = pageClock) {
  const trace = workerTrace(storage, clock);
  let current;
  const request = (path, body, signal) => ctx.tangu.request('showcase-engine', path, { method: 'POST', body, signal });
  async function tick(worker) {
    const { controller, dataPath, workerId } = worker;
    if (controller.signal.aborted) return;
    let interval = 1250;
    try {
      const { job } = await request('/poll', { dataPath, workerId, components: availableComponents(ctx) }, AbortSignal.any([controller.signal, clock.timeout(4000)]));
      worker.idle = 0;
      if (!job || controller.signal.aborted) return;
      const r = { workerId, id: job.id, lease: job.lease };
      // The engine drops a worker that has not polled for 30 s, and a page drawn in the stage takes about a minute. Keep
      // polling while the job runs; hold: true makes the engine renew the worker without handing it another job.
      trace.add('job:start', { kind: job.kind, left: job.deadlineAt - Date.now(), clock: clock.kind });
      const stopBeat = heartbeat(() => { trace.flush(); return controller.signal.aborted ? undefined
        : request('/poll', { dataPath, workerId, components: availableComponents(ctx), hold: true }, AbortSignal.any([controller.signal, clock.timeout(4000)])); }, undefined, clock);
      try {
        const signal = () => AbortSignal.any([controller.signal, clock.timeout(Math.max(1, job.deadlineAt - Date.now()))]);
        const sane = Number.isFinite(job.deadlineAt) && job.deadlineAt > Date.now() &&
          [undefined, 'light', 'dark'].includes(job.theme) && [undefined, 'zh', 'en'].includes(job.locale);
        if (job.kind === 'try') {
          const page = validateDeck({ version: 1, id: 'try', title: 'try', data: {}, pages: [job.trial] }).pages[0];
          if (!sane || job.deadlineAt - Date.now() > MAX_RENDER_BUDGET + 5000 || job.output !== tryPath(job.id)) throw new Error('Invalid try task');
          const run = signal();
          const out = await trySteps(ctx, windows, page, page.theme, page.locale, run, previewSize(job.previewSize));
          if (out.ok) await writePng(storage, job.output, out.image, { signal: run, deadlineAt: job.deadlineAt, folder: 'cache/try' });
          Object.assign(r, { ok: out.ok, report: { steps: out.steps, outline: out.outline }, ...(out.ok ? {} : { error: out.error }) });
        } else {
          const page = validateDeck(job.deck).pages.find(p => p.id === job.pageId);
          const video = job.kind === 'video';
          if (!page || !sane || video !== isShot(page) || job.deadlineAt - Date.now() > renderBudget(page) + 2000 ||
            job.output !== exportPath(job.deck.id, job.pageId, job.id, video ? 'mp4' : 'png')) throw new Error('Invalid render task');
          const run = signal();
          if (video) {
            const clip = await recordShot(ctx, windows, page, job.theme ?? page.theme, job.locale ?? page.locale, run);
            await writeVideo(storage, job.output, clip.bytes, { signal: run, deadlineAt: job.deadlineAt });
            Object.assign(r, { ok: true, durationMs: Math.max(0, Math.round(clip.durationMs)) });
          } else {
            const png = await render(ctx, windows, job, storage, job.output, run, job.deadlineAt);
            Object.assign(r, { ok: true, warnings: png.warnings });
            // The phone copy helps the director judge legibility; the image is delivered without it if this fails,
            // and it gets at most 5 s while leaving time for the receipt before the deadline.
            const phone = previewSize(job.phone?.size), left = job.deadlineAt - Date.now();
            if (phone && job.phone.output === phonePath(job.id) && left > 7000) {
              const cut = AbortSignal.any([run, clock.timeout(Math.min(5000, left - 5000))]);
              try { await writePng(storage, job.phone.output, await within(previewPng(png, phone), cut), { signal: cut, deadlineAt: job.deadlineAt - 4000, folder: 'cache/phone' }); }
              catch (err) { console.warn('Showcase phone preview:', err?.message); }
            }
          }
        }
      } catch (err) {
        Object.assign(r, { ok: false, error: err?.en ?? 'The desktop could not export this page. Check the native blocks.' });
        if (STAGE_CODES.includes(err?.code) && isId(err.blockId)) Object.assign(r, { code: err.code, blockId: err.blockId });
      } finally { stopBeat(); trace.add('job:end', { ok: r.ok === true, error: r.error }); trace.flush(); }
      if (!controller.signal.aborted) await request('/finish', r, AbortSignal.any([controller.signal, clock.timeout(4000)]));
    } catch { interval = Math.min(10_000, 1500 * 2 ** Math.min(++worker.idle, 3)); }
    finally { if (!controller.signal.aborted) worker.timer = clock.setTimeout(() => void tick(worker), interval); }
  }
  return {
    // dataPath: ctx.storage.hostPath(''), the folder as this computer sees it; the engine takes jobs only from a
    // desktop that reports its own data folder.
    start(dataPath) {
      if (current || typeof dataPath !== 'string' || !dataPath) return;
      const worker = current = { dataPath, workerId: suffix(), controller: new AbortController(), idle: 0 };
      // One worker per app, whichever window holds the lock; another window takes over when that one closes.
      const run = () => new Promise(done => { worker.done = done; void tick(worker); });
      if (navigator.locks?.request) navigator.locks.request('showcase-worker', { signal: worker.controller.signal }, run).catch(() => {});
      else void run();
    },
    stop() {
      const worker = current;
      if (!worker) return Promise.resolve();
      current = undefined;
      clock.clearTimeout(worker.timer); worker.controller.abort(); worker.done?.();
      return request('/release', { workerId: worker.workerId }, clock.timeout(4000)).catch(() => {});
    },
  };
}

// "Save to vault" on a result: the export stays in the plugin data folder; the copy in the vault is the user's to keep.
function saveButton(ctx, storage, parent, path, ext) {
  const button = node(parent, 'button', 'btn ghost sm', t(ctx, '存到智库', 'Save to vault'));
  let saved, savedRoot, busy = false;
  const update = () => {
    const open = !!ctx.app.vaultRoot?.() && !!ctx.app.writeBytes;
    button.disabled = busy || !open;
    button.title = open ? '' : t(ctx, '先打开一个本地库', 'Open a local vault first');
  };
  update();
  button.addEventListener('click', async () => {
    if (busy) return;
    if (saved && savedRoot === ctx.app.vaultRoot?.()) { ctx.app.openFile(saved); return; }
    busy = true; update();
    try {
      const root = ctx.app.vaultRoot?.();
      saved = await saveToVault(ctx, storage, path, ext);
      savedRoot = root;
      button.textContent = t(ctx, '在智库中打开', 'Open in vault');
      if (ctx.app.vaultRoot?.() === root) ctx.app.openFile(saved);
    } catch (err) {
      saved = undefined;
      ctx.notify?.(t(ctx, '没能存到智库，请确认已打开本地库。', 'Could not save to the vault. Check that a local vault is open.'));
      console.warn('Showcase save to vault:', err?.message);
    } finally { busy = false; update(); }
  });
  return { update };
}

// Bytes for a result card: from the plugin data folder, or for an older chat from the vault work folder it was written to
// (ws: that vault as it was when the card mounted).
async function resultBytes(ctx, storage, result, ext, isLive, ws) {
  if (result.store === 'plugin') {
    if (!storage) return null;
    const st = await storage.stat(result.path);
    if (!st || st.kind !== 'file' || st.size !== result.bytes || !isLive()) return null;
    const bytes = await storage.readBytes(result.path);
    return bytes && bytes.byteLength === result.bytes && isLive() ? bytes : null;
  }
  if (!ws || !isLegacyOutput(ws, result.path, ext) || await legacyKeyOf(ws) !== result.workspaceKey || !legacySame(ws, legacySnapshot(ctx)) || !isLive()) return null;
  const st = await ctx.app.stat?.(result.path);
  if (st && (st.kind !== 'file' || st.size !== result.bytes)) return null;
  const bytes = await ctx.app.readBytes?.(result.path);
  return bytes && bytes.byteLength === result.bytes && legacySame(ws, legacySnapshot(ctx)) && isLive() ? bytes : null;
}
// A legacy card stays valid only while the vault it was read from is open; its open button checks that again.
function legacyGuard(ctx, result, unavailable) {
  if (result?.store === 'plugin') return { ws: null, dispose: () => {} };
  const ws = legacySnapshot(ctx);
  const dispose = ctx.app.onVaultEvent?.(events => { if (events.some(e => e.kind === 'vault') || !legacySame(ws, legacySnapshot(ctx))) unavailable(); }) ?? (() => {});
  return { ws, dispose, open: () => { if (legacySame(ws, legacySnapshot(ctx))) ctx.app.openFile(result.path); } };
}
const where = (ctx, result) => result.store === 'plugin' ? t(ctx, '演示工作室的插件数据', 'Showcase plugin data') : result.path;

function registerCard(ctx, storage) {
  ctx.registerToolResultRenderer?.({
    tool: 'showcase_render_png', title: () => t(ctx, '演示图', 'Showcase image'), surface: 'inline',
    mount(el, call) {
      const result = decodeResult(call.result);
      const f = node(el, 'figure', 'sc-result');
      const caption = node(f, 'figcaption');
      let done = false, url;
      const unavailable = () => { if (!done) { f.querySelector('img')?.remove(); caption.textContent = t(ctx, '图片已经移除，或不在这台电脑上。', 'The image has been removed or is not on this computer.'); } };
      const legacy = legacyGuard(ctx, result, unavailable);
      void (async () => {
        try {
          const bytes = result && await resultBytes(ctx, storage, result, 'png', () => !done, legacy.ws);
          if (!bytes) return unavailable();
          const { width, height } = pngSize(bytes);
          if (width !== result.width || height !== result.height) return unavailable();
          url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
          const image = node(f, 'img'); f.prepend(image);
          image.alt = t(ctx, '导出的演示图', 'Exported Showcase image');
          image.onerror = unavailable; image.src = url;
          node(caption, 'span', undefined, `${width} × ${height} · PNG`);
          node(caption, 'code', undefined, where(ctx, result));
          const note = warnings(ctx, result.warnings); if (note) node(caption, 'span', undefined, note);
          if (result.store === 'plugin') saveButton(ctx, storage, caption, result.path, 'png');
          else node(caption, 'button', 'btn ghost sm', t(ctx, '打开原图', 'Open full image')).addEventListener('click', legacy.open);
        } catch { unavailable(); }
      })();
      return () => { done = true; legacy.dispose(); if (url) URL.revokeObjectURL(url); f.remove(); };
    },
  });
}

function registerVideoCard(ctx, storage) {
  ctx.registerToolResultRenderer?.({
    tool: 'showcase_render_video', title: () => t(ctx, '演示视频', 'Showcase video'), surface: 'inline',
    mount(el, call) {
      const result = decodeVideoResult(call.result);
      const f = node(el, 'figure', 'sc-result');
      const caption = node(f, 'figcaption');
      let done = false, url;
      const unavailable = () => { if (!done) { f.querySelector('video')?.remove(); caption.textContent = t(ctx, '视频已经移除，或不在这台电脑上。', 'The video has been removed or is not on this computer.'); } };
      const legacy = legacyGuard(ctx, result, unavailable);
      void (async () => {
        try {
          // A video can be hundreds of MB: stream it from the plugin data folder when the host can serve it.
          let src = null, streamed = false;
          if (result?.store === 'plugin' && storage?.url) {
            const st = await storage.stat(result.path);
            if (st?.kind === 'file' && st.size === result.bytes && !done) { src = storage.url(result.path); streamed = !!src; }
          }
          const fromBytes = async () => {
            const bytes = result && await resultBytes(ctx, storage, result, 'mp4', () => !done, legacy.ws);
            return bytes ? (url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }))) : null;
          };
          if (!src) src = await fromBytes();
          if (!src) return unavailable();
          // Like the What's new clips: silent, looping, starts by itself.
          const video = node(f, 'video'); f.prepend(video);
          Object.assign(video, { muted: true, loop: true, autoplay: true, playsInline: true, src });
          video.setAttribute('aria-label', t(ctx, '导出的演示视频', 'Exported Showcase video'));
          // A host address the page cannot play: fall back to the bytes once before giving up.
          video.onerror = () => {
            if (!streamed) return unavailable();
            streamed = false;
            void fromBytes().then(u => { if (u && !done) video.src = u; else unavailable(); }, unavailable);
          };
          node(caption, 'span', undefined, `${result.width} × ${result.height} · ${(result.durationMs / 1000).toFixed(1)} s · MP4`);
          node(caption, 'code', undefined, where(ctx, result));
          if (result.store === 'plugin') saveButton(ctx, storage, caption, result.path, 'mp4');
          else node(caption, 'button', 'btn ghost sm', t(ctx, '打开原片', 'Open full video')).addEventListener('click', legacy.open);
        } catch { unavailable(); }
      })();
      return () => { done = true; legacy.dispose(); if (url) URL.revokeObjectURL(url); f.remove(); };
    },
  });
}

export function activate(ctx) {
  ctx.addStyle?.(css);
  if (insideStage(ctx)) {
    // The copy inside a demo stage only draws pages for the director; no list, view or worker.
    ctx.registerCommand?.({ id: PRESENT_COMMAND, title: { zh: '演示工作室：展示一页', en: 'Showcase: present a page' }, run: (args) => present(ctx, args) });
    return () => {};
  }
  const storage = storageOf(ctx);
  registerCard(ctx, storage);
  registerVideoCard(ctx, storage);
  // One worker-backed clock for this window's stage work: holds, deadlines, the engine poll (clock.mjs).
  const clock = createClock();
  const windows = createWindows(ctx, clock);
  // The copy that can open a stage takes render jobs in the background, with or without the Showcase view open.
  // The copy inside a stage (no ctx.stage there) never polls: it only presents pages for the director.
  const director = !!storage && typeof ctx.stage?.open === 'function' && typeof ctx.tangu?.request === 'function';
  const poll = director ? pollEngine(ctx, windows, storage, clock) : null;
  const subscribers = new Set(), views = new Set();
  let list = [], active = null, signature, refreshTimer, deckWatch, pendingRefresh = false, stopped = false, importNote = '';

  // Decks Showcase wrote into the vault before 2026-11-27: copied once per library before the list counts as complete.
  // A failed copy is not "no old decks": the next attempt (another library, the next start) tries again.
  const tried = new Set();
  let importing = Promise.resolve();
  function importOld() {
    const root = ctx.app.vaultRoot?.();
    if (!storage || stopped || typeof root !== 'string' || !root || tried.has(root)) return;
    tried.add(root);
    importing = importing.then(async () => {
      // Queued behind another library's copy: the user may have switched again since.
      if (stopped || ctx.app.vaultRoot?.() !== root) { tried.delete(root); return; }
      try {
        const r = await importFromVault(ctx, storage);
        if (r.copied) schedule();
        if (r.skipped?.length) console.warn(`Showcase: ${r.skipped.length} old decks were not copied because a deck with the same name exists`);
      } catch (err) {
        tried.delete(root);
        importNote = t(ctx, '智库里的旧演示稿没能复制过来，稍后会再试。', 'Old decks in the vault could not be copied yet; Showcase will try again.');
        console.warn('Showcase import from vault:', err?.message);
      }
    });
  }

  async function refresh() {
    if (stopped || !storage) return;
    if (pendingRefresh) { schedule(); return; }
    pendingRefresh = true;
    try {
      await importing;
      const next = await listDecks(storage);
      if (stopped) return;
      const changed = next.signature !== signature;
      list = next.decks; signature = next.signature;
      for (const cb of subscribers) cb();
      if (active && !list.some(d => d.id === active)) select(null);
      else if (changed && active) for (const v of views) void v.open(active, true);
    } catch { /* Keep the last list if the folder could not be read. */ }
    finally { pendingRefresh = false; }
  }
  function schedule() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 200); }
  function select(id) { active = id; for (const v of views) void v.open(id); }
  // The plugin data folder has no change events: while a list or view is shown, compare the folder listing.
  async function checkDecks() {
    if (stopped || !storage || pendingRefresh) return;
    try { if (deckSignature(await storage.list(DECKS)) !== signature) schedule(); } catch { /* next round */ }
  }
  function watchDecks() {
    const wanted = !stopped && !!storage && (views.size > 0 || subscribers.size > 0);
    if (wanted && deckWatch === undefined) deckWatch = setInterval(checkDecks, 2000);
    if (!wanted && deckWatch !== undefined) { clearInterval(deckWatch); deckWatch = undefined; }
  }
  function importFile() {
    if (!storage) return;
    const file = document.createElement('input'); file.type = 'file'; file.accept = '.json,application/json';
    file.addEventListener('change', async () => {
      try {
        if (!file.files?.length || stopped) return;
        const deck = await importDeck(storage, file.files[0]);
        await refresh(); select(deck.id);
      } catch (err) {
        ctx.notify?.(t(ctx, '导入失败：请检查稿件格式，以及是否已有同名的稿件。', 'Import failed. Check the deck format and whether a deck with the same ID exists.'));
        console.warn('Showcase import:', err?.message);
      }
    }, { once: true });
    file.click();
  }
  const vaultEvents = ctx.app.onVaultEvent?.(events => { if (events.some(e => e.kind === 'vault')) importOld(); });
  ctx.registerListSource?.({
    id: 'decks', title: { zh: '演示稿', en: 'Demo decks' }, search: true,
    empty: { icon: 'boxes', title: noDeck, line: storage ? intro : needsStorage },
    items: ({ query } = {}) => list.map(d => ({
      key: d.id, icon: 'file-text', title: localText(d.title ?? d.id, appLocale(ctx)),
      hint: d.invalid ? t(ctx, '格式有误', 'Invalid') : String(d.pageCount),
    })).filter(d => !query || `${d.title} ${d.key}`.toLowerCase().includes(query.toLowerCase())),
    subscribe(cb) { subscribers.add(cb); watchDecks(); void refresh(); return () => { subscribers.delete(cb); watchDecks(); }; },
    open(item) { if (isId(item.key) && list.some(d => d.id === item.key)) { select(item.key); if (!views.size) ctx.openView?.('stage'); } },
  });
  ctx.registerCommand?.({ id: 'showcase-open', title, run: () => ctx.openView('stage') });
  ctx.registerView({ id: 'stage', title, mount(el) {
    const root = node(el, 'div', 'sc-view');
    const tool = node(root, 'div', 'sc-toolbar');
    const status = node(root, 'div', 'sc-status'); status.setAttribute('role', 'status');
    const viewport = node(root, 'div', 'sc-viewport');
    const io = new AbortController();
    let frame, stage, deck, manual, pageIndex = 0, theme, locale, closed = false, loading = 0, busy = false, controls = [], space, reloadAfter = false;
    // The deck changed on disk during a capture or export: reload it once that finishes.
    const settle = () => { if (reloadAfter && !closed && deck) { reloadAfter = false; void view.open(deck.id, true); } };
    const head = ctx.ui?.setViewHead?.(el, { title });
    const header = tool;
    const importBtn = node(header, 'button', 'btn ghost sm', t(ctx, '导入演示稿', 'Import deck'));
    importBtn.onclick = importFile; importBtn.disabled = !storage;
    const out = node(header, 'button', 'btn primary sm', t(ctx, '导出 PNG', 'Export PNG'));
    const observer = new ResizeObserver(fit); observer.observe(viewport);
    function fit() {
      if (!frame || !stage) return;
      const scale = Math.min(1, Math.max(0, viewport.clientWidth - 32) / stage.width, Math.max(0, viewport.clientHeight - 32) / stage.height);
      frame.style.width = `${stage.width * scale}px`; frame.style.height = `${stage.height * scale}px`;
      // The native whiteboard measures its viewport using CSS zoom; a transform
      // makes it measure an already-shrunk rectangle without compensating.
      stage.element.style.zoom = String(Math.max(scale, 0.001));
    }
    function message(text, error = false) { status.replaceChildren(); status.textContent = text; status.dataset.error = String(error); }
    function resetControls() { for (const c of controls) c.dispose?.(); controls = []; for (const c of [...tool.querySelectorAll('.sc-control')]) c.remove(); }
    function control(type, label, value, options, onChange) {
      if (!ctx.ui?.mountControl) return;
      controls.push(ctx.ui.mountControl(node(tool, 'div', 'sc-control'), { type, label, value, options, onChange }));
    }
    function draw() {
      stage?.dispose(); stage = null; frame = null; space?.dispose?.(); space = null; viewport.replaceChildren(); resetControls();
      out.disabled = !deck || busy || !storage;
      if (!deck) {
        const empty = storage ? { icon: 'boxes', title: noDeck, line: intro } : { icon: 'boxes', title, line: needsStorage };
        if (ctx.ui?.mountEmptyState) space = ctx.ui.mountEmptyState(viewport, empty);
        else node(viewport, 'p', undefined, localText(empty.line, appLocale(ctx)));
        return;
      }
      const l = appLocale(ctx), page = deck.pages[pageIndex];
      control('select', t(ctx, '页', 'Page'), page.id, deck.pages.map((p, i) => ({ value: p.id, label: `${i + 1} · ${localText(p.title ?? p.id, l)} · ${p.format}` })), id => {
        pageIndex = deck.pages.findIndex(p => p.id === id); if (pageIndex < 0) pageIndex = 0;
        theme = locale = undefined; draw();
      });
      control('segmented', t(ctx, '舞台明暗', 'Stage appearance'), theme ?? page.theme, [
        { value: 'light', label: t(ctx, '浅色', 'Light') }, { value: 'dark', label: t(ctx, '深色', 'Dark') },
      ], v => { theme = v; draw(); });
      control('segmented', t(ctx, '稿件语言', 'Deck language'), locale ?? page.locale, [
        { value: 'zh', label: '中文' }, { value: 'en', label: 'English' },
      ], v => { locale = v; draw(); });
      const info = node(tool, 'span', 'sc-control'); const [w,h] = FORMATS[page.format];
      info.textContent = `${w} × ${h} · ${page.format}`;
      frame = node(viewport, 'div', 'sc-frame');
      stage = mountStage(ctx, frame, { deck, pageId: page.id, theme, locale,
        readShot: (block, mode, lang, signal) => windows.get(block, mode, lang, windowCache(storage, signal), { signal }),
        takeShot,
      });
      fit(); message(warnings(ctx, stage.warnings) || importNote);
      const current = stage;
      void current.ready.then(() => { if (stage === current && stage.issues.length && !busy) message(stage.issues.map(e => localText(e, appLocale(ctx))).join(' · '), true); });
    }
    async function takeShot(block, mode, lang) {
      if (busy || !storage) return;
      const operation = manual = new AbortController();
      const signal = AbortSignal.any([io.signal, operation.signal]);
      busy = true; out.disabled = true;
      message(t(ctx, `正在拍摄 ${block.id}…`, `Capturing ${block.id}…`));
      try {
        await windows.get(block, mode, lang, windowCache(storage, signal), { mode: 'retake', signal });
        if (!closed && manual === operation) { draw(); message(t(ctx, `已拍摄 ${block.id}。`, `Captured ${block.id}.`)); }
      } catch (e) {
        if (!closed && manual === operation) message(localText(e, appLocale(ctx)) || t(ctx, `拍摄 ${block.id} 失败。`, `Could not capture ${block.id}.`), true);
      } finally { if (manual === operation) { manual = undefined; busy = false; if (!closed) out.disabled = !deck || !storage; settle(); } }
    }
    out.onclick = async () => {
      if (busy || !deck || !storage) return;
      const operation = manual = new AbortController();
      busy = true; out.disabled = true;
      message(t(ctx, '正在生成原尺寸 2× PNG…', 'Rendering the native-size 2× PNG…'));
      try {
        const pageId = deck.pages[pageIndex].id;
        const path = exportPath(deck.id, pageId, suffix());
        const png = await render(ctx, windows, { deck, pageId, theme, locale }, storage, path, AbortSignal.any([io.signal, operation.signal]));
        if (!closed && manual === operation) {
          message(`${t(ctx, '已导出到演示工作室的插件数据', 'Exported to Showcase plugin data')} · ${png.width} × ${png.height} ${warnings(ctx, png.warnings)}`);
          saveButton(ctx, storage, status, path, 'png');
        }
      } catch (e) {
        if (!closed && manual === operation) message(localText(e, appLocale(ctx)) || t(ctx, '导出失败，未确认输出文件。', 'Export failed; no output was confirmed.'), true);
      } finally { if (manual === operation) { manual = undefined; busy = false; if (!closed) out.disabled = !deck || !storage; settle(); } }
    };
    const view = { async open(id, keep = false) {
      const token = ++loading;
      if (!id || !storage) { deck = null; message(''); draw(); return; }
      try {
        const loaded = await loadDeck(storage, id);
        if (closed || token !== loading) return;
        if (!loaded) throw new Error('Not found');
        // A rewrite of the deck shown keeps the page and appearance the user picked; during an export it waits.
        if (keep && busy) { reloadAfter = true; return; }
        deck = loaded;
        if (!keep) { pageIndex = 0; theme = locale = undefined; }
        pageIndex = Math.min(pageIndex, deck.pages.length - 1);
        draw();
      } catch {
        if (closed || token !== loading) return;
        deck = null; draw(); message(t(ctx, '无法打开这份演示稿，请检查 JSON 格式和文件名。', 'Could not open this deck. Check the JSON format and file name.'), true);
      }
    } };
    views.add(view); watchDecks(); void refresh(); void view.open(active);
    const unsub = ctx.subscribeLocale?.(() => { importBtn.textContent = t(ctx, '导入演示稿', 'Import deck'); out.textContent = t(ctx, '导出 PNG', 'Export PNG'); draw(); });
    return () => { closed = true; io.abort(); manual?.abort(); views.delete(view); watchDecks(); observer.disconnect(); unsub?.(); stage?.dispose(); space?.dispose?.(); resetControls(); head?.dispose?.(); root.remove(); };
  } });
  // hostPath is null until the host knows its engine runs on this computer (it may load that after start-up), so the
  // worker keeps asking until it gets the folder.
  let started = false, asking = false;
  function startWorker() {
    if (!director || stopped || started || asking || typeof ctx.storage.hostPath !== 'function') return;
    asking = true;
    ctx.storage.hostPath('').then(dataPath => {
      if (!stopped && !started && typeof dataPath === 'string' && dataPath) { started = true; poll.start(dataPath); }
    }, err => console.warn('Showcase data folder:', err?.message)).finally(() => { asking = false; });
  }
  // The library may be restored after start-up too: try the one-time copy until a library is open.
  importOld(); startWorker();
  const watch = storage ? setInterval(() => { importOld(); startWorker(); }, 3000) : undefined;
  return () => { stopped = true; clearTimeout(refreshTimer); clearInterval(watch); watchDecks(); void poll?.stop(); vaultEvents?.(); clock.close(); };
}
