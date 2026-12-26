/**
 * aux-reminders（M8 从 index.js 搬出）：
 *   - 水位读数（readWatermark + 每轮第一步的 injectPerTurn 读数行）；
 *   - 收尾提醒（M10 owner 定稿：**只有一套** = M9 `planCompactBand(...).text`，每 10% 一档、带内每轮；
 *     归 `aux-reminders` 模块自己管——不受 `core-compact` 模块开关控制，**不看 compactMode**——
 *     mode 只管清不清/备份；core-compact 关只是不压缩/不备份，提醒照旧）；
 *   - （M17，2026-12-20）旧技能提醒 skillStart / skill30 已退役；sessionExtras 改由 core-wiring 的
 *     B 区 boundary（开场/折叠后）触发，见 core-wiring.js / auxExtraMessage；本文件只剩上面两类；
 *
 * 旧的「三档提醒总结」（REMINDERS：handoverPercent / compactSoonPercent / nearlyFullPercent，一档一次）
 * 与「交接还没写每轮催」（6 小时宽限，靠 filledStore）已**彻底停用**：不再注入（也不再看 seen / filledStore）。
 * 关掉 `aux-reminders` 模块（index 的 handler 门）→ 整套提醒都不注入；关掉 `core-compact` 不影响提醒。
 * 群会话特殊提醒不再挂在水位档位上：只认 B 区 boundary（session 第一次 / 折叠后重注）。
 *
 * 纯判定在 `planAuxReminders`（入参 watermark/step/settings，返回 texts，便于单测）；
 * wiring 在 `createAuxReminders`（不在里面 await next()，由 index.js 的 pre-step 统一 next）。
 */
import { randomUUID } from 'node:crypto';
import { inScope } from './settings.js';
import { planCompactBand } from './core-compact-plan.js';

/**
 * ⚠️ 已停用（M10 owner 定稿：旧的「三档提醒总结」彻底停用，不再注入；只保留导出以免破坏旧引用/设置兼容）。
 * 文案里的百分比档（handoverPercent / compactSoonPercent / nearlyFullPercent）与三个「写交接」勾
 * 仍留在 settings 里，但不再产生任何注入；`seen` 里的 handover/compactSoon/nearlyFull 键也不再使用。
 *
 * 以下为旧说明（仅存档）：
 *
 * 文案里的 X 是**当前占比**，不是阈值本身——同一档线在一次会话里只会被跨过一次。
 *
 * 这里只有 `percentKey`：**该百分比为 0 就表示这一档关闭**，整档跳过（不注入）。
 * 每一档还有一个「写交接」勾（`handoverKey`）：M6 起它**只管这一档提醒里带不带交接区写法指引**
 * （交接区路径 + `core_handover` 用法），不决定提醒发不发。百分比大于 0 时提醒照发；
 * 勾着就在文案后追加 `handoverWriteHint`，不勾只发原提醒。aux 自己不再写 md、不落盘。
 * 关掉的档不占掉它的一次性名额；其它档位不受影响。
 *
 * 「写长期记忆」不在这张表里：它是独立一档（ledgerPercent），在循环后面单独判断，
 * 只注入一句话、不落文件，也不跟交接档绑定。
 */
export const REMINDERS = Object.freeze([
  {
    key: 'handover',
    percentKey: 'handoverPercent',
    handoverKey: 'handoverTemplateEnabled',
    text: (percent) =>
      `上下文 ${percent}%：该收尾了——交接写进交接区：没做完的 → core_handover action=todo_add；做完的 → action=daily_add（date=做完那天，moment=那一刻，span=涵盖时段）。`,
  },
  {
    key: 'compactSoon',
    percentKey: 'compactSoonPercent',
    handoverKey: 'compactSoonHandoverEnabled',
    text: (percent) => `上下文 ${percent}%：快到折叠线了。折叠只留摘要，细节会丢；重要结论先落盘（写进交接区：core_handover 待做/每日）。`,
  },
  {
    key: 'nearlyFull',
    percentKey: 'nearlyFullPercent',
    handoverKey: 'nearlyFullHandoverEnabled',
    text: (percent) => `上下文 ${percent}%：快满了，该换新会话了。换之前把要交接的写进交接区（core_handover 待做/每日）。`,
  },
]);

/** token 数按 K 显示，去掉无意义的 .0 尾巴；不足 1K 就报原数。 */
export function fmtTokens(value) {
  if (value < 1000) return String(Math.round(value));
  const inK = value / 1000;
  return inK >= 100 ? `${Math.round(inK)}K` : `${inK.toFixed(1).replace(/\.0$/, '')}K`;
}

/**
 * 读一次水位。contextWindow 缺失、窗口不为正、读抛错，一律返回 null —— 读不到水位绝不影响会话本身。
 *
 * 2026-12-20 修订（M16）：优先用 tokenMeter 的 contextPressure 投影里的 `projectedTokens`
 * （最近一次 provider 采样 + 那次采样以来 surface 的带符号增减）。`tokenMeter.contextPressure()`
 * 只封装了原始的 `pressureTokens`（最近一次 provider 采样），压缩置换之后它要等下一枪才有新数，
 * 清后同轮会被当成清前水位：轻则读数错一轮，重则还在收尾带内 → 立刻再挂提醒、再写每日 → 下一轮又清。
 * `projectedTokens` 已把置换的负增量算进去（DSH token-meter usage-projection.ts），
 * 通过 `ctx.get('sessionProjections').getProjections(session, ['contextPressure'])` 读。
 * 投影读不到 / 该字段缺失 / 不合法（测试假对象、服务未就绪）时退回 `pressureTokens` 旧口径。
 */
