// How Chromium times a hidden page's timers, measured in the Electron that Forsion ships (11-28). Run:
//   <Forsion's node_modules/electron/dist/Electron.app/Contents/MacOS/Electron> tests/hidden-timers-probe
// HIDDEN_WAIT_MS (default 330000) is how long the page stays hidden before ten 1000 ms waits start, three ways:
//   chained - each setTimeout set inside the previous one's task (the recording step loop before 0.2.0)
//   hop     - a MessageChannel round trip before each setTimeout (breaks the chain)
//   worker  - a blob Worker's setTimeout answered by postMessage (clock.mjs)
// 11-28, Electron 40.10.2, page hidden 330 s: chained 8/10 in 121 s (worst 60 s), hop 10/10 in 20 s, worker 10/10 in
// 11.9 s (worst 1.2 s). Hidden 20 s: every kind about 2 s per wait (whole-second alignment), no minute-long waits yet.
// A window that has been shown reports visible when covered, minimized or hidden in this Electron; a locked screen made
// the Forsion window hidden. The probe window is never shown (paintWhenInitiallyHidden: false), so it is hidden at once.
const { app, BrowserWindow } = require('electron');
const HIDDEN_WAIT_MS = Number(process.env.HIDDEN_WAIT_MS || 330000), CAP_MS = 150000, KINDS = ['chained', 'hop', 'worker'];
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, paintWhenInitiallyHidden: false, webPreferences: { sandbox: true } });
  await win.loadURL('data:text/html,<title>probe</title>');
  await win.webContents.executeJavaScript(`
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const hop = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });
    const w = new Worker(URL.createObjectURL(new Blob(['onmessage = (e) => setTimeout(() => postMessage(e.data.id), e.data.ms)'], { type: 'text/javascript' })));
    const waiting = new Map(); let n = 0;
    w.onmessage = (e) => { const r = waiting.get(e.data); waiting.delete(e.data); r?.(); };
    const wpause = (ms) => new Promise((r) => { const id = ++n; waiting.set(id, r); w.postMessage({ id, ms }); });
    window.loop = async (kind, count, ms) => { const s = performance.now(); let done = 0, worst = 0;
      for (let i = 0; i < count; i++) { const t = performance.now();
        if (kind === 'hop') await hop();
        await (kind === 'worker' ? wpause(ms) : pause(ms));
        worst = Math.max(worst, performance.now() - t); done++;
        window.__p[kind] = { done, ms: Math.round(performance.now() - s), worst: Math.round(worst) }; } };
    window.__p = {}; 'ok'`);
  setTimeout(async () => {
    const visibility = await win.webContents.executeJavaScript('document.visibilityState');
    // Start from a timer task, as the step loop continues after a previous wait.
    await win.webContents.executeJavaScript(`setTimeout(() => { ${KINDS.map((k) => `loop('${k}', 10, 1000);`).join(' ')} }, 10); 1`);
    const started = Date.now();
    const poll = setInterval(async () => {
      const p = JSON.parse(await win.webContents.executeJavaScript('JSON.stringify(window.__p)'));
      if (KINDS.every((k) => p[k]?.done === 10) || Date.now() - started > CAP_MS) {
        clearInterval(poll);
        console.log(JSON.stringify({ electron: process.versions.electron, hiddenForS: HIDDEN_WAIT_MS / 1000, visibility, expectedMsEach: 10000, results: p }));
        app.quit();
      }
    }, 2000);
  }, HIDDEN_WAIT_MS);
});
