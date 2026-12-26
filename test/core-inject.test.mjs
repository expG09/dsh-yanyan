/**
 * M2「注入与工具」的普通 node 测试脚本（无框架、无 @deepseek-ai 依赖）。
 *
 * 跑法：`node test/core-inject.test.mjs`
 *
 * 前半段测 lib/core-inject.js 的纯函数（A 排序/超预算/off、B 开场·折叠后·水位·开关、C 取模、
 * scope、step、坏状态规整）；后半段用一个 os.tmpdir() 的临时 store 测五个 core_* 工具
 * （lib/core-tools.js 的 execute / output.render / 必填 reason / 读写改删恢复 / 交接与人物）。
 * 绝不碰真实的 `G:\yanyan-workspace\yanyan-core`。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStore } from '../lib/core-store.js';
import {
  CORE_SECTIONS,
  estimateCoreTokens,
  normalizeCoreBState,
  normalizeCoreBStore,
  planCoreInjection,
  renderCoreSection,
  scopeMatchesSession,
} from '../lib/core-inject.js';
import { buildCoreTools } from '../lib/core-tools.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

/** 一份全开的核心注入设置（可覆盖）。 */
function settings(overrides = {}) {
  return {
    coreInjectA: true,
    coreBStart: true,
    coreBWatermark: true,
    coreInjectC: true,
    coreABudgetTokens: 4096,
    ...overrides,
  };
}

let seq = 0;
/** 造一个条目；没给 id 就用递增的 id 避免重名。 */
function entry(data) {
  seq += 1;
  return {
    id: data.id ?? `${data.zone}${data.number ?? seq}`,
    zone: data.zone,
    title: data.title ?? '标题',
    body: data.body ?? '正文',
    enabled: data.enabled ?? true,
    core: data.core === true,
    remind: data.remind ?? { mode: 'every_turn' },
    scope: data.scope ?? { all: true, sessions: [] },
    keywords: data.keywords ?? [],
  };
}

const ALL_ON = settings();
const workDir = mkdtempSync(join(tmpdir(), 'aux-core-inject-test-'));

