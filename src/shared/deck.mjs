export const FORMATS = Object.freeze({ '3:4': [1080, 1440], '16:9': [1920, 1080], '1:1': [1080, 1080] });
export const COMPONENTS = Object.freeze([
  { id: 'markdown-editor', dataKind: 'markdown', export: 'dom' },
  { id: 'markdown', dataKind: 'markdown', export: 'dom' },
  { id: 'chat-box', dataKind: 'prompt', export: 'dom' },
  { id: 'table', dataKind: 'table', export: 'dom' },
  { id: 'board', dataKind: 'board', export: 'preview-only', reason: 'Live whiteboard canvas is not supported by the v1 PNG backend.' },
  { id: 'chat', export: 'unavailable', reason: 'Requires a real engine conversation; no inline messages API.' },
  { id: 'record', export: 'unavailable', reason: 'Requires a database row in the active vault; no inline record API.' },
]);
const catalog = new Map(COMPONENTS.map((x) => [x.id, x]));
export const isId = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(s);
export const STAGE_CODES = Object.freeze(['unsupported', 'invalid', 'denied', 'busy', 'fixture-invalid', 'plugin-missing', 'timeout', 'closed', 'error', 'window-size', 'window-not-captured']);
export const MAX_RENDER_BUDGET = 300_000;
export const renderBudget = page => {
  // A shot: open the stage (~10 s), setup, the planned holds, plus ~3 s for each step the stage acts out, then encode.
  if (page.kind === 'shot') return Math.min(MAX_RENDER_BUDGET, 60_000 + 4_000 * ((page.setup?.length ?? 0) + page.steps.length) + 2 * shotLength(page));
  const windows = page.blocks.filter(b => b.kind === 'window');
  // Every page opens a demo stage to be drawn in (present.mjs); each window block opens one more first.
  return Math.min(MAX_RENDER_BUDGET, 75_000 + windows.reduce((ms, b) => ms + 45_000 + 17_000 * b.steps.length, 0));
};
export function deckFilename(id) {
  if (!isId(id)) throw new Error('Invalid deck ID');
  return `${id}.showcase.json`;
}
export const localText = (value, locale) => typeof value === 'string' ? value : value?.[locale] ?? value?.en ?? value?.zh ?? '';
export function pngSize(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!(bytes instanceof Uint8Array) || bytes.length < 33 || signature.some((n, i) => bytes[i] !== n)) throw new Error('Invalid PNG signature');
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(8) !== 13 || v.getUint32(12) !== 0x49484452) throw new Error('Invalid PNG IHDR');
  const width = v.getUint32(16), height = v.getUint32(20);
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff) throw new Error('Invalid PNG dimensions');
  return { width, height };
}

function need(value, at, rule) { if (!value) throw new Error(`${at}: ${rule}`); }
const object = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && [Object.prototype, null].includes(Object.getPrototypeOf(x));
function fields(x, required, optional, at) {
  need(object(x), at, 'expected an object');
  need(required.every((k) => Object.hasOwn(x, k)), at, `required fields: ${required.join(', ')}`);
  need(Object.keys(x).every((k) => required.includes(k) || optional.includes(k)), at, 'unknown field');
}
function choice(x, values, at) { need(values.includes(x), at, `expected ${values.join(' | ')}`); }
function number(x, min, max, at, integer = true) {
  need(Number.isFinite(x) && (!integer || Number.isInteger(x)) && x >= min && x <= max, at, `expected ${integer ? 'integer' : 'number'} ${min}..${max}`);
}

