/**
 * 联想 / 灵活注入（2026-12-22，T1 + T7；2026-12-23 双路：按问题 + 按思考）
 *
 * 做什么：
 *   两路各自可开可关、各用各的阈值：
 *   - 按问题（recallQuestionEnabled / recallQuestionThreshold）：拿这一轮真正的用户消息
 *     （source.kind 是 user）去嵌入；2026-12-22 的原始做法，2026-12-23 按 owner 要求补回。
 *   - 按思考（recallThinkingEnabled / recallThinkingThreshold）：读会话里上一条带
 *     reasoning 的 assistant/message，拿最新那段思考去嵌入；2026-12-23 加。
 *   两路都在「D 区启用条目 + 交接待做 + 交接每日 + 人物 + 日记 + 想说」里找最像的几条。
 *   过阈值且够确定才追加一条 aux user 消息——只是把旧事递到眼前，不是指令。
 *
 * 防噪声（owner 2026-12-23：「具体怎么不变成噪声你看着办」）：
 *   - 按思考：同一段思考只查一次（按 assistant/message 事件的 seq 记录，内存态）；
 *     太短的思考（< RECALL_MIN_THINKING_CHARS）不当查询（多是「继续」「下一步」的过场）；
 *     阈值默认 0.70（按思考实测：0.65 时 115 个 turn 里 56 个会注，0.70 时 36 个）。
 *   - 按问题：同一 turn 的同一句话只查一次；阈值默认 0.50（按问题实测：相关约
 *     0.50–0.59，噪声约 0.41–0.48）。
 *   - 按问题不把 idle-heartbeat 的提示当真人消息（2026-12-25）：它的 source.kind 也是 user，
 *     按 source.rpcId 前缀 `idle-heartbeat-` 跳过（认身份，不看正文关键词）。
 *   - 两路合起来一个 turn 最多注一次；合并后仍受 recallTopK / recallMaxChars 管。
 *
 * 约定（和 owner 议定）：
 *   - 整篇不切段；索引只存向量 + 指针（id + 内容 hash），命中时取原文再做摘要。
 *   - 命中注入 ≤100 字给全文、超出摘前后 50 字 + 编号，形如 `〔想起〕[联想 D123#ab12cd34]`。
 *     用法说明（不一定相关、不想提就放下、发现不对回源头改）放在核心 B 区固定提醒里，
 *     联想条目本身不再重复那段长说明。
 *   - 同一会话按「当前上下文（session.surface.nodes 对应的事件）里的 [联想 id#hash]」去重；
 *     折叠/清空后标记不在 = 可以重注；内容 hash 变了算新的。
 *   - 每轮最多 recallTopK 条、总长约 recallMaxChars 字内；什么都不命中就不注入。
 *   - 不去改任何条目的数据（没有 recalledAt 之类标记）：去重只看当前上下文里的 [联想 id#hash]；
 *     联想递出来过一次，只要还在上下文里就不会再递；折叠/清空后标记没了才可能再递
 *     （owner 2026-12-22 晚：「直接去掉这个功能，反正让它联想出来一次就不会被联想了」）。
 *   - 本地短超时；Ollama 不在就跳过（记诊断日志，不抛穿 pre-step）。
 *   - 开关是 modules['core-recall']（默认关）；来源 recallSources：D区 / 交接 / 人物 / 日记 可各自开关；
 *     两路各自的开关与阈值、条数 / 模型 / 地址 / 超时可配。
 *
 * 只依赖 node 内置模块和 core-store 的数据形状，不 import @deepseek-ai 包。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { moduleEnabled } from './settings.js';

export const RECALL_INDEX_VERSION = 1;
export const RECALL_INDEX_FILENAME = 'recall-index.json';
/** 注入消息里的标记：[联想 D123#ab12cd34]（hash 固定 8 位 hex）。 */
export const RECALL_MARKER_RE = /\[联想\s+([^\]\s#]+)#([0-9a-f]{8})\]/g;
/** 思考正文至少这么长才拿去查（过场念头不查）。 */
export const RECALL_MIN_THINKING_CHARS = 40;
/** idle-heartbeat 投的提示也带 source.kind === 'user'，用它的 requestId 前缀认（见 idle-heartbeat.js 的 nextRequestId）。 */
export const IDLE_HEARTBEAT_RPC_PREFIX = 'idle-heartbeat-';

/** 内容指纹（8 位 hex）：内容变了 hash 就变，算新条目。 */
export function sha8(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 8);
}

/** 从一段文本里找出所有 [联想 id#hash] 标记。 */
export function extractRecallMarkers(text) {
  const out = [];
  const s = String(text ?? '');
  const re = new RegExp(RECALL_MARKER_RE.source, 'g');
  let m;
  while ((m = re.exec(s)) !== null) out.push({ id: m[1], hash: m[2] });
  return out;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 联想候选 kind → 来源开关键（D区 / 交接 / 人物 / 日记）。 */
export const RECALL_KIND_SOURCE = Object.freeze({
  entry: 'd',
  todo: 'handover',
  daily: 'handover',
  person: 'people',
  diary: 'diary',
  wish: 'diary',
});

/**
 * 把 store 里的数据收成联想候选。每条：{ id, kind, label, text, hash }
 *   kind: entry(D 区) | todo(交接待做) | daily(交接每日) | person(人物) | diary(日记) | wish(想说)
 * 只收 D 区里 enabled 的条目（A/B/C 走每轮/固定注入，不进联想）。
 * options.sources：{d, handover, people, diary}，false 的来源不收（缺省全收）。
 */
export function collectRecallItems(store, options = {}) {
  const items = [];
  const sources = isPlainObject(options.sources) ? options.sources : null;
  const on = (key) => sources === null || sources[key] !== false;
  const add = (id, kind, label, text, extra = {}) => {
    if (id === undefined || id === null || id === '') return;
    const clean = String(text ?? '').replace(/\r\n/g, '\n').trim();
    if (clean === '') return;
    items.push({ id: String(id), kind, label: String(label ?? ''), text: clean, hash: sha8(clean), ...extra });
  };

  if (on('d')) {
    let entries = [];
    try {
      entries = [...store.listEntries({ zone: 'D' })];
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry || entry.enabled === false) continue;
      add(entry.id, 'entry', entry.title || entry.id, `${entry.title ?? ''}\n${entry.body ?? ''}`);
    }
  }

  if (on('handover') && typeof store.listTodo === 'function') {
    for (const todo of [...store.listTodo()]) {
      add(todo?.id, 'todo', `待做 · ${todo?.id ?? ''}`, todo?.text);
    }
  }

  if (on('handover') && typeof store.listDaily === 'function') {
    for (const daily of [...store.listDaily()]) {
      if (!daily) continue;
      // 看旧数据里有没有 recalledAt 都照收；去重只靠上下文里的 [联想 id#hash] 标记。
      const parts = [daily.text];
      if (daily.moment) parts.push(`那一刻：${daily.moment}`);
      if (daily.span) parts.push(`时段：${daily.span}`);
      add(daily.id, 'daily', `交接每日 · ${daily.id}`, parts.join('\n'));
    }
  }

  if (on('people') && typeof store.listPeople === 'function') {
    for (const person of [...store.listPeople()]) {
      const name = typeof person?.name === 'string' ? person.name : '';
      const aliases = Array.isArray(person?.aliases) ? person.aliases.filter((x) => typeof x === 'string' && x.trim() !== '') : [];
      const head = aliases.length > 0 ? `${name}（别名：${aliases.join('、')}）` : name;
      add(person?.id, 'person', `人物 · ${name}`, `${head}\n${person?.body ?? ''}`);
    }
  }

  if (on('diary') && typeof store.listDiary === 'function') {
    for (const d of [...store.listDiary()]) {
      add(d?.id, 'diary', `日记 · ${String(d?.id ?? '').slice(0, 11)}`, d?.text);
    }
  }

  if (on('diary') && typeof store.listWish === 'function') {
    for (const w of [...store.listWish()]) {
      const to = typeof w?.to === 'string' && w.to !== '' ? `\n说给：${w.to}` : '';
      add(w?.id, 'wish', `想说 · ${w?.id ?? ''}`, `${w?.text ?? ''}${to}`);
    }
  }

  return items;
}

/** 这条 user 消息是不是 idle-heartbeat 投的提示（不是真人在说话）。 */
export function isIdleHeartbeatRequest(message) {
  const rpcId = message?.source?.rpcId;
  return typeof rpcId === 'string' && rpcId.startsWith(IDLE_HEARTBEAT_RPC_PREFIX);
}

/** 当前这道用户消息的文字（只取真正的用户消息；core/aux 注入的另有 source.kind）。 */
export function extractUserText(messages) {
  if (!Array.isArray(messages)) return '';
  const parts = [];
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    if (message.source && message.source.kind && message.source.kind !== 'user') continue;
    if (isIdleHeartbeatRequest(message)) continue;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

/** 一条 assistant/message 事件里的思考正文（reasoning block 的 text），没有就 ''。 */
export function extractReasoningText(event) {
  const content = Array.isArray(event?.data?.message?.content) ? event.data.message.content : [];
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/** 一批会话事件里 seq 最大的、带思考的 assistant/message：{ seq, text } 或 null。 */
export function latestAssistantReasoning(events) {
  if (!Array.isArray(events)) return null;
  let best = null;
  for (const event of events) {
    if (!event || event.type !== 'assistant/message') continue;
    if (typeof event.seq !== 'number' || !Number.isFinite(event.seq)) continue;
    const text = extractReasoningText(event);
    if (text === '') continue;
    if (best === null || event.seq > best.seq) best = { seq: event.seq, text };
  }
  return best;
}

/**
 * 当前上下文里已经出现过的联想标记。读 session.surface.nodes 对应的事件（只看还在上下文里的）；
 * 没有 surface（老会话 / 测试替身）就退化成全部事件。
 */
export async function collectSeenMarkers(session) {
  const seen = new Set();
  if (!session || typeof session.readEvents !== 'function' || typeof session.seq !== 'number') return seen;
  let events = [];
  try {
    events = await session.readEvents(0, session.seq);
  } catch {
    return seen;
  }
  if (!Array.isArray(events)) return seen;
  const bySeq = new Map();
  for (const event of events) {
    if (event && typeof event.seq === 'number') bySeq.set(event.seq, event);
  }
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [...bySeq.keys()];
  for (const seq of nodes) {
    const event = bySeq.get(seq);
    // 真实事件两种形状：user/message 的正文在 data.content（没有 message 包裹），
    // assistant/message 等才在 data.message.content；两种都认，少一种就会永远 seen 为空。
    const content = Array.isArray(event?.data?.message?.content)
      ? event.data.message.content
      : event?.data?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object' || typeof block.text !== 'string') continue;
      for (const marker of extractRecallMarkers(block.text)) seen.add(`${marker.id}#${marker.hash}`);
    }
  }
  return seen;
}

/** 余弦相似度；长度不等或零向量返回 0。 */
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** 摘要：≤max 字给全文；超出摘前后各 50 字（中间 …）。空白折成单个空格。 */
export function makeRecallSnippet(text, max = 100) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, 50)}…${s.slice(-50)}`;
}

/**
 * 选命中：给 items（collectRecallItems 的结果）、索引里的向量表、查询向量、设置，返回排好序的命中。
 * 约束：分数 ≥ threshold；去重（seen 里的 id#hash）；交接每日今天已 recalled 的 collect 已滤掉；
 * topK 条；整段文本不超过 maxChars。
 */
export function pickRecallHits({ items, indexItems, queryVector, threshold, topK, maxChars, seen }) {
  const seenSet = seen instanceof Set ? seen : new Set();
  const scored = [];
  for (const item of items ?? []) {
    const rec = indexItems?.[item.id];
    if (!rec || !Array.isArray(rec.vec) || rec.hash !== item.hash) continue;
    if (seenSet.has(`${item.id}#${item.hash}`)) continue;
    const score = cosineSimilarity(queryVector, rec.vec);
    if (!Number.isFinite(score) || score < threshold) continue;
    scored.push({ ...item, score });
  }
  scored.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
  const picked = [];
  let total = 0;
  for (const hit of scored) {
    if (picked.length >= topK) break;
    const snippet = makeRecallSnippet(hit.text);
    const line = `〔想起〕[联想 ${hit.id}#${hit.hash}] ${hit.label}\n${snippet}`;
    if (picked.length > 0 && total + line.length + 1 > maxChars) continue;
    picked.push({ id: hit.id, kind: hit.kind, label: hit.label, hash: hit.hash, score: hit.score, snippet });
    total += line.length + 1;
  }
  return picked;
}

