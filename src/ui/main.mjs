import css from './stage.css';
import { FORMATS, isId, isShot, localText, MAX_RENDER_BUDGET, pngSize, renderBudget, validateDeck, STAGE_CODES } from '../shared/deck.mjs';
import { availableComponents, mountStage, node, tr } from './stage.mjs';
import { decodeResult, decodeVideoResult, exportPath, importDeck, isOutput, keyOf, listDecks, loadDeck, same, snapshot, tryPath, windowCache, writePng, writeVideo } from './workspace.mjs';
import { createWindows, prepareWindows, presentPage, recordShot, trySteps } from './window.mjs';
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

async function render(ctx, windows, options, ws, output, signal, deadlineAt) {
  const page = validateDeck(options.deck).pages.find(p => p.id === options.pageId);
  if (!page) throw new Error('Page not found');
  const theme = options.theme ?? page.theme, locale = options.locale ?? page.locale;
  const shots = await prepareWindows(windows, page, theme, locale, windowCache(ctx, ws, signal), { mode: deadlineAt ? 'fill' : 'cached', signal });
  const png = await presentPage(ctx, windows, { deck: options.deck, page, theme, locale, shots }, signal);
  await writePng(ctx, ws, output, png, { signal, deadlineAt });
  return png;
}

const HEARTBEAT_MS = 5000;
// The try preview size the engine reserved; undefined from an older engine, which wants the capture as it is.
const previewSize = (v) => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n > 0 && n <= 4096) ? v : undefined;
function pollEngine(ctx, windows) {
  let current;
  const request = (path, body, signal) => ctx.tangu.request('showcase-engine', path, { method: 'POST', body, signal });
  async function tick(worker) {
    const { controller, ws, workerId } = worker;
    if (controller.signal.aborted) return;
    let interval = 1250;
    try {
      if (!same(ws, snapshot(ctx))) return;
      const { job } = await request('/poll', { ...ws, workerId, components: availableComponents(ctx) }, AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]));
      worker.idle = 0;
      if (!job || controller.signal.aborted) return;
      const r = { workerId, id: job.id, lease: job.lease, root: ws.root, workFolder: ws.workFolder };
      // The engine drops a worker that has not polled for 30 s, and a page drawn in the stage takes about a minute. Keep
      // polling while the job runs; hold: true makes the engine renew the worker without handing it another job.
      const beat = setInterval(() => {
        if (!controller.signal.aborted) request('/poll', { ...ws, workerId, components: availableComponents(ctx), hold: true }, AbortSignal.any([controller.signal, AbortSignal.timeout(4000)])).catch(() => {});
      }, HEARTBEAT_MS);
      try {
        const signal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, job.deadlineAt - Date.now()))]);
        const sane = Number.isFinite(job.deadlineAt) && job.deadlineAt > Date.now() && same(ws, snapshot(ctx)) &&
          [undefined, 'light', 'dark'].includes(job.theme) && [undefined, 'zh', 'en'].includes(job.locale);
        if (job.kind === 'try') {
          const page = validateDeck({ version: 1, id: 'try', title: 'try', data: {}, pages: [job.trial] }).pages[0];
          if (!sane || job.deadlineAt - Date.now() > MAX_RENDER_BUDGET + 5000 || job.output !== tryPath(ws, job.id)) throw new Error('Invalid try task or workspace changed');
          const run = signal();
          // Shrink only when the engine reserved a preview size; an older engine still expects the 2x capture.
          const out = await trySteps(ctx, windows, page, page.theme, page.locale, run, previewSize(job.previewSize));
          if (out.ok) await writePng(ctx, ws, job.output, out.image, { signal: run, deadlineAt: job.deadlineAt, folder: '.try' });
          Object.assign(r, { ok: out.ok, report: { steps: out.steps, outline: out.outline }, ...(out.ok ? {} : { error: out.error }) });
        } else {
          const page = validateDeck(job.deck).pages.find(p => p.id === job.pageId);
          const video = job.kind === 'video';
          if (!page || !sane || video !== isShot(page) || job.deadlineAt - Date.now() > renderBudget(page) + 2000 ||
            job.output !== exportPath(ws, job.deck.id, job.pageId, job.id, video ? 'mp4' : 'png')) throw new Error('Invalid render task or workspace changed');
          const run = signal();
          if (video) {
            const clip = await recordShot(ctx, windows, page, job.theme ?? page.theme, job.locale ?? page.locale, run);
            await writeVideo(ctx, ws, job.output, clip.bytes, { signal: run, deadlineAt: job.deadlineAt });
            Object.assign(r, { ok: true, durationMs: Math.max(0, Math.round(clip.durationMs)) });
          } else {
            const png = await render(ctx, windows, job, ws, job.output, run, job.deadlineAt);
            Object.assign(r, { ok: true, warnings: png.warnings });
          }
        }
      } catch (err) {
        Object.assign(r, { ok: false, error: err?.en ?? 'The desktop could not export this page. Check the active vault and native blocks.' });
        if (STAGE_CODES.includes(err?.code) && isId(err.blockId)) Object.assign(r, { code: err.code, blockId: err.blockId });
      } finally { clearInterval(beat); }
      if (!controller.signal.aborted) await request('/finish', r, AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]));
    } catch { interval = Math.min(10_000, 1500 * 2 ** Math.min(++worker.idle, 3)); }
    finally { if (!controller.signal.aborted) worker.timer = setTimeout(() => void tick(worker), interval); }
  }
  return {
    start(ws) {
      if (current || !ws?.workPath || !ctx.app.writeBytes || !ctx.tangu?.request) return;
      const worker = current = { ws, workerId: suffix(), controller: new AbortController(), idle: 0 };
      // One worker per app, whichever window holds the lock; another window takes over when that one closes.
      const run = () => new Promise(done => { worker.done = done; void tick(worker); });
      if (navigator.locks?.request) navigator.locks.request('showcase-worker', { signal: worker.controller.signal }, run).catch(() => {});
      else void run();
    },
    stop() {
      const worker = current;
      if (!worker) return Promise.resolve();
      current = undefined;
      clearTimeout(worker.timer); worker.controller.abort(); worker.done?.();
      return request('/release', { workerId: worker.workerId }, AbortSignal.timeout(4000)).catch(() => {});
    },
  };
}

