/**
 * 压缩 · 接入编排（M10）：最外层 pre-step 在 `await next()` 之前调用
 * `handlePreStep({agent, turn, signal})`，把「提醒 → 判据 → 备份 → 清会话 → 重注」接起来。
 *
 * 判定（M9 状态机，2026-12-20 owner 最终定案）：`core-compact` 模块开着、compactMode 是 dry/live、
 * 且 `state.shouldClean(sessionId)` 为 true（本会话「提醒过 + 写过每日」）就动手——**不再要求当前水位仍在带内**
 * （写完后出带，任意一轮 step1 都可清；带只在发提醒时起作用、窗口仍窄（1 个百分点）；新带 noteReminder(不同 band) 才归零重来）。
 *   - dry：只写诊断日志（`core compact dry ...`），不备份、不清会话、不 reset（按文档「可做备份」，
 *     M10 选择不做——dry 是纯观察档，避免每个带内轮都落一份文件）；
 *   - live：能力探测 → 读全部已提交事件做锁/配对/node0 自检 → 用本会话「最近一次写成功的每日条目 id」
 *     作为 handoverId（`noteHandoverWrite` 在 onHandoverWrite 时记下；不是当天最后一条——那可能是别的会话写的）
 *     → `session.readEvents(fromSeq, toSeq)` 写增量 gz+meta（原子写）→ 复验 surface/seq 未变 →
 *     回填该 daily 的 backup 字段 → `session.append` 四个事件 → 成功才 `state.reset(sessionId)`、
 *     推进本会话增量游标、清 coreB 该会话状态（让 next() 同一轮重注开场）。
 *
 * 失败一律只记日志、返回 {action:'skip'|'failed'}，不抛穿 pre-step；失败不 reset（条件仍在时下一轮重试）。
 * 增量游标 `fromSeq` 只在进程内记（Map<sessionId, seq>）：无则 0 全量兜底；游标是上次成功清理前的
 * `session.seq`（所以上次清理追加的四个事件会算进下一次备份，不丢）。
 */
import { planCompactBand } from './core-compact-plan.js';
import { probeCompactCapability, inspectCompactPlan, appendCompactStub } from './core-compact-apply.js';
import { createCompactBackup } from './core-compact-backup.js';
import { readWatermark } from './aux-reminders.js';
import { compactBackupDirOf, moduleEnabled } from './settings.js';
import { renderRecentDialogueTail } from './core-compact-tail.js';

function sessionIdOf(agent) {
  return String(agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id ?? 'unknown');
}

/**
 * 复验：备份期间 surface 没被换、seq 没变、节点顺序与 replaceGeneration 与自检时一致。
 * 返回 null 表示没变；否则返回原因串。
 */
export function surfaceChangedReason(session, plan, expectedSeq) {
  const surface = session?.surface;
  const nodes = surface?.nodes;
  if (session?.seq !== expectedSeq) return `seq ${String(session?.seq)} != ${expectedSeq}`;
  if (!Array.isArray(nodes) || nodes.length !== plan.nodes.length) return 'nodes-length';
  for (let i = 0; i < plan.nodes.length; i += 1) {
    if (nodes[i] !== plan.nodes[i]) return `node-${i}`;
  }
  if (surface?.replaceGeneration !== plan.replaceGeneration) return 'replaceGeneration';
  return null;
}

/**
 * @param {object} deps
 * @param {object} deps.ctx 宿主 Context（只用 tokenMeter.contextPressure）
 * @param {(msg: string) => void} deps.diag
 * @param {() => object} deps.getSettings 热更新后的当前设置
 * @param {(settings: object) => object} deps.getStore 取当前 coreDir 的 store
 * @param {object} deps.state M9 createCompactState() 的实例（与辅助提醒共用）
 * @param {(sessionId: string) => void} [deps.resetCoreB] 清该会话 B 区状态（core-wiring）
 * @param {() => (string|null)} [deps.getLastDailyId] 兜底：onHandoverWrite 没带 dailyId 时，
 *   取「当时的最后一条」每日条目 id（按 store 列表顺序的最后一条）
 */
