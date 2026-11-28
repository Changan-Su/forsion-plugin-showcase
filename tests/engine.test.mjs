import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { COMPONENTS, FORMATS, deckFilename, tryShotSize, validateDeck } from '../src/shared/deck.mjs';
import { createPlugin } from '../tangu-plugins/showcase-engine/src/index.mjs';

const FORMAT = '3:4';
const FIXTURE_ID = 'example';
const PAGE = 'intro';
const CONTEXT = { execMode: 'host', userId: 'local-test', client: 'desktop/2.14.3', runOrigin: 'local', cwd: '/not-the-vault' };
const invokeRender = { id: FIXTURE_ID, pageId: PAGE };
const part = (f) => JSON.parse(f.match(/```json\n([^\n]*)\n```$/u)?.[1]);

function deck({ title = 'Demo', format = FORMAT, component, id = FIXTURE_ID } = {}) {
  const [w, h] = FORMATS[format];
  const data = component ? { note: { kind: 'markdown', en: '# Example', zh: '# 演示' } } : {};
  const blocks = [{ id: 'bg', kind: 'background', style: 'paper', box: [0, 0, w, h] }];
  if (component) blocks.push({ id: 'native', kind: 'native', component, data: 'note', box: [20, 20, w - 40, h - 40] });
  return validateDeck({ version: 1, id, title: { en: title, zh: '示例' }, data, pages: [{ id: PAGE, format, theme: 'light', locale: 'en', blocks }] });
}

// The engine half's plugin data folder: paths.bundleDataDir, the same folder as the desktop's ctx.storage (2026-11-27).
function harness(t, options, host = { toolCapabilities: { approvalEdit: true } }) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-engine-test-')));
  const dataDir = path.join(tmp, 'tangu', 'plugin-data', 'showcase');
  const plugin = createPlugin(options);
  const routes = new Map();
  let meta;
  let enabled = true;
  plugin.activate({
    paths: { pluginDir: path.join(tmp, 'bundle'), dataDir: path.join(tmp, 'tangu', 'plugin-data', 'showcase-engine'), bundleDataDir: dataDir },
    ...host,
    sdk: { pluginStore: { isPluginEnabledSync: (id) => enabled && id === 'showcase-engine' } },
    registerPlugin(value) { meta = value; },
    registerScopedRoutes(mount) { mount({ post: (p, fn) => routes.set(p, fn) }); },
  });
  t.after(() => { plugin.deactivate(); fs.rmSync(tmp, { recursive: true, force: true }); });
  function post(route, body, options = {}) {
    let status = 200;
    let payload;
    const response = { status(value) { status = value; return this; }, json(value) { payload = value; return this; } };
    routes.get(route)({ body, user: { userId: CONTEXT.userId }, is: (value) => value === 'application/json', ...options }, response);
    return { status, payload };
  }
  const root = dataDir;
  const registration = { dataPath: dataDir, workerId: 'worker-1', components: [] };
  function poll(changes = {}, req) { return post('/poll', { ...registration, ...changes }, req); }
  function finish(job, changes = {}, req) {
    return post('/finish', { workerId: registration.workerId, id: job.id, lease: job.lease, ok: true, ...changes }, req);
  }
  const tool = (name) => meta.toolProvider.tools().find((tool) => tool.name === `showcase_${name}`);
  const raw = (name, args = {}, context = {}) => tool(name).execute(args, { ...CONTEXT, ...context });
  const run = async (...args) => part(await raw(...args));
  const save = (data = deck(), expectedRevision = null) => run('save_deck', { deck: data, expectedRevision });
  function writeOutput(job, bytes) {
    const p = path.join(root, job.output);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, bytes);
  }
  return { tmp, root, registration, plugin, meta, routes, tool, raw, run, save, poll, finish, post, writeOutput, disable() { enabled = false; } };
}

function png(width, height, compressed = deflateSync(Buffer.alloc((width * 4 + 1) * height))) {
  const chunk = (type, data) => {
    const result = Buffer.alloc(12 + data.length);
    result.writeUInt32BE(data.length, 0);
    result.write(type, 4, 4, 'ascii');
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, 8 + data.length)), 8 + data.length);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6; // 8-bit RGBA, no interlace
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function seed(h, savedDeck = deck()) {
  assert.deepEqual(h.poll(), { status: 200, payload: { job: null } });
  assert.equal((await h.save(savedDeck)).ok, true);
}

function start(h, args = invokeRender, context) {
  const result = h.run('render_png', args, context);
  const { status, payload } = h.poll();
  assert.equal(status, 200);
  assert.ok(payload.job, 'poll claims a queued job');
  return { job: payload.job, result };
}

