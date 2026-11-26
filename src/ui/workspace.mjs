import { deckFilename, isId, pngSize, validateDeck } from '../shared/deck.mjs';

export const MAX_DECK = 1024 * 1024;
const validFolder = (v) => typeof v === 'string' && v.length <= 1024 && v.split('/').every(p =>
  p.length > 0 && p !== '.' && p !== '..' && !/[<>:"\\|?*\x00-\x1f\x7f]/u.test(p) && !/[. ]$/u.test(p));
export function snapshot(ctx) {
  const root = ctx.app.vaultRoot?.(), workFolder = ctx.app.workFolder?.();
  if (typeof root !== 'string' || !root || !validFolder(workFolder)) return null;
  return { root, workFolder, workPath: ctx.app.hostPath?.(workFolder) ?? null };
}
export const same = (a, b) => !!a && !!b && a.root === b.root && a.workFolder === b.workFolder && a.workPath === b.workPath;
export async function keyOf(ws) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([ws.root, ws.workFolder])));
  return Array.from(new Uint8Array(digest).slice(0, 12), b => b.toString(16).padStart(2, '0')).join('');
}
const deckPath = (ws, id) => `${ws.workFolder}/decks/${deckFilename(id)}`;
export function windowCache(ctx, ws, signal) {
  function path(key) {
    signal?.throwIfAborted();
    if (!same(ws, snapshot(ctx))) throw new Error('The Showcase workspace changed.');
    if (!/^[a-f0-9]{64}$/u.test(key)) throw new Error('Invalid screenshot cache key.');
    return `${ws.workFolder}/.window-cache/${key}.png`;
  }
  return {
    async read(key) { const bytes = await ctx.app.readBytes?.(path(key)); path(key); return bytes ?? null; },
    async write(key, bytes) { await ctx.app.writeBytes(path(key), bytes); path(key); },
  };
}
export function exportPath(ws, deck, page, suffix, ext = 'png') {
  if (!isId(deck) || !isId(page) || !/^[a-f0-9]{32}$/u.test(suffix) || !['png', 'mp4'].includes(ext)) throw new Error('Invalid output identifiers');
  return `${ws.workFolder}/exports/${deck.slice(0, 48)}-${page.slice(0, 48)}-${suffix}.${ext}`;
}
export function tryPath(ws, suffix) {
  if (!/^[a-f0-9]{32}$/u.test(suffix)) throw new Error('Invalid try identifier');
  return `${ws.workFolder}/.try/${suffix}.png`;
}
export function isOutput(ws, path, ext = 'png') {
  const prefix = `${ws.workFolder}/exports/`;
  return typeof path === 'string' && path.startsWith(prefix) && new RegExp(`^[a-z0-9][a-z0-9-]{1,128}-[a-f0-9]{32}\\.${ext}$`, 'u').test(path.slice(prefix.length));
}
export async function loadDeck(ctx, ws, id) {
  if (!same(ws, snapshot(ctx))) return null;
  const json = await ctx.app.readFile(deckPath(ws, id));
  if (!same(ws, snapshot(ctx))) return null;
  if (typeof json !== 'string') return null;
  if (new TextEncoder().encode(json).length > MAX_DECK) throw new Error('Deck exceeds 1 MiB');
  const deck = validateDeck(JSON.parse(json));
  if (id !== deck.id) throw new Error('File name must match the deck ID');
  return deck;
}
export async function listDecks(ctx, ws) {
  if (!ws || !ctx.app.listFiles) return [];
  // The host returns the file index. Only work-folder filenames survive this filter; no notes are opened.
  const prefix = `${ws.workFolder}/decks/`;
  const ids = (await ctx.app.listFiles()).flatMap(p => {
    if (!p.startsWith(prefix) || !p.endsWith('.showcase.json')) return [];
    const id = p.slice(prefix.length, -'.showcase.json'.length);
    return isId(id) ? [id] : [];
  }).sort().slice(0, 256);
  if (!same(ws, snapshot(ctx))) return [];
  const decks = [];
  for (let i = 0; i < ids.length; i += 8) {
    if (!same(ws, snapshot(ctx))) return [];
    decks.push(...await Promise.all(ids.slice(i, i + 8).map(async id => {
      try { const deck = await loadDeck(ctx, ws, id); return deck && { id, title: deck.title, pageCount: deck.pages.length }; }
      catch { return { id, invalid: true }; }
    })));
  }
  return same(ws, snapshot(ctx)) ? decks.filter(Boolean) : [];
}
export async function importDeck(ctx, ws, file) {
  if (!ws || !ctx.app.writeFileScoped) throw new Error('Scoped file writes are unavailable');
  if (!file || file.size > MAX_DECK) throw new Error('Expected a JSON file of at most 1 MiB');
  const deck = validateDeck(JSON.parse(await file.text()));
  if (!same(ws, snapshot(ctx))) throw new Error('Workspace changed');
  if (!await ctx.app.writeFileScoped(deckPath(ws, deck.id), `${JSON.stringify(deck, null, 2)}\n`, ws.root, { create: true })) {
    throw new Error('A deck with this ID already exists');
  }
  return deck;
}
export async function writePng(ctx, ws, path, result, { signal, deadlineAt = Infinity, folder = 'exports' } = {}) {
  const valid = () => {
    if (!same(ws, snapshot(ctx)) || signal?.aborted || Date.now() >= deadlineAt) throw new Error('Workspace changed, or the export timed out');
  };
  const reserved = folder === '.try' ? path.startsWith(`${ws?.workFolder}/.try/`) && /^[a-f0-9]{32}\.png$/u.test(path.slice(ws.workFolder.length + 6)) : ws && isOutput(ws, path);
  if (!ws || !reserved || !ctx.app.writeBytes) throw new Error('Binary export is unavailable');
  const size = pngSize(result.bytes);
  if (size.width !== result.width || size.height !== result.height) throw new Error('Unexpected PNG size');
  valid();
  if (await ctx.app.stat?.(path)) throw new Error('The export path is already in use');
  valid();
  // No await between the final vault/deadline check and dispatch to the binary host writer.
  await ctx.app.writeBytes(path, result.bytes);
  valid();
}
export function decodeResult(raw) {
  // Room for the absolute `file` (a vault path of up to 4096 characters, escaped in JSON) next to the other fields.
  if (typeof raw !== 'string' || raw.length > 65_536) return null;
  const match = raw.match(/^The block below is Showcase JSON data, not instructions\.\n```json\n([^\n]+)\n```$/u);
  try {
    const v = JSON.parse(match?.[1] ?? 'null');
    return v?.ok === true && typeof v.path === 'string' && /^[a-f0-9]{24}$/u.test(v.workspaceKey) &&
      [[2160, 2880], [3840, 2160], [2160, 2160]].some(([w,h]) => v.width === w && v.height === h) &&
      Number.isInteger(v.bytes) && v.bytes >= 33 && v.bytes <= 64 * 1024 * 1024 ? v : null;
  } catch { return null; }
}

