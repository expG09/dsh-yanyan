/**
 * 压缩 · 把整段 surface 换成一句「已清理」（M10；协议依据 docs/report/M7.md §1.3）。
 *
 * 不做 LLM 调用、不 import @deepseek-ai 包：直接对 Session 公开接口 `session.append(inputs)`
 * 批量提交 4 个事件（一次原子提交）：
 *   1. compaction/start   { compactionId, turn }
 *   2. compaction/summary { compactionId, summary:[{type:'text',text:'已清理'}], shadowedRange,
 *                           shadowedSeqs, shadowedTokenCount=<tokenMeter heuristic 合计>,
 *                           provider:'aux', model:'stub' }        ← 必须紧邻紧随的 replace
 *   3. user/message       { id, role:'user', content:[{type:'text',text:'已清理'}],
 *                           source:{ kind:'compact-checkpoint', compactionId } }
 *                          opts: { surfaceOp:{op:'replace',startSeq,endSeq},
 *                                  sourceEventSeqs:[startSeq, summarySeq, ...shadowedSeqs] }
 *   4. compaction/end     { compactionId, turn }
 *
 * 动手前的自检（M7 §1.2/§1.3，任何一条不过就 skip，不改会话）：
 *   - 能力探测：session.append / readEvents / surface.nodes / surface.replaceGeneration / seq /
 *     tokenMeter.measure 都在且形状对；
 *   - 锁：未闭合的 compaction/start（晚于最近的 session/end-seed）→ busy → skip；
 *   - 范围：node0 必须是 system/message（受保护，不能含进替换范围），替换 surface 位置 1..末尾；
 *   - 两端工具配对平衡：沿 surface 累计「assistant/message 的 tool-call 数 − tool/result 数」，
 *     替换起点之前的切点与末尾切点都必须为 0，且中途不能为负；
 *   - shadowedTokenCount：`tokenMeter.measure(session).nodes` 与 surface 顺序逐项对齐后，
 *     取被替换区间的 heuristicTokens 之和（不是 route-priced tokens）。
 *
 * Session.append 自己会校验 surface 元数据（范围、node0 保护、sourceEventSeqs 覆盖全部被遮蔽节点
 * 且更早/不重复）；工具配对与锁它不校验，所以这里自己查。append 失败会抛错，由调用方记日志、放弃本轮。
 */
import { randomUUID } from 'node:crypto';

/** 替换后 surface 上那句 stub 的文本（自带来意：正常收尾后清理，前情看本轮摘要与每日，别去翻会话文件）。 */
export const COMPACT_STUB_TEXT = '已清理，清理前已正常收尾。前情看本轮的交接摘要和最近每日，接着聊就好。';
/** compaction/summary 里的 provider / model。 */
export const COMPACT_PROVIDER = 'aux';
export const COMPACT_MODEL = 'stub';

/**
 * 能力探测：检查本会话/计量器是否满足直接写替换事务的形状。不抛错。
 * @returns {{ok: boolean, problems: string[]}}
 */
export function probeCompactCapability({ session, tokenMeter } = {}) {
  const problems = [];
  if (session === null || typeof session !== 'object') {
    problems.push('session');
  } else {
    if (typeof session.append !== 'function') problems.push('session.append');
    if (typeof session.readEvents !== 'function') problems.push('session.readEvents');
    if (!Number.isInteger(session.seq) || session.seq < 0) problems.push('session.seq');
    const surface = session.surface;
    if (surface === null || typeof surface !== 'object') {
      problems.push('session.surface');
    } else {
      if (!Array.isArray(surface.nodes)) problems.push('session.surface.nodes');
      if (typeof surface.replaceGeneration !== 'number') problems.push('session.surface.replaceGeneration');
    }
  }
  if (tokenMeter === null || typeof tokenMeter !== 'object' || typeof tokenMeter.measure !== 'function') {
    problems.push('tokenMeter.measure');
  }
  return problems.length === 0 ? { ok: true, problems: [] } : { ok: false, problems };
}

/**
 * 检查压缩锁：从日志里找最新的 compaction/start|end 与最新的 session/end-seed。
 * 最新的是 start 且它晚于（或不早于）最近的 end-seed → 锁被占（busy）。
 * @param {Array<object>} events 已提交的日志事件（顺序无关，按数组顺序取“最新”）
 * @returns {{ok: boolean, locked: boolean, reason?: string}}
 */