test('registration uses scoped POST routes and plugin/local-run gates', async (t) => {
  const h = harness(t);
  assert.equal(h.meta.id, 'showcase-engine');
  assert.deepEqual([...h.routes.keys()], ['/poll', '/release', '/finish']);
  assert.deepEqual(h.meta.toolProvider.tools().map(({ name }) => name), ['components', 'list_decks', 'read_deck', 'save_deck', 'render_png', 'render_video', 'try_steps'].map((name) => `showcase_${name}`));
  // Saves and exports write only Showcase's own folder: the file-edit class, not the run-a-command class (11-26).
  for (const name of ['save_deck', 'render_png', 'render_video']) assert.equal(h.tool(name).capabilities.approval, 'edit', name);
  for (const name of ['components', 'list_decks', 'read_deck', 'try_steps']) assert.equal(h.tool(name).capabilities.approval, undefined, name);
  // An engine without the 'edit' class would never ask for it, so there the writes stay in the command class.
  const old = harness(t, undefined, {});
  for (const name of ['save_deck', 'render_png', 'render_video']) assert.equal(old.tool(name).capabilities.approval, 'command', name);
  for (const context of [{ execMode: 'sandbox' }, { remote: {} }, { client: 'web/1' }, { runOrigin: 'unattended' }]) {
    assert.equal(h.tool('list_decks').isEnabledFor({}, { ...CONTEXT, ...context }), false);
    assert.equal((await h.run('list_decks', {}, context)).code, 'local_only');
  }
  assert.equal(h.poll({}, { is: () => false }).status, 415);
  assert.equal(h.poll({}, { headers: { 'x-forsion-remote': '1' } }).status, 403);
  assert.equal(h.poll({}, { socket: { remoteAddress: '192.0.2.1' } }).status, 403);
  assert.equal(h.poll({}, { user: undefined }).status, 403);
  assert.equal(h.poll({}, { socket: { remoteAddress: '::ffff:127.0.0.1' } }).status, 200);
  h.disable();
  assert.equal(h.tool('components').isEnabledFor({}, CONTEXT), false);
});

test('presence, deck revision CAS, armor and filtered listing', async (t) => {
  const h = harness(t);
  assert.equal((await h.run('list_decks')).code, 'workspace_unavailable');
  assert.equal((await h.run('components')).workspaceActive, false);
  assert.equal(h.poll().status, 200);
  assert.deepEqual((await h.run('list_decks')).decks, []);
  assert.equal((await h.run('list_decks', {}, { userId: 'another-user' })).code, 'workspace_unavailable');
  assert.equal((await h.run('save_deck', { deck: deck() })).code, 'invalid_revision');
  assert.equal((await h.run('save_deck', { deck: { ...deck(), version: 2 }, expectedRevision: null })).code, 'invalid_deck');

  const initial = deck({ title: '<data> ``` fake fence' });
  const first = await h.save(initial);
  assert.equal(first.path, `decks/${deckFilename(FIXTURE_ID)}`);
  assert.ok(fs.statSync(path.join(h.root, first.path)).isFile(), 'decks live in the plugin data folder');
  assert.match(first.revision, /^[0-9a-f]{64}$/u);
  assert.equal((await h.run('read_deck', { id: FIXTURE_ID })).revision, first.revision);
  assert.equal((await h.save(initial)).code, 'revision_conflict');
  const raw = await h.raw('read_deck', { id: FIXTURE_ID });
  assert.equal(raw.includes('<data>'), false);
  assert.equal(raw.split('```').length, 3);
  assert.deepEqual(part(raw).deck, initial);
  const updates = await Promise.all([h.save(deck({ title: 'A' }), first.revision), h.save(deck({ title: 'B' }), first.revision)]);
  assert.equal(updates.filter((result) => result.ok).length, 1);
  assert.equal(updates.find((result) => !result.ok).code, 'revision_conflict');
  const onDisk = await h.run('read_deck', { id: FIXTURE_ID });
  assert.equal(onDisk.revision, updates.find((result) => result.ok).revision);

  const directory = path.join(h.root, 'decks');
  fs.writeFileSync(path.join(directory, deckFilename('broken')), '{');
  fs.writeFileSync(path.join(directory, deckFilename('wrong-id')), JSON.stringify(initial));
  fs.writeFileSync(path.join(directory, 'personal-note.md'), 'not a Showcase deck');
  const list = await h.run('list_decks');
  assert.equal(list.skipped, 2);
  assert.deepEqual(list.decks.map(({ id }) => id), [FIXTURE_ID]);
  assert.equal(fs.readdirSync(directory).some((name) => name.endsWith('.tmp')), false);
});

