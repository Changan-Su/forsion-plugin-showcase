// While a job runs the desktop worker keeps polling the engine with hold: true; the engine drops a worker it has not
// heard from for 30 s. Each beat is armed after the previous request settles, never from setInterval: Chromium runs
// a repeating timer of a page hidden for about five minutes (a locked screen, for instance) at most once a minute.
// `timers` is the worker clock (clock.mjs) in the desktop, so the beats keep time while the page is hidden. The beats
// stay `every` apart counted from each send, so a slow or failing request (up to 4 s) does not stretch the gap toward
// the 30 s limit.
export const HEARTBEAT_MS = 5000;

export function heartbeat(send, every = HEARTBEAT_MS, timers = globalThis, now = () => Date.now()) {
  let done = false, timer;
  const beat = () => {
    if (done) return;
    const sent = now();
    Promise.resolve().then(send).catch(() => {}).finally(() => {
      if (!done) timer = timers.setTimeout(beat, Math.max(0, every - (now() - sent)));
    });
  };
  timer = timers.setTimeout(beat, every);
  return () => { done = true; timers.clearTimeout(timer); };
}
