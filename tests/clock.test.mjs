import assert from 'node:assert/strict';
import test from 'node:test';
import { createClock, pageClock } from '../src/ui/clock.mjs';

// A stand-in for the blob worker: records what the page asked and fires a wait when the test says so.
function fakeWorker({ refuse = false } = {}) {
  const made = [];
  class W {
    constructor(url) {
      if (refuse) throw new DOMException('refused by worker-src', 'SecurityError');
      this.url = url; this.sent = []; this.terminated = false; made.push(this);
    }
    postMessage(message) { if (this.terminated) throw new Error('terminated'); this.sent.push(message); }
    terminate() { this.terminated = true; }
    fire(id) { this.onmessage?.({ data: id }); }
    fail() { this.onerror?.({ preventDefault() {} }); }
  }
  const urls = { created: 0, revoked: 0 };
  const U = { createObjectURL: () => { urls.created++; return 'blob:clock'; }, revokeObjectURL: () => { urls.revoked++; } };
  return { W, U, made, urls };
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('waits go through one blob worker: set, fire, clear', async () => {
  const { W, U, made, urls } = fakeWorker();
  const clock = createClock({ Worker: W, URL: U });
  assert.equal(clock.kind, 'worker');
  assert.equal(made.length, 1);
  assert.deepEqual(urls, { created: 1, revoked: 1 }, 'the blob URL is revoked once the worker has it');
  const [w] = made;
  let fired = 0;
  clock.setTimeout(() => fired++, 1000);
  const second = clock.setTimeout(() => fired++, 2000);
  assert.deepEqual(w.sent, [['set', 1, 1000], ['set', 2, 2000]]);
  clock.clearTimeout(second);
  assert.deepEqual(w.sent.at(-1), ['clear', 2, 0]);
  w.fire(1); w.fire(2);
  assert.equal(fired, 1, 'a cleared wait does not fire even if its message was already on the way');
});

test('sleep: ms <= 0 takes no timer; an abort rejects with its reason and clears the wait', async () => {
  const { W, U, made } = fakeWorker();
  const clock = createClock({ Worker: W, URL: U });
  await clock.sleep(0);
  await clock.sleep(-5);
  assert.equal(made[0].sent.length, 0, 'pause(0) used to be a timer: the first 60 s stall of the 11-28 trace');
  const ac = new AbortController();
  const waiting = clock.sleep(1000, ac.signal);
  ac.abort(new Error('job over'));
  await assert.rejects(waiting, /job over/u);
  assert.deepEqual(made[0].sent, [['set', 1, 1000], ['clear', 1, 0]]);
  await assert.rejects(clock.sleep(10, ac.signal), /job over/u, 'an aborted signal never starts a wait');
  const done = clock.sleep(500);
  made[0].fire(2);
  await done;
});

test('timeout(ms) aborts like AbortSignal.timeout, on the worker', async () => {
  const { W, U, made } = fakeWorker();
  const clock = createClock({ Worker: W, URL: U });
  const signal = clock.timeout(110_000);
  assert.equal(signal.aborted, false);
  made[0].fire(1);
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason.name, 'TimeoutError');
});

test('no worker (refused or missing): the page timers keep the same contract', async () => {
  const refused = fakeWorker({ refuse: true });
  const clock = createClock({ Worker: refused.W, URL: refused.U });
  assert.equal(clock.kind, 'page');
  const started = Date.now();
  await clock.sleep(30);
  assert.ok(Date.now() - started >= 25);
  assert.equal(createClock({ Worker: undefined }).kind, 'page');
  assert.equal(pageClock.kind, 'page');
  const signal = pageClock.timeout(10);
  await tick(40);
  assert.equal(signal.reason?.name, 'TimeoutError');
});

test('a worker that fails, or a clock closed on unload, hands pending waits to page timers at their due time', async () => {
  for (const end of ['fail', 'close']) {
    let now = 0;
    const { W, U, made } = fakeWorker();
    const clock = createClock({ Worker: W, URL: U, now: () => now });
    let a = 0, b = 0;
    clock.setTimeout(() => a++, 1000);
    clock.setTimeout(() => b++, 40);
    now = 990; // 10 ms left on the first wait; the second is overdue
    if (end === 'fail') made[0].fail(); else clock.close();
    assert.equal(made[0].terminated, true, `${end}: the worker ends`);
    assert.equal(clock.kind, 'page');
    await tick(30);
    assert.deepEqual([a, b], [1, 1], `${end}: both waits fire on page timers`);
    made[0].fire(1);
    assert.equal(a, 1, `${end}: a late message from the worker does not fire a wait twice`);
    const later = clock.sleep(5);
    await later; // new waits use page timers
  }
});
