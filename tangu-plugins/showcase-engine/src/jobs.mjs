import { createHash, randomBytes } from 'node:crypto';
import { COMPONENTS, FORMATS, isId, renderBudget, STAGE_CODES } from '../../../src/shared/deck.mjs';
import { createWorkspace, ensureUnusedOutput, fail, isBoundWorkspace, readDeck, sameWorkspace, ShowcaseError, verifyPng } from './store.mjs';

export const WORKER_TTL_MS = 30_000;
export const RENDER_TIMEOUT_MS = 30_000;
const MAX_USERS = 16;
const MAX_WORKERS = 32;
const MAX_JOBS = 8;
const workerRE = /^[a-zA-Z0-9_-]{1,128}$/u;
const tokenRE = /^[a-f0-9]{32}$/u;
const catalog = new Map(COMPONENTS.map((component) => [component.id, component]));
const token = () => randomBytes(16).toString('hex');
const noWorkspace = () => new ShowcaseError('workspace_unavailable', 'Open Showcase in the local desktop and wait for it to connect.', 503);
const conflict = () => new ShowcaseError('workspace_conflict', 'More than one Showcase workspace is active. Keep only the intended workspace open and wait for the others to expire.', 409);
const expired = () => new ShowcaseError('render_timeout', 'The desktop did not finish this PNG export before its deadline.', 410);
const revoked = () => new ShowcaseError('invalid_lease', 'This render lease does not exist, has expired, or no longer belongs to this worker.', 410);
const workerGone = () => new ShowcaseError('worker_released', 'The desktop closed or changed its Showcase workspace.', 410);
const cancelled = () => new ShowcaseError('render_cancelled', 'This PNG export was cancelled.', 409);
const offline = () => new ShowcaseError('engine_inactive', 'The Showcase engine is no longer active.', 503);
const moved = () => new ShowcaseError('workspace_changed', 'The active Showcase workspace changed while this render was pending.', 409);

export function objectArgs(body, keys) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !keys.includes(key))) {
    fail('invalid_arguments', 'Use only the fields declared by Showcase. File paths are not tool arguments.');
  }
  return body;
}

function workerId(value) {
  if (typeof value !== 'string' || !workerRE.test(value)) fail('invalid_worker', 'Expected an opaque desktop worker ID.');
  return value;
}

export function workspaceKey(ws) {
  // A comparison key for the desktop card, not an authentication secret. Keep this
  // byte-for-byte in sync with the desktop's SHA-256 of the host workspace snapshot.
  return createHash('sha256').update(JSON.stringify([ws.root, ws.workFolder])).digest('hex').slice(0, 24);
}

