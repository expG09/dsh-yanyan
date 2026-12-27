import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * aux 的设置层：默认值、规整、读写。
 *
 * 这个文件是纯 ESM，**不 import 任何 @deepseek-ai 包**，宿主（index.js）和
 * `node test/settings.test.mjs` 都能直接加载，测试也不需要装依赖。
 *
 * 设置文件默认在 `%USERPROFILE%\.dsh\aux-settings.json`，由 index.js 拼路径传进来；
 * 这里只负责读写一个路径，不关心它具体在哪。
 *
 * 旧有的十八项配置里，四个百分比各有各的档位（M2 又加了六项核心注入配置 core*，
 * 默认值见 DEFAULT_SETTINGS 末尾；旧的 patch / 设置文件里没有它们时自动用出厂默认）：
 *
 *   - 三档提醒（handoverPercent / compactSoonPercent / nearlyFullPercent）语义上是一条阶梯，
 *     但**0 是「关闭这一档」**，不是阶梯上的一个点。所以：
 *       - 每项先各自钳制到 0–100（0 合法、保留 0）；
 *       - 只有**大于 0** 的那几档之间才要求严格递增，0 的档直接跳过；
 *       - 把大于 0 的值按从低到高排一遍，按「交接 → 折叠 → 用完」的顺序回填；
 *       - 排序后仍相等（比如 `50/50/90`）就从低到高各加 1 撑开；顶到 100 时反向往回压。
 *     例：`50/0/90` 合法；`0/70/50` 会被修正成 `0/50/70`；`0/0/0` 合法（三档全关）。
 *   - ledgerPercent（原「写长期记忆」档）：2026-12-19 起停用——一律规整为 0，
 *     旧设置文件 / patch 里残留的非 0 值也当关（不再有注入）。
 * 这一层是兜底，设置页里还有一道前置校验，两层都防。
 * 换会话提醒（rotateReminderMode / Days / Weekday / DayOfMonth）已彻底移除：不再有默认值/规整/输出；
 * 历史设置文件/旧 patch 里残留的这四个键会被自然忽略（不在返回对象里）。
 *
 * 三个勾都叫「写交接」，M6 起各管一档提醒里带不带**交接区写法指引**（aux 不再代写 md），加上 injectPerTurn，都只认真正的
 * 布尔值：字符串 "true"、数字 1、null 之类一律当非法，回落 base，再回落出厂默认（默认全是 true）。
 *   - handoverTemplateEnabled：**交接档**的勾——提醒里要不要追加交接区路径与 core_handover 指引（2.4.0 里它叫 templateEnabled）；
 *   - compactSoonHandoverEnabled：**折叠档**的勾——同上（2.5.0 里它叫 compactSoonEnabled）；
 *   - nearlyFullHandoverEnabled：**用完档**的勾——同上（2.5.0 里它叫 nearlyFullEnabled）；
 *   - ledgerPercent 已停用（固定 0），没有勾。
 * 勾只影响提醒里出不出那行交接区指引：三档的提醒在百分比大于 0 时照发，不勾也不会少一句提醒。
 * 勾只在自己那一档的百分比大于 0 时有意义。
 * 旧版的 handoverEnabled、2.4.0 的 templateEnabled / ledgerReminderEnabled，以及 2.5.0 的
 * compactSoonEnabled / nearlyFullEnabled 都已经删掉，老设置文件里残留了也不会报错——
 * 它们不在返回对象里，读的时候自然被丢掉（不做改名映射，静默忽略）。
 *
 * scopeSessions 是**全局生效范围**：空数组 = 所有会话都收；非空时只有
 * 会话 id 等于某一项、或以某一项开头的会话才会收到任何注入（读数、收尾带提醒、技能提醒）。
 * 非数组回落 base。判定逻辑抽在纯函数 inScope() 里，宿主和测试共用同一份。
 *
 * M9 压缩（纯逻辑）：compactStartPercent = 收尾带起点（整数 0–100，默认 40；0 = 关闭收尾带）。
 * 与其它百分比同一套规整（四舍五入 + 钳制，非法回落 base → 默认）；判定在
 * lib/core-compact-plan.js，接线留给 M10。core-compact 是开关清单里的第 9 个模块（默认 true，
 * M9 还没接线，所以无副作用）。
 * M12 skill-tools 是开关清单里的第 10 个模块（默认 true）：关掉后它下面的工具都不挂载/不可用。
 * M14 skillToolsEnabled 是 skill-tools 下的单工具开关表（v3 拆包后键由扩展登记，核心不再写死清单；
 * 只认布尔；值非法的键丢弃 → 缺省当开，旧设置没有该字段 = 全开）。它只是单工具开关，
 * 总闸仍是 modules['skill-tools']；设置页「工具」tab 用它，挂载层按它决定注册 / execute 拦。
 *
 * M10 压缩接入：
 *   - compactMode：'off'（默认，压缩整套不工作）/ 'dry'（到点只记日志，不改会话）/ 'live'
 *     （备份成功后再清会话）。只认这三个字符串，非法回落 base → 默认 'off'。
 *   - compactBackupDir：可选备份目录（绝对路径）。空字符串 = 跟随 coreDir，即
 *     `<coreDir>/backup/sessions/`（见 compactBackupDirOf）。
 *   - compactReminderText：收尾提醒自定义文案（字符串，默认 '' = 用 M9 默认文案）。
 *     规整：trim，最长 4000 字；显式非字符串 → ''；字段缺省 → 回落 base → 默认 ''。
 *     非空时由 `planCompactBand(percent, startPercent, customText)` 以「上下文 NN%：<自定义>」注入。
 *   - compactTailCount / compactTailMaxChars（2026-12-25）：清理前留最近几条对话原文、原文总字数上限。
 *     默认 6 条 / 1500 字；都是整数，0 = 不保留原文；条数上限 50、字数上限 20000。
 *     非法值回落 base → 默认；清理那一轮随 B 区开场重注，详见 lib/core-compact-tail.js。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  COMPACT_TAIL_COUNT_MAX,
  COMPACT_TAIL_MAX_CHARS,
  DEFAULT_COMPACT_TAIL_COUNT,
  DEFAULT_COMPACT_TAIL_MAX_CHARS,
} from './core-compact-tail.js';

