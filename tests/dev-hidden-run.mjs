#!/usr/bin/env node
// Records in a running desktop while its window is in the background (11-28: the timeouts only showed with the
// screen locked; a window that is merely covered or minimized still reports visible). Waits, asks the Showcase
// Director in an existing session for the given tool calls through the local engine API, prints each Showcase tool
// result with its time and then the worker's timing trace (cache/trace.json; turn it on first with
// localStorage['showcase.trace'] = '1' in the desktop's devtools and reload).
//
//   TANGU_LOCAL_TOKEN=<the engine's local token> node tests/dev-hidden-run.mjs --port <engine port> --session <id> \
//     --data ~/.forsion-dev/tangu/plugin-data/showcase [--wait 360] [--model codex/gpt-6.1-terra] [--message "..."]
//
// Lock the screen before the wait starts. The token is read from the environment and never printed.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const opts = parseArgs({ options: {
  port: { type: 'string' }, session: { type: 'string' }, data: { type: 'string' },
  wait: { type: 'string', default: '360' }, model: { type: 'string', default: 'codex/gpt-6.1-terra' },
  message: { type: 'string', default: 'Regression check, do not change the deck: call showcase_render_video twice in a row for the shot page, then showcase_try_steps once with that page\'s setup and steps, then showcase_render_png once for the poster page. Do not ask me. Finally list each call\'s result (ok or the error text, video duration).' },
} }).values;
const token = process.env.TANGU_LOCAL_TOKEN;
if (!opts.port || !opts.session || !opts.data || !token) {
  console.error('usage: TANGU_LOCAL_TOKEN=… node tests/dev-hidden-run.mjs --port <p> --session <id> --data <plugin data dir> [--wait 360] [--model …] [--message …]');
  process.exit(2);
}
const base = `http://127.0.0.1:${Number(opts.port)}`;
const api = async (p, body, signal) => {
  const res = await fetch(`${base}${p}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), redirect: 'error', signal });
  if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`);
  return res;
};
const stamp = () => new Date().toISOString().slice(11, 19);

console.log(`${stamp()} waiting ${opts.wait} s (lock the screen now)`);
await sleep(Number(opts.wait) * 1000);
const agentConfig = { groupChat: false, agentSlug: 'showcase-director', approvalMode: 'full-auto', execMode: 'host', preset: null };
const { runId } = await (await api('/agent/runs', { session_id: opts.session, model_id: opts.model, message: opts.message, agent_config: agentConfig, client: 'desktop/dev-hidden-run' })).json();
console.log(`${stamp()} run ${runId}`);
// An unfinished run must not hold the script: the stream gets 15 minutes.
const res = await api(`/agent/runs/${runId}/events`, undefined, AbortSignal.timeout(15 * 60_000));
let pending = '', done = false, failed = '';
const traceFrom = Date.now();
for await (const text of res.body.pipeThrough(new TextDecoderStream())) {
  pending += text;
  const lines = pending.split('\n');
  pending = lines.pop();
  for (const line of lines) {
    if (!line.startsWith('data: ')) continue;
    const event = JSON.parse(line.slice(6));
    const p = event.payload ?? {};
    if (event.type === 'done') done = true;
    if (event.type === 'error') failed = String(p.message ?? p.error ?? JSON.stringify(p)).slice(0, 500);
    if (event.type === 'tool_call' && String(p.name).startsWith('showcase_')) console.log(`${stamp()} call   ${p.name}`);
    if (event.type === 'tool_result' && String(p.name).startsWith('showcase_')) {
      const json = /```json\n([^\n]+)\n```/u.exec(String(p.result))?.[1];
      let v = {}; try { v = JSON.parse(json); } catch { /* not Showcase JSON */ }
      console.log(`${stamp()} result ${p.name} ${v.ok ? `ok${v.durationMs ? ` ${v.durationMs} ms clip` : ''}` : `${v.code}: ${v.error}`}`);
    }
  }
}
if (failed || !done) { console.log(`${stamp()} the run did not finish: ${failed || 'no done event'}`); process.exitCode = 1; }
try {
  const file = path.join(opts.data, 'cache/trace.json');
  if ((await stat(file)).mtimeMs < traceFrom) throw new Error('cache/trace.json was not written during this run (is the trace on?)');
  const rows = JSON.parse(await readFile(file, 'utf8'));
  let start = 0;
  console.log('\ntrace (ms from job start, visibility, event):');
  for (const [what, ms, visibility, extra] of rows) {
    if (what === 'job:start') start = ms;
    console.log(`${String(ms - start).padStart(7)} ${visibility.padEnd(8)} ${what} ${extra === null ? '' : JSON.stringify(extra)}`);
  }
} catch (error) { console.log(`no trace: ${error.message}`); }
