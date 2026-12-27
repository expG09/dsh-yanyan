/**
 * aux 插件入口（M8 拆模块后）：只剩 apply、模块装配、开关读取、pre-step 编排。
 *
 * 模块（lib/，各自承接原 index.js 的职责，行为/文案/状态口径不变）：
 *   - aux-state     状态文件读写：aux-state.json（lastMemoryReminderDay / lastCoreDoctorReminderDay / coreB；
 *                   换会话用的 lastRotateReminderAt 已移除）与 handover-filled.json
 *   - aux-clock     本地时间工具 + 时钟定时器（按 clockIntervalHours 往 clockFile 追加时间行）
 *   - aux-reminders 水位读数 + M9 收尾带提醒 + 技能提醒 + sessionExtras（纯 plan + wiring）；旧三档/交接催写已停用
 *   - core-wiring   核心 A/B/C 注入的 wiring（读条目、扫 compaction/summary、写 B 状态）
 *   - core-tools    core_* 工具（lib/core-tools.js 定义 + lib/core-tools-mount.js 挂载）
 *   - core-api      /api/aux/... HTTP 路由（设置、条目、交接、人物、制度、doctor、技能分发）
 *   - core-compact  M10 压缩接入：最外层 pre-step 在 next() 之前做判定后的
 *                   备份 → 清会话(stub) → 重注（live）/ 只记日志（dry）；mode=off 默认不清；收尾提醒归 aux-reminders
 *   - skill-admin   技能目录扫描 / 修改记录 / /api/aux/skills* 路由
 *   - doctor        core-doctor 的每日定时器 + pre-step 提醒
 *   - skill-tools   扩展工具托管（v3 拆包）：核心不再认识任何具体工具；各扩展包（如 dsh-yanyan-comfy /
 *                   dsh-yanyan-market / dsh-yanyan-media / dsh-yanyan-meme / dsh-yanyan-novel-reader）
 *                   在自己 apply 里通过核心服务 `yanyanCore.registerTool(descriptor)` 登记工具。
 *                   lib/skill-tools-mount.js 统一挂载（模块开关 skill-tools + 单工具开关 skillToolsEnabled），
 *                   目录在 lib/skill-tools-catalog.js（也只从登记表取），可懒挂载。接口契约见 docs/EXTENSIONS.md。
 *
 * 模块开关在 settings.modules（每模块一个 boolean，缺省全开 = 现状；旧设置没有 modules 也全开）。
 * 开关运行时现读（设置热更新后下一轮/下一次调用即生效）：
 *   - aux-reminders / core-wiring / doctor 关 → 对应 pre-step 注入不发生，其它模块照旧；
 *   - aux-clock 关 → 不写时钟行（定时器空转，可热开）；
 *   - aux-state 关 → 不读不写状态文件（其它模块照常，退化为内存态/不记状态）；
 *   - core-api 关 → /api/aux/core/* 数据路由返回 disabled；/api/aux/settings、/api/aux/reset
 *     是控制面，始终可用（否则关掉后没有 API 能再打开）；
 *   - core-tools 关 → 未挂载就不挂；已挂载的工具 execute 报「模块已关闭：core-tools」；
 *   - core-compact 关 → 只是不压缩/不备份/不清会话；收尾带提醒照旧（归 aux-reminders 模块管）；
 *   - skill-admin 关 → /api/aux/skills* 返回 disabled。
 *   - skill-tools 关 → 未挂载就不挂；已挂载的扩展工具 execute 报「模块已关闭：skill-tools」。
 *     （具体有哪些工具由扩展包登记，见 docs/EXTENSIONS.md；没有扩展登记时这里是空的。）
 *   - M14：skillToolsEnabled[name] 为 false → 该工具不注册；已挂载后关掉 → execute 报「工具已关闭：<name>」，
 *     其它工具照常；重新打开后下一轮 pre-step 静默 sync 补挂回没挂过的工具（总模块关着时一律不挂）。
 *
 * 旧有行为与设置说明（scopeSessions、三档百分比 0=关、交接区指引勾、设置两层与热更新、
 * 全局 scope 只管 aux 原有读数/提醒、core 区按条目 scope 过滤、webServer 可选等）
 * 见 docs/DESIGN.md 与各模块文件头注释。
 */
import { statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_SETTINGS,
  moduleEnabled,
  normalizeSettings,
  readSettings,
  skillToolEnabled,
} from './lib/settings.js';
import { makeDiag } from './lib/aux-diag.js';
import { makeFilledStore, makeStateStore } from './lib/aux-state.js';
import { createAuxClock } from './lib/aux-clock.js';
import { createAuxReminders, readWatermark } from './lib/aux-reminders.js';
import { createAuxDoctor } from './lib/aux-doctor.js';
import { coreMessage, createCoreStoreProvider, createCoreWiring } from './lib/core-wiring.js';
import { createCoreToolsMounter } from './lib/core-tools-mount.js';
import { createCoreRecall } from './lib/core-recall.js';
import { createIdleHeartbeat, sessionIdOf } from './lib/idle-heartbeat.js';
import { createSkillToolsMounter } from './lib/skill-tools-mount.js';
import { createToolRegistry } from './lib/tool-registry.js';
import { createCoreApi } from './lib/core-api.js';
import { createSkillAdmin } from './lib/skill-admin.js';
import { createCompactState } from './lib/core-compact-state.js';
import { createCoreCompact } from './lib/core-compact.js';

export const name = 'aux';

/** 必需的服务：agent 注册表（pre-step 事件）与 token 计量。webServer 走运行时探测，不在这里。 */
export const inject = ['agents', 'tokenMeter'];

/**
 * 刻意不声明 Config、也不 import 任何 @deepseek-ai 包。
 *
 * 这个插件是从工作区 link/junction 进 profile 的：Node 解析裸 import 时按真实路径
 * (G:\...) 往上找 node_modules，那里没有 @deepseek-ai，于是加载阶段直接失败，
 * 而且不会留下任何可见报错。所以保持自包含——只用 node 内置模块和相对导入；
 * 配置校验与回落交给 lib/settings.js 的 normalizeSettings。
 */
