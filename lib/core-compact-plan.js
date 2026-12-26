/**
 * 压缩 · 收尾带判定（M9 纯逻辑）：纯函数，零 I/O、零依赖，不 import 任何 @deepseek-ai 包。
 *
 * 只回答「这个百分比在不在收尾带里、这一带的起点是多少、要提醒就说什么」；
 * 不读会话、不写文件、不注册事件、不记任何状态。接入（提醒注入 / 备份 / 清会话）在 M10。
 *
 * 收尾带从 `startPercent`（默认 40）起，每 10% 一档：
 *   start..start+1、start+10..start+11、……（整数百分比，两端含）。
 * 例（start=40）：39 不在；40、41 在（bandStart=40）；42–49 不在；50、51 在（50）；……
 * 100、101 在最后一档（100..101）。
 *
 * 规则：
 *   - `startPercent` 省略（undefined）→ 默认 40；
 *   - `startPercent` 为 0 或无效（非整数、负数、>100、非数字）→ 永远不在带（= 关闭）；
 *   - `percent` 无效（非有限数字、负数）或不小于 startPercent → 不在带；
 *   - 带外返回 `{ inBand: false, bandStart: null }`（不带 text）；
 *   - 带内每轮调用都返回同一份 `{ inBand: true, bandStart, text }`——「段内每轮提醒」，
 *     这里不记「提醒过没有」，那一刻由 `core-compact-state.js` 按会话记。
 *   - 第三参 `customText`（M10 扩展，来自 settings.compactReminderText）：非空（trim 后）→
 *     `text = "上下文 NN%：" + customText`（保留水位百分比前缀），否则用默认 `compactReminderText(percent)`；
 *     非字符串/空/纯空白都回落默认。带判定与 startPercent 校验不受 customText 影响。
 *
 * 说明：生产入口 `readWatermark` 的 percent 已经是 `Math.round` 过的整数；这里对非整数
 * percent 只按数值区间 [bandStart, bandStart+1] 判，不做四舍五入。
 */

/** 收尾带档距：每 10% 一档。 */
export const COMPACT_BAND_WIDTH = 10;

/** 收尾带默认起点（%）。 */
export const DEFAULT_COMPACT_START_PERCENT = 40;

/**
 * 收尾带提醒文案（纯函数，给 M10 注入用）：
 * 「手头的事写完、没开始的写进待办；写完了再清」。
 * 顺带点出 core_handover 的两个动作：做完写每日（daily_add），没做完写待办（todo_add）。
 */
export function compactReminderText(percent) {
  return `上下文 ${percent}%：该收尾了——手头的事写完、没开始的写进待办（core_handover：做完的 daily_add，没做完的 todo_add）；写完了再清。`;
}

/** 起点是否有效：1–100 的整数。0 = 关闭，不算有效起点。 */
function isValidStartPercent(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100;
}

/** percent 是否有效：非负的有限数字。 */
function isValidPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * 当前百分比落在哪一档收尾带里。
 *
 * @param {number} percent 当前上下文水位百分比（0–100 的整数；>100 也按同一公式继续排带）
 * @param {number} [startPercent=40] 收尾带起点（1–100 的整数；0 / 无效 = 关）
 * @param {string} [customText=''] 自定义提醒文案（M10 扩展，来自 settings.compactReminderText）：
 *   非空（trim 后）→ 用「上下文 NN%：<customText>」代替默认文案（保留现有的水位百分比前缀格式）；
 *   空 / 纯空白 / 非字符串 → 用默认 `compactReminderText(percent)`。带外仍然没有 text。
 * @returns {{ inBand: boolean, bandStart: number|null, text?: string }}
 */
export function planCompactBand(percent, startPercent = DEFAULT_COMPACT_START_PERCENT, customText = '') {
  if (!isValidStartPercent(startPercent) || !isValidPercent(percent)) {
    return { inBand: false, bandStart: null };
  }
  // 带只从 startPercent 起往上排；起点以下不算任何带。
  if (percent < startPercent) return { inBand: false, bandStart: null };

  const steps = Math.floor((percent - startPercent) / COMPACT_BAND_WIDTH);
  const bandStart = startPercent + steps * COMPACT_BAND_WIDTH;
  // 只占每档的前 1%（两端含）：bandStart、bandStart+1。
  if (percent > bandStart + 1) return { inBand: false, bandStart: null };

  const custom = typeof customText === 'string' ? customText.trim() : '';
  const text = custom === '' ? compactReminderText(percent) : `上下文 ${percent}%：${custom}`;
  return { inBand: true, bandStart, text };
}
