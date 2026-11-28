#!/usr/bin/env node
// 2026-11-28 dev report: the director recorded a calendar shot (ok, 28 s), saved a shorter version and recorded again.
// The second recording ran into render_timeout after 110 s while the stage stayed open for about three minutes, and the
// third call failed with workspace_changed. This harness records the same shot several times in a row in a real desktop
// and reports, per take, how long the tool call took and what it returned, and whether the worker is still there.
//
// Run under the Electron lock against a built Genesis worktree. Never install into that worktree.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { renderBudget, shotLength } from '../src/shared/deck.mjs';
import { runIsolated } from './isolated-host.mjs';
import { launchDesktop } from './live-desktop.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const opts = parseArgs({ options: {
  genesis: { type: 'string' },
  engine: { type: 'string' },
  out: { type: 'string' },
  takes: { type: 'string', default: '4' },
  // Like the 11-28 dev run: the window was covered (hidden) for minutes, and the director tried steps and saved between takes.
  minimize: { type: 'boolean' },
  // Hide the window (BrowserWindow.hide) after one visible take and require document.visibilityState === 'hidden' in
  // the renderer that runs the worker: a minimized window launched by Playwright may still report visible, and then a
  // green run says nothing about Chromium's hidden-page timer throttling.
  hide: { type: 'boolean' },
  'idle-minutes': { type: 'string', default: '0' },
  interleave: { type: 'boolean' },
  help: { type: 'boolean' },
} }).values;
const usage = 'node tests/video-repeat-live.mjs --genesis <built-worktree> --engine <dist/standalone/main.js> --out <new-local-dir> [--takes 4] [--minimize | --hide] [--idle-minutes 6] [--interleave]';

// The shot from the 11-28 run, as the director saved it the second time.
const shot = {
  id: 'week-demo', kind: 'shot', theme: 'light', locale: 'zh', window: [1200, 800],
  stage: { fixture: 'workspace', plugins: ['forsion-calendar'], engine: 'scripted', clock: '2026-11-20T10:00' },
  setup: [{ action: 'space', id: 'calendar' }],
  steps: [
    { action: 'wait', ms: 1500 },
    { action: 'click', target: 'Storyboard', hold: 2500 },
    { action: 'press', key: 'Escape', hold: 1000 },
    { action: 'click', target: 'Launch review', hold: 3000 },
    { action: 'press', key: 'Escape', hold: 1000 },
    { action: 'wait', ms: 1000 },
  ],
};
const deck = { version: 1, id: 'video-repeat', title: 'Video repeat', data: {}, pages: [shot] };

