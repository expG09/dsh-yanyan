/**
 * M9 压缩核心（纯逻辑）测试：lib/core-compact-plan.js + lib/core-compact-state.js。
 *
 * 跑法：`node test/core-compact.test.mjs`（不需要测试框架、不碰文件/会话/真实数据）。
 * 全部通过时最后一行为 `PASS <用例数>`。
 *
 * 验收口径见 docs/core/M9-压缩核心-纯逻辑-开发文档.md：
 *   收尾带 40 起每 10% 一档（40/41、50/51、60/61…… 两端含）；startPercent 改成 50 → 40 不在带；
 *   0 / 无效 → 永远不在带；每轮都返回提醒；
 *   状态机（2026-12-20 owner 最终定案）：提醒 → 写 → shouldClean=true（之后任意 percent，出带/跨带都仍 true，直到 reset）；
 *   没写 false；写先于提醒不算；换带归零只发生在 noteReminder(不同 bandStart) 与 reset；shouldClean 不删状态。
 */
import assert from 'node:assert/strict';

import {
  COMPACT_BAND_WIDTH,
  DEFAULT_COMPACT_START_PERCENT,
  compactReminderText,
  planCompactBand,
} from '../lib/core-compact-plan.js';
import {
  DEFAULT_COMPACT_SESSION_STATE,
  createCompactState,
} from '../lib/core-compact-state.js';
import {
  DEFAULT_SETTINGS,
  MODULE_IDS,
  moduleEnabled,
  normalizeSettings,
} from '../lib/settings.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

/** 全零状态（每次新建，免得被改）。 */
function zeroState() {
  return { remindedBand: null, handoverWritten: false, pendingBackup: false };
}

