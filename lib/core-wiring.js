/**
 * core-wiring（M8 从 index.js 搬出，纯 adapter）：核心 A/B/C 注入的 wiring ——
 * 读条目 → 扫 compaction/summary → 调纯 planner `core-inject.planCoreInjection` → 写 B 状态 → 生成消息。
 *
 * 纯逻辑（分档、B 状态机、渲染）仍在 lib/core-inject.js；这里只做 IO/状态接线。
 * 是否注册/调用由 index.js 按模块开关 `core-wiring` 决定。
 */
import { randomUUID } from 'node:crypto';
import { coreDirOf, sessionExtrasFor } from './settings.js';
import { createStore } from './core-store.js';
import { normalizeCoreBState, planCoreInjection, renderHandoverDigest } from './core-inject.js';

/**
 * 当前设置对应的 core store 缓存（按 coreDir；目录变了就换一个）。
 * createStore 不碰 M1 的模块级活动目录；首次真的要注入/调工具/走路由时才建。
 */
export function createCoreStoreProvider({ diag }) {
  let coreStore = null;
  let coreStoreDir = null;
  return function coreStoreFor(settings) {
    const dir = coreDirOf(settings);
    if (coreStore === null || coreStoreDir !== dir) {
      coreStore = createStore(dir);
      coreStoreDir = dir;
      diag(`core store dir=${dir}`);
    }
    return coreStore;
  };
}

/**
 * M10（owner 纠正后的口径）：从 `store.listDaily()` 全量每日条目里，挑出「最近有记录的那天」
 * （按条目 id 的日期前缀取最大日期；不是按数组最后一条，也不按 at 时间）的**全部**条目。
 * 纯函数，不改入参；没有任何可解析日期的条目 → []。同一天内保持原数组顺序（1. 2. 3. …）。
 */
export function latestDayDaily(items) {
  const list = Array.isArray(items) ? items : [];
  let latestDay = null;
  for (const item of list) {
    const match = /^(\d{4}-\d{2}-\d{2})-\d+$/.exec(String(item?.id ?? ''));
    if (match && (latestDay === null || match[1] > latestDay)) latestDay = match[1];
  }
  if (latestDay === null) return [];
  return list.filter((item) => {
    const id = String(item?.id ?? '');
    return id.startsWith(`${latestDay}-`) && /^\d+$/.test(id.slice(latestDay.length + 1));
  });
}

/** 一条核心注入的 user 消息（source.kind='core'；每条一个唯一 id）。 */
export function coreMessage(zone, text) {
  const sectionName = `core-${zone}`;
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'core',
      form: 'snapshot',
      sections: [{ name: sectionName, text }],
    },
  };
}

/**
 * M17：群会话特殊提醒（sessionExtras）的 user 消息。以前挂在 skillStart/skill30 上，现在只在
 * B 区 boundary（session 第一次 pre-step / 折叠后重注 B）时由 planInjection 追加——只给
 * settings.sessionExtras 里登记了 id（或前缀）的会话。source.kind='aux'，和以前「额外提醒」同形。
 */
export function auxExtraMessage(text) {
  const full = `额外提醒：${text}`;
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: full }],
    source: {
      kind: 'aux',
      form: 'snapshot',
      sections: [{ name: 'aux', text: full }],
    },
  };
}

/**
 * @param {object} deps
 * @param {(msg: string) => void} deps.diag
 * @param {() => object} deps.getSettings
 * @param {object} deps.stateStore aux-state store（coreB 持久化）
 * @param {(settings: object) => object} deps.getStore
 * @param {(session: any) => object|null} deps.readWatermark 返回 {used,window,percent} 或 null
 */
