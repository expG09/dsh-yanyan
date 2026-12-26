/**
 * 压缩 · 清理前留最近几句对话原文（2026-12-25）。
 *
 * 清理会把整段 surface 换成一句 stub；交接摘要只记「完成了什么」，接不住「上一句在说什么」。
 * 这里在清理前按当前 surface 的原始顺序，从最新一条往前收真正的对话文字：
 *   - 只收 user/message（真人发的）和 assistant/message 的 text 块；
 *   - 跳过 system/developer、tool/result、主注入 / 联想 / 心跳 / 上次清理的 stub、以及只有工具调用或思考的消息；
 *   - 从最新往前拿，整条能塞进字数上限就整条留；最新一条单独就超上限时只留开头到上限；再往前放不下就停；
 *   - 最后按时间顺序反转，渲染成「用户：…」「我：…」。
 *
 * 纯函数、不读 store、不抛；条数按「用户、我各算一条」；字数只算原文，不算标题与说话人标签。
 * 默认由设置 `compactTailCount` = 6、`compactTailMaxChars` = 1500 控制；任一为 0 = 不留原文。
 */
export const COMPACT_TAIL_TITLE = '【清理前 · 最近对话原文】';
export const DEFAULT_COMPACT_TAIL_COUNT = 6;
export const DEFAULT_COMPACT_TAIL_MAX_CHARS = 1500;
export const COMPACT_TAIL_COUNT_MAX = 50;
export const COMPACT_TAIL_MAX_CHARS = 20000;

const IDLE_HEARTBEAT_RPC_PREFIX = 'idle-heartbeat-';

/** 把 content 数组里的 text 块连起来（只用可见文字，思考 reasoning 不算）。 */
function joinTextBlocks(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').replace(/\r\n?/g, '\n').trim();
}

/** 一条事件是不是「真正的对话消息」→ { role, text } 或 null。 */
function dialogueOf(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  if (event.type === 'user/message') {
    const msg = data.message && typeof data.message === 'object' ? data.message : data;
    const source = (msg && msg.source) || data.source;
    // core / aux / compact-checkpoint / 心跳都不是真人说的话（与 core-recall.extractUserText 同口径）。
    if (source && source.kind && source.kind !== 'user') return null;
    if (source && typeof source.rpcId === 'string' && source.rpcId.startsWith(IDLE_HEARTBEAT_RPC_PREFIX)) return null;
    const text = joinTextBlocks(msg.content ?? data.content);
    return text === '' ? null : { role: 'user', text };
  }
  if (event.type === 'assistant/message') {
    const msg = data.message && typeof data.message === 'object' ? data.message : data;
    const text = joinTextBlocks(msg.content ?? data.content);
    return text === '' ? null : { role: 'assistant', text };
  }
  return null;
}

/**
 * 从当前 surface 抽最近几条对话原文。
 *
 * @param {object} input
 * @param {Array<object>} input.events 事件数组（按 seq 索引；可以含已不在 surface 的旧事件）
 * @param {Array<number>} input.surfaceNodes 当前 surface 的节点 seq 顺序（清理前）
 * @param {number} [input.count=6] 最多保留几条（用户 / 我 各算一条）
 * @param {number} [input.maxChars=1500] 保留原文的总字数上限
 * @returns {{messages: Array<{role: 'user'|'assistant', text: string}>, chars: number, truncated: boolean}}
 */
export function extractDialogueTail({
  events,
  surfaceNodes,
  count = DEFAULT_COMPACT_TAIL_COUNT,
  maxChars = DEFAULT_COMPACT_TAIL_MAX_CHARS,
} = {}) {
  const empty = { messages: [], chars: 0, truncated: false };
  if (!Array.isArray(events) || !Array.isArray(surfaceNodes)) return empty;
  const maxCount =
    typeof count === 'number' && Number.isInteger(count) && count > 0
      ? Math.min(count, COMPACT_TAIL_COUNT_MAX)
      : 0;
  const maxLength =
    typeof maxChars === 'number' && Number.isInteger(maxChars) && maxChars > 0
      ? Math.min(maxChars, COMPACT_TAIL_MAX_CHARS)
      : 0;
  if (maxCount === 0 || maxLength === 0) return empty;

  const bySeq = new Map();
  for (const event of events) {
    if (event && typeof event.seq === 'number' && Number.isFinite(event.seq)) bySeq.set(event.seq, event);
  }

  const picked = [];
  let chars = 0;
  let truncated = false;
  for (let i = surfaceNodes.length - 1; i >= 0 && picked.length < maxCount; i -= 1) {
    const event = bySeq.get(surfaceNodes[i]);
    const item = dialogueOf(event);
    if (item === null) continue;
    const left = maxLength - chars;
    if (item.text.length <= left) {
      picked.push(item);
      chars += item.text.length;
      continue;
    }
    // 最新一条自己就超上限：只留开头（至少留 1 个字），保证总字数不超 limit。
    if (picked.length === 0) {
      const kept = left > 1 ? `${item.text.slice(0, left - 1)}…` : item.text.slice(0, left);
      if (kept !== '') {
        picked.push({ role: item.role, text: kept });
        chars += kept.length;
        truncated = true;
      }
    }
    break;
  }
  picked.reverse();
  return { messages: picked, chars, truncated };
}

/** 渲染成 B 区里带标题的一段原文；没有可留的返回 ''。 */
export function renderRecentDialogueTail(options = {}) {
  const { messages } = extractDialogueTail(options);
  if (messages.length === 0) return '';
  const lines = [COMPACT_TAIL_TITLE];
  for (const item of messages) {
    lines.push(`${item.role === 'assistant' ? '我' : '用户'}：${item.text}`);
  }
  return lines.join('\n');
}