// Use the same conservative check in Node and the renderer. Unknown named
// entities are rejected rather than relying on two different HTML parsers.
const entities = new Map(Object.entries({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  lsqb: '[', lbrack: '[', rsqb: ']', rbrack: ']', colon: ':', tab: '\t', newline: '\n', bsol: '\\' }));
function markdownProbe(input, at) {
  let value = input;
  for (let pass = 0; pass < 8; pass++) {
    const next = value.normalize('NFKC').replace(/\p{Cf}/gu, '')
      .replace(/&#(x[0-9a-f]+|[0-9]+);?|&([a-z][a-z0-9]*);|&(amp|lt|gt|quot|nbsp)(?![\w;])/giu, (_, code, named, legacy) => {
        if (code) {
          const n = /^x/iu.test(code) ? parseInt(code.slice(1), 16) : Number(code);
          return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\ufffd';
        }
        const decoded = entities.get((named ?? legacy).toLowerCase());
        need(decoded !== undefined, at, 'unsupported HTML entity in demo Markdown');
        return decoded;
      });
    if (next === value) return next;
    value = next;
  }
  throw new Error(`${at}: nested Markdown entities exceed the validation limit`);
}
function text(x, at, max, markdown = false) {
  need(typeof x === 'string' && x.length <= max && !/[\x00-\x08\x0B\x0C\x0E-\x1F]/u.test(x), at, 'invalid or too long text');
  // The embedded renderer can otherwise resolve wikilinks and assets against the real vault.
  if (markdown) need(!/[\[\]]|<\/?[a-z!]|\b(?:https?|file|amadeus-asset|data)\s*:/iu.test(markdownProbe(x, at)), at,
    'square brackets, file references, links, HTML and embedded assets are not allowed in demo Markdown');
}
function localized(x, at, max, markdown = false) {
  if (typeof x === 'string') return text(x, at, max, markdown);
  fields(x, ['zh', 'en'], [], at);
  for (const k of ['zh', 'en']) text(x[k], `${at}.${k}`, max, markdown);
}
function items(x, max, at, min = 0) { need(Array.isArray(x) && x.length >= min && x.length <= max, at, `expected ${min}–${max} items`); }
function unique(x, seen, at) { need(isId(x) && !seen.has(x), at, 'invalid or duplicate ID'); seen.add(x); }
function color(x, at) { need(typeof x === 'string' && /^#[0-9a-f]{6}$/iu.test(x), at, 'expected a #RRGGBB color'); }

function validateData(d, at) {
  need(object(d), at, 'expected a data object');
  switch (d.kind) {
    case 'markdown': case 'prompt':
      fields(d, ['kind', 'zh', 'en'], [], at);
      for (const l of ['zh', 'en']) text(d[l], `${at}.${l}`, 6000, d.kind === 'markdown');
      break;
    case 'table': {
      fields(d, ['kind', 'columns', 'rows'], [], at);
      items(d.columns, 12, `${at}.columns`, 1); items(d.rows, 40, `${at}.rows`);
      const cols = new Set(), rows = new Set();
      for (const c of d.columns) {
        fields(c, ['id', 'title'], ['width'], at); unique(c.id, cols, `${at}.column.id`);
        localized(c.title, `${at}.${c.id}.title`, 80);
        if (Object.hasOwn(c, 'width')) number(c.width, 64, 800, `${at}.${c.id}.width`);
      }
      for (const r of d.rows) {
        fields(r, ['id', 'cells'], [], at); unique(r.id, rows, `${at}.row.id`);
        need(object(r.cells), at, 'expected cells object');
        for (const [k, v] of Object.entries(r.cells)) {
          need(cols.has(k), at, 'unknown column ID');
          if (!Number.isFinite(v) && typeof v !== 'boolean') localized(v, `${at}.${r.id}.${k}`, 180);
        }
      }
      break;
    }
    case 'board': {
      fields(d, ['kind', 'elements'], ['viewport'], at);
      items(d.elements, 60, at, 1);
      const ids = new Set();
      for (const e of d.elements) {
        fields(e, ['id', 'type', 'x', 'y', 'width', 'height', 'stroke'], ['fill'], at);
        unique(e.id, ids, `${at}.element.id`); choice(e.type, ['rectangle', 'ellipse', 'diamond'], at);
        for (const k of ['x', 'y']) number(e[k], -5000, 5000, at);
        for (const k of ['width', 'height']) number(e[k], 1, 5000, at);
        color(e.stroke, at); if (Object.hasOwn(e, 'fill')) color(e.fill, at);
      }
      if (Object.hasOwn(d, 'viewport')) {
        fields(d.viewport, ['scrollX', 'scrollY', 'zoom'], [], at);
        for (const k of ['scrollX', 'scrollY']) number(d.viewport[k], -5000, 5000, at, false);
        number(d.viewport.zoom, 0.1, 4, at, false);
      }
      break;
    }
    default: throw new Error(`${at}: unknown data kind`);
  }
}

const stageString = (value, max, at, blank = false) => need(typeof value === 'string' && value.length <= max && (blank || value.trim()) && !value.includes('\0'), at, 'invalid stage string');

function validateStageSetup(s, at) {
  fields(s, ['fixture', 'plugins'], ['engine', 'clock'], at);
  need(isId(s.fixture), `${at}.fixture`, 'use a bare fixture name, not a path');
  items(s.plugins, 16, `${at}.plugins`);
  const plugins = new Set();
  for (const id of s.plugins) unique(id, plugins, `${at}.plugins`);
  if (Object.hasOwn(s, 'engine')) choice(s.engine, ['none', 'scripted'], `${at}.engine`);
  if (s.plugins.includes('forsion-calendar')) need(s.engine === 'scripted', `${at}.engine`, 'personal calendar needs scripted');
  if (Object.hasOwn(s, 'clock')) {
    const m = typeof s.clock === 'string' && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/u.exec(s.clock);
    const d = m && new Date(`${s.clock}:00Z`);
    need(d && Number.isFinite(+d) && d.toISOString().slice(0, 16) === s.clock, `${at}.clock`, 'expected a valid YYYY-MM-DDTHH:mm local time');
  }
}

// Shot steps may also say how long to linger after the step (hold, ms) and whether to leave it out of the video (cut).
function validateSteps(steps, at, max, shot = false) {
  items(steps, max, at);
  const extra = shot ? ['hold', 'cut'] : [];
  for (const [i, step] of steps.entries()) {
    const spot = `${at}[${i}]`;
    switch (step?.action) {
      case 'space': case 'command':
        fields(step, ['action', 'id'], extra, spot); stageString(step.id, 200, spot); break;
      case 'click':
        fields(step, ['action', 'target'], extra, spot); stageString(step.target, 500, spot); break;
      case 'type':
        fields(step, ['action', 'text'], ['target', 'append', ...extra], spot); stageString(step.text, 4000, spot, true);
        if (Object.hasOwn(step, 'target')) stageString(step.target, 500, spot);
        if (Object.hasOwn(step, 'append')) need(typeof step.append === 'boolean', spot, 'append must be boolean');
        break;
      case 'press':
        fields(step, ['action', 'key'], extra, spot); stageString(step.key, 60, spot); break;
      case 'scroll':
        fields(step, ['action', 'dy'], ['target', ...extra], spot); number(step.dy, -5000, 5000, spot);
        if (Object.hasOwn(step, 'target')) stageString(step.target, 500, spot);
        break;
      case 'wait':
        need(shot, spot, 'wait is only for shot pages');
        // A wait only lingers; leaving it out of the video means not writing it.
        fields(step, ['action', 'ms'], [], spot); number(step.ms, 100, 10_000, spot); break;
      default: throw new Error(`${spot}: unknown stage action`);
    }
    if (Object.hasOwn(step, 'hold')) number(step.hold, 0, 5000, `${spot}.hold`);
    if (Object.hasOwn(step, 'cut')) need(typeof step.cut === 'boolean', `${spot}.cut`, 'cut must be boolean');
  }
}

function validateWindow(b, at, base) {
  fields(b, [...base, 'stage', 'steps'], ['label', 'capture'], at);
  if (Object.hasOwn(b, 'label')) localized(b.label, `${at}.label`, 120);
  validateStageSetup(b.stage, `${at}.stage`);
  validateSteps(b.steps, `${at}.steps`, 20);
  if (Object.hasOwn(b, 'capture')) {
    fields(b.capture, ['selector'], [], `${at}.capture`);
    stageString(b.capture.selector, 500, `${at}.capture.selector`);
  }
}

// A shot page is a short video of one real Forsion window acting out a flow in the demo stage (third round).
export const SHOT_WINDOW = Object.freeze([1440, 900]);
// A try_steps screenshot is a preview for the Agent, not an export: at most 1280 CSS px wide at 1x, so viewing it
// adds little to the conversation (11-26: four 2x previews pushed one request past the cloud timeout).
export const TRY_SHOT_MAX = 1280;
export function tryShotSize(window = SHOT_WINDOW) {
  const [w, h] = window;
  const scale = Math.min(1, TRY_SHOT_MAX / w);
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}
export const MAX_SHOT_MS = 60_000;
function validateShot(p, at) {
  fields(p, ['id', 'kind', 'theme', 'locale', 'stage', 'steps'], ['title', 'window', 'setup', 'cursor'], 'page');
  choice(p.theme, ['light', 'dark'], `${at}.theme`); choice(p.locale, ['zh', 'en'], `${at}.locale`);
  if (Object.hasOwn(p, 'title')) localized(p.title, `${at}.title`, 120);
  if (Object.hasOwn(p, 'window')) {
    items(p.window, 2, `${at}.window`, 2);
    number(p.window[0], 640, 1920, `${at}.window`); number(p.window[1], 480, 1200, `${at}.window`);
  }
  if (Object.hasOwn(p, 'cursor')) need(typeof p.cursor === 'boolean', `${at}.cursor`, 'cursor must be boolean');
  validateStageSetup(p.stage, `${at}.stage`);
  if (Object.hasOwn(p, 'setup')) validateSteps(p.setup, `${at}.setup`, 20);
  validateSteps(p.steps, `${at}.steps`, 40, true);
  need(p.steps.length > 0, `${at}.steps`, 'a shot needs at least one step');
  need(shotLength(p) <= MAX_SHOT_MS, `${at}.steps`, `holds and waits add up to more than ${MAX_SHOT_MS / 1000} seconds; split the shot`);
}
export const isShot = (page) => page?.kind === 'shot';
// Default 900 ms: a click needs about that long for the pointer to glide over and the click ring to fade.
export const shotHold = (step) => step.hold ?? (step.action === 'wait' ? 0 : 900);
// Where the host can pause, the recording pauses this long after a step starts. The hold timer starts when the step is
// sent, before the stage acts, so a short hold could cut the action itself: a click shows at least 800 ms (pointer glide
// + click ring), other steps 300 ms.
export const shotShown = (step) => Math.max(shotHold(step), step.action === 'click' ? 800 : 300);
// The planned lingering time (holds + waits), not the time the stage takes to act.
export const shotLength = (page) => page.steps.reduce((ms, s) => ms + shotHold(s) + (s.action === 'wait' ? s.ms : 0), 1200);

export function validateDeck(deck) {
  fields(deck, ['version', 'id', 'title', 'data', 'pages'], [], 'deck');
  need(deck.version === 1 && isId(deck.id), 'deck', 'expected version 1 and a valid ID');
  localized(deck.title, 'deck.title', 120);
  need(object(deck.data) && Object.keys(deck.data).length <= 64, 'deck.data', 'expected at most 64 named data items');
  for (const [key, value] of Object.entries(deck.data)) {
    need(isId(key), 'deck.data', 'invalid data ID'); validateData(value, `data.${key}`);
  }
  items(deck.pages, 30, 'deck.pages', 1);
  const pageIds = new Set();
  for (const p of deck.pages) {
    need(object(p), 'page', 'expected an object');
    if (p.kind === 'shot') { unique(p.id, pageIds, 'page.id'); validateShot(p, `page.${p.id}`); continue; }
    fields(p, ['id', 'format', 'theme', 'locale', 'blocks'], ['title'], 'page');
    unique(p.id, pageIds, 'page.id'); const at = `page.${p.id}`;
    choice(p.format, Object.keys(FORMATS), `${at}.format`);
    choice(p.theme, ['light', 'dark'], `${at}.theme`); choice(p.locale, ['zh', 'en'], `${at}.locale`);
    if (Object.hasOwn(p, 'title')) localized(p.title, `${at}.title`, 120);
    const [w, h] = FORMATS[p.format];
    items(p.blocks, 32, `${at}.blocks`, 1);
    const blockIds = new Set();
    for (const b of p.blocks) {
      need(object(b), at, 'invalid block'); unique(b.id, blockIds, `${at}.block.id`);
      const spot = `${at}.${b.id}`, base = ['id', 'kind', 'box'];
      items(b.box, 4, `${spot}.box`, 4);
      const [x, y, bw, bh] = b.box;
      number(x, 0, w - 1, spot); number(y, 0, h - 1, spot); number(bw, 1, w - x, spot); number(bh, 1, h - y, spot);
      if (b.kind === 'window') validateWindow(b, spot, base);
      else if (b.kind === 'background') {
        fields(b, [...base, 'style'], [], spot); choice(b.style, ['paper', 'mist', 'ink'], spot);
      } else if (b.kind === 'text') {
        fields(b, [...base, 'text'], ['size', 'align', 'style'], spot); localized(b.text, spot, 1000);
        if (Object.hasOwn(b, 'size')) number(b.size, 16, 144, spot);
        if (Object.hasOwn(b, 'align')) choice(b.align, ['left', 'center', 'right'], spot);
        if (Object.hasOwn(b, 'style')) choice(b.style, ['headline', 'eyebrow', 'body', 'caption'], spot);
      } else if (b.kind === 'concept' || b.kind === 'native') {
        const native = b.kind === 'native';
        fields(b, [...base, 'data', native ? 'component' : 'style'], ['label'], spot);
        if (Object.hasOwn(b, 'label')) localized(b.label, spot, 80);
        need(isId(b.data) && Object.hasOwn(deck.data, b.data), spot, 'unknown data reference');
        const d = deck.data[b.data];
        if (native) {
          const c = catalog.get(b.component);
          need(c && c.export !== 'unavailable' && c.dataKind === d.kind, spot, 'unavailable component or incompatible data kind');
        } else {
          choice(b.style, ['dark-code', 'plain'], spot);
          need(d.kind === 'markdown' || d.kind === 'prompt', spot, 'concept cards need markdown or prompt data');
        }
      } else throw new Error(`${spot}: unknown block kind`);
    }
  }
  return deck;
}
