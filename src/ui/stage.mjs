import { FORMATS, localText, validateDeck } from '../shared/deck.mjs';
import { canStage } from './window.mjs';

export const tr = (locale, zh, en) => locale === 'en' ? en : zh;
export function node(parent, tag, className, text) {
  const el = parent.ownerDocument.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  parent.append(el);
  return el;
}

export const nativeMounts = {
  'markdown-editor': [ctx => ctx.ui?.mountMarkdownEditor, (ctx, el, d, l) => ctx.ui.mountMarkdownEditor(el, {
    value: localText(d, l), vault: false, readOnly: true, modes: false, label: tr(l, '演示笔记', 'Demo note'),
  }), el => el.querySelector('.ProseMirror, [contenteditable], .md-body')],
  markdown: [ctx => ctx.ui?.mountMarkdown,
    (ctx, el, d, l) => ctx.ui.mountMarkdown(el, { markdown: localText(d, l) }), el => el.querySelector('.md-body') || el.firstElementChild],
  'chat-box': [ctx => ctx.ui?.mountChatBox, (ctx, el, d, l) => ctx.ui.mountChatBox(el, {
    value: localText(d, l), modelPicker: false, onSubmit: () => false,
    label: tr(l, '演示提示词', 'Demo prompt'), placeholder: tr(l, '演示提示词', 'Demo prompt'),
  }), el => el.querySelector('textarea, [contenteditable], [role="textbox"]')],
  table: [ctx => ctx.table?.mount, (ctx, el, d, l, _theme, _ready, block) => ctx.table.mount(el, {
    id: `showcase-${block.id}`, empty: tr(l, '暂无演示行', 'No demo rows'),
    columns: d.columns.map(c => ({ key: c.id, label: localText(c.title, l), kind: 'text', ...(c.width ? { width: c.width } : {}) })),
    rows: d.rows.map(row => ({ id: row.id, cells: Object.fromEntries(Object.entries(row.cells).map(([id, val]) =>
      [id, { text: typeof val === 'object' ? localText(val, l) : String(val) }])) })),
  }), el => el.querySelector('table, [role="grid"], [role="table"]') || (el.textContent.trim() ? el.firstElementChild : null)],
  board: [ctx => ctx.ui?.mountBoard, (ctx, el, d, _l, theme, ready) => ctx.ui.mountBoard(el, {
    scene: { elements: d.elements.map((shape, index) => ({
      id: shape.id, type: shape.type, x: shape.x, y: shape.y, width: shape.width, height: shape.height,
      angle: 0, strokeColor: shape.stroke, backgroundColor: shape.fill ?? 'transparent', fillStyle: 'solid',
      strokeWidth: 3, strokeStyle: 'solid', roughness: 0, opacity: 100, groupIds: [], frameId: null,
      roundness: null, seed: 213 + index, version: 1, versionNonce: 213 + index, index: null,
      isDeleted: false, boundElements: null, updated: 1, link: null, locked: true,
    })) },
    viewport: d.viewport ?? { scrollX: 0, scrollY: 0, zoom: 1 }, tool: 'selection', theme, onReady: ready,
  }), null],
};
export const availableComponents = ctx => Object.entries(nativeMounts).filter(([, adapter]) => typeof adapter[0](ctx) === 'function').map(([id]) => id);

const embeddedPng = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

function waitFor(element, predicate, signal, timeout = 5200) {
  if (signal.aborted) return Promise.resolve(false);
  if (predicate(element)) return Promise.resolve(true);
  return new Promise(resolve => {
    const stop = (ok) => { observer.disconnect(); clearTimeout(timer); signal.removeEventListener('abort', abort); resolve(ok); };
    const abort = () => stop(false);
    const observer = new MutationObserver(() => { if (predicate(element)) stop(true); });
    const timer = setTimeout(() => stop(false), timeout);
    signal.addEventListener('abort', abort, { once: true });
    observer.observe(element, { childList: true, attributes: true, subtree: true });
  });
}

