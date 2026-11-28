// The desktop times step holds, job deadlines and bounded waits here. When the page is hidden (a locked screen, for
// instance), Chromium delays the page's own timers: each one is aligned to whole seconds, and once the page has been
// hidden for about five minutes a chain of timers (a timer set inside a timer) runs at most once a minute. 11-28 dev
// trace with the screen locked: a 1000 ms wait took 60 s, a recording missed its 110 s deadline, and the deadline's own
// AbortSignal.timeout fired 33 s late. Timers in a dedicated worker are not throttled that way (probe: ten 1000 ms waits
// took 11.9 s against 121 s for page timers), so every wait goes through one worker, and through the page's setTimeout
// when the worker cannot start (no Worker, or a page that refuses blob: workers).
const SOURCE = 'const t = new Map();\n'
  + 'onmessage = ({ data: [op, id, ms] }) => {\n'
  + '  if (op === "set") t.set(id, setTimeout(() => { t.delete(id); postMessage(id); }, ms));\n'
  + '  else { clearTimeout(t.get(id)); t.delete(id); }\n'
  + '};\n';

const timeoutError = () => new DOMException('signal timed out', 'TimeoutError');

function withTimers(timers) {
  const clock = {
    get kind() { return timers.kind; },
    setTimeout: (fn, ms) => timers.set(fn, Math.max(0, Number(ms) || 0)),
    clearTimeout: (handle) => { if (handle !== undefined && handle !== null) timers.clear(handle); },
    // A wait that ends early, with the signal's reason, when the signal aborts. ms <= 0 takes no timer at all.
    sleep(ms, signal) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (!(ms > 0)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const stop = () => { clock.clearTimeout(handle); reject(signal.reason); };
        const handle = clock.setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
        signal?.addEventListener('abort', stop, { once: true });
      });
    },
    // Like AbortSignal.timeout(ms), on this clock.
    timeout(ms) {
      const controller = new AbortController();
      clock.setTimeout(() => controller.abort(timeoutError()), ms);
      return controller.signal;
    },
    close: timers.close ?? (() => {}),
  };
  return clock;
}

export const pageClock = withTimers({
  kind: 'page',
  set: (fn, ms) => globalThis.setTimeout(fn, ms),
  clear: (handle) => globalThis.clearTimeout(handle),
});

// now: a monotonic clock, so a pending wait keeps its remaining time when it moves to the page timers even if the
// system clock is changed meanwhile.
export function createClock({ Worker: W = globalThis.Worker, Blob: B = globalThis.Blob, URL: U = globalThis.URL, now = () => performance.now() } = {}) {
  let worker = null, next = 0;
  const waiting = new Map(); // id -> { fn, due }
  const fallback = new Map(); // id -> page timer, once the worker is gone
  const toPage = (id, entry) => fallback.set(id, globalThis.setTimeout(() => { fallback.delete(id); entry.fn(); }, Math.max(0, entry.due - now())));
  // A worker that fails after it started hands its pending waits to the page timers, keeping their due times.
  const lose = () => {
    if (!worker) return;
    try { worker.terminate(); } catch { /* already gone */ }
    worker = null;
    for (const [id, entry] of waiting) toPage(id, entry);
    waiting.clear();
  };
  try {
    if (typeof W === 'function' && typeof B === 'function' && typeof U?.createObjectURL === 'function') {
      const url = U.createObjectURL(new B([SOURCE], { type: 'text/javascript' }));
      try { worker = new W(url); } finally { U.revokeObjectURL?.(url); }
      worker.onmessage = ({ data }) => { const entry = waiting.get(data); waiting.delete(data); entry?.fn(); };
      worker.onerror = (event) => { event?.preventDefault?.(); lose(); };
    }
  } catch { worker = null; }
  return withTimers({
    get kind() { return worker ? 'worker' : 'page'; },
    set(fn, ms) {
      const id = ++next, entry = { fn, due: now() + ms };
      if (!worker) { toPage(id, entry); return id; }
      waiting.set(id, entry);
      try { worker.postMessage(['set', id, ms]); } catch { waiting.delete(id); lose(); toPage(id, entry); }
      return id;
    },
    clear(id) {
      if (waiting.delete(id)) { try { worker?.postMessage(['clear', id, 0]); } catch { /* the worker is going away */ } }
      if (fallback.has(id)) { globalThis.clearTimeout(fallback.get(id)); fallback.delete(id); }
    },
    // On unload the worker ends; waits still pending (a bounded close, a request timeout) finish on page timers, so
    // nothing that awaits them is left hanging.
    close: lose,
  });
}
