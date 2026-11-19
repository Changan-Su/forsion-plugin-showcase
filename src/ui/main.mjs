import css from './stage.css';
import { FORMATS, isId, localText, pngSize } from '../shared/deck.mjs';
import { capturePng } from './capture.mjs';
import { availableComponents, mountStage, node, tr } from './stage.mjs';
import { decodeResult, exportPath, importDeck, isOutput, keyOf, listDecks, loadDeck, same, snapshot, writePng } from './workspace.mjs';

const title = { zh: '演示工作室', en: 'Showcase' };
const intro = { zh: '导入演示稿 JSON，或请演示导演新建一份。', en: 'Import a demo deck JSON or ask the Showcase Director to make one.' };
const noDeck = { zh: '还没有演示稿', en: 'No demo decks yet' };
const suffix = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
const appLocale = ctx => ctx.getLocale?.() === 'en' ? 'en' : 'zh';
const t = (ctx, zh, en) => tr(appLocale(ctx), zh, en);
const warnings = (ctx, codes) => [
  codes?.includes('host-theme-mismatch') && t(ctx, '舞台明暗与宿主不同；原生组件仍跟随宿主。', 'Stage and host appearance differ; native components keep the host appearance.'),
  codes?.includes('host-locale-mismatch') && t(ctx, '稿件语言与宿主不同；原生控件文案仍跟随宿主。', 'Deck and host languages differ; native controls keep the host language.'),
].filter(Boolean).join(' ');

async function render(ctx, options, ws, output, signal, deadlineAt) {
  const host = node(document.body, 'div', 'sc-offscreen');
  host.setAttribute('aria-hidden', 'true'); host.inert = true;
  let stage;
  try {
    stage = mountStage(ctx, host, { ...options, capture: true });
    const png = await capturePng(stage, { signal });
    await writePng(ctx, ws, output, png, { signal, deadlineAt });
    return png;
  } finally { stage?.dispose(); host.remove(); }
}

function pollEngine(ctx) {
  const controller = new AbortController();
  let workerId, timer, started = false, idle = 0;
  const request = (path, body, signal) => ctx.tangu.request('showcase-engine', path, { method: 'POST', body, signal });
  async function tick() {
    if (controller.signal.aborted) return;
    let interval = 1250;
    try {
      const ws = snapshot(ctx);
      if (!ws?.workPath || !ctx.app.writeBytes || typeof ctx.tangu?.request !== 'function') { interval = 2500; return; }
      const { job } = await request('/poll', { ...ws, workerId, components: availableComponents(ctx) }, AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]));
      idle = 0;
      if (!job || controller.signal.aborted) return;
      const r = { workerId, id: job.id, lease: job.lease, root: ws.root, workFolder: ws.workFolder };
      try {
        if (!Number.isFinite(job.deadlineAt) || job.deadlineAt <= Date.now() || job.deadlineAt - Date.now() > 32_000 ||
          !same(ws, snapshot(ctx)) || job.output !== exportPath(ws, job.deck.id, job.pageId, job.id) ||
          ![undefined, 'light', 'dark'].includes(job.theme) || ![undefined, 'zh', 'en'].includes(job.locale)) throw new Error('Invalid render task or workspace changed');
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, job.deadlineAt - Date.now()))]);
        const png = await render(ctx, job, ws, job.output, signal, job.deadlineAt);
        Object.assign(r, { ok: true, warnings: png.warnings });
      } catch (err) {
        Object.assign(r, { ok: false, error: err?.en ?? 'The desktop could not export this page. Check the active vault and native blocks.' });
      }
      if (!controller.signal.aborted) await request('/finish', r, AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]));
    } catch { interval = Math.min(10_000, 1500 * 2 ** Math.min(++idle, 3)); }
    finally { if (!controller.signal.aborted) timer = setTimeout(tick, interval); }
  }
  return { start() { if (!started) { workerId = suffix(); started = true; void tick(); } }, stop() { clearTimeout(timer); controller.abort(); } };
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

