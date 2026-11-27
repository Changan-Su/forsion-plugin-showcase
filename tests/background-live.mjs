#!/usr/bin/env node
// The 11-25 real use, as a harness: an Agent asks Showcase for images while the user is in another Space and the Forsion
// window is minimized. Target behaviour (third round): the tools work without the Showcase view open, without switching
// the user's Space, and keep working after the window has been minimized for minutes.
//
// It records every observation and checks each target at the end, so a red run still shows how far the old code gets.
// On code where the worker needs the Showcase view (≤ round 2) it opens the view once, like the Agent did on 11-25, to
// observe the second layer: rendering while the window is minimized.
//
// Run under the Genesis worktree's Electron lock. Never install into that worktree.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { pngSize, shotLength } from '../src/shared/deck.mjs';
import { runIsolated } from './isolated-host.mjs';
import { launchDesktop } from './live-desktop.mjs';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('..', import.meta.url));
const opts = parseArgs({ options: {
  genesis: { type: 'string', default: path.resolve(repo, '../../.worktrees/genesis-plugin-stage') },
  engine: { type: 'string', default: path.resolve(repo, '../../Forsion-Genesis/tangu-agent/dist/standalone/main.js') },
  out: { type: 'string' },
  minutes: { type: 'string', default: '6' },
  help: { type: 'boolean' },
} }).values;
const usage = 'node tests/background-live.mjs --out <new-local-dir> [--minutes 6] [--genesis <built-worktree>] [--engine <dist/standalone/main.js>]';

const deck = {
  version: 1, id: 'background-check', title: 'Background check',
  data: { plan: { kind: 'markdown', zh: '# 发布计划\n\n- 画分镜\n- 检查素材\n- 周五评审', en: '# Launch plan\n\n- Draft the storyboard\n- Check the assets\n- Review on Friday' } },
  pages: [
    { id: 'static', format: '16:9', theme: 'light', locale: 'en', blocks: [
      { id: 'paper', kind: 'background', style: 'mist', box: [0, 0, 1920, 1080] },
      { id: 'headline', kind: 'text', style: 'headline', size: 76, box: [64, 62, 1792, 110], text: 'Plan in a note' },
      { id: 'concept', kind: 'concept', style: 'dark-code', box: [64, 216, 820, 768], data: 'plan', label: 'Markdown source' },
      { id: 'editor', kind: 'native', component: 'markdown', box: [948, 216, 908, 768], data: 'plan', label: 'Rendered note' },
    ] },
    { id: 'window', format: '16:9', theme: 'light', locale: 'en', blocks: [
      { id: 'paper', kind: 'background', style: 'mist', box: [0, 0, 1920, 1080] },
      { id: 'headline', kind: 'text', style: 'headline', size: 76, box: [64, 62, 1792, 110], text: 'The launch week' },
      { id: 'calendar-window', kind: 'window', box: [384, 216, 1152, 768], label: 'Native calendar',
        stage: { fixture: 'workspace', plugins: ['forsion-calendar'], engine: 'scripted', clock: '2026-11-20T10:00' },
        steps: [{ action: 'space', id: 'calendar' }] },
    ] },
    // The 11-25 request: a line in a note becomes a dated task, as a video.
    { id: 'todo', kind: 'shot', theme: 'light', locale: 'zh',
      stage: { fixture: 'workspace', plugins: ['forsion-calendar'], engine: 'scripted', clock: '2026-11-20T10:00' },
      setup: [{ action: 'space', id: 'amadeus' }, { action: 'press', key: 'Mod+P' }, { action: 'type', text: 'Launch brief' }, { action: 'press', key: 'Enter' }],
      steps: [
        // cut: moving the caret is left out of the video on hosts that can pause a recording (2026-11-26+).
        { action: 'click', target: 'See Storyboard and Asset checklist.' }, { action: 'press', key: 'End', cut: true, hold: 0 }, { action: 'press', key: 'Enter' },
        { action: 'type', text: 'Confirm the release notes before Friday.', append: true, hold: 400 },
        { action: 'type', text: ' /加入待办', append: true, hold: 900 },
        { action: 'press', key: 'Enter', hold: 900 },
        { action: 'press', key: 'ArrowDown', hold: 500 }, // the date panel opens on "no date"; pick "today"
        { action: 'press', key: 'Enter', hold: 1500 },
      ] },
  ],
};

