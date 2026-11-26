import { toCanvas } from 'html-to-image';
import { pngSize } from '../shared/deck.mjs';
import { inspectLayout } from './layout.mjs';

function captureError(zh, en) {
  return Object.assign(new Error(en), { zh, en });
}
function check(signal) {
  if (signal?.aborted) throw captureError('导出已取消或超时。', 'PNG export was cancelled or timed out.');
}
// Each wait names itself, so a timeout says which stage of the export stalled (11-25 every wait reported the same text).
const WAITS = {
  ready: ['等待舞台组件就绪超时', 'the stage components to become ready'],
  fonts: ['等待字体与图片资源超时', 'fonts and images'],
  frame: ['等待界面重绘超时（窗口可能被最小化或遮住）', 'a repaint (the window may be minimized or covered)'],
  raster: ['栅格化超时', 'DOM rasterization'],
  encode: ['PNG 编码超时', 'PNG encoding'],
};
function within(promise, signal, timeout, what) {
  check(signal);
  const [zh, en] = WAITS[what];
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    const onAbort = () => { stop(); reject(captureError('导出已取消。', 'PNG export was cancelled.')); };
    const timer = setTimeout(() => { stop(); reject(Object.assign(captureError(`${zh}。`, `Timed out waiting for ${en}.`), { wait: what })); }, timeout);
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(v => { stop(); resolve(v); }, e => { stop(); reject(e); });
  });
}
const pngBlob = canvas => new Promise((resolve, reject) => canvas.toBlob(value => {
  if (value) resolve(value); else reject(captureError('浏览器未生成 PNG。', 'The browser did not produce a PNG.'));
}, 'image/png'));
const blocked = 'canvas, iframe, webview, object, embed, video, audio';
const rasterData = /^data:image\/(?:png|jpeg|webp|gif);base64,/iu;
export function inspectStage(stage) {
  const pending = [];
  for (const block of stage.element.children) {
    const id = block.dataset.block;
    const surface = block.querySelector(blocked);
    if (surface) throw captureError(`${id}：不能栅格化 ${surface.localName}，未写入 PNG。`, `${id}: ${surface.localName} cannot be rasterized; no PNG was written.`);
    for (const el of [block, ...block.querySelectorAll('*')]) {
      if (el.shadowRoot) throw captureError(`${id}：组件使用未验证的影子 DOM。`, `${id}: Shadow DOM content is not verified for capture.`);
      if (el.localName === 'img') {
        const src = el.currentSrc || el.getAttribute('src') || '';
        if (!rasterData.test(src)) throw captureError(`${id}：图片不是内嵌位图。`, `${id}: Only embedded raster images can be captured.`);
        pending.push(el.decode().catch(() => { throw captureError(`${id}：内嵌图片解码失败。`, `${id}: An embedded image could not be decoded.`); }));
      }
      if (el instanceof stage.element.ownerDocument.defaultView.HTMLElement) {
        for (const pseudo of [null, '::before', '::after']) {
          const css = getComputedStyle(el, pseudo);
          if ([css.backgroundImage, css.maskImage, css.borderImageSource, css.listStyleImage, css.content].some(s => /url\(/iu.test(s))) {
            throw captureError(`${id}：组件含无法确认的 CSS 图片资源。`, `${id}: A CSS image resource is not verified for capture.`);
          }
        }
      }
    }
  }
  return Promise.all(pending);
}
function checkPaint(canvas, stage) {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw captureError('无法检查导出像素。', 'Could not inspect capture pixels.');
  // An opaque stage should paint its corners and centre. Native blocks also need ink, not just a frame.
  if ([[10,10],[canvas.width-10,10],[10,canvas.height-10],[canvas.width-10,canvas.height-10],[canvas.width/2,canvas.height/2]]
    .some(([x,y]) => ctx.getImageData(x,y,1,1).data[3] < 250)) {
    throw captureError('舞台未完整绘制，未写入 PNG。', 'The stage did not rasterize to a complete opaque page. No PNG was written.');
  }
  for (const block of stage.element.querySelectorAll('.sc-native')) {
    const slot = block.querySelector('.sc-native-inner');
    if (slot?.dataset.ready !== 'yes' || slot.clientWidth < 30 || slot.clientHeight < 30) {
      throw captureError(`${block.dataset.block}：原生内容未就绪或尺寸过小。`, `${block.dataset.block}: Native contents are not ready or the frame is too small.`);
    }
    // Conservative smoke test, not a visual equivalence assertion. Exclude borders and clipping corners.
    const x = 2 * (block.offsetLeft + slot.offsetLeft + 9);
    const y = 2 * (block.offsetTop + slot.offsetTop + 9);
    const w = 2 * (slot.clientWidth - 18), h = 2 * (slot.clientHeight - 18);
    const rgba = ctx.getImageData(x, y, w, h).data;
    let reference = -1, differences = 0;
    for (let i = 0; i < rgba.length && differences < 10; i += 20) {
      const color = (rgba[i] >> 4) * 256 + (rgba[i+1] >> 4) * 16 + (rgba[i+2] >> 4);
      if (reference < 0) reference = color;
      else if (color !== reference && rgba[i+3] > 240) differences++;
    }
    if (differences < 10) throw captureError(`${block.dataset.block}：原生块出图像素近乎空白。`, `${block.dataset.block}: The native block rasterized nearly blank.`);
  }
}

// Stage render/capture boundary. A future host-pixel implementation can replace this module.
export async function capturePng(stage, { signal } = {}) {
  await within(stage.ready, signal, 6500, 'ready');
  if (stage.issues.length) {
    const error = captureError(stage.issues.map(e => e.zh).join('；'), stage.issues.map(e => e.en).join('; '));
    const window = stage.issues.find(e => e.code === 'error');
    throw window ? Object.assign(error, { code: window.code, blockId: window.id }) : error;
  }
  const doc = stage.element.ownerDocument;
  await within(Promise.all([doc.fonts?.ready, inspectStage(stage)]), signal, 2500, 'fonts');
  // Yield a frame for native React and font metrics, but never ask for a system screenshot.
  await within(new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))), signal, 2500, 'frame');
  const { width, height } = stage;
  const layout = inspectLayout(stage);
  if (layout.cropped.length) {
    const ids = layout.cropped.join(', ');
    throw captureError(`原生块 ${ids} 的内容超出容器，未写入 PNG。请放大块或缩短内容。`,
      `Native blocks ${ids} have clipped content. Enlarge the blocks or reduce their content. No PNG was written.`);
  }
  let canvas;
  try {
    canvas = await within(toCanvas(stage.element, {
      width, height, canvasWidth: width, canvasHeight: height, pixelRatio: 2,
      skipAutoScale: true, skipFonts: true,
      style: { transform: 'none', zoom: '1' },
    }), signal, 12_000, 'raster');
    check(signal);
    if (canvas.width !== 2 * width || canvas.height !== 2 * height) throw captureError('出图尺寸不正确。', 'Capture size did not match the requested 2× dimensions.');
    checkPaint(canvas, stage);
    const blob = await within(pngBlob(canvas), signal, 5000, 'encode');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const info = pngSize(bytes);
    if (info.width !== width * 2 || info.height !== height * 2) throw captureError('PNG 文件头尺寸不正确。', 'The PNG header does not match the expected dimensions.');
    check(signal);
    const warnings = [...stage.warnings, ...layout.warnings];
    return { bytes, ...info, warnings: warnings.length <= 16 ? warnings : [...warnings.slice(0, 15), `more-layout-warnings:${warnings.length - 15}`] };
  } catch (error) {
    if (error?.zh) throw error;
    throw captureError('DOM 栅格化失败，未写入 PNG。', 'DOM rasterization failed; no PNG was written.');
  } finally {
    if (canvas) { canvas.width = 0; canvas.height = 0; }
  }
}