function registerCard(ctx) {
  ctx.registerToolResultRenderer?.({
    tool: 'showcase_render_png', title: () => t(ctx, '演示图', 'Showcase image'), surface: 'inline',
    mount(el, call) {
      const result = decodeResult(call.result);
      const f = node(el, 'figure', 'sc-result');
      const caption = node(f, 'figcaption');
      let done = false, url;
      const unavailable = () => { if (!done) { f.querySelector('img')?.remove(); caption.textContent = t(ctx, '图片不在当前演示工作文件夹，或已经移除。', 'The image is outside the current Showcase workspace or has been removed.'); } };
      const ws = snapshot(ctx);
      const unsub = ctx.app.onVaultEvent?.(events => {
        if (!same(ws, snapshot(ctx)) || events.some(e => e.kind === 'vault')) { unavailable(); done = true; if (url) URL.revokeObjectURL(url); }
      });
      void (async () => {
        try {
          if (!result || !ws || !isOutput(ws, result.path) || await keyOf(ws) !== result.workspaceKey || !same(ws, snapshot(ctx)) || done) return unavailable();
          const st = await ctx.app.stat?.(result.path);
          if (st && (st.kind !== 'file' || st.size !== result.bytes)) return unavailable();
          if (!same(ws, snapshot(ctx)) || done) return unavailable();
          const bytes = await ctx.app.readBytes?.(result.path);
          if (!bytes || bytes.byteLength !== result.bytes || !same(ws, snapshot(ctx)) || done) return unavailable();
          const { width, height } = pngSize(bytes);
          if (width !== result.width || height !== result.height) return unavailable();
          url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
          const image = node(f, 'img'); f.prepend(image);
          image.alt = t(ctx, '导出的演示图', 'Exported Showcase image');
          image.onerror = unavailable; image.src = url;
          node(caption, 'span', undefined, `${width} × ${height} · PNG`);
          node(caption, 'code', undefined, result.path);
          const note = warnings(ctx, result.warnings); if (note) node(caption, 'span', undefined, note);
          const open = node(caption, 'button', 'btn ghost sm', t(ctx, '打开原图', 'Open full image'));
          open.addEventListener('click', () => { if (same(ws, snapshot(ctx))) ctx.app.openFile(result.path); });
        } catch { unavailable(); }
      })();
      return () => { done = true; unsub?.(); if (url) URL.revokeObjectURL(url); f.remove(); };
    },
  });
}

