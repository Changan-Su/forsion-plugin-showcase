#!/usr/bin/env node
// Run under the Genesis worktree's Electron lock. Never build or install into that worktree.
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
  data: { example: { kind: 'markdown', en: '# Launch plan\n\n- Draft the storyboard\n- Check the assets\n- Review on Friday' } },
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
  const desktop = path.resolve(opts.genesis, 'desktop');
  const require = createRequire(path.join(desktop, 'package.json'));
  const { launch } = require('./scripts/lib/launch-electron.cjs');
  const { skipOnboarding } = require('./scripts/lib/skip-onboarding.cjs');
  const put = (dir, file, value) => fs.writeFile(path.join(dir, file), JSON.stringify(value));
  for (const dir of [profile, `${profile}-dev`]) {
    await fs.mkdir(dir, { recursive: true });
    await put(dir, 'tangu-desktop-config.json', { mode: 'external', backendUrl, cloudUrl, token });
    await put(dir, 'amadeus-config.json', { localVault: vault, lastVault: vault });
    await put(dir, 'amadeus-config.dev.json', { localVault: vault, lastVault: vault });
    await put(dir, 'startup-appearance.json', { showSplash: false });
  }
  const app = await launch({ cwd: desktop, args: [`--user-data-dir=${profile}`, '--lang=en-US', desktop],
    env: { ...env, TANGU_BACKEND_URL: backendUrl, TANGU_CLOUD_URL: cloudUrl }, timeout: 45_000 });
  const close = () => app.close().catch(() => {});
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    const win = await app.firstWindow({ timeout: 45_000 });
    await win.locator('#root').waitFor({ state: 'attached', timeout: 45_000 });
    await skipOnboarding(win);
    await fs.access(path.join(home, 'plugins', 'forsion-calendar', 'manifest.json'));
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
    await win.locator('button[data-space-id="showcase"], button[data-space-id$=":showcase"]').first().click({ timeout: 45_000 });
    await win.locator('.sc-view').first().waitFor({ timeout: 30_000 });
    let ready = false;
    for (let i = 0; i < 20 && !ready; i++) {
      ready = (await call('showcase_components', {})).value.workspaceActive === true;
      if (!ready) await sleep(500, undefined, { signal });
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
    const output = path.resolve(opts.output);
    await fs.writeFile(output, png, { flag: 'wx' }); // keep the pixels for inspection even if OCR fails
    console.log(`PASS real showcase_render_png wrote a 3840 × 2160 PNG: ${output}`);
    await assertCalendarPixels(file, run, env, signal);
  } finally {
    signal.removeEventListener('abort', close);
    await close();
  }
}

if (opts.help) console.log(usage);
else try {
  assert(process.platform === 'darwin' && opts.output?.toLowerCase().endsWith('.png'), usage);
  await fs.access(path.resolve(opts.genesis, 'desktop/out/main/main.js'));
  await fs.access(path.join(path.resolve(opts.genesis), 'desktop/out/preload/preload.mjs'));
  await fs.access(opts.engine);
  await runIsolated(opts, live);
} catch (error) { console.error(error.stack ?? error); process.exitCode = 1; }