async function live({ run, env, profile, home, vault, call, backendUrl, cloudUrl, token, signal }) {
  const out = path.resolve(opts.out);
  const takes = Number(opts.takes);
  const log = [];
  const note = (what, value) => { const line = { at: new Date().toISOString(), what, value }; log.push(line); console.log(`${line.at} ${what}: ${JSON.stringify(value)}`); };
  const desktop = await launchDesktop({ genesis: opts.genesis, diagnostics: out, run, env, profile, home, vault, backendUrl, cloudUrl, token, signal, preGrant: ['showcase'] });
  const { app, win, screenshot } = desktop;
  const results = { takes: [] };
  const active = async () => { const v = (await call('showcase_components', {})).value; return v.ok ? v.workspaceActive === true : `${v.code}: ${v.error}`; };
  try {
    for (const by = Date.now() + 40_000; Date.now() < by;) { if (await active() === true) break; await sleep(1000, undefined, { signal }); }
    results.worker = await active();
    note('worker', results.worker);
    assert.equal(results.worker, true, 'The Showcase worker did not register');
    const saved = (await call('showcase_save_deck', { deck, expectedRevision: null })).value;
    assert(saved.ok, JSON.stringify(saved));
    note('budget / planned length', { budget: renderBudget(shot), planned: shotLength(shot) });
    const record = async (i) => {
      const started = Date.now();
      const r = (await call('showcase_render_video', { id: deck.id, pageId: shot.id })).value;
      const take = { take: i, hiddenFor: hiddenAt ? Math.round((started - hiddenAt) / 1000) : 0, ms: Date.now() - started, ok: r.ok === true, ...(r.ok ? { durationMs: r.durationMs, bytes: r.bytes } : { code: r.code, error: r.error }) };
      take.workerAfter = await active();
      take.visibility = await win.evaluate(() => document.visibilityState);
      note(`take ${i}`, take);
      if (!r.ok) note(`screenshot after take ${i}`, await screenshot(win, `video-repeat-${i}`));
      return take;
    };
    let hiddenAt = 0;
    if (opts.hide) {
      results.baseline = await record(0); // visible
      const bw = await app.browserWindow(win);
      await bw.evaluate((w) => w.hide());
      for (const by = Date.now() + 5000; Date.now() < by && await win.evaluate(() => document.visibilityState) !== 'hidden';) await sleep(250, undefined, { signal });
      results.hiddenState = await win.evaluate(() => document.visibilityState);
      note('window hidden; visibilityState', results.hiddenState);
      if (results.hiddenState !== 'hidden') throw Object.assign(new Error('The window does not report hidden: inconclusive'), { inconclusive: true });
      hiddenAt = Date.now();
    } else if (opts.minimize) {
      const bw = await app.browserWindow(win);
      await bw.evaluate((w) => w.minimize());
      await sleep(1500, undefined, { signal });
      note('window minimized; visibilityState', await win.evaluate(() => document.visibilityState));
      hiddenAt = Date.now();
    }
    for (let m = 1; m <= Number(opts['idle-minutes']); m++) { await sleep(60_000, undefined, { signal }); note(`idle minute ${m}: worker`, await active()); }
    for (let i = 1; i <= takes; i++) {
      if (opts.interleave && i > 1) {
        const tried = (await call('showcase_try_steps', { stage: shot.stage, setup: shot.setup, steps: shot.steps, locale: 'zh' })).value;
        note(`try before take ${i}`, tried.ok ? { completed: tried.completed } : { code: tried.code, error: tried.error });
        const read = (await call('showcase_read_deck', { id: deck.id })).value;
        const resaved = (await call('showcase_save_deck', { deck: { ...deck, pages: [{ ...shot, steps: shot.steps.map((s) => s.action === 'wait' ? { ...s, ms: s.ms + i * 100 } : s) }] }, expectedRevision: read.revision })).value;
        note(`save before take ${i}`, resaved.ok ? 'ok' : { code: resaved.code, error: resaved.error });
      }
      results.takes.push(await record(i));
    }
    results.stageLines = desktop.consoleLines.filter((l) => /stage|showcase|record/iu.test(String(l))).slice(-80);
  } catch (error) {
    note('aborted', String(error?.message ?? error).slice(0, 600));
    if (error?.inconclusive) results.inconclusive = true;
    else await desktop.report();
    results.aborted = true;
  } finally {
    await desktop.close();
    await fs.writeFile(path.join(out, 'video-repeat-live.json'), JSON.stringify({ results, log }, null, 2));
  }
  const targets = [
    ['every take records a video', results.takes.length === takes && results.takes.every((t) => t.ok)],
    ['the worker is still registered after every take', results.takes.length === takes && results.takes.every((t) => t.workerAfter === true)],
    ['no take takes longer than twice the first one', results.takes.length > 1 && results.takes.every((t) => t.ms <= 2 * results.takes[0].ms + 5000)],
    ...(opts.hide ? [
      ['every take ran while the window reported hidden', results.takes.length === takes && results.takes.every((t) => t.visibility === 'hidden')],
      // Holds are timed in the hidden renderer: a throttled timer stretches the clip and the call.
      ['hidden takes match the visible baseline (clip within 1.5 s, call within twice the time)', results.baseline?.ok === true && results.takes.length === takes
        && results.takes.every((t) => t.ok && Math.abs(t.durationMs - results.baseline.durationMs) <= 1500 && t.ms <= 2 * results.baseline.ms + 5000)],
    ] : []),
  ];
  if (results.inconclusive) { console.log('\nINCONCLUSIVE: the window never reported hidden.'); process.exitCode = 2; return; }
  console.log('\nTargets:');
  for (const [what, ok] of targets) console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (results.aborted || targets.some(([, ok]) => !ok)) process.exitCode = 1;
}

if (opts.help) console.log(usage);
else try {
  assert(process.platform === 'darwin' && opts.out && opts.genesis && opts.engine && Number(opts.takes) >= 2, usage);
  await fs.mkdir(path.resolve(opts.out), { recursive: true });
  await fs.access(path.resolve(opts.genesis, 'desktop/out/main/main.js'));
  await fs.access(opts.engine);
  await runIsolated({ ...opts, genesis: path.resolve(opts.genesis), engine: path.resolve(opts.engine) }, live);
} catch (error) {
  console.error(error?.stack ?? error);
  process.exitCode = 1;
}