/**
 * 双路（按问题 / 按思考）合并选命中：每路用自己的阈值单独过线，再把两边的命中按
 * id#hash 合并（同一记住下来源、取最高分），最后统一套 topK 与 maxChars 预算。
 * queries: [{ kind: 'question' | 'thinking', vector, threshold }]
 */
export function pickRecallHitsMulti({ items, indexItems, queries, topK, maxChars, seen }) {
  const byKey = new Map();
  for (const query of queries ?? []) {
    if (!query || !Array.isArray(query.vector)) continue;
    const got = pickRecallHits({
      items,
      indexItems,
      queryVector: query.vector,
      threshold: query.threshold,
      topK,
      maxChars,
      seen,
    });
    for (const hit of got) {
      const key = `${hit.id}#${hit.hash}`;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, { ...hit, sources: [query.kind] });
      } else {
        if (!prev.sources.includes(query.kind)) prev.sources.push(query.kind);
        if (hit.score > prev.score) prev.score = hit.score;
      }
    }
  }
  const sorted = [...byKey.values()].sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
  const picked = [];
  let total = 0;
  for (const hit of sorted) {
    if (picked.length >= topK) break;
    const line = `〔想起〕[联想 ${hit.id}#${hit.hash}] ${hit.label}\n${hit.snippet}`;
    if (picked.length > 0 && total + line.length + 1 > maxChars) continue;
    picked.push(hit);
    total += line.length + 1;
  }
  return picked;
}