/**
 * 模块开关清单（M8）。键名 = lib 下对应模块名（`aux-state` → lib/aux-state.js），
 * 默认全 true。`normalizeModules` 只保留这张表里的键、只认真正的 boolean；
 * 旧设置里缺 `modules`、缺某个键、或值非法 → 一律回落 base → 默认 true。
 */
export const MODULE_IDS = Object.freeze([
  'aux-state',
  'aux-clock',
  'aux-reminders',
  'core-wiring',
  'core-api',
  'core-tools',
  'core-compact',
  'skill-admin',
  'doctor',
  'skill-tools',
  'core-recall',
  'idle-heartbeat',
]);

/** 模块开关的出厂默认：全开（= M8 之前的现状）；core-recall（联想）与 idle-heartbeat（空闲心跳）默认关。 */
export const DEFAULT_MODULES = Object.freeze(
  Object.fromEntries(MODULE_IDS.map((id) => [id, id !== 'core-recall' && id !== 'idle-heartbeat'])),
);

/** 联想来源开关集合（2026-12-22）：D 区 / 交接 / 人物 / 日记；缺省全开（打开模块后四路都算）。 */
export const RECALL_SOURCE_IDS = Object.freeze(['d', 'handover', 'people', 'diary']);
export const DEFAULT_RECALL_SOURCES = Object.freeze(
  Object.fromEntries(RECALL_SOURCE_IDS.map((id) => [id, true])),
);

/**
 * 单工具开关表（M14，拆包后：键 = 扩展登记的工具 id，核心不再写死工具清单）。
 * 默认全 true —— 表里没有的键也当开（skillToolEnabled 只认显式 false）。
 * `normalizeSkillToolsEnabled` 只认真正的 boolean；值非法的键丢掉（当缺省 → 开）。
 * 总模块开关 `modules['skill-tools']` 仍是总闸：关掉它所有扩展工具都不挂。
 */
export const DEFAULT_SKILL_TOOLS_ENABLED = Object.freeze({});

/**
 * 出厂默认值：与 cordis.patch.yml 里那十八项一一对应；末尾的六项 core* 是 M2 加的核心
 * 注入配置（patch 里不写，缺省用这里的默认值；设置页保存后会写进 aux-settings.json）。
 * 设置文件不存在 / 读坏时，宿主用它（或 patch 里的 config）兜底。
 *
 * 三档百分比默认都不为 0（都开着）；三档的勾默认也开着。ledgerPercent 固定 0（停用）。
 */