export function checkCompactionLock(events) {
  let latest = null; // { type: 'start'|'end', seq }
  let latestEndSeedSeq = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue;
    const seq = typeof event.seq === 'number' ? event.seq : null;
    if (event.type === 'compaction/start' || event.type === 'compaction/end') {
      if (seq !== null) latest = { type: event.type === 'compaction/start' ? 'start' : 'end', seq };
    } else if (event.type === 'session/end-seed' && seq !== null) {
      if (latestEndSeedSeq === null || seq > latestEndSeedSeq) latestEndSeedSeq = seq;
    }
  }
  if (latest === null || latest.type === 'end') return { ok: true, locked: false };
  if (latestEndSeedSeq !== null && latestEndSeedSeq > latest.seq) return { ok: true, locked: false };
  return { ok: false, locked: true, reason: 'compaction-lock-busy' };
}

/** 一个 surface 节点对「未配平工具调用数」的增量（M7 引的 tool-pairing.ts 口径）。 */
export function toolPairingDelta(event) {
  if (event?.type === 'assistant/message') {
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) return 0;
    return content.filter((block) => block?.type === 'tool-call').length;
  }
  if (event?.type === 'tool/result') return -1;
  return 0;
}

/**
 * 工具配对平衡检查：给定 surface 节点顺序与事件表，验证
 *   - 替换起点之前的切点平衡（inProgress === 0）；
 *   - 末尾切点平衡；
 *   - 中途从不出现「tool/result 多于 tool-call」的负余额。
 * @returns {{ok: boolean, reason?: string}}
 */
export function checkToolPairing({ nodes, eventsBySeq, startIdx, endIdx }) {
  let balance = 0;
  let balancedBeforeStart = false;
  for (let i = 0; i < nodes.length; i += 1) {
    const event = eventsBySeq.get(nodes[i]);
    if (event === undefined) return { ok: false, reason: `surface-node-missing:${nodes[i]}` };
    balance += toolPairingDelta(event);
    if (balance < 0) return { ok: false, reason: `tool-pairing-negative:${nodes[i]}` };
    if (i === startIdx - 1) balancedBeforeStart = balance === 0;
  }
  if (startIdx === 0) balancedBeforeStart = true;
  if (!balancedBeforeStart) return { ok: false, reason: 'tool-pairing-before-start' };
  if (endIdx !== nodes.length - 1) return { ok: false, reason: 'range-not-to-tail' };
  if (balance !== 0) return { ok: false, reason: 'tool-pairing-after-end' };
  return { ok: true };
}

function fail(reason, detail) {
  return detail === undefined ? { ok: false, reason } : { ok: false, reason, detail };
}

/**
 * 只读自检：算出这次替换的完整计划（不写会话）。任何一条不满足都返回 {ok:false, reason}。
 *
 * @param {object} input
 * @param {any} input.session
 * @param {Array<object>} input.events 已提交日志（至少含 0..seq-1 的全部事件，用于锁/配对）
 * @param {any} input.tokenMeter
 * @param {number} input.turn
 * @returns {{ok: true, plan: object} | {ok: false, reason: string, detail?: string}}
 */
export function inspectCompactPlan({ session, events, tokenMeter, turn }) {
  const surface = session?.surface;
  const nodes = Array.isArray(surface?.nodes) ? [...surface.nodes] : null;
  if (nodes === null || nodes.length === 0) return fail('empty-surface');
  if (nodes.length < 2) return fail('nothing-to-clean');

  const eventsBySeq = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event !== null && typeof event === 'object' && typeof event.seq === 'number') {
      eventsBySeq.set(event.seq, event);
    }
  }
  const head = eventsBySeq.get(nodes[0]);
  if (head === undefined || head.type !== 'system/message') return fail('node0-not-system');
  if (!Number.isInteger(turn) || turn < 0) return fail('bad-turn');

  const lock = checkCompactionLock(events);
  if (!lock.ok) return fail(lock.reason ?? 'compaction-lock-busy');

  // surface 节点 seq 必须都能在事件表里找到；替换范围 = 位置 1..末尾（node0 永远保留）。
  const startIdx = 1;
  const endIdx = nodes.length - 1;
  for (const seq of nodes) {
    if (!eventsBySeq.has(seq)) return fail(`surface-node-missing:${seq}`);
  }
  const pairing = checkToolPairing({ nodes, eventsBySeq, startIdx, endIdx });
  if (!pairing.ok) return fail(pairing.reason);

  // shadow price：tokenMeter 的 heuristic 口径，且节点必须与当前 surface 顺序逐项对齐。
  let measurement;
  try {
    measurement = tokenMeter.measure(session);
  } catch (error) {
    return fail('measure-failed', String(error?.message ?? error));
  }
  const meterNodes = Array.isArray(measurement?.nodes) ? measurement.nodes : [];
  if (meterNodes.length !== nodes.length) return fail('meter-nodes-mismatch');
  for (let i = 0; i < nodes.length; i += 1) {
    if (meterNodes[i]?.seq !== nodes[i]) return fail('meter-nodes-mismatch');
  }
  let shadowedTokenCount = 0;
  for (let i = startIdx; i <= endIdx; i += 1) {
    const tokens = meterNodes[i]?.heuristicTokens;
    if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) {
      return fail('meter-bad-heuristic-tokens');
    }
    shadowedTokenCount += tokens;
  }
  if (!Number.isFinite(shadowedTokenCount) || shadowedTokenCount < 0) {
    return fail('meter-bad-heuristic-tokens');
  }

  const shadowedSeqs = nodes.slice(startIdx, endIdx + 1);
  if (shadowedSeqs.includes(nodes[0])) return fail('range-includes-node0');

  const seq = session.seq;
  if (!Number.isInteger(seq) || seq < 0) return fail('bad-seq');
  if (!Number.isInteger(surface.replaceGeneration)) return fail('bad-replace-generation');

  return {
    ok: true,
    plan: {
      seq,
      replaceGeneration: surface.replaceGeneration,
      nodes,
      firstIdx: startIdx,
      endIdx,
      node0Seq: nodes[0],
      shadowedRange: { start: nodes[startIdx], end: nodes[endIdx] },
      shadowedSeqs,
      shadowedTokenCount,
      turn,
    },
  };
}

