/**
 * skill-tools 的挂载 wiring（照 lib/core-tools-mount.js 的模式）。
 * 挂一个工具：`meme_lookup`（查梗）。
 *
 * 两层开关：
 *   - 总模块开关 `skill-tools`（isEnabled）：关掉 → 一个都不挂；已挂上的 execute 抛
 *     「模块已关闭：skill-tools」（工具管线转成工具错误结果），不会去跑工具本身；打开后恢复。
 *   - 单工具开关（isToolEnabled(name)，M14）：关掉的不注册；已挂上后才关掉的 → execute 抛
 *     「工具已关闭：<name>」；其它工具不受影响。之前因关着没挂过的工具被重新打开后，
 *     下一次 sync()（index.js 每轮 pre-step 在模块开着时调用）把它补挂上。
 *
 * tools 服务可选、可晚到：mount() 在启动时试一次，拿不到由 index.js 借第一次 pre-step 再补试；
 * sync() 静默补挂/补试（不刷 console.warn）。注册包在 ctx.effect 里，插件卸载/重载时一起注销，
 * 避免热重载后重复注册；每个工具的注销函数按名字记着，注册中途失败只回滚本次新增的。
 */
import { SKILL_TOOL_IDS } from './settings.js';
import { buildMemeLookupTool } from './skill-meme.js';

/**
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {(msg: string) => void} [deps.diag]
 * @param {() => boolean} deps.isEnabled 总模块开关（skill-tools）
 * @param {(name: string) => boolean} [deps.isToolEnabled] 单工具开关（缺省全开；只认 false 为关）
 * @param {object} [deps.options] 测试注入用：
 *   - `memeLookup` 子对象透传给 buildMemeLookupTool（fetch/timeoutMs/apiBase）；
 */
export function createSkillToolsMounter({ ctx, diag, isEnabled, isToolEnabled, options }) {
  let mounted = false;
  let effectInstalled = false;
  /** 已经向宿主注册过的工具名（模块关掉后不注销，靠 execute 检查拦）。 */
  const registered = new Set();
  /** 工具名 → 宿主给的注销函数。 */
  const disposers = new Map();
  const log = (msg) => {
    if (typeof diag === 'function') diag(msg);
  };
  /** 单工具开关：没传就当全开；只有显式 false 才算关（与 moduleEnabled 同口径）。 */
  const toolEnabled = (name) => (typeof isToolEnabled === 'function' ? isToolEnabled(name) !== false : true);

  function buildFor(name) {
    if (name === 'meme_lookup') return buildMemeLookupTool(options?.memeLookup ?? {});
    return null;
  }

  /** 把一次定义包上两层开关检查；开关都在调用当下现读。 */
  function wrap(definition) {
    const name = definition.name;
    return {
      ...definition,
      execute: async (...args) => {
        if (!isEnabled()) throw new Error('模块已关闭：skill-tools');
        if (!toolEnabled(name)) throw new Error(`工具已关闭：${name}`);
        return definition.execute(...args);
      },
    };
  }

  /** 注册清理效果（只装一次）：卸载时逆序注销所有已挂工具。 */
  function installEffect() {
    if (effectInstalled) return;
    ctx.effect(() => () => {
      for (const name of [...registered].reverse()) {
        const dispose = disposers.get(name);
        if (typeof dispose === 'function') {
          try {
            dispose();
          } catch {
            /* 服务已拆就忽略 */
          }
        }
      }
      registered.clear();
      disposers.clear();
    }, 'aux: skill 工具');
    effectInstalled = true;
  }

  /** 把当前开着、还没注册过的工具挂上；中途失败只回滚本次新增的。 */
  function addEnabledTools(tools) {
    const wanted = SKILL_TOOL_IDS.filter((name) => toolEnabled(name) && !registered.has(name));
    if (wanted.length === 0) return;
    const added = [];
    try {
      for (const name of wanted) {
        const definition = wrap(buildFor(name));
        const dispose = tools.register(definition);
        registered.add(name);
        if (typeof dispose === 'function') disposers.set(name, dispose);
        added.push(name);
      }
    } catch (err) {
      for (const name of [...added].reverse()) {
        try {
          const dispose = disposers.get(name);
          if (typeof dispose === 'function') dispose();
        } catch {
          /* 回滚失败就交给宿主清理 */
        }
        disposers.delete(name);
        registered.delete(name);
      }
      throw err;
    }
    log(`skill tools mounted=${[...registered].join(',')}`);
  }

  function attempt(warnOnFailure) {
    if (!isEnabled()) return false;
    let tools;
    try {
      tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined;
    } catch {
      tools = undefined;
    }
    if (!tools || typeof tools.register !== 'function') return false;
    try {
      installEffect();
      addEnabledTools(tools);
      mounted = true;
      return true;
    } catch (err) {
      log(`skill tools mount failed ${String(err?.message ?? err)}`);
      if (warnOnFailure) {
        console.warn(`[aux] skill-tools 工具没挂上（meme_lookup）：${String(err?.message ?? err)}`);
      }
      return false;
    }
  }

  /**
   * 启动/首次懒挂载用：模块开着、tools 服务在 → 注册当前开着的工具，返回 true；
   * 模块关着或 tools 拿不到 → false。注册失败会 warn 一次。
   */
  function mount() {
    return attempt(true);
  }

  /**
   * 静默补挂（index.js 每轮 pre-step 在模块开着时调用）：模块开着、tools 服务在就返回 true；
   * 期间被重新打开的单工具（之前没挂过）在这里补挂；失败只写 diag，不刷 console.warn。
   */
  function sync() {
    return attempt(false);
  }

  return { mount, sync, isMounted: () => mounted };
}