test('a desktop must report the engine\'s own data folder; tool paths and linked deck entries are rejected', async (t) => {
  const h = harness(t);
  const outside = path.join(h.tmp, 'other');
  fs.mkdirSync(outside);
  assert.equal(h.poll({ dataPath: outside }).payload.code, 'data_folder_mismatch');
  assert.equal(h.poll({ dataPath: 'plugin-data/showcase' }).payload.code, 'data_folder_mismatch');
  assert.equal(h.poll({ dataPath: `${h.root}/../showcase` }).payload.code, 'data_folder_mismatch');
  assert.equal(h.poll({ dataPath: undefined }).payload.code, 'data_folder_mismatch');
  assert.equal((await h.run('list_decks')).code, 'workspace_unavailable');
  // The same folder through a link (~/.tangu points at ~/.forsion/tangu) is the same folder.
  const link = path.join(h.tmp, 'tangu-link');
  fs.symlinkSync(path.join(h.tmp, 'tangu'), link, 'dir');
  assert.equal(h.poll({ dataPath: path.join(link, 'plugin-data', 'showcase') }).status, 200);
  await seed(h);
  assert.equal((await h.run('read_deck', { id: '../outside' })).code, 'invalid_id');
  assert.equal((await h.run('list_decks', { root: h.root })).code, 'invalid_arguments');
  assert.equal((await h.run('render_png', { ...invokeRender, output: '/outside.png' })).code, 'invalid_arguments');
  const otherDeck = path.join(outside, deckFilename('linked'));
  fs.writeFileSync(otherDeck, JSON.stringify(deck({ id: 'linked' })));
  const linked = path.join(h.root, 'decks', deckFilename('linked'));
  fs.symlinkSync(otherDeck, linked, 'file');
  assert.equal((await h.run('read_deck', { id: 'linked' })).code, 'unsafe_path');
  assert.equal((await h.save(deck({ id: 'linked' }))).code, 'unsafe_path');
  fs.unlinkSync(linked);
  fs.linkSync(otherDeck, linked);
  assert.equal((await h.run('read_deck', { id: 'linked' })).code, 'unsafe_path');
  assert.deepEqual(fs.readdirSync(outside), [deckFilename('linked')]);
  // The plugin's own folder may not be a link (it could lead into another plugin's data).
  const real = `${h.root}-real`;
  fs.renameSync(h.root, real);
  fs.symlinkSync(real, h.root, 'dir');
  assert.equal(h.poll().payload.code, 'unsafe_path');
  fs.unlinkSync(h.root);
  fs.renameSync(real, h.root);
  assert.equal(h.poll().status, 200);
  // A registered desktop that later reports another folder is dropped.
  assert.equal(h.poll({ dataPath: outside }).payload.code, 'data_folder_mismatch');
  assert.equal((await h.run('list_decks')).code, 'workspace_unavailable');
});

test('a desktop of the vault layout is told apart from a missing one', async (t) => {
  const h = harness(t);
  const old = h.post('/poll', { root: h.tmp, workFolder: 'Plugins/showcase', workPath: path.join(h.tmp, 'Plugins/showcase'), workerId: 'old', components: [] });
  assert.equal(old.payload.code, 'desktop_outdated');
  const listed = await h.run('list_decks');
  assert.equal(listed.code, 'desktop_outdated');
  assert.match(listed.error, /reload the Forsion window/u);
  assert.match(listed.error, /not something to debug/u);
  const components = await h.run('components');
  assert.equal(components.workspaceActive, false);
  assert.equal(components.desktopOutdated, true);
  assert.equal(h.poll().status, 200);
  assert.deepEqual((await h.run('list_decks')).decks, []);
  // Once a current desktop has polled, a later gap is "not connected" again, not "outdated".
  h.post('/release', { workerId: h.registration.workerId });
  assert.equal((await h.run('list_decks')).code, 'workspace_unavailable');
});

test('a deck sent as JSON text is saved like an object; other text is refused', async (t) => {
  const h = harness(t);
  assert.equal(h.poll().status, 200);
  const text = await h.run('save_deck', { deck: JSON.stringify(deck({ id: 'as-text' })), expectedRevision: null });
  assert.equal(text.ok, true);
  assert.deepEqual((await h.run('read_deck', { id: 'as-text' })).deck, deck({ id: 'as-text' }));
  assert.equal((await h.run('save_deck', { deck: '{"version":1', expectedRevision: null })).code, 'invalid_deck');
  assert.equal((await h.run('save_deck', { deck: '"just text"', expectedRevision: null })).code, 'invalid_deck');
  assert.equal((await h.run('save_deck', { deck: ' '.repeat(1024 * 1024 + 1), expectedRevision: null })).code, 'deck_too_large');
});