export const DEFAULT_SETTINGS = Object.freeze({
  scopeSessions: Object.freeze([]),
  // 群会话特殊提醒：会话 id（或前缀）→ 额外提醒文本数组。只在该会话的开场/折叠后（B 区 boundary）
  // 多推一条，不影响别的会话，也不改全局水位/收尾带提醒本身。
  sessionExtras: Object.freeze({}),
  // 自包含默认值：落在用户数据目录，跟插件代码分开（重装不丢），也不用别人手填。
  clockFile: join(homedir(), '.dsh', 'aux', 'clock.md'),
  clockIntervalHours: 6,
  injectPerTurn: true,
  handoverPercent: 50,
  handoverTemplateEnabled: true,
  compactSoonPercent: 75,
  compactSoonHandoverEnabled: true,
  nearlyFullPercent: 90,
  nearlyFullHandoverEnabled: true,
  ledgerPercent: 0,
  // 记忆库整理提醒：-1 = 关闭，0 = 周日 … 6 = 周六。默认周日。
  memoryReminderWeekday: 0,
  timeZone: 'Asia/Shanghai',
  // ── 核心插件（M2）：数据目录 + 四区注入开关 + A 区 token 预算 ──
  coreDir: 'G:\\yanyan-workspace\\yanyan-core',
  coreInjectA: true,
  coreBStart: true,
  coreBWatermark: true,
  coreInjectC: true,
  coreABudgetTokens: 4096,
  // ── M9 压缩：收尾带起点（%，整数 0–100；默认 40，每 10% 一档；0 = 关闭收尾带）──
  compactStartPercent: 40,
  // ── M10 压缩接入：模式（off = 整套不工作；dry = 只记日志；live = 备份成功后清会话）──
  compactMode: 'off',
  // 备份目录（空字符串 = 跟随 coreDir：<coreDir>/backup/sessions/）
  compactBackupDir: '',
  // ── M10 收尾提醒自定义文案：空 = 用默认文案；非空时以「上下文 NN%：<自定义>」替换默认 ──
  compactReminderText: '',
  // ── 2026-12-25 清理前留最近几句对话原文：条数（用户 / 我 各算一条） + 原文总字数上限；0 = 不留 ──
  compactTailCount: DEFAULT_COMPACT_TAIL_COUNT,
  compactTailMaxChars: DEFAULT_COMPACT_TAIL_MAX_CHARS,
  // ── M8 模块开关：每个模块一个 boolean，缺省全开 = 现状；旧设置文件里没有 modules 时自动补全 ──
  modules: DEFAULT_MODULES,
  // ── M14 单工具开关：每个 skill-tools 工具一个 boolean，缺省全开；旧设置没有这个字段时自动补全 ──
  skillToolsEnabled: DEFAULT_SKILL_TOOLS_ENABLED,
  // ── 联想 / 灵活注入（2026-12-22；2026-12-23 双路）：开关是 modules['core-recall']（默认关）；
  //    按问题 / 按思考各有一路开关与阈值；条数 / 模型 / 地址 / 来源共用 ──
  recallModel: 'qwen3-embedding:0.6b',
  recallUrl: 'http://127.0.0.1:11434',
  recallQuestionEnabled: true,
  recallThinkingEnabled: true,
  recallQuestionThreshold: 0.50,
  recallThinkingThreshold: 0.70,
  recallTopK: 2,
  recallMaxChars: 600,
  recallTimeoutMs: 2500,
  recallSources: DEFAULT_RECALL_SOURCES,
  // ── 空闲心跳（2026-12-23）：开关是 modules['idle-heartbeat']（默认关）。
  //    只对 idleHeartbeatSessions 里列的会话生效（留空 = 没有会话收到心跳）；安静满 N 分钟后唤醒一次。
  idleHeartbeatMinutes: 10,
  idleHeartbeatSessions: [],
  // 2026-12-24：高峰时段也心跳。默认 false = 高峰时段（北京时间周一至周五 9:00–12:00、14:00–18:00，不含中国法定节假日）不叫。
  // 其余时间（含周末、节假日全天）都算空闲。判断在 lib/china-holidays.js。
  idleHeartbeatPeakEnabled: false,
  // 2026-12-27：心跳提示自定义文案。空 = 用内置默认（IDLE_HEARTBEAT_PROMPT）；非空时逐字用这段。
  idleHeartbeatText: '',
});

/** 压缩模式三档；非法值一律回落 base → 默认 'off'。 */
export const COMPACT_MODES = Object.freeze(['off', 'dry', 'live']);

/** 收尾提醒自定义文案上限（字符数，trim 之后截断）。 */
export const COMPACT_REMINDER_TEXT_MAX = 4000;

/** 心跳提示自定义文案上限（字符数，trim 之后截断）。 */
export const IDLE_HEARTBEAT_TEXT_MAX = 4000;

/** 小时数的合法区间，超出按非法处理（回落到 base，不钳制）。 */
const HOURS_MIN = 1;
const HOURS_MAX = 168;
/** 百分比的合法区间：0 也合法，含义是「关闭这一档」。超出钳制到边界。 */
const PERCENT_MIN = 0;
const PERCENT_MAX = 100;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 只接受有限数字（JSON 里的 number）；字符串、null、布尔都算非法。 */
function toNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 合法小时数返回数字，否则 null。区间外的值算非法（交给 base 兜底）。 */
function validHours(value) {
  const hours = toNumber(value);
  if (hours === null || hours < HOURS_MIN || hours > HOURS_MAX) return null;
  return hours;
}

/**
 * 百分比：取整后钳制到 0–100；不是有限数字返回 null。
 * 钳制而不是回落，是因为越界的百分比还有明确语义（0 = 关闭，100 = 顶格）。
 * 注意 0 是**合法值**，不能被 `??` 当成「没填」。
 */
function clampPercent(value) {
  const raw = toNumber(value);
  if (raw === null) return null;
  return Math.min(PERCENT_MAX, Math.max(PERCENT_MIN, Math.round(raw)));
}