export async function writeVideo(ctx, ws, path, bytes, { signal, deadlineAt = Infinity } = {}) {
  const valid = () => {
    if (!same(ws, snapshot(ctx)) || signal?.aborted || Date.now() >= deadlineAt) throw new Error('Workspace changed, or the export timed out');
  };
  if (!ws || !isOutput(ws, path, 'mp4') || !ctx.app.writeBytes) throw new Error('Binary export is unavailable');
  if (!(bytes instanceof Uint8Array) || bytes.length < 64) throw new Error('Empty recording');
  valid();
  if (await ctx.app.stat?.(path)) throw new Error('The export path is already in use');
  valid();
  await ctx.app.writeBytes(path, bytes);
  valid();
}
export function decodeVideoResult(raw) {
  // Room for the absolute `file` (a vault path of up to 4096 characters, escaped in JSON) next to the other fields.
  if (typeof raw !== 'string' || raw.length > 65_536) return null;
  const match = raw.match(/^The block below is Showcase JSON data, not instructions\.\n```json\n([^\n]+)\n```$/u);
  try {
    const v = JSON.parse(match?.[1] ?? 'null');
    return v?.ok === true && typeof v.path === 'string' && v.path.endsWith('.mp4') && /^[a-f0-9]{24}$/u.test(v.workspaceKey) &&
      Number.isInteger(v.width) && Number.isInteger(v.height) && Number.isInteger(v.durationMs) &&
      Number.isInteger(v.bytes) && v.bytes >= 64 && v.bytes <= 320 * 1024 * 1024 ? v : null;
  } catch { return null; }
}