/** 拼成注入文本：每条以〔想起〕开头，后跟去重用的 [联想 id#hash] 与摘要。 */
export function buildRecallText(hits) {
  const lines = [];
  for (const hit of hits) {
    lines.push(`〔想起〕[联想 ${hit.id}#${hit.hash}] ${hit.label}`);
    lines.push(hit.snippet);
  }
  return lines.join('\n');
}

/* ─────────────── 向量索引文件 ─────────────── */

export function recallIndexPath(store) {
  return join(store.dir, RECALL_INDEX_FILENAME);
}

export function readRecallIndex(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!isPlainObject(raw) || !isPlainObject(raw.items)) return null;
    return raw;
  } catch {
    return null;
  }
}

export function writeRecallIndex(file, index) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(index)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 清理失败不掩盖原始异常 */
    }
    throw error;
  }
}

function defaultFetch(...args) {
  if (typeof globalThis.fetch !== 'function') throw new Error('fetch 不可用');
  return globalThis.fetch(...args);
}

/** 调 Ollama 的 /api/embed；返回与 input 等长的向量数组。带超时。 */
export async function embedWithOllama(input, { url, model, timeoutMs = 2500, fetchImpl = defaultFetch }) {
  const endpoint = `${url.replace(/\/+$/, '')}/api/embed`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, Number(timeoutMs) || 2500));
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input }),
      signal: controller.signal,
    });
    if (!res || !res.ok) throw new Error(`Ollama 嵌入失败：HTTP ${res ? res.status : '??'}`);
    const json = await res.json();
    if (!Array.isArray(json?.embeddings) || json.embeddings.length !== input.length) {
      throw new Error('Ollama 嵌入返回形状不对（embeddings 长度不匹配）');
    }
    return json.embeddings;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 刷新（增量）联想索引：对比现有 index 与全量候选的 hash，只嵌入新增/改动的，删掉不再存在的。
 * 返回 { index, items, embedded, saved }。Ollama 调用失败时抛错（由调用方决定是否忽略）。
 */