test('one worker claims a workspace job; finish binds owner, user, root, lease and path', async (t) => {
  const h = harness(t);
  await seed(h);
  assert.equal(h.poll({ workerId: 'worker-2' }).status, 200);
  const { job, result } = start(h, { ...invokeRender, theme: 'dark', locale: 'zh' });
  assert.equal(h.poll({ workerId: 'worker-2' }).payload.job, null);
  assert.equal(h.poll().payload.job, null);
  assert.equal(job.theme, 'dark');
  assert.equal(job.locale, 'zh');
  assert.equal(job.deck.id, FIXTURE_ID);
  assert.equal(job.pageId, PAGE);
  assert.equal(job.output.startsWith('exports/'), true);
  // 3:4 is 2160 × 2880 at 2x; the phone copy is 390 px wide.
  assert.deepEqual(job.phone, { size: [390, 520], output: `cache/phone/${job.id}.png` });
  assert.match(job.output.split('/').at(-1), /^example-intro-[a-f0-9]{32}\.png$/u);
  assert.ok(job.deadlineAt > Date.now());
  assert.equal(JSON.stringify(job).includes(h.root), false);

  assert.equal(h.finish(job, { workerId: 'worker-2' }).status, 410);
  assert.equal(h.finish(job, { root: h.tmp }).status, 400, 'a receipt carries no paths');
  assert.equal(h.finish(job, { lease: '0'.repeat(32) }).status, 410);
  assert.equal(h.finish(job, {}, { user: { userId: 'another-user' } }).status, 410);
  assert.equal(h.finish(job, { bytes: 'no PNG over the bridge' }).status, 400);
  const [width, height] = FORMATS[FORMAT].map((n) => n * 2);
  const bytes = png(width, height);
  h.writeOutput(job, bytes);
  const warnings = [`Rendered under ${h.root}`, 'Native appearance follows the host'];
  assert.deepEqual(h.finish(job, { warnings }), { status: 200, payload: { ok: true } });
  // file is absolute, for view_image (a relative path resolves against the session folder, 11-26). No phone copy
  // was written, so there is no phoneFile, and the image still counts.
  assert.deepEqual(await result, {
    ok: true, store: 'plugin', path: job.output, file: path.join(h.root, ...job.output.split('/')), width, height, bytes: bytes.length,
    warnings: ['Rendered under [workspace]', warnings[1]],
  });
  assert.equal(h.finish(job).status, 410);
});

test('export uses the saved deck snapshot and verifies all 2× formats', async (t) => {
  const h = harness(t);
  await seed(h);
  for (const format of Object.keys(FORMATS)) {
    const before = await h.run('read_deck', { id: FIXTURE_ID });
    const titled = deck({ format, title: `Snapshot ${format}` });
    const saved = await h.save(titled, before.revision);
    const pending = h.run('render_png', invokeRender);
    assert.equal((await h.save(deck({ title: 'Later revision' }), saved.revision)).ok, true);
    const { job } = h.poll().payload;
    assert.deepEqual(job.deck, titled);
    const dimensions = FORMATS[format].map((n) => n * 2);
    h.writeOutput(job, png(...dimensions));
    assert.equal(h.finish(job).status, 200);
    const result = await pending;
    assert.deepEqual([result.width, result.height], dimensions);
  }
});

test('unwritten, wrong-size, malformed, and non-regular PNG destinations fail', async (t) => {
  const h = harness(t);
  await seed(h);
  const [width, height] = FORMATS[FORMAT].map(n => n * 2);
  const valid = png(width, height);
  const brokenCrc = Buffer.from(valid); brokenCrc[45] ^= 1;
  const pixels = Buffer.alloc((width * 4 + 1) * height); pixels[0] = 5;
  for (const [code, create] of [
    ['png_missing', () => {}],
    ['invalid_png', (job) => h.writeOutput(job, Buffer.from('this is not a PNG'))],
    ['invalid_png', (job) => h.writeOutput(job, valid.subarray(0, 33))],
    ['invalid_png', (job) => h.writeOutput(job, valid.subarray(0, -12))],
    ['invalid_png', (job) => h.writeOutput(job, Buffer.concat([valid, Buffer.of(0)]))],
    ['invalid_png', (job) => h.writeOutput(job, brokenCrc)],
    ['invalid_png', (job) => h.writeOutput(job, png(width, height, deflateSync(pixels)))],
    ['invalid_png', (job) => h.writeOutput(job, png(width, height, deflateSync(pixels.subarray(1))))],
    ['invalid_png', (job) => h.writeOutput(job, png(width, height, deflateSync(Buffer.alloc(pixels.length + 1))))],
    ['png_dimensions', (job) => h.writeOutput(job, png(4, 2))],
    ['unsafe_path', (job) => fs.mkdirSync(path.join(h.root, job.output), { recursive: true })],
    ['unsafe_path', (job) => {
      const p = path.join(h.root, job.output);
      const outside = path.join(h.tmp, 'external.png');
      fs.writeFileSync(outside, png(...FORMATS[FORMAT].map((n) => n * 2)));
      fs.symlinkSync(outside, p, 'file');
    }],
  ]) {
    const { job, result } = start(h);
    create(job);
    assert.equal(h.finish(job).payload.code, code);
    assert.equal((await result).code, code);
  }
  const { job, result } = start(h);
  assert.equal(h.finish(job, { ok: false, error: `Block xyz failed for ${h.root}` }).status, 200);
  assert.deepEqual(await result, { ok: false, code: 'render_failed', error: 'Block xyz failed for [workspace]' });
});

