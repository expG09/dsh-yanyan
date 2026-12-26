/**
 * 核心插件 · M2 注入的纯函数部分（不碰 DSH API，不读写文件，不 import @deepseek-ai/*）。
 *
 * 输入：当前生效的设置（coreInjectA / coreBStart / coreBWatermark / coreInjectC /
 * coreABudgetTokens）、store.listEntries() 读出来的条目、sessionId、turn、step、
 * 当前水位、最近一次 compaction/summary 的 seq、以及本会话的 B 区状态。
 * 输出：这一轮要追加的若干条消息文本（每条已带 `<system-reminder>` 外框）+ 下一份 B 区状态。
 *
 * 区是功能区（只管什么时候注入）：A 每轮 / B 固定 / C 隔几轮 / D 按需，D 不注入（只给工具按需读）。
 * 「核心」是条目上的 core 标记，跟区是两个维度；注入时标了 core:true 的条目头写成【编号·核心】。
 * A / B / C 都只在 `step === 1` 做。
 *
 * B 区状态（按 sessionId 存在 aux 的 state 文件里，结构见 normalizeCoreBState）：
 *   - baselineSeq：已处理到的最新 `compaction/summary` 的 seq（没有就是 null）；
 *   - startAt：上次注入「开场/折叠后」的 ISO 时间；
 *   - watermarkNotified：本周期已经按水位注过的 B 条目 id 数组。
 *
 * 「周期」= 会话第一次 pre-step，或最近一次压缩之后。到周期边界就重置
 * watermarkNotified；coreBStart 开着时再把 remind.atStart !== false 的 B 条目注一次。
 * coreBStart=false 只关掉「开场/折叠后」这一下，不影响水位触发；水位触发同理。
 *
 * 长度：用 Math.ceil(字符数 * 0.7) 粗估 token。只有 A 区超 coreABudgetTokens 时
 * 追加一行「A 区已超预算」，且仍然整段注入。
 */

/** 三个功能区的注入小标题（区只管注入时机；是不是核心看条目上的 core 标记）。 */
export const CORE_SECTIONS = Object.freeze({
  A: '【功能区 · 每轮】',
  B: '【功能区 · 固定】',
  C: '【功能区 · 隔几轮】',
});

/** 没有给预算时的兜底（settings 里默认 4096）。 */
export const DEFAULT_CORE_BUDGET_TOKENS = 4096;

const ZONE_ORDER = Object.freeze({ A: 0, B: 1, C: 2 });

/** M2 文档规定的粗估：Math.ceil(字符数 * 0.7)。 */
export function estimateCoreTokens(text) {
  return Math.ceil(String(text ?? '').length * 0.7);
}

/** 条目 scope 是否对当前会话生效：all:true / 或 sessions 里含当前 sessionId（完全相等）。 */
export function scopeMatchesSession(entry, sessionId) {
  const scope = entry && typeof entry === 'object' ? entry.scope : undefined;
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) return true;
  const sessions = Array.isArray(scope.sessions) ? scope.sessions : [];
  const all = scope.all === undefined ? sessions.length === 0 : scope.all === true;
  if (all) return true;
  const id = sessionId === undefined || sessionId === null ? '' : String(sessionId);
  return id !== '' && sessions.includes(id);
}

