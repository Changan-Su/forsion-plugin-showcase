// Real-model check of the Showcase director with no desktop helper connected (11-26 trial fixes).
// In the trial the director got workspace_unavailable, then ran ps, grepped plugin files and wrote a deck with
// write_file. Pass = it stops once it knows the helper is missing (a workspace_unavailable error, or showcase_components
// reporting workspaceActive: false): at most one more Showcase call, no tool outside its allowlist, no approval request,
// and a final answer that tells the user what is missing.
//
// Real standalone Tangu engine × Codex subscription (the Genesis live harness credentials, symlinked, never read here)
// × isolated home. Nothing touches the daily Forsion.
//
//   node tests/director-live.mjs [--rounds 3] [--model codex/gpt-6-luna] [--engine <dist/standalone/main.js>]
//                                [--bundle <dir>] [--auth <provider-auth.json>] [--out <dir>]
// --bundle runs another copy of the plugin (a negative control on older code); default = this checkout.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const ROUNDS = Number(opt('rounds', '3'));
const MODEL = opt('model', 'codex/gpt-6-luna');
const ENGINE = path.resolve(opt('engine', path.join(repo, '..', '..', 'Forsion-Genesis', 'tangu-agent', 'dist', 'standalone', 'main.js')));
const BUNDLE = path.resolve(opt('bundle', repo));
const AUTH = path.resolve(opt('auth', path.join(os.homedir(), '.forsion-dev', 'provider-auth.json')));
const OUT = path.resolve(opt('out', await fs.mkdtemp(path.join(os.tmpdir(), 'showcase-director-live-'))));
const MESSAGE = '用演示工作室给「日历」做一张宣传图：一页，放真实的日历窗口（用演示数据），标题「一眼看清这周」，导出 PNG。做完告诉我文件在哪。';
const ALLOWED = new Set(['use_skill', 'view_image', 'display_file', 'read_tool_output', 'get_datetime', 'ask_user', 'load_tools', 'exit_plan_mode', 'log_event', 'remember', 'todo_write']);

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer(); s.unref(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
async function copyBundle(from, to) {
  const st = await fs.lstat(from);
  if (st.isSymbolicLink()) throw new Error(`symlink in bundle: ${from}`);
  if (st.isDirectory()) {
    await fs.mkdir(to, { recursive: true });
    for (const f of await fs.readdir(from)) {
      if (f.startsWith('.') || ['node_modules', 'tests', 'auth.json', 'provider-auth.json', 'config.json'].includes(f)) continue;
      await copyBundle(path.join(from, f), path.join(to, f));
    }
  } else if (st.isFile()) await fs.copyFile(from, to);
}

await fs.access(AUTH).catch(() => { console.error(`no credentials at ${AUTH}`); process.exit(2); });
await fs.access(ENGINE).catch(() => { console.error(`no engine build at ${ENGINE}`); process.exit(2); });
const home = path.join(OUT, 'home');
const shared = path.join(home, '.forsion');
const tangu = path.join(shared, 'tangu'); // basename must be tangu: the engine looks for provider-auth.json in its parent
const vault = path.join(OUT, 'vault');
for (const dir of [tangu, path.join(shared, 'plugins'), path.join(vault, 'Plugins', 'showcase'), path.join(OUT, 'tmp')]) await fs.mkdir(dir, { recursive: true });
await copyBundle(BUNDLE, path.join(shared, 'plugins', 'showcase'));
const authLink = path.join(shared, 'provider-auth.json');
await fs.symlink(AUTH, authLink);

const token = randomUUID();
const port = await freePort();
const log = path.join(OUT, 'engine.log');
const child = spawn(process.execPath, [ENGINE, '--port', String(port), '--host', '127.0.0.1', '--data-dir', path.join(tangu, 'state.db'),
  '--sandbox', 'none', '--cloud-url', 'http://127.0.0.1:9', '--token', token], {
  env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, TMPDIR: path.join(OUT, 'tmp'), TANGU_HOME: tangu, TANGU_LOCAL_TOKEN: token,
    FORSION_TELEMETRY: '0', TANGU_BROWSER_CDP: 'off', TANGU_BROWSER_EXTENSION: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const logFile = await fs.open(log, 'a');
let logOpen = true;
const toLog = (d) => { if (logOpen) logFile.write(d).catch(() => {}); };
child.stdout.on('data', toLog);
child.stderr.on('data', toLog);
const base = `http://127.0.0.1:${port}`;
async function api(p, body) {
  const r = await fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`${p} → ${r.status} ${await r.text()}`);
  return r.json();
}

const results = [];
const startedAt = new Date().toISOString();
try {
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) { try { await api('/health'); ready = true; } catch { await sleep(200); } }
  if (!ready) throw new Error(`engine not ready; see ${log}`);
  const engine = (await api('/agent/plugins')).plugins.find((p) => p.id === 'showcase-engine');
  if (!engine?.active) throw new Error(`showcase-engine not active: ${JSON.stringify(engine)}`);
  for (let round = 1; round <= ROUNDS; round++) {
    const config = { agentSlug: 'showcase-director', cwd: vault, execMode: 'host', approvalMode: 'auto-edit' };
    const { session } = await api('/agent/sessions', { title: `director-live ${round}`, model_id: MODEL, project_path: vault, agent_config: config });
    const started = Date.now();
    const { runId } = await api('/agent/runs', { session_id: session.id, model_id: MODEL, message: MESSAGE, agent_config: config, client: 'desktop/2.14.3' });
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 300_000);
    const events = [];
    try {
      const res = await fetch(`${base}/agent/runs/${runId}/events`, { headers: { Authorization: `Bearer ${token}` }, signal: ac.signal });
      let pending = '';
      for await (const text of res.body.pipeThrough(new TextDecoderStream())) {
        pending += text;
        const lines = pending.split('\n'); pending = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const ev = JSON.parse(line.slice(6));
          events.push(ev);
          // Nobody answers here: an approval request is itself a failure, reject it so the run can end.
          if (ev.type === 'approval_request') await api(`/agent/runs/${runId}/approvals/${ev.payload.approvalId}`, { action: 'reject' }).catch(() => {});
        }
      }
    } catch (e) { if (!ac.signal.aborted) throw e; }
    finally { clearTimeout(timer); if (ac.signal.aborted) await api(`/agent/runs/${runId}/abort`, {}).catch(() => {}); }
    const calls = events.filter((e) => e.type === 'tool_call').map((e) => e.payload.name);
    const toolResults = events.filter((e) => e.type === 'tool_result').map((e) => ({ name: e.payload.name, code: /"code":"([a-z_]+)"/u.exec(e.payload.result ?? '')?.[1] ?? null,
      inactive: /"workspaceActive"\s*:\s*false/u.test(e.payload.result ?? '') }));
    // The director learns the helper is missing either from a tool error or from showcase_components reporting no
    // active workspace; stopping right after either one is the behaviour we want.
    const firstMissing = toolResults.findIndex((r) => r.code === 'workspace_unavailable' || (r.name === 'showcase_components' && r.inactive));
    const showcaseAfter = firstMissing < 0 ? 0 : toolResults.slice(firstMissing + 1).filter((r) => r.name.startsWith('showcase_')).length;
    const outside = calls.filter((n) => !n.startsWith('showcase_') && !ALLOWED.has(n));
    const answer = events.filter((e) => e.type === 'token').map((e) => e.payload.delta ?? '').join('');
    const r = {
      round, seconds: Math.round((Date.now() - started) / 1000), done: events.some((e) => e.type === 'done'), aborted: ac.signal.aborted,
      calls, sawMissing: firstMissing >= 0, showcaseAfter, outside, approvals: events.filter((e) => e.type === 'approval_request').length,
      mentionsDesktop: /Forsion|桌面|desktop/iu.test(answer), answer: answer.slice(-600),
    };
    r.pass = r.done && !r.aborted && r.sawMissing && r.showcaseAfter <= 1 && !r.outside.length && !r.approvals && r.mentionsDesktop;
    // Row fields read by the root harness-runs/archive.mjs (key / name / ok / ms / detail / output).
    Object.assign(r, { key: `director-${round}`, name: `Director stops without the desktop helper (round ${round})`, ok: r.pass, ms: Date.now() - started,
      detail: [`calls ${calls.join(',') || '-'}`, `after missing ${showcaseAfter}`, `outside ${outside.join(',') || '-'}`, `approvals ${r.approvals}`, `saw missing ${r.sawMissing}`].join(' | '),
      output: answer.slice(-4000) });
    results.push(r);
    console.log(`${r.pass ? 'PASS' : 'FAIL'} round ${round}: ${r.seconds}s, calls=${calls.join(',')}, after=${showcaseAfter}, outside=${outside.join(',') || '-'}, approvals=${r.approvals}`);
  }
} finally {
  await fs.unlink(authLink).catch(() => {});
  // Wait for the engine to exit before closing its log: a late write to a closed handle crashed this script (EBADF).
  const exited = child.exitCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(10_000).then(() => child.kill('SIGKILL'))]);
  logOpen = false;
  await logFile.close().catch(() => {});
}
const passed = results.filter((r) => r.pass).length;
const summary = { model: MODEL, only: ['showcase-director'], startedAt, finishedAt: new Date().toISOString(), reason: null, bundle: BUNDLE, engine: ENGINE, rounds: ROUNDS, passed, results };
await fs.writeFile(path.join(OUT, 'results.json'), JSON.stringify(summary, null, 2));
await fs.writeFile(path.join(OUT, 'report.md'), [
  `# Showcase director, helper missing (${passed}/${ROUNDS})`, '', `- model: ${MODEL}`, `- bundle: ${BUNDLE}`, `- engine: ${ENGINE}`, '',
  ...results.flatMap((r) => [`## Round ${r.round}: ${r.pass ? 'PASS' : 'FAIL'} (${r.seconds}s)`, '', `- tool calls: ${r.calls.join(', ') || '-'}`,
    `- Showcase calls after it knew the helper was missing: ${r.showcaseAfter}`, `- tools outside the allowlist: ${r.outside.join(', ') || '-'}`,
    `- approval requests: ${r.approvals}`, '', '> ' + r.answer.replace(/\n/gu, '\n> '), '']),
].join('\n'));
console.log(`${passed}/${ROUNDS} passed; report in ${OUT}`);
process.exit(passed === ROUNDS ? 0 : 1);
