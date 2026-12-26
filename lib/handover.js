/**
 * 交接文件：**一天一份**，多个会话往同一份里加自己的段。
 *
 * M6（2026-12-19）起 index.js 不再 import 本模块、不再写 report-cache 的 交接-*.md：
 * 交接改写到核心数据目录的交接区（handover/todo.jsonl + handover/daily/<日期>.jsonl），
 * 由模型用 core_handover 工具写。这里的纯函数（文件名 / 模板 / 更新块）只留作历史与兼容，
 * 对应测试仍在；新逻辑不要再用它写盘。
 *
 * 为什么改成一天一份（2026-11-29）：原来按会话分文件（`交接-日期-会话id.md`），
 * 同一天三个会话先后到 50% 就会生成三份互不包含的交接，而「先读最新那份」等于
 * 丢掉两份，还不报警。改成一天一份之后，「今天所有会话的结论」只有一个地方。
 *
 * 结构：
 *   # 交接 · 2026-11-29
 *
 *   > 说明
 *
 *   ## 会话 3df4e987 · 09:12
 *   ### 一、本场做了什么
 *   …
 *
 *   ## 更新 · 3df4e987 · 71%（10:30）
 *   （这一档的进展、新结论、状态变化，补在这里）
 *
 * 这个文件只依赖 node 内建，**不 import 任何 @deepseek-ai 包**：插件是从工作区
 * junction 进 profile 的，裸 import 会按真实路径解析，加载阶段直接失败且不留明显报错。
 * 因此 `node test/handover.test.mjs` 也能直接加载它，不用起宿主、不用装依赖。
 *
 * 这里只放**纯**事：文件名怎么拼、正文长什么样。写盘交给 index.js。
 */
import { join } from 'node:path';

/** 只要「年-月-日」这种已经成型的字符串，原样返回，免得被 Date.parse 按 UTC 解释。 */
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 会话 id 截出来最多这么多个字符。 */
const SHORT_ID_LEN = 8;

/**
 * DSH 的会话 id 常见形态是 `session-3df4e987-ca1a-...`：直接取「前 8 位」会得到
 * `session_`，所有会话的段落标题就一模一样了。拼短 id 时先摘掉这个公共前缀再取前 8 位。
 */
const SESSION_PREFIX_RE = /^session[-_:]/i;

/** 同步出来的「最新」副本名字（固定名，接手时读它）。 */
export const LATEST_COPY_NAME = '交接-最新.md';

function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * 把 Date / 毫秒 / ISO 字符串 / `yyyy-mm-dd` 统一成 `yyyy-MM-dd`。
 *
 * - `yyyy-mm-dd` 字符串原样返回（这是「日期」而不是「时刻」，不该再经时区换算）；
 * - Date 与毫秒值按**本地时区**取年月日；
 * - 不合法（空值、坏字符串、Invalid Date）一律退回「今天」，不抛错 ——
 *   交接模板是辅助产物，没有理由让一次坏参数打断注入。
 *
 * @param {Date|number|string} date
 * @returns {string} `yyyy-MM-dd`
 */
export function dateKey(date) {
  if (typeof date === 'string') {
    const trimmed = date.trim();
    if (DATE_KEY_RE.test(trimmed)) return trimmed;
  }

  let at = null;
  if (date instanceof Date) {
    at = date;
  } else if (typeof date === 'number' && Number.isFinite(date)) {
    at = new Date(date);
  } else if (typeof date === 'string' && date.trim() !== '') {
    const ms = Date.parse(date);
    if (Number.isFinite(ms)) at = new Date(ms);
  }
  if (at === null || !Number.isFinite(at.getTime())) at = new Date();

  return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`;
}

/**
 * 会话 id 洗成只含 `[A-Za-z0-9_]` 的形式：其余字符（`-`、`:`、空格、`/` 之类）
 * 逐个换成 `_`。空值或洗完是空的，退回 `unknown`。
 *
 * 换掉而不是删掉，是为了让 `session-ab:cd` 和 `sessionabcd` 不会撞成同一个短 id。
 */
function sanitizeSessionId(sessionId) {
  const clean = String(sessionId ?? '').replace(/[^A-Za-z0-9]/g, '_');
  return /^[A-Za-z0-9_]+$/.test(clean) && !/^_+$/.test(clean) ? clean : 'unknown';
}

/** 段落标题里用的「会话 id 前 8 位」：先摘 `session-` 公共前缀，不足 8 位就全用。 */
export function sessionHead(sessionId) {
  const clean = sanitizeSessionId(sessionId);
  const withoutPrefix = clean.replace(SESSION_PREFIX_RE, '');
  return (withoutPrefix === '' ? clean : withoutPrefix).slice(0, SHORT_ID_LEN);
}

/**
 * 交接文件名：`交接-<yyyy-MM-dd>.md`（一天一份，不再带会话 id）。
 *
 * 例：`dayFileName(new Date('2026-11-18T10:00:00+08:00'))` → `交接-2026-11-18.md`。
 *
 * @param {Date|number|string} date 生成日期
 * @returns {string} 纯文件名（不含目录）
 */
export function dayFileName(date) {
  return `交接-${dateKey(date)}.md`;
}

/** 判断「这份文件里有没有这个会话的段」用的标记（不含时间，便于跨次比对）。 */
export function sessionMarker(sessionId) {
  return `## 会话 ${sessionHead(sessionId)} ·`;
}

