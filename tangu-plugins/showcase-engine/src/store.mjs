import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { deckFilename, isId, pngSize, validateDeck } from '../../../src/shared/deck.mjs';
import { verifyCanvasPng } from './png.mjs';

export class ShowcaseError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const fail = (code, message, status) => { throw new ShowcaseError(code, message, status); };
const unsafePath = () => fail('unsafe_path', 'The Showcase path is outside the workspace or uses an unsafe filesystem entry.');
const changed = () => fail('file_changed', 'A Showcase file changed during the operation. Retry with a fresh read.', 409);
const conflict = () => fail('revision_conflict', 'The deck changed. Read it again before saving, or use a new ID for a new deck.', 409);
const MAX_DECK_BYTES = 1024 * 1024;
const MAX_LISTED = 256;
const MAX_PNG_BYTES = 40 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 320 * 1024 * 1024;
export const OUTPUT_FOLDERS = Object.freeze(['exports', 'cache/try', 'cache/phone']);
const revisionFor = (ws, name, bytes) => {
  const { stat } = walk(ws);
  if (!stat) unsafePath();
  return createHash('sha256').update(JSON.stringify([ws.rootPath, ws.rootStat.dev, ws.rootStat.ino,
    ws.workFolder, stat.dev, stat.ino, name])).update('\0').update(bytes).digest('hex');
};
const sameEntry = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const stableFile = (a, b) => sameEntry(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const isSafeFile = (stat) => !!stat?.isFile() && stat.nlink === 1;
const validPart = (part) => part.length > 0 && part !== '.' && part !== '..' &&
  !/[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(part) && !/[. ]$/u.test(part) &&
  !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part) && Buffer.byteLength(part) <= 255;

function absolute(value) {
  if (typeof value !== 'string' || value.length > 4096 || !path.isAbsolute(value) ||
      /[\u0000-\u001f\u007f]/u.test(value) || /^[\\/]{2}[?.][\\/]/u.test(value) ||
      value.split(path.sep === '\\' ? /[\\/]/u : /\//u).some((part) => part === '.' || part === '..')) unsafePath();
  return path.resolve(value);
}

// Showcase keeps its decks, exports and caches in its plugin data folder (2026-11-27), not in the vault: the engine
// half's paths.bundleDataDir, which is the same folder as the desktop half's ctx.storage. It is the engine's own
// folder, so it is created here. The engine home above it may be reached through a link (~/.tangu points at
// ~/.forsion/tangu); the folder itself may not be one (it could lead into another plugin's data).
export const STORAGE_MISSING = 'This Forsion version does not give Showcase a data folder. Tell the user that Showcase needs Forsion 2.14.3-beta.3 or newer, then end your turn.';
export function createDataWorkspace(dataDir) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) fail('storage_unavailable', STORAGE_MISSING, 503);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const rootPath = path.join(fs.realpathSync.native(path.dirname(dataDir)), path.basename(dataDir));
  const rootStat = lstat(rootPath);
  if (!rootStat?.isDirectory()) unsafePath(); // lstat: a link is not a directory
  return { root: rootPath, reportedRoot: rootPath, workFolder: '', workPath: rootPath, rootPath, rootStat, parts: [], workStat: rootStat };
}

// The desktop reports ctx.storage.hostPath(''): the same folder seen from its side. Anything else (another
// computer, another account's home) is refused before the worker can take jobs.
export function sameDataFolder(ws, reported) {
  let real;
  try { real = fs.realpathSync.native(absolute(reported)); } catch { return false; }
  return sameEntry(lstat(real), ws.rootStat) && path.relative(real, ws.rootPath) === '';
}

export function sameWorkspace(a, b) {
  return a.workFolder === b.workFolder && a.rootPath === b.rootPath && sameEntry(a.rootStat, b.rootStat) &&
    (!a.workStat || !b.workStat || sameEntry(a.workStat, b.workStat));
}

export function isBoundWorkspace(bound, current) {
  return sameWorkspace(bound, current) && (!bound.workStat || !!current.workStat);
}

// Inspect each ancestor independently; do not use recursive mkdir across unchecked parents.
function walk(ws, extra = [], create = false) {
  if (!sameEntry(ws.rootStat, lstat(ws.reportedRoot)) || !sameEntry(ws.rootStat, lstat(ws.rootPath))) unsafePath();
  let dir = ws.rootPath;
  let stat = ws.rootStat;
  const parts = [...ws.parts, ...extra];
  for (let i = 0; i < parts.length; i++) {
    dir = path.join(dir, parts[i]);
    stat = lstat(dir);
    if (!stat && create) {
      try { fs.mkdirSync(dir); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      stat = lstat(dir);
    }
    if (i === ws.parts.length - 1 && ws.workStat && !sameEntry(ws.workStat, stat)) unsafePath();
    if (!stat) return { path: path.join(dir, ...parts.slice(i + 1)), stat: null };
    if (!stat.isDirectory()) unsafePath();
  }
  if (path.relative(dir, fs.realpathSync.native(dir)) !== '') unsafePath();
  return { path: dir, stat };
}

function target(ws, folder, name) {
  if (!validPart(name)) unsafePath();
  const dir = walk(ws, folder.split('/'));
  const file = path.join(dir.path, name);
  return { file, stat: dir.stat ? lstat(file) : null };
}

function readRegular(ws, folder, name, maxBytes) {
  const before = target(ws, folder, name);
  if (!before.stat) return null;
  if (!isSafeFile(before.stat)) unsafePath();
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(before.file, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!isSafeFile(stat)) unsafePath();
    if (!stableFile(stat, before.stat) || !stableFile(stat, target(ws, folder, name).stat)) changed();
    if (stat.size > maxBytes) {
      if (OUTPUT_FOLDERS.includes(folder)) fail('invalid_png', 'The PNG exceeds the 40 MiB export limit.', 413);
      fail('deck_too_large', 'The deck exceeds the 1 MiB storage limit.', 413);
    }
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) changed();
      offset += count;
    }
    if (!stableFile(stat, fs.fstatSync(fd)) || !stableFile(stat, target(ws, folder, name).stat)) changed();
    return { bytes, size: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

function fileFor(id) {
  if (!isId(id)) fail('invalid_id', 'Expected a valid deck ID, not a path.');
  return deckFilename(id);
}

// The validator names the field ("data.example: required fields: kind, zh, en"); an Agent fixing a deck needs it.
function checkDeck(deck, code = 'invalid_deck') {
  try { return validateDeck(deck); } catch (error) {
    const where = String(error?.message ?? '').replace(/[\u0000-\u001f\u007f]+/gu, ' ').slice(0, 300);
    fail(code, `The deck does not match the Showcase v1 schema${where ? `: ${where}` : '.'}`);
  }
}

export function readDeck(ws, id) {
  const name = fileFor(id);
  const file = readRegular(ws, 'decks', name, MAX_DECK_BYTES);
  if (!file) fail('deck_not_found', 'No Showcase deck has that ID.', 404);
  let deck;
  try { deck = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)); } catch {
    fail('invalid_deck', 'The stored deck is not valid UTF-8 JSON.');
  }
  checkDeck(deck);
  if (deck.id !== id) fail('invalid_deck', 'The stored deck ID does not match its filename.');
  return { deck, revision: revisionFor(ws, name, file.bytes), path: `decks/${name}` };
}

