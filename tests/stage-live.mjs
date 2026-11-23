#!/usr/bin/env node
// Run under the Genesis worktree's Electron lock. Never install into that worktree. The desktop there runs a managed
// engine, so both desktop/out and tangu-agent/dist must already be built from the same checkout.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { pngSize } from '../src/shared/deck.mjs';
import { runIsolated } from './isolated-host.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const opts = parseArgs({ options: {
  genesis: { type: 'string', default: path.resolve(repo, '../../.worktrees/genesis-plugin-stage') },
  engine: { type: 'string', default: path.resolve(repo, '../../Forsion-Genesis/tangu-agent/dist/standalone/main.js') },
  output: { type: 'string' },
  help: { type: 'boolean' },
} }).values;
const usage = 'node tests/stage-live.mjs --output <new-local.png> [--genesis <built-stage-worktree>] [--engine <built-dist/standalone/main.js>]';
const names = ['Launch review', 'Storyboard', 'Asset check'];
const deck = {
  version: 1, id: 'window-calendar', title: 'The launch week',
  data: { example: { kind: 'markdown', zh: '# 发布计划\n\n- 画分镜\n- 检查素材\n- 周五评审', en: '# Launch plan\n\n- Draft the storyboard\n- Check the assets\n- Review on Friday' } },
  pages: [{ id: 'calendar', format: '16:9', theme: 'light', locale: 'en', blocks: [
    { id: 'paper', kind: 'background', style: 'mist', box: [0, 0, 1920, 1080] },
    { id: 'headline', kind: 'text', style: 'headline', size: 76, box: [64, 62, 1792, 110], text: 'The launch week' },
    { id: 'concept', kind: 'concept', style: 'dark-code', box: [64, 216, 600, 768], data: 'example', label: 'Plan in a note' },
    { id: 'calendar-window', kind: 'window', box: [704, 216, 1152, 768], label: 'Native calendar',
      stage: { fixture: 'workspace', plugins: ['forsion-calendar'], engine: 'scripted', clock: '2026-11-20T10:00' },
      steps: [{ action: 'space', id: 'calendar' }],
    },
  ] }],
};

// Check the actual exported pixels, not the fixture text, the deck title, or a file size.
// The OCR region excludes the concept card, which mentions the storyboard too.
async function assertCalendarPixels(file, run, env, signal) {
  const source = path.join(run, 'check-calendar.swift');
  await fs.writeFile(source, `
import Foundation
import Vision
import CoreGraphics
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.recognitionLanguages = ["en-US"]
req.regionOfInterest = CGRect(x: 704.0/1920, y: 96.0/1080, width: 1152.0/1920, height: 768.0/1080)
try VNImageRequestHandler(url: URL(fileURLWithPath: CommandLine.arguments[1])).perform([req])
for line in req.results ?? [] { if let candidate = line.topCandidates(1).first { print(candidate.string) } }
`);
  const { stdout } = await promisify(execFile)('/usr/bin/swift', [source, file], { env, signal, timeout: 90_000 });
  const text = stdout.toLowerCase().replace(/\s+/gu, ' ');
  const seen = names.find(name => text.includes(name.toLowerCase()));
  assert(seen, `No named fixture event in the calendar pixels. OCR: ${stdout.trim().slice(0, 1000)}`);
  console.log(`PASS fixture event visible in the exported calendar: ${seen}`);
}