function registerVideoCard(ctx) {
  ctx.registerToolResultRenderer?.({
    tool: 'showcase_render_video', title: () => t(ctx, '演示视频', 'Showcase video'), surface: 'inline',
    mount(el, call) {
      const result = decodeVideoResult(call.result);
      const f = node(el, 'figure', 'sc-result');
      const caption = node(f, 'figcaption');
      let done = false, url;
      const unavailable = () => { if (!done) { f.querySelector('video')?.remove(); caption.textContent = t(ctx, '视频不在当前演示工作文件夹，或已经移除。', 'The video is outside the current Showcase workspace or has been removed.'); } };
      const ws = snapshot(ctx);
      void (async () => {
        try {
          if (!result || !ws || !isOutput(ws, result.path, 'mp4') || await keyOf(ws) !== result.workspaceKey || !same(ws, snapshot(ctx)) || done) return unavailable();
          const bytes = await ctx.app.readBytes?.(result.path);
          if (!bytes || bytes.byteLength !== result.bytes || !same(ws, snapshot(ctx)) || done) return unavailable();
          url = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
          // Like the What's new clips: silent, looping, starts by itself.
          const video = node(f, 'video'); f.prepend(video);
          Object.assign(video, { muted: true, loop: true, autoplay: true, playsInline: true, src: url });
          video.setAttribute('aria-label', t(ctx, '导出的演示视频', 'Exported Showcase video'));
          video.onerror = unavailable;
          node(caption, 'span', undefined, `${result.width} × ${result.height} · ${(result.durationMs / 1000).toFixed(1)} s · MP4`);
          node(caption, 'code', undefined, result.path);
          const open = node(caption, 'button', 'btn ghost sm', t(ctx, '打开原片', 'Open full video'));
          open.addEventListener('click', () => { if (same(ws, snapshot(ctx))) ctx.app.openFile(result.path); });
        } catch { unavailable(); }
      })();
      return () => { done = true; if (url) URL.revokeObjectURL(url); f.remove(); };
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
  registerCard(ctx);
  registerVideoCard(ctx);
  const windows = createWindows(ctx);
  const poll = pollEngine(ctx, windows);
  // The copy that can open a stage takes render jobs in the background, with or without the Showcase view open.
  // The copy inside a stage (no ctx.stage there) never polls: it only presents pages for the director.
  const director = typeof ctx.stage?.open === 'function' && typeof ctx.tangu?.request === 'function';
  const subscribers = new Set(), views = new Set();
  let list = [], active = null, workspace = null, generation = 0, refreshTimer, watchTimer, pendingRefresh = false, stopped = false;
  let release = Promise.resolve();
  function stopPoll() {
    // Dispatch immediately, but don't register a new workspace ahead of the release.
    const next = poll.stop();
    release = Promise.all([release, next]);
  }
  function startPoll() {
    const when = release, ws = workspace;
    void when.then(() => { if (!stopped && director && when === release && ws && same(ws, snapshot(ctx))) poll.start(ws); });
  }
  function syncWorkspace(force = false) {
    const ws = snapshot(ctx);
    if (!force && (same(ws, workspace) || (!ws && !workspace))) return false;
    stopPoll();
    workspace = ws; list = []; active = null; generation++;
    for (const v of views) v.invalidate();
    for (const cb of subscribers) cb();
    schedule(); startPoll();
    return true;
  }
  async function refresh() {
    if (stopped) return;
    syncWorkspace();
    if (pendingRefresh) { schedule(); return; }
    pendingRefresh = true;
    const ws = workspace;
    const gen = generation;
    try {
      const next = await listDecks(ctx, ws);
      if (!stopped && !syncWorkspace() && gen === generation) { list = next; for (const cb of subscribers) cb(); if (active && !next.some(d => d.id === active)) select(null); }
    } catch { /* Keep the last list if the underlying index temporarily stopped. */ }
    finally { pendingRefresh = false; }
  }
  function schedule() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 200); }
  function select(id) { active = id; for (const v of views) void v.open(id); }
  const checkWorkspace = () => { if (!stopped) syncWorkspace(); };
  function importFile() {
    const file = document.createElement('input'); file.type = 'file'; file.accept = '.json,application/json';
    syncWorkspace();
    const ws = workspace, gen = generation;
    file.addEventListener('change', async () => {
      try {
        if (!file.files?.length || stopped || gen !== generation) return;
        const deck = await importDeck(ctx, ws, file.files[0]);
        await refresh(); if (gen === generation) select(deck.id);
      } catch (err) {
        ctx.notify?.(t(ctx, '导入失败：请检查稿件格式、是否有重名稿，以及是否已打开本地库。', 'Import failed. Check the deck format, duplicate IDs, and the active local vault.'));
        console.warn('Showcase import:', err?.message);
      }
    }, { once: true });
    file.click();
  }
  const vaultEvents = ctx.app.onVaultEvent?.(events => {
    if (syncWorkspace(events.some(e => e.kind === 'vault'))) return;
    const ws = snapshot(ctx);
    const prefix = ws && `${ws.workFolder}/decks/`;
    if (events.some(e => e.kind === 'vault' || (prefix && (e.path?.startsWith(prefix) || e.from?.startsWith(prefix))))) {
      schedule();
      if (active && events.some(e => e.path === `${prefix}${active}.showcase.json`)) for (const v of views) void v.open(active, true);
    }
  });
  ctx.registerListSource?.({
    id: 'decks', title: { zh: '演示稿', en: 'Demo decks' }, search: true,
    empty: { icon: 'boxes', title: noDeck, line: intro },
    items: ({ query } = {}) => list.map(d => ({
      key: d.id, icon: 'file-text', title: localText(d.title ?? d.id, appLocale(ctx)),
      hint: d.invalid ? t(ctx, '格式有误', 'Invalid') : String(d.pageCount),
    })).filter(d => !query || `${d.title} ${d.key}`.toLowerCase().includes(query.toLowerCase())),
    subscribe(cb) { subscribers.add(cb); void refresh(); return () => subscribers.delete(cb); },
    open(item) { if (!syncWorkspace() && isId(item.key) && list.some(d => d.id === item.key)) { select(item.key); if (!views.size) ctx.openView?.('stage'); } },
  });
  ctx.registerCommand?.({ id: 'showcase-open', title, run: () => ctx.openView('stage') });
  ctx.registerView({ id: 'stage', title, mount(el) {
    const root = node(el, 'div', 'sc-view');
    const tool = node(root, 'div', 'sc-toolbar');
    const status = node(root, 'div', 'sc-status'); status.setAttribute('role', 'status');
    const viewport = node(root, 'div', 'sc-viewport');
    const io = new AbortController();
    let frame, stage, deck, deckWorkspace, manual, pageIndex = 0, theme, locale, closed = false, loading = 0, busy = false, controls = [], space;
    const head = ctx.ui?.setViewHead?.(el, { title });
    const header = tool;
    const importBtn = node(header, 'button', 'btn ghost sm', t(ctx, '导入演示稿', 'Import deck'));
    importBtn.onclick = importFile; importBtn.disabled = !ctx.app.writeFileScoped;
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
    function message(text, error = false) { status.textContent = text; status.dataset.error = String(error); }
    function resetControls() { for (const c of controls) c.dispose?.(); controls = []; for (const c of [...tool.querySelectorAll('.sc-control')]) c.remove(); }
    function control(type, label, value, options, onChange) {
      if (!ctx.ui?.mountControl) return;
      controls.push(ctx.ui.mountControl(node(tool, 'div', 'sc-control'), { type, label, value, options, onChange }));
    }
    function draw() {
      stage?.dispose(); stage = null; frame = null; space?.dispose?.(); space = null; viewport.replaceChildren(); resetControls();
      out.disabled = !deck || busy || !ctx.app.writeBytes;
      if (!deck) {
        if (ctx.ui?.mountEmptyState) space = ctx.ui.mountEmptyState(viewport, { icon: 'boxes', title: noDeck, line: intro });
        else node(viewport, 'p', undefined, localText(noDeck, appLocale(ctx)));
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
      const ws = deckWorkspace;
      stage = mountStage(ctx, frame, { deck, pageId: page.id, theme, locale,
        readShot: (block, mode, lang, signal) => windows.get(block, mode, lang, windowCache(ctx, ws, signal), { signal }),
        takeShot: ctx.app.writeBytes ? takeShot : undefined,
      });
      fit(); message(warnings(ctx, stage.warnings));
      const current = stage;
      void current.ready.then(() => { if (stage === current && stage.issues.length && !busy) message(stage.issues.map(e => localText(e, appLocale(ctx))).join(' · '), true); });
    }
    async function takeShot(block, mode, lang) {
      const ws = deckWorkspace;
      if (busy || syncWorkspace() || !same(ws, snapshot(ctx))) return;
      const operation = manual = new AbortController();
      const signal = AbortSignal.any([io.signal, operation.signal]);
      busy = true; out.disabled = true;
      message(t(ctx, `正在拍摄 ${block.id}…`, `Capturing ${block.id}…`));
      try {
        await windows.get(block, mode, lang, windowCache(ctx, ws, signal), { mode: 'retake', signal });
        if (!closed && manual === operation) { draw(); message(t(ctx, `已拍摄 ${block.id}。`, `Captured ${block.id}.`)); }
      } catch (e) {
        if (!closed && manual === operation) message(localText(e, appLocale(ctx)) || t(ctx, `拍摄 ${block.id} 失败。`, `Could not capture ${block.id}.`), true);
      } finally { if (manual === operation) { manual = undefined; busy = false; if (!closed) out.disabled = !deck || !ctx.app.writeBytes; } }
    }
    out.onclick = async () => {
      const changed = syncWorkspace();
      const ws = deckWorkspace;
      if (changed || (deck && !same(ws, snapshot(ctx)))) {
        view.invalidate(); message(t(ctx, '工作区已变更，请重新打开演示稿。', 'The workspace changed. Open the deck again.'), true); return;
      }
      if (busy || !deck || !ws) { if (!ws) message(t(ctx, '请先打开本地库中的演示稿。', 'Open a deck in a local vault first.'), true); return; }
      const operation = manual = new AbortController();
      busy = true; out.disabled = true;
      message(t(ctx, '正在生成原尺寸 2× PNG…', 'Rendering the native-size 2× PNG…'));
      try {
        const pageId = deck.pages[pageIndex].id;
        const path = exportPath(ws, deck.id, pageId, suffix());
        const png = await render(ctx, windows, { deck, pageId, theme, locale }, ws, path, AbortSignal.any([io.signal, operation.signal]));
        if (!closed && manual === operation) message(`${t(ctx, '已导出', 'Exported')} · ${png.width} × ${png.height} · ${path} ${warnings(ctx, png.warnings)}`);
      } catch (e) {
        if (!closed && manual === operation) message(localText(e, appLocale(ctx)) || t(ctx, '导出失败，未确认输出文件。请检查活动库和工作文件夹。', 'Export failed; no output was confirmed. Check the active vault and work folder.'), true);
      } finally { if (manual === operation) { manual = undefined; busy = false; if (!closed) out.disabled = !deck || !ctx.app.writeBytes; } }
    };
    const view = { invalidate() {
      manual?.abort(); manual = undefined; busy = false;
      void this.open(null);
    }, async open(id, keep = false) {
      const token = ++loading;
      if (!id) { deck = null; deckWorkspace = null; message(''); draw(); return; }
      try {
        const ws = workspace, gen = generation;
        const loaded = ws && await loadDeck(ctx, ws, id);
        if (closed || token !== loading || gen !== generation || !same(ws, snapshot(ctx))) return;
        if (!loaded) throw new Error('Not found');
        deck = loaded; deckWorkspace = ws;
        if (!keep) { pageIndex = 0; theme = locale = undefined; }
        pageIndex = Math.min(pageIndex, deck.pages.length - 1);
        draw();
      } catch {
        if (closed || token !== loading) return;
        deck = null; deckWorkspace = null; draw(); message(t(ctx, '无法打开这份演示稿，请检查 JSON 格式和文件名。', 'Could not open this deck. Check the JSON format and file name.'), true);
      }
    } };
    views.add(view); void refresh(); void view.open(active);
    startPoll();
    if (views.size === 1) {
      window.addEventListener('storage', checkWorkspace); window.addEventListener('focus', checkWorkspace);
      watchTimer = setInterval(checkWorkspace, 250);
    }
    const unsub = ctx.subscribeLocale?.(() => { importBtn.textContent = t(ctx, '导入演示稿', 'Import deck'); out.textContent = t(ctx, '导出 PNG', 'Export PNG'); draw(); });
    return () => { closed = true; io.abort(); views.delete(view); if (!views.size) stopWatching(); observer.disconnect(); unsub?.(); stage?.dispose(); space?.dispose?.(); resetControls(); head?.dispose?.(); root.remove(); };
  } });
  function stopWatching() {
    if (watchTimer === undefined) return;
    clearInterval(watchTimer); watchTimer = undefined;
    window.removeEventListener('storage', checkWorkspace); window.removeEventListener('focus', checkWorkspace);
  }
  // Without a view, watch the vault slowly: it may be restored after start-up, or switched.
  const backgroundWatch = director ? setInterval(checkWorkspace, 2000) : undefined;
  if (director) checkWorkspace();
  return () => { stopped = true; clearTimeout(refreshTimer); clearInterval(backgroundWatch); stopWatching(); stopPoll(); vaultEvents?.(); };
}
