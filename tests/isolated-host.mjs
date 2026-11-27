#!/usr/bin/env node
// Real standalone Tangu; no existing Forsion profile, token, model or vault is ever supplied.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deck, fixturePng, modelId, scriptedModel } from './isolated-host-fixtures.mjs';
import { parseArgs, promisify } from 'node:util';

const repo = fileURLToPath(new URL('..', import.meta.url));
const bundleId = 'showcase';
const engineId = 'showcase-engine';
const agentSlug = 'showcase-director';
const skillSlug = 'showcase-design';
const toolNames = ['components', 'list_decks', 'read_deck', 'save_deck', 'render_png', 'render_video', 'try_steps'].map((s) => `showcase_${s}`);
const route = `/extensions/${bundleId}/${engineId}`;
const sandboxExec = '/usr/bin/sandbox-exec';

const check = (message) => console.log(`PASS ${message}`);
const within = (root, file) => path.relative(root, file).split(path.sep)[0] !== '..' && !path.isAbsolute(path.relative(root, file));
const exists = async (p) => fs.access(p).then(() => true, () => false);
const jsonFile = async (p) => JSON.parse(await fs.readFile(p, 'utf8'));
const local = (port) => `http://127.0.0.1:${port}`;
const q = JSON.stringify;
const token = randomBytes(32).toString('hex');
const proc = [];
const servers = [];
const stop = new AbortController();
const onInt = () => stop.abort(new Error('Interrupted'));

async function listen(handler) {
  const srv = createServer(handler);
  servers.push(srv);
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return srv;
}

async function freePort() {
  const srv = await listen();
  const port = srv.address().port;
  await new Promise((resolve, reject) => srv.close((err) => err ? reject(err) : resolve()));
  return port;
}

function makePolicy(run, readRoots, bind, outbound) {
  const folder = (p) => `(subpath ${q(p)})`;
  const home = homedir();
  // Deny user state both by filesystem path and via the usual Keychain services. The named runtime
  // roots below are read-only exceptions, never another Forsion home, profile, config, or vault.
  const noRead = new Set([home, '/Users', '/Volumes', '/private/var/root', '/private/var/folders', '/private/tmp', '/Library/Keychains', '/Applications/Forsion.app']);
  const privateFiles = [...noRead].map(folder).join(' ');
  const allowRead = [run, ...readRoots].map(folder).join(' ');
  const ancestors = new Set();
  for (const read of [run, ...readRoots]) {
    for (let dir = path.dirname(read); dir !== '/'; dir = path.dirname(dir)) ancestors.add(dir);
  }
  const walk = [...ancestors].map((a) => `(literal ${q(a)})`).join(' ');
  const network = [
    ...bind.map((p) => `(allow network-bind network-inbound (local ip "localhost:${p}"))`),
    ...outbound.map((p) => `(allow network-outbound (remote ip "localhost:${p}"))`),
  ].join('\n');
  return `(version 1)\n(allow default)\n(deny file-read* ${privateFiles})\n(allow file-read* ${allowRead})\n(allow file-read-metadata ${walk})\n(deny file-write*)\n(allow file-write* ${folder(run)})\n(allow file-write-data (literal "/dev/null"))\n(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer"))\n(deny network*)\n${network}\n`;
}

