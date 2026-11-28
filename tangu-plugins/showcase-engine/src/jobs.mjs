import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { COMPONENTS, FORMATS, isId, isShot, renderBudget, SHOT_WINDOW, shotLength, tryShotSize, STAGE_CODES, validateDeck } from '../../../src/shared/deck.mjs';
import { createDataWorkspace, ensureUnusedOutput, fail, isBoundWorkspace, readDeck, sameDataFolder, sameWorkspace, ShowcaseError, verifyPng, verifyVideo } from './store.mjs';

export const WORKER_TTL_MS = 30_000;
export const RENDER_TIMEOUT_MS = 30_000;
const MAX_USERS = 16;
const MAX_WORKERS = 32;
const MAX_JOBS = 8;
const workerRE = /^[a-zA-Z0-9_-]{1,128}$/u;
const tokenRE = /^[a-f0-9]{32}$/u;
const catalog = new Map(COMPONENTS.map((component) => [component.id, component]));
const token = () => randomBytes(16).toString('hex');
// Never tell the model to open or switch anything: on 11-25 this text made an Agent switch the user's Space.
const noWorkspace = () => new ShowcaseError('workspace_unavailable',
  'The Showcase desktop helper is not connected. It runs in the background while the Forsion desktop app is open on this computer; nothing needs to be opened. Do not switch the user\'s Space or open views for it. This is not something to debug: do not inspect processes, logs or plugin files, do not wait and retry, and do not write decks with other tools. Tell the user in one or two sentences that Showcase needs the Forsion desktop app open on this computer, then end your turn.', 503);
// The two halves update at different moments: the engine on a backend restart, the desktop on a window reload.
const outdated = () => new ShowcaseError('desktop_outdated',
  'The Showcase desktop helper in the Forsion window is older than its engine. This is not something to debug: tell the user in one sentence to reload the Forsion window once (View > Reload), then end your turn.', 503);
const conflict = () => new ShowcaseError('workspace_conflict', 'More than one Showcase workspace is active. Keep only the intended workspace open and wait for the others to expire.', 409);
const WORK = { png: 'PNG export', video: 'video recording', try: 'try run' };
// Says which job ran out of time: a video or a try run used to be reported as a "PNG export" (11-28).
const expired = (job) => new ShowcaseError('render_timeout', `The desktop did not finish this ${WORK[job?.kind] ?? 'export'} before its deadline.`, 410);
const revoked = () => new ShowcaseError('invalid_lease', 'This render lease does not exist, has expired, or no longer belongs to this worker.', 410);
const workerGone = () => new ShowcaseError('worker_released', 'The desktop closed or changed its Showcase workspace.', 410);
const cancelled = () => new ShowcaseError('render_cancelled', 'This PNG export was cancelled.', 409);
const offline = () => new ShowcaseError('engine_inactive', 'The Showcase engine is no longer active.', 503);
const moved = () => new ShowcaseError('workspace_changed', 'The active Showcase workspace changed while this render was pending.', 409);

function validReport(report) {
  const text = (v, max) => v === undefined || (typeof v === 'string' && v.length <= max);
  return !!report && typeof report === 'object' && !Array.isArray(report) && Array.isArray(report.steps) && report.steps.length <= 70 &&
    Object.keys(report).every((k) => ['steps', 'outline'].includes(k)) && text(report.outline, 16_384) &&
    report.steps.every((step) => step && typeof step === 'object' && Object.keys(step).every((k) => ['step', 'did', 'target', 'error'].includes(k)) &&
      Number.isInteger(step.step) && text(step.did, 500) && text(step.target, 500) && text(step.error, 2000));
}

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

// The output's absolute path, for view_image: it resolves a relative path against the session's working directory,
// so a relative `path` alone came back "file not found" (11-26 daily run). display_file cannot show files in the
// plugin data folder (the chat's file reader only opens the vault, workspace and session folders); the result cards
// show them instead.
const outputFile = (ws, rel) => path.join(ws.rootPath, ...rel.split('/'));
// A phone shows a page about 390 px wide: the director views this copy to judge legibility there (11-26 daily run).
export const PHONE_WIDTH = 390;
const phoneSize = (width, height) => [PHONE_WIDTH, Math.max(1, Math.round(height * PHONE_WIDTH / width))];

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

