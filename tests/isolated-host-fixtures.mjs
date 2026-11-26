// Fixtures only. All agent runs, tool execution, routes, and storage use the real Tangu process.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';

export const modelId = 'test-showcase/showcase-fixture';
export const deck = {
  version: 1, id: 'isolated-deck', title: { zh: '隔离验收', en: 'Isolated acceptance' },
  data: { note: { kind: 'markdown', zh: '# 演示笔记\n- 独立台架', en: '# Showcase acceptance\n- Isolated fixture' } },
  pages: [{ id: 'editor', format: '3:4', theme: 'light', locale: 'en', blocks: [
    { id: 'title', kind: 'text', box: [60, 70, 920, 150], text: { zh: '独立台架', en: 'Isolated acceptance' } },
    { id: 'source', kind: 'concept', box: [60, 300, 320, 760], style: 'dark-code', data: 'note' },
    { id: 'preview', kind: 'native', box: [410, 300, 600, 760], component: 'markdown-editor', data: 'note' },
  ] }],
};

export function scriptedModel() {
  const plans = new Map();
  const errors = [], attempts = [];
  const plan = (name, args) => {
    const message = `Showcase isolated host ${randomUUID()}`;
    plans.set(message, { name, args, called: false });
    return message;
  };
  async function handle(req, res) {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"detail":"no cloud account or cloud services in isolated fixture"}');
      return;
    }
    try {
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        assert(raw.length < 2_000_000, 'model fixture request exceeds cap');
      }
      const input = JSON.parse(raw);
      // The engine may add prompt context to a user-role message and append temporary hints
      // later in the same run. Locate this fixture's unique marker without matching its wrappers.
      const transcript = JSON.stringify(input.messages?.filter((m) => m.role === 'user') ?? []);
      // The engine can append recalled exchanges after the current message. Pick
      // the newest issued plan in the transcript, not the last textual occurrence.
      const markers = new Set(transcript.match(/Showcase isolated host [0-9a-f-]{36}/g));
      const message = [...plans.keys()].findLast(marker => markers.has(marker));
      const selected = plans.get(message);
      let delta = { role: 'assistant', content: 'Isolated fixture complete.' }, finish = 'stop';
      // The first-frame title inference also streams the user's message, but has no tools.
      // It cannot consume the plan. The harness requires the actual tool_result before passing.
      const exposed = input.tools?.map((t) => t.function?.name) ?? [];
      attempts.push({ tool: selected?.name, armed: selected ? !selected.called : null, exposed: exposed.includes(selected?.name), count: exposed.length, stream: input.stream });
      // An idle engine also runs its own background requests (minutes-long harnesses hit them). They carry no plan
      // marker: answer with plain text. A `call` still needs the real tool_result, so this cannot hide a lost plan.
      if (exposed.length && !selected) attempts.at(-1).background = true;
      if (selected && !selected.called && exposed.length) {
        assert(exposed.includes(selected.name), `${selected.name} not available at inference (got: ${exposed.join(', ')})`);
        selected.called = true;
        delta = { role: 'assistant', tool_calls: [{ index: 0, id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function', function: { name: selected.name, arguments: JSON.stringify(selected.args) } }] };
        finish = 'tool_calls';
      }
      const base = { id: 'fixture', created: 1, model: 'showcase-fixture' };
      if (input.stream) {
        const object = 'chat.completion.chunk';
        const sse = (d, r) => `data: ${JSON.stringify({ ...base, object, choices: [{ index: 0, delta: d, finish_reason: r }] })}\n\n`;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sse(delta, null) + sse({}, finish) + 'data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: delta, finish_reason: finish }], usage: { prompt_tokens: 6, completion_tokens: 5, total_tokens: 11 } }));
      }
    } catch (error) {
      errors.push(error.message);
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  }
  return { plan, handle, errors, attempts };
}

// A valid checkerboard PNG to exercise the isolated ENGINE receipt path without a desktop.
export function fixturePng(width, height) {
  function chunk(type, bytes) {
    const out = Buffer.alloc(bytes.length + 12);
    out.writeUInt32BE(bytes.length);
    out.write(type, 4, 'ascii');
    bytes.copy(out, 8);
    let crc = 0xffffffff;
    for (const b of out.subarray(4, -4)) {
      crc ^= b;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, out.length - 4);
    return out;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2; // RGB, filter 0 on every row
  const pitch = 1 + width * 3;
  const image = Buffer.alloc(height * pitch);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x += 24) {
      image.fill((Math.floor(x / 24) + Math.floor(y / 24)) % 2 ? 0x0f : 0xf0,
        y * pitch + 1 + x * 3, y * pitch + 1 + Math.min(width, x + 24) * 3);
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(image)), chunk('IEND', Buffer.alloc(0))]);
}