export function readWatermark(tokenMeter, session, sessionProjections) {
  try {
    const pressure = tokenMeter?.contextPressure?.(session);
    if (pressure === null || typeof pressure !== 'object') return null;
    const window = pressure.contextWindow;
    if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return null;
    let used = pressure.pressureTokens;
    try {
      const snapshot = sessionProjections?.getProjections?.(session, ['contextPressure']);
      const projected = snapshot?.values?.contextPressure?.projectedTokens;
      if (typeof projected === 'number' && Number.isFinite(projected) && projected >= 0) {
        used = projected;
      }
    } catch {
      /* 投影读不到就按旧口径走 */
    }
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
    return { used, window, percent: Math.round((used / window) * 100) };
  } catch {
    return null;
  }
}

/**
 * 纯判定：只产出「每轮水位读数」和「M9 收尾带提醒」两类 texts。
 *
 * 2026-12-20（M17）：SKILL_REMINDERS 的 skillStart / skill30 两条退役——
 *   - 「那一刻」已经在 B 区开场摘要（最近一天全部每日条目）里；
 *   - 「折叠后读交接区」已由压缩后的 B 区同轮重注 + 交接摘要接管；
 *   - 观察记录 / 群与人物备忘已迁进人物区（p-expg09 含观察记录全文，p-general 总则 + 一人一条），
 *     改由群会话特殊提醒在开场/折叠后让人物区动态召回（在 core-wiring 的 boundary 处发，不在这里）；
 *   - 语料指路已撤：说话参考（B3）给的是参考不是必须怎么做，不再催着翻语料。
 * `seen` 现在是遗留入参（旧测试会传），忽略即可；本函数不再记任何「提醒过」状态。
 *
 * M10 owner 定稿：旧三档 REMINDERS 与「交接还没写」每轮催彻底停用；收尾提醒只有 M9 收尾带一套——
 * 只要走到这里（aux-reminders 模块开着、在 scope 内）就按 `planCompactBand(watermark.percent, compactStartPercent,
 * compactReminderText)`，带内每轮注入其 text（并返回 compactBand 让 wiring 调 compactState.noteReminder）；
 * **不看 compactMode**（off/dry/live 都一样），**也不看 core-compact 模块**——那开关只管压缩/备份/清。
 */
export function planAuxReminders({ settings, watermark, step }) {
  const texts = [];
  // M10：本轮注入的收尾带档起点（没有就 null）——调用方据此 noteReminder。
  let compactBand = null;
  // 每轮第一步报一次读数（设置页可以关掉；关掉只影响读数，不影响下面的提醒）
  if (settings.injectPerTurn && step === 1) {
    texts.push(
      `上下文水位：${watermark.percent}%（已用 ${fmtTokens(watermark.used)} / 窗口 ${fmtTokens(watermark.window)}）`,
    );
  }
  // M10 owner 定稿（最终）：收尾提醒归 aux-reminders 模块自己管——不再受 core-compact 模块开关控制；
  // 只要走到这里（index 的 aux handler 已过 aux-reminders 自己的开关/scope 门），就按 compactStartPercent
  // 出 M9 收尾带提醒（不看 compactMode、也不看 core-compact）。旧三档 REMINDERS 与「交接还没写」每轮催
  // 彻底停用（不再注入）。
  {
    const band = planCompactBand(watermark.percent, settings.compactStartPercent, settings.compactReminderText);
    if (band.inBand) {
      texts.push(band.text);
      compactBand = band.bandStart;
    }
  }
  return { texts, compactBand };
}

/**
 * wiring：handlePreStep 在 index.js 的 aux pre-step 里被调用（非 reject 且已 await next）。
 * 不再持有 notified / seen；M17 起没有需要跨轮记忆的 skill 提醒。
 */
export function createAuxReminders({
  tokenMeter,
  getSessionProjections,
  diag,
  getSettings,
  getStore,
  filledStore,
  clock,
  compactState,
}) {
  /**
   * 处理一次 pre-step（调用方已 `await next()` 且确认非 reject / 未 abort）。
   * 范围检查排在最前面：范围外一条都不注入、也不推进状态（时钟行不经过这里）。
   */
  function handlePreStep({ agent, step, settings, decision }) {
    const sessionId = String(agent.session?.header?.id ?? agent.id ?? 'unknown');
    if (!inScope(settings.scopeSessions, sessionId)) {
      diag(`skip scope session=${sessionId}`);
      return decision;
    }

    const sessionProjections = typeof getSessionProjections === 'function' ? getSessionProjections() : undefined;
    const watermark = readWatermark(tokenMeter, agent.session, sessionProjections);
    if (watermark === null) return decision;
    clock.setLastPercent(watermark.percent);

    const { texts, compactBand } = planAuxReminders({
      settings,
      watermark,
      step,
    });
    // M10：收尾带提醒真的注入了才记「本带提醒过」（M9 状态机要求提醒之后的写才算数）。
    if (compactBand !== null) compactState?.noteReminder(sessionId, compactBand);

    if (texts.length === 0) return decision;
    // 带上会话 id：日志里没有它就没法判断某条注入属于哪个会话（范围限定时尤其重要）
    diag(`inject session=${sessionId} step=${step} texts=${JSON.stringify(texts)}`);

    return {
      ...decision,
      messages: [
        ...decision.messages,
        ...texts.map((text) => ({
          // data.id 必须写：宿主校验要求每条 user/message 都能对上一个带 id 的消息，
          // 缺了它会在会话重新加载时报 "lacks an identified message" 并判定 corrupt。
          // 2026-11-18 事故：手写字面量替代 createUserMessage 时漏了这个字段，
          // 攒了 31 条之后会话加载失败。别再省。
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: {
            kind: 'aux',
            form: 'snapshot',
            sections: [{ name: 'aux', text }],
          },
        })),
      ],
    };
  }

  return { handlePreStep };
}
