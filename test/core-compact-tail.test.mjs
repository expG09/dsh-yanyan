/**
 * 2026-12-25 · 清理前留最近几句对话原文（lib/core-compact-tail.js）纯函数测试。
 * 跑法：`node test/core-compact-tail.test.mjs`，最后一行 `PASS <用例数>`。
 */
import assert from 'node:assert/strict';
import {
  COMPACT_TAIL_TITLE,
  extractDialogueTail,
  renderRecentDialogueTail,
} from '../lib/core-compact-tail.js';

let passed = 0;
function test(name, fn) {
  try {
    fn();
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
  passed += 1;
  console.log(`ok - ${name}`);
}

const user = (seq, text, extra = {}) => ({
  seq,
  type: 'user/message',
  data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' }, ...extra },
});
const assistant = (seq, content) => ({
  seq,
  type: 'assistant/message',
  data: { message: { id: `a${seq}`, role: 'assistant', content } },
});

test('空 / 非法输入 / count=0 / maxChars=0 → 不留原文', () => {
  assert.equal(renderRecentDialogueTail({}), '');
  assert.equal(renderRecentDialogueTail({ events: null, surfaceNodes: null }), '');
  const events = [user(1, '你好')];
  assert.equal(renderRecentDialogueTail({ events, surfaceNodes: [1], count: 0 }), '');
  assert.equal(renderRecentDialogueTail({ events, surfaceNodes: [1], maxChars: 0 }), '');
  assert.deepEqual(extractDialogueTail({ events, surfaceNodes: [], count: 6, maxChars: 1500 }), { messages: [], chars: 0, truncated: false });
  assert.deepEqual(extractDialogueTail({ events, surfaceNodes: [999], count: 6, maxChars: 1500 }), { messages: [], chars: 0, truncated: false });
});

test('只收真正的对话：跳 system / core / 联想 / 心跳 / 上次清理的 stub / tool/result / 纯思考 / 纯工具调用', () => {
  const events = [
    { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'SYS' }] } } },
    user(1, '核心条文注入', { source: { kind: 'core' } }),
    user(2, '心跳提示', { source: { kind: 'user', rpcId: 'idle-heartbeat-20261225' } }),
    user(3, '早期真人一句'),
    assistant(4, [{ type: 'reasoning', text: '只在想，没有说出来' }, { type: 'tool-call', id: 'c1', name: 'core_search', arguments: '{}' }]),
    { seq: 5, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: '工具结果不算原文' }] } } },
    assistant(6, [{ type: 'reasoning', text: '想一想' }, { type: 'text', text: '我查到了，在设置页里。' }]),
    user(7, '〔想起〕[联想 D1#abc] 不相关', { source: { kind: 'aux' } }),
    assistant(8, [{ type: 'text', text: '在。' }]),
    user(9, '啊？在哪？'),
    user(10, '已清理，清理前已正常收尾。', { source: { kind: 'compact-checkpoint' } }),
  ];
  const surfaceNodes = events.map((e) => e.seq);
  const result = extractDialogueTail({ events, surfaceNodes, count: 6, maxChars: 1500 });
  assert.deepEqual(result.messages, [
    { role: 'user', text: '早期真人一句' },
    { role: 'assistant', text: '我查到了，在设置页里。' },
    { role: 'assistant', text: '在。' },
    { role: 'user', text: '啊？在哪？' },
  ]);
  assert.equal(result.chars, '早期真人一句'.length + '我查到了，在设置页里。'.length + '在。'.length + '啊？在哪？'.length);
  assert.equal(result.truncated, false);
  assert.equal(
    renderRecentDialogueTail({ events, surfaceNodes, count: 6, maxChars: 1500 }),
    [
      COMPACT_TAIL_TITLE,
      '用户：早期真人一句',
      '我：我查到了，在设置页里。',
      '我：在。',
      '用户：啊？在哪？',
    ].join('\n'),
  );
});

test('只看当前 surface：不在 surface.nodes 里的旧消息不进来（上次清理过的旧账不翻）', () => {
  const events = [user(1, '已经清掉的旧话'), assistant(2, [{ type: 'text', text: '旧回复' }]), user(5, '现在还在的一句')];
  const rendered = renderRecentDialogueTail({ events, surfaceNodes: [5], count: 6, maxChars: 1500 });
  assert.equal(rendered, `${COMPACT_TAIL_TITLE}\n用户：现在还在的一句`);
  assert.ok(!rendered.includes('旧话') && !rendered.includes('旧回复'));
});