function numberPart(id) {
  const match = /^[A-Za-z](\d+)$/.exec(String(id ?? ''));
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

/** 按「区字母 → 编号数字」排序（A < B < C），不改入参。 */
export function sortCoreEntries(entries) {
  return [...(Array.isArray(entries) ? entries : [])].filter(Boolean).sort((a, b) => {
    const za = ZONE_ORDER[a?.zone] ?? 9;
    const zb = ZONE_ORDER[b?.zone] ?? 9;
    if (za !== zb) return za - zb;
    const na = numberPart(a?.id);
    const nb = numberPart(b?.id);
    if (na !== nb) return na - nb;
    return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
  });
}

/** 一条条目的文本：`【A1】标题\n正文`（正文为空就只留标题行）；core:true 的写成 `【A1·核心】标题`。 */
export function renderCoreEntry(entry) {
  const title = typeof entry?.title === 'string' ? entry.title : '';
  const body = typeof entry?.body === 'string' ? entry.body : '';
  const coreMark = entry?.core === true ? '·核心' : '';
  const head = `【${entry?.id ?? '?'}${coreMark}】${title}`;
  return body === '' ? head : `${head}\n${body}`;
}

/**
 * 把一个区的条目拼成一条注入文本。
 * @returns {{text: string, tokens: number, overBudget: boolean}}
 */
export function renderCoreSection(zone, entries, options = {}) {
  const heading = CORE_SECTIONS[zone];
  if (heading === undefined) throw new Error(`未知核心区: ${String(zone)}（只认 A/B/C）`);
  const sorted = sortCoreEntries(entries);
  const lines = ['<system-reminder>', heading, ...sorted.map(renderCoreEntry), '</system-reminder>'];
  const baseText = lines.join('\n');
  const tokens = estimateCoreTokens(baseText);
  const budget = options?.budget;
  let text = baseText;
  let overBudget = false;
  if (zone === 'A' && typeof budget === 'number' && Number.isFinite(budget) && tokens > budget) {
    overBudget = true;
    const warn = `（A 区已超预算：约 ${tokens} / ${budget} token，请提醒主人调大）`;
    // 警告行放在 `</system-reminder>` 之前，整条消息仍全部包在框里。
    const at = text.lastIndexOf('\n</system-reminder>');
    text = at >= 0 ? `${text.slice(0, at)}\n${warn}${text.slice(at)}` : `${text}\n${warn}`;
  }
  return { text, tokens, overBudget };
}

/** 待做里的一行：压掉换行/多余空白并截断，避免一条超长待做撑爆开场注入。 */
function digestLine(text, max = 200) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 每日条目 id（`YYYY-MM-DD-NN`）里的日期；解析不了返回 null。 */
function dailyIdDay(id) {
  const match = /^(\d{4}-\d{2}-\d{2})-\d+$/.exec(String(id ?? ''));
  return match ? match[1] : null;
}

/**
 * M10：B 区开场注入附带的「交接区摘要」——待做清单 + 最近一天的每日条目。
 * 纯函数：由 wiring 读好 store.listTodo() / listDaily() 传进来再渲染。
 *   - todos：全部待做（这里最多显示 20 条，其余提示用工具看全集）；
 *   - daily：调用方用 latestDayDaily() 挑好的「最近有记录的那天（id 日期最大）的全部每日条目」；
 *     本函数**逐条全部列出、不截数量、不按 1~3 条截**，每条按 1. 2. 3. … 编号，带 id、正文；
 *     有 `moment` / `span` 也一并列出（正文/moment/span 不截断，只压换行）。
 * 两者都空 → 返回 ''（不附任何东西）。文本放在 B 区的 `<system-reminder>` 框里。
 */
export function renderHandoverDigest({ todos = [], daily = [] } = {}) {
  const todoList = (Array.isArray(todos) ? todos : []).filter((item) => item && typeof item === 'object');
  const dailyList = (Array.isArray(daily) ? daily : []).filter((item) => item && typeof item === 'object');
  if (todoList.length === 0 && dailyList.length === 0) return '';
  const lines = ['【交接区 · 开场摘要】'];
  if (todoList.length === 0) {
    lines.push('待做：（无）');
  } else {
    lines.push(`待做（${todoList.length} 条）：`);
    const shown = todoList.slice(0, 20);
    for (const item of shown) {
      lines.push(`- ${item.id ?? '?'} ${digestLine(item.text)}`);
    }
    if (todoList.length > shown.length) {
      lines.push(`- …还有 ${todoList.length - shown.length} 条（用 core_search where=handover 看全部）`);
    }
  }
  if (dailyList.length === 0) {
    lines.push('最近完成：（无）');
  } else {
    let day = null;
    for (const item of dailyList) {
      const d = dailyIdDay(item.id);
      if (d !== null && (day === null || d > day)) day = d;
    }
    lines.push(day === null ? `最近完成（共 ${dailyList.length} 条）：` : `最近完成（${day}，共 ${dailyList.length} 条）：`);
    dailyList.forEach((item, index) => {
      const text = String(item.text ?? '').replace(/\s+/g, ' ').trim();
      lines.push(`${index + 1}. [${item.id ?? '?'}] ${text}`);
      if (typeof item.moment === 'string' && item.moment.trim() !== '') {
        lines.push(`   那一刻：${item.moment.replace(/\s+/g, ' ').trim()}`);
      }
      if (typeof item.span === 'string' && item.span.trim() !== '') {
        lines.push(`   时段：${item.span.replace(/\s+/g, ' ').trim()}`);
      }
    });
  }
  return lines.join('\n');
}

/**
 * 规整一份 B 区会话状态；不是普通对象就返回 null（= 还没有状态）。
 * 只保留认识的字段，坏值各自回落（baselineSeq → null，startAt → null，watermarkNotified → []）。
 */
export function normalizeCoreBState(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const rawBase = value.baselineSeq;
  const baselineSeq =
    typeof rawBase === 'number' && Number.isInteger(rawBase) && rawBase >= 0 ? rawBase : null;
  const startAt = typeof value.startAt === 'string' && value.startAt !== '' ? value.startAt : null;
  const watermarkNotified = [];
  if (Array.isArray(value.watermarkNotified)) {
    for (const item of value.watermarkNotified) {
      if (typeof item === 'string' && item !== '' && !watermarkNotified.includes(item)) {
        watermarkNotified.push(item);
      }
    }
  }
  return { baselineSeq, startAt, watermarkNotified };
}

/** 规整 aux-state.json 里的 coreB（sessionId → 状态）；坏项丢掉，不抛。 */
export function normalizeCoreBStore(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [sessionId, state] of Object.entries(value)) {
    if (typeof sessionId !== 'string' || sessionId === '') continue;
    const normalized = normalizeCoreBState(state);
    if (normalized !== null) out[sessionId] = normalized;
  }
  return out;
}