// A normal quit stops the managed engine in before-quit; after an Electron crash it would outlive the run directory.
// Only a listener whose command line names this run's data directory is ours to stop.
async function stopLeftoverEngine(port, run) {
  const exec = promisify(execFile);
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
  const exec = promisify(execFile);
  const out = { port };
  try {
    const pids = (await exec('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])).stdout.split('\n').filter(Boolean);
    out.listeners = await Promise.all(pids.map(async pid => `${pid} ${(await exec('/bin/ps', ['-o', 'ppid=,command=', '-p', pid])).stdout.trim().slice(0, 300)}`));
  } catch { out.listeners = 'none'; }
  out.electronMain = process.pid;
  out.config = await win.evaluate(async () => { const c = await window.tangu.getConfig(); return { mode: c.mode, port: new URL(c.backendUrl).port, state: c.backendState?.state, pid: c.backendState?.pid }; }).catch(e => String(e));
  return out;
}

async function live({ run, env, profile, home, vault, workPath, call, backendUrl, cloudUrl, token, signal }) {
  const desktop = path.resolve(opts.genesis, 'desktop');
  const require = createRequire(path.join(desktop, 'package.json'));
  const { launch } = require('./scripts/lib/launch-electron.cjs');
  const { skipOnboarding } = require('./scripts/lib/skip-onboarding.cjs');
  const put = (dir, file, value) => fs.writeFile(path.join(dir, file), JSON.stringify(value));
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
  const diagnostics = path.dirname(path.resolve(opts.output));
  const screenshot = (win, name) => {
    const shot = path.join(diagnostics, `stage-live-${name}-${process.pid}-${Date.now()}.png`);
    return win.screenshot({ path: shot }).then(() => shot, () => '(screenshot failed)');
  };
  let managedPort, reroute, consoleLines = [];
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    const win = await app.firstWindow({ timeout: 45_000 });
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
    managedPort = Number(new URL(first.url).port);
    const mainPid = await app.evaluate(() => process.pid);
    reroute = { ok: 0, refused: [], engines: new Set([first.url]) };
    await app.context().route(url => url.pathname.startsWith('/extensions/showcase/'), async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const auth = request.headers().authorization;
      const managed = await managedNow().catch(() => null);
      if (managed) { reroute.engines.add(managed.url); managedPort = Number(new URL(managed.url).port); }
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
    const spaceButton = win.locator('button[data-space-id="showcase"]:visible, button[data-space-id$=":showcase"]:visible').first();
    const more = win.locator('[data-rb-more="top"]:visible');
    const spaceBy = Date.now() + 60_000;
    let lastMore = 0;
    while (!(await spaceButton.isVisible().catch(() => false))) {
      if (Date.now() > spaceBy) {
        const ids = await win.locator('[data-space-id]').evaluateAll(els => els.map(e => `${e.tagName.toLowerCase()}:${e.getAttribute('data-space-id')}`)).catch(() => []);
        console.error(`Showcase Space button not found. data-space-id on the page: ${ids.join(', ') || '(none)'}; screenshot: ${await screenshot(win, 'no-space')}`);
        throw new Error('The Showcase Space did not appear on the Ribbon or in its overflow');
      }
      if (Date.now() - lastMore > 4000 && await more.count()) { await more.first().click({ timeout: 3000 }).catch(() => {}); lastMore = Date.now(); }
      await sleep(400, undefined, { signal });
    }
    await spaceButton.click();
    await win.locator('.sc-view').first().waitFor({ timeout: 30_000 });
    // Its own deadline: the renderer may still be connecting to the managed engine (it retries after 15 s).
    let ready = false;
    for (const workerBy = Date.now() + 60_000; !ready && Date.now() < workerBy;) {
      ready = (await call('showcase_components', {})).value.workspaceActive === true;
      if (!ready) await sleep(500, undefined, { signal });
    }
    if (!ready) {
      const viewText = await win.locator('.sc-view').first().innerText().catch(() => '(no view)');
      console.error(`Showcase view says: ${viewText.replace(/\s+/gu, ' ').slice(0, 600)}\nrefused reroutes: ${reroute.refused.join('; ') || '(none)'}\nrenderer console + network (last 25):\n${consoleLines.slice(-25).join('\n')}\nscreenshot: ${await screenshot(win, 'no-worker')}`);
    }
    assert(ready, 'Real Showcase desktop worker did not register');
    const saved = (await call('showcase_save_deck', { deck, expectedRevision: null })).value;
    assert(saved.ok, JSON.stringify(saved));
    const rendered = (await call('showcase_render_png', { id: deck.id, pageId: deck.pages[0].id })).value;
    assert(rendered.ok, JSON.stringify(rendered));
    assert.deepEqual([rendered.width, rendered.height], [3840, 2160]);
    const filename = path.basename(rendered.path);
    assert.match(filename, /^window-calendar-calendar-[a-f0-9]{32}\.png$/u);
    const file = path.join(workPath, 'exports', filename);
    const png = await fs.readFile(file);
    assert.deepEqual(pngSize(png), { width: 3840, height: 2160 });
    assert.equal(png.length, rendered.bytes);
    assert.equal(await app.evaluate(() => globalThis.__showcaseStagePrompts), 1);
    assert.deepEqual(reroute.refused, [], 'The desktop sent Showcase routes to the wrong engine or with the wrong token');
    assert(reroute.ok > 0);
    if (reroute.engines.size > 1) console.log(`note: the desktop restarted its managed engine during the run (${reroute.engines.size} addresses)`);
    const output = path.resolve(opts.output);
    await fs.writeFile(output, png, { flag: 'wx' }); // keep the pixels for inspection even if OCR fails
    console.log(`PASS real showcase_render_png wrote a 3840 × 2160 PNG: ${output}`);
    await assertCalendarPixels(file, run, env, signal);
  } catch (error) {
    console.error(`first refused port: ${JSON.stringify(await reroute?.who)}`);
    console.error(`rerouted: ${reroute?.ok ?? 0}; refused reroutes: ${reroute?.refused.join('; ') || '(none)'}\nrenderer console + network (last 30):\n${consoleLines.slice(-30).join('\n')}`);
    throw error;
  } finally {
    signal.removeEventListener('abort', close);
    await close();
    if (managedPort) await stopLeftoverEngine(managedPort, run);
  }
}

if (opts.help) console.log(usage);
else try {
  assert(process.platform === 'darwin' && opts.output?.toLowerCase().endsWith('.png'), usage);
  await fs.access(path.resolve(opts.genesis, 'desktop/out/main/main.js'));
  await fs.access(path.join(path.resolve(opts.genesis), 'desktop/out/preload/preload.mjs'));
  await fs.access(path.resolve(opts.genesis, 'tangu-agent/dist/standalone/main.js'));
  await fs.access(opts.engine);
  await runIsolated(opts, live);
} catch (error) { console.error(error.stack ?? error); process.exitCode = 1; }