const suffix = deckFilename('probe').slice('probe'.length);

export function listDecks(ws) {
  const dir = walk(ws, ['decks']);
  const decks = [];
  let skipped = 0;
  if (!dir.stat) return { decks, skipped, truncated: false };
  const names = fs.readdirSync(dir.path).filter((name) => name.endsWith(suffix)).sort();
  for (const name of names.slice(0, MAX_LISTED)) {
    const id = name.slice(0, -suffix.length);
    if (!isId(id) || fileFor(id) !== name) { skipped++; continue; }
    try {
      const { deck, path, revision } = readDeck(ws, id);
      decks.push({ id, title: deck.title, path, revision, pages: deck.pages.map(({ id, format }) => ({ id, format })) });
    } catch (error) {
      // One malformed/unsafe example cannot hide the other decks. Never echo a filename or OS error.
      if (!(error instanceof ShowcaseError) || !['unsafe_path', 'invalid_deck', 'deck_too_large', 'deck_not_found', 'file_changed'].includes(error.code)) throw error;
      skipped++;
    }
  }
  if (!sameEntry(dir.stat, walk(ws, ['decks']).stat)) changed();
  return { decks, skipped, truncated: names.length > MAX_LISTED };
}

export function saveDeck(ws, deck, expectedRevision) {
  if (expectedRevision !== null && (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedRevision))) {
    fail('invalid_revision', 'Pass expectedRevision: null to create, or the 64-character revision from read_deck to update.');
  }
  // Some models send the deck as a JSON string (11-26 daily run: "deck: expected an object"). Take the object inside.
  if (typeof deck === 'string') {
    if (Buffer.byteLength(deck) > MAX_DECK_BYTES) fail('deck_too_large', 'The deck exceeds the 1 MiB storage limit.', 413);
    try { deck = JSON.parse(deck); } catch { fail('invalid_deck', 'Pass deck as a JSON object, not as text.'); }
  }
  checkDeck(deck);
  const name = fileFor(deck.id);
  const bytes = Buffer.from(`${JSON.stringify(deck, null, 2)}\n`, 'utf8');
  if (bytes.length > MAX_DECK_BYTES) fail('deck_too_large', 'The deck exceeds the 1 MiB storage limit.', 413);
  const checkCurrent = () => {
    const current = readRegular(ws, 'decks', name, MAX_DECK_BYTES);
    if ((current ? revisionFor(ws, name, current.bytes) : null) !== expectedRevision) conflict();
  };
  checkCurrent();
  const dir = walk(ws, ['decks'], true);
  const file = path.join(dir.path, name);
  const temp = path.join(dir.path, `.save-${randomBytes(16).toString('hex')}.tmp`);
  let ownTemp = false;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    ownTemp = true;
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    checkCurrent();
    if (!sameEntry(dir.stat, walk(ws, ['decks']).stat)) changed();
    // Synchronous check + publish serializes this engine's writers. For creation, the hard
    // link additionally gives an atomic no-clobber guarantee against another process.
    if (expectedRevision === null) {
      try { fs.linkSync(temp, file); } catch (error) { if (error.code === 'EEXIST') conflict(); throw error; }
    } else {
      fs.renameSync(temp, file);
      ownTemp = false;
    }
  } finally {
    if (ownTemp && sameEntry(dir.stat, walk(ws, ['decks']).stat)) fs.unlinkSync(temp);
  }
  return { id: deck.id, revision: revisionFor(ws, name, bytes), path: `decks/${name}` };
}