function positiveEveryX(value) {
  let n = value;
  if (typeof n === 'string' && n.trim() !== '') n = Number(n);
  if (typeof n === 'number' && Number.isInteger(n) && n >= 1) return n;
  return 5;
}

function validWatermark(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 0 || value > 100) return null;
  return value;
}

/**
 * 规划这一轮（pre-step）的核心注入。
 *
 * @param {object} input
 * @param {Array<object>} [input.entries] 条目数组（全部区；enabled:false 与 scope 不符的会被跳过）
 * @param {object} [input.settings] 生效设置（缺的开关按「默认 true」处理）
 * @param {string} [input.sessionId]
 * @param {number} [input.turn] 1 起的轮次
 * @param {number} [input.step] 步；只有 1 才注入
 * @param {number|null} [input.watermarkPercent] 当前上下文占比（0–100；读不到 / null → 水位触发跳过）
 * @param {number|null} [input.latestCompactionSeq] 会话日志里最新 compaction/summary 的 seq（没有为 null）
 * @param {object|null} [input.state] 本会话上一份 B 区状态（没有为 null）
 * @param {string} [input.now] startAt 用的 ISO 时间（测试可传）
 * @param {string} [input.handoverDigest] M10：B 区「开场注入」时附在 B 消息末尾的交接区摘要
 *   （renderHandoverDigest 的输出；空串/缺省 = 不附。只在 startInjected 的那一次生效）
 * @returns {{
 *   messages: Array<{zone: 'A'|'B'|'C', text: string, tokens: number, overBudget: boolean}>,
 *   state: object|null,
 *   boundary: boolean,
 *   startInjected: boolean,
 *   watermarkIds: string[],
 * }}
 */