async function live({ run, env, profile, home, vault, workPath, call, backendUrl, cloudUrl, token, signal }) {
  const out = path.resolve(opts.out);
  const minutes = Number(opts.minutes);
  const log = [];
  const note = (what, value) => { const line = { at: new Date().toISOString(), what, value }; log.push(line); console.log(`${line.at} ${what}: ${JSON.stringify(value)}`); };
  // 2026-11-27: Showcase keeps its files in the plugin data folder. A deck the 0.1 layout wrote into the vault is
  // copied over once (the original stays); nothing new is written into the vault.
  const dataDir = path.join(home, 'tangu', 'plugin-data', 'showcase');
  const legacy = { ...deck, id: 'legacy-deck', title: 'Old deck from the vault' };
  await fs.mkdir(path.join(workPath, 'decks'), { recursive: true });
  await fs.writeFile(path.join(workPath, 'decks', 'legacy-deck.showcase.json'), `${JSON.stringify(legacy, null, 2)}\n`);
  const vaultFiles = async (dir = workPath, prefix = '') => (await fs.readdir(dir, { withFileTypes: true })).flatMap(e => e.isDirectory() ? [] : [`${prefix}${e.name}`])
    .concat(...await Promise.all((await fs.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => vaultFiles(path.join(dir, e.name), `${prefix}${e.name}/`))));
  const inData = (file, folder) => typeof file === 'string' && path.relative(path.join(dataDir, folder), file).split(path.sep).length === 1 && !path.relative(path.join(dataDir, folder), file).startsWith('..');
  const desktop = await launchDesktop({ genesis: opts.genesis, diagnostics: out, run, env, profile, home, vault, backendUrl, cloudUrl, token, signal, preGrant: ['showcase'] });
  const { app, win, reroute, screenshot } = desktop;
  const results = {};
  const activeSpace = () => win.evaluate(() => document.querySelector('button.rb-space[aria-current="page"]')?.getAttribute('data-space-id') ?? null).catch(() => null);
  const components = async () => { const v = (await call('showcase_components', {})).value; return v.ok ? { workspaceActive: v.workspaceActive } : { code: v.code, error: v.error }; };
  const waitWorker = async (ms) => {
    for (const by = Date.now() + ms; Date.now() < by;) {
      if ((await components()).workspaceActive === true) return true;
      await sleep(1000, undefined, { signal });
    }
    return false;
  };
  const bw = await app.browserWindow(win);
  const windowState = () => bw.evaluate(w => ({ minimized: w.isMinimized(), focused: w.isFocused(), visible: w.isVisible() }));
  try {
    // 1. The user is in Home and never opens Showcase. The Agent calls the tools.
    await sleep(8000, undefined, { signal });
    note('space at start', await activeSpace());
    results.workerWithoutView = await waitWorker(30_000);
    note('worker without the Showcase view', results.workerWithoutView);
    for (const by = Date.now() + 20_000; Date.now() < by && !results.imported;) {
      const listed = (await call('showcase_list_decks', {})).value;
      results.imported = listed.ok && listed.decks.some(d => d.id === 'legacy-deck');
      if (!results.imported) await sleep(1000, undefined, { signal });
    }
    results.importedFile = await fs.stat(path.join(dataDir, 'decks', 'legacy-deck.showcase.json')).then(s => s.isFile(), () => false);
    note('old vault deck copied into the plugin data folder', { listed: results.imported, file: results.importedFile });
    const firstSave = (await call('showcase_save_deck', { deck, expectedRevision: null })).value;
    note('save_deck without the view', firstSave.ok ? 'ok' : { code: firstSave.code, error: firstSave.error });
    results.toolHintsSpace = !firstSave.ok && /open showcase|switch|space/iu.test(firstSave.error ?? '');
    if (!results.workerWithoutView) {
      // Old code: the worker needs the view. Do what the Agent did on 11-25 to reach the second layer.
      note('fallback', 'opening the Showcase view like the 11-25 Agent did');
      await desktop.openSpace('showcase');
      await win.locator('.sc-view').first().waitFor({ timeout: 30_000 });
      results.workerWithView = await waitWorker(60_000);
      note('worker with the view open', results.workerWithView);
      assert(results.workerWithView, 'The worker did not register even with the Showcase view open');
    }
    if (!firstSave.ok) {
      const saved = (await call('showcase_save_deck', { deck, expectedRevision: null })).value;
      assert(saved.ok, JSON.stringify(saved));
    }
    note('space before minimizing', await activeSpace());

    // 2. Minimize the main window, as when the user works in another app, and keep checking the worker heartbeat.
    await bw.evaluate(w => w.minimize());
    await sleep(1500, undefined, { signal });
    note('window', await windowState());
    note('visibilityState', await win.evaluate(() => document.visibilityState));
    results.heartbeat = [];
    for (let m = 1; m <= minutes; m++) {
      await sleep(60_000, undefined, { signal });
      const c = await components();
      results.heartbeat.push(c.workspaceActive === true);
      note(`minute ${m}: worker`, c);
    }

    // 3. Render while still minimized: try the shot's steps, then each page.
    const shot = deck.pages.find((p) => p.kind === 'shot');
    const tried = (await call('showcase_try_steps', { stage: shot.stage, setup: shot.setup, steps: shot.steps, locale: 'zh' })).value;
    results.tried = tried.ok === true && tried.completed === true;
    note('try_steps while minimized', tried.ok ? { completed: tried.completed, steps: tried.steps, screenshot: tried.screenshot, outlineTail: tried.outline?.slice(-1500) } : { code: tried.code, error: tried.error });
    results.tryInData = tried.ok && inData(tried.screenshotFile, 'cache/try');
    if (tried.ok && tried.screenshotFile) await fs.copyFile(tried.screenshotFile, path.join(out, 'background-try.png'));
    for (const page of deck.pages) {
      if (page.kind === 'shot') {
        const started = Date.now();
        const r = (await call('showcase_render_video', { id: deck.id, pageId: page.id })).value;
        if (r.ok) {
          results[`inData-${page.id}`] = r.store === 'plugin' && inData(r.file, 'exports');
          await fs.copyFile(r.file, path.join(out, `background-${page.id}.mp4`));
          const clip = path.join(out, `background-${page.id}.mp4`);
          let probe = null;
          try { probe = (await exec('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames:format=duration', '-of', 'json', clip])).stdout; } catch { /* no ffprobe */ }
          note(`record ${page.id} while minimized`, { ok: true, ms: Date.now() - started, size: `${r.width}x${r.height}`, durationMs: r.durationMs, bytes: r.bytes, ffprobe: probe && JSON.parse(probe) });
        } else note(`record ${page.id} while minimized`, { ok: false, ms: Date.now() - started, code: r.code, error: r.error });
        results[`render-${page.id}`] = r.ok === true;
        // On a host that can pause recordings the stage's settle time is cut: the clip is about the planned holds.
        results.trimmed = r.ok === true && r.durationMs <= shotLength(page) + 2500;
        note('planned shot length (holds + 1.2 s tail)', shotLength(page));
        continue;
      }
      const started = Date.now();
      const r = (await call('showcase_render_png', { id: deck.id, pageId: page.id })).value;
      const ms = Date.now() - started;
      if (r.ok) {
        results[`inData-${page.id}`] = r.store === 'plugin' && inData(r.file, 'exports');
        const png = await fs.readFile(r.file);
        assert.deepEqual(pngSize(png), { width: r.width, height: r.height });
        await fs.writeFile(path.join(out, `background-${page.id}.png`), png, { flag: 'wx' });
        // file is the absolute path an Agent hands to view_image (11-26); phoneFile is the 390-px copy (11-27).
        const fileOk = typeof r.file === 'string' && r.path === path.relative(dataDir, r.file).split(path.sep).join('/');
        const phone = inData(r.phoneFile, 'cache/phone') ? pngSize(await fs.readFile(r.phoneFile)) : null;
        if (phone) await fs.copyFile(r.phoneFile, path.join(out, `background-${page.id}-phone.png`));
        note(`render ${page.id} while minimized`, { ok: true, ms, size: `${r.width}x${r.height}`, warnings: r.warnings, fileOk, phone });
        results[`warnings-${page.id}`] = r.warnings ?? [];
        results[`file-${page.id}`] = fileOk;
        results[`phone-${page.id}`] = phone?.width === 390 && phone.height === Math.round(r.height * 390 / r.width);
      } else note(`render ${page.id} while minimized`, { ok: false, ms, code: r.code, error: r.error });
      results[`render-${page.id}`] = r.ok === true;
    }
    const end = await windowState();
    note('window at the end', end);
    note('space at the end', await activeSpace());
    results.stayedMinimized = end.minimized && !end.focused;
    results.prompts = await app.evaluate(() => globalThis.__showcaseStagePrompts);
    results.vaultFiles = await vaultFiles();
    note('files in the vault work folder at the end', results.vaultFiles);
    note('stage prompts (0 expected: granted earlier)', results.prompts);
    note('reroutes', { ok: reroute.ok, refused: reroute.refused });
  } catch (error) {
    note('aborted', String(error?.message ?? error).slice(0, 600));
    note('screenshot', await screenshot(win, 'background-abort'));
    await desktop.report();
    results.aborted = true;
  } finally {
    await desktop.close();
    await fs.writeFile(path.join(out, 'background-live.json'), JSON.stringify({ results, log }, null, 2));
  }
  const targets = [
    ['the worker runs without the Showcase view', results.workerWithoutView === true],
    ['the heartbeat holds every minute while minimized', results.heartbeat?.length === minutes && results.heartbeat.every(Boolean)],
    ['a static page renders while minimized', results['render-static'] === true],
    ['a window page renders while minimized', results['render-window'] === true],
    ['try_steps runs the shot steps while minimized', results.tried === true],
    ['a shot page records a video while minimized', results['render-todo'] === true],
    ['the clip is trimmed to its holds (host can pause: ≤ planned length + 2.5 s)', results.trimmed === true],
    ['no stage prompt for a returning user', results.prompts === 0],
    ['the window stays minimized and unfocused', results.stayedMinimized === true],
    ['no tool error asks to open or switch a Space', results.toolHintsSpace !== true],
    // The headlines fit their blocks; a warning here is the 11-26 line-height false positive.
    ['no text-clipped warning on headlines that fit', ['static', 'window'].every((id) => !(results[`warnings-${id}`] ?? ['missing']).some((w) => w.startsWith('text-clipped:')))],
    ['the result carries an absolute file that holds the PNG', results['file-static'] === true && results['file-window'] === true],
    ['images, the video and the try screenshot land in the plugin data folder', ['static', 'window', 'todo'].every(id => results[`inData-${id}`] === true) && results.tryInData === true],
    ['each image comes with a 390-px phone copy', results['phone-static'] === true && results['phone-window'] === true],
    ['an old deck in the vault is copied into the plugin data folder', results.imported === true && results.importedFile === true],
    ['the vault work folder holds only the old deck it started with', JSON.stringify(results.vaultFiles) === JSON.stringify(['decks/legacy-deck.showcase.json'])],
  ];
  console.log('\nTargets:');
  for (const [what, ok] of targets) console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (results.aborted || targets.some(([, ok]) => !ok)) process.exitCode = 1;
}

if (opts.help) console.log(usage);
else try {
  assert(process.platform === 'darwin' && opts.out && Number(opts.minutes) >= 1, usage);
  await fs.mkdir(path.resolve(opts.out), { recursive: true });
  await fs.access(path.resolve(opts.genesis, 'desktop/out/main/main.js'));
  await fs.access(path.resolve(opts.genesis, 'tangu-agent/dist/standalone/main.js'));
  await fs.access(opts.engine);
  await runIsolated(opts, live);
} catch (error) { console.error(error.stack ?? error); process.exitCode = 1; }