try {
  // ───────────────────────── 收尾带 planCompactBand ─────────────────────────

  test('收尾带：默认 40 起、每 10% 一档、两端含；带外 inBand:false', () => {
    assert.equal(COMPACT_BAND_WIDTH, 10);
    assert.equal(DEFAULT_COMPACT_START_PERCENT, 40);

    // 带内：40/41、50/51、…、100/101，各自 bandStart 是档起点
    const inBands = [
      [40, 40], [41, 40],
      [50, 50], [51, 50],
      [60, 60], [61, 60],
      [70, 70], [71, 70],
      [80, 80], [81, 80],
      [90, 90], [91, 90],
      [100, 100], [101, 100],
    ];
    for (const [percent, bandStart] of inBands) {
      // 显式给 40 与省略 startPercent（默认 40）两种调法
      for (const plan of [planCompactBand(percent, 40), planCompactBand(percent)]) {
        assert.equal(plan.inBand, true, `${percent} 应在带内`);
        assert.equal(plan.bandStart, bandStart, `${percent} 的 bandStart 应为 ${bandStart}`);
        assert.equal(typeof plan.text, 'string');
        assert.ok(plan.text.length > 0);
      }
    }

    // 带外：起点以下（0–39）与每档的 +2..+9（42–49、52–59、…、92–99、102–109）
    const outPercents = [];
    for (let p = 0; p < 40; p += 1) outPercents.push(p);
    for (let bandStart = 40; bandStart <= 100; bandStart += 10) {
      for (let p = bandStart + 2; p <= bandStart + 9; p += 1) outPercents.push(p);
    }
    for (const percent of outPercents) {
      const plan = planCompactBand(percent, 40);
      assert.equal(plan.inBand, false, `${percent} 不应在带内`);
      assert.equal(plan.bandStart, null, `${percent} 带外 bandStart 应为 null`);
      assert.equal('text' in plan, false, `${percent} 带外不应有 text`);
    }

    // 几个关键点单独点名（对照验收）
    assert.equal(planCompactBand(39, 40).inBand, false);
    assert.equal(planCompactBand(40, 40).inBand, true);
    assert.equal(planCompactBand(41, 40).inBand, true);
    for (let p = 42; p <= 49; p += 1) assert.equal(planCompactBand(p, 40).inBand, false, `${p} 不应在带内`);
    assert.equal(planCompactBand(50, 40).inBand, true);
    assert.equal(planCompactBand(51, 40).inBand, true);
    assert.equal(planCompactBand(60, 40).inBand, true);
    assert.equal(planCompactBand(61, 40).inBand, true);
    assert.equal(planCompactBand(70, 40).inBand, true);
    assert.equal(planCompactBand(71, 40).inBand, true);
    assert.equal(planCompactBand(80, 40).inBand, true);
    assert.equal(planCompactBand(81, 40).inBand, true);
    assert.equal(planCompactBand(90, 40).inBand, true);
    assert.equal(planCompactBand(91, 40).inBand, true);
  });

  test('收尾带：段内每轮都返回提醒（无 seen、重复调用结果一致）', () => {
    const first = planCompactBand(40, 40);
    for (let round = 0; round < 5; round += 1) {
      const again = planCompactBand(40, 40);
      assert.deepEqual(again, first, `第 ${round + 1} 次调用应仍返回同一份提醒`);
      assert.equal(again.inBand, true);
      assert.equal(typeof again.text, 'string');
      assert.equal(planCompactBand(41, 40).inBand, true, '同一带里 41 也每轮都提醒');
    }
  });

  test('收尾带：startPercent 改成 50 → 40 不在带、50/51 在、60/61 在', () => {
    assert.equal(planCompactBand(40, 50).inBand, false);
    assert.equal(planCompactBand(41, 50).inBand, false);
    assert.equal(planCompactBand(49, 50).inBand, false);
    assert.equal(planCompactBand(50, 50).inBand, true);
    assert.equal(planCompactBand(50, 50).bandStart, 50);
    assert.equal(planCompactBand(51, 50).inBand, true);
    assert.equal(planCompactBand(51, 50).bandStart, 50);
    assert.equal(planCompactBand(52, 50).inBand, false);
    assert.equal(planCompactBand(59, 50).inBand, false);
    assert.equal(planCompactBand(60, 50).inBand, true);
    assert.equal(planCompactBand(60, 50).bandStart, 60);
    assert.equal(planCompactBand(61, 50).inBand, true);
    assert.equal(planCompactBand(61, 50).bandStart, 60);
    assert.equal(planCompactBand(62, 50).inBand, false);

    // 其它起点：1、95、100 也按「起点起每 10% 一档」排
    assert.equal(planCompactBand(1, 1).bandStart, 1);
    assert.equal(planCompactBand(2, 1).bandStart, 1);
    assert.equal(planCompactBand(3, 1).inBand, false);
    assert.equal(planCompactBand(11, 1).bandStart, 11);
    assert.equal(planCompactBand(0, 1).inBand, false);
    assert.equal(planCompactBand(95, 95).bandStart, 95);
    assert.equal(planCompactBand(96, 95).bandStart, 95);
    assert.equal(planCompactBand(97, 95).inBand, false);
    assert.equal(planCompactBand(100, 95).inBand, false, '95 起下一档是 105–106，100 在空档里');
    assert.equal(planCompactBand(100, 100).bandStart, 100);
    assert.equal(planCompactBand(99, 100).inBand, false);
  });

  test('收尾带：startPercent 为 0 或无效 → 永远不在带；省略 → 默认 40', () => {
    const invalidStarts = [
      0, -1, -10, null, '40', '', 'abc', true, false, [], {}, NaN,
      Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 40.5, 100.5, 101, 1000,
    ];
    for (const start of invalidStarts) {
      for (const percent of [0, 1, 40, 41, 50, 51, 60, 80, 90, 100, 101]) {
        const plan = planCompactBand(percent, start);
        assert.deepEqual(
          plan,
          { inBand: false, bandStart: null },
          `startPercent=${String(start)}、percent=${percent} 应永远不在带`,
        );
      }
    }
    // 省略（undefined）走默认 40
    assert.deepEqual(planCompactBand(40, undefined), planCompactBand(40, 40));
    assert.equal(planCompactBand(40, undefined).inBand, true);
    assert.equal(planCompactBand(40).bandStart, 40);
    assert.equal(planCompactBand(42).inBand, false);
  });

  test('收尾带：percent 无效 / 起点以下 → 不在带；>100 仍按同一公式排带', () => {
    for (const percent of [null, undefined, NaN, Number.POSITIVE_INFINITY, -1, -40, '40', '', true, [], {}]) {
      assert.deepEqual(
        planCompactBand(percent, 40),
        { inBand: false, bandStart: null },
        `percent=${String(percent)} 应不在带`,
      );
      assert.deepEqual(planCompactBand(percent, 0), { inBand: false, bandStart: null });
    }
    assert.equal(planCompactBand(0, 40).inBand, false);
    assert.equal(planCompactBand(39, 40).inBand, false);
    assert.equal(planCompactBand(39, 40).bandStart, null);

    // 水位 >100（used 超过 window）也按「40 + 10k」继续排：105 在空档，110/111 在带
    assert.equal(planCompactBand(105, 40).inBand, false);
    assert.equal(planCompactBand(110, 40).inBand, true);
    assert.equal(planCompactBand(110, 40).bandStart, 110);
    assert.equal(planCompactBand(111, 40).bandStart, 110);
    assert.equal(planCompactBand(112, 40).inBand, false);
  });

  test('收尾带：text 文案包含「收尾 / 手头的事写完 / 没开始的写进待办 / 写完了再清」，带外没有 text', () => {
    const plan = planCompactBand(40, 40);
    assert.equal(plan.text, compactReminderText(40));
    for (const word of ['40%', '收尾', '手头的事写完', '没开始的写进待办', '写完了再清', 'core_handover', 'daily_add', 'todo_add']) {
      assert.ok(plan.text.includes(word), `文案应包含「${word}」`);
    }
    assert.ok(planCompactBand(51, 40).text.includes('51%'), '文案里的百分比应是当前水位');
    assert.equal(compactReminderText(37).includes('37%'), true);
    assert.equal('text' in planCompactBand(42, 40), false);
    assert.equal('text' in planCompactBand(40, 0), false);
  });

  test('收尾带：customText 非空代替默认文案（保留「上下文 NN%：」前缀）；空/空白/非字符串回落默认；带外无 text', () => {
    const custom = planCompactBand(40, 40, '  自定义收尾：先把做完的写进每日，没做完的写进待办。 ');
    assert.equal(custom.inBand, true);
    assert.equal(custom.bandStart, 40);
    assert.equal(custom.text, '上下文 40%：自定义收尾：先把做完的写进每日，没做完的写进待办。');
    assert.ok(!custom.text.includes('手头的事写完'), '自定义文案代替默认文案（不叠加默认）');
    assert.equal(planCompactBand(41, 40, '自定义').text, '上下文 41%：自定义', '文案里的百分比是当前水位');
    assert.equal(planCompactBand(51, 40, '自定义').text, '上下文 51%：自定义');
    assert.equal(planCompactBand(40, undefined, '自定义').text, '上下文 40%：自定义', 'startPercent 省略仍默认 40');
    // 空 / 空白 / 非字符串 → 默认文案
    for (const empty of ['', '   ', '\n\t', undefined, null, 123, true, [], {}, () => {}]) {
      assert.equal(
        planCompactBand(40, 40, empty).text,
        compactReminderText(40),
        `customText=${String(empty)} 应回落默认文案`,
      );
    }
    // 带判定不受 customText 影响：带外仍 {inBand:false, bandStart:null} 且无 text；startPercent=0 仍关
    assert.deepEqual(planCompactBand(42, 40, '自定义'), { inBand: false, bandStart: null });
    assert.deepEqual(planCompactBand(39, 40, '自定义'), { inBand: false, bandStart: null });
    assert.deepEqual(planCompactBand(40, 0, '自定义'), { inBand: false, bandStart: null });
    assert.equal('text' in planCompactBand(42, 40, '自定义'), false);
    // 内部换行/百分号原样保留，只 trim 两端
    assert.equal(planCompactBand(40, 40, '第一行\n第二行 100%').text, '上下文 40%：第一行\n第二行 100%');
  });

  // ───────────────────────── 状态机 createCompactState ─────────────────────────

  test('状态机：初始为零；提醒 → 写 → shouldClean=true；没写 → false', () => {
    const state = createCompactState();
    assert.deepEqual(DEFAULT_COMPACT_SESSION_STATE, zeroState());
    assert.deepEqual(state.getState('s1'), zeroState());
    assert.equal(state.shouldClean('s1', 40, 40), false, '未知会话 / 没提醒没写 → false');

    assert.equal(state.noteReminder('s1', 40), true);
    assert.deepEqual(state.getState('s1'), { remindedBand: 40, handoverWritten: false, pendingBackup: false });
    assert.equal(state.shouldClean('s1', 40, 40), false, '提醒了但没写 → false');
    assert.equal(state.shouldClean('s1', 41, 40), false, '提醒了但没写（41 同带）→ false');

    assert.equal(state.noteHandoverWrite('s1'), true);
    assert.deepEqual(state.getState('s1'), { remindedBand: 40, handoverWritten: true, pendingBackup: false });
    assert.equal(state.shouldClean('s1', 40, 40), true, '提醒 → 写 → 可清');
    assert.equal(state.getState('s1').pendingBackup, true, 'shouldClean=true 时置 pendingBackup');
    assert.equal(state.shouldClean('s1', 41, 40), true, '同一带 41 也可清');
    // shouldClean 不消费状态：没 reset 之前再问还是 true
    assert.equal(state.shouldClean('s1', 40, 40), true);
  });

  test('状态机：写先于提醒不算；未知会话的写不算（M7：判据是提醒之后的写）', () => {
    const state = createCompactState();
    assert.equal(state.noteHandoverWrite('early'), false, '没提醒过 → 写不算');
    assert.deepEqual(state.getState('early'), zeroState());

    // 先写一次（不算），再提醒 → 仍要重新写才算
    assert.equal(state.noteReminder('early', 40), true);
    assert.equal(state.shouldClean('early', 40, 40), false);
    assert.equal(state.getState('early').handoverWritten, false);
    assert.equal(state.noteHandoverWrite('early'), true);
    assert.equal(state.shouldClean('early', 40, 40), true);

    // 从没提醒过的会话：直接问 shouldClean 一律 false；写也不留痕
    assert.equal(state.shouldClean('nobody', 40, 40), false);
    assert.equal(state.noteHandoverWrite('nobody'), false);
    assert.deepEqual(state.getState('nobody'), zeroState());
  });

  test('状态机：同一带里重复 noteReminder 不抹掉本带已见的写', () => {
    const state = createCompactState();
    state.noteReminder('s', 40);
    state.noteHandoverWrite('s');
    assert.equal(state.shouldClean('s', 40, 40), true);

    // 下一轮同一带再提醒一次（段内每轮提醒）
    assert.equal(state.noteReminder('s', 40), true);
    assert.deepEqual(state.getState('s'), { remindedBand: 40, handoverWritten: true, pendingBackup: true });
    assert.equal(state.shouldClean('s', 40, 40), true, '同带重复提醒后仍可清');
    assert.equal(state.shouldClean('s', 41, 40), true, '同带 41 仍可清');
  });

  test('状态机：清完 reset(sessionId) → shouldClean=false 且归零；只清本会话；reset() 清全部', () => {
    const state = createCompactState();
    state.noteReminder('a', 40);
    state.noteHandoverWrite('a');
    state.noteReminder('b', 40);
    state.noteHandoverWrite('b');
    assert.equal(state.shouldClean('a', 40, 40), true);
    assert.equal(state.shouldClean('b', 40, 40), true);

    state.reset('a');
    assert.deepEqual(state.getState('a'), zeroState());
    assert.equal(state.shouldClean('a', 40, 40), false, '清完 → false');
    assert.equal(state.shouldClean('a', 41, 40), false);
    assert.equal(state.shouldClean('b', 40, 40), true, 'reset 只清指定会话，b 不受影响');

    // 清完的会话可以重新开始：再提醒 → 还没写 → 写 → 可清
    state.noteReminder('a', 40);
    assert.equal(state.shouldClean('a', 40, 40), false);
    state.noteHandoverWrite('a');
    assert.equal(state.shouldClean('a', 40, 40), true);

    // reset() 不带参：清所有会话
    state.reset();
    assert.deepEqual(state.getState('a'), zeroState());
    assert.deepEqual(state.getState('b'), zeroState());
    assert.equal(state.shouldClean('a', 40, 40), false);
    assert.equal(state.shouldClean('b', 40, 40), false);

    // reset 未知会话 / 无效参数不抛错
    state.reset('never-seen');
    state.reset('');
    state.reset(null);
  });

  test('状态机（最终定案）：shouldClean 不要求仍在带内、不删状态；只有 noteReminder(新 bandStart) 才归零重来', () => {
    // A：40 带已提醒+已写 → 之后任意 percent（出带/下一带）shouldClean 都 true，且状态原样
    const state = createCompactState();
    state.noteReminder('a', 40);
    state.noteHandoverWrite('a');
    assert.equal(state.shouldClean('a', 40, 40), true);
    assert.equal(state.shouldClean('a', 42, 40), true, '出带（42）仍可清');
    assert.equal(state.shouldClean('a', 50, 40), true, '到了下一带的百分比也照样可清（还没来新提醒）');
    assert.equal(state.shouldClean('a', 52, 40), true, '真机场景：51 写、52 出带仍可清');
    assert.equal(state.shouldClean('a', 39, 40), true, '低于起点也可清');
    assert.equal(state.shouldClean('a', 40, 0), true, 'startPercent 参数已忽略（带只管发提醒）');
    assert.deepEqual(state.getState('a'), { remindedBand: 40, handoverWritten: true, pendingBackup: true }, 'shouldClean 不删状态');

    // 新的一带真的来提醒（noteReminder 新 bandStart）→ 整格归零，要重新提醒、重新写
    assert.equal(state.noteReminder('a', 50), true);
    assert.deepEqual(state.getState('a'), { remindedBand: 50, handoverWritten: false, pendingBackup: false });
    assert.equal(state.shouldClean('a', 50, 40), false);
    assert.equal(state.shouldClean('a', 52, 40), false, '新带还没写 → 不能清');
    state.noteHandoverWrite('a');
    assert.equal(state.shouldClean('a', 50, 40), true);
    assert.equal(state.shouldClean('a', 61, 40), true, '新带写过 → 出带仍可清');

    // B：直接 noteReminder 一个新 bandStart（40 → 50）也归零（新带提醒到来时旧带的写作废）
    state.noteReminder('b', 40);
    state.noteHandoverWrite('b');
    assert.equal(state.getState('b').handoverWritten, true);
    assert.equal(state.noteReminder('b', 50), true);
    assert.deepEqual(state.getState('b'), { remindedBand: 50, handoverWritten: false, pendingBackup: false });
    assert.equal(state.shouldClean('b', 50, 40), false);
    state.noteHandoverWrite('b');
    assert.equal(state.shouldClean('b', 50, 40), true);

    // 多档跳：40 带写过 → 70 带还没提醒 → shouldClean 仍 true（状态不动）；noteReminder(70) 才归零
    state.noteReminder('c', 40);
    state.noteHandoverWrite('c');
    assert.equal(state.shouldClean('c', 70, 40), true);
    assert.equal(state.getState('c').remindedBand, 40);
    assert.equal(state.noteReminder('c', 70), true);
    assert.deepEqual(state.getState('c'), { remindedBand: 70, handoverWritten: false, pendingBackup: false });
    assert.equal(state.shouldClean('c', 70, 40), false);
  });

  test('状态机（最终定案）：真机场景 50% 提醒 → 51% 写每日 → 52% 出带仍 shouldClean=true；出带/关带不删状态', () => {
    const state = createCompactState();
    state.noteReminder('real', 50);
    assert.equal(state.shouldClean('real', 51, 40), false, '51% 还没写 → false');
    state.noteHandoverWrite('real'); // 51% 写了每日
    // 下一次 step1 已是 52%（出带，50..51 之外）→ 仍应可清
    assert.equal(state.shouldClean('real', 52, 40), true, '出带仍可清（真机 bug 场景）');
    assert.equal(state.getState('real').pendingBackup, true);
    // 继续跑：49、60、99、低于起点、startPercent=0 都仍 true；状态一直是「50 带已提醒已写」
    for (const p of [49, 50, 51, 60, 99, 0, -1]) {
      assert.equal(state.shouldClean('real', p, 40), true, `percent=${p} 仍可清`);
    }
    assert.equal(state.shouldClean('real', 50, 0), true, 'startPercent=0 只是不再发提醒，已记下的判据仍可清');
    assert.deepEqual(state.getState('real'), { remindedBand: 50, handoverWritten: true, pendingBackup: true });
    // 直到成功清/重置
    state.reset('real');
    assert.equal(state.shouldClean('real', 52, 40), false);
    assert.deepEqual(state.getState('real'), zeroState());
  });

  test('状态机：getState 返回副本（改它不影响内部）；多会话 / 多实例互相独立', () => {
    const state = createCompactState();
    const snap = state.getState('s1');
    snap.remindedBand = 99;
    snap.handoverWritten = true;
    snap.pendingBackup = true;
    assert.deepEqual(state.getState('s1'), zeroState(), '改快照不应影响内部状态');

    state.noteReminder('s1', 40);
    state.noteReminder('s2', 40);
    assert.equal(state.getState('s1').remindedBand, 40);
    assert.equal(state.getState('s2').remindedBand, 40);
    assert.equal(state.getState('s2').handoverWritten, false);

    state.noteHandoverWrite('s1');
    assert.equal(state.shouldClean('s1', 40, 40), true);
    assert.equal(state.shouldClean('s2', 40, 40), false, 's1 的写不算到 s2 头上');
    assert.equal(state.getState('s2').handoverWritten, false);

    // 外层改了 getState 的返回值，再读仍不受影响
    const snap2 = state.getState('s1');
    snap2.pendingBackup = false;
    assert.equal(state.getState('s1').pendingBackup, true);

    // 另一个 createCompactState 实例是另一份状态
    const other = createCompactState();
    assert.deepEqual(other.getState('s1'), zeroState());
    assert.equal(other.shouldClean('s1', 40, 40), false);
    // 第 2 个实例里 s2 没提醒过也可以正常从头开始
    assert.equal(other.noteReminder('s2', 50), true);
    assert.equal(other.getState('s2').remindedBand, 50);
  });

  test('状态机：无效会话 id / 无效 bandStart 不记不改、不抛错', () => {
    const state = createCompactState();
    for (const badId of ['', null, undefined, 0, 123, {}, []]) {
      assert.equal(state.noteReminder(badId, 40), false);
      assert.equal(state.noteHandoverWrite(badId), false);
      assert.equal(state.shouldClean(badId, 40, 40), false);
      assert.deepEqual(state.getState(badId), zeroState());
      state.reset(badId);
    }
    for (const badBand of [undefined, null, 0, -40, 40.5, NaN, Number.POSITIVE_INFINITY, '40', {}, []]) {
      assert.equal(state.noteReminder('s', badBand), false, `bandStart=${String(badBand)} 应被忽略`);
    }
    assert.deepEqual(state.getState('s'), zeroState());

    // 之后正常用不受影响
    assert.equal(state.noteReminder('s', 40), true);
    assert.equal(state.shouldClean('s', 40, 40), false);
    assert.equal(state.noteHandoverWrite('s'), true);
    assert.equal(state.shouldClean('s', 40, 40), true);
  });

  test('设置接线（M9）：compactStartPercent 默认 40 且可设 0/50；core-compact 在开关清单里、默认 true', () => {
    // 设置层只做数据；这里确认默认值与模块清单就位（详解在 settings.test.mjs）
    assert.equal(DEFAULT_SETTINGS.compactStartPercent, 40);
    assert.equal(normalizeSettings({}, {}).compactStartPercent, 40);
    assert.equal(normalizeSettings({ compactStartPercent: 0 }, {}).compactStartPercent, 0);
    assert.equal(normalizeSettings({ compactStartPercent: 50 }, {}).compactStartPercent, 50);

    assert.equal(MODULE_IDS.includes('core-compact'), true);
    assert.equal(DEFAULT_SETTINGS.modules['core-compact'], true);
    assert.equal(moduleEnabled(DEFAULT_SETTINGS, 'core-compact'), true);
    assert.equal(moduleEnabled(normalizeSettings({ modules: { 'core-compact': false } }, {}), 'core-compact'), false);

    // 用设置值直接喂给 plan / state：40（默认）不在带 → 50 才在；0 永远关
    assert.equal(planCompactBand(40, DEFAULT_SETTINGS.compactStartPercent).inBand, true);
    assert.equal(planCompactBand(40, normalizeSettings({ compactStartPercent: 50 }, {}).compactStartPercent).inBand, false);
    assert.equal(planCompactBand(50, 50).inBand, true);
    assert.equal(planCompactBand(40, 0).inBand, false);
  });
} finally {
  // 纯逻辑：没有临时文件要清
}

console.log(`PASS ${passed}`);