export async function refreshRecallIndex({ store, settings, fetchImpl = defaultFetch, now = () => new Date() }) {
  const settingsSafe = settings ?? {};
  const model = typeof settingsSafe.recallModel === 'string' && settingsSafe.recallModel.trim() !== ''
    ? settingsSafe.recallModel.trim()
    : 'qwen3-embedding:0.6b';
  const url = typeof settingsSafe.recallUrl === 'string' && settingsSafe.recallUrl.trim() !== ''
    ? settingsSafe.recallUrl.trim()
    : 'http://127.0.0.1:11434';
  const timeoutMs = Number.isFinite(settingsSafe.recallTimeoutMs) ? settingsSafe.recallTimeoutMs : 2500;
  const file = recallIndexPath(store);
  const previous = readRecallIndex(file);
  const base =
    previous && previous.version === RECALL_INDEX_VERSION && previous.model === model
      ? previous
      : { version: RECALL_INDEX_VERSION, model, updatedAt: null, items: {} };

  const items = collectRecallItems(store);
  const wanted = new Set(items.map((item) => item.id));
  const nextItems = {};
  let changed = false;
  const need = [];
  for (const item of items) {
    const rec = base.items?.[item.id];
    if (rec && rec.hash === item.hash && Array.isArray(rec.vec) && rec.vec.length > 0) {
      nextItems[item.id] = rec;
    } else {
      need.push(item);
    }
  }
  const previousCount = isPlainObject(base.items) ? Object.keys(base.items).length : 0;
  if (previousCount !== Object.keys(nextItems).length) changed = true;

  if (need.length > 0) {
    // 分批嵌入，避免一次请求太大
    const vectors = [];
    const batchSize = 32;
    for (let i = 0; i < need.length; i += batchSize) {
      const batch = need.slice(i, i + batchSize).map((item) => item.text);
      const got = await embedWithOllama(batch, { url, model, timeoutMs, fetchImpl });
      vectors.push(...got);
    }
    for (let i = 0; i < need.length; i += 1) {
      const item = need[i];
      nextItems[item.id] = { kind: item.kind, hash: item.hash, vec: vectors[i] };
    }
    changed = true;
  }

  const index = {
    version: RECALL_INDEX_VERSION,
    model,
    updatedAt: changed ? now().toISOString() : base.updatedAt,
    items: nextItems,
  };
  if (changed) {
    try {
      writeRecallIndex(file, index);
    } catch {
      /* 写索引失败不影响这一轮用内存里的 index */
    }
  }
  return { index, items, embedded: need.length, saved: changed };
}

