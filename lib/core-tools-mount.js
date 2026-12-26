/**
 * core-tools 的挂载 wiring（M8 从 index.js 搬出）。工具定义在 lib/core-tools.js（原样保留）。
 *
 * tools 服务可选、可晚到：apply 时试一次，拿不到由 index.js 借第一次 pre-step 再补试一次。
 * 模块开关 `core-tools` 关掉时：还没挂上就不挂；已经挂上的工具 execute 会抛
 * 「模块已关闭：core-tools」（工具管线转成工具错误结果），不写任何数据；打开后恢复。
 */
import { buildCoreTools } from './core-tools.js';

/**
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {(msg: string) => void} deps.diag
 * @param {() => object} deps.getStore
 * @param {() => boolean} deps.isEnabled
 * @param {(info: {sessionId: string, action: string, dailyId: string|null, result: object, at: string}) => void} [deps.onHandoverWrite]
 *   M10：core_handover 的 daily_add / todo_complete 成功后回调（判据 state.noteHandoverWrite）
 */
export function createCoreToolsMounter({ ctx, diag, getStore, isEnabled, onHandoverWrite }) {
  let mounted = false;

  /**
   * 挂六个 core_* 工具。tools 是可选服务，跟 webServer 一样运行时探测。
   * 注册包在同一个 ctx.effect 里，插件卸载/重载时一起注销，避免热重载后重复注册。
   */
  function mount() {
    if (mounted) return true;
    if (!isEnabled()) return false;
    let tools;
    try {
      tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined;
    } catch {
      tools = undefined;
    }
    if (!tools || typeof tools.register !== 'function') return false;
    try {
      const definitions = buildCoreTools({ getStore, onHandoverWrite }).map((definition) => ({
        ...definition,
        execute: async (...args) => {
          if (!isEnabled()) throw new Error('模块已关闭：core-tools');
          return definition.execute(...args);
        },
      }));
      ctx.effect(() => {
        const disposers = [];
        try {
          for (const definition of definitions) {
            const dispose = tools.register(definition);
            if (typeof dispose === 'function') disposers.push(dispose);
          }
        } catch (err) {
          for (const dispose of [...disposers].reverse()) {
            try { dispose(); } catch { /* 回滚失败就交给宿主清理 */ }
          }
          throw err;
        }
        return () => {
          for (const dispose of [...disposers].reverse()) {
            try { dispose(); } catch { /* 服务已拆就忽略 */ }
          }
        };
      }, 'aux: core 工具');
      mounted = true;
      diag(`core tools mounted=${definitions.map((d) => d.name).join(',')}`);
      return true;
    } catch (err) {
      diag(`core tools mount failed ${String(err?.message ?? err)}`);
      console.warn(`[aux] core_* 工具没挂上：${String(err?.message ?? err)}`);
      return false;
    }
  }

  return { mount, isMounted: () => mounted };
}