// timeoutMs overrides the budget of pages without window blocks (tests); production uses renderBudget.
// dataDir: the plugin data folder (paths.bundleDataDir); without it every call fails with storage_unavailable.
export function createJobs({ dataDir, now = Date.now, workerTtlMs = WORKER_TTL_MS, timeoutMs } = {}) {
  const users = new Map();
  let closed = false, outdatedAt = -Infinity;

  function freshSnapshot(ws) {
    const checked = createDataWorkspace(dataDir);
    if (!isBoundWorkspace(ws, checked)) throw moved();
    return checked;
  }
  // A desktop of the previous layout polled within the last minute: say so instead of "not connected".
  const missing = () => now() - outdatedAt < 60_000 ? outdated() : noWorkspace();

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
    // Every job runs in the demo stage now (about a minute per page, and the first use waits at a permission prompt), so
    // a worker holding any claimed job stays registered until that job's deadline; the desktop also keeps polling
    // with hold: true while it works.
    const held = new Set([...state.jobs.values()].filter(job => job.owner && job.deadlineAt > time).map(job => job.owner));
    for (const [id, worker] of state.workers) if (worker.expiresAt <= time && !held.has(id)) state.workers.delete(id);
    for (const [id, expiresAt] of state.released) if (expiresAt <= time) state.released.delete(id);
    const workers = [...state.workers.values()];
    const representative = workers.find(({ ws }) => ws.workStat) ?? workers[0];
    const conflicted = workers.some(({ ws }) => !sameWorkspace(representative.ws, ws));
    for (const job of state.jobs.values()) {
      if (job.deadlineAt <= time) settle(state, job, expired(job));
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
    if (!state) throw missing();
    const { workers, conflicted } = sweep(state);
    if (conflicted) throw conflict();
    if (!workers.length) throw missing();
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
      ...(!workers.length && now() - outdatedAt < 60_000 ? { desktopOutdated: true, note: outdated().message } : {}),
      components: COMPONENTS.map((item) => ({ ...item, available: workers.some((worker) => worker.have.has(item.id)) })),
    };
  }

  function poll(user, body) {
    if (body && typeof body === 'object' && 'workFolder' in body) { outdatedAt = now(); throw outdated(); }
    objectArgs(body, ['dataPath', 'workerId', 'components', 'hold']);
    if (body.hold !== undefined && body.hold !== true) fail('invalid_arguments', 'hold must be true when present.');
    const id = workerId(body.workerId);
    if (!Array.isArray(body.components) || body.components.length > 64 || body.components.some((id) => !isId(id))) {
      fail('invalid_components', 'The desktop must report an array of component IDs.');
    }
    const old = getState(user);
    if (old?.released.has(id)) throw workerGone();
    let ws;
    try {
      ws = createDataWorkspace(dataDir);
      if (!sameDataFolder(ws, body.dataPath)) fail('data_folder_mismatch', 'The desktop reported a different Showcase data folder from the engine\'s. Showcase works only with the desktop on the computer that runs the engine.', 409);
    } catch (error) {
      if (old?.workers.delete(id)) sweep(old);
      throw error;
    }
    outdatedAt = -Infinity; // a desktop of the current layout is here: the old one's hint no longer applies
    const state = old ?? getState(user, true);
    if (!state.workers.has(id) && state.workers.size >= MAX_WORKERS) fail('worker_limit', 'Too many windows are polling this Showcase engine.', 429);
    const have = new Set(body.components.filter((id) => catalog.get(id)?.export !== 'unavailable' && catalog.has(id)));
    state.workers.set(id, { ws, have, expiresAt: now() + workerTtlMs });
    if (sweep(state).conflicted) throw conflict(); // Keep both heartbeats so tool calls also fail closed.
    // hold: a heartbeat from a worker that is busy; never hand it a job (its answer is not read).
    if (body.hold || [...state.jobs.values()].some((job) => job.owner === id)) return { job: null };
    for (const job of state.jobs.values()) {
      if (job.owner || !sameWorkspace(job.ws, ws) || !job.required.every((id) => have.has(id))) continue;
      try {
        if (!isBoundWorkspace(job.ws, ws)) throw moved();
        ensureUnusedOutput(ws, job.filename, job.folder);
      } catch (error) { settle(state, job, error); throw error; }
      if (job.deadlineAt <= now()) { settle(state, job, expired(job)); continue; }
      // Synchronous assignment: overlapping polls cannot both claim the same job.
      job.owner = id;
      job.lease = token();
      job.claimedWorkspace = ws;
      return { job: { id: job.id, lease: job.lease, kind: job.kind, ...(job.trial ? { trial: job.trial, previewSize: [job.width, job.height] } : { deck: job.deck, pageId: job.pageId }), ...(job.phone ? { phone: { size: job.phone, output: job.phoneOutput } } : {}), ...job.overrides, output: job.output, deadlineAt: job.deadlineAt } };
    }
    return { job: null };
  }

  function queue(state, job, budget, signal) {
    job.deadlineAt = now() + budget;
    return new Promise((resolve, reject) => {
      Object.assign(job, { resolve, reject, signal });
      job.timer = setTimeout(() => settle(state, job, expired(job)), budget);
      job.onAbort = () => settle(state, job, cancelled());
      state.jobs.set(job.id, job);
      signal?.addEventListener('abort', job.onAbort, { once: true });
      if (signal?.aborted) job.onAbort();
    });
  }

  // kind: 'png' for a still page, 'video' for a shot page.
  function render(user, { id, pageId, theme, locale }, signal, kind = 'png') {
    if (!isId(id) || !isId(pageId)) fail('invalid_id', 'Use a deck ID and a page ID, not a path.');
    if (theme !== undefined && theme !== 'light' && theme !== 'dark') fail('invalid_theme', 'Choose light or dark.');
    if (locale !== undefined && locale !== 'zh' && locale !== 'en') fail('invalid_locale', 'Choose zh or en.');
    if (signal?.aborted) throw cancelled();
    const { state, workers, ws } = active(user);
    if (state.jobs.size >= MAX_JOBS) fail('render_queue_full', 'The Showcase render queue is full. Retry after the current exports finish.', 429);
    const { deck } = readDeck(ws, id);
    const page = deck.pages.find((page) => page.id === pageId);
    if (!page) fail('page_not_found', 'No page in this deck has that ID.', 404);
    if (kind === 'png' && isShot(page)) fail('wrong_output', 'This page is a shot, which becomes a video. Use showcase_render_video for it.', 422);
    if (kind === 'video' && !isShot(page)) fail('wrong_output', 'This page is a still image. Use showcase_render_png, or add a page with kind "shot" for a video.', 422);
    const blocks = isShot(page) ? [] : page.blocks.filter((block) => block.kind === 'native');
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
    const filename = `${id.slice(0, 48)}-${pageId.slice(0, 48)}-${jobId}.${kind === 'video' ? 'mp4' : 'png'}`;
    ensureUnusedOutput(ws, filename);
    const [width, height] = isShot(page) ? (page.window ?? SHOT_WINDOW) : FORMATS[page.format];
    const hasWindows = isShot(page) || page.blocks.some(block => block.kind === 'window');
    const budget = hasWindows ? renderBudget(page) : timeoutMs ?? renderBudget(page);
    const overrides = { ...(theme === undefined ? {} : { theme }), ...(locale === undefined ? {} : { locale }) };
    const phone = kind === 'png' ? { phone: phoneSize(2 * width, 2 * height), phoneOutput: `cache/phone/${jobId}.png` } : {};
    return queue(state, { id: jobId, kind, ws, folder: 'exports', filename, output: `exports/${filename}`,
      deck, pageId, overrides, required, width: 2 * width, height: 2 * height, hasWindows, ...phone }, budget, signal);
  }

  // Try steps in a throwaway stage: nothing is saved but one screenshot of where the steps ended.
  function trySteps(user, { stage, setup = [], steps, theme = 'light', locale = 'zh', window }, signal) {
    const page = { id: 'try', kind: 'shot', theme, locale, stage, setup, steps, ...(window === undefined ? {} : { window }) };
    try { validateDeck({ version: 1, id: 'try', title: 'try', data: {}, pages: [page] }); } catch (error) {
      fail('invalid_steps', `These steps do not match the Showcase stage schema: ${String(error.message).slice(0, 300).replace(/^page\.try\./u, '')}`);
    }
    if (signal?.aborted) throw cancelled();
    const { state, ws } = active(user);
    if (state.jobs.size >= MAX_JOBS) fail('render_queue_full', 'The Showcase render queue is full. Retry after the current exports finish.', 429);
    const jobId = token();
    const filename = `${jobId}.png`;
    ensureUnusedOutput(ws, filename, 'cache/try');
    const [width, height] = tryShotSize(page.window);
    // A desktop copy from before the preview size still sends its 2x capture; accept that too (mixed versions, 11-26).
    const legacySize = (page.window ?? SHOT_WINDOW).map((n) => 2 * n);
    const budget = Math.min(300_000, 60_000 + 4_000 * (setup.length + steps.length) + shotLength(page));
    return queue(state, { id: jobId, kind: 'try', ws, folder: 'cache/try', filename, output: `cache/try/${filename}`,
      trial: page, overrides: {}, required: [], width, height, legacySize, hasWindows: true }, budget, signal);
  }

  function verifyTryPng(ws, job) {
    try { return verifyPng(ws, job.filename, job.width, job.height, 'cache/try'); } catch (err) {
      if (err?.code !== 'png_dimensions' || !job.legacySize) throw err;
      return verifyPng(ws, job.filename, job.legacySize[0], job.legacySize[1], 'cache/try');
    }
  }

  function release(user, body) {
    objectArgs(body, ['workerId']);
    const id = workerId(body.workerId);
    // Reject a late poll for this registration, even if release arrived first.
    const state = getState(user, true);
    state.workers.delete(id);
    for (const job of state.jobs.values()) if (job.owner === id) settle(state, job, workerGone());
    state.released.set(id, now() + Math.max(workerTtlMs, timeoutMs ?? RENDER_TIMEOUT_MS, 5000));
    if (state.released.size > 256) state.released.delete(state.released.keys().next().value);
    sweep(state);
    return { ok: true };
  }

  function finish(user, body) {
    objectArgs(body, ['workerId', 'id', 'lease', 'ok', 'warnings', 'error', 'code', 'blockId', 'durationMs', 'report']);
    const worker = workerId(body.workerId);
    if (typeof body.id !== 'string' || !tokenRE.test(body.id) || typeof body.lease !== 'string' || !tokenRE.test(body.lease) || typeof body.ok !== 'boolean' ||
        (body.warnings !== undefined && (!Array.isArray(body.warnings) || body.warnings.length > 16 || body.warnings.some((w) => typeof w !== 'string' || w.length > 16_384))) ||
        (body.error !== undefined && (typeof body.error !== 'string' || body.error.length > 16_384)) ||
        ((body.code !== undefined || body.blockId !== undefined) && (body.ok || !STAGE_CODES.includes(body.code) || !isId(body.blockId))) ||
        (body.durationMs !== undefined && (!Number.isInteger(body.durationMs) || body.durationMs < 0 || body.durationMs > 600_000)) ||
        (body.report !== undefined && !validReport(body.report))) fail('invalid_finish', 'Invalid render receipt. Send JSON metadata only.');
    const state = getState(user);
    if (!state) throw revoked();
    if (sweep(state).conflicted) throw conflict();
    const job = state.jobs.get(body.id);
    if (!job || job.owner !== worker || job.lease !== body.lease) throw revoked();
    try {
      const ws = freshSnapshot(job.claimedWorkspace);
      const warnings = (body.warnings ?? []).map((warning) => safeMessage(warning, ws)).filter(Boolean);
      if (job.kind === 'try') {
        // A failed try is still an answer: which step failed and what the window showed by then.
        if (!body.report) fail('invalid_finish', 'A try receipt needs a report.');
        const steps = body.report.steps.map((step) => Object.fromEntries(Object.entries(step).map(([k, v]) => [k, typeof v === 'string' ? safeMessage(v, ws) : v])));
        const outline = safeMessage(body.report.outline ?? '', ws).slice(0, 12_000);
        const shot = body.ok ? verifyTryPng(ws, job) : null;
        settle(state, job, null, { completed: body.ok, steps, outline, ...(body.ok ? { screenshot: job.output, screenshotFile: outputFile(ws, job.output), width: shot.width, height: shot.height } : { error: safeMessage(body.error ?? 'The stage stopped.', ws) }) });
        return { ok: true };
      }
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
      if (job.kind === 'video') {
        if (body.durationMs === undefined) fail('invalid_finish', 'A video receipt needs its duration.');
        const video = verifyVideo(ws, job.filename);
        if (job.deadlineAt <= now()) throw expired(job);
        settle(state, job, null, { ok: true, store: 'plugin', path: job.output, file: outputFile(ws, job.output), width: job.width, height: job.height, durationMs: body.durationMs, ...video, warnings });
        return { ok: true };
      }
      const png = verifyPng(ws, job.filename, job.width, job.height);
      if (job.deadlineAt <= now()) throw expired(job);
      // The phone copy is a convenience: a desktop that did not write it (or wrote a bad one) still delivers the image.
      let phoneFile;
      try { verifyPng(ws, `${job.id}.png`, job.phone[0], job.phone[1], 'cache/phone'); phoneFile = outputFile(ws, job.phoneOutput); } catch { /* none */ }
      settle(state, job, null, { ok: true, store: 'plugin', path: job.output, file: outputFile(ws, job.output), ...(phoneFile ? { phoneFile } : {}), ...png, warnings });
      return { ok: true };
    } catch (error) {
      settle(state, job, error);
      throw error;
    }
  }

  return {
    active, components, poll, render, trySteps, finish, release,
    close() {
      closed = true;
      for (const state of users.values()) for (const job of state.jobs.values()) settle(state, job, offline());
      users.clear();
    },
  };
}