/**
 * wiring：createCoreRecall 由 index.js 在 apply 里建一份。
 *   - planInjection({ agent, messages, turn })：两路查询（按问题 / 按思考，各自可关、各有阈值）
 *     合并命中；有命中返回要追加的 aux user 消息，否则 null。
 *   - 索引刷新节流：同一 store 每 30 秒最多刷新一次（改动会在下一拍被索引到）。
 */
export function createCoreRecall({ getStore, getSettings, diag = () => {}, fetchImpl = defaultFetch, now = () => new Date(), refreshMs = 30000 }) {
  const lastRefresh = new Map();
  const lastIndex = new Map();
  /** 会话 id → { nextSeq, latest, consumedSeq, lastInjectedTurn, lastQuestionKey }：只有内存态；重启后重扫也无害。 */
  const scanState = new Map();

  function scanFor(agent) {
    const session = agent?.session ?? null;
    const key = String(session?.header?.id ?? session?.id ?? agent?.id ?? 'unknown');
    let scan = scanState.get(key);
    if (!scan) {
      scan = { nextSeq: 0, latest: null, consumedSeq: null, lastInjectedTurn: null, lastQuestionKey: null };
      scanState.set(key, scan);
    }
    return { session, scan };
  }

  /** 增量读会话事件，返回本会话目前最新的一段思考 {seq,text}；没有新的就还是上次那段。 */
  async function newestThinking(agent) {
    const { session, scan } = scanFor(agent);
    if (!session || typeof session.readEvents !== 'function') return scan.latest;
    const total = typeof session.seq === 'number' && Number.isFinite(session.seq) ? session.seq : null;
    try {
      if (total === null || scan.nextSeq < total) {
        const events = await session.readEvents(scan.nextSeq, total === null ? undefined : total);
        const list = Array.isArray(events) ? events : [];
        const latest = latestAssistantReasoning(list);
        if (latest && (scan.latest === null || latest.seq > scan.latest.seq)) scan.latest = latest;
        scan.nextSeq = total === null ? scan.nextSeq + list.length : total;
      }
    } catch (err) {
      diag(`recall thinking scan failed ${String(err?.message ?? err)}`);
      return null;
    }
    return scan.latest;
  }

  async function ensureIndex(store, settings) {
    const key = recallIndexPath(store);
    const last = lastRefresh.get(key) ?? 0;
    const ts = now().getTime();
    if (lastIndex.has(key) && ts - last < refreshMs) return lastIndex.get(key);
    const refreshed = await refreshRecallIndex({ store, settings, fetchImpl, now });
    lastIndex.set(key, refreshed);
    lastRefresh.set(key, ts);
    return refreshed;
  }

  async function planInjection({ agent, messages, turn } = {}) {
    const settings = getSettings();
    if (!moduleEnabled(settings, 'core-recall')) return null;
    const { scan } = scanFor(agent);
    // 一个 turn 最多一次：两路共用这道闸，长回合里每步都端旧事上来就开始吵了。
    if (Number.isInteger(turn) && scan.lastInjectedTurn === turn) return null;

    // ── 按问题：这一轮真正的用户消息；同一个 turn 的同一句话只查一次 ──
    let questionText = '';
    let questionKey = null;
    if (settings.recallQuestionEnabled !== false) {
      const raw = extractUserText(messages).replace(/\r\n/g, '\n').trim();
      if (raw !== '') {
        const key = `${Number.isInteger(turn) ? turn : 'n'}:${sha8(raw)}`;
        if (scan.lastQuestionKey !== key) {
          questionText = raw;
          questionKey = key;
        }
      }
    }

    // ── 按思考：本会话最新一段思考；同一段（seq）只查一次，太短的过场不查 ──
    let thinking = null;
    if (settings.recallThinkingEnabled !== false) {
      const latest = await newestThinking(agent);
      if (latest && scan.consumedSeq !== latest.seq) {
        scan.consumedSeq = latest.seq;
        const text = String(latest.text ?? '').replace(/\r\n/g, '\n').trim();
        if (text.length >= RECALL_MIN_THINKING_CHARS) thinking = { seq: latest.seq, text };
      }
    }

    if (questionText === '' && thinking === null) return null;

    const store = getStore();
    const seen = await collectSeenMarkers(agent?.session ?? null);
    const refreshed = await ensureIndex(store, settings);

    // 两路合成一次 Ollama 调用（input 数组）；向量回来后每路按自己的阈值过滤。
    const inputs = [];
    const routed = [];
    if (questionText !== '') {
      routed.push({ kind: 'question', at: inputs.length });
      inputs.push(questionText.slice(0, 4000));
    }
    if (thinking !== null) {
      routed.push({ kind: 'thinking', at: inputs.length });
      inputs.push(thinking.text.slice(0, 4000));
    }
    const vectors = await embedWithOllama(inputs, {
      url: settings.recallUrl,
      model: settings.recallModel,
      timeoutMs: settings.recallTimeoutMs,
      fetchImpl,
    });
    if (questionKey !== null) scan.lastQuestionKey = questionKey;

    const queries = [];
    for (const route of routed) {
      if (route.kind === 'question') {
        const threshold = typeof settings.recallQuestionThreshold === 'number' ? settings.recallQuestionThreshold : 0.50;
        queries.push({ kind: 'question', vector: vectors[route.at], threshold });
      } else {
        const threshold =
          typeof settings.recallThinkingThreshold === 'number'
            ? settings.recallThinkingThreshold
            : typeof settings.recallThreshold === 'number'
              ? settings.recallThreshold
              : 0.70;
        queries.push({ kind: 'thinking', vector: vectors[route.at], threshold });
      }
    }
    const topK = Number.isInteger(settings.recallTopK) ? settings.recallTopK : 2;
    const maxChars = Number.isInteger(settings.recallMaxChars) ? settings.recallMaxChars : 600;
    const hits = pickRecallHitsMulti({
      // 来源只在 pick 这一层过滤：索引照样覆盖全部来源（切来切去不用重新嵌入）
      items: refreshed.items.filter((item) => settings?.recallSources?.[RECALL_KIND_SOURCE[item.kind]] !== false),
      indexItems: refreshed.index.items,
      queries,
      topK,
      maxChars,
      seen,
    });
    if (hits.length === 0) return null;

    if (Number.isInteger(turn)) scan.lastInjectedTurn = turn;
    // 不再给条目写 recalledAt：同一条只要还在上下文里（标记还在），下次 pickRecallHits 就会跳过。
    const text = buildRecallText(hits);
    const sourceLabel = [...new Set(hits.flatMap((h) => h.sources ?? []))].join('+');
    diag(
      `recall inject source=${sourceLabel} seq=${thinking ? thinking.seq : '-'} turn=${Number.isInteger(turn) ? turn : '-'} hits=${hits
        .map((h) => `${h.id}#${h.hash}:${h.score.toFixed(3)}`)
        .join(',')}`,
    );
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: {
        kind: 'aux',
        form: 'snapshot',
        sections: [{ name: 'aux-recall', text }],
      },
    };
  }

  return { planInjection };
}