/** 压缩模式：只认 off / dry / live；别的（包括大小写不同）一律 null，交给 base 或默认。 */
function validCompactMode(value) {
  return typeof value === 'string' && COMPACT_MODES.includes(value) ? value : null;
}

/**
 * 开关类字段：只认真正的布尔值。
 * JSON 里手改成 "true" / "false"、或者写成 1 / 0，都算非法（回落到 base），
 * 免得「填了个字符串反而把提醒打开了」这种语义意外。
 */
function validBoolean(value) {
  return typeof value === 'boolean' ? value : null;
}

/** 开关项的统一规整：输入合法用输入 → base 合法用 base → 出厂默认。 */
function pickBoolean(src, fallback, key) {
  return validBoolean(src[key]) ?? validBoolean(fallback[key]) ?? DEFAULT_SETTINGS[key];
}

/**
 * 模块开关表规整：`{ [模块名]: boolean }`。
 * 只认清单里的键；非普通对象/缺键/非布尔 → 回落 base 的布尔值 → 默认 true（全开）。
 */
function normalizeModules(src, fallback) {
  const from = isPlainObject(src) ? src : {};
  const base = isPlainObject(fallback) ? fallback : {};
  const out = {};
  for (const id of MODULE_IDS) {
    out[id] = validBoolean(from[id]) ?? validBoolean(base[id]) ?? DEFAULT_MODULES[id];
  }
  return out;
}

/**
 * 某个模块此刻是否开着（M8）。`modules` 缺失或值不是 false 都当开——
 * 这样旧设置对象（没经过 normalize 的）也按「缺省全开」处理。
 */
export function moduleEnabled(settings, id) {
  return settings?.modules?.[id] !== false;
}

/**
 * 单工具开关表规整（M14，拆包后核心不再知道有哪些工具）：
 * `{ [工具 id]: boolean }`；键由扩展在登记时给出，这里只保留值为真正 boolean 的键。
 * 先取 base 的合法项、再用 src 覆盖；值为非法（非布尔）的键不进结果 → 缺省当开。
 * 总是返回新对象，不修改入参。
 */
function normalizeSkillToolsEnabled(src, fallback) {
  const from = isPlainObject(src) ? src : {};
  const base = isPlainObject(fallback) ? fallback : {};
  const out = {};
  for (const [id, value] of Object.entries(base)) {
    const v = validBoolean(value);
    if (v !== null) out[id] = v;
  }
  for (const [id, value] of Object.entries(from)) {
    const v = validBoolean(value);
    if (v !== null) out[id] = v;
  }
  return out;
}

/**
 * 联想来源开关表规整（2026-12-22）：`{ d, handover, people, diary }`。
 * 只认这四个键、只认真正的 boolean；非普通对象/缺键/非布尔 → 回落 base 的布尔 → 默认 true（全开）。
 * 总是返回新对象，不修改入参；未知键丢掉。
 */
function normalizeRecallSources(src, fallback) {
  const from = isPlainObject(src) ? src : {};
  const base = isPlainObject(fallback) ? fallback : {};
  const out = {};
  for (const id of RECALL_SOURCE_IDS) {
    out[id] = validBoolean(from[id]) ?? validBoolean(base[id]) ?? DEFAULT_RECALL_SOURCES[id];
  }
  return out;
}

/**
 * 某个 skill-tools 工具此刻是否开着（M14）。`skillToolsEnabled` 缺失或值不是 false 都当开——
 * 这样旧设置对象（没经过 normalize 的）也按「缺省全开」处理。
 * 只是单工具开关；总闸仍是 moduleEnabled(settings, 'skill-tools')。
 */
export function skillToolEnabled(settings, id) {
  return settings?.skillToolsEnabled?.[id] !== false;
}

/** 核心数据目录的现状口径（store / doctor / 交接指引共用）：空就回落默认。 */
export function coreDirOf(settings) {
  return typeof settings?.coreDir === 'string' && settings.coreDir.trim() !== ''
    ? settings.coreDir.trim()
    : DEFAULT_SETTINGS.coreDir;
}

/**
 * 压缩备份目录（M10）：compactBackupDir 是合法绝对路径就用它；否则跟随 coreDir，
 * 即 `<coreDir>/backup/sessions/`。返回值不带末尾分隔符。
 */
export function compactBackupDirOf(settings) {
  const raw = typeof settings?.compactBackupDir === 'string' ? settings.compactBackupDir.trim() : '';
  if (raw !== '' && (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/'))) return raw;
  return join(coreDirOf(settings), 'backup', 'sessions');
}

/** 记忆库整理提醒的星期几：-1 = 关闭，0 = 周日 … 6 = 周六；非法返回 null。 */
function validMemoryWeekday(value) {
  const raw = toNumber(value);
  if (raw === null) return null;
  const weekday = Math.round(raw);
  return weekday >= -1 && weekday <= 6 ? weekday : null;
}

/**
 * 全局生效范围（scopeSessions）：字符串数组 → 去首尾空白、去空串、按出现顺序去重的新数组。
 *
 * - 不是数组 → null（交给 base 回落）；
 * - 空数组是**合法值**，含义是「所有会话」，所以不能当非法处理；
 * - 数组里的非字符串项直接丢掉（JSON 手改坏了也不至于整项回落）。
 */
function normalizeSessionList(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed === '') continue;
    seen.add(trimmed);
  }
  return [...seen];
}