export function createCoreCompact({ ctx, diag, getSettings, getStore, state, resetCoreB, getLastDailyId }) {
  const backup = createCompactBackup({ diag });
  /** 每会话的增量游标：上次成功清理前的 seq（进程内，不落盘）。 */
  const cursors = new Map();
  /**
   * 每会话「最近一次写成功的每日条目 id」（onHandoverWrite 时记）：清理时的 handoverId 用它，
   * 不再取当天最后一条（那可能是别的会话写的）。进程内 Map，重启丢（重启后本来也要重新提醒+写）。
   */
  const handoverIds = new Map();

  /**
   * M10 反馈修订：core_handover 成功写每日条目后由 index.js 的 onHandoverWrite 调进来。
   * - 记下本会话最近一次写成功的每日条目 id：返回里带 dailyId 就用；不带（或无效）就取「当时的
   *   最后一条」每日条目（getLastDailyId 兜底，再不行就 null、不记）；
   * - 同时照旧调用 M9 状态机的 noteHandoverWrite(sessionId)（没有活跃提醒时返回 false、不算清判据）。
   * @returns {boolean} M9 noteHandoverWrite 的结果（是否算进本带「提醒之后的写」）
   */
  function noteHandoverWrite(sessionId, dailyId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    let id = typeof dailyId === 'string' && dailyId.trim() !== '' ? dailyId.trim() : null;
    if (id === null) {
      try {
        const fallback = typeof getLastDailyId === 'function' ? getLastDailyId() : null;
        if (typeof fallback === 'string' && fallback.trim() !== '') id = fallback.trim();
      } catch (error) {
        diag(`core compact handover-id fallback failed session=${sessionId} ${String(error?.message ?? error)}`);
      }
    }
    if (id !== null) handoverIds.set(sessionId, id);
    return state.noteHandoverWrite(sessionId);
  }

  /**
   * 一次 pre-step 的最外层清理尝试。调用方负责先确认 step===1 / 未 abort；
   * 这里所有异常都被吞进日志，返回值只用于测试/诊断。
   * @returns {Promise<{action: 'none'|'dry'|'cleaned'|'skip'|'failed', reason?: string, meta?: object}>}
   */
  async function handlePreStep({ agent, turn, signal }) {
    let sessionId = 'unknown';
    try {
      const settings = getSettings();
      if (!moduleEnabled(settings, 'core-compact')) return { action: 'none' };
      const mode = settings?.compactMode;
      if (mode !== 'dry' && mode !== 'live') return { action: 'none' };

      sessionId = sessionIdOf(agent);
      const session = agent?.session;
      // 2026-12-20 owner 最终定案：带只在「发提醒」时起作用；一旦本会话「提醒过 + 写过每日」，
      // 之后任意一轮 step1 都可清——不再要求当前 percent 还在带内（出带/换带都不影响判据；
      // 换带归零只发生在 aux 再提醒一轮 → noteReminder(新 band) 时）。
      // 水位只用于 dry 日志；读不到水位也不妨碍清理（M9 状态机只看提醒/写状态）。
      // M16：走投影的 projectedTokens（已算上本次置换），没有则回落 pressureTokens。
      const sessionProjections = typeof ctx.get === 'function' ? ctx.get('sessionProjections') : undefined;
      const watermark = readWatermark(ctx.tokenMeter, session, sessionProjections);
      if (!state.shouldClean(sessionId)) {
        return { action: 'none' };
      }

      if (mode === 'dry') {
        const percentText = watermark === null ? 'unknown' : String(watermark.percent);
        const band = watermark === null ? null : planCompactBand(watermark.percent, settings.compactStartPercent);
        const bandText = band !== null && band.inBand ? String(band.bandStart) : 'none';
        diag(`core compact dry session=${sessionId} percent=${percentText} band=${bandText}`);
        return { action: 'dry' };
      }

      // ── live：能力探测失败就跳过（退原版，什么都不动）──
      const probe = probeCompactCapability({ session, tokenMeter: ctx.tokenMeter });
      if (!probe.ok) {
        diag(`core compact skip session=${sessionId} reason=probe:${probe.problems.join(',')}`);
        return { action: 'skip', reason: 'probe' };
      }
      const toSeq = session.seq;
      const fromSeq = cursors.get(sessionId) ?? 0;
      if (!Number.isInteger(fromSeq) || fromSeq < 0 || fromSeq > toSeq) {
        diag(`core compact skip session=${sessionId} reason=bad-cursor fromSeq=${String(fromSeq)} toSeq=${String(toSeq)}`);
        return { action: 'skip', reason: 'bad-cursor' };
      }

      // 读全部已提交事件（不含本轮触发消息）用于锁/配对/node0 自检。
      let allEvents;
      try {
        allEvents = await session.readEvents(0, toSeq);
      } catch (error) {
        diag(`core compact skip session=${sessionId} reason=read-events ${String(error?.message ?? error)}`);
        return { action: 'skip', reason: 'read-events' };
      }
      if (!Array.isArray(allEvents) || allEvents.length !== toSeq) {
        diag(`core compact skip session=${sessionId} reason=events-incomplete got=${Array.isArray(allEvents) ? allEvents.length : 'non-array'} expected=${toSeq}`);
        return { action: 'skip', reason: 'events-incomplete' };
      }

      const inspected = inspectCompactPlan({ session, events: allEvents, tokenMeter: ctx.tokenMeter, turn });
      if (!inspected.ok) {
        diag(`core compact skip session=${sessionId} reason=${inspected.reason}${inspected.detail ? ` detail=${inspected.detail}` : ''}`);
        return { action: 'skip', reason: inspected.reason };
      }
      const plan = inspected.plan;

      // handoverId = 本会话最近一次写成功的每日条目 id（onHandoverWrite 时记下；不取当天最后一条）。
      const handoverId = handoverIds.get(sessionId) ?? null;
      if (handoverId === null) {
        diag(`core compact skip session=${sessionId} reason=no-handover-id`);
        return { action: 'skip', reason: 'no-handover-id' };
      }

      // 备份（唯一异步 I/O 之一）；失败 → 不动会话、不 reset，下轮再来。
      const backupDir = compactBackupDirOf(settings);
      let backupResult;
      try {
        backupResult = await backup.backupSession({
          session,
          sessionId,
          fromSeq,
          toSeq,
          handoverId,
          backupDir,
        });
      } catch (error) {
        diag(`core compact backup failed session=${sessionId} handover=${handoverId} ${String(error?.message ?? error)}`);
        return { action: 'skip', reason: 'backup-failed' };
      }

      // 备份成功后、动会话前：复验 signal / surface / seq（备份 await 期间不许有别的写入）。
      if (signal?.aborted) {
        diag(`core compact skip session=${sessionId} reason=aborted-after-backup`);
        return { action: 'skip', reason: 'aborted' };
      }
      const changed = surfaceChangedReason(session, plan, toSeq);
      if (changed !== null) {
        diag(`core compact skip session=${sessionId} reason=surface-changed ${changed}`);
        return { action: 'skip', reason: 'surface-changed' };
      }

      // 回填 daily.backup 字段（元数据；失败只记日志，不阻断已备份的清理）。
      try {
        getStore(settings).updateDailyBackup(handoverId, backupResult.meta.backupId);
      } catch (error) {
        diag(`core compact daily-backup-link failed session=${sessionId} handover=${handoverId} ${String(error?.message ?? error)}`);
      }

      // 原子批量提交四个事件；失败抛错 → 不动 state（下一轮重试；同范围备份会被复用）。
      // 清理前先从当前 surface 抽最近几句对话原文；成功后随 return 交给同轮重注 B 区用。
      let tailText = '';
      try {
        tailText = renderRecentDialogueTail({
          events: allEvents,
          surfaceNodes: session.surface.nodes,
          count: settings.compactTailCount,
          maxChars: settings.compactTailMaxChars,
        });
      } catch (error) {
        diag(`core compact tail failed session=${sessionId} ${String(error?.message ?? error)}`);
      }
      let applied;
      try {
        applied = appendCompactStub({ session, plan, turn });
      } catch (error) {
        diag(`core compact apply failed session=${sessionId} handover=${handoverId} ${String(error?.message ?? error)}`);
        return { action: 'failed', reason: 'apply-failed' };
      }

      // 成功：消费判据、推进游标、清 B 区状态（next() 同一轮重注开场）。
      state.reset(sessionId);
      cursors.set(sessionId, toSeq);
      try {
        resetCoreB?.(sessionId);
      } catch (error) {
        diag(`core compact reset-coreB failed session=${sessionId} ${String(error?.message ?? error)}`);
      }
      diag(
        `core compact cleaned session=${sessionId} handover=${handoverId} backupId=${backupResult.meta.backupId} fromSeq=${fromSeq} toSeq=${toSeq} ` +
          `compaction=${applied.compactionId} shadowed=${plan.shadowedSeqs.length} tokens=${plan.shadowedTokenCount}`,
      );
      return {
        action: 'cleaned',
        handoverId,
        meta: backupResult.meta,
        compactionId: applied.compactionId,
        tailText,
      };
    } catch (error) {
      diag(`core compact failed session=${sessionId} ${String(error?.message ?? error)}`);
      return { action: 'failed', reason: 'exception' };
    }
  }

  return { handlePreStep, noteHandoverWrite, cursors, handoverIds };
}
