/**
 * lib/settings.js 的普通 node 测试脚本。
 *
 * 跑法：`node test/settings.test.mjs`
 * 不需要任何测试框架，也不需要装 @deepseek-ai 依赖；全部通过时最后一行为 `PASS <用例数>`。
 *
 * 2.6.0 起的重点：
 *   - 三档提醒的开关仍是「百分比填 0」；三档各有一个「写交接」勾，勾只决定写/更新交接文件，
 *     不决定提醒发不发；
 *   - 写长期记忆（ledgerPercent）是**独立一档**：0 合法、越界钳制、不参与三档递增；
 *   - 四个档各自关闭互不影响；
 *   - 旧键 templateEnabled / ledgerReminderEnabled，以及 2.5.0 的 compactSoonEnabled /
 *     nearlyFullEnabled 被静默忽略（不做改名映射）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  COMPACT_REMINDER_TEXT_MAX,
  DEFAULT_MODULES,
  DEFAULT_SETTINGS,
  DEFAULT_SKILL_TOOLS_ENABLED,
  IDLE_HEARTBEAT_TEXT_MAX,
  MODULE_IDS,
  compactBackupDirOf,
  coreDirOf,
  inScope,
  moduleEnabled,
  normalizeSettings,
  readSettings,
  sessionExtrasFor,
  skillToolEnabled,
  writeSettings,
} from '../lib/settings.js';

/** 兜底基准：故意用与 DEFAULT_SETTINGS 不同的值，才能看出“回落到 base”而不是“回落到默认”。 */
const BASE = {
  scopeSessions: ['base-session'],
  clockFile: 'D:\\base\\clock.md',
  clockIntervalHours: 6,
  injectPerTurn: true,
  // 三个「写交接」勾在 BASE 里故意都是 false：出厂默认是 true，才能分清「回落 base」和「回落默认」
  handoverTemplateEnabled: false,
  compactSoonHandoverEnabled: false,
  nearlyFullHandoverEnabled: false,
  handoverPercent: 40,
  compactSoonPercent: 65,
  nearlyFullPercent: 85,
  ledgerPercent: 30,
  memoryReminderWeekday: 2,
  timeZone: 'Asia/Shanghai',
};

/** 已经删掉 / 改名 / 被新键取代的旧键：任何输入里出现都不该回到结果里。 */
const REMOVED_KEYS = [
  'handoverEnabled',
  'templateEnabled',
  'ledgerReminderEnabled',
  // 2.5.0 的旧名，2.6.0 改成 compactSoonHandoverEnabled / nearlyFullHandoverEnabled
  'compactSoonEnabled',
  'nearlyFullEnabled',
  // 换会话提醒已整体移除（历史设置里残留的这四个键自然忽略、不进结果）
  'rotateReminderMode',
  'rotateReminderDays',
  'rotateReminderWeekday',
  'rotateReminderDayOfMonth',
];

/** 三个「写交接」勾的键，后面几条用例共用。 */
const CHECK_KEYS = [
  'handoverTemplateEnabled',
  'compactSoonHandoverEnabled',
  'nearlyFullHandoverEnabled',
];

let passed = 0;

function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

/** 三档百分比取成数组，方便直接比。 */
function ladderOf(out) {
  return [out.handoverPercent, out.compactSoonPercent, out.nearlyFullPercent];
}

/**
 * 三档百分比是否合法：
 *   - 每一项都是 0–100 的整数（0 = 关闭这一档）；
 *   - 只有**大于 0** 的那几档之间才严格递增（0 的档直接跳过）。
 */
function assertLadder(out, label) {
  const values = ladderOf(out);
  for (const [index, value] of values.entries()) {
    assert.ok(
      Number.isInteger(value) && value >= 0 && value <= 100,
      `${label}：第 ${index + 1} 档=${value} 应在 0–100 内`,
    );
  }
  const active = values.filter((value) => value > 0);
  for (let index = 1; index < active.length; index += 1) {
    assert.ok(
      active[index - 1] < active[index],
      `${label}：大于 0 的档应当严格递增，实际 ${values.join('/')}`,
    );
  }
}

const workDir = mkdtempSync(join(tmpdir(), 'aux-settings-test-'));