/**
 * 构造那批 4 个 append 输入（纯函数，便于单测校验形状）。seq 预测：start = plan.seq，
 * summary = +1，replace = +2，end = +3。
 */
export function buildStubBatch(plan, { compactionId = randomUUID(), messageId = randomUUID() } = {}) {
  const startSeq = plan.seq;
  const summarySeq = startSeq + 1;
  const replaceSeq = startSeq + 2;
  const endSeq = startSeq + 3;
  const summaryData = {
    compactionId,
    summary: [{ type: 'text', text: COMPACT_STUB_TEXT }],
    shadowedRange: { start: plan.shadowedRange.start, end: plan.shadowedRange.end },
    shadowedSeqs: [...plan.shadowedSeqs],
    shadowedTokenCount: plan.shadowedTokenCount,
    provider: COMPACT_PROVIDER,
    model: COMPACT_MODEL,
  };
  const messageData = {
    id: messageId,
    role: 'user',
    content: [{ type: 'text', text: COMPACT_STUB_TEXT }],
    source: { kind: 'compact-checkpoint', compactionId },
  };
  const inputs = [
    ['compaction/start', { compactionId, turn: plan.turn }],
    ['compaction/summary', summaryData],
    [
      'user/message',
      messageData,
      {
        surfaceOp: { op: 'replace', startSeq: plan.shadowedRange.start, endSeq: plan.shadowedRange.end },
        sourceEventSeqs: [startSeq, summarySeq, ...plan.shadowedSeqs],
      },
    ],
    ['compaction/end', { compactionId, turn: plan.turn }],
  ];
  return { compactionId, messageId, startSeq, summarySeq, replaceSeq, endSeq, inputs };
}

/**
 * 执行替换：一次 `session.append(batch)` 原子提交四个事件。成功返回标识；失败抛错。
 * 调用方必须先用 inspectCompactPlan 通过，并在 await 之后确认 surface/seq 没变。
 */
export function appendCompactStub({ session, plan, compactionId, messageId } = {}) {
  const batch = buildStubBatch(plan, { compactionId, messageId });
  const returned = session.append(batch.inputs);
  // append 成功即已提交（失败会抛）。返回的数组只取 seq 做记录；不因统计形状偶发不符而误判失败。
  const seqs = Array.isArray(returned) ? returned.map((event) => event?.seq ?? null) : [];
  return {
    ok: true,
    compactionId: batch.compactionId,
    messageId: batch.messageId,
    startSeq: batch.startSeq,
    summarySeq: batch.summarySeq,
    replaceSeq: batch.replaceSeq,
    endSeq: batch.endSeq,
    committedSeqs: seqs,
  };
}

/**
 * 一步到位（自检 + append），供单测/直接调用；正式接线由 core-compact 编排器先做备份与复验。
 */
export function applyCompactStub({ session, events, tokenMeter, turn, compactionId, messageId } = {}) {
  const probe = probeCompactCapability({ session, tokenMeter });
  if (!probe.ok) return { ok: false, skipped: true, reason: `probe:${probe.problems.join(',')}` };
  const inspected = inspectCompactPlan({ session, events, tokenMeter, turn });
  if (!inspected.ok) return { ok: false, skipped: true, reason: inspected.reason, detail: inspected.detail };
  return appendCompactStub({ session, plan: inspected.plan, compactionId, messageId });
}