/**
 * 特殊提醒（sessionExtras）：`{ 会话 id 或前缀: [额外提醒, …] }` → 规整后的新对象。
 *
 * - 不是普通对象 → null（交给 base 回落）；
 * - 键去首尾空白、空键丢掉；值接受数组或单个字符串，逐项 trim、去空串；
 * - 一个键的文本全被清空就丢掉这个键（不占名字）；
 * - 空对象是**合法值**，含义是「没有特殊提醒」。
 */
function normalizeSessionExtras(value) {
  if (!isPlainObject(value)) return null;
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (key === '') continue;
    const list = Array.isArray(rawValue) ? rawValue : typeof rawValue === 'string' ? [rawValue] : null;
    if (list === null) continue;
    const texts = list
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item !== '');
    if (texts.length > 0) out[key] = texts;
  }
  return out;
}

/**
 * 合法时钟文件路径返回去掉首尾空白的字符串，否则 null。
 * 只认两种绝对路径：`C:\...` / `C:/...`，以及 POSIX 的 `/...`。
 */
function validClockFile(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!/^[A-Za-z]:[\\/]/.test(trimmed) && !trimmed.startsWith('/')) return null;
  return trimmed;
}

/**
 * 压缩备份目录（M10）：合法绝对路径 → 去空白后的路径；显式空串/纯空白 → ''（= 跟随 coreDir）；
 * 其它（非字符串、相对路径）→ null（交给 base 回落）。
 */
function validCompactBackupDir(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (!/^[A-Za-z]:[\\/]/.test(trimmed) && !trimmed.startsWith('/')) return null;
  return trimmed;
}

/** 非空字符串（去空白）才收，否则 null（交给 base → 默认）。 */
function validNonEmptyText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** 联想配置里的数值：有限数字且在区间内；integer=true 时要求整数。 */
function validNumberRange(value, min, max, integer = false) {
  const n = toNumber(value);
  if (n === null || n < min || n > max) return null;
  if (integer && !Number.isInteger(n)) return null;
  return n;
}

/**
 * A 区 token 预算：只认 >= 1 的有限数字，四舍五入成整数；0 / 负数 / 非数字算非法（交给 base）。
 * 没有上限——填多大都行，只用来决定要不要在 A 区末尾加「已超预算」那行。
 */
function validBudgetTokens(value) {
  const raw = toNumber(value);
  if (raw === null || raw < 1) return null;
  return Math.round(raw);
}

/** 时区必须是 Intl 认得的 IANA 名称；认不出就返回 null，交给 base。 */
function validTimeZone(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * 把已升序排列的「开着的档」撑成严格递增，并保证仍落在 1–100（这里不收 0，0 由调用方跳过）。
 *
 * 例：`[90, 90, 90]` → `[90, 91, 92]`；`[1, 1, 1]` → `[1, 2, 3]`；
 * `[50, 90]` 原样不动；`[100, 100]` → `[99, 100]`。入参不被修改。
 */
function makeStrictlyIncreasing(sorted) {
  const out = [...sorted];
  // 从低到高：每一档至少比前一档大 1
  for (let i = 1; i < out.length; i += 1) {
    out[i] = Math.max(out[i], out[i - 1] + 1);
  }
  // 顶出 100 时从高到低回压，保证每一档都还在 1–100
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const cap = PERCENT_MAX - (out.length - 1 - i);
    if (out[i] > cap) out[i] = cap;
  }
  // 兜底：回压后不许掉进 0（0 在这一层表示「关闭」，不能由钳制产生）
  for (let i = 0; i < out.length; i += 1) {
    const floor = 1 + i;
    if (out[i] < floor) out[i] = floor;
  }
  return out;
}

/**
 * 规整三档提醒的百分比。
 *
 * 每一项：输入里合法就用输入，否则用 `base` 里合法的，再否则用 DEFAULT_SETTINGS。
 * 然后只挑出**大于 0** 的档（0 = 关闭，不参与阶梯），按从小到大排序、撑成严格递增，
 * 再按「交接 → 折叠 → 用完」的顺序回填到原本就大于 0 的位置；原本是 0 的档保持 0。
 *
 * 注意这里**只有三档**：写长期记忆（ledgerPercent）是独立一档，不参与这条阶梯，
 * 由 normalizeSettings 单独钳制。
 *
 * 例：`50/0/90` 原样；`0/70/50` → `0/50/70`；`0/0/0` 原样（三档全关）；
 * `0/70/70` → `0/70/71`。
 */
