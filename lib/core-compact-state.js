/**
 * 压缩 · 逐会话内存状态机（M9 纯逻辑；不落盘、不碰 session / 事件 / 文件 / 真实数据）。
 *
 * 每个会话一格（Map<sessionId, state>），字段：
 *   - `remindedBand`    number|null  最近一次在带内提醒过的档起点（bandStart）；null = 还没提醒过
 *   - `handoverWritten` boolean      本带「提醒之后」是否见过产每日条目的交接写
 *                                    （daily_add / todo_complete → 由 M10 的 onHandoverWrite 调 noteHandoverWrite）
 *   - `pendingBackup`   boolean      清的条件已经齐、等 M10 备份/清理；shouldClean 返回 true 时置位
 *
 * 语义（2026-12-20 owner 最终定案）：
 *   - 提醒过 + 见过产每日条目的写 → shouldClean = true；**之后任意一轮都可清，不再要求当前 percent 还在带内**
 *     （带只在「发提醒」这件事上起作用；写完之后水位出带，下一轮 step1 照样可清；提醒窗口仍是窄的 1 个百分点）；
 *   - 没写 → false；写发生在提醒之前 → 不算（M7：判据是「提醒之后」的写），noteHandoverWrite 返回 false；
 *   - 同一带里重复 noteReminder 不会抹掉本带已见的写（段内每轮都提醒）；
 *   - **新带到来时 noteReminder(不同 bandStart) 仍整格归零**（那时又提醒过一轮，要重新写才算）；
 *   - shouldClean **只看状态**（remindedBand 非 null 且 handoverWritten），不再看 percent / startPercent，
 *     **也不会删状态**（不能让 shouldClean 因为换带/出带把状态清掉）；
 *   - 清完 → 由 M10 调 reset(sessionId) → 归零（之后 shouldClean 为 false）；失败不 reset，下轮重试；
 *   - 状态只在内存里：进程重启即丢，重启后重新提醒一次，无害。
 *
 * M10 的典型接线（顺序建议）：
 *   const plan = planCompactBand(percent, settings.compactStartPercent);
 *   if (plan.inBand) { state.noteReminder(sessionId, plan.bandStart); 注入 plan.text }
 *   if (state.shouldClean(sessionId)) {   // percent/startPercent 参数已忽略（旧调用仍可传）
 *     // 备份 → 清会话（保留触发消息）→ 成功后 state.reset(sessionId)
 *     // 备份/清理失败：本轮不动会话，下一轮条件仍齐会再返回 true（要不要重试、何时 reset 由 M10 定）
 *   }
 *   // core_handover 的 daily_add / todo_complete 写成功后：state.noteHandoverWrite(sessionId)
 *
 * 注意：noteHandoverWrite 只收 sessionId，认的是「该会话当前已提醒、还没换带/清掉的那一带」。
 * 「还没提醒过就先写、指望 40% 一提醒立刻清」刻意不支持。
 */
/** 一个从未提醒过的会话的初始状态（冻结的常量，getState 返回的是它的副本）。 */
export const DEFAULT_COMPACT_SESSION_STATE = Object.freeze({
  remindedBand: null,
  handoverWritten: false,
  pendingBackup: false,
});

/** 会话 id 只认非空字符串；别的（空串 / null / 数字 / 对象）当无效，相关方法不记不改、返回 false/默认。 */
function sessionKeyOf(sessionId) {
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
}

/**
 * 建一个压缩状态机。每份实例各自独立（各自一个 Map），测试与 M10 都能随便建。
 *
 * @returns {{
 *   noteReminder(sessionId: string, bandStart: number): boolean,
 *   noteHandoverWrite(sessionId: string): boolean,
 *   shouldClean(sessionId: string, percent?: number, startPercent?: number): boolean,
 *   reset(sessionId?: string): void,
 *   getState(sessionId: string): { remindedBand: number|null, handoverWritten: boolean, pendingBackup: boolean },
 * }}
 */
export function createCompactState() {
  /** @type {Map<string, { remindedBand: number|null, handoverWritten: boolean, pendingBackup: boolean }>} */
  const sessions = new Map();

  /**
   * 记下「这个会话的这一带已经提醒过」。
   * - bandStart 必须是正整数（M10 传 planCompactBand 返回的 bandStart），否则不记、返回 false；
   * - 同一带重复调用：只续命，不动 handoverWritten / pendingBackup；
   * - 换带（和已记的 remindedBand 不同）：整格归零后记新带（旧带的写与 pendingBackup 作废）。
   */
  function noteReminder(sessionId, bandStart) {
    const key = sessionKeyOf(sessionId);
    if (key === null) return false;
    if (!Number.isInteger(bandStart) || bandStart <= 0) return false;
    const current = sessions.get(key);
    if (current === undefined || current.remindedBand !== bandStart) {
      sessions.set(key, { remindedBand: bandStart, handoverWritten: false, pendingBackup: false });
    }
    return true;
  }

  /**
   * 记一次「产每日条目的写」成功（daily_add / todo_complete 这类；M10 只在工具写成功后调）。
   * - 没有活跃提醒（还没提醒过 / 已被 reset 或换带清掉）→ 不算，返回 false；
   * - 有活跃提醒 → handoverWritten = true，返回 true（同一带重复写也只是保持 true）。
   */
  function noteHandoverWrite(sessionId) {
    const key = sessionKeyOf(sessionId);
    if (key === null) return false;
    const state = sessions.get(key);
    if (state === undefined || state.remindedBand === null) return false;
    state.handoverWritten = true;
    return true;
  }

  /**
   * 现在该不该清这个会话：**提醒过 + 提醒之后见过产每日条目的写** → true（之后任意一轮都可清，不看当前水位/
   * 带、不看 startPercent）；是 → 置 pendingBackup = true（不消费状态：没 reset 前再问还是 true）。
   * - 没提醒过 / 没写过 / 会话未知 / 会话 id 无效 → false；
   * - **不删状态、不换带归零**：换带归零只发生在 `noteReminder(不同 bandStart)` 与 `reset`；
   * - 后两个参数（percent / startPercent）保留只为旧调用方兼容，**已忽略**。
   */
  function shouldClean(sessionId, _percent, _startPercent) {
    const key = sessionKeyOf(sessionId);
    if (key === null) return false;
    const state = sessions.get(key);
    if (state === undefined) return false;
    if (state.remindedBand === null) return false;
    if (!state.handoverWritten) return false;
    state.pendingBackup = true;
    return true;
  }

  /**
   * 清掉状态。
   * - reset(sessionId) → 只清这个会话（清完 / 放弃这一带时调）；
   * - reset()（不传参）→ 清所有会话（测试 / 整个状态机作废时用）。
   */
  function reset(sessionId) {
    if (arguments.length === 0) {
      sessions.clear();
      return;
    }
    const key = sessionKeyOf(sessionId);
    if (key !== null) sessions.delete(key);
  }

  /** 读某会话的状态快照（副本；改它不影响内部）。未知 / 无效会话返回全零默认值。 */
  function getState(sessionId) {
    const key = sessionKeyOf(sessionId);
    const state = key === null ? undefined : sessions.get(key);
    return state === undefined
      ? { ...DEFAULT_COMPACT_SESSION_STATE }
      : {
          remindedBand: state.remindedBand,
          handoverWritten: state.handoverWritten,
          pendingBackup: state.pendingBackup,
        };
  }

  return { noteReminder, noteHandoverWrite, shouldClean, reset, getState };
}