export function planCoreInjection(input = {}) {
  const settings = input.settings && typeof input.settings === 'object' ? input.settings : {};
  const sessionId =
    input.sessionId === undefined || input.sessionId === null ? '' : String(input.sessionId);
  const turn = Number.isFinite(input.turn) ? Math.floor(input.turn) : null;
  const step = input.step;
  const previousState = normalizeCoreBState(input.state);
  const out = {
    messages: [],
    state: previousState,
    boundary: false,
    startInjected: false,
    watermarkIds: [],
  };

  // M2 文档：只当每轮第一步做；其它 step 一条都不注、状态也不动。
  if (step !== 1) return out;

  const usable = (Array.isArray(input.entries) ? input.entries : [])
    .filter((entry) => entry && typeof entry === 'object' && entry.enabled !== false)
    .filter((entry) => scopeMatchesSession(entry, sessionId));

  // ── A 区：每轮 ─────────────────────────────────────────────
  if (settings.coreInjectA !== false) {
    const entries = usable.filter((entry) => entry.zone === 'A');
    if (entries.length > 0) {
      const section = renderCoreSection('A', entries, {
        budget:
          typeof settings.coreABudgetTokens === 'number'
            ? settings.coreABudgetTokens
            : DEFAULT_CORE_BUDGET_TOKENS,
      });
      out.messages.push({ zone: 'A', ...section });
    }
  }

  // ── B 区：固定区 · 事件触发 ────────────────────────────────
  const bEntries = usable.filter((entry) => entry.zone === 'B');
  const startOn = settings.coreBStart !== false;
  const watermarkOn = settings.coreBWatermark !== false;
  if (bEntries.length > 0 && (startOn || watermarkOn)) {
    const latestSeq =
      typeof input.latestCompactionSeq === 'number' &&
      Number.isInteger(input.latestCompactionSeq) &&
      input.latestCompactionSeq >= 0
        ? input.latestCompactionSeq
        : null;

    const state = previousState ?? { baselineSeq: null, startAt: null, watermarkNotified: [] };
    // 会话第一次 pre-step（还没有状态），或上次之后又出现了新的 compaction/summary → 新周期开始。
    const boundary =
      previousState === null ||
      (latestSeq !== null && (state.baselineSeq === null || latestSeq > state.baselineSeq));
    out.boundary = boundary;

    const startItems = [];
    if (boundary) {
      state.baselineSeq = latestSeq;
      state.watermarkNotified = [];
      if (startOn) {
        for (const entry of bEntries) {
          // atStart 缺省视为 true；显式 false 才不参加「开场/折叠后」。
          if (entry.remind?.atStart !== false) startItems.push(entry);
        }
      }
    }

    const percent =
      typeof input.watermarkPercent === 'number' && Number.isFinite(input.watermarkPercent)
        ? input.watermarkPercent
        : null;
    const notified = new Set(state.watermarkNotified);
    const startIds = new Set(startItems.map((entry) => entry.id));
    const watermarkItems = [];
    if (watermarkOn && percent !== null) {
      for (const entry of bEntries) {
        if (startIds.has(entry.id)) continue;
        const threshold = validWatermark(entry.remind?.watermark);
        if (threshold === null) continue;
        if (percent >= threshold && !notified.has(entry.id)) watermarkItems.push(entry);
      }
      // 本次「开场/折叠后」已经带上的条目，如果水位也到了，就同时记成这个周期已注过，
      // 免得下一轮又被水位触发重复注一遍。
      for (const entry of startItems) {
        const threshold = validWatermark(entry.remind?.watermark);
        if (threshold !== null && percent >= threshold) notified.add(entry.id);
      }
      for (const entry of watermarkItems) notified.add(entry.id);
    }
    state.watermarkNotified = [...notified];

    const items = sortCoreEntries([...startItems, ...watermarkItems]);
    if (items.length > 0) {
      const section = renderCoreSection('B', items);
      let text = section.text;
      const digest = typeof input.handoverDigest === 'string' ? input.handoverDigest.trim() : '';
      if (startItems.length > 0 && digest !== '') {
        const at = text.lastIndexOf('\n</system-reminder>');
        text = at >= 0 ? `${text.slice(0, at)}\n${digest}${text.slice(at)}` : `${text}\n${digest}`;
      }
      const tokens = text === section.text ? section.tokens : estimateCoreTokens(text);
      out.messages.push({ zone: 'B', text, tokens, overBudget: false });
      if (startItems.length > 0) {
        state.startAt =
          typeof input.now === 'string' && input.now !== '' ? input.now : new Date().toISOString();
        out.startInjected = true;
      }
      out.watermarkIds = watermarkItems.map((entry) => entry.id);
    }
    out.state = state;
  }

  // ── C 区：每 X 轮（turn 从 1 起，turn % everyX === 0 时注） ──
  if (settings.coreInjectC !== false && turn !== null && turn >= 1) {
    const entries = usable
      .filter((entry) => entry.zone === 'C')
      .filter((entry) => turn % positiveEveryX(entry.remind?.everyX) === 0);
    if (entries.length > 0) {
      out.messages.push({ zone: 'C', ...renderCoreSection('C', entries) });
    }
  }

  return out;
}