function normalizePercents(src, fallback) {
  const keys = ['handoverPercent', 'compactSoonPercent', 'nearlyFullPercent'];
  const picked = keys.map(
    (key) => clampPercent(src[key]) ?? clampPercent(fallback[key]) ?? DEFAULT_SETTINGS[key],
  );
  // 0 的档整档不参与递增；只把开着的档排成阶梯
  const ladder = makeStrictlyIncreasing(picked.filter((value) => value > 0).sort((a, b) => a - b));
  let cursor = 0;
  const out = {};
  keys.forEach((key, index) => {
    out[key] = picked[index] > 0 ? ladder[cursor++] : 0;
  });
  return out;
}

/**
 * 把任意输入规整成一份合法设置。
 *
 * 每一项：输入里合法就用输入，否则用 `base` 里合法的，再否则用 DEFAULT_SETTINGS。
 * 永远返回新对象，不修改入参。
 */
export function normalizeSettings(input, base) {
  const src = isPlainObject(input) ? input : {};
  const fallback = isPlainObject(base) ? base : {};

  const clockFile =
    validClockFile(src.clockFile) ??
    validClockFile(fallback.clockFile) ??
    DEFAULT_SETTINGS.clockFile;

  const clockIntervalHours =
    validHours(src.clockIntervalHours) ??
    validHours(fallback.clockIntervalHours) ??
    DEFAULT_SETTINGS.clockIntervalHours;

  // 四个布尔同一套规则：只认布尔，非布尔回落 base，再回落出厂默认（都是 true）。
  // 三个勾都叫「写交接」，M6 起只管自己那一档的提醒里带不带交接区写法指引，不决定提醒发不发。
  const injectPerTurn = pickBoolean(src, fallback, 'injectPerTurn');
  const handoverTemplateEnabled = pickBoolean(src, fallback, 'handoverTemplateEnabled');
  const compactSoonHandoverEnabled = pickBoolean(src, fallback, 'compactSoonHandoverEnabled');
  const nearlyFullHandoverEnabled = pickBoolean(src, fallback, 'nearlyFullHandoverEnabled');

  const percents = normalizePercents(src, fallback);
  // 「写长期记忆」档已停用（2026-12-19）：不管输入/base 里是多少（老文件残留 59 也一样），
  // 一律规整为 0 → 宿主那边的注入条件永远不会成立。
  const ledgerPercent = 0;

  // 记忆库整理提醒：-1 = 关闭；0–6 = 周几。默认周日。
  const memoryReminderWeekday =
    validMemoryWeekday(src.memoryReminderWeekday) ??
    validMemoryWeekday(fallback.memoryReminderWeekday) ??
    DEFAULT_SETTINGS.memoryReminderWeekday;

  const scopeSessions =
    normalizeSessionList(src.scopeSessions) ??
    normalizeSessionList(fallback.scopeSessions) ??
    [...DEFAULT_SETTINGS.scopeSessions];

  // 特殊提醒：跟着 scopeSessions 同一套回落（非法 → base → 出厂默认空表）。
  const sessionExtras =
    normalizeSessionExtras(src.sessionExtras) ??
    normalizeSessionExtras(fallback.sessionExtras) ??
    { ...DEFAULT_SETTINGS.sessionExtras };

  const timeZone =
    validTimeZone(src.timeZone) ??
    validTimeZone(fallback.timeZone) ??
    DEFAULT_SETTINGS.timeZone;

  // 核心数据目录：跟 clockFile 同一个规则，只认绝对路径。
  const coreDir =
    validClockFile(src.coreDir) ??
    validClockFile(fallback.coreDir) ??
    DEFAULT_SETTINGS.coreDir;

  // 核心注入的四个布尔开关：跟别的布尔同一套规则（只认真正的 boolean，否则回落 base → 默认 true）。
  const coreInjectA = pickBoolean(src, fallback, 'coreInjectA');
  const coreBStart = pickBoolean(src, fallback, 'coreBStart');
  const coreBWatermark = pickBoolean(src, fallback, 'coreBWatermark');
  const coreInjectC = pickBoolean(src, fallback, 'coreInjectC');

  const coreABudgetTokens =
    validBudgetTokens(src.coreABudgetTokens) ??
    validBudgetTokens(fallback.coreABudgetTokens) ??
    DEFAULT_SETTINGS.coreABudgetTokens;

  // M9 收尾带起点：跟其它百分比同一套（取整 + 钳制到 0–100，0 合法 = 关闭）；非数字回落 base → 默认 40。
  const compactStartPercent =
    clampPercent(src.compactStartPercent) ??
    clampPercent(fallback.compactStartPercent) ??
    DEFAULT_SETTINGS.compactStartPercent;

  // M10 压缩模式：只认 off / dry / live；非法回落 base → 默认 off（绝不因写错就开清）。
  const compactMode =
    validCompactMode(src.compactMode) ??
    validCompactMode(fallback.compactMode) ??
    DEFAULT_SETTINGS.compactMode;

  // M10 备份目录：合法绝对路径才收；空串/非法回落 base → 默认空串（= 跟随 coreDir）。
  const compactBackupDir =
    validCompactBackupDir(src.compactBackupDir) ??
    validCompactBackupDir(fallback.compactBackupDir) ??
    DEFAULT_SETTINGS.compactBackupDir;

  // M10：收尾提醒自定义文案。字符串 → trim + 截断到 4000 字；显式非字符串 → ''；
  // 字段缺省（undefined）→ 回落 base（partial POST 不会冲掉已有自定义文案）→ 默认 ''。
  let compactReminderText;
  if (src.compactReminderText === undefined) {
    compactReminderText =
      typeof fallback.compactReminderText === 'string'
        ? fallback.compactReminderText.trim().slice(0, COMPACT_REMINDER_TEXT_MAX)
        : '';
  } else if (typeof src.compactReminderText !== 'string') {
    compactReminderText = '';
  } else {
    compactReminderText = src.compactReminderText.trim().slice(0, COMPACT_REMINDER_TEXT_MAX);
  }

  // 2026-12-25：清理前保留对话原文的条数与字数上限（均为 0 起整数；0 = 不留原文）。
  const compactTailCount =
    validNumberRange(src.compactTailCount, 0, COMPACT_TAIL_COUNT_MAX, true) ??
    validNumberRange(fallback.compactTailCount, 0, COMPACT_TAIL_COUNT_MAX, true) ??
    DEFAULT_SETTINGS.compactTailCount;
  const compactTailMaxChars =
    validNumberRange(src.compactTailMaxChars, 0, COMPACT_TAIL_MAX_CHARS, true) ??
    validNumberRange(fallback.compactTailMaxChars, 0, COMPACT_TAIL_MAX_CHARS, true) ??
    DEFAULT_SETTINGS.compactTailMaxChars;

  // M8 模块开关：缺省全开；非法项回落 base，再回落默认 true。
  const modules = normalizeModules(src.modules, fallback.modules);

  // M14 单工具开关：缺省全开；非法项回落 base，再回落默认 true。
  const skillToolsEnabled = normalizeSkillToolsEnabled(src.skillToolsEnabled, fallback.skillToolsEnabled);

  // 联想 / 灵活注入（2026-12-22）：模块开关是 modules['core-recall']；数值超范围 / 非法回落 base → 默认。
  // 2026-12-23 双路：按问题 / 按思考各一个开关和阈值。旧字段 recallThreshold 只认作
  // 「按思考阈值」的迁移来路（2.16/2.17 它就是思考阈值），不再出现在返回值里。
  const recallModel =
    validNonEmptyText(src.recallModel) ??
    validNonEmptyText(fallback.recallModel) ??
    DEFAULT_SETTINGS.recallModel;
  const recallUrl =
    validNonEmptyText(src.recallUrl) ??
    validNonEmptyText(fallback.recallUrl) ??
    DEFAULT_SETTINGS.recallUrl;
  const recallQuestionEnabled = pickBoolean(src, fallback, 'recallQuestionEnabled');
  const recallThinkingEnabled = pickBoolean(src, fallback, 'recallThinkingEnabled');
  const recallQuestionThreshold =
    validNumberRange(src.recallQuestionThreshold, 0, 1) ??
    validNumberRange(fallback.recallQuestionThreshold, 0, 1) ??
    DEFAULT_SETTINGS.recallQuestionThreshold;
  const recallThinkingThreshold =
    validNumberRange(src.recallThinkingThreshold, 0, 1) ??
    validNumberRange(src.recallThreshold, 0, 1) ??
    validNumberRange(fallback.recallThinkingThreshold, 0, 1) ??
    validNumberRange(fallback.recallThreshold, 0, 1) ??
    DEFAULT_SETTINGS.recallThinkingThreshold;
  const recallTopK =
    validNumberRange(src.recallTopK, 1, 10, true) ??
    validNumberRange(fallback.recallTopK, 1, 10, true) ??
    DEFAULT_SETTINGS.recallTopK;
  const recallMaxChars =
    validNumberRange(src.recallMaxChars, 100, 4000, true) ??
    validNumberRange(fallback.recallMaxChars, 100, 4000, true) ??
    DEFAULT_SETTINGS.recallMaxChars;
  const recallTimeoutMs =
    validNumberRange(src.recallTimeoutMs, 200, 30000, true) ??
    validNumberRange(fallback.recallTimeoutMs, 200, 30000, true) ??
    DEFAULT_SETTINGS.recallTimeoutMs;
  const recallSources = normalizeRecallSources(src.recallSources, fallback.recallSources);

  // 空闲心跳（2026-12-23）：分钟数 1–1440 的整数；会话列表去空白/去重，空数组合法（= 没有会话收到）。
  const idleHeartbeatMinutes =
    validNumberRange(src.idleHeartbeatMinutes, 1, 1440, true) ??
    validNumberRange(fallback.idleHeartbeatMinutes, 1, 1440, true) ??
    DEFAULT_SETTINGS.idleHeartbeatMinutes;
  const idleHeartbeatSessions =
    normalizeSessionList(src.idleHeartbeatSessions) ??
    normalizeSessionList(fallback.idleHeartbeatSessions) ??
    [...DEFAULT_SETTINGS.idleHeartbeatSessions];
  const idleHeartbeatPeakEnabled = pickBoolean(src, fallback, 'idleHeartbeatPeakEnabled');

  // 2026-12-27：心跳提示自定义文案。字符串 → trim + 截断到 4000 字；显式非字符串 → ''；
  // 字段缺省（undefined）→ 回落 base（partial POST 不会冲掉已有自定义文案）→ 默认 ''（= 内置默认文案）。
  let idleHeartbeatText;
  if (src.idleHeartbeatText === undefined) {
    idleHeartbeatText =
      typeof fallback.idleHeartbeatText === 'string'
        ? fallback.idleHeartbeatText.trim().slice(0, IDLE_HEARTBEAT_TEXT_MAX)
        : '';
  } else if (typeof src.idleHeartbeatText !== 'string') {
    idleHeartbeatText = '';
  } else {
    idleHeartbeatText = src.idleHeartbeatText.trim().slice(0, IDLE_HEARTBEAT_TEXT_MAX);
  }

  return {
    scopeSessions,
    sessionExtras,
    clockFile,
    clockIntervalHours,
    injectPerTurn,
    handoverPercent: percents.handoverPercent,
    handoverTemplateEnabled,
    compactSoonPercent: percents.compactSoonPercent,
    compactSoonHandoverEnabled,
    nearlyFullPercent: percents.nearlyFullPercent,
    nearlyFullHandoverEnabled,
    ledgerPercent,
    memoryReminderWeekday,
    timeZone,
    coreDir,
    coreInjectA,
    coreBStart,
    coreBWatermark,
    coreInjectC,
    coreABudgetTokens,
    compactStartPercent,
    compactMode,
    compactBackupDir,
    compactReminderText,
    compactTailCount,
    compactTailMaxChars,
    modules,
    skillToolsEnabled,
    recallModel,
    recallUrl,
    recallQuestionEnabled,
    recallThinkingEnabled,
    recallQuestionThreshold,
    recallThinkingThreshold,
    recallTopK,
    recallMaxChars,
    recallTimeoutMs,
    recallSources,
    idleHeartbeatMinutes,
    idleHeartbeatSessions,
    idleHeartbeatPeakEnabled,
    idleHeartbeatText,
  };
}

