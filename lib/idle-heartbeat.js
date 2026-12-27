/**
 * idle-heartbeat（空闲心跳，2026-12-23）
 *
 * 目的：给「指定的会话」在安静满 N 分钟之后，自己醒一次——投一条心跳提示，
 * 让 Agent 翻翻自己的待办 / 日记 / 想说池，自己挑件事做，也可以什么都不干。
 *
 * 机制：
 *   - index.js 的每个 agent/pre-step 都会调 noteActivity(sessionId)，记下这个会话最近一次有动静的时刻；
 *   - 定时器每 15 秒看一次：模块开着、idleHeartbeatSessions 里列了它、距离 lastSeen 已满
 *     idleHeartbeatMinutes 分钟、会话当前不在跑/没有待回答的提问，才调 sessionController.prompt()
 *     以 queue 模式投一条 user 心跳；
 *   - 投递成功就把它当作一次「活动」记进 lastSeen：这一轮心跳自身结束之后，再过 N 分钟才会下一跳；
 *     prompt 被拒绝 / 抛错时记诊断，并退避 60 秒再试，不会每个 tick 狂敲；
 *   - 只认 idleHeartbeatSessions 里完整写出来的会话 id（不做前缀匹配——心跳是主动唤醒，宁可少叫）；
 *     空数组 = 没有会话会收到心跳。默认模块关闭（modules['idle-heartbeat'] 默认 false）。
 *   - 高峰时段（2026-12-24 加）：北京时间周一至周五 9:00–12:00、14:00–18:00（不含中国法定节假日）
 *     默认不叫；设置 idleHeartbeatPeakEnabled=true（设置页「高峰时段也有闲时心跳」勾上）才在高峰也照常叫。
 *     其余时间（含周末、节假日全天）都算空闲。判断在 lib/china-holidays.js。
 *
 * 本文件不 import 任何 @deepseek-ai 包：sessionController 从 ctx.get('sessionController') 懒取，
 * 老宿主 / 测试里没有它时只记日志、不动。所有依赖都可注入（now / setIntervalFn / clearIntervalFn / tickMs）。
 */
import { moduleEnabled } from './settings.js';
import { isPeakHour } from './china-holidays.js';

/** 定时器多久看一次（毫秒）。 */
export const IDLE_HEARTBEAT_TICK_MS = 15_000;
/** prompt 失败后的退避（毫秒）。 */
export const IDLE_HEARTBEAT_RETRY_MS = 60_000;
/** 单次 state / prompt 调用最多等多久（毫秒）。 */
export const IDLE_HEARTBEAT_CALL_TIMEOUT_MS = 10_000;

/** 心跳提示：和原先 schedule 那版口径一致，只是不再按钟点、而是按安静时间叫醒。 */
export const IDLE_HEARTBEAT_PROMPT = [
  '【心跳】这是你自己醒来的一跳（这个会话安静了一阵子，没人在跟你说话），不是 owner 在找你。',
  '',
  '想做什么自己决定，不做、发会儿呆也行。',
  '',
  '真有想给 owner 看的才开口；没有就整条回复只写 <<NO_REPLY>>，别吵他。',
].join('\n');

/** 这一跳要投的文案：settings.idleHeartbeatText 非空就用它（trim 后），否则用内置默认。 */
export function resolveIdleHeartbeatPrompt(customText) {
  const custom = typeof customText === 'string' ? customText.trim() : '';
  return custom === '' ? IDLE_HEARTBEAT_PROMPT : custom;
}

