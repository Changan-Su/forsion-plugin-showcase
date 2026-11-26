// Shared by the real-desktop harnesses (stage-live, background-live): launch a built Genesis desktop in the isolated
// home, with a managed engine, and reroute the Showcase routes to the harness engine that `call` talks to.
// Run under the Genesis worktree's Electron lock. Never install into that worktree.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// A normal quit stops the managed engine in before-quit; after an Electron crash it would outlive the run directory.
// Only a listener whose command line names this run's data directory is ours to stop.
export async function stopLeftoverEngine(port, run) {
  const ours = async () => {
    let pids = [];
    try { pids = (await exec('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])).stdout.split('\n').filter(Boolean).map(Number); } catch { return []; } // exit 1 = no listener
    const owned = [];
    for (const pid of pids) {
      try { if ((await exec('/bin/ps', ['-o', 'command=', '-p', String(pid)])).stdout.includes(run)) owned.push(pid); } catch { /* already gone */ }
    }
    return owned;
  };
  for (let i = 0; i < 40; i++) {
    const left = await ours();
    if (!left.length) return;
    if (i === 8 || i === 24) for (const pid of left) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
    await sleep(250);
  }
  console.error(`The desktop's managed engine still listens on port ${port} after the app closed`);
  process.exitCode = 1;
}

// Diagnostics only: which process owns a port, and which engine the main window's config names right now.
async function whoListens(port, win) {
  const out = { port };
  try {
    const pids = (await exec('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])).stdout.split('\n').filter(Boolean);
    out.listeners = await Promise.all(pids.map(async pid => `${pid} ${(await exec('/bin/ps', ['-o', 'ppid=,command=', '-p', pid])).stdout.trim().slice(0, 300)}`));
  } catch { out.listeners = 'none'; }
  out.electronMain = process.pid;
  out.config = await win.evaluate(async () => { const c = await window.tangu.getConfig(); return { mode: c.mode, port: new URL(c.backendUrl).port, state: c.backendState?.state, pid: c.backendState?.pid }; }).catch(e => String(e));
  return out;
}

// preGrant: plugin IDs that already allowed the demo stage (a returning user). The first stage use asks once and, by
// design, brings the main window forward for that prompt; with a grant on file nothing should surface the window.
export async function launchDesktop({ genesis, diagnostics, run, env, profile, home, vault, backendUrl, cloudUrl, token, signal, preGrant = [] }) {
  const desktop = path.resolve(genesis, 'desktop');
  const require = createRequire(path.join(desktop, 'package.json'));
  const { launch } = require('./scripts/lib/launch-electron.cjs');
  const { skipOnboarding } = require('./scripts/lib/skip-onboarding.cjs');
  const put = (dir, file, value) => fs.writeFile(path.join(dir, file), JSON.stringify(value));
  if (preGrant.length) {
    await fs.mkdir(path.join(home, 'stages'), { recursive: true });
    await put(path.join(home, 'stages'), '.grants.json', Object.fromEntries(preGrant.map((id) => [id, { at: Date.now() }])));
  }
  // The desktop only gives plugins host paths and ctx.tangu.request when its engine is managed (local); an external
  // backend may be on another machine. So the desktop runs managed and starts its own engine in the same isolated home,
  // and the Showcase routes are rerouted below to the harness engine that the director runs talk to.
  for (const dir of [profile, `${profile}-dev`]) {
    await fs.mkdir(dir, { recursive: true });
    await put(dir, 'tangu-desktop-config.json', { mode: 'managed', backendUrl, cloudUrl, token, sandbox: 'none', browserEnabled: false,
      unitHostEnabled: false, defaultWorkspaceDir: path.join(run, 'workspace') });
    await put(dir, 'amadeus-config.json', { localVault: vault, lastVault: vault });
    await put(dir, 'amadeus-config.dev.json', { localVault: vault, lastVault: vault });
    await put(dir, 'startup-appearance.json', { showSplash: false });
  }
  // Known limit: the managed engine gets the temporary HOME but runs outside sandbox-exec, as in Genesis's own Electron
  // harnesses; only the harness engine is contained. Its Chrome bridge is off (the dev default port 47655 may belong to
  // a running dev Forsion).
  const app = await launch({ cwd: desktop, args: [`--user-data-dir=${profile}`, '--lang=en-US', desktop],
    env: { ...env, TANGU_CLOUD_URL: cloudUrl, TANGU_BROWSER_CDP: 'off', TANGU_BROWSER_EXTENSION: '0', TANGU_HARNESS_QUIET: '1' }, timeout: 45_000 });
  const close = () => app.close().catch(() => {});
  signal.addEventListener('abort', close, { once: true });
  const screenshot = (win, name) => {
    const shot = path.join(diagnostics, `live-${name}-${process.pid}-${Date.now()}.png`);
    return win.screenshot({ path: shot }).then(() => shot, () => '(screenshot failed)');
  };
  const consoleLines = [];
  const handle = { app, win: null, consoleLines, screenshot, reroute: null, managedPort: undefined };
  handle.close = async () => {
    signal.removeEventListener('abort', close);
    await close();
    if (handle.managedPort) await stopLeftoverEngine(handle.managedPort, run);
  };
  try {
    signal.throwIfAborted();
    const win = handle.win = await app.firstWindow({ timeout: 45_000 });
    win.on('console', (m) => { if (['error', 'warning'].includes(m.type())) consoleLines.push(`${m.type()}: ${m.text()}`.slice(0, 400)); });
    win.on('requestfailed', (r) => consoleLines.push(`requestfailed: ${r.method()} ${r.url().slice(0, 200)} ${r.failure()?.errorText ?? ''}`));
    win.on('response', (r) => {
      if (r.status() >= 400 || r.url().includes('/extensions/')) consoleLines.push(`http ${r.status()}: ${r.request().method()} ${r.url().slice(0, 200)}`);
    });
    await win.locator('#root').waitFor({ state: 'attached', timeout: 45_000 });
    await skipOnboarding(win);
    await fs.access(path.join(home, 'plugins', 'forsion-calendar', 'manifest.json'));
    try {
      await win.waitForFunction(async () => (await window.tangu.getConfig()).backendState?.state === 'ready', null, { timeout: 60_000 });
    } catch (error) {
      const state = await win.evaluate(async () => { const c = await window.tangu.getConfig(); return { mode: c.mode, backendState: c.backendState }; }).catch(() => null);
      console.error(`The desktop's managed engine is not ready: ${JSON.stringify(state)}`);
      throw error;
    }
    // Only this bundle's routes move to the harness engine. The desktop must have addressed the managed engine it runs right
    // now (it may restart it, e.g. after a settings write) with that engine's token; only then is the harness token swapped
    // in, so a broken desktop auth path still fails the run.
    const managedNow = () => win.evaluate(async () => { const c = await window.tangu.getConfig(); return c.mode === 'managed' ? { url: c.backendUrl, token: c.token } : null; });
    const first = await managedNow();
    handle.managedPort = Number(new URL(first.url).port);
    const mainPid = await app.evaluate(() => process.pid);
    const reroute = handle.reroute = { ok: 0, refused: [], engines: new Set([first.url]) };
    await app.context().route(url => url.pathname.startsWith('/extensions/showcase/'), async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const auth = request.headers().authorization;
      const managed = await managedNow().catch(() => null);
      if (managed) { reroute.engines.add(managed.url); handle.managedPort = Number(new URL(managed.url).port); }
      const origin = managed && url.origin === new URL(managed.url).origin;
      if (!origin || request.method() !== 'POST' || auth !== `Bearer ${managed.token}`) {
        if (!reroute.refused.length) reroute.who = whoListens(url.port, win).then(async w => ({ ...w, mainPid, mainPidNow: await app.evaluate(() => process.pid).catch(() => null), sameTokenAsFirst: managed?.token === first.token }));
        reroute.refused.push(`${request.method()} ${url.pathname}: origin ${origin ? 'ok' : 'not the managed engine'}, auth ${!auth ? 'missing' : managed && auth === `Bearer ${managed.token}` ? 'ok' : 'not the managed token'}`);
        return route.abort();
      }
      reroute.ok++;
      await route.continue({ url: `${backendUrl}${url.pathname}${url.search}`, headers: { ...request.headers(), authorization: `Bearer ${token}` } });
    });
    // This intercepts only the stage permission prompt in the throwaway Electron process.
    await app.evaluate(({ dialog }) => {
      const original = dialog.showMessageBox;
      globalThis.__showcaseStagePrompts = 0;
      dialog.showMessageBox = async (...args) => {
        const options = args.at(-1);
        if (['Demo stage', '演示舞台'].includes(options?.title)) {
          globalThis.__showcaseStagePrompts++;
          return { response: 0, checkboxChecked: false };
        }
        return original.apply(dialog, args);
      };
    });
    // Like a user: a newly installed Space usually lands in the Ribbon's "+N" overflow. While Showcase is neither on the
    // bar nor in an open overflow, (re)open the overflow every few seconds until one of them shows it.
    handle.openSpace = async (id = 'showcase') => {
      const button = win.locator(`button[data-space-id="${id}"]:visible, button[data-space-id$=":${id}"]:visible`).first();
      const more = win.locator('[data-rb-more="top"]:visible');
      const by = Date.now() + 60_000;
      let lastMore = 0;
      while (!(await button.isVisible().catch(() => false))) {
        if (Date.now() > by) {
          const ids = await win.locator('[data-space-id]').evaluateAll(els => els.map(e => `${e.tagName.toLowerCase()}:${e.getAttribute('data-space-id')}`)).catch(() => []);
          console.error(`Space button ${id} not found. data-space-id on the page: ${ids.join(', ') || '(none)'}; screenshot: ${await screenshot(win, `no-space-${id}`)}`);
          throw new Error(`The ${id} Space did not appear on the Ribbon or in its overflow`);
        }
        if (Date.now() - lastMore > 4000 && await more.count()) { await more.first().click({ timeout: 3000 }).catch(() => {}); lastMore = Date.now(); }
        await sleep(400, undefined, { signal });
      }
      await button.click();
    };
    handle.report = async () => {
      console.error(`first refused port: ${JSON.stringify(await reroute.who)}`);
      console.error(`rerouted: ${reroute.ok}; refused reroutes: ${reroute.refused.join('; ') || '(none)'}\nrenderer console + network (last 30):\n${consoleLines.slice(-30).join('\n')}`);
    };
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