/**
 * 这个会话是否落在生效范围内（scopeSessions）。
 *
 * - `sessions` 空数组（或压根不是数组）→ true，所有会话都生效；
 * - 非空时只要会话 id **等于**某一项、或**以某一项开头**就算命中（方便只写
 *   `session-3df4e987` 这种前缀）；
 * - 空串项一律跳过：`''` 是所有字符串的前缀，留着会让范围形同虚设。
 *
 * 纯函数、不抛，宿主 pre-step 与测试共用这一份。
 */
export function inScope(sessions, sessionId) {
  if (!Array.isArray(sessions) || sessions.length === 0) return true;
  const id = typeof sessionId === 'string' ? sessionId : String(sessionId ?? '');
  for (const item of sessions) {
    if (typeof item !== 'string') continue;
    const prefix = item.trim();
    if (prefix === '') continue;
    if (id === prefix || id.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * 这个会话有没有特殊提醒（sessionExtras）。
 *
 * - 键可以是完整会话 id 或前缀（跟 `inScope` 同一套匹配规则）；
 * - 返回拍平的字符串数组；没有就返回空数组，不抛。
 */
export function sessionExtrasFor(extras, sessionId) {
  if (!isPlainObject(extras)) return [];
  const id = typeof sessionId === 'string' ? sessionId : String(sessionId ?? '');
  const out = [];
  for (const [prefix, texts] of Object.entries(extras)) {
    if (typeof prefix !== 'string' || prefix.trim() === '') continue;
    const key = prefix.trim();
    if (id === key || id.startsWith(key)) {
      if (Array.isArray(texts)) out.push(...texts);
    }
  }
  return out;
}

/**
 * 读设置文件并规整；文件不存在、不是 JSON、读失败一律返回 null（不抛）。
 * `base` 是缺项时的兜底，默认 DEFAULT_SETTINGS；宿主要让 patch 里的 config 优先时传它。
 */
export function readSettings(filePath, base = DEFAULT_SETTINGS) {
  try {
    const raw = readFileSync(filePath, 'utf8');
    return normalizeSettings(JSON.parse(raw), base);
  } catch {
    return null;
  }
}

/** 写设置文件（UTF-8，两空格缩进，末尾换行）。父目录不存在先建；失败抛错。 */
export function writeSettings(filePath, value) {
  const text = JSON.stringify(value, null, 2);
  if (typeof text !== 'string') throw new TypeError('设置内容无法序列化成 JSON');
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${text}\n`, 'utf8');
}
