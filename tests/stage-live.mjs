#!/usr/bin/env node
// Run under the Genesis worktree's Electron lock. Never install into that worktree. The desktop there runs a managed
// engine, so both desktop/out and tangu-agent/dist must already be built from the same checkout.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { pngSize } from '../src/shared/deck.mjs';
import { runIsolated } from './isolated-host.mjs';
import { launchDesktop } from './live-desktop.mjs';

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

async function live({ run, env, profile, home, vault, workPath, call, backendUrl, cloudUrl, token, signal }) {
  const desktop = await launchDesktop({ genesis: opts.genesis, diagnostics: path.dirname(path.resolve(opts.output)),
    run, env, profile, home, vault, backendUrl, cloudUrl, token, signal });
  const { app, win, reroute, screenshot, consoleLines } = desktop;
  try {
    await desktop.openSpace('showcase');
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
    await desktop.report();
    throw error;
  } finally {
    await desktop.close();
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