test('a phone copy is reported only when the desktop wrote a valid one', async (t) => {
  const h = harness(t);
  await seed(h);
  const [width, height] = FORMATS[FORMAT].map((n) => n * 2);
  const write = (rel, bytes) => { const p = path.join(h.root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, bytes); };
  const { job, result } = start(h);
  h.writeOutput(job, png(width, height));
  write(job.phone.output, png(...job.phone.size));
  assert.equal(h.finish(job).status, 200);
  const done = await result;
  assert.equal(done.phoneFile, path.join(h.root, 'cache', 'phone', `${job.id}.png`));
  const wrong = start(h);
  h.writeOutput(wrong.job, png(width, height));
  write(wrong.job.phone.output, png(400, 520));
  assert.equal(h.finish(wrong.job).status, 200);
  const delivered = await wrong.result;
  assert.equal(delivered.ok, true);
  assert.equal(delivered.phoneFile, undefined);
  // 16:9 and 1:1 pages get their own phone heights.
  for (const [format, size] of [['16:9', [390, 219]], ['1:1', [390, 390]]]) {
    const before = await h.run('read_deck', { id: FIXTURE_ID });
    await h.save(deck({ format }), before.revision);
    const { job: other, result: pending } = start(h);
    assert.deepEqual(other.phone.size, size);
    h.writeOutput(other, png(...FORMATS[format].map((n) => n * 2)));
    h.finish(other);
    await pending;
  }
  // Videos and tries have no phone copy.
  await h.save(shotDeck());
  const video = h.run('render_video', { id: 'flow', pageId: 'todo' });
  const videoJob = h.poll().payload.job;
  assert.equal(videoJob.phone, undefined);
  h.post('/release', { workerId: h.registration.workerId });
  await video;
});

test('a refused desktop does not displace the registered one; stale registrations cannot serve tools', async (t) => {
  let now = 1000;
  const h = harness(t, { now: () => now, workerTtlMs: 20, timeoutMs: 200 });
  await seed(h);
  const other = path.join(h.tmp, 'other');
  fs.mkdirSync(other);
  assert.equal(h.poll({ workerId: 'worker-2', dataPath: other }).payload.code, 'data_folder_mismatch');
  assert.equal((await h.run('list_decks')).decks[0].id, FIXTURE_ID);
  now += 21;
  assert.equal((await h.run('list_decks')).code, 'workspace_unavailable');
  assert.equal(h.poll().status, 200);
  assert.equal((await h.run('list_decks')).decks[0].id, FIXTURE_ID);
});

test('a data folder replaced while a job is claimed invalidates the job and old revisions', async (t) => {
  const h = harness(t);
  await seed(h);
  const previous = await h.run('read_deck', { id: FIXTURE_ID });
  const { job, result } = start(h);
  fs.renameSync(h.root, `${h.root}-old`);
  fs.cpSync(`${h.root}-old`, h.root, { recursive: true });
  h.writeOutput(job, png(...FORMATS[FORMAT].map((n) => n * 2)));
  assert.equal(h.finish(job).payload.code, 'workspace_changed');
  assert.equal((await result).code, 'workspace_changed');
  assert.equal((await h.run('list_decks')).code, 'workspace_changed');
  assert.equal(h.poll().status, 200);
  // Identical bytes in a new folder are a new revision: an edit based on the old folder conflicts.
  assert.notEqual((await h.run('read_deck', { id: FIXTURE_ID })).revision, previous.revision);
  assert.equal((await h.save(deck({ title: 'No overwrite' }), previous.revision)).code, 'revision_conflict');
});