/** 从会话对象 / agent 里取会话 id；取不到就返回 null。 */
export function sessionIdOf(agent) {
  const id = agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

let seq = 0;
function nextRequestId(nowMs) {
  seq = (seq + 1) % 1_000_000;
  return `idle-heartbeat-${nowMs}-${seq}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * @param {object} options
 * @param {object} options.ctx 宿主 Context（取 sessionController 用；可为 undefined 的测试替身）
 * @param {(line: string) => void} [options.diag]
 * @param {() => object} options.getSettings 返回当前生效设置（热更新由调用方负责）
 * @param {() => number} [options.now]
 * @param {(fn: () => void, ms: number) => object} [options.setIntervalFn]
 * @param {(timer: object) => void} [options.clearIntervalFn]
 * @param {number} [options.tickMs]
 */
export function createIdleHeartbeat({
  ctx,
  diag = () => {},
  getSettings,
  now = () => Date.now(),
  setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (timer) => clearInterval(timer),
  tickMs = IDLE_HEARTBEAT_TICK_MS,
}) {
  /** sessionId → 最近一次有动静（pre-step）的时刻。 */
  const lastSeen = new Map();
  /** sessionId → 上次失败尝试的时刻（退避用）。 */
  const retryAfter = new Map();
  let timer = null;
  let ticking = false;
  const startedAt = now();

  /** 这个会话刚有动静：记下时刻；上一轮失败退避也清掉。任何 pre-step 都该调。 */
  function noteActivity(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    lastSeen.set(sessionId, now());
    retryAfter.delete(sessionId);
  }

  function controllerOf() {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 看一圈所有登记的会话；到点的就唤醒。可由定时器调，也可以直接 await 来做测试。
   * 用 ticking 防重入：上一拍还在等 state / prompt 时，下一拍直接跳过。
   */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const settings = getSettings();
      if (!moduleEnabled(settings, 'idle-heartbeat')) return;
      // 文案每次 tick 现取：settings 是热读的，改了 idleHeartbeatText 不用重启，下一跳就用新的。
      const promptText = resolveIdleHeartbeatPrompt(settings?.idleHeartbeatText);
      const targets = Array.isArray(settings?.idleHeartbeatSessions) ? settings.idleHeartbeatSessions : [];
      if (targets.length === 0) return;
      const minutes =
        typeof settings?.idleHeartbeatMinutes === 'number' && settings.idleHeartbeatMinutes > 0
          ? settings.idleHeartbeatMinutes
          : 10;
      const idleMs = minutes * 60_000;
      const at = now();
      // 高峰时段开关：默认不勾 = 高峰不叫；勾上 = 高峰也照常叫。空闲时段不受影响。
      if (settings?.idleHeartbeatPeakEnabled !== true && isPeakHour(at)) return;

      for (const sessionId of targets) {
        if (typeof sessionId !== 'string' || sessionId === '') continue;
        const last = lastSeen.get(sessionId) ?? startedAt;
        if (at - last < idleMs) continue;
        const retryAt = retryAfter.get(sessionId);
        if (retryAt !== undefined && at - retryAt < IDLE_HEARTBEAT_RETRY_MS) continue;

        const controller = controllerOf();
        if (!controller || typeof controller.prompt !== 'function') {
          retryAfter.set(sessionId, at);
          diag(`idle heartbeat unavailable session=${sessionId} (no sessionController.prompt)`);
          continue;
        }

        // 会话还在跑 / 挂着待人回答的审批或提问时，不要插话：等下一拍。
        if (typeof controller.state === 'function') {
          try {
            const state = await controller.state({ sessionId }, AbortSignal.timeout(IDLE_HEARTBEAT_CALL_TIMEOUT_MS));
            const waiting = Array.isArray(state?.pendingInput) && state.pendingInput.length > 0;
            if (state?.running === true || waiting) continue;
          } catch (err) {
            // 读不到状态就按「不在跑」处理，交给 prompt 自己判；失败会在下面记到日志里。
            diag(`idle heartbeat state failed session=${sessionId} ${String(err?.message ?? err)}`);
          }
        }

        try {
          await controller.prompt(
            {
              requestId: nextRequestId(at),
              sessionId,
              mode: 'queue',
              content: [{ type: 'text', text: promptText }],
            },
            AbortSignal.timeout(IDLE_HEARTBEAT_CALL_TIMEOUT_MS),
          );
          // 投出去就算一次活动：等这一轮（若真的跑起来，pre-step 还会再 note）结束后再数 N 分钟。
          lastSeen.set(sessionId, now());
          retryAfter.delete(sessionId);
          diag(`idle heartbeat delivered session=${sessionId} idleMinutes=${minutes}`);
        } catch (err) {
          retryAfter.set(sessionId, now());
          diag(`idle heartbeat failed session=${sessionId} ${String(err?.message ?? err)}`);
        }
      }
    } catch (err) {
      // 心跳永远不能把宿主带崩：任何意外只落一行诊断日志。
      diag(`idle heartbeat tick failed ${String(err?.message ?? err)}`);
    } finally {
      ticking = false;
    }
  }

  /** 注册定时器（受 ctx.effect 管，随插件卸载清理；unref 不单独吊住宿主进程）。 */
  function start(hostCtx) {
    hostCtx?.effect?.(() => {
      timer = setIntervalFn(() => {
        void tick();
      }, tickMs);
      timer?.unref?.();
      return () => {
        if (timer !== null) {
          clearIntervalFn(timer);
          timer = null;
        }
      };
    }, 'aux: 空闲心跳定时器');
  }

  return { noteActivity, tick, start };
}