/**
 * 文件头：一天一份，所以标题只写日期。
 *
 * @param {Date|number|string} date 生成日期
 * @returns {string} Markdown 正文，末尾带一个换行
 */
export function renderFileHeader(date) {
  return `# 交接 · ${dateKey(date)}

> 一天一份：同一天里多个会话各自的结论都往这份里加（每个会话一个「## 会话 xxxx」段）。
> **只往自己的段里追加，不要整份重写这个文件**——多会话共用一份，整份覆盖会把别人的段抹掉（2026-12-04 丢过一次）。
> 写这份时顺手给「report-cache\\成长记录\\索引.md」补一行（当天最值钱的那条，一句即可；细节留在各自记录里）。
> **账本两边都记**：先列今天做成了什么（记为什么成），再列哪里翻了（记怎么不再发生）；只列坑的账是错题本。
> **归哪层、怎么分**：见 report-cache\\记录制度.md——长期记忆放「要回来的」，交接放「要对上的」，md 放「要翻的」；做事账与情绪账分开写。
> 填完把「四、要落账的条目」处理掉；接手的会话先读这份，再看有没有「更新」块。
`;
}

/** 更新块里的时间：只认非空字符串，其它一律退回 `--:--`，免得拼出 `（undefined）`。 */
function updateTimeText(timeText) {
  if (typeof timeText !== 'string') return '--:--';
  const text = timeText.trim();
  return text === '' ? '--:--' : text;
}

/**
 * 某个会话的**首段**（五段模板）。
 *
 * 五段写死不做成配置：模板是给人填的骨架，不是功能开关。配置化的下一步一定是
 * 「五个字段各自开关」，那只会让每一份交接长得不一样，下次开工还得先猜少了哪段。
 *
 * @param {Date|number|string} date 生成日期
 * @param {string} sessionId 会话 id
 * @param {string} timeText 触发时刻 `HH:mm`
 * @returns {string} Markdown 段，末尾带一个换行
 */
export function renderSessionSection(date, sessionId, timeText) {
  const head = sessionHead(sessionId);
  return `
## 会话 ${head} · ${updateTimeText(timeText)}

### 一、本场做了什么

（3–5 条，一句话一条）

### 二、下一场必须知道的

（路径、版本、坑、在哪找东西；写得让下一个我不用翻聊天记录）

### 三、没做完的

（带为什么没做，以及卡在哪）

### 四、要落账的条目

（每条形如：
编号 / 原话或来源 / 决策 / 代价 / 反例 / 被压掉的细节
写完在这里标「已落账」，定期整理时一眼看得出哪些还没归并）

### 五、这次有没有改热记忆

（有则写改了什么、什么时候；没有就写「没有」）
`;
}

/** 更新块标题里的百分数：取 0–100 的整数；坏参数按 0 处理，保证标题总能成型。 */
function updatePercent(percent) {
  const value = Number(percent);
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * 交接文件的**更新块**：折叠 / 用完两档到水位时追加到当天那份文件末尾。
 *
 * 标题里带会话短 id——一天一份之后，不写 id 就分不清这块是谁的进展。
 *
 * @param {number} percent 触发这一块的档位百分比（70 / 90，或用户改过的值）
 * @param {string} timeText 触发时刻，`HH:mm`
 * @param {string} sessionId 会话 id（写成短 id）
 * @returns {string} Markdown 更新块，末尾带一个换行
 */
export function renderUpdateBlock(percent, timeText, sessionId) {
  return `
## 更新 · ${sessionHead(sessionId)} · ${updatePercent(percent)}%（${updateTimeText(timeText)}）

（这一档的进展、新结论、状态变化，补在这里）
`;
}

/**
 * 交接该落到哪个目录（纯函数，不读盘）。
 *
 * 优先级：设置里填的 `handoverDir` > 记住的值（latched，第一个触发提醒的会话定下来的）>
 * 从工作区推（`<workspace>/report-cache`）> 兜底目录（调用方一般给 `~/.dsh/aux`）。
 *
 * 「默认放在第一个用提醒的会话的工作区里」这件事靠 latched 实现：一旦定下来就不再变，
 * 免得同一个人的交接散在好几个工作区。
 *
 * @returns {{dir: string, latch: string}} latch 是应当被记住的值（本轮算出来是什么就记什么）。
 */
export function resolveHandoverDir({ handoverDir = '', latched = '', workspace = '', fallback = '' } = {}) {
  const clean = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : '');
  const fixed = clean(handoverDir);
  if (fixed !== '') return { dir: fixed, latch: clean(latched) };
  const remembered = clean(latched);
  if (remembered !== '') return { dir: remembered, latch: remembered };
  const ws = clean(workspace);
  const dir = ws !== '' ? join(ws, 'report-cache') : clean(fallback);
  return { dir, latch: dir };
}

/**
 * 从整份交接里切出「某个会话的那一段」（从 `## 会话 <短id> ·` 到下一个二级标题）。
 *
 * 多会话共用一份文件时，"这份写了没有"不能看全文件——别的会话填过了不代表本会话填了。
 * 找不到这一场就返回 null（调用方据此判断"段还没建"）。
 */
export function sessionSectionText(fullText, sessionId) {
  const text = typeof fullText === 'string' ? fullText : '';
  const start = text.indexOf(sessionMarker(sessionId));
  if (start === -1) return null;
  const rest = text.slice(start);
  const next = rest.indexOf('\n## ', 1);
  return next === -1 ? rest : rest.slice(0, next);
}