test('worker release immediately revokes an owned lease and rejects late polls', async (t) => {
  const h = harness(t);
  await seed(h);
  const { job, result } = start(h);
  const release = { workerId: h.registration.workerId };
  assert.equal(h.post('/release', release, { headers: { 'x-forsion-remote': '1' } }).status, 403);
  assert.equal(h.post('/release', release).status, 200);
  assert.equal((await result).code, 'worker_released');
  assert.equal((await h.run('list_decks')).code, 'workspace_unavailable');
  assert.equal(h.finish(job).payload.code, 'invalid_lease');
  assert.equal(h.poll().payload.code, 'worker_released');
  assert.equal(h.post('/release', { workerId: 'late-first-poll' }).status, 200);
  assert.equal(h.poll({ workerId: 'late-first-poll' }).payload.code, 'worker_released');
  assert.equal(h.poll({ workerId: 'next-worker' }).status, 200);
  assert.ok((await h.run('list_decks')).ok);
});

test('demo Markdown rejects normalized references without changing safe content', () => {
  const d = deck({ component: 'markdown-editor' });
  const check = en => validateDeck({ ...d, data: { note: { ...d.data.note, en } } });
  for (const ref of ['[[Demo note]]', '[Folder/Demo.md]', '&lsqb;Demo.md&rsqb;',
    '&amp;#91;Demo.md&#x5D;', '［Demo.md］', '&lbrack;Demo note&ZeroWidthSpace;&rbrack;',
    '&#60;img src=x&#62;', 'ｈｔｔｐｓ&colon;//example.invalid']) assert.throws(() => check(ref), /demo Markdown/u);
  const safe = '# Demo\n- Text &amp; figures\n- 2 &lt; 3';
  assert.equal(check(safe).data.note.en, safe);
});

test('a render times out, aborts or deactivates without a valid late receipt', async (t) => {
  const h = harness(t, { timeoutMs: 20 });
  await seed(h);
  const lost = start(h);
  assert.equal((await lost.result).code, 'render_timeout');
  assert.equal(h.finish(lost.job).status, 410);
  const ac = new AbortController();
  const aborted = start(h, invokeRender, { signal: ac.signal });
  ac.abort();
  assert.equal((await aborted.result).code, 'render_cancelled');
  assert.equal(h.finish(aborted.job).status, 410);
  const disabled = start(h);
  h.plugin.deactivate();
  assert.equal((await disabled.result).code, 'engine_inactive');
  assert.equal(h.poll().status, 503);
});

test('native exports require at least one eligible desktop and report capabilities honestly', async (t) => {
  const h = harness(t);
  const editor = COMPONENTS.find(({ id }) => id === 'markdown-editor');
  assert.equal(editor.export, 'dom');
  await seed(h, deck({ component: editor.id }));
  const catalog = (await h.run('components')).components;
  assert.equal(catalog.find(({ id }) => id === editor.id).available, false);
  assert.equal((await h.run('render_png', invokeRender)).code, 'component_unavailable');
  assert.equal(h.poll({ workerId: 'worker-2', components: [editor.id] }).status, 200);
  assert.equal((await h.run('components')).components.find(({ id }) => id === editor.id).available, true);
  const pending = h.run('render_png', invokeRender);
  assert.equal(h.poll().payload.job, null, 'an incapable window cannot steal the task');
  const { job } = h.poll({ workerId: 'worker-2', components: [editor.id] }).payload;
  assert.ok(job);
  assert.equal(h.finish(job, { workerId: 'worker-2', ok: false, error: 'Fixture did not render' }).status, 200);
  assert.equal((await pending).code, 'render_failed');
});

test('window jobs keep the lease through the permission wait and preserve host errors and block IDs', async (t) => {
  let now = 1000;
  const h = harness(t, { now: () => now });
  const saved = deck();
  saved.pages[0].blocks.push({ id: 'calendar', kind: 'window', box: [40, 40, 900, 600],
    stage: { fixture: 'workspace', plugins: ['forsion-calendar'], engine: 'scripted' }, steps: [{ action: 'space', id: 'calendar' }] });
  await seed(h, saved);
  for (const code of ['denied', 'busy', 'timeout', 'plugin-missing', 'fixture-invalid', 'unsupported', 'window-size']) {
    h.poll();
    const { result, job } = start(h);
    assert(job.deadlineAt - now > 90_000);
    now += 61_000; // desktop is still in its claimed job, not issuing idle polls
    assert.equal(h.finish(job, { ok: false, code, blockId: 'calendar', error: 'Stage error' }).status, 200);
    const failure = await result;
    assert.equal(failure.code, code);
    assert.equal(failure.blockId, 'calendar');
  }
});

