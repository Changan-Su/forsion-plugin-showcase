// While a job runs the desktop worker keeps polling the engine with hold: true. Each beat is armed after the previous
// request settles, never from a repeating timer: Chromium runs repeating timers (setInterval, a timer set inside a
// timer) of a page hidden for more than 5 minutes at most once a minute, and the engine drops a worker it has not heard
// from for 30 s (11-28 dev run: the window had been covered for 5 minutes, the worker vanished and the next call failed
// with workspace_changed). A timer set after a network reply is not part of such a chain. The beats stay `every` apart
// counted from each send, so a slow or failing request (up to 4 s) does not stretch the gap toward the 30 s limit.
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
