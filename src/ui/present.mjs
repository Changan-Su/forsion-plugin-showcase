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
const answer = (value) => { throw new Error(`${REPORT}${JSON.stringify(value)}`); };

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
  if (stage.issues.length) answer({ ok: false, issues: stage.issues });
  await document.fonts?.ready;
  const layout = inspectLayout(stage);
  if (layout.cropped.length) {
    const ids = layout.cropped.join(', ');
    answer({ ok: false, issues: [{ id: layout.cropped[0], code: 'cropped', zh: `原生块 ${ids} 的内容超出容器。请放大块或缩短内容。`, en: `Native blocks ${ids} have clipped content. Enlarge the blocks or reduce their content.` }] });
  }
  const warnings = [...stage.warnings, ...layout.warnings];
  answer({ ok: true, width: stage.width, height: stage.height, warnings: warnings.length <= 16 ? warnings : [...warnings.slice(0, 15), `more-layout-warnings:${warnings.length - 15}`] });
}

// Reads the stage copy's answer out of the rejected command.
export function readReport(error) {
  const text = String(error?.message ?? error);
  const at = text.indexOf(REPORT);
  if (at < 0) return null;
  try { return JSON.parse(text.slice(at + REPORT.length)); } catch { return null; }
}

// Inside the stage the host exposes window.tangu.sandbox and no ctx.stage; this is only a presence check.
export const insideStage = (ctx) => typeof ctx.stage?.open !== 'function' && !!globalThis.tangu?.sandbox;
