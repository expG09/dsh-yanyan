/**
 * 联想 / 灵活注入（2026-12-22）测试：候选收集、标记解析、选命中、增量索引、planInjection。
 *
 * 全部数据都在 os.tmpdir() 下的临时目录里，结束删掉；Ollama 用假 fetch 代替（不联网）。
 * 跑法：`node test/core-recall.test.mjs`，最后一行 `PASS <用例数>`。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStore } from '../lib/core-store.js';
import {
  RECALL_INDEX_FILENAME,
  buildRecallText,
  collectRecallItems,
  collectSeenMarkers,
  cosineSimilarity,
  createCoreRecall,
  extractReasoningText,
  extractRecallMarkers,
  extractUserText,
  latestAssistantReasoning,
  makeRecallSnippet,
  pickRecallHits,
  pickRecallHitsMulti,
  recallIndexPath,
  refreshRecallIndex,
  sha8,
} from '../lib/core-recall.js';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

function vecFor(text) {
  const t = String(text);
  if (t.includes('白上')) return [1, 0, 0];
  if (t.includes('天气')) return [0, 1, 0];
  if (t.includes('经验连续性')) return [0, 0, 1];
  return [0.5, 0.5, 0.5];
}

let fetchCalls = 0;
const fakeFetch = async (_url, init) => {
  fetchCalls += 1;
  const body = JSON.parse(init.body);
  return { ok: true, status: 200, json: async () => ({ embeddings: body.input.map(vecFor) }) };
};

const root = mkdtempSync(join(tmpdir(), 'yanyan-core-recall-test-'));
const store = createStore(join(root, 'core'));

try {
  store.createEntry({ zone: 'D', title: '雪夜神社', body: '那晚白上吹雪在雪夜神社唱歌' }, { by: 'owner', reason: 'seed' });
  const disabled = store.createEntry({ zone: 'D', title: '放假', body: '白上吹雪的旧种子' }, { by: 'owner', reason: 'seed' });
  store.updateEntry(disabled.id, { enabled: false }, { by: 'owner', reason: 'seed' });
  store.createEntry({ zone: 'A', title: '每轮规矩', body: '白上吹雪' }, { by: 'owner', reason: 'seed' });
  const todo = store.addTodo('修一下导航');
  const daily = store.addDailyItem('2026-12-20', { text: '和 owner 聊了经验连续性', moment: '那一刻心里一动' });
  const person = store.upsertPerson({ name: '白上吹雪', aliases: ['吹雪', 'Fubuki'], body: '虚拟主播' }, { by: 'owner', reason: 'seed' });
  const diary = store.addDiaryItem('2026-12-22', { text: '今天天气不错' });
  const wish = store.addWish('想去海边', { to: '群' });

  await test('R1. collectRecallItems：D 区启用条目 + 交接待做/每日 + 人物(名字+别名) + 日记 + 想说；不 nondisabled 不进', () => {
    const items = collectRecallItems(store);
    const ids = items.map((x) => x.id);
    assert.ok(ids.includes('D1'), 'D 区启用条目');
    assert.ok(ids.includes(todo.id), '待做');
    assert.ok(ids.includes(daily.id), '交接每日');
    assert.ok(ids.includes(person.id), '人物');
    assert.ok(ids.includes(diary.id), '日记');
    assert.ok(ids.includes(wish.id), '想说');
    assert.ok(!ids.includes(disabled.id), '停用的 D 条目不进');
    assert.ok(!items.some((x) => x.id === 'A1'), 'A 区不进联想');
    const p = items.find((x) => x.id === person.id);
    assert.ok(p.text.includes('白上吹雪') && p.text.includes('吹雪') && p.text.includes('Fubuki'));
    const w = items.find((x) => x.id === wish.id);
    assert.ok(w.text.includes('说给：群'));
    for (const item of items) {
      assert.equal(item.hash, sha8(item.text));
      assert.ok(item.label.length > 0);
    }
    const dItem = items.find((x) => x.id === daily.id);
    assert.ok(dItem.text.includes('那一刻') && dItem.text.includes('经验连续性'));
  });

  await test('R2. 思考取文：extractReasoningText / latestAssistantReasoning（不碰用户消息与正文）', () => {
    const ev = (seq, content) => ({ seq, type: 'assistant/message', data: { message: { role: 'assistant', content } } });
    assert.equal(extractReasoningText(ev(0, [{ type: 'reasoning', text: '想一下白上' }, { type: 'text', text: '回复正文' }])), '想一下白上');
    assert.equal(extractReasoningText(ev(0, [{ type: 'text', text: '只有正文' }])), '');
    assert.equal(extractReasoningText({ seq: 0, type: 'assistant/message', data: { message: { content: null } } }), '');
    assert.equal(extractReasoningText(null), '');
    const evs = [
      { seq: 0, type: 'user/message', data: { content: [{ type: 'text', text: '白上吹雪' }] } },
      ev(1, [{ type: 'reasoning', text: '旧念头' }]),
      ev(2, [{ type: 'text', text: '没思考的回复' }]),
      ev(3, [{ type: 'reasoning', text: '新念头' }, { type: 'tool-call', name: 'x' }]),
    ];
    assert.deepEqual(latestAssistantReasoning(evs), { seq: 3, text: '新念头' });
    assert.equal(latestAssistantReasoning([evs[0], evs[2]]), null, '用户消息和没思考的 assistant 都不算');
    assert.equal(latestAssistantReasoning(null), null);
  });

  await test('R3. 标记解析 / 摘要 / 余弦', () => {
    const text = `前文\n[联想 D12#ab12cd34] 标题\n[联想 2026-12-22-01#00112233] 另一条`;
    const marks = extractRecallMarkers(text);
    assert.deepEqual(marks, [
      { id: 'D12', hash: 'ab12cd34' },
      { id: '2026-12-22-01', hash: '00112233' },
    ]);
    assert.equal(makeRecallSnippet('短'), '短');
    const long = 'a'.repeat(60) + 'b'.repeat(60);
    const snip = makeRecallSnippet(long);
    assert.ok(snip.length <= 101);
    assert.ok(snip.includes('…'));
    assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0);
    assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);
  });

  await test('R4. collectSeenMarkers：只看 surface 里还在上下文的事件；没 surface 才退回全部', async () => {
    const events = [
      { seq: 0, data: { message: { content: [{ type: 'text', text: '旧 [联想 D9#aaaaaaaa] 已被折叠' }] } } },
      { seq: 1, data: { message: { content: [{ type: 'text', text: '现在 [联想 D12#ab12cd34] 还在' }] } } },
    ];
    const base = { seq: 2, readEvents: async (a, b) => events.slice(a, b) };
    const seenSurface = await collectSeenMarkers({ ...base, surface: { nodes: [1] } });
    assert.equal(seenSurface.size, 1);
    assert.ok(seenSurface.has('D12#ab12cd34'));
    assert.ok(!seenSurface.has('D9#aaaaaaaa'));
    const seenAll = await collectSeenMarkers({ ...base, surface: null });
    assert.equal(seenAll.size, 2);
    assert.equal((await collectSeenMarkers(null)).size, 0);

    // 真实 user/message 事件：{"type":"user/message","data":{id,role,content,source}}，没有 data.message 包裹
    const realShape = [
      { seq: 0, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '〔想起〕[联想 D22#b2d527dd] 某条' }], source: { kind: 'aux' } } },
      { seq: 1, type: 'user/message', data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '还在的 [联想 D96#3ea09fc6] 某条' }], source: { kind: 'aux' } } },
    ];
    const realBase = { seq: 2, readEvents: async (a, b) => realShape.slice(a, b) };
    const realSeen = await collectSeenMarkers({ ...realBase, surface: { nodes: [0, 1] } });
    assert.equal(realSeen.size, 2);
    assert.ok(realSeen.has('D22#b2d527dd'));
    assert.ok(realSeen.has('D96#3ea09fc6'));
    const realSurfaceOnly = await collectSeenMarkers({ ...realBase, surface: { nodes: [1] } });
    assert.deepEqual([...realSurfaceOnly], ['D96#3ea09fc6']);
  });

  await test('R5. pickRecallHits：阈值 / topK / 去重标记 / maxChars 预算', () => {
    const items = [
      { id: 'x1', kind: 'entry', label: '一', text: 'a', hash: 'aaaaaaaa' },
      { id: 'x2', kind: 'entry', label: '二', text: 'b', hash: 'bbbbbbbb' },
      { id: 'x3', kind: 'entry', label: '三', text: 'c', hash: 'cccccccc' },
    ];
    const indexItems = {
      x1: { hash: 'aaaaaaaa', vec: [1, 0] },
      x2: { hash: 'bbbbbbbb', vec: [0.8, 0.6] },
      x3: { hash: 'cccccccc', vec: [0, 1] },
    };
    const hits = pickRecallHits({ items, indexItems, queryVector: [1, 0], threshold: 0.6, topK: 2, maxChars: 600, seen: new Set() });
    assert.deepEqual(hits.map((h) => h.id), ['x1', 'x2']);
    assert.ok(hits[0].score > hits[1].score);

    const seen = new Set(['x1#aaaaaaaa']);
    const afterSeen = pickRecallHits({ items, indexItems, queryVector: [1, 0], threshold: 0.6, topK: 2, maxChars: 600, seen });
    assert.deepEqual(afterSeen.map((h) => h.id), ['x2']);

    const none = pickRecallHits({ items, indexItems, queryVector: [1, 0.3], threshold: 0.99, topK: 2, maxChars: 600, seen: new Set() });
    assert.deepEqual(none, []);

    const both = pickRecallHits({ items, indexItems, queryVector: [1, 0], threshold: 0.6, topK: 2, maxChars: 60, seen: new Set() });
    assert.deepEqual(both.map((h) => h.id), ['x1', 'x2'], '抬头长说明已删，预算只算条目行');
    const tiny = pickRecallHits({ items, indexItems, queryVector: [1, 0], threshold: 0.6, topK: 2, maxChars: 40, seen: new Set() });
    assert.deepEqual(tiny.map((h) => h.id), ['x1'], '第二条塞不进 maxChars 就跳过');

  });

  await test('R6. refreshRecallIndex：首轮嵌入；第二轮不重嵌；内容变了才重嵌；删掉的条目掉出索引', async () => {
    const s = createStore(join(root, 'idx'));
    s.createEntry({ zone: 'D', title: '雪夜神社', body: '白上吹雪在神社唱歌' }, { by: 'owner', reason: 'seed' });
    const settings = { recallModel: 'test-model', recallUrl: 'http://127.0.0.1:11434', recallTimeoutMs: 1000 };
    const before = fetchCalls;
    const r1 = await refreshRecallIndex({ store: s, settings, fetchImpl: fakeFetch });
    assert.ok(r1.embedded >= 1);
    assert.equal(Object.keys(r1.index.items).length, r1.items.length);
    assert.ok(fetchCalls > before, '应该调用了嵌入');
    const file = recallIndexPath(s);
    assert.ok(file.endsWith(RECALL_INDEX_FILENAME));
    assert.ok(existsSync(file));
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(onDisk.model, 'test-model');
    assert.ok(Array.isArray(onDisk.items.D1.vec));

    const after1 = fetchCalls;
    const r2 = await refreshRecallIndex({ store: s, settings, fetchImpl: fakeFetch });
    assert.equal(r2.embedded, 0);
    assert.equal(fetchCalls, after1, '没变化不该再调 Ollama');

    s.updateEntry('D1', { body: '白上吹雪在神社唱了首歌' }, { by: 'owner', reason: 'seed' });
    const after2 = fetchCalls;
    const r3 = await refreshRecallIndex({ store: s, settings, fetchImpl: fakeFetch });
    assert.equal(r3.embedded, 1);
    assert.ok(fetchCalls > after2);
    assert.notEqual(r3.index.items.D1.hash, r1.index.items.D1.hash);

    // 删掉条目（D1 变成 disabled）→ 索引里也不再有它
    s.updateEntry('D1', { enabled: false }, { by: 'owner', reason: 'seed' });
    const r4 = await refreshRecallIndex({ store: s, settings, fetchImpl: fakeFetch });
    assert.equal(Object.keys(r4.index.items).length, 0);
  });

  await test('R7. planInjection：拿最新一段思考去查 → 命中追加〔想起〕/标记的 aux 消息；同一段不重查；同 turn 最多一次；标记去重', async () => {
    const s = createStore(join(root, 'plan'));
    s.createEntry({ zone: 'D', title: '雪夜神社', body: '白上吹雪的雪夜神社' }, { by: 'owner', reason: 'seed' });
    const settings = {
      modules: { 'core-recall': true },
      recallModel: 'test-model',
      recallUrl: 'http://127.0.0.1:11434',
      recallThreshold: 0.9,
      recallTopK: 1,
      recallMaxChars: 600,
      recallTimeoutMs: 1000,
    };
    const diag = [];
    const recall = createCoreRecall({ getStore: () => s, getSettings: () => settings, diag: (m) => diag.push(m), fetchImpl: fakeFetch });
    const events = [];
    const pushThought = (text) => events.push({ seq: events.length, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text }] } } });
    pushThought('我在想白上吹雪的雪夜神社——她是谁呢，这个人物好像在哪里听过，先回顾一下那段旧事。');
    const session = { header: { id: 'r7' }, seq: events.length, surface: null, readEvents: async (a, b) => events.slice(a, b) };
    const msg = await recall.planInjection({ agent: { session }, turn: 1, step: 2 });
    assert.ok(msg, '应该有命中');
    assert.equal(msg.role, 'user');
    assert.equal(msg.source.kind, 'aux');
    assert.equal(msg.source.sections[0].name, 'aux-recall');
    const text = msg.content[0].text;
    assert.ok(text.startsWith('〔想起〕'), '每条以〔想起〕开头');
    assert.ok(!text.includes('不一定相关') && !text.includes('不想提就放下'), '长说明在固定提醒里，条目不重复');
    assert.ok(text.includes('[联想 D1#'));
    assert.equal(typeof msg.id, 'string');
    assert.ok(msg.id.length > 0);
    assert.ok(diag.some((m) => m.includes('source=thinking')), '日志要标出是按思考查的');

    // 同一段思考不重查（没有新的 assistant 消息）
    assert.equal(await recall.planInjection({ agent: { session }, turn: 1, step: 3 }), null, '同一段思考不反复查');
    // 新思考来了，但同一个 turn → 一个 turn 最多注一次
    pushThought('又想到白上吹雪的雪夜神社了，那晚的事情我还没想明白，趁现在再好好想一遍，把细节都想起来。');
    session.seq = events.length;
    assert.equal(await recall.planInjection({ agent: { session }, turn: 1, step: 4 }), null, '同一个 turn 已注过一次，不再注');
    // 下一个 turn 的新思考 → 再次命中
    pushThought('白上吹雪今晚还在神社吗？那首歌真好听，要是能再听一次就好了，想再想起来，想起那段时光。');
    session.seq = events.length;
    assert.ok(await recall.planInjection({ agent: { session }, turn: 2, step: 1 }), '下一个 turn 的新思考照常能命中');

    // 去重：同一上下文里已有这条标记（user/message 的真实形状：data.content）
    const dedupeEvents = [
      { seq: 0, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '又想到白上吹雪的雪夜神社，那段日子真叫人惦记，想再听一次那首歌，也想再听听她说的话。' }] } } },
      { seq: 1, type: 'user/message', data: { id: 'm1', role: 'user', content: [{ type: 'text', text }], source: msg.source } },
    ];
    const dedupeSession = { header: { id: 'r7-dedupe' }, seq: 2, surface: { nodes: [0, 1] }, readEvents: async (a, b) => dedupeEvents.slice(a, b) };
    const recallDedupe = createCoreRecall({ getStore: () => s, getSettings: () => settings, fetchImpl: fakeFetch });
    assert.equal(await recallDedupe.planInjection({ agent: { session: dedupeSession }, turn: 1 }), null, '上下文里已有标记 → 不再注');
  });

  await test('R8. planInjection：交接每日递过一次后同上下文不再递（标记去重）；不写 recalledAt', async () => {
    const s = createStore(join(root, 'mark'));
    const daily = s.addDailyItem('2026-12-20', { text: '和 owner 聊了经验连续性' });
    const settings = {
      modules: { 'core-recall': true },
      recallModel: 'test-model',
      recallUrl: 'http://127.0.0.1:11434',
      recallThreshold: 0.9,
      recallTopK: 1,
      recallMaxChars: 600,
      recallTimeoutMs: 1000,
    };
    const day1 = new Date(2026, 11, 22, 12, 0, 0);
    const day2 = new Date(2026, 11, 23, 9, 0, 0);
    const recall = createCoreRecall({ getStore: () => s, getSettings: () => settings, fetchImpl: fakeFetch, now: () => day1 });
    const mkSession = (id) => {
      const events = [{ seq: 0, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '突然想起和 owner 聊过经验连续性——那阵子说的话还挺多，值得再翻出来看看。' }] } } }];
      return { header: { id }, seq: 1, surface: null, readEvents: async (a, b) => events.slice(a, b) };
    };
    const msg = await recall.planInjection({ agent: { session: mkSession('r8') }, turn: 1 });
    assert.ok(msg);
    assert.ok(msg.content[0].text.includes(`[联想 ${daily.id}#`));
    const after = s.listDaily('2026-12-20').find((x) => x.id === daily.id);
    assert.equal(after.recalledAt, undefined, '不再往每日条目上写 recalledAt');

    // 同一上下文里已有这条标记 → 不再递
    const events2 = [
      { seq: 0, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '又想起和 owner 聊过经验连续性——那阵子说的话还挺多，值得再翻出来看看呀。' }] } } },
      { seq: 1, type: 'user/message', data: { id: 'm1', role: 'user', content: [{ type: 'text', text: msg.content[0].text }], source: msg.source } },
    ];
    const session2 = { header: { id: 'r8-dedupe' }, seq: 2, surface: { nodes: [0, 1] }, readEvents: async (a, b) => events2.slice(a, b) };
    const again = await recall.planInjection({ agent: { session: session2 }, turn: 1 });
    assert.equal(again, null, '同一上下文里递过的每日靠标记去重');

    // 新上下文（没有标记）→ 当天照样还能递：没有按日期/recalledAt 的豁免了
    const fresh = createCoreRecall({ getStore: () => s, getSettings: () => settings, fetchImpl: fakeFetch, now: () => day1 });
    const nextMsg = await fresh.planInjection({ agent: { session: mkSession('r8-fresh') }, turn: 1 });
    assert.ok(nextMsg, '去掉 recalledAt 后，新上下文里同一条每日仍可再递');
    assert.ok(nextMsg.content[0].text.includes(`[联想 ${daily.id}#`));
  });

  await test('R9. 默认关：recallEnabled=false 时 planInjection 直接 null；Ollama 挂了会抛错（由 wiring 兜）', async () => {
    const s = createStore(join(root, 'off'));
    s.createEntry({ zone: 'D', title: '雪夜神社', body: '白上吹雪的雪夜神社' }, { by: 'owner', reason: 'seed' });
    let calls = 0;
    const countingFetch = async (...args) => { calls += 1; return fakeFetch(...args); };
    const off = createCoreRecall({ getStore: () => s, getSettings: () => ({ modules: { 'core-recall': false } }), fetchImpl: countingFetch });
    const r = await off.planInjection({ agent: { session: null }, turn: 1 });
    assert.equal(r, null);
    assert.equal(calls, 0, '关着时连 Ollama 都不碰');

    const badFetch = async () => { throw new Error('fetch ECONNREFUSED'); };
    const on = createCoreRecall({
      getStore: () => s,
      getSettings: () => ({ modules: { 'core-recall': true }, recallModel: 'm', recallUrl: 'http://127.0.0.1:1', recallThreshold: 0.9, recallTopK: 1, recallMaxChars: 600, recallTimeoutMs: 500 }),
      fetchImpl: badFetch,
    });
    const badEvents = [{ seq: 0, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '我忽然想起白上吹雪在雪夜神社上唱的那首歌，心里头有点想念那个声音，再多想一会儿。' }] } } }];
    const badSession = { header: { id: 'r9-bad' }, seq: 1, surface: null, readEvents: async (a, b) => badEvents.slice(a, b) };
    await assert.rejects(
      () => on.planInjection({ agent: { session: badSession }, turn: 1 }),
      /ECONNREFUSED/,
    );
  });

  await test('R10. buildRecallText：每条以〔想起〕开头，带 [联想 id#hash] 标记与摘要；没有抬头长说明', () => {
    const text = buildRecallText([
      { id: 'D1', hash: 'aaaaaaaa', label: '雪夜神社', snippet: '摘要一' },
      { id: 'W1', hash: 'bbbbbbbb', label: '想说 · W1', snippet: '摘要二' },
    ]);
    assert.ok(text.startsWith('〔想起〕[联想 D1#aaaaaaaa] 雪夜神社'));
    assert.ok(text.includes('摘要一'));
    assert.ok(text.includes('〔想起〕[联想 W1#bbbbbbbb]'));
    assert.ok(!text.includes('【联想】') && !text.includes('不一定相关'));
    assert.deepEqual(extractRecallMarkers(text), [
      { id: 'D1', hash: 'aaaaaaaa' },
      { id: 'W1', hash: 'bbbbbbbb' },
    ], '前缀不影响去重标记解析');
  });

  await test('R11. 来源开关：默认全开；关掉哪一路就不收哪一路（D / 交接 / 人物 / 日记）；planInjection 也过滤', async () => {
    const s = createStore(join(root, 'src'));
    s.createEntry({ zone: 'D', title: '雪夜神社', body: '白上吹雪 神社' }, { by: 'owner', reason: 'seed' });
    s.addTodo('修一下导航');
    s.addDailyItem('2026-12-20', { text: '白上吹雪 唱歌' });
    s.upsertPerson({ name: '白上吹雪', body: '虚拟主播' }, { by: 'owner', reason: 'seed' });
    s.addDiaryItem('2026-12-22', { text: '白上吹雪 天气' });
    s.addWish('白上吹雪 想说');
    const kinds = (opts) => new Set(collectRecallItems(s, opts).map((x) => x.kind));
    assert.deepEqual([...kinds()].sort(), ['daily', 'diary', 'entry', 'person', 'todo', 'wish'], '缺省全开');
    assert.deepEqual([...kinds({ sources: { d: true, handover: false, people: false, diary: false } })].sort(), ['entry']);
    assert.deepEqual([...kinds({ sources: { d: false, handover: true, people: false, diary: false } })].sort(), ['daily', 'todo']);
    assert.deepEqual([...kinds({ sources: { d: false, handover: false, people: true, diary: false } })].sort(), ['person']);
    assert.deepEqual([...kinds({ sources: { d: false, handover: false, people: false, diary: true } })].sort(), ['diary', 'wish']);
    const settings = {
      modules: { 'core-recall': true },
      recallSources: { d: true, handover: false, people: false, diary: false },
      recallModel: 'test-model',
      recallUrl: 'http://127.0.0.1:11434',
      recallThreshold: 0.9,
      recallTopK: 5,
      recallMaxChars: 600,
      recallTimeoutMs: 1000,
    };
    const recall = createCoreRecall({ getStore: () => s, getSettings: () => settings, fetchImpl: fakeFetch });
    const srcEvents = [{ seq: 0, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '想起白上吹雪在雪夜神社唱歌的样子，那一幕我好像还记得清清楚楚，真想再看一眼那场景。' }] } } }];
    const srcSession = { header: { id: 'r11' }, seq: 1, surface: null, readEvents: async (a, b) => srcEvents.slice(a, b) };
    const msg = await recall.planInjection({ agent: { session: srcSession }, turn: 1 });
    assert.ok(msg);
    assert.ok(msg.content[0].text.includes('[联想 D1#'));
    assert.ok(!msg.content[0].text.includes('J2026'), '只勾 D 区时日记不该出现');
    assert.ok(!msg.content[0].text.includes('p-'), '只勾 D 区时人物不该出现');
  });

  await test('R13. 按问题联想：拿真用户消息去查 → 命中；aux/core 注入不当查询；同 turn 同句只查一次', async () => {
    const s = createStore(join(root, 'question'));
    s.createEntry({ zone: 'D', title: '雪夜神社', body: '白上吹雪的雪夜神社' }, { by: 'owner', reason: 'seed' });
    const settings = {
      modules: { 'core-recall': true },
      recallQuestionEnabled: true,
      recallThinkingEnabled: false,
      recallModel: 'm',
      recallUrl: 'http://127.0.0.1:11434',
      recallQuestionThreshold: 0.9,
      recallTopK: 1,
      recallMaxChars: 600,
      recallTimeoutMs: 500,
    };
    let calls = 0;
    const countingFetch = async (...args) => { calls += 1; return fakeFetch(...args); };
    const diag = [];
    const recall = createCoreRecall({ getStore: () => s, getSettings: () => settings, diag: (m) => diag.push(m), fetchImpl: countingFetch });

    const qmsg = [{ role: 'user', content: [{ type: 'text', text: '白上吹雪是谁？她在雪夜神社唱过什么歌吗？' }] }];
    assert.equal(extractUserText(qmsg), '白上吹雪是谁？她在雪夜神社唱过什么歌吗？', '真用户消息能取到');
    assert.equal(
      extractUserText([{ role: 'user', source: { kind: 'aux' }, content: [{ type: 'text', text: '白上吹雪' }] }]),
      '',
      'aux / core 注入的 user 消息不算用户消息',
    );

    const session = { header: { id: 'r13-q' }, seq: 0, surface: null, readEvents: async () => [] };
    const msg = await recall.planInjection({ agent: { session }, messages: qmsg, turn: 1 });
    assert.ok(msg, '按问题应该命中');
    assert.ok(msg.content[0].text.includes('[联想 D1#'));
    assert.ok(diag.some((m) => m.includes('source=question')), '日志标出按问题查的');

    const before = calls;
    assert.equal(await recall.planInjection({ agent: { session }, messages: qmsg, turn: 1 }), null, '同一个 turn 已经注过 → 不再查');
    assert.equal(calls, before, '不再调 Ollama');

    // 只有 aux / core 注入的消息 → 没有查询、不碰 Ollama
    const beforeInjected = calls;
    assert.equal(
      await recall.planInjection({
        agent: { session: { header: { id: 'r13-aux' }, seq: 0, surface: null, readEvents: async () => [] } },
        messages: [{ role: 'user', source: { kind: 'aux' }, content: [{ type: 'text', text: '白上吹雪' }] }],
        turn: 1,
      }),
      null,
    );
    assert.equal(calls, beforeInjected, 'aux / core 注入不当查询，不调 Ollama');

    // 关了按问题 → 用户消息再像也不查
    const off = createCoreRecall({
      getStore: () => s,
      getSettings: () => ({ ...settings, recallQuestionEnabled: false }),
      fetchImpl: countingFetch,
    });
    const beforeOff = calls;
    assert.equal(
      await off.planInjection({
        agent: { session: { header: { id: 'r13-off' }, seq: 0, surface: null, readEvents: async () => [] } },
        messages: qmsg,
        turn: 1,
      }),
      null,
    );
    assert.equal(calls, beforeOff, '按问题关了就不再查');
  });

  await test('R16. 心跳提示不当用户问题：按 source.rpcId 前缀跳过；真用户提到心跳照查', async () => {
    const s = createStore(join(root, 'heartbeat-skip'));
    s.createEntry({ zone: 'D', title: '雪夜神社', body: '白上吹雪的雪夜神社' }, { by: 'owner', reason: 'seed' });
    const settings = {
      modules: { 'core-recall': true },
      recallQuestionEnabled: true,
      recallThinkingEnabled: false,
      recallModel: 'm',
      recallUrl: 'http://127.0.0.1:11434',
      recallQuestionThreshold: 0.9,
      recallTopK: 1,
      recallMaxChars: 600,
      recallTimeoutMs: 500,
    };
    let calls = 0;
    const countingFetch = async (...args) => { calls += 1; return fakeFetch(...args); };
    const recall = createCoreRecall({ getStore: () => s, getSettings: () => settings, fetchImpl: countingFetch });

    const hb = [{ role: 'user', source: { kind: 'user', rpcId: 'idle-heartbeat-1766000000000-1-abcd1234' }, content: [{ type: 'text', text: '【心跳】这是你自己醒来的一跳。白上吹雪' }] }];
    assert.equal(extractUserText(hb), '', '心跳提示（source.kind=user）不算用户消息');
    const before = calls;
    assert.equal(
      await recall.planInjection({ agent: { session: { header: { id: 'r16-hb' }, seq: 0, surface: null, readEvents: async () => [] } }, messages: hb, turn: 1 }),
      null,
    );
    assert.equal(calls, before, '心跳不调 Ollama');

    // 提示词改了照样按 rpcId 跳过（认身份不看文字）
    const hbChanged = [{ ...hb[0], content: [{ type: 'text', text: '白上吹雪' }] }];
    assert.equal(extractUserText(hbChanged), '', '提示词换了、rpcId 还是心跳前缀 → 仍跳过');

    // 真用户提到「心跳」照常查
    const real = [{ role: 'user', source: { kind: 'user', rpcId: 'qq-123' }, content: [{ type: 'text', text: '心跳老跳，聊聊白上吹雪' }] }];
    assert.ok(extractUserText(real).includes('白上吹雪'), '真用户提到心跳照收');
    const hit = await recall.planInjection({ agent: { session: { header: { id: 'r16-real' }, seq: 0, surface: null, readEvents: async () => [] } }, messages: real, turn: 1 });
    assert.ok(hit, '真用户消息仍触发按问题联想');
  });

  await test('R14. 双路合并：按问题 + 按思考各过自己的阈值，命中合并成一条；两个开关各自生效', async () => {
    const s = createStore(join(root, 'dual'));
    s.createEntry({ zone: 'D', title: '雪夜神社', body: '白上吹雪的雪夜神社' }, { by: 'owner', reason: 'seed' });
    const weather = s.addDailyItem('2026-12-21', { text: '今天天气不错' });
    const base = {
      modules: { 'core-recall': true },
      recallModel: 'm',
      recallUrl: 'http://127.0.0.1:11434',
      recallTopK: 2,
      recallMaxChars: 600,
      recallTimeoutMs: 500,
      recallQuestionEnabled: true,
      recallThinkingEnabled: true,
      recallQuestionThreshold: 0.9,
      recallThinkingThreshold: 0.9,
    };
    const events = [
      {
        seq: 0,
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '今天的天气可真不错，我想起昨天也说过天气好，心情跟着松下来了，真舒服，想再多待一会儿。' }] } },
      },
    ];
    const mkSession = (id) => ({ header: { id }, seq: events.length, surface: null, readEvents: async (a, b) => events.slice(a, b) });
    const q = [{ role: 'user', content: [{ type: 'text', text: '白上吹雪的那首歌，你还记得吗？' }] }];
    const diag = [];
    const recall = createCoreRecall({ getStore: () => s, getSettings: () => base, diag: (m) => diag.push(m), fetchImpl: fakeFetch });
    const msg = await recall.planInjection({ agent: { session: mkSession('dual-1') }, messages: q, turn: 1 });
    assert.ok(msg);
    const text = msg.content[0].text;
    assert.ok(text.includes('[联想 D1#'), '按问题命中 D 条目');
    assert.ok(text.includes(`[联想 ${weather.id}#`), '按思考命中天气日记');
    assert.ok(
      diag.some((m) => m.includes('source=') && m.includes('question') && m.includes('thinking')),
      '日志标出两路都中',
    );

    // 阈值是分开的：问题这句（默认向量，相似度约 0.58）过不了自己的 0.95，但思考 1.0 能过 0.9
    const strictQ = createCoreRecall({
      getStore: () => s,
      getSettings: () => ({ ...base, recallQuestionThreshold: 0.95 }),
      fetchImpl: fakeFetch,
    });
    const msg2 = await strictQ.planInjection({
      agent: { session: mkSession('dual-2') },
      messages: [{ role: 'user', content: [{ type: 'text', text: '今天开心吗？' }] }],
      turn: 1,
    });
    assert.ok(msg2);
    assert.ok(msg2.content[0].text.includes(`[联想 ${weather.id}#`), '思考过了自己的阈值');
    assert.ok(!msg2.content[0].text.includes('[联想 D1#'), '问题没过自己的阈值，不注 D 条目');

    // 两个开关各自生效
    const noThinking = createCoreRecall({
      getStore: () => s,
      getSettings: () => ({ ...base, recallThinkingEnabled: false }),
      fetchImpl: fakeFetch,
    });
    const msg3 = await noThinking.planInjection({
      agent: { session: mkSession('dual-3') },
      messages: [{ role: 'user', content: [{ type: 'text', text: '白上吹雪的那首歌，你还记得吗？' }] }],
      turn: 1,
    });
    assert.ok(msg3 && msg3.content[0].text.includes('[联想 D1#'), '只开按问题也能命中');
    assert.ok(!msg3.content[0].text.includes(`[联想 ${weather.id}#`), '思考关了就不走那一路');
  });

  await test('R15. 同一 turn 同一句问没中也只查一次；思考太短不查、不碰 Ollama', async () => {
    const s = createStore(join(root, 'once'));
    s.createEntry({ zone: 'D', title: '雪夜神社', body: '白上吹雪的雪夜神社' }, { by: 'owner', reason: 'seed' });
    let calls = 0;
    const countingFetch = async (...args) => { calls += 1; return fakeFetch(...args); };
    const base = {
      modules: { 'core-recall': true },
      recallModel: 'm',
      recallUrl: 'http://127.0.0.1:11434',
      recallQuestionThreshold: 0.9,
      recallTopK: 1,
      recallMaxChars: 600,
      recallTimeoutMs: 500,
    };
    const qonly = createCoreRecall({
      getStore: () => s,
      getSettings: () => ({ ...base, recallQuestionEnabled: true, recallThinkingEnabled: false }),
      fetchImpl: countingFetch,
    });
    const session = { header: { id: 'r15-q' }, seq: 0, surface: null, readEvents: async () => [] };
    const msgs = [{ role: 'user', content: [{ type: 'text', text: '今天中午吃什么好呢？' }] }];
    assert.equal(await qonly.planInjection({ agent: { session }, messages: msgs, turn: 1 }), null, '不够像 → 不注');
    const afterFirst = calls;
    assert.equal(await qonly.planInjection({ agent: { session }, messages: msgs, turn: 1 }), null);
    assert.equal(calls, afterFirst, '同一个 turn 的同一句话即使没命中也不重查');

    // 思考太短不查、不碰 Ollama
    let thinkCalls = 0;
    const thinkCounting = async (...args) => { thinkCalls += 1; return fakeFetch(...args); };
    const shortEvents = [{ seq: 0, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '白上吹雪' }] } } }];
    const shortSession = { header: { id: 'r15-short' }, seq: 1, surface: null, readEvents: async (a, b) => shortEvents.slice(a, b) };
    const tonly = createCoreRecall({
      getStore: () => s,
      getSettings: () => ({ ...base, recallQuestionEnabled: false, recallThinkingEnabled: true, recallThinkingThreshold: 0.9 }),
      fetchImpl: thinkCounting,
    });
    assert.equal(await tonly.planInjection({ agent: { session: shortSession }, turn: 1 }), null);
    assert.equal(thinkCalls, 0, '太短的思考不查、不调 Ollama');
  });

  await test('R12. 去掉 recalledAt 豁免：旧数据里带 recalledAt 的每日照常是候选（去重只认上下文标记）', () => {
    const s = createStore(join(root, 'day'));
    const d1 = s.addDailyItem('2026-12-20', { text: '白上 昨天' });
    const d2 = s.addDailyItem('2026-12-21', { text: '白上 今天' });
    // 旧数据里还留着 recalledAt 字段（字段不删数据）——逻辑不再看它
    const file = join(root, 'day', 'handover', 'daily', '2026-12-21.jsonl');
    const row = JSON.parse(readFileSync(file, 'utf8').trim().split('\n')[0]);
    writeFileSync(file, JSON.stringify({ ...row, recalledAt: new Date(2026, 11, 22, 10).toISOString() }) + '\n', 'utf8');
    const ids = collectRecallItems(s).filter((x) => x.kind === 'daily').map((x) => x.id);
    assert.ok(ids.includes(d1.id), '昨天的每日照常纳入');
    assert.ok(ids.includes(d2.id), '带 recalledAt 的每日也照常纳入');
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