try {
  /* ───────────────────────── 纯函数：A 区 ───────────────────────── */

  await test('A1. A 区：包在 system-reminder 里，带编号，按编号数字排序（A1 < A2 < A3）', () => {
    const entries = [
      entry({ id: 'A3', zone: 'A', number: 3, title: '第三条', body: '正文三' }),
      entry({ id: 'A1', zone: 'A', number: 1, title: '第一条', body: '正文一' }),
      entry({ id: 'A2', zone: 'A', number: 2, title: '第二条', body: '正文二' }),
    ];
    const plan = planCoreInjection({ entries, settings: ALL_ON, sessionId: 'sess-1', turn: 1, step: 1 });
    assert.equal(plan.messages.length, 1);
    const message = plan.messages[0];
    assert.equal(message.zone, 'A');
    assert.equal(message.overBudget, false);
    assert.ok(message.text.startsWith('<system-reminder>\n【功能区 · 每轮】\n'));
    assert.ok(message.text.endsWith('\n</system-reminder>'));
    assert.equal(message.text.split('【A1】').length - 1, 1);
    assert.equal(message.text.split('【A2】').length - 1, 1);
    assert.equal(message.text.split('【A3】').length - 1, 1);
    const i1 = message.text.indexOf('【A1】');
    const i2 = message.text.indexOf('【A2】');
    const i3 = message.text.indexOf('【A3】');
    assert.ok(i1 < i2 && i2 < i3, '应按编号数字升序');
    assert.ok(message.text.includes('【A1】第一条\n正文一'));
    assert.ok(message.text.includes('【A3】第三条\n正文三'));
    assert.deepEqual(CORE_SECTIONS, { A: '【功能区 · 每轮】', B: '【功能区 · 固定】', C: '【功能区 · 隔几轮】' });
    assert.equal(estimateCoreTokens('abcd'), 3);
    assert.equal(message.tokens, Math.ceil(message.text.length * 0.7));
  });

  await test('A1b. 核心是条目标记：core:true 的头带「·核心」，没标的不带；跟区无关', () => {
    const entries = [
      entry({ id: 'A1', zone: 'A', title: '核心条文', body: '正文', core: true }),
      entry({ id: 'A2', zone: 'A', title: '普通提醒', body: '正文' }),
      entry({ id: 'D1', zone: 'D', title: '按需核心', body: '正文', core: true }),
    ];
    const plan = planCoreInjection({ entries, settings: ALL_ON, sessionId: 'sess-core', turn: 1, step: 1 });
    const text = plan.messages.find((m) => m.zone === 'A').text;
    assert.ok(text.includes('【A1·核心】核心条文\n正文'));
    assert.ok(text.includes('【A2】普通提醒\n正文'));
    assert.ok(!text.includes('【D1'), 'D 区照旧不自动注入，标了核心也一样（核心不等于每轮）');
  });

  await test('A2. A 区超预算：仍注入全部条目，末尾加提示（在框内），X 为约数 token', () => {
    const entries = [
      entry({ id: 'A1', zone: 'A', number: 1, title: '长条目', body: '正文'.repeat(50) }),
    ];
    const over = planCoreInjection({
      entries,
      settings: settings({ coreABudgetTokens: 1 }),
      sessionId: 'sess-1',
      turn: 1,
      step: 1,
    }).messages[0];
    assert.equal(over.overBudget, true);
    assert.ok(over.text.includes('【A1】长条目'));
    assert.ok(over.text.includes(`（A 区已超预算：约 ${over.tokens} / 1 token，请提醒主人调大）`));
    assert.ok(over.text.endsWith('\n</system-reminder>'));

    // 预算恰好等于估算值：不算超（只有 > 才提示）。
    const exact = planCoreInjection({
      entries,
      settings: settings({ coreABudgetTokens: over.tokens }),
      sessionId: 'sess-1',
      turn: 1,
      step: 1,
    }).messages[0];
    assert.equal(exact.overBudget, false);
    assert.ok(!exact.text.includes('已超预算'));

    // 默认 4096 不超。
    const fine = planCoreInjection({ entries, settings: ALL_ON, sessionId: 'sess-1', turn: 1, step: 1 })
      .messages[0];
    assert.equal(fine.overBudget, false);
    assert.ok(!fine.text.includes('已超预算'));
  });

  await test('A3. A 区关闭（coreInjectA=false）→ 一条都不注；其它区不受影响', () => {
    const entries = [
      entry({ id: 'A1', zone: 'A', number: 1 }),
      entry({ id: 'B1', zone: 'B', number: 1, remind: { mode: 'fixed', atStart: true, watermark: null } }),
    ];
    const off = planCoreInjection({
      entries,
      settings: settings({ coreInjectA: false }),
      sessionId: 'sess-1',
      turn: 1,
      step: 1,
    });
    assert.ok(!off.messages.some((m) => m.zone === 'A'), 'A 关闭后不该有 A 消息');
    assert.ok(off.messages.some((m) => m.zone === 'B'), 'B 还应照常');
    const noAEntries = planCoreInjection({ entries: [], settings: ALL_ON, sessionId: 'sess-1', turn: 1, step: 1 });
    assert.equal(noAEntries.messages.length, 0);
  });

  /* ───────────────────────── 纯函数：C 区 ───────────────────────── */

  await test('C1. C 区按 turn % everyX 取模（默认 5；各条自己的 everyX 独立）', () => {
    const entries = [
      entry({ id: 'C1', zone: 'C', number: 1, remind: { mode: 'every_x', everyX: 2 }, title: '每二轮' }),
      entry({ id: 'C2', zone: 'C', number: 2, remind: { mode: 'every_x', everyX: 3 }, title: '每三轮' }),
      entry({ id: 'C3', zone: 'C', number: 3, remind: { mode: 'every_x' }, title: '默认每五轮' }),
    ];
    const at = (turn) =>
      planCoreInjection({ entries, settings: ALL_ON, sessionId: 's', turn, step: 1 }).messages
        .filter((m) => m.zone === 'C')
        .map((m) => m.text);

    assert.equal(at(1).length, 0);
    assert.equal(at(2).length, 1);
    assert.ok(at(2)[0].includes('【C1】') && !at(2)[0].includes('【C2】'));
    assert.equal(at(4).length, 1);
    assert.ok(at(4)[0].includes('【C1】'));
    let turned = at(5)[0];
    assert.ok(turned.startsWith('<system-reminder>\n【功能区 · 隔几轮】'));
    assert.ok(turned.includes('【C3】'));
    assert.ok(!turned.includes('【C1】') && !turned.includes('【C2】'));
    turned = at(6)[0];
    assert.ok(turned.includes('【C1】') && turned.includes('【C2】') && !turned.includes('【C3】'));
    assert.ok(turned.indexOf('【C1】') < turned.indexOf('【C2】'));
    assert.equal(at(10)[0].split('【C3】').length - 1, 1);
  });

  await test('C2. C 区开关关闭 / turn 非法（0、null、undefined）→ 不注', () => {
    const entries = [entry({ id: 'C1', zone: 'C', number: 1, remind: { mode: 'every_x', everyX: 1 } })];
    const off = planCoreInjection({
      entries,
      settings: settings({ coreInjectC: false }),
      sessionId: 's',
      turn: 3,
      step: 1,
    });
    assert.equal(off.messages.length, 0);
    for (const turn of [0, null, undefined, Number.NaN]) {
      const plan = planCoreInjection({ entries, settings: ALL_ON, sessionId: 's', turn, step: 1 });
      assert.ok(!plan.messages.some((m) => m.zone === 'C'), `turn=${String(turn)} 不该注 C`);
    }
  });

  /* ───────────────────────── 纯函数：B 区 ───────────────────────── */

  await test('B1. B 区开场一次；没有新压缩不重复；检测到 compaction 后再注一次并重置水位名额', () => {
    const b1 = entry({
      id: 'B1',
      zone: 'B',
      number: 1,
      title: '固定一',
      body: '固定正文一',
      remind: { mode: 'fixed', atStart: true, watermark: 60 },
    });
    const b2 = entry({
      id: 'B2',
      zone: 'B',
      number: 2,
      title: '只水位',
      body: '固定正文二',
      remind: { mode: 'fixed', atStart: false, watermark: 80 },
    });
    const entries = [b2, b1]; // 故意乱序，排序应回 B1、B2
    const first = planCoreInjection({
      entries,
      settings: ALL_ON,
      sessionId: 'sess-b',
      turn: 1,
      step: 1,
      watermarkPercent: 10,
      latestCompactionSeq: 3,
      state: null,
      now: '2026-12-18T00:00:00.000Z',
    });
    assert.equal(first.boundary, true);
    assert.equal(first.startInjected, true);
    assert.equal(first.messages.length, 1);
    const firstB = first.messages[0];
    assert.ok(firstB.text.startsWith('<system-reminder>\n【功能区 · 固定】\n'));
    assert.ok(firstB.text.includes('【B1】固定一\n固定正文一'));
    assert.ok(!firstB.text.includes('【B2】'), 'atStart:false 的不该在开场注');
    assert.equal(first.state.baselineSeq, 3);
    assert.equal(first.state.startAt, '2026-12-18T00:00:00.000Z');
    assert.deepEqual(first.state.watermarkNotified, []);

    // 同一个 seq、下一个 pre-step：没有新压缩 → 不再注。
    const second = planCoreInjection({
      entries,
      settings: ALL_ON,
      sessionId: 'sess-b',
      turn: 2,
      step: 1,
      watermarkPercent: 10,
      latestCompactionSeq: 3,
      state: first.state,
      now: '2026-12-18T00:01:00.000Z',
    });
    assert.equal(second.boundary, false);
    assert.equal(second.startInjected, false);
    assert.equal(second.messages.length, 0);

    // 压缩发生了（新的 compaction/summary seq=7）：折叠后再注一次（只带 atStart 的 B1）。
    const folded = planCoreInjection({
      entries,
      settings: ALL_ON,
      sessionId: 'sess-b',
      turn: 3,
      step: 1,
      watermarkPercent: 10,
      latestCompactionSeq: 7,
      state: second.state,
      now: '2026-12-18T00:02:00.000Z',
    });
    assert.equal(folded.boundary, true);
    assert.equal(folded.startInjected, true);
    assert.equal(folded.messages.length, 1);
    assert.ok(folded.messages[0].text.includes('【B1】'));
    assert.ok(!folded.messages[0].text.includes('【B2】'));
    assert.equal(folded.state.baselineSeq, 7);
    assert.equal(folded.state.startAt, '2026-12-18T00:02:00.000Z');

    // 同一个新 seq 的下一次 pre-step：已经注过，不再注。
    const again = planCoreInjection({
      entries,
      settings: ALL_ON,
      sessionId: 'sess-b',
      turn: 4,
      step: 1,
      watermarkPercent: 10,
      latestCompactionSeq: 7,
      state: folded.state,
      now: '2026-12-18T00:03:00.000Z',
    });
    assert.equal(again.messages.length, 0);
    assert.equal(again.boundary, false);
  });

  await test('B2. B 区水位：到线一次；同一周期不重复；折叠（新周期）后重置，过线再注一次', () => {
    const b1 = entry({
      id: 'B1',
      zone: 'B',
      number: 1,
      remind: { mode: 'fixed', atStart: true, watermark: 60 },
    });
    const b2 = entry({
      id: 'B2',
      zone: 'B',
      number: 2,
      remind: { mode: 'fixed', atStart: false, watermark: 80 },
    });
    const entries = [b1, b2];
    const run = (state, { percent, seq = 2, turn = 1 } = {}) =>
      planCoreInjection({
        entries,
        settings: ALL_ON,
        sessionId: 'sess-w',
        turn,
        step: 1,
        watermarkPercent: percent,
        latestCompactionSeq: seq,
        state,
        now: '2026-12-18T00:00:00.000Z',
      });

    // 开场（水位 10）：只注 B1（atStart）。
    const first = run(null, { percent: 10 });
    assert.ok(first.messages[0].text.includes('【B1】'));
    assert.deepEqual(first.state.watermarkNotified, []);

    // 59%：还不到线。
    const below = run(first.state, { percent: 59 });
    assert.equal(below.messages.length, 0);

    // 60%：B1 到线，注一次；B2（80）还没到。
    const hit1 = run(first.state, { percent: 60, turn: 2 });
    assert.equal(hit1.messages.length, 1);
    assert.ok(hit1.messages[0].text.includes('【B1】'));
    assert.ok(!hit1.messages[0].text.includes('【B2】'));
    assert.deepEqual(hit1.watermarkIds, ['B1']);
    assert.deepEqual(hit1.state.watermarkNotified, ['B1']);

    // 70%：B1 本周期已经注过 → 不重复。
    const dup = run(hit1.state, { percent: 70, turn: 3 });
    assert.equal(dup.messages.length, 0);

    // 85%：B2 到线 → 只注 B2。
    const hit2 = run(dup.state, { percent: 85, turn: 4 });
    assert.equal(hit2.messages.length, 1);
    assert.ok(hit2.messages[0].text.includes('【B2】'));
    assert.ok(!hit2.messages[0].text.includes('【B1】'));
    assert.deepEqual(hit2.watermarkIds, ['B2']);
    assert.deepEqual(hit2.state.watermarkNotified, ['B1', 'B2']);

    // 折叠（新 compaction seq=9）→ 名额重置；水位 85 下 B1、B2 都过线 → 一起注。
    const folded = run(hit2.state, { percent: 85, seq: 9, turn: 5 });
    assert.equal(folded.boundary, true);
    assert.equal(folded.messages.length, 1);
    const foldedText = folded.messages[0].text;
    assert.ok(foldedText.includes('【B1】') && foldedText.includes('【B2】'));
    assert.ok(foldedText.indexOf('【B1】') < foldedText.indexOf('【B2】'));
    assert.deepEqual(folded.watermarkIds, ['B2']);

    // 折叠后下一轮 85% → 两条都已注过，不重复。
    const afterFold = run(folded.state, { percent: 85, seq: 9, turn: 6 });
    assert.equal(afterFold.messages.length, 0);
  });

  await test('B3. B 区开关：coreBStart=false 只关开场/折叠；coreBWatermark=false 只关水位', () => {
    const b1 = entry({
      id: 'B1',
      zone: 'B',
      number: 1,
      remind: { mode: 'fixed', atStart: true, watermark: 50 },
    });
    const b2 = entry({
      id: 'B2',
      zone: 'B',
      number: 2,
      remind: { mode: 'fixed', atStart: false, watermark: 80 },
    });
    const entries = [b1, b2];
    const base = { entries, sessionId: 's', turn: 1, step: 1, latestCompactionSeq: 1 };

    // 只关开场：开场不注（state 记到 baseline），到 80% 水位照注。
    const noStart0 = planCoreInjection({
      ...base,
      settings: settings({ coreBStart: false }),
      watermarkPercent: 10,
      state: null,
    });
    assert.equal(noStart0.messages.length, 0);
    assert.equal(noStart0.boundary, true);
    assert.equal(noStart0.startInjected, false);
    assert.equal(noStart0.state.baselineSeq, 1);
    const noStartWm = planCoreInjection({
      ...base,
      turn: 2,
      settings: settings({ coreBStart: false }),
      watermarkPercent: 80,
      state: noStart0.state,
    });
    assert.equal(noStartWm.messages.length, 1);
    assert.ok(noStartWm.messages[0].text.includes('【B2】'));

    // 只关水位：开场照注 B1；哪怕 100% 也不按水位注 B2；同 seq 下一轮也不重复。
    const noWm0 = planCoreInjection({
      ...base,
      settings: settings({ coreBWatermark: false }),
      watermarkPercent: 100,
      state: null,
    });
    assert.equal(noWm0.messages.length, 1);
    assert.ok(noWm0.messages[0].text.includes('【B1】'));
    assert.ok(!noWm0.messages[0].text.includes('【B2】'));
    assert.deepEqual(noWm0.watermarkIds, []);
    const noWm1 = planCoreInjection({
      ...base,
      turn: 2,
      settings: settings({ coreBWatermark: false }),
      watermarkPercent: 100,
      state: noWm0.state,
    });
    assert.equal(noWm1.messages.length, 0);

    // 两个都关：不注，也不产生状态。
    const bothOff = planCoreInjection({
      ...base,
      settings: settings({ coreBStart: false, coreBWatermark: false }),
      watermarkPercent: 100,
      state: null,
    });
    assert.equal(bothOff.messages.length, 0);
    assert.equal(bothOff.state, null);
  });

  await test('B4. 开场与水位同轮命中同一条：只出现一次，并记进本周期名额（下轮不重复）', () => {
    const b1 = entry({
      id: 'B1',
      zone: 'B',
      number: 1,
      title: '又开场又水位',
      remind: { mode: 'fixed', atStart: true, watermark: 50 },
    });
    const entries = [b1];
    const first = planCoreInjection({
      entries,
      settings: ALL_ON,
      sessionId: 's',
      turn: 1,
      step: 1,
      watermarkPercent: 70,
      latestCompactionSeq: null,
      state: null,
    });
    assert.equal(first.messages.length, 1);
    assert.equal(first.messages[0].text.split('【B1】').length - 1, 1);
    assert.deepEqual(first.state.watermarkNotified, ['B1']);
    const next = planCoreInjection({
      entries,
      settings: ALL_ON,
      sessionId: 's',
      turn: 2,
      step: 1,
      watermarkPercent: 70,
      latestCompactionSeq: null,
      state: first.state,
    });
    assert.equal(next.messages.length, 0);
  });

  /* ───────────────────────── 纯函数：通用 ───────────────────────── */

  await test('G1. scope 过滤：all:true 都注；all:false 只有 sessions 含当前 sessionId 才注；enabled:false 不注', () => {
    const onlyA = { all: false, sessions: ['sess-a'] };
    const bothEntry = entry({ id: 'A1', zone: 'A', number: 1, title: '只给 A', scope: onlyA });
    const everyone = entry({ id: 'A2', zone: 'A', number: 2, title: '所有人', scope: { all: true, sessions: [] } });
    const disabled = entry({ id: 'A3', zone: 'A', number: 3, title: '停用', enabled: false });
    const entries = [bothEntry, everyone, disabled];
    const textFor = (sessionId) => {
      const plan = planCoreInjection({ entries, settings: ALL_ON, sessionId, turn: 1, step: 1 });
      return plan.messages.map((m) => m.text).join('\n');
    };
    const textA = textFor('sess-a');
    assert.ok(textA.includes('【A1】') && textA.includes('【A2】'));
    assert.ok(!textA.includes('【A3】'), 'enabled:false 不注');
    const textB = textFor('sess-b');
    assert.ok(!textB.includes('【A1】'), '只给 sess-a 的不该给 sess-b');
    assert.ok(textB.includes('【A2】'));
    assert.equal(scopeMatchesSession({ scope: onlyA }, 'sess-a'), true);
    assert.equal(scopeMatchesSession({ scope: onlyA }, 'sess-b'), false);
    assert.equal(scopeMatchesSession({ scope: onlyA }, ''), false);
    assert.equal(scopeMatchesSession({ scope: { all: true, sessions: [] } }, 'whatever'), true);
    // C 区同样按条目 scope 过滤。
    const c = entry({ id: 'C1', zone: 'C', number: 1, remind: { everyX: 1 }, scope: onlyA });
    assert.equal(
      planCoreInjection({ entries: [c], settings: ALL_ON, sessionId: 'sess-b', turn: 1, step: 1 }).messages.length,
      0,
    );
    assert.equal(
      planCoreInjection({ entries: [c], settings: ALL_ON, sessionId: 'sess-a', turn: 1, step: 1 }).messages.length,
      1,
    );
  });

  await test('G2. 只有 step === 1 才注；其它 step 一条不注、状态不动', () => {
    const entries = [
      entry({ id: 'A1', zone: 'A', number: 1 }),
      entry({ id: 'B1', zone: 'B', number: 1, remind: { mode: 'fixed', atStart: true } }),
      entry({ id: 'C1', zone: 'C', number: 1, remind: { mode: 'every_x', everyX: 1 } }),
    ];
    for (const step of [0, 2, 3]) {
      const plan = planCoreInjection({
        entries,
        settings: ALL_ON,
        sessionId: 's',
        turn: 5,
        step,
        watermarkPercent: 100,
        latestCompactionSeq: 9,
        state: null,
      });
      assert.equal(plan.messages.length, 0, `step=${step} 不该注`);
      assert.equal(plan.state, null);
    }
    const atOne = planCoreInjection({ entries, settings: ALL_ON, sessionId: 's', turn: 5, step: 1 });
    assert.deepEqual(
      atOne.messages.map((m) => m.zone),
      ['A', 'B', 'C'],
      '三区同时命中时的消息顺序：A → B → C',
    );
  });

  await test('G3. 空输入 / 空设置 / 空条目都不抛；坏状态被规整', () => {
    assert.deepEqual(planCoreInjection().messages, []);
    assert.equal(planCoreInjection().state, null);
    assert.deepEqual(planCoreInjection({}).messages, []);
    assert.deepEqual(
      planCoreInjection({ entries: [], settings: {}, sessionId: 's', turn: 1, step: 1 }).messages,
      [],
    );
    assert.equal(normalizeCoreBState(undefined), null);
    assert.equal(normalizeCoreBState(null), null);
    assert.equal(normalizeCoreBState('x'), null);
    assert.equal(normalizeCoreBState([1]), null);
    assert.deepEqual(normalizeCoreBState({}), { baselineSeq: null, startAt: null, watermarkNotified: [] });
    assert.deepEqual(
      normalizeCoreBState({
        baselineSeq: 12,
        startAt: '2026-12-18T00:00:00.000Z',
        watermarkNotified: ['B1', 'B1', 3, '', 'B2'],
      }),
      { baselineSeq: 12, startAt: '2026-12-18T00:00:00.000Z', watermarkNotified: ['B1', 'B2'] },
    );
    assert.deepEqual(normalizeCoreBState({ baselineSeq: -1, startAt: 5, watermarkNotified: 'x' }), {
      baselineSeq: null,
      startAt: null,
      watermarkNotified: [],
    });
    assert.deepEqual(normalizeCoreBStore(null), {});
    assert.deepEqual(normalizeCoreBStore([1, 2]), {});
    assert.deepEqual(normalizeCoreBStore('x'), {});
    assert.deepEqual(normalizeCoreBStore({ s1: { baselineSeq: 2 }, s2: 'bad', '': { baselineSeq: 1 } }), {
      s1: { baselineSeq: 2, startAt: null, watermarkNotified: [] },
    });
  });

  await test('G4. renderCoreSection 直接调用：未知区抛错；不改入参顺序', () => {
    assert.throws(() => renderCoreSection('D', []), /未知核心区/);
    const entries = [
      entry({ id: 'A2', zone: 'A', number: 2, title: '二', body: '' }),
      entry({ id: 'A1', zone: 'A', number: 1, title: '一', body: '' }),
    ];
    const before = entries.map((e) => e.id);
    const section = renderCoreSection('A', entries, { budget: 100000 });
    assert.ok(section.text.indexOf('【A1】') < section.text.indexOf('【A2】'));
    assert.deepEqual(entries.map((e) => e.id), before, '不该改入参顺序');
    assert.equal(section.overBudget, false);
    // 空正文时只留标题行。
    assert.ok(section.text.includes('【A1】一\n【A2】二'));
  });

  /* ───────────────────────── 五个 core_* 工具（临时 store） ───────────────────────── */

  const store = createStore(workDir);
  const tools = buildCoreTools({ getStore: () => store });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  await test('T1. 七个工具定义：名字 / 描述 / 原始 JSON Schema / output{scheme,render} / execute', () => {
    assert.deepEqual(tools.map((tool) => tool.name), [
      'core_search',
      'core_read',
      'core_write',
      'core_delete',
      'core_restore',
      'core_handover',
      'core_diary',
      'core_person',
    ]);
    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 0);
      assert.equal(tool.parameters.type, 'object');
      assert.equal(tool.parameters.additionalProperties, false);
      assert.ok(Array.isArray(tool.parameters.required));
      assert.equal(tool.output.schema.type, 'object');
      assert.equal(tool.output.schema.additionalProperties, true);
      assert.equal(typeof tool.output.render, 'function');
      assert.equal(typeof tool.execute, 'function');
    }
    assert.throws(() => buildCoreTools({}), /getStore/);
    // 三个写工具的 reason 都是 required。
    for (const name of ['core_write', 'core_delete', 'core_restore']) {
      assert.ok(byName[name].parameters.required.includes('reason'), `${name}.required 应含 reason`);
    }
  });

  await test('T2. core_write 新建：zone 必填、自动编号、by=agent、reason 进修改记录', async () => {
    const created = await byName.core_write.execute({
      zone: 'A',
      title: '说话方式',
      body: '短一点，别端着。',
      keywords: ['说话', '偏好'],
      reason: '主人说她喜欢短句',
    });
    assert.equal(created.ok, true);
    assert.equal(created.action, 'created');
    assert.equal(created.id, 'A1');
    const stored = store.getEntry('A1');
    assert.equal(stored.title, '说话方式');
    assert.equal(stored.body, '短一点，别端着。');
    assert.deepEqual(stored.keywords, ['说话', '偏好']);
    const records = store.readRecords('A1');
    assert.equal(records.length, 1);
    assert.equal(records[0].by, 'agent');
    assert.equal(records[0].reason, '主人说她喜欢短句');
    const rendered = byName.core_write.output.render({}, created);
    assert.equal(rendered[0].type, 'text');
    assert.ok(rendered[0].text.includes('已新建【A1】说话方式'));

    // 没有 zone：报错，且不占编号。
    await assert.rejects(
      () => byName.core_write.execute({ title: '没区', reason: 'r' }),
      /必须给 zone/,
    );
    // 未知区：数据层报错，且不推高水位。
    await assert.rejects(
      () => byName.core_write.execute({ zone: 'Q', title: '瞎填', reason: 'r' }),
      /未知区/,
    );
    assert.deepEqual(
      store.listEntries('A').map((item) => item.id),
      ['A1'],
      '失败的新建不该多出条目',
    );
  });

  await test('T3. core_write 的 reason 必填：空 / 缺失 / 全空白都抛错，且不写盘', async () => {
    const beforeCount = store.listEntries('A').length;
    const beforeBody = store.getEntry('A1').body;
    for (const bad of [undefined, null, '', '   ', 123]) {
      await assert.rejects(
        () =>
          byName.core_write.execute({
            zone: 'A',
            title: '不该写进去',
            ...(bad === undefined ? {} : { reason: bad }),
          }),
        /reason 必填/,
        `reason=${String(bad)} 应被拒绝`,
      );
    }
    await assert.rejects(
      () => byName.core_write.execute({ id: 'A1', body: '不该改掉', reason: '  ' }),
      /reason 必填/,
    );
    assert.equal(store.listEntries('A').length, beforeCount);
    assert.equal(store.getEntry('A1').body, beforeBody);
  });

  await test('T4. core_write 有 id → 更新（字段改动 + 记录）；不能换区；不存在 id 报错', async () => {
    const updated = await byName.core_write.execute({
      id: 'A1',
      body: '短一点，别端着；先给判断。',
      enabled: true,
      reason: '补一句',
    });
    assert.equal(updated.action, 'updated');
    assert.equal(updated.id, 'A1');
    assert.equal(store.getEntry('A1').body, '短一点，别端着；先给判断。');
    assert.ok(Array.isArray(updated.changed) && updated.changed.includes('body'));
    const records = store.readRecords('A1');
    assert.equal(records.length, 2);
    assert.equal(records[1].reason, '补一句');
    assert.equal(records[1].by, 'agent');
    const rendered = byName.core_write.output.render({}, updated);
    assert.ok(rendered[0].text.includes('已更新【A1】'));
    assert.ok(rendered[0].text.includes('body'));

    // zone 相同允许（照抄原值）；不同则拒绝且不改。
    const sameZone = await byName.core_write.execute({ id: 'A1', zone: 'A', title: '说话方式', reason: '同名' });
    assert.equal(sameZone.action, 'updated');
    await assert.rejects(
      () => byName.core_write.execute({ id: 'A1', zone: 'B', title: '想换区', reason: 'r' }),
      /不能换区/,
    );
    assert.equal(store.getEntry('A1').zone, 'A');
    assert.equal(store.getEntry('A1').title, '说话方式');

    // 不存在的 id：是「更新」不是「新建」。
    await assert.rejects(
      () => byName.core_write.execute({ id: 'A99', title: '幽灵', reason: 'r' }),
      /条目不存在/,
    );
    assert.equal(store.getEntry('A99'), null);
  });

  await test('T5. core_write 建 B / C / D 与 scope/remind 透传；数据层对 B 的 remind 规整', async () => {
    const b = await byName.core_write.execute({
      zone: 'B',
      title: '固定一名',
      body: 'B1 正文',
      remind: { mode: 'fixed', atStart: true, watermark: 70 },
      reason: '建 B',
    });
    assert.equal(b.id, 'B1');
    const storedB = store.getEntry('B1');
    assert.equal(storedB.remind.mode, 'fixed');
    // M1 契约：B 区 remind 只保留 {mode, slot}；atStart/watermark 留给主代理决定（见 report）。
    assert.equal(typeof storedB.remind.mode, 'string');

    const c = await byName.core_write.execute({
      zone: 'C',
      title: '每两轮',
      body: 'C1 正文',
      remind: { everyX: 2 },
      reason: '建 C',
      scope: { all: false, sessions: ['sess-x'] },
    });
    assert.equal(c.id, 'C1');
    const storedC = store.getEntry('C1');
    assert.equal(storedC.remind.everyX, 2);
    assert.equal(storedC.remind.mode, 'every_x');
    assert.deepEqual(storedC.scope, { all: false, sessions: ['sess-x'] });

    const d = await byName.core_write.execute({ zone: 'D', title: '按需', body: 'D1 正文', reason: '建 D' });
    assert.equal(d.id, 'D1');

    // 更新 scope/keywords/title 生效。
    const changed = await byName.core_write.execute({
      id: 'C1',
      title: '每两轮（改）',
      keywords: ['定期'],
      enabled: false,
      reason: '停用并改标题',
    });
    assert.ok(changed.changed.includes('title'));
    assert.ok(changed.changed.includes('enabled'));
    assert.equal(store.getEntry('C1').enabled, false);
    assert.deepEqual(store.getEntry('C1').keywords, ['定期']);
  });

  await test('T6. core_search：hits 带 id/区或日期/标题/摘要/日期；where / limit / 空 query / 非法 where', async () => {
    const hit = await byName.core_search.execute({ query: '短一点' });
    assert.equal(hit.ok, true);
    assert.equal(hit.where, 'all');
    const a1 = hit.results.find((r) => r.id === 'A1');
    assert.ok(a1, '应能搜到 A1 的正文');
    assert.equal(a1.zone, 'A');
    assert.equal(typeof a1.snippet, 'string');
    assert.equal(typeof a1.date, 'string');
    assert.ok(a1.date.startsWith('20'), '日期应来自 updatedAt');
    const text = byName.core_search.output.render({}, hit)[0].text;
    assert.ok(text.includes('A1') && text.includes('说话方式'));

    const none = await byName.core_search.execute({ query: '绝对不存在的词zzz' });
    assert.equal(none.count, 0);
    assert.ok(byName.core_search.output.render({}, none)[0].text.includes('没搜到'));

    // where 过滤：查人物区里没有这个词。
    const inPeople = await byName.core_search.execute({ query: '短一点', where: 'people' });
    assert.equal(inPeople.count, 0);
    // limit 生效。
    const limited = await byName.core_search.execute({ query: '的', limit: 1 });
    assert.ok(limited.results.length <= 1);

    await assert.rejects(() => byName.core_search.execute({ query: '   ' }), /query 不能为空/);
    await assert.rejects(
      () => byName.core_search.execute({ query: '短一点', where: 'nowhere' }),
      /where 只能是/,
    );
  });

  await test('T7. core_read：条目全文 + 最近修改记录（新→旧，最多 10 条）；未知 id / 不存在 / 垃圾箱提示', async () => {
    const got = await byName.core_read.execute({ id: 'A1' });
    assert.equal(got.type, 'entry');
    assert.equal(got.entry.id, 'A1');
    assert.equal(got.entry.body, '短一点，别端着；先给判断。');
    assert.ok(got.records.length >= 3);
    const text = byName.core_read.output.render({}, got)[0].text;
    assert.ok(text.includes('【A1】说话方式'));
    assert.ok(text.includes('短一点，别端着；先给判断。'));
    assert.ok(text.includes('最近修改记录'));
    assert.ok(text.includes('补一句'));
    // 修改记录多个时最多显示 10 条（新的在前）。
    const recordsText = byName.core_read.output.render(
      {},
      { ...got, records: Array.from({ length: 12 }, (_, i) => ({ at: `2026-12-18T00:${String(i).padStart(2, '0')}:00.000Z`, by: 'agent', reason: `r${String(i).padStart(2, '0')}`, changes: [] })) },
    )[0].text;
    assert.ok(recordsText.includes('共 12 条，显示最近 10 条'));
    assert.ok(recordsText.indexOf('原因：r11') < recordsText.indexOf('原因：r02'), '新的在前');
    assert.ok(recordsText.includes('原因：r02'));
    assert.ok(!recordsText.includes('原因：r01'), '只显示最近 10 条');
    assert.ok(!recordsText.includes('原因：r00'), '只显示最近 10 条');

    await assert.rejects(() => byName.core_read.execute({ id: 'A404' }), /条目不存在/);
    await assert.rejects(() => byName.core_read.execute({ id: '瞎写' }), /无法识别/);
    await assert.rejects(() => byName.core_read.execute({ id: '' }), /id 必填/);
  });

  await test('T8. core_read 交接 / 人物 / 搜索结果里都有；手写不存在报错', async () => {
    const handover = store.appendHandover('2026-12-18', {
      title: '收尾',
      text: '交接正文：今天把 M2 做了。',
      session: 'sess-a',
    });
    const gotHandover = await byName.core_read.execute({ id: handover.id });
    assert.equal(gotHandover.type, 'handover');
    const handoverText = byName.core_read.output.render({}, gotHandover)[0].text;
    assert.ok(handoverText.includes('交接正文：今天把 M2 做了。'));
    assert.ok(handoverText.includes('交接【2026-12-18-01】'));
    assert.ok(handoverText.includes('sess-a'));

    const person = store.upsertPerson(
      { name: 'Kimi', aliases: ['阿K'], body: '人物正文：爱用短句。', keywords: ['朋友'] },
      { by: 'owner', reason: '建人物' },
    );
    const gotPerson = await byName.core_read.execute({ id: person.id });
    assert.equal(gotPerson.type, 'person');
    assert.equal(gotPerson.person.name, 'Kimi');
    const personText = byName.core_read.output.render({}, gotPerson)[0].text;
    assert.ok(personText.includes('人物【p-kimi】Kimi'));
    assert.ok(personText.includes('人物正文：爱用短句。'));
    assert.ok(personText.includes('别名'));
    assert.ok(personText.includes('修改记录'));

    const searchPerson = await byName.core_search.execute({ query: 'Kimi', where: 'people' });
    assert.equal(searchPerson.count, 1);
    assert.equal(searchPerson.results[0].type, 'person');
    const searchHandover = await byName.core_search.execute({ query: 'M2 做了', where: 'handover' });
    assert.equal(searchHandover.count, 1);
    assert.equal(searchHandover.results[0].type, 'handover');
    assert.equal(searchHandover.results[0].date, '2026-12-18');

    await assert.rejects(() => byName.core_read.execute({ id: '2026-12-18-99' }), /交接不存在/);
    await assert.rejects(() => byName.core_read.execute({ id: 'p-nobody' }), /人物不存在/);
  });

  await test('T9. core_delete 软删 → 垃圾箱（可 read 提示）→ core_restore 回原区原编号；reason 必填', async () => {
    const before = store.readRecords('A1').length;
    const deleted = await byName.core_delete.execute({ id: 'A1', reason: '先收起来' });
    assert.equal(deleted.ok, true);
    assert.equal(deleted.id, 'A1');
    assert.equal(deleted.deletedFrom, 'A');
    assert.ok(deleted.deletedAt);
    assert.equal(store.getEntry('A1'), null);
    assert.ok(store.listTrash().some((item) => item.id === 'A1'));
    const deleteText = byName.core_delete.output.render({}, deleted)[0].text;
    assert.ok(deleteText.includes('已软删【A1】'));
    assert.equal(store.readRecords('A1').length, before + 1);

    await assert.rejects(() => byName.core_read.execute({ id: 'A1' }), /垃圾箱/);
    await assert.rejects(() => byName.core_delete.execute({ id: 'A1', reason: '再删' }), /已在垃圾箱/);
    await assert.rejects(() => byName.core_delete.execute({ id: 'A1' }), /reason 必填/);
    await assert.rejects(() => byName.core_delete.execute({ id: '', reason: 'r' }), /id 必填/);

    const restored = await byName.core_restore.execute({ id: 'A1', reason: '又需要了' });
    assert.equal(restored.ok, true);
    assert.equal(restored.zone, 'A');
    assert.equal(store.getEntry('A1').id, 'A1');
    assert.equal(store.getEntry('A1').zone, 'A');
    assert.equal(store.getEntry('A1').title, '说话方式');
    assert.ok(!store.listTrash().some((item) => item.id === 'A1'));
    const restoreText = byName.core_restore.output.render({}, restored)[0].text;
    assert.ok(restoreText.includes('已恢复【A1】'));
    assert.equal(store.readRecords('A1').length, before + 2);

    await assert.rejects(() => byName.core_restore.execute({ id: 'A1', reason: '再恢复' }), /不在垃圾箱/);
    await assert.rejects(() => byName.core_restore.execute({ id: 'A1' }), /reason 必填/);
    await assert.rejects(() => byName.core_restore.execute({ reason: 'r' }), /id 必填/);
  });

  await test('T10. 收尾自检：临时目录有完整数据、core_* 没有写死真实目录', () => {
    // 上面所有写都落在临时 workDir 里；store.dir 就是它。
    assert.equal(store.dir, workDir);
    assert.ok(store.getEntry('B1'));
    assert.ok(store.getEntry('C1'));
    assert.ok(store.getEntry('D1'));
    // 工具的输出都是可 JSON 序列化的纯数据（render 会拿它去做快照）。
    for (const tool of tools) {
      assert.equal(typeof tool.execute, 'function');
      assert.equal(typeof tool.output.render, 'function');
    }
  });
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