// Third round: shot pages become videos, try_steps runs steps without saving, and schema errors name the field.
const shotDeck = () => validateDeck({ version: 1, id: 'flow', title: 'Flow', data: {}, pages: [{
  id: 'todo', kind: 'shot', theme: 'light', locale: 'zh', stage: { fixture: 'workspace', plugins: [] },
  setup: [{ action: 'space', id: 'amadeus' }], steps: [{ action: 'type', text: ' /加入待办', append: true }, { action: 'press', key: 'Enter', hold: 900 }],
}] });

test('a shot page renders to a verified MP4 and not to a PNG', async (t) => {
  const h = harness(t);
  await seed(h, shotDeck());
  const wrong = await h.run('render_png', { id: 'flow', pageId: 'todo' });
  assert.equal(wrong.code, 'wrong_output');
  const result = h.run('render_video', { id: 'flow', pageId: 'todo' });
  const { payload } = h.poll();
  assert.equal(payload.job.kind, 'video');
  assert.match(payload.job.output, /^exports\/flow-todo-[a-f0-9]{32}\.mp4$/u);
  assert.equal(h.finish(payload.job, { durationMs: 9000 }).status, 422, 'no file written yet');
  assert.equal((await result).code, 'video_missing');
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200)]);
  const noDuration = h.run('render_video', { id: 'flow', pageId: 'todo' });
  const jobB = h.poll().payload.job;
  h.writeOutput(jobB, mp4);
  assert.equal(h.finish(jobB, {}).status, 400, 'a video receipt needs its duration');
  assert.equal((await noDuration).code, 'invalid_finish');
  const again = h.run('render_video', { id: 'flow', pageId: 'todo' });
  const job = h.poll().payload.job;
  h.writeOutput(job, mp4);
  assert.equal(h.finish(job, { durationMs: 9000 }).status, 200);
  const done = await again;
  assert.deepEqual([done.ok, done.width, done.height, done.durationMs, done.bytes, done.format], [true, 2880, 1800, 9000, mp4.length, 'mp4']);
  assert.equal(done.file, path.join(h.root, ...job.output.split('/')));
  assert.ok(fs.statSync(done.file).isFile());
});

test('try_steps reports each step, a failure point and the outline without saving a deck', async (t) => {
  const h = harness(t);
  await seed(h);
  const bad = await h.run('try_steps', { stage: { fixture: 'workspace', plugins: [] }, steps: [{ action: 'hover', target: 'x' }] });
  assert.equal(bad.code, 'invalid_steps');
  assert.match(bad.error, /steps\[0\]: unknown stage action/u);
  const pending = h.run('try_steps', { stage: { fixture: 'workspace', plugins: [] }, steps: [{ action: 'click', target: 'Launch brief' }, { action: 'press', key: 'End' }] });
  const { job } = h.poll().payload;
  assert.equal(job.kind, 'try');
  assert.equal(job.trial.steps.length, 2);
  assert.equal(job.deck, undefined);
  assert.equal(h.finish(job, { ok: false, error: 'Step 2 (press) failed: nothing focused', report: { steps: [{ step: 1, did: 'clicked', target: 'Launch brief' }, { step: 2, error: 'Step 2 (press) failed: nothing focused' }], outline: '[e1] button "主页"' } }).status, 200);
  const out = await pending;
  assert.equal(out.completed, false);
  assert.equal(out.steps[1].error, 'Step 2 (press) failed: nothing focused');
  assert.match(out.outline, /主页/u);
  assert.deepEqual((await h.run('list_decks')).decks.map((d) => d.id), [FIXTURE_ID], 'trying steps saves no deck');
  // The preview is reserved at 1x and at most 1280 px wide, not as a 2x export (11-26: four 2x previews overflowed a request).
  const [w, hgt] = tryShotSize([1696, 700]);
  const odd = h.run('try_steps', { stage: { fixture: 'workspace', plugins: [] }, steps: [{ action: 'space', id: 'calendar' }], window: [1696, 700] });
  const second = h.poll().payload.job;
  assert.deepEqual(second.previewSize, [w, hgt], 'the desktop is told which size to send');
  h.writeOutput(second, png(1696, 700));
  h.finish(second, { ok: true, report: { steps: [{ step: 1, did: 'switched Space', target: 'calendar' }], outline: '' } });
  assert.equal((await odd).code, 'png_dimensions', 'neither the preview nor the legacy 2x size');
  // A desktop copy from before the preview size still sends the 2x capture: accepted, reported at its real size.
  const legacy = h.run('try_steps', { stage: { fixture: 'workspace', plugins: [] }, steps: [{ action: 'space', id: 'calendar' }], window: [1696, 700] });
  const old = h.poll().payload.job;
  h.writeOutput(old, png(1696 * 2, 700 * 2));
  h.finish(old, { ok: true, report: { steps: [{ step: 1, did: 'switched Space', target: 'calendar' }], outline: '' } });
  assert.deepEqual([(await legacy).width, (await legacy).height], [3392, 1400]);
  const third = h.run('try_steps', { stage: { fixture: 'workspace', plugins: [] }, steps: [{ action: 'space', id: 'calendar' }], window: [1696, 700] });
  const job3 = h.poll().payload.job;
  h.writeOutput(job3, png(w, hgt));
  h.finish(job3, { ok: true, report: { steps: [{ step: 1, did: 'switched Space', target: 'calendar' }], outline: '' } });
  const shot = await third;
  assert.deepEqual([shot.width, shot.height], [1280, 528]);
  assert.equal(shot.screenshotFile, path.join(h.root, ...shot.screenshot.split('/')));
  assert.ok(fs.statSync(shot.screenshotFile).isFile());
});