export function activate(ctx) {
  ctx.addStyle?.(css);
  registerCard(ctx);
  const poll = pollEngine(ctx);
  const subscribers = new Set(), views = new Set();
  let list = [], active = null, workspace = null, generation = 0, refreshTimer, pendingRefresh = false, stopped = false;
  async function refresh() {
    if (stopped) return;
    if (pendingRefresh) { schedule(); return; }
    pendingRefresh = true;
    const ws = snapshot(ctx);
    if (!same(ws, workspace)) {
      workspace = ws; list = []; active = null; generation++;
      for (const v of views) v.open(null);
    }
    const gen = generation;
    try {
      const next = await listDecks(ctx, ws);
      if (!stopped && gen === generation) { list = next; for (const cb of subscribers) cb(); if (active && !next.some(d => d.id === active)) select(null); }
    } catch { /* Keep the last list if the underlying index temporarily stopped. */ }
    finally { pendingRefresh = false; }
  }
  function schedule() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 200); }
  function select(id) { active = id; for (const v of views) void v.open(id); }
  function importFile() {
    const file = document.createElement('input'); file.type = 'file'; file.accept = '.json,application/json';
    const ws = snapshot(ctx);
    file.addEventListener('change', async () => {
      try {
        if (!file.files?.length || stopped) return;
        const deck = await importDeck(ctx, ws, file.files[0]);
        await refresh(); select(deck.id);
      } catch (err) {
        ctx.notify?.(t(ctx, '导入失败：请检查稿件格式、是否有重名稿，以及是否已打开本地库。', 'Import failed. Check the deck format, duplicate IDs, and the active local vault.'));
        console.warn('Showcase import:', err?.message);
      }
    }, { once: true });
    file.click();
  }
  const vaultEvents = ctx.app.onVaultEvent?.(events => {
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
    open(item) { if (isId(item.key)) { select(item.key); if (!views.size) ctx.openView?.('stage'); } },
  });
  ctx.registerCommand?.({ id: 'showcase-open', title, run: () => ctx.openView('stage') });
  ctx.registerView({ id: 'stage', title, mount(el) {
    poll.start();
    const root = node(el, 'div', 'sc-view');
    const tool = node(root, 'div', 'sc-toolbar');
    const status = node(root, 'div', 'sc-status'); status.setAttribute('role', 'status');
    const viewport = node(root, 'div', 'sc-viewport');
    const io = new AbortController();
    let frame, stage, deck, pageIndex = 0, theme, locale, closed = false, loading = 0, busy = false, controls = [], space;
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
      stage = mountStage(ctx, frame, { deck, pageId: page.id, theme, locale });
      fit(); message(warnings(ctx, stage.warnings));
      const current = stage;
      void current.ready.then(() => { if (stage === current && stage.issues.length && !busy) message(stage.issues.map(e => localText(e, appLocale(ctx))).join(' · '), true); });
    }
    out.onclick = async () => {
      const ws = snapshot(ctx);
      if (busy || !deck || !ws) { if (!ws) message(t(ctx, '请先打开本地活动库。', 'Open a local vault first.'), true); return; }
      busy = true; out.disabled = true;
      message(t(ctx, '正在生成原尺寸 2× PNG…', 'Rendering the native-size 2× PNG…'));
      try {
        const pageId = deck.pages[pageIndex].id;
        const path = exportPath(ws, deck.id, pageId, suffix());
        const png = await render(ctx, { deck, pageId, theme, locale }, ws, path, io.signal);
        if (!closed) message(`${t(ctx, '已导出', 'Exported')} · ${png.width} × ${png.height} · ${path} ${warnings(ctx, png.warnings)}`);
      } catch (e) {
        if (!closed) message(localText(e, appLocale(ctx)) || t(ctx, '导出失败，未确认输出文件。请检查活动库和工作文件夹。', 'Export failed; no output was confirmed. Check the active vault and work folder.'), true);
      } finally { busy = false; if (!closed) out.disabled = !deck || !ctx.app.writeBytes; }
    };
    const view = { async open(id, keep = false) {
      const token = ++loading;
      if (!id) { deck = null; message(''); draw(); return; }
      try {
        const ws = snapshot(ctx);
        const loaded = ws && await loadDeck(ctx, ws, id);
        if (closed || token !== loading) return;
        if (!loaded) throw new Error('Not found');
        deck = loaded;
        if (!keep) { pageIndex = 0; theme = locale = undefined; }
        pageIndex = Math.min(pageIndex, deck.pages.length - 1);
        draw();
      } catch {
        if (closed || token !== loading) return;
        deck = null; draw(); message(t(ctx, '无法打开这份演示稿，请检查 JSON 格式和文件名。', 'Could not open this deck. Check the JSON format and file name.'), true);
      }
    } };
    views.add(view); void refresh(); void view.open(active);
    const unsub = ctx.subscribeLocale?.(() => { importBtn.textContent = t(ctx, '导入演示稿', 'Import deck'); out.textContent = t(ctx, '导出 PNG', 'Export PNG'); draw(); });
    return () => { closed = true; io.abort(); views.delete(view); observer.disconnect(); unsub?.(); stage?.dispose(); space?.dispose?.(); resetControls(); head?.dispose?.(); root.remove(); };
  } });
  return () => { stopped = true; clearTimeout(refreshTimer); poll.stop(); vaultEvents?.(); };
}