export function createCoreWiring({ diag, getSettings, stateStore, getStore, readWatermark }) {
  /** B 区会话状态的本进程工作副本：状态文件写不进去时靠它防重复注入。 */
  const coreBStates = new Map();
  /** 刚清理会话的同轮待重注原文：{ text, turn }。只在清理那一轮的 B 区开场注入里用一次。 */
  const pendingCompactTails = new Map();
  /** 每个会话的 session 日志增量扫描游标：{ nextSeq, latest }（找最近的 compaction/summary）。 */
  const compactionScans = new Map();

  /** 本会话上一份 B 区状态：本进程内存优先（防状态写失败后重复注），没有就读 aux-state.json。 */
  function coreBStateFor(sessionId) {
    if (coreBStates.has(sessionId)) return coreBStates.get(sessionId);
    return normalizeCoreBState(stateStore.read().coreB?.[sessionId]);
  }

  function sameCoreBState(a, b) {
    if (a === b) return true;
    if (a === null || b === null) return false;
    return JSON.stringify(a) === JSON.stringify(b);
  }

  /**
   * 会话日志里最新一条 `compaction/summary` 的 seq（没有返回 null）。
   *
   * DSH 0.3.0-rc.4 的 session 事件里有 compaction/start、compaction/summary、compaction/end、
   * compaction/prune（标准 compaction 和 dsh-compaction-weave 都记 compaction/summary）。
   * 这里增量读 session.readEvents(from, to)（非弃用的异步读法），每个会话只扫新事件；
   * 读不到就沿用上次已知的 latest（不让扫描失败挡住注入）。老的 eventAt / snapshotEvents
   * 作为测试替身 / 旧宿主的兜底。
   */
  async function latestCompactionSeqFor(session, sessionId) {
    let scan = compactionScans.get(sessionId);
    if (scan === undefined) {
      scan = { nextSeq: 0, latest: null };
      compactionScans.set(sessionId, scan);
    }
    try {
      const total =
        typeof session?.seq === 'number' && Number.isFinite(session.seq) ? session.seq : null;
      if (typeof session?.readEvents === 'function') {
        if (total === null || scan.nextSeq < total) {
          const events = await session.readEvents(scan.nextSeq, total === null ? undefined : total);
          const list = Array.isArray(events) ? events : [];
          for (const event of list) {
            if (event?.type !== 'compaction/summary') continue;
            const seq = typeof event.seq === 'number' ? event.seq : null;
            if (seq !== null && (scan.latest === null || seq > scan.latest)) scan.latest = seq;
          }
          scan.nextSeq = total === null ? scan.nextSeq + list.length : total;
        }
      } else if (typeof session?.eventAt === 'function' && total !== null) {
        for (let seq = scan.nextSeq; seq < total; seq += 1) {
          const event = session.eventAt(seq);
          if (event?.type === 'compaction/summary' && (scan.latest === null || seq > scan.latest)) {
            scan.latest = seq;
          }
        }
        scan.nextSeq = total;
      } else if (typeof session?.snapshotEvents === 'function') {
        const events = session.snapshotEvents();
        const list = Array.isArray(events) ? events : [];
        for (const event of list) {
          if (event?.type !== 'compaction/summary') continue;
          const seq = typeof event.seq === 'number' ? event.seq : null;
          if (seq !== null && (scan.latest === null || seq > scan.latest)) scan.latest = seq;
        }
        scan.nextSeq = Math.max(scan.nextSeq, list.length);
      }
    } catch (err) {
      diag(`core compaction scan failed session=${sessionId} ${String(err?.message ?? err)}`);
    }
    return scan.latest;
  }

  /**
   * step === 1 时的核心 A/B/C 注入：返回要追加的 messages（source.kind='core'）。
   * 抛错由调用方（index.js 的 pre-step）捕获并写诊断日志，不挡会话。
   */
  async function planInjection({ agent, turn, settings }) {
    const messages = [];
    const sessionId = String(agent?.session?.header?.id ?? agent?.id ?? 'unknown');
    const coreOn =
      settings.coreInjectA ||
      settings.coreBStart ||
      settings.coreBWatermark ||
      settings.coreInjectC;
    if (!coreOn) return messages;

    const store = getStore(settings);
    const entries = store.listEntries({ enabled: true });
    const warnings = Array.isArray(entries?.warnings) ? entries.warnings : [];
    if (warnings.length > 0) diag(`core entries warnings=${JSON.stringify(warnings)}`);
    const latestSeq = await latestCompactionSeqFor(agent?.session, sessionId);
    const watermark = readWatermark(agent?.session);
    const previous = coreBStateFor(sessionId);
    // M10（owner 纠正）：B 区开场注入顺带待办 + 「最近有记录的那天」的全部每日条目
    // （最大日期那天的所有条目全列，不是最近 3 条；读 store 失败只记日志，不影响注入）。
    let handoverDigest = '';
    try {
      const allDaily = [...store.listDaily()];
      handoverDigest = renderHandoverDigest({
        todos: [...store.listTodo()],
        daily: latestDayDaily(allDaily),
      });
    } catch (error) {
      diag(`core handover digest failed session=${sessionId} ${String(error?.message ?? error)}`);
    }
    const pendingTail = pendingCompactTails.get(sessionId);
    pendingCompactTails.delete(sessionId);
    if (pendingTail !== undefined && pendingTail.turn === turn && pendingTail.text !== '') {
      handoverDigest = handoverDigest === '' ? pendingTail.text : `${handoverDigest}\n\n${pendingTail.text}`;
    }
    const plan = planCoreInjection({
      entries,
      settings,
      sessionId,
      turn,
      step: 1,
      watermarkPercent: watermark === null ? null : watermark.percent,
      latestCompactionSeq: latestSeq,
      state: previous,
      now: new Date().toISOString(),
      handoverDigest,
    });

    // B 区状态按 sessionId 写进 aux-state.json（coreDir 只放数据，不放状态）。
    if (plan.state !== null && !sameCoreBState(previous, plan.state)) {
      coreBStates.set(sessionId, plan.state);
      const latestState = stateStore.read();
      stateStore.write({
        ...latestState,
        coreB: { ...latestState.coreB, [sessionId]: plan.state },
      });
    }
    // M17：群会话特殊提醒跟 B 区 boundary 走（开场 / 折叠后），不再看水位档位。
    // 内容与 id 映射来自 settings.sessionExtras；没登记的会话什么都不多推。
    if (plan.boundary) {
      const extras = sessionExtrasFor(settings.sessionExtras, sessionId);
      if (extras.length > 0) {
        messages.push(...extras.map((text) => auxExtraMessage(text)));
        diag(`aux extras session=${sessionId} turn=${turn} boundary=1 count=${extras.length}`);
      }
    }
    if (plan.messages.length > 0) {
      diag(
        `core inject session=${sessionId} turn=${turn} zones=${plan.messages
          .map((message) => message.zone)
          .join(',')} tokens=${plan.messages
          .map((message) => message.tokens)
          .join(',')} boundary=${plan.boundary ? 1 : 0}`,
      );
      messages.push(...plan.messages.map((message) => coreMessage(message.zone, message.text)));
    }
    return messages;
  }

  /**
   * M10：清完会话后把本会话 B 区状态清掉（内存 + aux-state.json 里的 coreB 项），
   * 让同一个 pre-step 里随后执行的 planInjection 视为「会话第一次」→ 重新注入 B 区开场。
   * 失败只记日志；内存项无论状态文件写没写成都会清掉。
   */
  function resetCoreBState(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    coreBStates.delete(sessionId);
    try {
      const latestState = stateStore.read();
      if (latestState?.coreB && Object.prototype.hasOwnProperty.call(latestState.coreB, sessionId)) {
        const coreB = { ...latestState.coreB };
        delete coreB[sessionId];
        stateStore.write({ ...latestState, coreB });
      }
    } catch (error) {
      diag(`core reset coreB failed session=${sessionId} ${String(error?.message ?? error)}`);
    }
  }

  /**
   * 清理成功后由 index.js 把 tailText 交过来：同一轮随 B 区开场重注一次。
   * 空文本 / 会话 id 为空 → 清掉旧的待注入项。带 turn 是为了只认当前轮，避免跨轮串味。
   */
  function noteCompactTail(sessionId, text, turn) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    if (typeof text !== 'string' || text.trim() === '') {
      pendingCompactTails.delete(sessionId);
      return;
    }
    pendingCompactTails.set(sessionId, { text: text.trim(), turn });
  }

  return { planInjection, resetCoreBState, noteCompactTail };
}