test('a schema error names the field the Agent has to fix', async (t) => {
  const h = harness(t);
  await seed(h);
  const broken = structuredClone(deck());
  broken.data = { note: { kind: 'markdown', en: '# Only English' } };
  broken.pages[0].blocks.push({ id: 'concept', kind: 'concept', style: 'plain', data: 'note', box: [10, 10, 100, 100] });
  const saved = await h.save(broken);
  assert.equal(saved.code, 'invalid_deck');
  assert.match(saved.error, /data\.note: required fields: kind, zh, en/u);
});

test('the not-connected error never asks the Agent to open or switch anything', async (t) => {
  const h = harness(t);
  const none = await h.run('list_decks');
  assert.equal(none.code, 'workspace_unavailable');
  assert.doesNotMatch(none.error, /^Open\b|open Showcase/u);
  assert.match(none.error, /Do not switch the user's Space/u);
  // 11-26: told only to stop, the director inspected processes and plugin files and wrote a deck with write_file.
  assert.match(none.error, /not something to debug/u);
  assert.match(none.error, /do not write decks with other tools/u);
  assert.match(none.error, /end your turn/u);
});

// 11-26 acceptance: a static page drawn in the stage took 51 s; the worker, silent while it worked, expired at 30 s and
// the job failed with workspace_changed. A claimed job now keeps its worker, and busy heartbeats never get a job.
test('a claimed static job keeps its worker past the TTL; hold heartbeats renew without claiming', async (t) => {
  let now = 1000;
  const h = harness(t, { now: () => now });
  await seed(h);
  const { job, result } = start(h);
  now += 45_000; // no idle polls: the desktop is inside the job
  assert.equal((await h.run('components', {})).workspaceActive, true);
  const queued = h.run('render_png', invokeRender);
  assert.deepEqual(h.poll({ hold: true }).payload, { job: null });
  assert.equal(h.poll({ hold: 'yes' }).status, 400);
  h.writeOutput(job, png(...FORMATS[FORMAT].map((n) => n * 2)));
  assert.equal(h.finish(job).status, 200);
  assert.equal((await result).ok, true);
  assert.deepEqual(h.poll({ hold: true }).payload, { job: null }); // free now, but a heartbeat still claims nothing
  const next = h.poll().payload.job;
  assert.ok(next, 'the regular poll claims the queued job');
  h.writeOutput(next, png(...FORMATS[FORMAT].map((n) => n * 2)));
  assert.equal(h.finish(next).status, 200);
  assert.equal((await queued).ok, true);
});

test('a timed-out video or try run says what timed out, not "PNG export" (11-28)', async (t) => {
  let now = 1000;
  const h = harness(t, { now: () => now });
  await seed(h, shotDeck());
  const video = h.run('render_video', { id: 'flow', pageId: 'todo' });
  const videoJob = h.poll().payload.job;
  now = videoJob.deadlineAt + 1;
  h.poll({ hold: true });
  const late = await video;
  assert.equal(late.code, 'render_timeout');
  assert.match(late.error, /video recording/u);
  assert.doesNotMatch(late.error, /PNG/u);
  const tried = h.run('try_steps', { stage: { fixture: 'workspace', plugins: [] }, steps: [{ action: 'space', id: 'calendar' }] });
  const tryJob = h.poll().payload.job;
  now = tryJob.deadlineAt + 1;
  h.poll({ hold: true });
  const lateTry = await tried;
  assert.equal(lateTry.code, 'render_timeout');
  assert.match(lateTry.error, /try run/u);
});