try {
  test('出厂默认值：patch 里那十八项 + M2 的核心六项', () => {
    assert.deepEqual(
      DEFAULT_SETTINGS.clockFile,
      join(homedir(), '.dsh', 'aux', 'clock.md'),
      '默认值应落在用户数据目录（自包含、不硬编码盘符）',
    );
    assert.equal(DEFAULT_SETTINGS.clockIntervalHours, 6);
    assert.equal(DEFAULT_SETTINGS.injectPerTurn, true);
    // 三个「写交接」勾：出厂默认都开
    assert.equal(DEFAULT_SETTINGS.handoverTemplateEnabled, true);
    assert.equal(DEFAULT_SETTINGS.compactSoonHandoverEnabled, true);
    assert.equal(DEFAULT_SETTINGS.nearlyFullHandoverEnabled, true);
    // 三档默认开着；写长期记忆档停用（ledgerPercent 固定 0）
    assert.equal(DEFAULT_SETTINGS.handoverPercent, 50);
    assert.equal(DEFAULT_SETTINGS.compactSoonPercent, 75);
    assert.equal(DEFAULT_SETTINGS.nearlyFullPercent, 90);
    assert.equal(DEFAULT_SETTINGS.ledgerPercent, 0);
    // 记忆库整理提醒：默认周日；-1 = 关闭
    assert.equal(DEFAULT_SETTINGS.memoryReminderWeekday, 0);
    assert.deepEqual([...DEFAULT_SETTINGS.scopeSessions], []);
    // 特殊提醒：默认空表（没有会话需要额外提醒）
    assert.deepEqual({ ...DEFAULT_SETTINGS.sessionExtras }, {});
    assert.equal(DEFAULT_SETTINGS.timeZone, 'Asia/Shanghai');
    // 核心插件（M2）：数据目录 + 四区注入开关 + A 区 token 预算
    assert.equal(DEFAULT_SETTINGS.coreDir, 'G:\\yanyan-workspace\\yanyan-core');
    assert.equal(DEFAULT_SETTINGS.coreInjectA, true);
    assert.equal(DEFAULT_SETTINGS.coreBStart, true);
    assert.equal(DEFAULT_SETTINGS.coreBWatermark, true);
    assert.equal(DEFAULT_SETTINGS.coreInjectC, true);
    assert.equal(DEFAULT_SETTINGS.coreABudgetTokens, 4096);
    // M9：收尾带起点默认 40（0 = 关）
    assert.equal(DEFAULT_SETTINGS.compactStartPercent, 40);
    // 2.4.0 的十四项 + 写长期记忆一档 + 加回来的两个勾 + 记忆库整理提醒 + 特殊提醒 = 十八项；
    // M2 再加核心六项 = 24 项；M8 加 modules = 25 项；M9 加 compactStartPercent = 26 项；
    // M10 加 compactMode / compactBackupDir = 28 项；再自加 compactReminderText = 29 项；
    // 换会话提醒四字段（rotateReminderMode/Days/Weekday/DayOfMonth）移除 = 25 项。
    // M14 加 skillToolsEnabled（单工具开关表）= 26 项。
    // 2026-12-22 联想 / 灵活注入加 7 项（recallModel/Url/Threshold/TopK/MaxChars/TimeoutMs/recallSources）= 33 项。
    // 2026-12-23 空闲心跳加 2 项（idleHeartbeatMinutes / idleHeartbeatSessions）= 35 项。
    // 2026-12-23 联想去双路：recallThreshold（1 项）换成 recallQuestionEnabled / recallThinkingEnabled /
    // recallQuestionThreshold / recallThinkingThreshold（4 项）= 38 项。
    // 2026-12-24 空闲心跳加高峰时段开关 idleHeartbeatPeakEnabled = 39 项。
    // 2026-12-25 加清理前保留对话原文的 compactTailCount / compactTailMaxChars = 41 项。
    // 2026-12-27 心跳提示自定义文案 idleHeartbeatText = 42 项。
    assert.equal(Object.keys(DEFAULT_SETTINGS).length, 42);
    assert.equal(DEFAULT_SETTINGS.modules['core-recall'], false, '联想模块默认关');
    assert.equal(DEFAULT_SETTINGS.modules['idle-heartbeat'], false, '空闲心跳模块默认关');
    assert.equal(DEFAULT_SETTINGS.idleHeartbeatMinutes, 10);
    assert.deepEqual([...DEFAULT_SETTINGS.idleHeartbeatSessions], []);
    assert.equal(DEFAULT_SETTINGS.idleHeartbeatPeakEnabled, false, '高峰时段也心跳默认不勾');
    assert.equal(DEFAULT_SETTINGS.idleHeartbeatText, '', '心跳提示默认留空 = 用内置文案');
    assert.deepEqual({ ...DEFAULT_SETTINGS.recallSources }, { d: true, handover: true, people: true, diary: true });
    assert.equal(DEFAULT_SETTINGS.recallModel, 'qwen3-embedding:0.6b');
    assert.equal(DEFAULT_SETTINGS.recallUrl, 'http://127.0.0.1:11434');
    assert.equal(DEFAULT_SETTINGS.recallQuestionEnabled, true);
    assert.equal(DEFAULT_SETTINGS.recallThinkingEnabled, true);
    assert.equal(DEFAULT_SETTINGS.recallQuestionThreshold, 0.50);
    assert.equal(DEFAULT_SETTINGS.recallThinkingThreshold, 0.70);
    assert.equal(DEFAULT_SETTINGS.recallTopK, 2);
    assert.equal(DEFAULT_SETTINGS.recallMaxChars, 600);
    assert.equal(DEFAULT_SETTINGS.recallTimeoutMs, 2500);
    assert.equal(DEFAULT_SETTINGS.compactMode, 'off');
    assert.equal(DEFAULT_SETTINGS.compactBackupDir, '');
    assert.equal(DEFAULT_SETTINGS.compactReminderText, '');
    assert.equal(DEFAULT_SETTINGS.compactTailCount, 6);
    assert.equal(DEFAULT_SETTINGS.compactTailMaxChars, 1500);
    // M8：模块开关默认全开（= 现状）；M9 加第 9 个 core-compact（默认 true）；M12 加第 10 个 skill-tools（默认 true）。
    assert.deepEqual(Object.keys(DEFAULT_SETTINGS.modules).sort(), [
      'aux-clock',
      'aux-reminders',
      'aux-state',
      'core-api',
      'core-compact',
      'core-recall',
      'core-tools',
      'core-wiring',
      'doctor',
      'idle-heartbeat',
      'skill-admin',
      'skill-tools',
    ]);
    assert.equal(Object.values(DEFAULT_SETTINGS.modules).filter((v) => v === true).length, 10);
    assert.equal(Object.values(DEFAULT_SETTINGS.modules).filter((v) => v !== true).length, 2);
    // M14/v3：单工具开关表由扩展登记，核心的出厂默认不再写死任何工具 id（空表 = 没覆盖时全开）
    assert.deepEqual({ ...DEFAULT_SETTINGS.skillToolsEnabled }, {});
    assert.deepEqual({ ...DEFAULT_SETTINGS.skillToolsEnabled }, { ...DEFAULT_SKILL_TOOLS_ENABLED });
    for (const gone of REMOVED_KEYS) {
      assert.equal(gone in DEFAULT_SETTINGS, false, `${gone} 应从出厂默认里删掉`);
    }
    // 2.6.0 的改名：新键在，2.5.0 的旧名已经不在默认对象里
    assert.equal('compactSoonHandoverEnabled' in DEFAULT_SETTINGS, true);
    assert.equal('nearlyFullHandoverEnabled' in DEFAULT_SETTINGS, true);
    assert.equal('compactSoonEnabled' in DEFAULT_SETTINGS, false);
    assert.equal('nearlyFullEnabled' in DEFAULT_SETTINGS, false);
  });

  test('非法小时数回落到 base', () => {
    for (const bad of [0, 169, -3, 'abc', '8', '', null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(
        normalizeSettings({ clockIntervalHours: bad }, BASE).clockIntervalHours,
        BASE.clockIntervalHours,
        `小时数 ${String(bad)} 应该回落`,
      );
    }
    // 合法数字照原样留下（允许小数）
    assert.equal(normalizeSettings({ clockIntervalHours: 12 }, BASE).clockIntervalHours, 12);
    assert.equal(normalizeSettings({ clockIntervalHours: 1.5 }, BASE).clockIntervalHours, 1.5);
  });

  test('三个百分比允许 0，越界钳制到 0–100', () => {
    // 0 是合法值：表示关闭这一档，不能再被钳成 1
    assert.equal(normalizeSettings({ handoverPercent: 0 }, BASE).handoverPercent, 0);
    // 负数钳到 0（关闭），100 以上钳到 100
    assert.equal(normalizeSettings({ handoverPercent: -20 }, BASE).handoverPercent, 0);
    assert.equal(normalizeSettings({ handoverPercent: 2.6 }, BASE).handoverPercent, 3);
    assert.equal(normalizeSettings({ nearlyFullPercent: 250 }, BASE).nearlyFullPercent, 100);
    assert.equal(normalizeSettings({ nearlyFullPercent: 101.4 }, BASE).nearlyFullPercent, 100);
    // 三档一起越界：负数都钳成 0（= 关），超 100 的钳成 100
    const out = normalizeSettings(
      { handoverPercent: -5, compactSoonPercent: 0, nearlyFullPercent: 1000 },
      BASE,
    );
    assert.deepEqual(ladderOf(out), [0, 0, 100]);
    assertLadder(out, '全部越界');
    // 非数字不算越界，按非法回落到 base
    for (const bad of ['50', null, undefined, Number.NaN, {}, []]) {
      assert.equal(
        normalizeSettings({ handoverPercent: bad }, BASE).handoverPercent,
        BASE.handoverPercent,
        `百分比 ${String(bad)} 应该回落`,
      );
    }
  });

  test('0/0/0 合法：三档全关', () => {
    const out = normalizeSettings(
      { handoverPercent: 0, compactSoonPercent: 0, nearlyFullPercent: 0 },
      BASE,
    );
    assert.deepEqual(ladderOf(out), [0, 0, 0]);
    assertLadder(out, '三档全关');
    // 三个都传 0 时不会被任何钳制 / 撑开逻辑改成非 0
    for (const value of ladderOf(out)) assert.equal(value, 0);
  });

  test('50/0/90 合法：0 的档被跳过，不参与递增', () => {
    const out = normalizeSettings(
      { handoverPercent: 50, compactSoonPercent: 0, nearlyFullPercent: 90 },
      BASE,
    );
    assert.deepEqual(ladderOf(out), [50, 0, 90]);
    assertLadder(out, '中间档关闭');

    // 单档 0 时其它两档原样保留，不会被重排
    const cases = [
      [{ handoverPercent: 0, compactSoonPercent: 70, nearlyFullPercent: 90 }, [0, 70, 90]],
      [{ handoverPercent: 40, compactSoonPercent: 0, nearlyFullPercent: 85 }, [40, 0, 85]],
      [{ handoverPercent: 40, compactSoonPercent: 65, nearlyFullPercent: 0 }, [40, 65, 0]],
    ];
    for (const [input, expected] of cases) {
      const out = normalizeSettings(input, BASE);
      assert.deepEqual(ladderOf(out), expected, `${JSON.stringify(input)} 应原样保留`);
    }
  });

  test('0/70/50 不合法：大于 0 的档被重排成递增', () => {
    // 0 的交接档跳过，剩下 70 / 50 两档都开着但不递增 → 20 的顺序被纠正成 50 / 70
    const out = normalizeSettings(
      { handoverPercent: 0, compactSoonPercent: 70, nearlyFullPercent: 50 },
      BASE,
    );
    assert.deepEqual(ladderOf(out), [0, 50, 70]);
    assert.equal(out.handoverPercent, 0, '0 的档必须保持 0，不能被排进阶梯');
    assertLadder(out, '0/70/50');
    // 两档相等时也撑开
    assert.deepEqual(
      ladderOf(normalizeSettings({ handoverPercent: 0, compactSoonPercent: 70, nearlyFullPercent: 70 }, BASE)),
      [0, 70, 71],
    );
    // 顶格两档相等：从 100 往回压
    assert.deepEqual(
      ladderOf(normalizeSettings({ handoverPercent: 0, compactSoonPercent: 100, nearlyFullPercent: 100 }, BASE)),
      [0, 99, 100],
    );
  });

  test('三档非递增被修正成递增', () => {
    // 倒序：按 handover < compactSoon < nearlyFull 的顺序重排
    assert.deepEqual(
      ladderOf(normalizeSettings({ handoverPercent: 90, compactSoonPercent: 50, nearlyFullPercent: 75 }, BASE)),
      [50, 75, 90],
    );
    // 全相等：从低到高各加 1 撑开，只加必要的量，不改原值高低
    const allSame = normalizeSettings(
      { handoverPercent: 90, compactSoonPercent: 90, nearlyFullPercent: 90 },
      BASE,
    );
    assert.deepEqual(ladderOf(allSame), [90, 91, 92]);
    // 贴底相等：从 1 开始排
    const allOne = normalizeSettings(
      { handoverPercent: 1, compactSoonPercent: 1, nearlyFullPercent: 1 },
      BASE,
    );
    assert.deepEqual(ladderOf(allOne), [1, 2, 3]);
    // 只有两档相等
    const pair = normalizeSettings(
      { handoverPercent: 80, compactSoonPercent: 80, nearlyFullPercent: 90 },
      BASE,
    );
    assert.deepEqual(ladderOf(pair), [80, 81, 90]);
    // 乱序 + 越界 + 0 混在一起也要收敛（0 的档保持 0，大于 0 的仍递增）
    for (const input of [
      { handoverPercent: 100, compactSoonPercent: 100, nearlyFullPercent: 100 },
      { handoverPercent: 99, compactSoonPercent: 100, nearlyFullPercent: 100 },
      { handoverPercent: 0, compactSoonPercent: 100, nearlyFullPercent: 0 },
      { handoverPercent: 75, compactSoonPercent: 75, nearlyFullPercent: 75 },
      { handoverPercent: 0, compactSoonPercent: 30, nearlyFullPercent: 30 },
      { handoverPercent: 1, compactSoonPercent: 0, nearlyFullPercent: 1 },
    ]) {
      assertLadder(normalizeSettings(input, BASE), JSON.stringify(input));
    }
  });

  test('换会话提醒四字段已彻底移除：不在默认/规整结果里，历史设置残留的旧值自然忽略；记忆库整理提醒仍保留', () => {
    for (const key of ['rotateReminderMode', 'rotateReminderDays', 'rotateReminderWeekday', 'rotateReminderDayOfMonth']) {
      assert.equal(key in DEFAULT_SETTINGS, false, `${key} 应从出厂默认里删掉`);
    }
    // 输入/旧 base 里带着旧值 → 不报错、不出现在规整结果里
    const legacyBase = {
      ...BASE,
      rotateReminderMode: 'weekly',
      rotateReminderDays: 7,
      rotateReminderWeekday: 6,
      rotateReminderDayOfMonth: 1,
    };
    const out = normalizeSettings(
      {
        rotateReminderMode: 'monthly',
        rotateReminderDays: 30,
        rotateReminderWeekday: 5,
        rotateReminderDayOfMonth: 2,
        memoryReminderWeekday: 3,
      },
      legacyBase,
    );
    for (const key of ['rotateReminderMode', 'rotateReminderDays', 'rotateReminderWeekday', 'rotateReminderDayOfMonth']) {
      assert.equal(key in out, false, `${key} 不应出现在规整结果里`);
    }
    assert.equal(out.memoryReminderWeekday, 3, '记忆库整理提醒的字段照旧规整');
    // 只有旧字段、其它都没给 → 不抛错
    const onlyOld = normalizeSettings({ rotateReminderMode: 'weekly', rotateReminderDays: 7 }, BASE);
    assert.equal(onlyOld.memoryReminderWeekday, BASE.memoryReminderWeekday);
    assert.equal('rotateReminderMode' in onlyOld, false);
  });

  test('记忆库整理提醒：-1 = 关闭，0–6 = 周几，非法回落', () => {
    // -1 合法（关闭）
    assert.equal(normalizeSettings({ memoryReminderWeekday: -1 }, BASE).memoryReminderWeekday, -1);
    // 0 = 周日 … 6 = 周六
    for (let weekday = 0; weekday <= 6; weekday += 1) {
      assert.equal(
        normalizeSettings({ memoryReminderWeekday: weekday }, BASE).memoryReminderWeekday,
        weekday,
      );
    }
    // 越界 / 非数字回落 base（BASE 里是 2）
    for (const bad of [-2, 7, 8, '6', null, {}, []]) {
      assert.equal(
        normalizeSettings({ memoryReminderWeekday: bad }, BASE).memoryReminderWeekday,
        BASE.memoryReminderWeekday,
        `记忆库星期 ${String(bad)} 应该回落`,
      );
    }
    // 小数按四舍五入取整后再判区间
    assert.equal(normalizeSettings({ memoryReminderWeekday: 1.4 }, BASE).memoryReminderWeekday, 1);
    // 换会话提醒已移除：带上旧 rotateReminderWeekday 也不影响记忆库星期、也不进结果
    const out = normalizeSettings(
      { memoryReminderWeekday: -1, rotateReminderWeekday: 0 },
      { ...BASE, rotateReminderWeekday: 6 },
    );
    assert.equal(out.memoryReminderWeekday, -1);
    assert.equal('rotateReminderWeekday' in out, false);
  });

  test('生效范围 scopeSessions：去空白、去空串、去重，非数组回落 base', () => {
    // 默认空数组 = 所有会话
    assert.deepEqual([...DEFAULT_SETTINGS.scopeSessions], []);
    // 空数组是合法值，不回落 base
    assert.deepEqual(normalizeSettings({ scopeSessions: [] }, BASE).scopeSessions, []);
    // 单值照留
    assert.deepEqual(
      normalizeSettings({ scopeSessions: ['session-x'] }, BASE).scopeSessions,
      ['session-x'],
    );
    // 去首尾空白、去空串、去重、丢掉非字符串，保持出现顺序
    assert.deepEqual(
      normalizeSettings(
        { scopeSessions: ['  session-a  ', '', '   ', 'session-a', 123, null, 'session-b'] },
        BASE,
      ).scopeSessions,
      ['session-a', 'session-b'],
    );
    // 非数组回落 base
    for (const bad of ['session-a', null, undefined, 42, {}, true]) {
      assert.deepEqual(
        normalizeSettings({ scopeSessions: bad }, BASE).scopeSessions,
        ['base-session'],
        `生效范围 ${String(bad)} 应该回落`,
      );
    }
    // 返回的是新数组，不改入参
    const input = ['  a  ', 'a', 'b'];
    const out = normalizeSettings({ scopeSessions: input }, BASE);
    assert.notEqual(out.scopeSessions, input);
    assert.deepEqual(input, ['  a  ', 'a', 'b']);
    assert.deepEqual(out.scopeSessions, ['a', 'b']);
    // 只认正好叫 scopeSessions 的键：拼错（少个 s）的未知键不影响结果，交给 base 兜底
    assert.deepEqual(
      normalizeSettings({ scopeSession: ['typo-session'] }, BASE).scopeSessions,
      ['base-session'],
    );
  });

  test('特殊提醒 sessionExtras：对象校验、字符串/数组都收、空对象合法、坏值回落', () => {
    // 出厂默认空表
    assert.deepEqual({ ...DEFAULT_SETTINGS.sessionExtras }, {});
    // 数组与单字符串都收，逐项 trim、去空；空键 / 全空文本的键丢掉
    assert.deepEqual(
      normalizeSettings(
        {
          sessionExtras: {
            '  session-a  ': [' 群聊注意 ', '', '  '],
            'session-b': '一句提醒',
            '': ['空键丢掉'],
            'session-c': ['', '  '],
          },
        },
        BASE,
      ).sessionExtras,
      { 'session-a': ['群聊注意'], 'session-b': ['一句提醒'] },
    );
    // 空对象是合法值 = 没有特殊提醒
    assert.deepEqual(normalizeSettings({ sessionExtras: {} }, BASE).sessionExtras, {});
    // 非法值回落 base（BASE 没有这一项 → 出厂默认空表）
    for (const bad of [null, undefined, [], 'x', 42, true, new Date()]) {
      assert.deepEqual(
        normalizeSettings({ sessionExtras: bad }, BASE).sessionExtras,
        {},
        `特殊提醒 ${String(bad)} 应该回落`,
      );
    }
    // 结果不共享入参的数组
    const input = { 'session-a': ['x'] };
    const out = normalizeSettings({ sessionExtras: input }, BASE).sessionExtras;
    assert.notEqual(out['session-a'], input['session-a']);
    input['session-a'].push('y');
    assert.deepEqual(out['session-a'], ['x']);
  });

  test('sessionExtrasFor：完整 id 与前缀命中，其它会话不命中', () => {
    const extras = { 'session-aa': ['A', 'A2'], 'session-bb': ['B'] };
    assert.deepEqual(sessionExtrasFor(extras, 'session-aa'), ['A', 'A2']);
    assert.deepEqual(sessionExtrasFor(extras, 'session-aa-1234'), ['A', 'A2'], '前缀应该命中');
    assert.deepEqual(sessionExtrasFor(extras, 'session-cc'), []);
    assert.deepEqual(sessionExtrasFor(extras, ''), []);
    // 不是普通对象 → 空数组（宿主读坏配置时不要抛）
    for (const bad of [null, undefined, [], 'x', 42]) {
      assert.deepEqual(sessionExtrasFor(bad, 'session-aa'), []);
    }
  });

  test('inScope：空数组 = 不过滤（所有会话都生效）', () => {
    for (const id of ['session-1', 'unknown', '', 'Session-A']) {
      assert.equal(inScope([], id), true, `空范围应该放行 ${JSON.stringify(id)}`);
    }
    // 非数组也当“没设范围”：这是宿主读坏配置时的兜底，宁可多注入也不要静默失效
    for (const bad of [null, undefined, 'session-1', {}, 42]) {
      assert.equal(inScope(bad, 'session-1'), true, `范围 ${String(bad)} 应该放行`);
    }
  });

  test('inScope：精确匹配与前缀匹配', () => {
    const scope = ['session-3df4e987', 'session-b'];
    // 完全相等
    assert.equal(inScope(scope, 'session-3df4e987'), true);
    assert.equal(inScope(scope, 'session-b'), true);
    // 以某一项开头（只填前缀也能生效）
    assert.equal(inScope(scope, 'session-3df4e987-extra'), true);
    assert.equal(inScope(scope, 'session-b-2026'), true);
    // 范围项自带前后空白也认（手改 JSON 常见）
    assert.equal(inScope(['  session-c  '], 'session-c-1'), true);
  });

  test('inScope：不匹配就跳过（只看前缀，不做子串）', () => {
    const scope = ['session-3df4e987'];
    // 前缀不对
    assert.equal(inScope(scope, 'session-aaaaaaaa'), false);
    assert.equal(inScope(scope, 'other-session-3df4e987'), false);
    // 前缀比会话 id 长
    assert.equal(inScope(['session-3df4e987-extra'], 'session-3df4e987'), false);
    // 大小写不同不算命中
    assert.equal(inScope(['Session-3DF4E987'], 'session-3df4e987'), false);
    // 空串项 / 非字符串项跳过：否则 '' 是所有字符串的前缀，范围会被废掉
    assert.equal(inScope(['', '   ', 42, null], 'session-any'), false);
    // 未知会话 id（宿主拿不到 header.id 时是 'unknown'）也不会命中具体前缀
    assert.equal(inScope(scope, 'unknown'), false);
  });

  test('非绝对路径的时钟文件回落到 base', () => {
    for (const bad of ['clock.md', '', '   ', 'C:relative.md', '\\\\server\\share\\clock.md', 42, null]) {
      assert.equal(
        normalizeSettings({ clockFile: bad }, BASE).clockFile,
        BASE.clockFile,
        `路径 ${String(bad)} 应该回落`,
      );
    }
    assert.equal(normalizeSettings({ clockFile: 'D:\\x\\clock.md' }, BASE).clockFile, 'D:\\x\\clock.md');
    assert.equal(normalizeSettings({ clockFile: '/tmp/clock.md' }, BASE).clockFile, '/tmp/clock.md');
  });

  test('非法时区回落到 base', () => {
    for (const bad of ['Mars/Phobos', '', 'not a zone', 123, null]) {
      assert.equal(
        normalizeSettings({ timeZone: bad }, BASE).timeZone,
        BASE.timeZone,
        `时区 ${String(bad)} 应该回落`,
      );
    }
    assert.equal(normalizeSettings({ timeZone: 'UTC' }, BASE).timeZone, 'UTC');
  });

  test('非布尔 injectPerTurn 回落到 base', () => {
    assert.equal(normalizeSettings({ injectPerTurn: 'false' }, BASE).injectPerTurn, true);
    assert.equal(normalizeSettings({ injectPerTurn: 0 }, BASE).injectPerTurn, true);
    assert.equal(normalizeSettings({ injectPerTurn: false }, BASE).injectPerTurn, false);
  });

  test('三个「写交接」勾：默认 true，非布尔回落 base，真布尔照收', () => {
    for (const key of CHECK_KEYS) {
      // 出厂默认 true
      assert.equal(DEFAULT_SETTINGS[key], true, `${key} 出厂默认应为 true`);
      // 输入里是合法布尔就用输入（两个方向都要能分开）
      assert.equal(normalizeSettings({ [key]: true }, BASE)[key], true, `${key}=true 应保留`);
      assert.equal(
        normalizeSettings({ [key]: false }, { ...BASE, [key]: true })[key],
        false,
        `${key}=false 应保留`,
      );
      // 非布尔一律回落 base（BASE 里是 false，能证明不是回落到默认 true）
      for (const bad of ['true', 'false', 1, 0, null, undefined, {}, [], Number.NaN]) {
        assert.equal(
          normalizeSettings({ [key]: bad }, BASE)[key],
          BASE[key],
          `${key}=${String(bad)} 应该回落 base`,
        );
      }
      // base 也没有合法布尔时回落到出厂默认 true
      assert.equal(normalizeSettings({ [key]: 'yes' }, {})[key], true, `${key} 应回落默认 true`);
      // 只动自己那一项：另外两个勾、读数、四档百分比都不受牵连
      const allOn = { ...BASE, ...Object.fromEntries(CHECK_KEYS.map((k) => [k, true])) };
      const out = normalizeSettings({ [key]: false }, allOn);
      assert.equal(out[key], false);
      for (const other of CHECK_KEYS) {
        if (other !== key) assert.equal(out[other], true, `${key} 关掉不该影响 ${other}`);
      }
      assert.equal(out.injectPerTurn, true);
      assert.equal(out.ledgerPercent, 0, 'ledgerPercent 停用固定 0');
      assert.deepEqual(ladderOf(out), ladderOf(normalizeSettings({}, allOn)));
    }
  });

  test('compactSoonHandoverEnabled / nearlyFullHandoverEnabled 非布尔回落（2.6.0 改名）', () => {
    // 2.5.0 的旧名不在结果里（静默忽略，见稍后的旧键用例），这里只看改名后的两个新键
    for (const key of ['compactSoonHandoverEnabled', 'nearlyFullHandoverEnabled']) {
      // 典型手改：字符串 "false" / "true" / 数字 0 / 1 / null 都不算布尔，回落 base（BASE 里是 false）
      for (const bad of ['false', 'true', '0', 0, 1, null, undefined, {}, [], Number.NaN]) {
        assert.equal(
          normalizeSettings({ [key]: bad }, BASE)[key],
          BASE[key],
          `${key}=${String(bad)} 应回落 base（BASE 里是 false）`,
        );
      }
      // base 也没有合法布尔时回落出厂默认 true
      assert.equal(normalizeSettings({ [key]: 'yes' }, {})[key], true, `${key} 应回落默认 true`);
      // 真布尔两个方向都认
      assert.equal(normalizeSettings({ [key]: true }, BASE)[key], true);
      assert.equal(
        normalizeSettings({ [key]: false }, { ...BASE, [key]: true })[key],
        false,
      );
    }
  });

  test('handoverTemplateEnabled 单独验：非布尔回落（改名自 templateEnabled）', () => {
    // 典型手改：字符串 "false" / 数字 0 / null 都不算关，回落 base（BASE 里是 false）
    for (const bad of ['false', '0', 0, 1, null, undefined, NaN]) {
      assert.equal(
        normalizeSettings({ handoverTemplateEnabled: bad }, BASE).handoverTemplateEnabled,
        BASE.handoverTemplateEnabled,
        `handoverTemplateEnabled=${String(bad)} 应回落 base`,
      );
    }
    // 真布尔两个方向都认
    assert.equal(normalizeSettings({ handoverTemplateEnabled: true }, BASE).handoverTemplateEnabled, true);
    assert.equal(
      normalizeSettings({ handoverTemplateEnabled: false }, { ...BASE, handoverTemplateEnabled: true })
        .handoverTemplateEnabled,
      false,
    );
    // base 也没有合法值时回落出厂默认 true
    assert.equal(
      normalizeSettings({ handoverTemplateEnabled: 'no' }, {}).handoverTemplateEnabled,
      true,
    );
  });

  test('ledgerPercent 停用：任何输入都规整为 0，不影响三档', () => {
    // 2026-12-19：写长期记忆档停用。默认 0；输入里残留的 59 / 其他值也一律当关（0）。
    for (const value of [0, 59, 100, -30, 250, 70.6, '70', null, undefined, Number.NaN, {}, []]) {
      assert.equal(
        normalizeSettings({ ledgerPercent: value }, BASE).ledgerPercent,
        0,
        `ledgerPercent=${String(value)} 应被规整为 0（停用）`,
      );
    }
    assert.equal(DEFAULT_SETTINGS.ledgerPercent, 0);
    // base 里残留 59 / 30 也一样当关
    assert.equal(normalizeSettings({}, { ...BASE, ledgerPercent: 59 }).ledgerPercent, 0);
    // 三档不受它影响
    assert.deepEqual(ladderOf(normalizeSettings({ ledgerPercent: 100 }, BASE)), [40, 65, 85]);
    // 三档全关时 ledger 也不会因为输入 70 而打开
    const onlyLedger = normalizeSettings(
      { handoverPercent: 0, compactSoonPercent: 0, nearlyFullPercent: 0, ledgerPercent: 70 },
      BASE,
    );
    assert.deepEqual(ladderOf(onlyLedger), [0, 0, 0]);
    assert.equal(onlyLedger.ledgerPercent, 0);
  });

  test('三档各自关闭互不影响', () => {
    const allOn = {
      ...BASE,
      handoverPercent: 50,
      compactSoonPercent: 75,
      nearlyFullPercent: 90,
      ledgerPercent: 50,
      handoverTemplateEnabled: true,
      compactSoonHandoverEnabled: true,
      nearlyFullHandoverEnabled: true,
    };
    const baseline = normalizeSettings({}, allOn);
    // 每次只动一项：只有它自己变，其余各项（含读数、时钟）原样
    const cases = [
      [{ handoverPercent: 0 }, 'handoverPercent'],
      [{ compactSoonHandoverEnabled: false }, 'compactSoonHandoverEnabled'],
      [{ nearlyFullHandoverEnabled: false }, 'nearlyFullHandoverEnabled'],
    ];
    for (const [patch, key] of cases) {
      const out = normalizeSettings(patch, allOn);
      assert.notEqual(out[key], baseline[key], `${key} 应该真的变了`);
      for (const other of Object.keys(baseline)) {
        if (other === key) continue;
        assert.deepEqual(out[other], baseline[other], `${key} 改动不该影响 ${other}`);
      }
      assert.equal(out.injectPerTurn, true);
      assert.equal(out.clockIntervalHours, baseline.clockIntervalHours);
    }
  });

  test('旧键 templateEnabled / ledgerReminderEnabled / handoverEnabled / 2.5.0 旧名被静默忽略', () => {
    // 三个「写交接」勾在 base 里都开着，才能看出旧键的 false 没顺手把新键关掉
    const allOnBase = {
      ...BASE,
      handoverTemplateEnabled: true,
      compactSoonHandoverEnabled: true,
      nearlyFullHandoverEnabled: true,
    };
    const out = normalizeSettings(
      {
        // 2.4.0 的旧键（templateEnabled 已改名，ledgerReminderEnabled 被 ledgerPercent 取代）
        templateEnabled: false,
        ledgerReminderEnabled: false,
        // 更老的旧开关
        handoverEnabled: false,
        // 2.5.0 的旧名：2.6.0 改成 compactSoonHandoverEnabled / nearlyFullHandoverEnabled
        compactSoonEnabled: false,
        nearlyFullEnabled: false,
        handoverPercent: 50,
      },
      allOnBase,
    );
    for (const gone of REMOVED_KEYS) {
      assert.equal(gone in out, false, `${gone} 不该出现在规整结果里`);
      assert.equal(out[gone], undefined);
    }
    // 旧键的 false 不会顺手把新键关掉：三个勾按 base 回落，四档按 base / 输入走
    assert.equal(out.handoverTemplateEnabled, allOnBase.handoverTemplateEnabled);
    assert.equal(out.compactSoonHandoverEnabled, allOnBase.compactSoonHandoverEnabled);
    assert.equal(out.nearlyFullHandoverEnabled, allOnBase.nearlyFullHandoverEnabled);
    assert.equal(out.ledgerPercent, 0, '停用后残留的 ledgerPercent 也被规整为 0');
    // 三档本身也不受旧开关影响：交接 50 照收，另外两档回落 base 的 65 / 85
    assert.deepEqual(ladderOf(out), [50, 65, 85]);
    // 只显式传 0 才关档
    const withZero = normalizeSettings({ handoverEnabled: false, handoverPercent: 0 }, allOnBase);
    assert.deepEqual(ladderOf(withZero), [0, 65, 85]);
    // 老设置文件（2.4.0 / 2.5.0 写的）里残留这些键也能直接读回来：不报错、不回到结果里
    const legacyFile = join(workDir, 'legacy-2.4.json');
    writeFileSync(
      legacyFile,
      JSON.stringify({
        templateEnabled: false,
        ledgerReminderEnabled: false,
        compactSoonEnabled: false,
        nearlyFullEnabled: false,
        handoverPercent: 55,
      }),
      'utf8',
    );
    const legacy = readSettings(legacyFile, BASE);
    assert.equal(legacy.handoverPercent, 55);
    for (const gone of REMOVED_KEYS) {
      assert.equal(gone in legacy, false, `${gone} 不该出现在读回的结果里`);
    }
    // 读老文件时，旧键的 false 不会把改名后的两个新勾关掉：回落到 base（这里是 false）
    // 或出厂默认 true，但不是「被旧键带成 false」的假象——单独用默认 base 验一次
    const legacyDefault = readSettings(legacyFile);
    assert.equal(legacyDefault.compactSoonHandoverEnabled, DEFAULT_SETTINGS.compactSoonHandoverEnabled);
    assert.equal(legacyDefault.nearlyFullHandoverEnabled, DEFAULT_SETTINGS.nearlyFullHandoverEnabled);
  });

  test('旧的 thresholds 数组被忽略，不影响新键', () => {
    const out = normalizeSettings({ thresholds: [10, 20], clockIntervalHours: 9 }, BASE);
    assert.equal(out.clockIntervalHours, 9);
    assert.equal(out.handoverPercent, BASE.handoverPercent);
    assert.equal(out.compactSoonPercent, BASE.compactSoonPercent);
    assert.equal(out.nearlyFullPercent, BASE.nearlyFullPercent);
    assert.equal('thresholds' in out, false);
  });

  test('返回新对象且不修改入参', () => {
    const input = {
      clockIntervalHours: 8,
      clockFile: '/a/clock.md',
      handoverPercent: 85,
      compactSoonPercent: 20,
      nearlyFullPercent: 60,
    };
    const snapshot = { ...input };
    const out = normalizeSettings(input, BASE);
    assert.notEqual(out, input);
    assert.deepEqual(input, snapshot);
    assert.deepEqual(ladderOf(out), [20, 60, 85]);
  });

  test('坏 JSON 返回 null', () => {
    const file = join(workDir, 'broken.json');
    writeFileSync(file, '{ 这不是 JSON', 'utf8');
    assert.equal(readSettings(file), null);
    // 坏 JSON 时宿主会保留上一份好配置，这里只验读不抛
    writeFileSync(file, '', 'utf8');
    assert.equal(readSettings(file), null);
  });

  test('文件不存在返回 null', () => {
    assert.equal(readSettings(join(workDir, 'missing.json')), null);
    assert.equal(readSettings(join(workDir, 'no-such-dir', 'missing.json')), null);
  });

  test('写入后能读回，且末尾有换行、UTF-8 正常', () => {
    const file = join(workDir, 'roundtrip.json');
    const value = {
      scopeSessions: ['session-a', 'session-b'],
      sessionExtras: { 'session-a': ['群里注意'] },
      clockFile: 'D:\\砚砚\\report-cache\\clock.md',
      clockIntervalHours: 12,
      injectPerTurn: false,
      handoverPercent: 0,
      handoverTemplateEnabled: false,
      compactSoonPercent: 60,
      compactSoonHandoverEnabled: false,
      nearlyFullPercent: 90,
      nearlyFullHandoverEnabled: true,
      ledgerPercent: 0,
      memoryReminderWeekday: 4,
      timeZone: 'UTC',
      coreDir: 'D:\\砚砚\\yanyan-core',
      coreInjectA: false,
      coreBStart: false,
      coreBWatermark: false,
      coreInjectC: false,
      coreABudgetTokens: 2048,
      // M9：收尾带起点（非默认值，验证能原样写回/读回）
      compactStartPercent: 55,
      // M10：压缩模式与备份目录（非默认值）
      compactMode: 'live',
      compactBackupDir: 'D:\\砚砚\\backup\\sessions',
      compactReminderText: '自定义收尾提醒：先把没做完的写进待办，再清。',
      compactTailCount: 4,
      compactTailMaxChars: 900,
      // M8：规整后的设置总是带 modules（缺省全开），写进去的这份要跟读回的规整结果一致
      modules: { ...DEFAULT_SETTINGS.modules },
      // M14：单工具开关（非默认值，验证能原样写回 / 读回）
      skillToolsEnabled: {
        market_quote: true,
        contact_sheet: false,
        meme_lookup: true,
        comfy_il: true,
        comfy_anima: true,
        comfy_moss: true,
      },
      // 2026-12-22 联想 / 灵活注入（非默认值，验证能原样写回 / 读回）
      recallSources: { d: true, handover: false, people: true, diary: false },
      recallModel: 'qwen3-embedding:0.6b',
      recallUrl: 'http://127.0.0.1:11434',
      recallQuestionEnabled: true,
      recallThinkingEnabled: false,
      recallQuestionThreshold: 0.62,
      recallThinkingThreshold: 0.71,
      recallTopK: 3,
      recallMaxChars: 800,
      recallTimeoutMs: 3000,
      // 2026-12-23 空闲心跳（非默认值，验证能原样写回 / 读回）
      idleHeartbeatMinutes: 7,
      idleHeartbeatSessions: ['session-a'],
      idleHeartbeatPeakEnabled: true,
      idleHeartbeatText: '自定义心跳提醒：醒一醒，想做什么自己定。',
    };
    writeSettings(file, value);
    const raw = readFileSync(file, 'utf8');
    assert.ok(raw.endsWith('\n'), '文件末尾应有换行');
    assert.ok(raw.includes('砚砚'), '中文路径应按 UTF-8 原样写入');
    assert.deepEqual(readSettings(file), value);
  });

  test('读文件时会顺带规整（不改文件本身）', () => {
    const file = join(workDir, 'messy.json');
    writeFileSync(
      file,
      JSON.stringify({
        thresholds: [10, 20],
        handoverPercent: 80,
        compactSoonPercent: 20,
        rotateReminderMode: 'yearly',
        rotateReminderDays: 999,
        rotateReminderWeekday: 9,
        rotateReminderDayOfMonth: 40,
        scopeSessions: ['  s1  ', 's1', '', 42, 's2'],
        clockIntervalHours: 999,
      }),
      'utf8',
    );
    assert.deepEqual(readSettings(file), {
      scopeSessions: ['s1', 's2'],
      sessionExtras: { ...DEFAULT_SETTINGS.sessionExtras },
      clockFile: DEFAULT_SETTINGS.clockFile,
      clockIntervalHours: DEFAULT_SETTINGS.clockIntervalHours,
      injectPerTurn: DEFAULT_SETTINGS.injectPerTurn,
      handoverPercent: 20,
      handoverTemplateEnabled: DEFAULT_SETTINGS.handoverTemplateEnabled,
      compactSoonPercent: 80,
      compactSoonHandoverEnabled: DEFAULT_SETTINGS.compactSoonHandoverEnabled,
      nearlyFullPercent: DEFAULT_SETTINGS.nearlyFullPercent,
      nearlyFullHandoverEnabled: DEFAULT_SETTINGS.nearlyFullHandoverEnabled,
      ledgerPercent: DEFAULT_SETTINGS.ledgerPercent,
      memoryReminderWeekday: DEFAULT_SETTINGS.memoryReminderWeekday,
      timeZone: DEFAULT_SETTINGS.timeZone,
      coreDir: DEFAULT_SETTINGS.coreDir,
      coreInjectA: DEFAULT_SETTINGS.coreInjectA,
      coreBStart: DEFAULT_SETTINGS.coreBStart,
      coreBWatermark: DEFAULT_SETTINGS.coreBWatermark,
      coreInjectC: DEFAULT_SETTINGS.coreInjectC,
      coreABudgetTokens: DEFAULT_SETTINGS.coreABudgetTokens,
      compactStartPercent: DEFAULT_SETTINGS.compactStartPercent,
      compactMode: DEFAULT_SETTINGS.compactMode,
      compactBackupDir: DEFAULT_SETTINGS.compactBackupDir,
      compactReminderText: DEFAULT_SETTINGS.compactReminderText,
      compactTailCount: DEFAULT_SETTINGS.compactTailCount,
      compactTailMaxChars: DEFAULT_SETTINGS.compactTailMaxChars,
      modules: { ...DEFAULT_SETTINGS.modules },
      skillToolsEnabled: { ...DEFAULT_SETTINGS.skillToolsEnabled },
      recallSources: { ...DEFAULT_SETTINGS.recallSources },
      recallModel: DEFAULT_SETTINGS.recallModel,
      recallUrl: DEFAULT_SETTINGS.recallUrl,
      recallQuestionEnabled: DEFAULT_SETTINGS.recallQuestionEnabled,
      recallThinkingEnabled: DEFAULT_SETTINGS.recallThinkingEnabled,
      recallQuestionThreshold: DEFAULT_SETTINGS.recallQuestionThreshold,
      recallThinkingThreshold: DEFAULT_SETTINGS.recallThinkingThreshold,
      recallTopK: DEFAULT_SETTINGS.recallTopK,
      recallMaxChars: DEFAULT_SETTINGS.recallMaxChars,
      recallTimeoutMs: DEFAULT_SETTINGS.recallTimeoutMs,
      idleHeartbeatMinutes: DEFAULT_SETTINGS.idleHeartbeatMinutes,
      idleHeartbeatSessions: [...DEFAULT_SETTINGS.idleHeartbeatSessions],
      idleHeartbeatPeakEnabled: DEFAULT_SETTINGS.idleHeartbeatPeakEnabled,
      idleHeartbeatText: DEFAULT_SETTINGS.idleHeartbeatText,
    });
  });

  test('读文件时 0 被保留（不会被当成没填）', () => {
    const file = join(workDir, 'zero.json');
    writeFileSync(
      file,
      JSON.stringify({
        handoverPercent: 0,
        compactSoonPercent: 0,
        nearlyFullPercent: 0,
        ledgerPercent: 0,
      }),
      'utf8',
    );
    const loaded = readSettings(file, BASE);
    assert.deepEqual(ladderOf(loaded), [0, 0, 0]);
    assert.equal(loaded.ledgerPercent, 0, '写长期记忆的 0 也要原样保留');
    assert.equal(loaded.clockFile, BASE.clockFile, '其它项仍按 base 兜底');
  });

  test('M2 核心配置：coreDir 只认绝对路径，四个开关认布尔，预算认 >=1 的数字', () => {
    // 缺省全部用出厂默认
    const out = normalizeSettings({}, BASE);
    assert.equal(out.coreDir, DEFAULT_SETTINGS.coreDir);
    assert.equal(out.coreInjectA, true);
    assert.equal(out.coreBStart, true);
    assert.equal(out.coreBWatermark, true);
    assert.equal(out.coreInjectC, true);
    assert.equal(out.coreABudgetTokens, 4096);

    // 合法输入照用（coreDir 去首尾空白；预算取整）
    const custom = normalizeSettings(
      {
        coreDir: ' E:\\core\\data ',
        coreInjectA: false,
        coreBStart: false,
        coreBWatermark: false,
        coreInjectC: false,
        coreABudgetTokens: 1024.6,
      },
      BASE,
    );
    assert.equal(custom.coreDir, 'E:\\core\\data');
    assert.equal(custom.coreInjectA, false);
    assert.equal(custom.coreBStart, false);
    assert.equal(custom.coreBWatermark, false);
    assert.equal(custom.coreInjectC, false);
    assert.equal(custom.coreABudgetTokens, 1025);

    // 非法值回落 base（BASE 没有核心键 → 出厂默认）
    for (const bad of [undefined, null, 'true', 1, 0, 'yes', []]) {
      const normalized = normalizeSettings(
        { coreInjectA: bad, coreBStart: bad, coreBWatermark: bad, coreInjectC: bad },
        BASE,
      );
      assert.equal(normalized.coreInjectA, true, `coreInjectA=${String(bad)} 应回落`);
      assert.equal(normalized.coreBStart, true);
      assert.equal(normalized.coreBWatermark, true);
      assert.equal(normalized.coreInjectC, true);
    }

    // base 里合法就回落 base（而不是出厂默认）；相对路径 / 非法预算也回落 base
    const baseWithCore = {
      ...BASE,
      coreDir: 'F:\\base\\core',
      coreInjectA: false,
      coreBStart: false,
      coreBWatermark: false,
      coreInjectC: false,
      coreABudgetTokens: 512,
    };
    const fromBase = normalizeSettings(
      {
        coreDir: 'relative\\path',
        coreInjectA: 'x',
        coreBStart: 'x',
        coreBWatermark: 'x',
        coreInjectC: 'x',
        coreABudgetTokens: 'big',
      },
      baseWithCore,
    );
    assert.equal(fromBase.coreDir, 'F:\\base\\core');
    assert.equal(fromBase.coreInjectA, false);
    assert.equal(fromBase.coreBStart, false);
    assert.equal(fromBase.coreBWatermark, false);
    assert.equal(fromBase.coreInjectC, false);
    assert.equal(fromBase.coreABudgetTokens, 512);

    // 预算：0 / 负数 / 字符串 / 非有限数字非法（回落默认）；>=1 的有限数字合法
    for (const bad of [0, -1, 0.6, '4096', null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(
        normalizeSettings({ coreABudgetTokens: bad }, BASE).coreABudgetTokens,
        4096,
        `预算 ${String(bad)} 应回落`,
      );
    }
    assert.equal(normalizeSettings({ coreABudgetTokens: 1 }, BASE).coreABudgetTokens, 1);
    assert.equal(normalizeSettings({ coreABudgetTokens: 1.4 }, BASE).coreABudgetTokens, 1);
  });

  test('M8 模块开关：默认全开、旧设置缺省全开、缺键/非法回落 base → 默认 true', () => {
    assert.equal(MODULE_IDS.length, 12);
    assert.deepEqual(Object.keys(DEFAULT_MODULES).sort(), [...MODULE_IDS].sort());
    assert.equal(DEFAULT_MODULES['core-recall'], false, '2026-12-22 加的联想模块默认关');
    assert.equal(DEFAULT_MODULES['idle-heartbeat'], false, '2026-12-23 加的空闲心跳模块默认关');
    for (const id of MODULE_IDS) {
      if (id !== 'core-recall' && id !== 'idle-heartbeat') assert.equal(DEFAULT_MODULES[id], true, `${id} 默认 true`);
    }

    // 旧设置（没有 modules）/空输入 → 全开
    for (const input of [{}, { clockIntervalHours: 9 }, { modules: null }, { modules: [] }, { modules: 'x' }]) {
      const out = normalizeSettings(input, {});
      assert.equal(Object.keys(out.modules).length, MODULE_IDS.length);
      for (const id of MODULE_IDS) {
        assert.equal(out.modules[id], id !== 'core-recall' && id !== 'idle-heartbeat', `${id} 缺省应为默认值`);
      }
    }

    // 合法的 false 保留；没提的键仍为 true
    const off = normalizeSettings({ modules: { 'aux-reminders': false } }, {});
    assert.equal(off.modules['aux-reminders'], false);
    assert.equal(off.modules['core-wiring'], true);
    assert.equal(off.modules.doctor, true);
    assert.notEqual(off.modules, DEFAULT_SETTINGS.modules, '应返回新对象，不共享默认表');

    // 非布尔值非法 → 回落 base 的布尔 → 默认 true（"false"/0/null 都不能关掉模块）
    const baseOff = { modules: { 'aux-clock': false, doctor: false } };
    for (const bad of ['false', 0, 1, null, undefined, {}, []]) {
      const out = normalizeSettings({ modules: { 'aux-clock': bad, doctor: bad, 'core-api': bad } }, baseOff);
      assert.equal(out.modules['aux-clock'], false, `非法值 ${JSON.stringify(bad)} 应回落 base=false`);
      assert.equal(out.modules.doctor, false);
      assert.equal(out.modules['core-api'], true, 'base 也没有 → 默认 true');
    }
    // base 里也没有 → true
    assert.equal(normalizeSettings({ modules: { doctor: 'no' } }, {}).modules.doctor, true);
    // 未知模块键被丢掉，不会进结果
    const unknown = normalizeSettings({ modules: { 'not-a-module': false, doctor: false } }, {});
    assert.equal('not-a-module' in unknown.modules, false);
    assert.equal(unknown.modules.doctor, false);
    // 不改入参
    const input = { modules: { doctor: false } };
    const snapshot = JSON.parse(JSON.stringify(input));
    normalizeSettings(input, {});
    assert.deepEqual(input, snapshot);

    // 旧的 base（没有 modules）→ 仍全开
    assert.equal(normalizeSettings({ modules: { doctor: false } }, BASE).modules.doctor, false);
    assert.equal(normalizeSettings({}, BASE).modules.doctor, true);
  });

  test('M8 moduleEnabled：缺 modules / 缺键 / 非 false 都算开；只有 === false 才关', () => {
    assert.equal(moduleEnabled(undefined, 'doctor'), true);
    assert.equal(moduleEnabled({}, 'doctor'), true);
    assert.equal(moduleEnabled({ modules: {} }, 'doctor'), true);
    assert.equal(moduleEnabled({ modules: { doctor: true } }, 'doctor'), true);
    assert.equal(moduleEnabled({ modules: { doctor: 'false' } }, 'doctor'), true);
    assert.equal(moduleEnabled({ modules: { doctor: false } }, 'doctor'), false);
    assert.equal(coreDirOf({}), DEFAULT_SETTINGS.coreDir);
    assert.equal(coreDirOf({ coreDir: ' E:\\x ' }), 'E:\\x');
    assert.equal(coreDirOf({ coreDir: '   ' }), DEFAULT_SETTINGS.coreDir);
  });

  test('M9 compactStartPercent：默认 40、0 合法=关、整数钳制到 0–100、非法回落 base → 默认', () => {
    assert.equal(DEFAULT_SETTINGS.compactStartPercent, 40);
    // 旧设置没有这个字段 → 回落 base（BASE 也没有）→ 默认 40
    assert.equal(normalizeSettings({}, BASE).compactStartPercent, 40);
    assert.equal(normalizeSettings({ clockIntervalHours: 9 }, {}).compactStartPercent, 40);

    // 合法值：0–100 的整数原样保留（0 = 关闭收尾带，是合法值不是「没填」）
    for (const value of [0, 1, 40, 50, 55, 99, 100]) {
      assert.equal(normalizeSettings({ compactStartPercent: value }, BASE).compactStartPercent, value);
    }

    // 四舍五入成整数；越界钳制到 0–100
    assert.equal(normalizeSettings({ compactStartPercent: 40.6 }, BASE).compactStartPercent, 41);
    assert.equal(normalizeSettings({ compactStartPercent: 40.4 }, BASE).compactStartPercent, 40);
    assert.equal(normalizeSettings({ compactStartPercent: 150 }, BASE).compactStartPercent, 100);
    assert.equal(normalizeSettings({ compactStartPercent: -5 }, BASE).compactStartPercent, 0);
    for (const value of [0, 40.6, 150, -5]) {
      assert.ok(Number.isInteger(normalizeSettings({ compactStartPercent: value }, BASE).compactStartPercent));
    }

    // 非法值（非 number / 非有限 / 字符串 / 布尔 / 数组 / 对象）→ 回落 base → 默认 40
    const bads = [null, undefined, '40', '', 'abc', Number.NaN, Number.POSITIVE_INFINITY, true, false, [], {}];
    for (const bad of bads) {
      assert.equal(
        normalizeSettings({ compactStartPercent: bad }, BASE).compactStartPercent,
        40,
        `compactStartPercent=${String(bad)} 应回落默认 40`,
      );
    }

    // base 里合法就回落 base（不是直接默认）；输入合法（含 0）优先于 base
    const base55 = { ...BASE, compactStartPercent: 55 };
    assert.equal(normalizeSettings({}, base55).compactStartPercent, 55);
    assert.equal(normalizeSettings({ compactStartPercent: 'x' }, base55).compactStartPercent, 55);
    assert.equal(normalizeSettings({ compactStartPercent: 0 }, base55).compactStartPercent, 0);
    assert.equal(normalizeSettings({ compactStartPercent: 70 }, base55).compactStartPercent, 70);
  });

  test('M9 core-compact 模块：在 MODULE_IDS / DEFAULT_MODULES 里，默认 true，可单独关', () => {
    assert.equal(MODULE_IDS.includes('core-compact'), true);
    assert.equal(MODULE_IDS.length, 12);
    assert.equal(DEFAULT_MODULES['core-compact'], true);
    assert.equal(DEFAULT_SETTINGS.modules['core-compact'], true);
    assert.equal(Object.keys(DEFAULT_MODULES).length, MODULE_IDS.length);

    // 旧设置没有 modules → core-compact 缺省开（旧行为不受影响）
    assert.equal(normalizeSettings({}, {}).modules['core-compact'], true);
    assert.equal(normalizeSettings({ compactStartPercent: 0 }, {}).modules['core-compact'], true);

    // 单独关掉一个，其它模块不受影响
    const off = normalizeSettings({ modules: { 'core-compact': false } }, {});
    assert.equal(off.modules['core-compact'], false);
    assert.equal(moduleEnabled(off, 'core-compact'), false);
    for (const id of MODULE_IDS) {
      if (id !== 'core-compact' && id !== 'core-recall' && id !== 'idle-heartbeat') assert.equal(off.modules[id], true, `${id} 不该被连带关掉`);
    }
    // 非法值不能关掉它（回落 base → 默认 true）
    assert.equal(normalizeSettings({ modules: { 'core-compact': 'false' } }, {}).modules['core-compact'], true);
  });

  test('M12 skill-tools 模块：在 MODULE_IDS / DEFAULT_MODULES 里，默认 true，可单独关', () => {
    assert.equal(MODULE_IDS.includes('skill-tools'), true);
    assert.equal(MODULE_IDS.length, 12);
    assert.equal(DEFAULT_MODULES['skill-tools'], true);
    assert.equal(DEFAULT_SETTINGS.modules['skill-tools'], true);
    assert.equal(Object.keys(DEFAULT_MODULES).length, MODULE_IDS.length);

    // 旧设置没有 modules → skill-tools 缺省开（旧行为不受影响）
    assert.equal(normalizeSettings({}, {}).modules['skill-tools'], true);

    // 单独关掉一个，其它模块不受影响
    const off = normalizeSettings({ modules: { 'skill-tools': false } }, {});
    assert.equal(off.modules['skill-tools'], false);
    assert.equal(moduleEnabled(off, 'skill-tools'), false);
    for (const id of MODULE_IDS) {
      if (id !== 'skill-tools' && id !== 'core-recall' && id !== 'idle-heartbeat') assert.equal(off.modules[id], true, `${id} 不该被连带关掉`);
    }
    // 非法值不能关掉它（回落 base → 默认 true）
    assert.equal(normalizeSettings({ modules: { 'skill-tools': 'false' } }, {}).modules['skill-tools'], true);
  });

  test('M10 compactMode：默认 off；只认 off/dry/live，非法回落 base → 默认 off（写错绝不能开清）', () => {
    assert.equal(DEFAULT_SETTINGS.compactMode, 'off');
    assert.equal(normalizeSettings({}, BASE).compactMode, 'off');
    for (const mode of ['off', 'dry', 'live']) {
      assert.equal(normalizeSettings({ compactMode: mode }, BASE).compactMode, mode);
    }
    for (const bad of ['LIVE', 'on', 'true', '', ' live ', 1, true, null, undefined, [], {}]) {
      assert.equal(
        normalizeSettings({ compactMode: bad }, BASE).compactMode,
        'off',
        `compactMode=${String(bad)} 应回落默认 off`,
      );
    }
    // base 合法时回落 base；输入合法优先于 base
    const baseDry = { ...BASE, compactMode: 'dry' };
    assert.equal(normalizeSettings({}, baseDry).compactMode, 'dry');
    assert.equal(normalizeSettings({ compactMode: 'oops' }, baseDry).compactMode, 'dry');
    assert.equal(normalizeSettings({ compactMode: 'live' }, baseDry).compactMode, 'live');
    assert.equal(normalizeSettings({ compactMode: 'off' }, baseDry).compactMode, 'off');
  });

  test('M10 compactBackupDir + compactBackupDirOf：空=跟随 coreDir；绝对路径才收；非法回落 base', () => {
    assert.equal(DEFAULT_SETTINGS.compactBackupDir, '');
    assert.equal(normalizeSettings({}, BASE).compactBackupDir, '');
    // 跟随 coreDir：<coreDir>/backup/sessions
    assert.equal(compactBackupDirOf({}), join(DEFAULT_SETTINGS.coreDir, 'backup', 'sessions'));
    assert.equal(compactBackupDirOf({ coreDir: 'E:\\data\\core' }), join('E:\\data\\core', 'backup', 'sessions'));
    assert.equal(compactBackupDirOf({ coreDir: 'E:\\data\\core', compactBackupDir: '  ' }), join('E:\\data\\core', 'backup', 'sessions'));
    assert.equal(compactBackupDirOf({ compactBackupDir: 'F:\\bk\\sessions' }), 'F:\\bk\\sessions');
    assert.equal(compactBackupDirOf({ compactBackupDir: '/tmp/bk' }), '/tmp/bk');
    // 显式空串是合法值（清掉自定义目录）
    const baseBk = { ...BASE, compactBackupDir: 'D:\\bk' };
    assert.equal(normalizeSettings({}, baseBk).compactBackupDir, 'D:\\bk');
    assert.equal(normalizeSettings({ compactBackupDir: '' }, baseBk).compactBackupDir, '');
    assert.equal(normalizeSettings({ compactBackupDir: ' C:\\a\\b ' }, baseBk).compactBackupDir, 'C:\\a\\b');
    // 相对路径 / 非字符串非法 → 回落 base → 默认空串
    for (const bad of ['relative\\dir', 'x', 123, true, null, undefined, [], {}]) {
      assert.equal(
        normalizeSettings({ compactBackupDir: bad }, BASE).compactBackupDir,
        '',
        `compactBackupDir=${String(bad)} 应回落默认空串`,
      );
    }
    assert.equal(normalizeSettings({ compactBackupDir: 'relative' }, baseBk).compactBackupDir, 'D:\\bk');
  });

  test('M10 compactReminderText：默认 \'\'；trim；上限 4000 字；显式非字符串→\'\'；缺省回落 base（partial POST 不冲掉已有文案）', () => {
    assert.equal(DEFAULT_SETTINGS.compactReminderText, '');
    assert.equal(COMPACT_REMINDER_TEXT_MAX, 4000);
    assert.equal(normalizeSettings({}, BASE).compactReminderText, '');
    assert.equal(normalizeSettings({ compactReminderText: '  自定义：先写交接再清。  ' }, BASE).compactReminderText, '自定义：先写交接再清。');
    assert.equal(normalizeSettings({ compactReminderText: '第一行\n第二行' }, BASE).compactReminderText, '第一行\n第二行', '内部换行保留');
    assert.equal(normalizeSettings({ compactReminderText: '   ' }, BASE).compactReminderText, '', '纯空白 → \'\'');
    // 上限：4000 字（trim 后截断）
    const long = `  ${'字'.repeat(4500)}  `;
    const capped = normalizeSettings({ compactReminderText: long }, BASE).compactReminderText;
    assert.equal(capped.length, 4000);
    assert.equal(capped, '字'.repeat(4000));
    assert.equal(normalizeSettings({ compactReminderText: '字'.repeat(4000) }, BASE).compactReminderText.length, 4000, '正好 4000 不截');
    // 显式非字符串 → ''（即使 base 有自定义文案也清成 ''）
    const baseCustom = { ...BASE, compactReminderText: 'base 的自定义文案' };
    for (const bad of [null, 123, true, false, [], {}, () => {}]) {
      assert.equal(
        normalizeSettings({ compactReminderText: bad }, baseCustom).compactReminderText,
        '',
        `compactReminderText=${String(bad)} 显式非字符串应规整为 ''`,
      );
    }
    // 字段缺省（undefined）→ 回落 base 的合法字符串（partial POST 不冲掉已有自定义文案）→ 默认 ''
    assert.equal(normalizeSettings({}, baseCustom).compactReminderText, 'base 的自定义文案');
    assert.equal(normalizeSettings({ compactReminderText: '   ' }, baseCustom).compactReminderText, '', '显式空白 → 清掉');
    assert.equal(normalizeSettings({ compactReminderText: '新的' }, baseCustom).compactReminderText, '新的');
    assert.equal(normalizeSettings({}, { ...BASE, compactReminderText: 123 }).compactReminderText, '', 'base 非字符串 → 默认空串');
    // 旧设置/空 base 没有该字段 → 默认 ''
    assert.equal(normalizeSettings({ clockIntervalHours: 9 }, {}).compactReminderText, '');
    // 不改入参
    const input = { compactReminderText: '  不动入参  ' };
    const snapshot = JSON.parse(JSON.stringify(input));
    normalizeSettings(input, BASE);
    assert.deepEqual(input, snapshot);
  });

  test('2026-12-27 idleHeartbeatText：默认 \'\'；trim+4000 上限；内部换行保留；显式非字符串→\'\'；缺省回落 base（partial POST 不冲掉）', () => {
    assert.equal(DEFAULT_SETTINGS.idleHeartbeatText, '');
    assert.equal(IDLE_HEARTBEAT_TEXT_MAX, 4000);
    assert.equal(normalizeSettings({}, BASE).idleHeartbeatText, '');
    assert.equal(normalizeSettings({ idleHeartbeatText: '  醒一醒，自己定。  ' }, BASE).idleHeartbeatText, '醒一醒，自己定。');
    assert.equal(normalizeSettings({ idleHeartbeatText: '第一行\n\n第二行' }, BASE).idleHeartbeatText, '第一行\n\n第二行', '内部换行保留');
    assert.equal(normalizeSettings({ idleHeartbeatText: '   ' }, BASE).idleHeartbeatText, '', '纯空白 → \'\'');
    const capped = normalizeSettings({ idleHeartbeatText: `  ${'字'.repeat(4500)}  ` }, BASE).idleHeartbeatText;
    assert.equal(capped.length, 4000);
    assert.equal(capped, '字'.repeat(4000));
    const baseCustom = { ...BASE, idleHeartbeatText: 'base 的自定义心跳文案' };
    for (const bad of [null, 123, true, false, [], {}, () => {}]) {
      assert.equal(normalizeSettings({ idleHeartbeatText: bad }, baseCustom).idleHeartbeatText, '', `idleHeartbeatText=${String(bad)} 显式非字符串应规整为 ''`);
    }
    assert.equal(normalizeSettings({}, baseCustom).idleHeartbeatText, 'base 的自定义心跳文案');
    assert.equal(normalizeSettings({ idleHeartbeatText: '   ' }, baseCustom).idleHeartbeatText, '', '显式空白 → 清掉');
    assert.equal(normalizeSettings({}, { ...BASE, idleHeartbeatText: 123 }).idleHeartbeatText, '', 'base 非字符串 → 默认空串');
    assert.equal(normalizeSettings({ clockIntervalHours: 9 }, {}).idleHeartbeatText, '');
  });

  test('2026-12-25 compactTailCount / compactTailMaxChars：默认 6 / 1500；0 合法=不留；只收 0–50 / 0–20000 整数；非法回落 base → 默认', () => {
    assert.equal(DEFAULT_SETTINGS.compactTailCount, 6);
    assert.equal(DEFAULT_SETTINGS.compactTailMaxChars, 1500);
    assert.equal(normalizeSettings({}, {}).compactTailCount, 6);
    assert.equal(normalizeSettings({}, {}).compactTailMaxChars, 1500);
    for (const value of [0, 1, 6, 50]) {
      assert.equal(normalizeSettings({ compactTailCount: value }, BASE).compactTailCount, value);
    }
    for (const value of [0, 1, 1500, 20000]) {
      assert.equal(normalizeSettings({ compactTailMaxChars: value }, BASE).compactTailMaxChars, value);
    }
    for (const bad of [-1, 51, 1.5, NaN, Infinity, '6', null, true, [], {}]) {
      assert.equal(normalizeSettings({ compactTailCount: bad }, BASE).compactTailCount, 6, `compactTailCount=${String(bad)} 回落默认 6`);
    }
    for (const bad of [-1, 20001, 15.5, NaN, Infinity, '1500', null, true, [], {}]) {
      assert.equal(normalizeSettings({ compactTailMaxChars: bad }, BASE).compactTailMaxChars, 1500, `compactTailMaxChars=${String(bad)} 回落默认 1500`);
    }
    const base = { ...BASE, compactTailCount: 8, compactTailMaxChars: 2000 };
    assert.equal(normalizeSettings({}, base).compactTailCount, 8, '字段缺省回落 base');
    assert.equal(normalizeSettings({}, base).compactTailMaxChars, 2000, '字段缺省回落 base');
    assert.equal(normalizeSettings({ compactTailCount: 'x' }, base).compactTailCount, 8, '非法值回落 base');
    assert.equal(normalizeSettings({ compactTailMaxChars: -3 }, base).compactTailMaxChars, 2000, '越界回落 base');
    assert.equal(normalizeSettings({ compactTailCount: 0, compactTailMaxChars: 0 }, base).compactTailCount, 0, '显式 0 保留（=关闭）');
    assert.equal(normalizeSettings({ compactTailCount: 0, compactTailMaxChars: 0 }, base).compactTailMaxChars, 0, '显式 0 保留（=关闭）');
  });

  test('M14 skillToolsEnabled：键由扩展登记（核心不写死）；缺省当开；只认布尔；按工具单独关；不冲掉别的', () => {
    assert.deepEqual({ ...DEFAULT_SKILL_TOOLS_ENABLED }, {});
    // 旧设置（没有该字段）/空输入 / 非法整体 → 空表 ⇒ 所有工具缺省当开
    for (const input of [{}, { clockIntervalHours: 9 }, { skillToolsEnabled: null }, { skillToolsEnabled: [] },
      { skillToolsEnabled: 'x' }, { skillToolsEnabled: 42 }, { skillToolsEnabled: true }]) {
      const out = normalizeSettings(input, {});
      assert.deepEqual(out.skillToolsEnabled, {}, `输入 ${JSON.stringify(input)} 应给空表（全开）`);
    }
    // 任意合法 id 都可以出现（核心不再只认旧的那张清单）；关一个不影响别的
    const off = normalizeSettings({ skillToolsEnabled: { contact_sheet: false, new_tool_x: false } }, {});
    assert.deepEqual(off.skillToolsEnabled, { contact_sheet: false, new_tool_x: false });
    assert.equal(skillToolEnabled(off, 'contact_sheet'), false);
    assert.equal(skillToolEnabled(off, 'new_tool_x'), false);
    assert.equal(skillToolEnabled(off, 'market_quote'), true, '没登记的键 = 缺省开');
    // 非布尔值不进表（丢键 = 缺省开）
    for (const bad of ['false', 'true', 0, 1, null, undefined, [], {}, () => {}]) {
      const out = normalizeSettings({ skillToolsEnabled: { market_quote: bad } }, {});
      assert.deepEqual(out.skillToolsEnabled, {}, `market_quote=${String(bad)} 应丢掉`);
      assert.equal(skillToolEnabled(out, 'market_quote'), true);
    }
    // 部分提交：缺的键回落 base（partial POST 不冲掉别的工具）
    const base = { skillToolsEnabled: { market_quote: true, contact_sheet: false, new_tool_x: true } };
    const partial = normalizeSettings({ skillToolsEnabled: { market_quote: false } }, base);
    assert.deepEqual(partial.skillToolsEnabled, { market_quote: false, contact_sheet: false, new_tool_x: true });
    // base 里是非法值 → 不进表（缺省当开）
    const badBase = normalizeSettings({ skillToolsEnabled: { market_quote: 'no' } }, { skillToolsEnabled: { market_quote: true, contact_sheet: true } }).skillToolsEnabled;
    assert.deepEqual(badBase, { market_quote: true, contact_sheet: true });
    // 结果总是新对象、幂等、不改入参
    const input = { skillToolsEnabled: { contact_sheet: false } };
    const snap = JSON.parse(JSON.stringify(input));
    const once = normalizeSettings(input, {});
    normalizeSettings(input, {});
    assert.deepEqual(input, snap);
    assert.deepEqual(normalizeSettings(once, {}).skillToolsEnabled, once.skillToolsEnabled);
    assert.notEqual(once.skillToolsEnabled, DEFAULT_SETTINGS.skillToolsEnabled);
    assert.notEqual(once.skillToolsEnabled, DEFAULT_SKILL_TOOLS_ENABLED);
    // 总模块开关与单工具开关互不连带：关掉 skill-tools 模块不把单工具表改成 false
    const modOff = normalizeSettings({ modules: { 'skill-tools': false }, skillToolsEnabled: { market_quote: false } }, {});
    assert.equal(modOff.modules['skill-tools'], false);
    assert.deepEqual(modOff.skillToolsEnabled, { market_quote: false });
  });

  test('M14 skillToolEnabled：缺字段 / 缺键 / 非 false 都算开；只有 === false 才关', () => {
    assert.equal(skillToolEnabled({}, 'market_quote'), true);
    assert.equal(skillToolEnabled(null, 'market_quote'), true);
    assert.equal(skillToolEnabled({ skillToolsEnabled: {} }, 'contact_sheet'), true);
    assert.equal(skillToolEnabled({ skillToolsEnabled: { contact_sheet: true } }, 'contact_sheet'), true);
    assert.equal(skillToolEnabled({ skillToolsEnabled: { contact_sheet: 'false' } }, 'contact_sheet'), true);
    assert.equal(skillToolEnabled({ skillToolsEnabled: { contact_sheet: 0 } }, 'contact_sheet'), true);
    assert.equal(skillToolEnabled({ skillToolsEnabled: { contact_sheet: false } }, 'contact_sheet'), false);
    assert.equal(skillToolEnabled({ skillToolsEnabled: { contact_sheet: false } }, 'meme_lookup'), true);
  });

  test('2026-12-22/23 联想配置：默认值 + 非法回落 + 边界 + 来源开关 + 旧 recallThreshold 迁移', () => {
    const d = normalizeSettings({}, {});
    assert.equal(d.modules['core-recall'], false, '联想模块默认关');
    assert.equal(moduleEnabled(d, 'core-recall'), false);
    assert.equal(d.recallModel, 'qwen3-embedding:0.6b');
    assert.equal(d.recallUrl, 'http://127.0.0.1:11434');
    assert.equal(d.recallQuestionEnabled, true);
    assert.equal(d.recallThinkingEnabled, true);
    assert.equal(d.recallQuestionThreshold, 0.50);
    assert.equal(d.recallThinkingThreshold, 0.70);
    assert.equal('recallThreshold' in d, false, '旧的单阈值不再出现在结果里');
    assert.equal(d.recallTopK, 2);
    assert.equal(d.recallMaxChars, 600);
    assert.equal(d.recallTimeoutMs, 2500);
    assert.deepEqual(d.recallSources, { d: true, handover: true, people: true, diary: true });
    const bad = normalizeSettings({
      modules: { 'core-recall': 'true' },
      recallQuestionEnabled: 'yes',
      recallThinkingEnabled: 1,
      recallQuestionThreshold: 1.5,
      recallThinkingThreshold: -0.1,
      recallTopK: 0,
      recallMaxChars: 50,
      recallTimeoutMs: 99999,
      recallModel: '  ',
      recallUrl: '',
      recallSources: { d: 'false', handover: 0, people: null, diary: 'x' },
    }, {});
    assert.equal(bad.modules['core-recall'], false, '字符串 true 不算开');
    assert.equal(bad.recallQuestionEnabled, true, '非布尔开关回落默认 true');
    assert.equal(bad.recallThinkingEnabled, true);
    assert.equal(bad.recallQuestionThreshold, 0.50);
    assert.equal(bad.recallThinkingThreshold, 0.70);
    assert.equal(bad.recallTopK, 2);
    assert.equal(bad.recallMaxChars, 600);
    assert.equal(bad.recallTimeoutMs, 2500);
    assert.equal(bad.recallModel, 'qwen3-embedding:0.6b');
    assert.equal(bad.recallUrl, 'http://127.0.0.1:11434');
    assert.deepEqual(bad.recallSources, { d: true, handover: true, people: true, diary: true });
    const ok = normalizeSettings({
      modules: { 'core-recall': true },
      recallQuestionEnabled: false,
      recallThinkingEnabled: false,
      recallQuestionThreshold: 0,
      recallThinkingThreshold: 1,
      recallTopK: 10,
      recallMaxChars: 100,
      recallTimeoutMs: 200,
      recallModel: ' m ',
      recallUrl: ' http://x ',
      recallSources: { d: true, handover: false, people: true, diary: false },
    }, {});
    assert.equal(moduleEnabled(ok, 'core-recall'), true);
    assert.equal(ok.recallQuestionEnabled, false);
    assert.equal(ok.recallThinkingEnabled, false);
    assert.equal(ok.recallQuestionThreshold, 0);
    assert.equal(ok.recallThinkingThreshold, 1);
    assert.equal(ok.recallTopK, 10);
    assert.equal(ok.recallMaxChars, 100);
    assert.equal(ok.recallTimeoutMs, 200);
    assert.equal(ok.recallModel, 'm');
    assert.equal(ok.recallUrl, 'http://x');
    assert.deepEqual(ok.recallSources, { d: true, handover: false, people: true, diary: false });

    // 旧设置文件（2.16/2.17）里的单个 recallThreshold 就是按思考阈值：迁移过来；新字段存在时以新字段为准
    const legacy = normalizeSettings({ recallThreshold: 0.83 }, {});
    assert.equal(legacy.recallThinkingThreshold, 0.83, '旧 recallThreshold 迁移为按思考阈值');
    assert.equal(legacy.recallQuestionThreshold, 0.50, '按问题阈值回默认');
    const both = normalizeSettings({ recallThinkingThreshold: 0.72, recallThreshold: 0.61 }, {});
    assert.equal(both.recallThinkingThreshold, 0.72, '显式的新字段优先');
    const legacyBase = normalizeSettings({}, { recallThreshold: 0.66 });
    assert.equal(legacyBase.recallThinkingThreshold, 0.66, 'base 里的旧字段也认');

    const base = {
      ...DEFAULT_SETTINGS,
      recallQuestionThreshold: 0.55,
      recallThinkingThreshold: 0.75,
      recallTopK: 4,
      modules: { ...DEFAULT_SETTINGS.modules, 'core-recall': true },
      recallSources: { d: false, handover: true, people: true, diary: true },
    };
    const fromBase = normalizeSettings({}, base);
    assert.equal(fromBase.recallQuestionThreshold, 0.55);
    assert.equal(fromBase.recallThinkingThreshold, 0.75);
    assert.equal(fromBase.recallTopK, 4);
    assert.equal(fromBase.modules['core-recall'], true);
    assert.deepEqual(fromBase.recallSources, { d: false, handover: true, people: true, diary: true });
  });
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
