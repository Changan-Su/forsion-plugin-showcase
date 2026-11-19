// Verification only: creates a fixture explicitly when a tester chooses a path.
import { writeFile } from 'node:fs/promises';
import { FORMATS, validateDeck } from '../src/shared/deck.mjs';
const labels = (zh, en) => ({ zh, en });
const title = labels('从源码到排版', 'From source to layout');
function notePage(id, format, component = 'markdown-editor', locale = 'zh') {
  const [w, h] = FORMATS[format];
  const margin = Math.round(w * .064), left = Math.round(w * .34), right = left + margin + 24;
  const top = 270, bottom = h - 120;
  return { id, format, theme: 'dark', locale, title,
    blocks: [
      { id: 'background', kind: 'background', style: 'mist', box: [0, 0, w, h] },
      { id: 'eyebrow', kind: 'text', style: 'eyebrow', box: [margin, 75, w - 2 * margin, 55], text: 'AMADEUS   /   MARKDOWN' },
      { id: 'headline', kind: 'text', style: 'headline', box: [margin, 140, w - 2 * margin, 105], text: title },
      { id: 'source', kind: 'concept', style: 'dark-code', box: [margin, top, left, bottom - top], data: 'note' },
      { id: 'native', kind: 'native', component, label: labels('原生界面', 'NATIVE INTERFACE'), box: [right, top, w - right - margin, bottom - top], data: 'note' },
      { id: 'caption', kind: 'text', style: 'caption', text: labels('同一份演示数据。左边看写法，右边看真实效果。', 'One demo document. Syntax on the left, native rendering on the right.'), box: [margin, h-125, w - 2 * margin, 60] },
    ] };
}
const block = (component, data, box) => ({ id: component, kind: 'native', component, data, box });
export const fixture = validateDeck({
  version: 1, id: 'sandbox-proof', title: labels('沙箱验收稿', 'Sandbox acceptance deck'),
  data: {
    note: { kind: 'markdown', zh: '# 产品发布简报\n\n一份笔记，两种看法。\n\n- **准备**演示素材\n- 核对三个画幅\n- 确认发布顺序', en: '# Launch brief\n\nOne note, two views.\n\n- **Prepare** demo material\n- Check all three formats\n- Confirm release order' },
    prompt: { kind: 'prompt', zh: '为新功能写一句清楚的发布文案。', en: 'Write one clear launch line for the new feature.' },
    schedule: { kind: 'table', columns: [{ id: 'step', title: labels('阶段', 'Phase'), width: 220 }, { id: 'owner', title: labels('负责人', 'Owner'), width: 160 }], rows: [{ id: 'plan', cells: { step: labels('确认构图', 'Plan composition'), owner: 'Mira' } }, { id: 'ship', cells: { step: labels('导出图片', 'Export PNG'), owner: 'Noah' } }] },
    diagram: { kind: 'board', elements: [{ id: 'box', type: 'rectangle', x: 54, y: 65, width: 290, height: 220, stroke: '#89a1ff', fill: '#4658a2' }, { id: 'dot', type: 'ellipse', x: 425, y: 90, width: 150, height: 150, stroke: '#e7a9ff' }] },
  },
  pages: [notePage('portrait', '3:4'), notePage('wide', '16:9', 'markdown'), notePage('square', '1:1'),
    { id: 'native-controls', title: labels('输入框与多维表', 'Composer and table'), format: '1:1', theme: 'dark', locale: 'zh', blocks: [
      { id: 'title', kind: 'text', style: 'headline', box: [70, 90, 940, 100], text: labels('演示素材 · 只用假数据', 'Demo data only') },
      block('chat-box', 'prompt', [70, 250, 940, 235]), block('table', 'schedule', [70, 525, 940, 410]),
    ] },
    { id: 'board', title: labels('白板 · 只预览', 'Whiteboard · preview-only'), format: '1:1', theme: 'dark', locale: 'zh', blocks: [block('board', 'diagram', [130, 190, 820, 650])] },
  ],
});
if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(fixture, null, 2) + '\n', { flag: 'wx' });