function safeMessage(message, ws) {
  let text = message.slice(0, 16_384);
  for (const value of new Set([ws.workPath, ws.root, ws.reportedRoot, ws.rootPath].sort((a, b) => b.length - a.length))) {
    for (const spelling of new Set([value, value.replaceAll('\\', '/'), encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) {
      // Do not echo host paths embedded by an underlying desktop/OS error.
      if (spelling.length > 1) text = text.split(spelling).join('[workspace]');
    }
  }
  return text.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, 480);
}

function freshSnapshot(ws) {
  const checked = createWorkspace(ws.root, ws.workFolder, ws.workPath);
  if (!isBoundWorkspace(ws, checked)) throw moved();
  return checked;
}

export function createJobs({ now = Date.now, workerTtlMs = WORKER_TTL_MS, timeoutMs = RENDER_TIMEOUT_MS } = {}) {
  const users = new Map();
  let closed = false;

  function requireLive() {
    if (closed) throw offline();
  }

  function settle(state, job, error, result) {
    if (!state.jobs.delete(job.id)) return;
    clearTimeout(job.timer);
    job.signal?.removeEventListener('abort', job.onAbort);
    if (error) job.reject(error);
    else job.resolve(result);
  }

  function sweep(state) {
    const time = now();
    // A claimed window job can block the desktop's polling loop at the permission prompt.
    const held = new Set([...state.jobs.values()].filter(job => job.hasWindows && job.deadlineAt > time).map(job => job.owner));
    for (const [id, worker] of state.workers) if (worker.expiresAt <= time && !held.has(id)) state.workers.delete(id);
    for (const [id, expiresAt] of state.released) if (expiresAt <= time) state.released.delete(id);
    const workers = [...state.workers.values()];
    const representative = workers.find(({ ws }) => ws.workStat) ?? workers[0];
    const conflicted = workers.some(({ ws }) => !sameWorkspace(representative.ws, ws));
    for (const job of state.jobs.values()) {
      if (job.deadlineAt <= time) settle(state, job, expired());
      else if (conflicted) settle(state, job, conflict());
      else if (job.owner) {
        const worker = state.workers.get(job.owner);
        if (!worker || !sameWorkspace(job.claimedWorkspace, worker.ws)) settle(state, job, moved());
      } else if (!workers.some(({ ws }) => sameWorkspace(job.ws, ws))) settle(state, job, moved());
    }
    return { workers, conflicted };
  }

  function getState(user, create = false) {
    requireLive();
    if (typeof user !== 'string' || !user || user.length > 256) fail('local_only', 'Showcase requires an authenticated local session.', 403);
    // Sweep on entry; only pending render calls hold timers.
    for (const [id, state] of users) {
      sweep(state);
      if (!state.workers.size && !state.jobs.size && !state.released.size) users.delete(id);
    }
    let state = users.get(user);
    if (!state && create) {
      if (users.size >= MAX_USERS) fail('workspace_limit', 'Too many local Showcase workspaces are registered.', 429);
      users.set(user, state = { workers: new Map(), jobs: new Map(), released: new Map() });
    }
    return state;
  }

  function active(user) {
    const state = getState(user);
    if (!state) throw noWorkspace();
    const { workers, conflicted } = sweep(state);
    if (conflicted) throw conflict();
    if (!workers.length) throw noWorkspace();
    // Prefer the most recent poll of the one eligible workspace, not the session cwd.
    const worker = workers.reduce((a, b) => b.expiresAt >= a.expiresAt ? b : a);
    return { state, workers, ws: freshSnapshot(worker.ws) };
  }

  function components(user) {
    const state = getState(user);
    const { workers, conflicted } = state ? sweep(state) : { workers: [], conflicted: false };
    if (conflicted) throw conflict();
    return {
      workspaceActive: workers.length > 0,
      components: COMPONENTS.map((item) => ({ ...item, available: workers.some((worker) => worker.have.has(item.id)) })),
    };
  }

  function poll(user, body) {
    objectArgs(body, ['root', 'workFolder', 'workPath', 'workerId', 'components']);
    const id = workerId(body.workerId);
    if (!Array.isArray(body.components) || body.components.length > 64 || body.components.some((id) => !isId(id))) {
      fail('invalid_components', 'The desktop must report an array of component IDs.');
    }
    const old = getState(user);
    if (old?.released.has(id)) throw workerGone();
    let ws;
    try { ws = createWorkspace(body.root, body.workFolder, body.workPath); } catch (error) {
      if (old?.workers.delete(id)) sweep(old);
      throw error;
    }
    const state = old ?? getState(user, true);
    if (!state.workers.has(id) && state.workers.size >= MAX_WORKERS) fail('worker_limit', 'Too many windows are polling this Showcase engine.', 429);
    const have = new Set(body.components.filter((id) => catalog.get(id)?.export !== 'unavailable' && catalog.has(id)));
    state.workers.set(id, { ws, have, expiresAt: now() + workerTtlMs });
    if (sweep(state).conflicted) throw conflict(); // Keep both heartbeats so tool calls also fail closed.
    if ([...state.jobs.values()].some((job) => job.owner === id)) return { job: null };
    for (const job of state.jobs.values()) {
      if (job.owner || !sameWorkspace(job.ws, ws) || !job.required.every((id) => have.has(id))) continue;
      try {
        if (!isBoundWorkspace(job.ws, ws)) throw moved();
        ensureUnusedOutput(ws, job.filename);
      } catch (error) { settle(state, job, error); throw error; }
      if (job.deadlineAt <= now()) { settle(state, job, expired()); continue; }
      // Synchronous assignment: overlapping polls cannot both claim the same job.
      job.owner = id;
      job.lease = token();
      job.claimedWorkspace = ws;
      return { job: { id: job.id, lease: job.lease, deck: job.deck, pageId: job.pageId, ...job.overrides, output: job.output, deadlineAt: job.deadlineAt } };
    }
    return { job: null };
  }

  function render(user, { id, pageId, theme, locale }, signal) {
    if (!isId(id) || !isId(pageId)) fail('invalid_id', 'Use a deck ID and a page ID, not a path.');
    if (theme !== undefined && theme !== 'light' && theme !== 'dark') fail('invalid_theme', 'Choose light or dark.');
    if (locale !== undefined && locale !== 'zh' && locale !== 'en') fail('invalid_locale', 'Choose zh or en.');
    if (signal?.aborted) throw cancelled();
    const { state, workers, ws } = active(user);
    if (state.jobs.size >= MAX_JOBS) fail('render_queue_full', 'The Showcase render queue is full. Retry after the current exports finish.', 429);
    const { deck } = readDeck(ws, id);
    const page = deck.pages.find((page) => page.id === pageId);
    if (!page) fail('page_not_found', 'No page in this deck has that ID.', 404);
    const blocks = page.blocks.filter((block) => block.kind === 'native');
    for (const block of blocks) {
      if (catalog.get(block.component)?.export !== 'dom') {
        fail('component_not_exportable', `Block ${block.id}: ${block.component} cannot be exported in Showcase v1.`, 422);
      }
    }
    const required = [...new Set(blocks.map((block) => block.component))];
    if (!workers.some(({ have }) => required.every((id) => have.has(id)))) {
      const missing = blocks.find((block) => workers.every(({ have }) => !have.has(block.component)));
      fail('component_unavailable', missing
        ? `Block ${missing.id}: the current desktop does not have ${missing.component}.`
        : 'No single Showcase window can mount every component on this page.', 422);
    }
    const jobId = token();
    // Keep names under the filesystem component limit even at maximum deck/page ID length.
    const filename = `${id.slice(0, 48)}-${pageId.slice(0, 48)}-${jobId}.png`;
    ensureUnusedOutput(ws, filename);
    const output = `${ws.workFolder}/exports/${filename}`;
    const [width, height] = FORMATS[page.format];
    const hasWindows = page.blocks.some(block => block.kind === 'window');
    const budget = hasWindows ? renderBudget(page) : timeoutMs;
    const deadlineAt = now() + budget;
    const overrides = { ...(theme === undefined ? {} : { theme }), ...(locale === undefined ? {} : { locale }) };
    return new Promise((resolve, reject) => {
      const job = { id: jobId, ws, filename, output, deck, pageId, overrides, required, width: 2 * width, height: 2 * height, deadlineAt, hasWindows, resolve, reject, signal };
      job.timer = setTimeout(() => settle(state, job, expired()), budget);
      job.onAbort = () => settle(state, job, cancelled());
      state.jobs.set(job.id, job);
      signal?.addEventListener('abort', job.onAbort, { once: true });
      if (signal?.aborted) job.onAbort();
    });
  }

  function release(user, body) {
    objectArgs(body, ['workerId']);
    const id = workerId(body.workerId);
    // Reject a late poll for this registration, even if release arrived first.
    const state = getState(user, true);
    state.workers.delete(id);
    for (const job of state.jobs.values()) if (job.owner === id) settle(state, job, workerGone());
    state.released.set(id, now() + Math.max(workerTtlMs, timeoutMs, 5000));
    if (state.released.size > 256) state.released.delete(state.released.keys().next().value);
    sweep(state);
    return { ok: true };
  }

  function finish(user, body) {
    objectArgs(body, ['workerId', 'id', 'lease', 'root', 'workFolder', 'ok', 'warnings', 'error', 'code', 'blockId']);
    const worker = workerId(body.workerId);
    if (typeof body.id !== 'string' || !tokenRE.test(body.id) || typeof body.lease !== 'string' || !tokenRE.test(body.lease) || typeof body.ok !== 'boolean' ||
        (body.warnings !== undefined && (!Array.isArray(body.warnings) || body.warnings.length > 16 || body.warnings.some((w) => typeof w !== 'string' || w.length > 16_384))) ||
        (body.error !== undefined && (typeof body.error !== 'string' || body.error.length > 16_384)) ||
        ((body.code !== undefined || body.blockId !== undefined) && (body.ok || !STAGE_CODES.includes(body.code) || !isId(body.blockId)))) fail('invalid_finish', 'Invalid render receipt. Send JSON metadata only.');
    const state = getState(user);
    if (!state) throw revoked();
    if (sweep(state).conflicted) throw conflict();
    const job = state.jobs.get(body.id);
    if (!job || job.owner !== worker || job.lease !== body.lease || body.root !== job.claimedWorkspace.root || body.workFolder !== job.claimedWorkspace.workFolder) throw revoked();
    try {
      const ws = freshSnapshot(job.claimedWorkspace);
      const warnings = (body.warnings ?? []).map((warning) => safeMessage(warning, ws)).filter(Boolean);
      if (!body.ok) {
        const detail = body.error ? safeMessage(body.error, ws) : '';
        if (body.code !== undefined) {
          const block = job.deck.pages.find(p => p.id === job.pageId).blocks.find(b => b.id === body.blockId && b.kind === 'window');
          if (!block) fail('invalid_finish', 'The failed window block is not on the requested page.');
          const error = new ShowcaseError(body.code, detail || `Block ${block.id}: ${body.code}`, 422);
          error.blockId = block.id;
          settle(state, job, error);
          return { ok: true };
        }
        settle(state, job, new ShowcaseError('render_failed', detail || 'The desktop could not render this page.', 422));
        return { ok: true };
      }
      const png = verifyPng(ws, job.filename, job.width, job.height);
      if (job.deadlineAt <= now()) throw expired();
      settle(state, job, null, { ok: true, path: job.output, ...png, warnings, workspaceKey: workspaceKey(ws) });
      return { ok: true };
    } catch (error) {
      settle(state, job, error);
      throw error;
    }
  }

  return {
    active, components, poll, render, finish, release,
    close() {
      closed = true;
      for (const state of users.values()) for (const job of state.jobs.values()) settle(state, job, offline());
      users.clear();
    },
  };
}