function start(policy, exec, args, env, cwd, { engine = false } = {}) {
  stop.signal.throwIfAborted();
  // Standalone watches Node IPC disconnect. That also closes the listener if this runner is killed.
  const child = spawn(sandboxExec, ['-f', policy, exec, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe', ...(engine ? ['ipc'] : [])] });
  const result = { child, log: '', closed: false };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (b) => { result.log = (result.log + b).slice(-16000); });
  result.done = new Promise((resolve) => {
    child.on('error', (error) => { result.log += `\n${error.message}`; });
    child.once('close', (code, signal) => { result.closed = true; resolve({ code, signal }); });
  });
  proc.push(result);
  return result;
}

async function cleanup() {
  for (const p of proc) if (!p.closed) p.child.kill('SIGTERM');
  await Promise.race([Promise.all(proc.map((p) => p.done)), sleep(2500, undefined, { ref: false })]);
  for (const p of proc) if (!p.closed) p.child.kill('SIGKILL');
  await Promise.all(proc.map((p) => p.done));
  await Promise.all(servers.map((s) => new Promise((r) => { s.close(r); s.closeAllConnections(); })));
}

async function contain({ policy, env, run, root, allowed }) {
  const deniedServer = await listen((_req, res) => res.end('unexpected'));
  const denied = deniedServer.address().port;
  const outside = path.join(root, 'outside');
  await fs.writeFile(outside, 'harmless outside canary');
  const inside = path.join(run, 'inside');
  await fs.writeFile(inside, 'inside');
  const probe = start(policy, process.execPath, ['-e', `
    const a = require('node:assert/strict'), f = require('node:fs'), os = require('node:os'), net = require('node:net');
    a.equal(os.homedir(), ${q(env.HOME)});
    a.equal(os.tmpdir(), ${q(env.TMPDIR)});
    a.equal(f.readFileSync(${q(inside)}, 'utf8'), 'inside');
    f.writeFileSync(${q(inside)}, 'changed');
    for(const fn of [() => f.readFileSync(${q(outside)}), () => f.writeFileSync(${q(outside)}, 'leaked')]) {
      a.throws(fn, { code: 'EPERM' });
    }
    const connect = (port) => new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1');
      sock.setTimeout(3000, () => sock.destroy(new Error('connect timeout')));
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', reject);
    });
    (async () => { await connect(${allowed}); await a.rejects(connect(${denied}), { code: 'EPERM' }); })().catch(e => { console.error(e); process.exitCode = 1; });
  `], env, run);
  const outcome = await probe.done;
  assert.equal(outcome.code, 0, `containment probe failed (${q(outcome)}): ${probe.log}`);
  assert.equal(await fs.readFile(outside, 'utf8'), 'harmless outside canary');
  check('OS containment: temporary HOME/TMPDIR, write only inside, external file inaccessible, non-test loopback blocked');
}

async function copyBundle(dest) {
  const m = await jsonFile(path.join(repo, 'manifest.json'));
  assert.equal(m.id, bundleId, 'Build the actual Showcase bundle before testing; no template is substituted.');
  const p = await jsonFile(path.join(repo, 'tangu-plugins', engineId, 'tangu-plugin.json'));
  assert.equal(p.id, engineId);
  const entry = p.entry ?? p.main;
  assert(typeof m.main === 'string' && m.main && typeof entry === 'string' && entry, 'missing manifest entry');
  for (const required of [`agents/${agentSlug}/config.toml`, `agents/${agentSlug}/SOUL.md`, `skills/${skillSlug}/SKILL.md`, 'src/shared/deck.mjs', m.main, `tangu-plugins/${engineId}/${entry}`]) {
    assert(!path.isAbsolute(required), `absolute manifest entry: ${required}`);
    const file = path.resolve(repo, required);
    assert(within(repo, file) && await exists(file), `missing bundle artifact: ${required}`);
    assert(within(repo, await fs.realpath(file)), `artifact resolves outside the Showcase checkout: ${required}`);
  }
  // Stage only distributable files; never follow symlinks or copy repo metadata or account config.
  async function copy(from, to) {
    const st = await fs.lstat(from);
    assert(!st.isSymbolicLink(), `unexpected symlink in distributable: ${path.relative(repo, from)}`);
    if (st.isDirectory()) {
      await fs.mkdir(to, { recursive: true });
      for (const f of await fs.readdir(from)) {
        if (f.startsWith('.') || ['node_modules', 'auth.json', 'provider-auth.json', 'config.json'].includes(f)) continue;
        await copy(path.join(from, f), path.join(to, f));
      }
    } else {
      assert(st.isFile(), `unexpected special file: ${path.relative(repo, from)}`);
      await fs.copyFile(from, to);
    }
  }
  await fs.mkdir(dest, { recursive: true });
  for (const top of new Set(['manifest.json', m.main, 'package.json', 'icon.png', 'icon.svg', 'assets', 'spaces', 'agents', 'skills', 'fixtures'])) {
    const src = path.resolve(repo, top);
    assert(within(repo, src), `bundle path escapes repo: ${top}`);
    if (await exists(src)) {
      const out = path.join(dest, top);
      await fs.mkdir(path.dirname(out), { recursive: true });
      await copy(src, out);
    }
  }
  await copy(path.join(repo, 'tangu-plugins', engineId), path.join(dest, 'tangu-plugins', engineId));
  for (const folder of ['src/shared', 'schema']) {
    if (await exists(path.join(repo, folder))) await copy(path.join(repo, folder), path.join(dest, folder));
  }
}

// 11-26: the desktop launched by Playwright gets a mock keychain, but the demo stage it spawns does not. Under this
// temporary HOME there is no login keychain, so the stage's safeStorage asked macOS to create one: a system keychain
// dialog on the user's screen, and the stage hung until someone dismissed it (seven SecurityAgent launches in the
// unified log during the 11-26 runs). Give the temporary HOME its own unlocked keychain, and refuse to launch unless
// `security` resolves the default keychain to it and the user's real default is unchanged.
async function throwawayKeychain(home) {
  if (process.platform !== 'darwin') return;
  const run = promisify(execFile);
  const env = { PATH: '/usr/bin:/bin', HOME: home, CFFIXED_USER_HOME: home };
  const sec = (...args) => run('/usr/bin/security', args, { env, timeout: 10_000 });
  const realBefore = (await run('/usr/bin/security', ['default-keychain'], { timeout: 10_000 })).stdout.trim();
  const keychain = path.join(home, 'Library', 'Keychains', 'harness.keychain');
  await fs.mkdir(path.dirname(keychain), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(home, 'Library', 'Preferences'), { recursive: true, mode: 0o700 });
  await sec('create-keychain', '-p', 'harness', keychain);
  const file = `${keychain}-db`;
  await sec('default-keychain', '-d', 'user', '-s', file);
  await sec('list-keychains', '-d', 'user', '-s', file);
  await sec('unlock-keychain', '-p', 'harness', file);
  await sec('set-keychain-settings', file); // no auto-lock
  const resolved = (await sec('default-keychain')).stdout.trim().replace(/^"|"$/gu, '');
  const realAfter = (await run('/usr/bin/security', ['default-keychain'], { timeout: 10_000 })).stdout.trim();
  assert.equal(resolved, file, 'the temporary HOME does not resolve to its own keychain; not launching (a keychain dialog would reach the user)');
  assert.equal(realAfter, realBefore, 'setting up the temporary keychain changed the user default keychain');
}

async function main(opts, live) {
  assert.equal(process.platform, 'darwin', 'This harness requires macOS sandbox-exec; no unsandboxed fallback.');
  await fs.access(sandboxExec);
  assert(Number(process.versions.node.split('.')[0]) >= 22, 'Node 22+ is required');
  const entry = await fs.realpath(opts.engine ?? path.join(opts.genesis, 'tangu-agent/dist/standalone/main.js'));
  assert(entry.endsWith('/dist/standalone/main.js'), 'Expected the existing Tangu dist/standalone/main.js, not a command or app launcher');
  const engine = path.resolve(path.dirname(entry), '../..');
  const runtime = await Promise.all(['package.json', 'dist', 'node_modules', 'agent-skills', 'skills'].map(async (p) => {
    const resolved = path.join(engine, p);
    if (!await exists(resolved)) return null;
    const real = await fs.realpath(resolved);
    assert(within(engine, real), `runtime path escaped engine package: ${p}`);
    return real;
  }));
  assert((await jsonFile(path.join(engine, 'package.json'))).name === '@forsion/tangu-agent', 'Not a Tangu runtime package');
  const root = await fs.mkdtemp(path.join(await fs.realpath('/tmp'), 'showcase-isolated-host-'));
  try {
    const run = path.join(root, 'run');
    const home = path.join(run, 'home');
    const shared = path.join(home, '.forsion');
    const tangu = path.join(shared, 'tangu');
    const plugins = path.join(shared, 'plugins');
    const vault = path.join(run, 'vault');
    const workFolder = 'Plugins/showcase';
    const workPath = path.join(vault, workFolder);
    const profile = path.join(run, 'profile');
    const env = {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, LANG: 'en_US.UTF-8',
      HOME: home, CFFIXED_USER_HOME: home, TMPDIR: path.join(run, 'tmp'),
      XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_DATA_HOME: path.join(home, '.local/share'), XDG_STATE_HOME: path.join(home, '.local/state'),
      TANGU_HOME: tangu, TANGU_LOCAL_TOKEN: token,
      FORSION_WORKSPACE_DIR: path.join(run, 'workspace'), FORSION_TELEMETRY: '0', FORSION_CLIP_ENTRANCE: '0',
    };
    for (const dir of [tangu, plugins, workPath, profile, env.TMPDIR, env.FORSION_WORKSPACE_DIR]) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (live) await throwawayKeychain(home);
    if (!opts.preflight) await copyBundle(path.join(plugins, bundleId));
    assert.deepEqual(await fs.readdir(plugins), opts.preflight ? [] : [bundleId]);

    const model = scriptedModel();
    const fixture = await listen(model.handle);
    const fixturePort = fixture.address().port;
    const port = await freePort();
    const policy = path.join(root, 'host.sb');
    await fs.writeFile(policy, makePolicy(run, runtime.filter(Boolean), [port], [fixturePort]));
    await contain({ policy, env, run, root, allowed: fixturePort });

    const host = start(policy, process.execPath, [entry, '--host', '127.0.0.1', '--port', String(port), '--data-dir', path.join(tangu, 'state.db'), '--sandbox', 'none', '--cloud-url', local(fixturePort),
      '--provider', 'test-showcase', '--provider-base-url', `${local(fixturePort)}/v1`, '--provider-models', 'showcase-fixture', '--model', modelId, '--tool-builtins', opts.preflight ? 'get_datetime' : ['use_skill', 'view_image', ...toolNames].join(',')], env, vault, { engine: true });
    async function api(pathname, { body, bearer = token, status = 200, headers = {} } = {}) {
      const response = await fetch(local(port) + pathname, {
        headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : q(body),
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]), redirect: 'error',
      });
      const text = await response.text();
      assert.equal(response.status, status, `${pathname} HTTP ${response.status}: ${text.slice(0, 350)}`);
      if (!text) return null;
      try { return JSON.parse(text); } catch { return text; }
    }
    let health;
    for (let n = 0; n < 120; n++) {
      stop.signal.throwIfAborted();
      if (host.closed || host.child.exitCode !== null) break;
      try { health = await api('/health', { bearer: '' }); break; } catch { await sleep(200, undefined, { signal: stop.signal }); }
    }
    assert(health && typeof health.version === 'string' && !host.closed, `isolated engine not ready:\n${host.log}`);
    await api('/agent/plugins', { bearer: '', status: 401 });
    assert(await exists(path.join(tangu, 'state.db')), 'Tangu did not create the isolated database');
    const { plugins: discovered } = await api('/agent/plugins');
    check(`real Tangu ${health.version}, pid ${host.child.pid}, private SQLite, session-only local token`);
    for (const f of ['auth.json', 'provider-auth.json']) assert(!await exists(path.join(shared, f)), `unexpected account file: ${f}`);
    const actual = discovered.find((p) => p.id === engineId);
    if (!opts.preflight) assert(actual?.enabled && actual.active && !actual.lastError, `bundle engine activation: ${q(actual)}\n${host.log}`);
    assert(!discovered.some((p) => p.source === 'folder' && p.id !== engineId), 'non-Showcase engine plugin from disk');
    if (!opts.preflight) for (const name of toolNames) {
      assert(actual.tools?.includes(name), `${name} not listed in registered plugin metadata: ${q(actual)}`);
    }
    const call = async (toolName, args) => {
      const config = { ...(!opts.preflight ? { agentSlug } : {}), cwd: vault, execMode: 'host', preset: null, approvalMode: 'full-auto' };
      const { session: { id } } = await api('/agent/sessions', { body: { title: toolName, model_id: modelId, project_path: vault, agent_config: config } });
      const { runId } = await api('/agent/runs', { body: { session_id: id, model_id: modelId, message: model.plan(toolName, args), agent_config: config, client: 'desktop/2.14.2' } });
      assert(runId, 'engine did not create a real agent run');
      const res = await fetch(`${local(port)}/agent/runs/${runId}/events`, {
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(live ? 325_000 : 65_000)]), headers: { Authorization: `Bearer ${token}` }, redirect: 'error',
      });
      assert.equal(res.status, 200);
      const events = [];
      let pending = '';
      for await (const text of res.body.pipeThrough(new TextDecoderStream())) {
        pending += text;
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          events.push(JSON.parse(line.slice(6)));
        }
      }
      assert(!model.errors.length, `scripted model rejected the run: ${model.errors.join('; ')}\n${q(events.slice(-5)).slice(0, 1600)}\n${host.log}`);
      const result = events.find((item) => item.type === 'tool_result')?.payload;
      assert(result && events.some((item) => item.type === 'done'), `${toolName} missing tool_result/done: ${q(events.slice(-6)).slice(0, 2200)}\nmodel attempts: ${q(model.attempts.slice(-12))}\n${host.log}`);
      assert.equal(typeof result.result, 'string');
      if (!toolName.startsWith('showcase_')) {
        assert(!result.isError, `${toolName} errored: ${result.result}`);
        return result.result;
      }
      const armor = /^```json\n([^\n]+)\n```/m.exec(result.result);
      assert(armor, `unexpected ${toolName} result: ${result.result.slice(0, 350)}`);
      return { value: JSON.parse(armor[1]), engineError: result.isError === true };
    };
    if (opts.preflight) {
      assert(!discovered.some((p) => p.source === 'folder'));
      const toolCatalog = await api('/agent/tools');
      assert(JSON.stringify(toolCatalog).includes('get_datetime'), `tool whitelist is ineffective: ${q(toolCatalog).slice(0, 1800)}`);
      assert.match(await call('get_datetime', {}), /\d{4}-\d{2}-\d{2}/);
      check('empty plugins; real session/run/tool_result via local scripted inference (--preflight, no Showcase product test)');
      return;
    }
    check(`bundle discovery, enabled engine, ${toolNames.length} tool registrations`);
    const { agents } = await api('/agent/agents');
    assert(agents.some((a) => a.slug === agentSlug), 'director not discovered');
    assert(await exists(path.join(tangu, 'agents', agentSlug, 'SOUL.md')), 'director not seeded in the temporary engine home');
    const { skills } = await api(`/agent/skills/catalog?agentSlug=${agentSlug}`);
    const bundledSkill = skills.find((s) => s.slug === skillSlug && s.provenance === 'bundle');
    assert(bundledSkill?.availability === 'available' && bundledSkill.readOnly && within(plugins, bundledSkill.path),
      `packaged skill not available from isolated plugins: ${q(bundledSkill)}`);
    const visible = await api(`/agent/skills?agentSlug=${agentSlug}`);
    assert(visible.skills.some((s) => s.id === `local:${skillSlug}`), 'Showcase skill not visible to the director');
    check('director roster and SOUL.md seeding; design skill catalog and director visibility');

    if (live) {
      await live({ run, env, profile, home: shared, vault, workPath, call, backendUrl: local(port), cloudUrl: local(fixturePort), token, signal: stop.signal });
      return;
    }

    // 2026-11-27: decks and exports live in the plugin data folder (the bundle engine's paths.bundleDataDir, the same
    // folder as the desktop's ctx.storage); the desktop reports it, and the engine refuses any other folder.
    const dataDir = path.join(tangu, 'plugin-data', bundleId);
    const poll = { dataPath: dataDir, workerId: 'isolated-harness', components: ['markdown-editor'] };
    await api(`${route}/poll`, { body: poll, bearer: '', status: 401 });
    await api(`${route}/poll`, { body: poll, headers: { 'x-forsion-remote': '1' }, status: 403 });
    await api(`/extensions/wrong-install-folder/${engineId}/poll`, { body: poll, status: 404 });
    assert.equal((await api(`${route}/poll`, { body: { ...poll, dataPath: workPath }, status: 409 })).code, 'data_folder_mismatch');
    assert.equal((await api(`${route}/poll`, { body: { ...poll, dataPath: `${dataDir}/../showcase` }, status: 409 })).code, 'data_folder_mismatch');
    assert.equal((await api(`${route}/poll`, { body: { root: vault, workFolder, workPath, workerId: 'old-layout', components: [] }, status: 503 })).code, 'desktop_outdated');
    assert.deepEqual(await api(`${route}/poll`, { body: poll }), { job: null });
    check('scoped poll: auth required, remote rejected, wrong bundle 404, another folder refused, old layout told apart, idle poll returns no job');

    const comp = (await call('showcase_components', {})).value;
    assert(comp.ok && comp.workspaceActive && comp.components.some((c) => c.id === 'markdown-editor' && c.available));
    const skill = await call('use_skill', { skill_id: `local:${skillSlug}` });
    assert(skill.includes('showcase_render_png'), `director could not load the shipped skill: ${skill.slice(0, 240)}`);
    const saved = (await call('showcase_save_deck', { deck, expectedRevision: null })).value;
    assert(saved.ok && typeof saved.revision === 'string', `save result: ${q(saved)}`);
    const list = (await call('showcase_list_decks', {})).value;
    assert(list.ok && list.decks.some((d) => d.id === deck.id), `list result: ${q(list)}`);
    const read = (await call('showcase_read_deck', { id: deck.id })).value;
    assert(read.ok && read.deck.id === deck.id && read.revision === saved.revision);
    const stale = (await call('showcase_save_deck', { deck, expectedRevision: '0'.repeat(64) })).value;
    assert.equal(stale.ok, false, 'stale revision must not overwrite');
    const unchanged = (await call('showcase_read_deck', { id: deck.id })).value;
    assert.equal(unchanged.revision, saved.revision);
    assert.equal(saved.path, `decks/${deck.id}.showcase.json`);
    assert((await fs.stat(path.join(dataDir, saved.path))).isFile(), 'the deck is in the plugin data folder');
    check('real director runs: components, use_skill, save/list/read, stale revision does not overwrite, deck in the plugin data folder');

    const render = call('showcase_render_png', { id: deck.id, pageId: deck.pages[0].id, theme: 'light', locale: 'en' });
    // Always observe the in-flight promise, even if a route assertion below fails first.
    void render.catch(() => {});
    let job;
    for (let n = 0; n < 40 && !job; n++) {
      ({ job } = await api(`${route}/poll`, { body: poll }));
      if (!job) await sleep(100, undefined, { signal: stop.signal });
    }
    assert(job?.lease && job.pageId === deck.pages[0].id, 'render task never reached the local queue');
    assert.deepEqual(await api(`${route}/poll`, { body: { ...poll, workerId: 'other-test-worker' } }), { job: null });
    assert(job.output.startsWith('exports/'));
    const output = path.resolve(dataDir, job.output);
    assert(within(path.join(dataDir, 'exports'), output), 'job output escaped the exports folder');
    assert.deepEqual(job.phone, { size: [390, 520], output: `cache/phone/${job.id}.png` });
    const receipt = { workerId: poll.workerId, id: job.id, lease: job.lease, ok: true, warnings: [] };
    const invalidLease = `${job.lease[0] === 'a' ? 'b' : 'a'}${job.lease.slice(1)}`;
    const rejected = await api(`${route}/finish`, { body: { ...receipt, lease: invalidLease }, status: 410 });
    assert.equal(rejected.code, 'invalid_lease');
    await fs.mkdir(path.dirname(output), { recursive: true });
    const png = fixturePng(2160, 2880);
    await fs.writeFile(output, png, { flag: 'wx' });
    assert.deepEqual(await api(`${route}/finish`, { body: receipt }), { ok: true });
    const final = (await render).value;
    assert(final.ok && final.store === 'plugin' && final.path === job.output && final.file === output && final.width === 2160 && final.height === 2880 && final.bytes === png.length, `render result: ${q(final)}`);
    assert.deepEqual(await fs.readdir(workPath), [], 'nothing was written into the vault');
    // display_file cannot show the plugin data folder, so view_image is the director's only way to see a result
    // (11-27): it must open the export and the phone copy there.
    const phone = path.join(dataDir, 'cache', 'phone', `${job.id}.png`);
    await fs.mkdir(path.dirname(phone), { recursive: true });
    await fs.writeFile(phone, fixturePng(390, 520));
    for (const file of [final.file, phone]) {
      const seen = await call('view_image', { path: file });
      assert(!/denied|not found|protected/iu.test(seen), `view_image on ${path.relative(dataDir, file)}: ${seen.slice(0, 300)}`);
    }
    check('real render tool + scoped queue: single claim, wrong lease rejected, verified 2× PNG receipt in the plugin data folder, vault untouched, view_image opens the export and phone copy (fixture worker, not desktop)');

    await api(`${route}/release`, { body: { workerId: poll.workerId }, headers: { 'x-forsion-remote': '1' }, status: 403 });
    for (const workerId of [poll.workerId, 'other-test-worker']) {
      assert.deepEqual(await api(`${route}/release`, { body: { workerId } }), { ok: true });
    }
    assert.equal((await api(`${route}/poll`, { body: poll, status: 410 })).code, 'worker_released');
    assert.equal((await call('showcase_list_decks', {})).value.code, 'workspace_unavailable');
    check('scoped release: rejects remote requests, drops workspace immediately, rejects late poll');
  } finally {
    try { await cleanup(); } finally { await fs.rm(root, { recursive: true, force: true }); }
  }
}

export async function runIsolated(opts, live) {
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onInt);
  try { await main(opts, live); }
  finally { process.off('SIGINT', onInt); process.off('SIGTERM', onInt); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseArgs({ options: {
    genesis: { type: 'string', default: path.resolve(repo, '../../Forsion-Genesis') },
    engine: { type: 'string' }, preflight: { type: 'boolean' }, help: { type: 'boolean' },
  } }).values;
  if (opts.help) console.log('node tests/isolated-host.mjs [--genesis <Forsion-Genesis>] [--engine <dist/standalone/main.js>] [--preflight]\n--preflight checks an empty real engine and scripted model transport; it does not verify Showcase.');
  else try { await runIsolated(opts); }
  catch (error) { console.error(error.stack ?? error); process.exitCode = 1; }
}
