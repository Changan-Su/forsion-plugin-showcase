#!/usr/bin/env node
// Spike (third round, before any plugin code): drive the raw demo stage the way the reworked Showcase would, with the
// Forsion window minimized. Answers: can the note-to-todo flow be recorded; does a command with arguments reach Showcase's
// own copy inside the stage (includeSelf); how large an argument survives; does capture work while minimized.
// Writes the clip, a still and spike.json to --out. Run under the Genesis worktree's Electron lock.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runIsolated } from './isolated-host.mjs';
import { launchDesktop } from './live-desktop.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const opts = parseArgs({ options: {
  genesis: { type: 'string', default: path.resolve(repo, '../../.worktrees/genesis-plugin-stage') },
  engine: { type: 'string', default: path.resolve(repo, '../../Forsion-Genesis/tangu-agent/dist/standalone/main.js') },
  out: { type: 'string' },
  help: { type: 'boolean' },
} }).values;

async function live({ run, env, profile, home, vault, backendUrl, cloudUrl, token, signal }) {
  const out = path.resolve(opts.out);
  const log = [];
  const note = (what, value) => { const line = { at: new Date().toISOString(), what, value }; log.push(line); console.log(`${line.at} ${what}: ${JSON.stringify(value).slice(0, 1500)}`); };
  const desktop = await launchDesktop({ genesis: opts.genesis, diagnostics: out, run, env, profile, home, vault, backendUrl, cloudUrl, token, signal });
  const { app, win } = desktop;
  const bw = await app.browserWindow(win);
  // exec = the same IPC ctx.stage uses; bytes come back as base64 so Playwright does not serialize a huge typed array.
  const exec = (op, args = {}) => win.evaluate(async ([op, args]) => {
    const started = performance.now();
    try {
      const r = await window.tangu.pluginStage.exec('showcase', op, args);
      const ms = Math.round(performance.now() - started);
      if (r?.bytes) {
        const bytes = r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return { ...r, bytes: undefined, base64: btoa(bin), length: bytes.length, ms };
      }
      return { ...r, ms };
    } catch (e) { return { ok: false, thrown: String(e?.message ?? e), ms: Math.round(performance.now() - started) }; }
  }, [op, args]);
  const step = async (label, op, args) => {
    const r = await exec(op, args);
    note(label, { ok: r.ok, code: r.code, error: r.error ?? r.thrown, did: r.action?.did ?? r.did, ms: r.ms });
    return r;
  };
  try {
    await bw.evaluate(w => w.minimize());
    await sleep(1500, undefined, { signal });
    note('window', await bw.evaluate(w => ({ minimized: w.isMinimized(), focused: w.isFocused() })));
    note('visibilityState', await win.evaluate(() => document.visibilityState));

    // A. Record the note-to-todo flow (steps learned from the 11-25 session), Chinese UI.
    const opened = await step('open', 'open', { fixture: 'fixtures/workspace', plugins: ['forsion-calendar'], includeSelf: true,
      engine: 'scripted', clock: '2026-11-20T10:00', locale: 'zh', theme: 'light', window: [1440, 900, 2] });
    assert(opened.ok, JSON.stringify(opened));
    note('stage plugins', opened.plugins);
    await step('space amadeus', 'space', { space: 'amadeus' });
    await step('quick open', 'press', { key: 'Mod+P' });
    await step('type note name', 'type', { text: 'Launch brief' });
    await step('open note', 'press', { key: 'Enter' });
    const rec = await step('record start', 'recordStart', { fps: 30, cursor: true, format: 'mp4' });
    const flow = [
      ['click line', 'click', { target: 'See Storyboard and Asset checklist.' }],
      ['end', 'press', { key: 'End' }],
      ['new line', 'press', { key: 'Enter' }],
      ['type line', 'type', { text: 'Confirm the release notes before Friday.', append: true }],
      ['slash', 'type', { text: '/加入待办', append: true }],
    ];
    for (const [label, op, args] of flow) { await step(label, op, args); await sleep(700, undefined, { signal }); }
    note('outline after slash', (await exec('read', {})).outline?.slice(0, 2500));
    await step('pick command', 'press', { key: 'Enter' });
    await sleep(900, undefined, { signal });
    note('outline after command', (await exec('read', {})).outline?.slice(0, 2500));
    await step('pick today', 'press', { key: 'Enter' });
    await sleep(1500, undefined, { signal });
    note('outline after date', (await exec('read', {})).outline?.slice(0, 2500));
    if (rec.ok) {
      const clip = await exec('recordStop');
      note('record stop', { ok: clip.ok, error: clip.error, mime: clip.mime, length: clip.length, width: clip.width, height: clip.height, durationMs: clip.durationMs, ms: clip.ms });
      if (clip.base64) await fs.writeFile(path.join(out, 'note-to-todo.mp4'), Buffer.from(clip.base64, 'base64'), { flag: 'wx' });
    }
    const still = await exec('capture', {});
    note('capture', { ok: still.ok, error: still.error, length: still.length, width: still.width, height: still.height, ms: still.ms });
    if (still.base64) await fs.writeFile(path.join(out, 'note-to-todo-end.png'), Buffer.from(still.base64, 'base64'), { flag: 'wx' });

    // B. A command with arguments reaches Showcase's own copy in the stage; how large can the arguments be?
    for (const mb of [0.001, 1, 4, 16]) {
      const r = await exec('command', { command: 'showcase-open', args: { pad: 'x'.repeat(Math.round(mb * 1024 * 1024)) } });
      note(`command with ${mb} MB of arguments`, { ok: r.ok, code: r.code, error: r.error ?? r.thrown, did: r.action?.did ?? r.did, ms: r.ms });
    }
    const view = await exec('capture', {});
    if (view.base64) await fs.writeFile(path.join(out, 'showcase-in-stage.png'), Buffer.from(view.base64, 'base64'), { flag: 'wx' });
    note('showcase view in stage', { ok: view.ok, width: view.width, height: view.height });
    await step('close', 'close');
    note('window at the end', await bw.evaluate(w => ({ minimized: w.isMinimized(), focused: w.isFocused() })));
  } catch (error) {
    note('aborted', String(error?.message ?? error).slice(0, 800));
    await desktop.report();
    process.exitCode = 1;
  } finally {
    await desktop.close();
    await fs.writeFile(path.join(out, 'spike.json'), JSON.stringify(log, null, 2));
  }
}

if (opts.help) console.log('node tests/stage-spike.mjs --out <new-local-dir>');
else try {
  assert(process.platform === 'darwin' && opts.out, 'node tests/stage-spike.mjs --out <new-local-dir>');
  await fs.mkdir(path.resolve(opts.out), { recursive: true });
  await runIsolated(opts, live);
} catch (error) { console.error(error.stack ?? error); process.exitCode = 1; }