export function mountStage(ctx, parent, { deck, pageId, theme, locale, capture = false, shots, readShot, takeShot }) {
  validateDeck(deck);
  const page = deck.pages.find(p => p.id === pageId);
  if (!page) throw new Error('Page not found');
  theme ??= page.theme; locale ??= page.locale;
  const [width, height] = FORMATS[page.format];
  const element = node(parent, 'article', 'sc-stage');
  Object.assign(element.style, { width: `${width}px`, height: `${height}px` });
  // Both panels scale from the same 1080px design width in preview and export.
  element.style.setProperty('--sc-format-scale', String(width / FORMATS['3:4'][0]));
  element.dataset.theme = theme;
  element.lang = locale === 'zh' ? 'zh-CN' : 'en';
  element.setAttribute('aria-label', localText(page.title ?? deck.title, locale));
  const warnings = [], issues = [], mounts = [], pending = [];
  const abort = new AbortController();
  function issue(b, el, code, zh, en) {
    const value = { id: b.id, code, zh: `${b.id}：${zh}`, en: `${b.id}: ${en}` };
    if (abort.signal.aborted) return;
    issues.push(value);
    if (el && !capture) node(el, 'div', 'sc-problem', localText(value, ctx.getLocale?.() === 'en' ? 'en' : 'zh'));
  }
  for (const b of page.blocks) {
    const el = node(element, 'section', `sc-block sc-${b.kind}`);
    el.dataset.block = b.id;
    const [left, top, w, h] = b.box;
    Object.assign(el.style, { left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px` });
    if (b.kind === 'window') {
      const label = localText(b.label ?? b.id, locale);
      const uiLang = ctx.getLocale?.() === 'en' ? 'en' : 'zh';
      const image = node(el, 'img', 'sc-window-image');
      image.alt = label;
      if (b.capture) image.classList.add('sc-window-crop');
      if (!capture) image.hidden = true;
      const empty = capture ? null : node(el, 'div', 'sc-window-empty', label);
      const button = !capture && canStage(ctx) && takeShot && node(el, 'button', 'btn sm sc-window-shot', tr(uiLang, '拍一张', 'Take a shot'));
      if (button) {
        button.setAttribute('aria-label', tr(uiLang, `拍一张：${label}`, `Take a shot: ${label}`));
        button.onclick = () => takeShot(b, theme, locale);
      }
      pending.push((async () => {
        try {
          const bytes = capture ? shots?.get(b.id) : await readShot?.(b, theme, locale, abort.signal);
          if (abort.signal.aborted || (!bytes && !capture)) return;
          if (!bytes) throw new Error('Missing captured PNG');
          const blob = new Blob([bytes], { type: 'image/png' });
          if (capture) {
            const url = await embeddedPng(blob);
            if (abort.signal.aborted) return;
            image.src = url;
          } else {
            const url = URL.createObjectURL(blob);
            mounts.push({ dispose: () => URL.revokeObjectURL(url) });
            image.src = url;
          }
          await image.decode();
          if (abort.signal.aborted) return;
          image.hidden = false;
          empty?.remove();
        } catch (error) {
          issue(b, empty, error.code ?? 'error', error.zh ?? '截图读不出来，请重拍。', error.en ?? 'Could not load the screenshot. Take it again.');
          if (button && ['unsupported', 'window-size'].includes(error.code)) button.remove();
        }
      })());
      continue;
    }
    if (b.kind === 'background') el.classList.add(`sc-bg-${b.style}`);
    if (b.kind === 'text') {
      el.classList.add(`sc-text-${b.style ?? 'body'}`); el.textContent = localText(b.text, locale);
      if (b.size) el.style.fontSize = `${b.size}px`;
      if (b.align) el.style.textAlign = b.align;
    }
    if (b.kind === 'concept') {
      el.classList.add(`sc-concept-${b.style}`);
      const data = deck.data[b.data];
      const panel = node(el, 'div', 'sc-concept-content sc-panel-content');
      node(panel, 'span', 'sc-tag', b.label ? localText(b.label, locale) : data.kind === 'markdown' ? 'MARKDOWN' : tr(locale, '演示提示词', 'PROMPT'));
      node(panel, 'pre', 'sc-code', localText(data, locale));
    }
    if (b.kind !== 'native') continue;
    el.dataset.component = b.component;
    if (b.label) node(el, 'span', 'sc-tag', localText(b.label, locale));
    const slot = node(el, 'div', 'sc-native-inner');
    const adapter = nativeMounts[b.component];
    if (capture && b.component === 'board') {
      issue(b, slot, 'preview-only', '白板含实时画布，v1 只能预览，未写入 PNG。', 'Live whiteboards are preview-only in v1. No PNG was written.');
      continue;
    }
    if (!adapter || typeof adapter[0](ctx) !== 'function') {
      issue(b, slot, 'unavailable', `宿主缺少原生组件 ${b.component}。`, `Native component ${b.component} is not available.`);
      continue;
    }
    try {
      const mount = node(slot, 'div', b.component === 'board' ? 'sc-native-mount' : 'sc-native-mount sc-panel-content');
      const handle = adapter[1](ctx, mount, deck.data[b.data], locale, theme, () => { slot.dataset.ready = 'yes'; }, b);
      if (!handle?.dispose) throw new Error('Missing native handle');
      mounts.push(handle);
      pending.push(waitFor(slot, adapter[2] ?? (el => el.dataset.ready === 'yes'), abort.signal).then(ok => {
        if (!ok) issue(b, slot, 'not-ready', `原生组件 ${b.component} 未能就绪。`, `Native component ${b.component} did not become ready.`);
        else slot.dataset.ready = 'yes';
      }));
    } catch {
      issue(b, slot, 'mount-failed', `原生组件 ${b.component} 挂载失败。`, `Failed to mount native component ${b.component}.`);
    }
  }
  if (page.blocks.some(b => b.kind === 'native' && b.component !== 'board')) {
    const root = element.ownerDocument.documentElement;
    const hostMode = root.dataset.mode === 'dark' ? 'dark' : 'light';
    const hostLocale = ctx.getLocale?.() === 'en' ? 'en' : 'zh';
    if (hostMode !== theme) warnings.push('host-theme-mismatch');
    if (hostLocale !== locale) warnings.push('host-locale-mismatch');
  }
  return {
    element, width, height, issues, warnings,
    ready: Promise.all(pending),
    dispose() { if (abort.signal.aborted) return; abort.abort(); for (const h of mounts.reverse()) { try { h.dispose(); } catch { /* keep releasing the other mounts */ } } element.remove(); },
  };
}