test('条数上限：按最新往前取 N 条，再按时间顺序排；用户 / 我 各算一条', () => {
  const events = [user(1, '一'), assistant(2, [{ type: 'text', text: '二' }]), user(3, '三'), assistant(4, [{ type: 'text', text: '四' }]), user(5, '五')];
  const surfaceNodes = [1, 2, 3, 4, 5];
  const two = extractDialogueTail({ events, surfaceNodes, count: 2, maxChars: 1500 });
  assert.deepEqual(two.messages, [{ role: 'assistant', text: '四' }, { role: 'user', text: '五' }]);
  assert.equal(two.chars, 2);
  const three = extractDialogueTail({ events, surfaceNodes, count: 3, maxChars: 1500 });
  assert.deepEqual(three.messages.map((m) => m.text), ['三', '四', '五']);
});

test('字数上限：从最新往前装，装不下的旧消息丢掉；不超过上限', () => {
  const events = [user(1, '0123456789'), assistant(2, [{ type: 'text', text: 'abcdefghij' }]), user(3, '最新')];
  const surfaceNodes = [1, 2, 3];
  const r5 = extractDialogueTail({ events, surfaceNodes, count: 6, maxChars: 5 });
  assert.deepEqual(r5.messages, [{ role: 'user', text: '最新' }], '前一条 10 字放不进剩下的 3 字 → 停，不截旧消息');
  assert.equal(r5.chars, 2);
  const r12 = extractDialogueTail({ events, surfaceNodes, count: 6, maxChars: 12 });
  assert.deepEqual(r12.messages.map((m) => m.text), ['abcdefghij', '最新'], '2 字 + 10 字正好等于 12，装得下就整条留');
  assert.equal(r12.chars, 12);
  const r20 = extractDialogueTail({ events, surfaceNodes, count: 6, maxChars: 20 });
  assert.deepEqual(r20.messages.map((m) => m.text), ['abcdefghij', '最新']);
  assert.equal(r20.chars, 12);
  const r30 = extractDialogueTail({ events, surfaceNodes, count: 6, maxChars: 30 });
  assert.deepEqual(r30.messages.map((m) => m.text), ['0123456789', 'abcdefghij', '最新']);
  assert.equal(r30.chars, 22);
});

test('最新一条自己就超上限：只留开头到上限，带省略号；总字数仍不超上限', () => {
  const events = [user(1, 'old old old'), user(2, 'abcdefghijklmnopqrst')];
  const r = extractDialogueTail({ events, surfaceNodes: [1, 2], count: 6, maxChars: 10 });
  assert.deepEqual(r.messages, [{ role: 'user', text: 'abcdefghi…' }]);
  assert.equal(r.messages[0].text.length, 10);
  assert.equal(r.chars, 10);
  assert.equal(r.truncated, true);
  const r1 = extractDialogueTail({ events, surfaceNodes: [1, 2], count: 6, maxChars: 1 });
  assert.deepEqual(r1.messages, [{ role: 'user', text: 'a' }], '上限 1 字也保留 1 字');
  const exact = extractDialogueTail({ events, surfaceNodes: [1, 2], count: 1, maxChars: 20 });
  assert.deepEqual(exact.messages, [{ role: 'user', text: 'abcdefghijklmnopqrst' }], '正好等于上限不截');
  assert.equal(exact.truncated, false);
});

test('content 多块只取 text 块并按换行连起来；保留内部换行、统一 CRLF；event.data.message 形状也认', () => {
  const events = [
    {
      seq: 1,
      type: 'user/message',
      data: { message: { role: 'user', content: [{ type: 'text', text: '第一块\r\n第二行' }, { type: 'image', url: 'x' }, { type: 'text', text: '第二块' }] } },
    },
    {
      seq: 2,
      type: 'assistant/message',
      data: { content: [{ type: 'text', text: '  只说这句  ' }] },
    },
  ];
  const r = extractDialogueTail({ events, surfaceNodes: [1, 2], count: 6, maxChars: 1500 });
  assert.deepEqual(r.messages, [
    { role: 'user', text: '第一块\n第二行\n第二块' },
    { role: 'assistant', text: '只说这句' },
  ]);
  assert.ok(renderRecentDialogueTail({ events, surfaceNodes: [1, 2] }).includes('用户：第一块\n第二行\n第二块'));
});

test('count / maxChars 超过硬上限按硬上限算；非整数 / 非数字即关闭', () => {
  const events = Array.from({ length: 60 }, (_, i) => user(i + 1, `m${i + 1}`));
  const surfaceNodes = events.map((e) => e.seq);
  const over = extractDialogueTail({ events, surfaceNodes, count: 999, maxChars: 999999 });
  assert.equal(over.messages.length, 50, '条数硬上限 50');
  assert.equal(over.messages[0].text, 'm11');
  assert.equal(over.messages.at(-1).text, 'm60');
  for (const bad of [1.5, NaN, '6', null, -3]) {
    assert.equal(extractDialogueTail({ events, surfaceNodes, count: bad, maxChars: 1500 }).messages.length, 0);
    assert.equal(extractDialogueTail({ events, surfaceNodes, count: 6, maxChars: bad }).messages.length, 0);
  }
});

console.log(`PASS ${passed}`);