export function apply(ctx, config) {
  // 诊断日志固定写在用户数据目录，跟 clock.md 放一起：不依赖 patch config。
  const diag = makeDiag(join(homedir(), '.dsh', 'aux', 'aux-debug.log'));
  diag(`apply start clockFile=${config?.clockFile ?? '(none)'}`);

  /** patch 里的 config 规整后作为出厂默认；设置文件被删掉时回到这一份。 */
  const patchDefaults = normalizeSettings(config, DEFAULT_SETTINGS);
  /** 用户设置文件：设置页保存到这里，启动和每次热更新都读它。 */
  const settingsFile = join(homedir(), '.dsh', 'aux-settings.json');

  /** 文件指纹：有文件用 mtimeMs，没有就记 'missing'。 */
  function readStamp() {
    try {
      return String(statSync(settingsFile).mtimeMs);
    } catch {
      return 'missing';
    }
  }

  /** 当前生效的设置。启动时先读文件，读不到就用 patch 默认。 */
  let current = readSettings(settingsFile, patchDefaults) ?? patchDefaults;
  let stamp = readStamp();

  /** 模块开关（M8）：每次现读 current；缺省/非 false = 开。 */
  const isEnabled = (id) => moduleEnabled(current, id);

  /** 时钟：本地时间 + 按间隔写 clockFile（lastPercent 由 aux-reminders 的读数喂）。 */
  const clock = createAuxClock({ getSettings: refreshSettings, initialHours: current.clockIntervalHours });

  /** 状态文件（模块开关 aux-state 关掉时读写都按空）。 */
  const stateStore = makeStateStore(join(homedir(), '.dsh', 'aux-state.json'), {
    isEnabled: () => isEnabled('aux-state'),
  });
  /** 记录「本会话的交接段最后一次被检测到已填」的时间戳；用来做 6 小时宽限。 */
  const filledStore = makeFilledStore(join(homedir(), '.dsh', 'aux', 'handover-filled.json'), {
    isEnabled: () => isEnabled('aux-state'),
  });

  /**
   * 每次用配置前调一次：mtime 变了就重读。
   * 文件被删（设置页「恢复默认」）= 回到 patch 默认；文件刚好写坏时保留上一份好配置。
   */
  function refreshSettings() {
    const nextStamp = readStamp();
    if (nextStamp === stamp) return current;
    stamp = nextStamp;
    if (nextStamp === 'missing') {
      current = patchDefaults;
    } else {
      const loaded = readSettings(settingsFile, patchDefaults);
      if (loaded !== null) current = loaded;
    }
    clock.syncClockTimer();
    return current;
  }

  /**
   * M16：tokenMeter.contextPressure() 只给原始 pressureTokens（最近一次 provider 采样），压缩置换后要等
   * 下一枪才变。投影的 projectedTokens 已叠上 surface 增减，用来修正清后同轮的水位判断。
   * sessionProjections 不在本插件的 inject 列表里，跟 webServer / tools 一样懒取；取不到就由 readWatermark 回落。
   */
  const getSessionProjections = () =>
    typeof ctx.get === 'function' ? ctx.get('sessionProjections') : undefined;

  /** 设置运行时（core-api 的 /api/aux/settings、/api/aux/reset 用）。 */
  const settingsCtl = {
    settingsFile,
    patchDefaults,
    refresh: refreshSettings,
    current: () => current,
    raw: () => readSettings(settingsFile, patchDefaults),
    /** 写成功后立刻切到新值，不等下一轮 mtime 检查。 */
    save(next) {
      current = next;
      stamp = readStamp();
      clock.syncClockTimer();
    },
    reset() {
      try {
        unlinkSync(settingsFile);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      // 文件没了 ⇒ 回到 patch 里的 config
      current = patchDefaults;
      stamp = 'missing';
      clock.syncClockTimer();
    },
  };

  /* ─────────────── 扩展接口（v3 拆包）：扩展包借这个服务登记自己的工具 ─────────────── */

  /** 扩展工具登记表：核心只保管描述，不 import 任何工具实现（见 lib/tool-registry.js）。 */
  const toolRegistry = createToolRegistry();

  /**
   * 提供给别的插件包的 Cordis 服务 `yanyanCore`（扩展侧 `export const inject = ['yanyanCore']`）。
   * 没有扩展登记时，设置页「工具」tab 是空的；核心照常工作。
   */
  if (typeof ctx.provide === 'function') {
    ctx.provide('yanyanCore', {
      apiVersion: 1,
      diag,
      getSettings: () => refreshSettings(),
      registerTool: (descriptor) => toolRegistry.register(descriptor),
    });
  }

  /* ─────────────── 模块装配 ─────────────── */

  /** core store 缓存（按 coreDir；目录变了就换一个）。首次真要注入/调工具/走路由时才建。 */
  const coreStoreFor = createCoreStoreProvider({ diag });
  /** 技能管理：扫描/记录/技能路由（受 skill-admin 开关管）。 */
  const skillAdmin = createSkillAdmin({ diag, getSettings: refreshSettings });
  /** 核心每日检查：runNow / 提醒 / 定时器（受 doctor 开关管）。 */
  const doctor = createAuxDoctor({ diag, stateStore, getSettings: refreshSettings });
  /** M10 · 压缩判据状态机（每会话内存；提醒注入、core_handover 写回调、清理 reset 共用同一份）。 */
  const compactState = createCompactState();
  /** 核心 A/B/C 注入 wiring（受 core-wiring 开关管）。 */
  const coreWiring = createCoreWiring({
    diag,
    stateStore,
    getStore: coreStoreFor,
    readWatermark: (session) => readWatermark(ctx.tokenMeter, session, getSessionProjections()),
  });
  /** 水位读数 + M9 收尾带提醒（归 aux-reminders 模块管；不看 core-compact 模块、不看 compactMode）+ 技能提醒。 */
  const reminders = createAuxReminders({
    tokenMeter: ctx.tokenMeter,
    getSessionProjections,
    diag,
    getSettings: refreshSettings,
    getStore: coreStoreFor,
    filledStore,
    clock,
    compactState,
  });
  /** M10 压缩接入编排：最外层 pre-step 在 next() 之前调用（受 core-compact 模块 + compactMode 管）。 */
  const coreCompact = createCoreCompact({
    ctx,
    diag,
    getSettings: refreshSettings,
    getStore: coreStoreFor,
    state: compactState,
    resetCoreB: (sessionId) => coreWiring.resetCoreBState(sessionId),
    // M10 反馈修订：onHandoverWrite 没带 dailyId 时的兜底——取「当时的最后一条」每日条目 id。
    getLastDailyId: () => {
      try {
        const items = [...coreStoreFor(refreshSettings()).listDaily()];
        const last = items[items.length - 1];
        return last && typeof last.id === 'string' && last.id !== '' ? last.id : null;
      } catch (error) {
        diag(`core compact last-daily-id failed ${String(error?.message ?? error)}`);
        return null;
      }
    },
  });
  /** core_* 工具挂载（受 core-tools 开关管；定义仍在 lib/core-tools.js）。 */
  const coreTools = createCoreToolsMounter({
    ctx,
    diag,
    getStore: () => coreStoreFor(refreshSettings()),
    isEnabled: () => isEnabled('core-tools'),
    // M10 判据回调：只有 core_handover 成功写了每日条目（daily_add / todo_complete）才记一笔；
    // dailyId（返回里的 item.id）一并交给编排器记作「本会话最近一次写成功的每日条目 id」。
    onHandoverWrite: ({ sessionId, action, dailyId }) => {
      if (action !== 'daily_add' && action !== 'todo_complete') return;
      if (typeof sessionId !== 'string' || sessionId === '') return;
      coreCompact.noteHandoverWrite(sessionId, dailyId);
    },
  });
  /** 联想 / 灵活注入（2026-12-22）：模块 modules['core-recall']（默认关）；Ollama 不在就跳过。 */
  const coreRecall = createCoreRecall({
    diag,
    getStore: () => coreStoreFor(refreshSettings()),
    getSettings: () => refreshSettings(),
  });
  /** 空闲心跳（2026-12-23）：modules['idle-heartbeat'] 默认关；只对 idleHeartbeatSessions 里列的会话生效。 */
  const idleHeartbeat = createIdleHeartbeat({
    ctx,
    diag,
    getSettings: () => refreshSettings(),
  });
  /** 扩展工具挂载（受 skill-tools 总开关 + skillToolsEnabled 单工具开关管；工具来自 toolRegistry 的登记）。 */
  const skillTools = createSkillToolsMounter({
    ctx,
    diag,
    isEnabled: () => isEnabled('skill-tools'),
    isToolEnabled: (name) => skillToolEnabled(current, name),
    registry: toolRegistry,
  });
  /** HTTP 路由（设置控制面常驻；核心数据路由受 core-api 开关管）。 */
  const api = createCoreApi({
    ctx,
    settingsCtl,
    getStore: coreStoreFor,
    stateStore,
    doctor,
    clock,
    skillAdmin,
    isEnabled,
    toolRegistry,
  });

  /** 懒挂载标记：webServer / tools 服务可能晚于本插件就绪，借第一次 pre-step 各补试一次。 */
  let routesLazyTried = false;
  let coreToolsLazyTried = false;
  let skillToolsLazyTried = false;
  function ensureLazyMounts() {
    refreshSettings();
    if (!api.isMounted() && !routesLazyTried) {
      routesLazyTried = true;
      api.mount();
    }
    if (!coreTools.isMounted() && !coreToolsLazyTried && isEnabled('core-tools')) {
      coreToolsLazyTried = true;
      coreTools.mount();
    }
    if (isEnabled('skill-tools')) {
      if (!skillTools.isMounted() && !skillToolsLazyTried) {
        skillToolsLazyTried = true;
        skillTools.mount();
      } else {
        // M14：总模块开着时每轮静默 sync——之前因单工具开关关着没挂过的工具被重新打开后，
        // 下一次 pre-step 补挂上（已挂的工具不重复注册；模块关着时 sync 直接返回 false）。
        skillTools.sync();
      }
    }
  }

  /* ─────────────── 定时器 ─────────────── */

  // 进程起来先补一行时钟；间隔变了由 clock.syncClockTimer() 重建。
  clock.start(ctx);
  // 空闲心跳：每 15 秒看一次登记的会话有没有安静满 idleHeartbeatMinutes 分钟（模块关着时只是空转）。
  idleHeartbeat.start(ctx);

  // M5 · 核心每日检查：启动后延迟 15s 跑第一次，之后每 24h 一次；unref 不单独吊住宿主进程。
  // run 里先看模块开关（关着不动）；检查结果存 doctor 内部，pre-step 在仍有问题时一天注入一条。
  doctor.start(ctx, () => isEnabled('doctor'));

  /* ─────────────── pre-step 编排（注册顺序 aux → core → compact；prepend 下执行顺序反过来：compact → core → aux） ─────────────── */

  /**
   * aux 原有注入（读数 / M9 收尾带提醒 / 技能提醒）。逻辑在 lib/aux-reminders.js；旧三档/交接催写已停用。
   * 模块开关 aux-reminders 关掉时直接返回 decision（不读数、不注入、不推进 notified）。
   */
  ctx.on(
    'agent/pre-step',
    async ({ agent, step, signal }, next) => {
      // 每个 turn / step 都算这个会话「有动静」，空闲心跳从这一刻重新倒数。
      idleHeartbeat.noteActivity(sessionIdOf(agent));
      const decision = await next();
      if (decision.kind === 'reject' || signal.aborted) return decision;

      // webServer / tools 可能晚于本插件就绪：借第一次 pre-step 补挂一次
      ensureLazyMounts();

      // 每次用配置前都热更新一次：设置页保存后，下一轮立刻按新值注入
      const settings = refreshSettings();
      if (!isEnabled('aux-reminders')) return decision;
      return reminders.handlePreStep({ agent, step, settings, decision });
    },
    { prepend: true },
  );

  /**
   * 核心插件注入（M2）：每轮第一步（step === 1）按 A / B / C 三区追加 core 条目。
   *
   * 用 prepend 挂在 aux 原有 handler 的**外层**（晚注册 + prepend 排最前）：先 await next()
   * 让 aux 原本的读数/提醒算完，再把核心消息追加在最后——原有注入的顺序与内容不变。
   * 核心自己的条目 scope 决定发给哪些会话（跟 aux 的全局 scopeSessions 无关）。
   * doctor 提醒独立于 core-wiring 开关：两个模块各看各的开关。
   */
  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal }, next) => {
      const decision = await next();
      if (decision.kind === 'reject' || signal?.aborted) return decision;

      ensureLazyMounts();
      if (step !== 1) return decision;

      let sessionId = 'unknown';
      try {
        sessionId = String(agent?.session?.header?.id ?? agent?.id ?? 'unknown');
        const settings = refreshSettings();
        const messages = [];
        if (isEnabled('core-wiring')) {
          messages.push(...(await coreWiring.planInjection({ agent, turn, settings })));
        }
        // M5 · 每日核心检查：只有最近一次检查仍有未解决问题才发；一天一次（timeZone 口径）。
        // 独立于四个注入开关，也独立于 aux 的全局 scopeSessions（它是核心自己的体检）。
        if (isEnabled('doctor')) {
          const doctorText = doctor.takeReminder(settings);
          if (doctorText !== null) {
            diag(`core doctor remind session=${sessionId}`);
            messages.push(coreMessage('doctor', doctorText));
          }
        }
        if (messages.length === 0) return decision;
        return {
          ...decision,
          messages: [...decision.messages, ...messages],
        };
      } catch (err) {
        // 核心注入出问题不能挡住会话；写诊断日志，原有 aux 注入照常。
        diag(`core inject failed session=${sessionId} ${String(err?.message ?? err)}`);
        return decision;
      }
    },
    { prepend: true },
  );

  /**
   * M10 · 压缩接入（最外层）：最后注册 + prepend 排最前 → 先做 clean，再 await next()，
   * 于是 aux 读数/提醒、核心 A/B/C 都看到清后的 surface/水位，B 区开场可在同一轮重注。
   * 只在 step===1、未 abort 时尝试；内部看 core-compact 模块 + compactMode（默认 off）；
   * 任何异常只记诊断日志、不抛穿 pre-step。
   */
  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal }, next) => {
      if (step === 1 && !signal?.aborted) {
        try {
          const result = await coreCompact.handlePreStep({ agent, turn, signal });
          if (result?.action === 'cleaned') {
            try {
              const sessionId = String(agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id ?? '');
              if (sessionId !== '') coreWiring.noteCompactTail(sessionId, result.tailText ?? '', turn);
            } catch (err) {
              diag(`core compact tail handoff failed ${String(err?.message ?? err)}`);
            }
          }
        } catch (err) {
          let sessionId = 'unknown';
          try {
            sessionId = String(agent?.session?.header?.id ?? agent?.id ?? 'unknown');
          } catch {
            /* 取不到 id 也要记日志 */
          }
          diag(`core compact failed session=${sessionId} ${String(err?.message ?? err)}`);
        }
      }
      return next();
    },
    { prepend: true },
  );

  /**
   * 联想 / 灵活注入（2026-12-22；2026-12-23 双路：按问题 + 按思考）：最外层 pre-step。
   * 等内层把这一轮的注入都算完，再拿本步的用户消息和会话里最新的一段思考找旧事
   * （两路各有开关与阈值）；命中才追加一条带 [联想 id#hash] 标记的 aux user 消息。
   * modules['core-recall'] 默认关；Ollama 不在 / 超时只记诊断日志，不挡会话。
   */
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next();
      if (decision.kind === 'reject' || payload?.signal?.aborted) return decision;
      try {
        const settings = refreshSettings();
        if (!moduleEnabled(settings, 'core-recall')) return decision;
        const message = await coreRecall.planInjection({
          agent: payload.agent,
          messages: payload.messages,
          step: payload.step,
          turn: payload.turn,
        });
        if (!message) return decision;
        return { ...decision, messages: [...decision.messages, message] };
      } catch (err) {
        diag(`recall failed ${String(err?.message ?? err)}`);
        return decision;
      }
    },
    { prepend: true },
  );

  /* ─────────────── 启动时挂载（拿不到服务由第一次 pre-step 再补试一次） ─────────────── */

  if (!api.mount()) {
    console.warn('[aux] 暂时没有 webServer 服务：/api/aux 路由先不挂，第一次 pre-step 时再试一次；水位与时钟照常。');
  }

  // core_* 工具：tools 服务可选、可晚到（同 webServer 的懒挂载策略）；受 core-tools 开关管。
  if (isEnabled('core-tools') && !coreTools.mount()) {
    console.warn('[aux] 暂时没有 tools 服务：core_* 工具先不挂，第一次 pre-step 时再试一次；水位、时钟与路由照常。');
  }

  // skill-tools 工具：同 core_* 的懒挂载策略；受 skill-tools 开关管。
  if (isEnabled('skill-tools') && !skillTools.mount()) {
    console.warn('[aux] 暂时没有 tools 服务：skill-tools 扩展工具先不挂，第一次 pre-step 时再试一次；水位、时钟与路由照常。');
  }
}