export function ensureUnusedOutput(ws, filename, folder = 'exports') {
  if (!OUTPUT_FOLDERS.includes(folder)) unsafePath();
  if (target(ws, folder, filename).stat) fail('output_exists', 'The reserved export destination already exists.', 409);
}

// A recorded shot: check the container signature and size without reading hundreds of megabytes.
export function verifyVideo(ws, filename) {
  const before = target(ws, 'exports', filename);
  if (!before.stat) fail('video_missing', 'The desktop did not write the reserved video.', 422);
  if (!isSafeFile(before.stat)) unsafePath();
  const fd = fs.openSync(before.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!isSafeFile(stat) || !stableFile(stat, before.stat)) changed();
    if (stat.size > MAX_VIDEO_BYTES) fail('invalid_video', 'The video exceeds the 320 MiB export limit.', 413);
    const head = Buffer.alloc(12);
    if (stat.size < 64 || fs.readSync(fd, head, 0, 12, 0) !== 12) fail('invalid_video', 'The video is empty or truncated.', 422);
    const mp4 = head.toString('latin1', 4, 8) === 'ftyp';
    const webm = head.readUInt32BE(0) === 0x1a45dfa3;
    if (!mp4 && !webm) fail('invalid_video', 'The reserved output is not an MP4 or WebM video.', 422);
    return { bytes: stat.size, format: mp4 ? 'mp4' : 'webm' };
  } finally { fs.closeSync(fd); }
}

export function verifyPng(ws, filename, expectedWidth, expectedHeight, folder = 'exports') {
  if (!OUTPUT_FOLDERS.includes(folder)) unsafePath();
  const file = readRegular(ws, folder, filename, MAX_PNG_BYTES);
  if (!file) fail('png_missing', 'The desktop did not write the reserved PNG.', 422);
  let dimensions;
  try {
    dimensions = pngSize(file.bytes);
  } catch {
    fail('invalid_png', 'The reserved output does not have a valid PNG header.', 422);
  }
  const { width, height } = dimensions;
  if (width !== expectedWidth || height !== expectedHeight) {
    fail('png_dimensions', `The PNG header reports ${width}×${height}; expected ${expectedWidth}×${expectedHeight}.`, 422);
  }
  try { verifyCanvasPng(file.bytes, width, height); } catch {
    fail('invalid_png', 'The PNG is incomplete, damaged, or not a supported desktop canvas export.', 422);
  }
  return { width, height, bytes: file.size };
}
