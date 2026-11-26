// Third round: pages are drawn inside the demo stage, not in the user's window (a minimized or covered window stops
// repainting, which failed every export on 11-25). The director copy of Showcase opens a stage that includes Showcase
// itself and runs this command there; the stage copy draws the page over its whole window and the director captures it.
//
// A stage command can only succeed or fail, so the stage copy always answers by throwing a REPORT error carrying JSON.
// That is a private protocol between two copies of this plugin; the host only relays the message.
import { validateDeck } from '../shared/deck.mjs';
import { inspectLayout } from './layout.mjs';
import { mountStage } from './stage.mjs';

export const PRESENT_COMMAND = 'showcase-present';
export const REPORT = 'showcase-report:';
const READY_MS = 8000;

const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
export function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
// The host relays a command's error in at most 300 characters (11-26 Codex review: three overlap warnings with long
// block IDs made a drawable page fail with cut-off JSON). Reports carry only codes and IDs, and are trimmed to fit;
// the director writes the messages (issueText).
const LIMIT = 220;
export function fitReport(value) {
  const v = JSON.parse(JSON.stringify(value));
  const size = () => JSON.stringify(v).length;
  const drop = (list) => { while (size() > LIMIT && list?.length > (list === v.issues ? 1 : 0)) { list.pop(); v.more = (v.more ?? 0) + 1; } };
  drop(v.warnings); drop(v.issues);
  if (typeof v.error === 'string' && size() > LIMIT) v.error = v.error.slice(0, Math.max(0, v.error.length - (size() - LIMIT)));
  return v;
}
const answer = (value) => { throw new Error(`${REPORT}${JSON.stringify(fitReport(value))}`); };
const ISSUE_TEXT = {
  'preview-only': ['白板含实时画布，只能预览，不能导出。', 'Live whiteboards are preview-only and cannot be exported.'],
  unavailable: ['宿主缺少这个原生组件。', 'This native component is not available.'],
  'not-ready': ['原生组件未能就绪。', 'The native component did not become ready.'],
  'mount-failed': ['原生组件挂载失败。', 'The native component failed to mount.'],
  cropped: ['内容超出容器。请放大块或缩短内容。', 'Its content is clipped. Enlarge the block or reduce its content.'],
};
// Director side: the message for one reported issue.
export function issueText(issue) {
  const [zh, en] = ISSUE_TEXT[issue.code] ?? [`舞台里这一块出错（${issue.code}）。`, `This block failed in the stage (${issue.code}).`];
  return { zh: `${issue.id}：${zh}`, en: `${issue.id}: ${en}` };
}

let current;
// Inside the stage only. Draws one page at 1:1 over the window, then reports issues and layout warnings.
export async function present(ctx, args) {
  current?.dispose(); current = undefined;
  for (const old of document.querySelectorAll('.sc-present')) old.remove();
  let deck;
  try { deck = validateDeck(args?.deck); } catch (error) { answer({ ok: false, error: `Invalid deck: ${error.message}` }); }
  const page = deck.pages.find((p) => p.id === args.pageId);
  if (!page) answer({ ok: false, error: 'No page in this deck has that ID.' });
  const shots = new Map(Object.entries(args.shots ?? {}).map(([id, b64]) => [id, fromBase64(b64)]));
  const host = document.createElement('div');
  host.className = 'sc-present';
  document.body.append(host);
  const stage = current = mountStage(ctx, host, { deck, pageId: page.id, theme: args.theme, locale: args.locale, shots, capture: true });
  const ready = await Promise.race([stage.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), READY_MS))]);
  if (!ready) answer({ ok: false, error: 'The page components did not become ready in the stage.' });
  if (stage.issues.length) answer({ ok: false, issues: stage.issues.map(({ id, code }) => ({ id, code })) });
  await document.fonts?.ready;
  const layout = inspectLayout(stage);
  if (layout.cropped.length) answer({ ok: false, issues: layout.cropped.map((id) => ({ id, code: 'cropped' })) });
  const warnings = [...stage.warnings, ...layout.warnings];
  answer({ ok: true, width: stage.width, height: stage.height, warnings });
}

// Reads the stage copy's answer out of the rejected command.
export function readReport(error) {
  const text = String(error?.message ?? error);
  const at = text.indexOf(REPORT);
  if (at < 0) return null;
  try { return JSON.parse(text.slice(at + REPORT.length)); } catch { return { ok: false, error: 'The stage report was cut off.' }; }
}

// A demo stage is a sandbox whose host info carries `stage`; the ordinary plugin development sandbox does not, and
// there Showcase runs as usual. This is only a presence check.
export const insideStage = (ctx) => typeof ctx.stage?.open !== 'function' && !!globalThis.tangu?.sandbox?.self?.stage;
