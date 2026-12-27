/**
 * dsh-yanyan —— 浏览器半端：设置页
 * ============================================================================
 * ⚠️ client bundle 不是 ESM，是**自注册脚本**：
 *
 *     window.__ModuleLoader__.load({
 *       id: 'dsh-yanyan',        // 必须等于 package.json 的 name
 *       factory: (require) => ({ inject: ['slots'], apply(ctx) { ... } }),
 *     })
 *
 * 进「设置」的写法照抄 dsh-bili-scroll / dsh-meme：
 *
 *     const slots = ctx.get('slots')
 *     slots.inject('settings.section', () => slots.register(
 *       { name: 'settings.section', id: 'aux', order: 30, label: '砚砚核心' },
 *       () => h(Panel),
 *     ))
 *
 * 页面里的数据全部走宿主的 /api/aux：原有设置走 /settings、/reset；
 * 核心页走 /core/entries、/core/trash、/core/search、/core/stats、/core/people、
 * /core/handover、/core/diary、/core/doc、/core/doctor；技能页走 /skills、/skills/read、/skills/records、/skills/save、/skills/delete、/skills/toggle。
 * 保存后宿主会立刻热更新，不用重启 DSH。
 *
 * 页面结构（M4 重写，label =「砚砚核心」）：
 *   - 顶部：A 区 token 用量条（used/limit，估）+ 四区条数 + 全站搜索框（条目/交接/人物）；
 *   - Tabs：核心（A/B/C/D 条目：新建、编辑、启停、软删、修改记录）、交接（待做区 + 每日 + 旧天库历史）、日记（想说池 + 按天看日记，只读）、
 *     人物（增改）、技能（列表、读/改全文、新建、删前确认、开关）、
 *     垃圾箱（恢复）、制度（只读 <coreDir>/docs/记录制度.md 整段 pre-wrap）、
 *     工具（M14 附带工具管理页：skill-tools 总模块状态 + 六张工具卡（market_quote / contact_sheet / meme_lookup / comfy_il / comfy_anima / comfy_moss），
 *     每张有短介绍、参数、单工具开关；维护文档 NOTES.md 点「查看文档」才按需 GET /skill-tools/<id>/doc，只读 pre）、
 *     设置（原有全部设置 + 核心数据目录/token 预算/四区注入开关）。
 *   - A/B/C/D 每个区 tab 顶部有该区的写指南（放什么 / 怎么写 / 给谁看 / 总则）。
 *   - 所有条目写操作都要求填「理由」，由宿主写进 records/<编号>.jsonl。
 *   - 技能开关只改 SKILL.md frontmatter 的 disable-model-invocation 一行（停用=模型看不到，
 *     用户 /名字 仍可用）；宿主改前备份 <原文件>.bak-<时间>。
 *   - 条目编辑表单按区给提醒字段：B 的 atStart + watermark、C 的 everyX、A/D 无参数；
 *     作用范围 = 全部会话 / 指定会话 id 列表（all:false）。
 *   - M4 追加：同一块 Panel 也挂主界面左侧栏 —— sidebar.panellist（id='yanyan-core'、
 *     order=80、label「砚砚核心」，组件画仪表盘 SVG，收 ownerProps {size, active}）
 *     + main keyed slot（key='yanyan-core'，root 作用域，包一层滚动/留白容器）；
 *     settings.section 原注册照旧保留。
 * 样式全内联，颜色只用 currentColor 和 --dsw-alias-* token，背景透明以跟随深浅主题。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-yanyan',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const API = '/api/aux'

    /** M11：设置页「模块」区块的展示顺序；键名与 lib/settings.js 的 MODULE_IDS 一致（缺省 = 开）。 */
    const MODULE_IDS = [
      'aux-state',
      'aux-clock',
      'aux-reminders',
      'core-wiring',
      'core-api',
      'core-tools',
      'skill-admin',
      'doctor',
      'core-compact',
      'skill-tools',
      'core-recall',
      'idle-heartbeat',
    ]

    /** M11：会话压缩的模式取值（与 lib/settings.js 的 COMPACT_MODES 一致）。 */
    const COMPACT_MODE_VALUES = ['off', 'dry', 'live']
    /** 2026-12-25：清理前保留对话原文的条数 / 字数上限（与 lib/settings.js 一致）。 */
    const COMPACT_TAIL_COUNT_MAX = 50
    const COMPACT_TAIL_MAX_CHARS = 20000

    /**
     * M11：设置页新增区块的文案，中/英同 key。
     * 默认用中文兜底；apply(ctx) 里若宿主有 locale 服务，会 register 这份字典并 bind 当前语言。
     * 插件包的 locale/*.json 只承载 meta（插件名 / 简介），运行期文案走这里的字典。
     */
    const SETTINGS_LOCALE_NS = 'yanyanCoreSettings'
    const SETTINGS_TEXT = {
      zh: {
        'modules.title': '模块',
        'modules.hint': '十二个模块各自开关：空闲心跳 idle-heartbeat 与联想 core-recall 默认关，其余默认全开。这里是暂存值，点「保存」后才生效；关掉某个模块只停它自己的功能，不影响别的模块。',
        'modules.on': '已开启',
        'modules.off': '已关闭',
        'modules.stateOn': '生效中',
        'modules.stateOff': '已停用',
        'modules.aux-state.name': '状态记录 · aux-state',
        'modules.aux-state.desc': '记住每日自检上次跑到哪，以及各会话固定区（B 区）注入到哪。关掉后不落盘，只留内存态，提醒可能重复。',
        'modules.aux-clock.name': '时钟 · aux-clock',
        'modules.aux-clock.desc': '按间隔往时钟文件续一行时间，能读到水位时顺带写上百分比。',
        'modules.aux-reminders.name': '水位读数与提醒 · aux-reminders',
    'modules.aux-reminders.desc': '每轮报一次上下文水位，并带上收尾带提醒。',
        'modules.core-wiring.name': '核心注入 · core-wiring',
        'modules.core-wiring.desc': '把条目按功能区（A 每轮 / B 固定 / C 隔几轮）的规则注入到会话里；核心标记不影响注入时机。',
        'modules.core-api.name': '核心接口 · core-api',
        'modules.core-api.desc': '给设置页和核心页提供 /api/aux 数据接口；关掉后核心数据路由返回「已关闭」。',
        'modules.core-tools.name': '核心工具 · core-tools',
        'modules.core-tools.desc': '给模型提供 core_search、core_read、core_write 等核心工具。',
        'modules.skill-admin.name': '技能管理 · skill-admin',
        'modules.skill-admin.desc': '「技能」tab 背后的能力：列出、读取、修改、新建、删除技能文件。',
        'modules.doctor.name': '每日自检 · doctor',
        'modules.doctor.desc': '每天查一遍索引、条目、交接等；有问题时提醒一次。',
        'modules.core-compact.name': '会话压缩 · core-compact',
        'modules.core-compact.desc': '只管压缩：dry 只记账、live 备份成功后真清会话，以及清理前备份；关掉后不压缩、不备份、不清会话。收尾带提醒归 aux-reminders 管，照旧。',
        'modules.skill-tools.name': '技能工具 · skill-tools',
        'modules.skill-tools.desc': '扩展工具托管的总闸：v3 拆包后核心不再写死工具清单，各个扩展包（dsh-yanyan-comfy / market / media / meme / novel-reader 等）自己登记工具，这里统一挂载、按单工具开关放行。关掉后所有已登记的扩展工具都不挂载或不可用。',
        'modules.core-recall.name': '联想 · core-recall',
        'modules.core-recall.desc': '有新的用户消息时，用 Ollama 嵌入在旧记录里找最相似的几条递到眼前（过阈值才注，条目前带〔想起〕）。默认关；来源（按需区 D / 交接 / 人物 / 日记）在下面「联想 · 灵活注入」里勾。',
        'modules.idle-heartbeat.name': '空闲心跳 · idle-heartbeat',
        'modules.idle-heartbeat.desc': '指定的会话安静满 N 分钟后，自己醒一次（投一条心跳提示），想做什么自己决定，也可以不做。只认下面填的会话 id；默认关。',
        'compact.title': '会话压缩',
        'compact.modeLabel': '压缩模式（只管清不清会话）',
        'compact.modeHint': '只决定到点后清不清会话：off = 不动会话；dry = 只演练（只记账，不清会话）；live = 备份成功后真清会话。默认 off。提醒不随它开关——收尾带提醒归 aux-reminders 管，跟 compactMode、core-compact 都无关。',
        'compact.mode.off': 'off · 关闭',
        'compact.mode.dry': 'dry · 只演练（只记账，不清会话）',
        'compact.mode.live': 'live · 真清（备份成功后清会话）',
        'compact.startLabel': '收尾起始水位（%）',
        'compact.startHint': '默认 40；填 0 = 关掉收尾带。从这个水位起每 +10% 一档（40–41、50–51…），带内每轮提醒收尾。',
        'compact.reminderTextLabel': '收尾提醒内容',
        'compact.reminderTextHint': '自定义收尾带提醒的正文。留空用默认文案；填了就用你写的这段。',
        'compact.reminderTextPlaceholder': '留空用默认文案',
        'compact.startInvalid': '收尾起始水位必须是 0–100 之间的整数（填 0 = 关闭收尾带）',
        'compact.modeInvalid': '压缩模式只能是 off / dry / live',
        'compact.tailCountLabel': '折叠后保留最近对话条数',
        'compact.tailCountHint': '默认 6，可填 0–50；用户和我各算一条，只算真正的对话原文（core / 联想 / 心跳注入、工具结果、思考都不算）。填 0 = 不保留原文。',
        'compact.tailCharsLabel': '原文总字数上限',
        'compact.tailCharsHint': '默认 1500，可填 0–20000；只算保留的原文，不算标题和说话人标签。从最新一条往前取；放不下的旧消息丢掉，最新一条自己就超限时只留开头。填 0 = 不保留原文。',
        'compact.tailCountInvalid': '保留最近对话条数必须是 0–50 的整数',
        'compact.tailCharsInvalid': '原文总字数上限必须是 0–20000 的整数',
        // M14「工具」tab：附带工具管理页（总模块状态 / 工具卡 / 按需查看维护文档）
        'tools.tab': '工具',
        'tools.lang': 'zh',
        'tools.moduleOn': '总模块 skill-tools：已开启',
        'tools.moduleOff': '总模块 skill-tools：已关闭',
        'tools.moduleHint': '总模块是总闸：关掉后所有扩展工具都不挂载、都不可用；单工具开关照常保存，等总闸打开后下一次轮次生效。总开关在「设置 → 模块 → 技能工具 · skill-tools」里改。工具由各自安装的扩展包提供，没装扩展时这里是空的。',
        'tools.openSettings': '去设置改总模块开关',
        'tools.switchHint': '单工具开关只管自己：关掉后该工具不注册；已经挂上后再关掉的，调用会报「工具已关闭：<name>」，其它工具不受影响。重新打开后，下一次轮次自动挂回。改一下立刻保存。',
        'tools.saving': '保存中…',
        'tools.saved': '已保存',
        'tools.saveFailed': '保存失败：',
        'tools.on': '已开启',
        'tools.off': '已关闭',
        'tools.paramsLabel': '参数',
        'tools.docLabel': '维护文档',
        'tools.viewDoc': '查看文档',
        'tools.hideDoc': '收起文档',
        'tools.docLoading': '读取文档中…',
        'tools.docFailed': '读取文档失败：',
        'tools.docEmpty': '这份文档是空的。',
        'tools.loading': '读取工具列表…',
        'tools.loadFailed': '读取工具列表失败：',
        'tools.retry': '重试',
        'tools.empty': '宿主没有返回工具。',
        'tools.moduleOffNote': '总模块已关闭：扩展工具当前都不挂载；单工具开关照常保存，等总模块打开后生效。',
      },
      en: {
        'modules.title': 'Modules',
        'modules.hint': 'Twelve modules, each with its own switch: idle-heartbeat and core-recall are off by default, the rest are on. Changes here are staged; click Save to apply. Turning one module off stops only that module and leaves the rest alone.',
        'modules.on': 'On',
        'modules.off': 'Off',
        'modules.stateOn': 'Active',
        'modules.stateOff': 'Disabled',
        'modules.aux-state.name': 'State · aux-state',
        'modules.aux-state.desc': 'Remembers where the daily check and each session’s fixed-zone (zone B) injections left off. When off, nothing is saved to disk (memory only) and reminders may repeat.',
        'modules.aux-clock.name': 'Clock · aux-clock',
        'modules.aux-clock.desc': 'Appends a timestamp line to the clock file on schedule, with the context percentage when it is available.',
        'modules.aux-reminders.name': 'Watermark & reminders · aux-reminders',
    'modules.aux-reminders.desc': 'Reports the context watermark each turn, along with wrap-up band reminders.',
        'modules.core-wiring.name': 'Core injection · core-wiring',
        'modules.core-wiring.desc': 'Injects entries into sessions by their zone timing (A every turn / B fixed / C every N turns); the core flag is a separate tag.',
        'modules.core-api.name': 'Core API · core-api',
        'modules.core-api.desc': 'Serves the /api/aux data routes behind the settings and core pages. When off, those core data routes report disabled.',
        'modules.core-tools.name': 'Core tools · core-tools',
        'modules.core-tools.desc': 'Gives the model the core_search, core_read, core_write and other core tools.',
        'modules.skill-admin.name': 'Skill admin · skill-admin',
        'modules.skill-admin.desc': 'Powers the Skills tab: lists, reads, edits, creates and deletes skill files and keeps skill change records.',
        'modules.doctor.name': 'Daily doctor · doctor',
        'modules.doctor.desc': 'Checks indexes, entries and handovers once a day and reminds you once when it finds a problem.',
        'modules.core-compact.name': 'Session compaction · core-compact',
        'modules.core-compact.desc': 'Compression only: dry runs that only log, live cleaning after a backup succeeds, and pre-cleanup backups. When off, nothing is compressed, backed up or cleaned; wrap-up band reminders belong to aux-reminders and keep working.',
        'modules.skill-tools.name': 'Skill tools · skill-tools',
        'modules.skill-tools.desc': 'The master gate for hosted extension tools: since the v3 package split the core no longer hard-codes a tool list. Separate extension packages (dsh-yanyan-comfy, -market, -media, -meme, -novel-reader and so on) register their own tools; this module mounts them and enforces per-tool switches. When off, no registered extension tool is mounted or usable.',
        'modules.core-recall.name': 'Recall · core-recall',
        'modules.core-recall.desc': 'On a new user message, embeds it with Ollama and surfaces the closest old records (only above the threshold, clearly marked as optional). Off by default; pick sources (D zone / handover / people / diary) under Recall below.',
        'modules.idle-heartbeat.name': 'Idle heartbeat · idle-heartbeat',
        'modules.idle-heartbeat.desc': 'After a listed session has been quiet for N minutes, wakes it once with a heartbeat prompt — decide for yourself what to do, or do nothing. Only sessions you list below get heartbeats; off by default.',
        'compact.title': 'Session compaction',
        'compact.modeLabel': 'Compaction mode (cleaning only)',
        'compact.modeHint': 'Only decides whether a session is cleaned: off = leave the session alone; dry = dry run (logs only, never cleans); live = cleans the session for real after a backup succeeds. Default: off. Reminders do not depend on it — wrap-up band reminders are handled by the aux-reminders module, regardless of compactMode or core-compact.',
        'compact.mode.off': 'off · disabled',
        'compact.mode.dry': 'dry · dry run (logs only, no cleaning)',
        'compact.mode.live': 'live · clean for real (after backup succeeds)',
        'compact.startLabel': 'Wrap-up start watermark (%)',
        'compact.startHint': 'Default 40; 0 turns the wrap-up band off. From this watermark on, one band per +10% (40–41, 50–51, …) reminds you to wrap up, every turn inside the band.',
        'compact.reminderTextLabel': 'Wrap-up reminder text',
        'compact.reminderTextHint': 'Custom text for the wrap-up band reminders. Leave empty to use the default text; otherwise this text is used.',
        'compact.reminderTextPlaceholder': 'Leave empty to use the default text',
        'compact.startInvalid': 'The wrap-up start must be an integer between 0 and 100 (0 turns the band off)',
        'compact.modeInvalid': 'Compaction mode must be off, dry or live',
        'compact.tailCountLabel': 'Recent messages kept after compaction',
        'compact.tailCountHint': 'Default 6, range 0–50. User and assistant messages each count as one; only real dialogue text is kept (core / recall / heartbeat injections, tool results and reasoning are excluded). 0 turns this off.',
        'compact.tailCharsLabel': 'Maximum characters of original text',
        'compact.tailCharsHint': 'Default 1500, range 0–20000. Only the kept original text counts, not the title or speaker labels. Taken from the newest message backwards: older messages that do not fit are dropped; if the newest message alone exceeds the limit, only its beginning is kept. 0 turns this off.',
        'compact.tailCountInvalid': 'Recent messages kept must be an integer between 0 and 50',
        'compact.tailCharsInvalid': 'Maximum characters of original text must be an integer between 0 and 20000',
        // M14 Tools tab: bundled-tools management page (module state / tool cards / on-demand notes)
        'tools.tab': 'Tools',
        'tools.lang': 'en',
        'tools.moduleOn': 'Skill-tools module: on',
        'tools.moduleOff': 'Skill-tools module: off',
        'tools.moduleHint': 'The module switch is the master gate: when off, no extension tool is mounted or usable. Per-tool switches still save and take effect on the next turn after the gate is turned back on. Change the gate in Settings → Modules → Skill tools · skill-tools. Tools come from the extension packages you installed; with none installed this page is empty.',
        'tools.openSettings': 'Open Settings to change the module switch',
        'tools.switchHint': 'A per-tool switch only controls its own tool: when off, the tool is not registered; if it was already mounted, calling it fails with "工具已关闭：<name>" while the others keep working. Turn it back on and it is re-mounted on the next turn. Each click saves immediately.',
        'tools.saving': 'Saving…',
        'tools.saved': 'Saved',
        'tools.saveFailed': 'Save failed: ',
        'tools.on': 'On',
        'tools.off': 'Off',
        'tools.paramsLabel': 'Parameters',
        'tools.docLabel': 'Maintenance notes',
        'tools.viewDoc': 'View notes',
        'tools.hideDoc': 'Hide notes',
        'tools.docLoading': 'Loading notes…',
        'tools.docFailed': 'Failed to load notes: ',
        'tools.docEmpty': 'This document is empty.',
        'tools.loading': 'Loading tools…',
        'tools.loadFailed': 'Failed to load tools: ',
        'tools.retry': 'Retry',
        'tools.empty': 'The host returned no tools.',
        'tools.moduleOffNote': 'The module switch is off, so no extension tool is mounted. Per-tool switches still save and will take effect once the module is turned on.',
      },
    }

    /** 当前语言的取词函数；apply 里命中宿主 locale 时换成 locale.bind 的版本，否则中文兜底。 */
    let tr = (key) => SETTINGS_TEXT.zh[key] ?? key

    /* ⚠️ 不看 res.ok 的话，HTTP 500 的 { ok:false, error } 会被当成“已保存”。
       失败时优先把宿主给的 error 原文带出来，方便看出是校验没过还是磁盘写不了，
       而不是只有一句 HTTP 400。 */
    const asJson = async (res) => {
      if (res.ok) return res.json()
      let detail = ''
      try {
        const body = await res.json()
        if (body && typeof body.error === 'string') detail = body.error
      } catch {
        // 响应不是 JSON 就只用状态码
      }
      const why = res.status === 403 ? '（被宿主拦了）' : res.status === 500 ? '（宿主内部错误）' : ''
      throw new Error(detail || ('HTTP ' + res.status + why))
    }
    const jget = async (path) => asJson(await fetch(API + path, { credentials: 'same-origin' }))
    const jpost = async (path, body) => asJson(await fetch(API + path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }))

    /* 样式一律行内：颜色只用 currentColor / 宿主主题变量，背景透明，
       这样深色浅色主题都能跟宿主走。 */
    const S = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        gap: 18,
        padding: '2px 2px 8px',
        maxWidth: 640,
        color: 'inherit',
      },
      field: { display: 'flex', flexDirection: 'column', gap: 6 },
      label: { fontSize: 13, fontWeight: 600 },
      note: {
        fontSize: 11,
        lineHeight: '16px',
        color: 'var(--dsw-alias-label-tertiary, #9aa0a6)',
      },
      section: {
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        padding: '12px 12px 14px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-weak, rgba(128,128,128,.3))',
      },
      sectionTitle: { fontSize: 14, fontWeight: 600 },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-weak, rgba(128,128,128,.4))',
        background: 'transparent',
        color: 'inherit',
        fontSize: 13,
        fontFamily: 'inherit',
        outline: 'none',
      },
      select: {
        padding: '6px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-weak, rgba(128,128,128,.4))',
        background: 'transparent',
        color: 'inherit',
        fontSize: 13,
        fontFamily: 'inherit',
        outline: 'none',
        minWidth: 180,
      },
      hint: { fontSize: 12, lineHeight: '18px', color: 'inherit', opacity: 0.7 },
      check: (disabled) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        fontSize: 12,
        lineHeight: '18px',
        color: 'inherit',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.45 : 1,
        userSelect: 'none',
      }),
      error: { fontSize: 12, lineHeight: '18px', color: '#e5484d' },
      ok: { fontSize: 12, lineHeight: '18px', color: 'inherit', opacity: 0.75 },
      row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      footer: { display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 2 },
      button: (primary, disabled) => ({
        fontSize: 13,
        fontWeight: primary ? 600 : 400,
        padding: '6px 14px',
        borderRadius: 6,
        border: '1px solid ' + (primary
          ? 'currentColor'
          : 'var(--dsw-alias-border-weak, rgba(128,128,128,.4))'),
        background: 'transparent',
        color: 'inherit',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.5 : 1,
      }),
      switchButton: (on, disabled) => ({
        fontSize: 12,
        minWidth: 64,
        padding: '3px 10px',
        borderRadius: 999,
        border: '1px solid ' + (on
          ? 'currentColor'
          : 'var(--dsw-alias-border-weak, rgba(128,128,128,.4))'),
        background: 'transparent',
        color: 'inherit',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.5 : 1,
      }),
      mono: { fontFamily: 'ui-monospace, monospace' },
    }

    /**
     * 宿主的设置对象 → 页面里的草稿。
     * 数字统一先变成字符串，方便输入框里编辑到半截（比如清空重打）也不跳；
     * 会话范围用逗号拼成一行。
     * 收尾起始水位保留 0（0 = 关掉收尾带），所以用 `??` 而不是 `||`。
     * 旧三档提醒（handoverPercent / compactSoonPercent / nearlyFullPercent 及三个勾）已从设置页撤掉；
     * 这里不再读也不再提交它们，宿主设置里留着的旧值原样兼容。
     */
    const toDraft = (settings) => ({
      scopeSessions: Array.isArray(settings.scopeSessions) ? settings.scopeSessions.join(',') : '',
      clockIntervalHours: String(settings.clockIntervalHours ?? 6),
      clockFile: String(settings.clockFile ?? ''),
      handoverDir: String(settings.handoverDir ?? ''),
      injectPerTurn: settings.injectPerTurn !== false,
      sessionExtras: Object.entries(
        settings.sessionExtras && typeof settings.sessionExtras === 'object' && !Array.isArray(settings.sessionExtras)
          ? settings.sessionExtras
          : {},
      )
        .map(([id, list]) => `${id} | ${Array.isArray(list) ? list.join('；') : String(list ?? '')}`)
        .filter((line) => !line.endsWith(' | '))
        .join('\n'),
      coreDir: String(settings.coreDir ?? ''),
      coreABudgetTokens: String(settings.coreABudgetTokens ?? 4096),
      coreInjectA: settings.coreInjectA !== false,
      coreBStart: settings.coreBStart !== false,
      coreBWatermark: settings.coreBWatermark !== false,
      coreInjectC: settings.coreInjectC !== false,
      // M11 模块开关：缺项 / 非 false 都按开显示（与宿主 moduleEnabled 同口径）；对象先复制一份，后面只改草稿
      modules: Object.fromEntries(MODULE_IDS.map((id) => [id, settings?.modules?.[id] !== false])),
      // M11 会话压缩：非法模式按 off、缺省起始值按 40 显示；自定义提醒文案缺省 / 非字符串按 ''（字符串原样载入）
      compactMode: COMPACT_MODE_VALUES.includes(settings?.compactMode) ? settings.compactMode : 'off',
      compactStartPercent: String(settings?.compactStartPercent ?? 40),
      compactReminderText: typeof settings?.compactReminderText === 'string' ? settings.compactReminderText : '',
      compactTailCount: String(settings?.compactTailCount ?? 6),
      compactTailMaxChars: String(settings?.compactTailMaxChars ?? 1500),
      // 2026-12-22 联想 / 灵活注入：开关是 modules['core-recall']；来源四勾 + 阈值 / 条数 / 模型 / 地址 / 超时
      recallSources: {
        d: settings?.recallSources?.d !== false,
        handover: settings?.recallSources?.handover !== false,
        people: settings?.recallSources?.people !== false,
        diary: settings?.recallSources?.diary !== false,
      },
      recallQuestionEnabled: settings?.recallQuestionEnabled !== false,
      recallThinkingEnabled: settings?.recallThinkingEnabled !== false,
      recallModel: String(settings?.recallModel ?? 'qwen3-embedding:0.6b'),
      recallUrl: String(settings?.recallUrl ?? 'http://127.0.0.1:11434'),
      recallQuestionThreshold: String(settings?.recallQuestionThreshold ?? 0.50),
      recallThinkingThreshold: String(settings?.recallThinkingThreshold ?? 0.70),
      recallTopK: String(settings?.recallTopK ?? 2),
      recallMaxChars: String(settings?.recallMaxChars ?? 600),
      recallTimeoutMs: String(settings?.recallTimeoutMs ?? 2500),
      // 2026-12-23 空闲心跳：会话 id 用逗号拼成一行（parseSessionList 也认换行）；分钟数先变字符串方便编辑
      idleHeartbeatMinutes: String(settings?.idleHeartbeatMinutes ?? 10),
      idleHeartbeatSessions: Array.isArray(settings?.idleHeartbeatSessions)
        ? settings.idleHeartbeatSessions.join(',')
        : '',
      // 2026-12-24 高峰时段也心跳：默认不勾（高峰时段不叫）
      idleHeartbeatPeakEnabled: settings?.idleHeartbeatPeakEnabled === true,
      // 2026-12-27 心跳提示自定义文案：空 = 用内置默认
      idleHeartbeatText: typeof settings?.idleHeartbeatText === 'string' ? settings.idleHeartbeatText : '',
    })

    /** 文本 → 数字；空串 / 非数字返回 null（交给校验按“填错了”处理）。 */
    const numOf = (text) => {
      const trimmed = String(text ?? '').trim()
      if (trimmed === '') return null
      const value = Number(trimmed)
      return Number.isFinite(value) ? value : null
    }

    /**
     * 逗号分隔的生效范围 → 去空白、去空串、去重的数组。
     * 真正合法化由宿主 normalizeSettings 做；这里只把输入整理干净。
     */
    const parseSessionList = (text) => {
      const seen = new Set()
      for (const piece of String(text ?? '').split(/[,，、\s]+/)) {
        const trimmed = piece.trim()
        if (trimmed !== '') seen.add(trimmed)
      }
      return [...seen]
    }

    /** 特殊提醒：每行「会话 id | 额外提醒」→ `{ 会话id: [文本] }`；id 或文案为空的行丢掉。 */
    const parseSessionExtras = (text) => {
      const out = {}
      for (const line of String(text ?? '').split(/\r?\n/)) {
        const idx = line.indexOf('|')
        if (idx <= 0) continue
        const id = line.slice(0, idx).trim()
        const body = line.slice(idx + 1).trim()
        if (id === '' || body === '') continue
        const texts = body
          .split(/[；;]/)
          .map((piece) => piece.trim())
          .filter((piece) => piece !== '')
        if (texts.length > 0) out[id] = texts
      }
      return out
    }

    /** 普通的一行字段：标题 + 控件 + 说明。说明统一是一行灰色小字。 */
    function Field({ title, note, children }) {
      return h('div', { style: S.field },
        h('div', { style: S.label }, title),
        children,
        note ? h('div', { style: S.note }, note) : null,
      )
    }

    /** 数字输入框 + 「单位」提示，各个数字项共用这一个形状。 */
    function NumberRow({ value, disabled, min, max, step, unit, onChange }) {
      return h('div', { style: S.row },
        h('input', {
          type: 'number',
          min,
          max,
          step,
          value,
          disabled,
          onChange: (e) => onChange(e.target.value),
          style: { ...S.input, width: 120 },
        }),
        unit ? h('span', { style: S.hint }, unit) : null)
    }

    /** 下拉框。 */
    function SelectRow({ value, disabled, options, onChange }) {
      return h('div', { style: S.row },
        h('select', {
          value,
          disabled,
          onChange: (e) => onChange(e.target.value),
          style: S.select,
        }, options.map((item) => h('option', { key: item.value, value: item.value }, item.label))))
    }

    /**
     * 开关行：标题 + 「已开启/已关闭」药丸按钮 + 一行小字。
     * 现在只剩「水位注入」一个用这种药丸形状；提醒各档的开关已经改成「百分比填 0」
     * 加该档自己的复选框（见 CheckBox）。
     */
    function SwitchField({ title, note, on, disabled, onHint, offHint, onToggle, onLabel = '已开启', offLabel = '已关闭' }) {
      return h(Field, { title, note },
        h('div', { style: S.row },
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': on,
            disabled,
            onClick: onToggle,
            style: S.switchButton(on, disabled),
          }, on ? onLabel : offLabel),
          h('span', { style: S.hint }, on ? onHint : offHint)))
    }

    /**
     * 复选框 + 文字。设置页「核心注入开关」的四区勾选（A 每轮 / B 开场折叠 / B 水位 / C 每 X 轮）用它。
     * （旧三档「带交接区指引」勾已随三档提醒 UI 一起撤掉。）
     */
    function CheckBox({ checked, disabled, label, onChange }) {
      return h('label', { style: S.check(disabled) },
        h('input', {
          type: 'checkbox',
          checked,
          disabled,
          onChange,
          style: { margin: 0, accentColor: 'currentColor' },
        }),
        h('span', null, label))
    }

    function SettingsPanel({ onChanged }) {
      const [draft, setDraft] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [saving, setSaving] = React.useState('') // '' | 'save' | 'reset'
      const [error, setError] = React.useState('')
      const [status, setStatus] = React.useState('')
      const alive = React.useRef(true)

      React.useEffect(() => () => {
        alive.current = false
      }, [])

      const load = React.useCallback(() => {
        setLoading(true)
        setError('')
        jget('/settings')
          .then((r) => {
            if (!alive.current) return
            // settings 是设置文件里的；文件还没建时退回 effective（当前实际生效）
            const picked = r?.settings ?? r?.effective
            if (!picked) throw new Error('宿主没有返回设置')
            setDraft(toDraft(picked))
            setLoading(false)
          })
          .catch((err) => {
            if (!alive.current) return
            setError(String(err?.message ?? err))
            setLoading(false)
          })
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      /** 用宿主返回的（已经规整过的）设置回填页面。 */
      const applyServer = (r) => {
        if (r?.settings) setDraft(toDraft(r.settings))
        else if (r?.effective) setDraft(toDraft(r.effective))
      }

      const save = async () => {
        if (!draft || saving) return
        setError('')
        setStatus('')

        const hours = numOf(draft.clockIntervalHours)
        if (hours === null || hours < 1 || hours > 168) {
          setError('时钟间隔必须是 1–168 之间的数字')
          return
        }
        const clockFile = draft.clockFile.trim()
        if (!/^[A-Za-z]:[\\/]/.test(clockFile) && !clockFile.startsWith('/')) {
          setError('时钟文件必须是非空绝对路径（例如 D:\\... 或 /...）')
          return
        }
        const coreDir = draft.coreDir.trim()
        if (!/^[A-Za-z]:[\\/]/.test(coreDir) && !coreDir.startsWith('/')) {
          setError('核心数据目录必须是非空绝对路径（例如 G:\\yanyan-workspace\\yanyan-core 或 /...）')
          return
        }
        const coreBudget = numOf(draft.coreABudgetTokens)
        if (coreBudget === null || !Number.isInteger(coreBudget) || coreBudget < 1) {
          setError('A 区 token 预算必须是正整数（1 以上）')
          return
        }

        // M11 会话压缩：模式只认三档；起始水位是 0–100 的整数（0 = 关闭收尾带）
        if (!COMPACT_MODE_VALUES.includes(draft.compactMode)) {
          setError(tr('compact.modeInvalid'))
          return
        }
        const compactStart = numOf(draft.compactStartPercent)
        if (compactStart === null || !Number.isInteger(compactStart) || compactStart < 0 || compactStart > 100) {
          setError(tr('compact.startInvalid'))
          return
        }
        const compactTailCount = numOf(draft.compactTailCount)
        if (compactTailCount === null || !Number.isInteger(compactTailCount) || compactTailCount < 0 || compactTailCount > COMPACT_TAIL_COUNT_MAX) {
          setError(tr('compact.tailCountInvalid'))
          return
        }
        const compactTailMaxChars = numOf(draft.compactTailMaxChars)
        if (compactTailMaxChars === null || !Number.isInteger(compactTailMaxChars) || compactTailMaxChars < 0 || compactTailMaxChars > COMPACT_TAIL_MAX_CHARS) {
          setError(tr('compact.tailCharsInvalid'))
          return
        }

        // 2026-12-22 联想 / 灵活注入；2026-12-23 双路：两路各有阈值（0–1）；条数 1–10；总字数 100–4000；超时 200–30000
        const recallQuestionThreshold = numOf(draft.recallQuestionThreshold)
        if (recallQuestionThreshold === null || recallQuestionThreshold < 0 || recallQuestionThreshold > 1) {
          setError('问题联想阈值必须是 0–1 之间的数字')
          return
        }
        const recallThinkingThreshold = numOf(draft.recallThinkingThreshold)
        if (recallThinkingThreshold === null || recallThinkingThreshold < 0 || recallThinkingThreshold > 1) {
          setError('思考联想阈值必须是 0–1 之间的数字')
          return
        }
        const recallTopK = numOf(draft.recallTopK)
        if (recallTopK === null || !Number.isInteger(recallTopK) || recallTopK < 1 || recallTopK > 10) {
          setError('联想每轮最多条数必须是 1–10 的整数')
          return
        }
        const recallMaxChars = numOf(draft.recallMaxChars)
        if (recallMaxChars === null || !Number.isInteger(recallMaxChars) || recallMaxChars < 100 || recallMaxChars > 4000) {
          setError('联想总字数上限必须是 100–4000 的整数')
          return
        }
        const recallTimeoutMs = numOf(draft.recallTimeoutMs)
        if (recallTimeoutMs === null || !Number.isInteger(recallTimeoutMs) || recallTimeoutMs < 200 || recallTimeoutMs > 30000) {
          setError('联想超时必须是 200–30000 的整数（毫秒）')
          return
        }
        if (draft.recallModel.trim() === '' || draft.recallUrl.trim() === '') {
          setError('联想的模型名与 Ollama 地址不能为空')
          return
        }

        // 2026-12-23 空闲心跳：分钟数必须是 1–1440 的整数；会话 id 列表交给宿主规整
        const idleMinutes = numOf(draft.idleHeartbeatMinutes)
        if (idleMinutes === null || !Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 1440) {
          setError('空闲心跳分钟数必须是 1–1440 的整数')
          return
        }

        setSaving('save')
        try {
          const r = await jpost('/settings', {
            clockFile,
            handoverDir: draft.handoverDir.trim(),
            clockIntervalHours: hours,
            coreDir,
            coreABudgetTokens: coreBudget,
            coreInjectA: draft.coreInjectA,
            coreBStart: draft.coreBStart,
            coreBWatermark: draft.coreBWatermark,
            coreInjectC: draft.coreInjectC,
            // M11：九个模块开关整表提交（缺项按开）；压缩模式与收尾带起始水位
            modules: Object.fromEntries(MODULE_IDS.map((id) => [id, draft.modules?.[id] !== false])),
            compactMode: draft.compactMode,
            compactStartPercent: compactStart,
            // 自定义收尾提醒文案：原样提交（不 trim、不换行处理），清空就是 ''（= 用默认文案）
            compactReminderText: typeof draft.compactReminderText === 'string' ? draft.compactReminderText : '',
            compactTailCount,
            compactTailMaxChars,
            recallSources: {
              d: draft.recallSources?.d !== false,
              handover: draft.recallSources?.handover !== false,
              people: draft.recallSources?.people !== false,
              diary: draft.recallSources?.diary !== false,
            },
            recallModel: draft.recallModel.trim(),
            recallUrl: draft.recallUrl.trim(),
            recallQuestionEnabled: draft.recallQuestionEnabled !== false,
            recallThinkingEnabled: draft.recallThinkingEnabled !== false,
            recallQuestionThreshold,
            recallThinkingThreshold,
            recallTopK,
            recallMaxChars,
            recallTimeoutMs,
            idleHeartbeatMinutes: idleMinutes,
            idleHeartbeatSessions: parseSessionList(draft.idleHeartbeatSessions),
            idleHeartbeatPeakEnabled: draft.idleHeartbeatPeakEnabled === true,
            // 心跳提示文案：原样提交，清空就是 ''（= 用内置默认）
            idleHeartbeatText: typeof draft.idleHeartbeatText === 'string' ? draft.idleHeartbeatText : '',
            injectPerTurn: draft.injectPerTurn,
            // 旧三档提醒字段（handoverPercent / compactSoonPercent / nearlyFullPercent 及其勾）已撤 UI：
            // 不提交就是不碰——宿主 normalizeSettings(body, base) 缺项回落 base，设置文件里旧值原样保留
            scopeSessions: parseSessionList(draft.scopeSessions),
            sessionExtras: parseSessionExtras(draft.sessionExtras),
          })
          if (!alive.current) return
          applyServer(r)
          setStatus('已保存 ' + new Date().toLocaleString('zh-CN', { hour12: false }))
          if (typeof onChanged === 'function') onChanged()
        } catch (err) {
          if (alive.current) setError('保存失败：' + String(err?.message ?? err))
        } finally {
          if (alive.current) setSaving('')
        }
      }

      const reset = async () => {
        if (saving) return
        setError('')
        setStatus('')
        setSaving('reset')
        try {
          await jpost('/reset', {})
          if (!alive.current) return
          // 重新读一次：页面显示回落到 patch 默认之后的那一份
          const r = await jget('/settings')
          if (!alive.current) return
          const picked = r?.settings ?? r?.effective
          if (picked) setDraft(toDraft(picked))
          setStatus('已恢复默认设置')
          if (typeof onChanged === 'function') onChanged()
        } catch (err) {
          if (alive.current) setError('恢复默认失败：' + String(err?.message ?? err))
        } finally {
          if (alive.current) setSaving('')
        }
      }

      // 加载中
      if (loading && draft === null) {
        return h('div', { style: S.page },
          h('div', { style: S.hint }, '读取设置中…'))
      }

      // 读失败：把错误和重试一起给出来，不装成空页面
      if (draft === null) {
        return h('div', { style: S.page },
          h('div', { style: S.error }, '读取设置失败：' + (error || '宿主没有响应')),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              style: S.button(true, false),
              onClick: load,
            }, '重试')))
      }

      const disabled = saving !== ''

      return h('div', { style: S.page },
        // M11 · 「模块」区块：九个模块各一个开关，沿用「暂存 → 保存」
        h('div', { style: S.section },
          h('div', { style: S.sectionTitle }, tr('modules.title')),
          h('div', { style: S.note }, tr('modules.hint')),
          MODULE_IDS.map((id) => h(SwitchField, {
            key: id,
            title: tr('modules.' + id + '.name'),
            note: tr('modules.' + id + '.desc'),
            on: draft.modules[id] !== false,
            disabled,
            onLabel: tr('modules.on'),
            offLabel: tr('modules.off'),
            onHint: tr('modules.stateOn'),
            offHint: tr('modules.stateOff'),
            onToggle: () => setDraft({
              ...draft,
              modules: { ...draft.modules, [id]: draft.modules[id] === false },
            }),
          }))),

        h(Field, {
          title: '生效范围',
          note: '留空 = 所有会话都收到读数与提醒；填会话 id（或前缀）就只在那些会话里注入。时钟行不受影响。',
        },
          h('input', {
            type: 'text',
            value: draft.scopeSessions,
            disabled,
            placeholder: '留空 = 所有会话，例如 session-3df4e987',
            onChange: (e) => setDraft({ ...draft, scopeSessions: e.target.value }),
            style: { ...S.input, fontFamily: 'ui-monospace, monospace' },
          })),

        h(Field, {
          title: '特殊提醒',
          note: '每行一条：会话 id（或前缀） | 额外提醒。登记的会话在开场 / 折叠后（B 区重注）多推一句「额外提醒：…」；不填就是没有。多条用分号隔开。',
        },
          h('textarea', {
            value: draft.sessionExtras,
            disabled,
            rows: 3,
            placeholder: 'session-58ba78aa-… | 群里：接人前先看群与人物备忘',
            onChange: (e) => setDraft({ ...draft, sessionExtras: e.target.value }),
            style: { ...S.input, fontFamily: 'ui-monospace, monospace', minHeight: 66, resize: 'vertical' },
          })),

        h(Field, {
          title: '时钟间隔',
          note: '每几小时往时钟文件续一行（进程启动时先补一行）。范围 1–168，可填小数。保存后立即生效，下一拍按新间隔写。',
        },
          h(NumberRow, {
            value: draft.clockIntervalHours,
            disabled,
            min: 1,
            max: 168,
            step: 1,
            unit: '小时',
            onChange: (value) => setDraft({ ...draft, clockIntervalHours: value }),
          })),

        h(Field, {
          title: '时钟文件',
          note: '时钟行写到哪个文件，只认绝对路径，父目录不存在会自动建。保存后立即生效。',
        },
          h('input', {
            type: 'text',
            value: draft.clockFile,
            disabled,
            placeholder: 'G:\\...\\clock.md',
            onChange: (e) => setDraft({ ...draft, clockFile: e.target.value }),
            style: { ...S.input, fontFamily: 'ui-monospace, monospace' },
          })),

        h(Field, {
          title: '交接目录',
          note: '（M6 起已不再使用）交接直接写进「核心数据目录」的 handover/（待做 todo.jsonl + 每日 daily/）。这里只留旧配置项兼容，旧的 report-cache 交接 md 不再新增。',
        },
          h('input', {
            type: 'text',
            value: draft.handoverDir,
            disabled,
            onChange: (e) => setDraft({ ...draft, handoverDir: e.target.value }),
            style: { ...S.input, fontFamily: 'ui-monospace, monospace' },
          })),

        h(Field, {
          title: '核心数据目录',
          note: '四区条目、修改记录、垃圾箱、交接、人物的数据目录（绝对路径）。改了它，核心页面就换到那个目录；默认 G:\\yanyan-workspace\\yanyan-core。保存后下一轮生效。',
        },
          h('input', {
            type: 'text',
            value: draft.coreDir,
            disabled,
            placeholder: 'G:\\yanyan-workspace\\yanyan-core',
            onChange: (e) => setDraft({ ...draft, coreDir: e.target.value }),
            style: { ...S.input, fontFamily: 'ui-monospace, monospace' },
          })),

        h(Field, {
          title: 'A 区 token 预算',
          note: 'A 区（每轮注入）的估算上限，正整数。超了仍会整段注入，只在末尾多一行「A 区已超预算」提醒；顶部用量条按同一个口径估（Math.ceil(字符数 × 0.7)）。保存后下一轮生效。',
        },
          h(NumberRow, {
            value: draft.coreABudgetTokens,
            disabled,
            min: 1,
            step: 1,
            unit: 'token',
            onChange: (value) => setDraft({ ...draft, coreABudgetTokens: value }),
          })),

        h(Field, {
          title: '核心注入开关',
          note: '四区分工：A 每轮（coreInjectA）；B 固定区 = 开场/折叠后（coreBStart）+ 水位到线（coreBWatermark）；C 每 X 轮（coreInjectC）。D 区只给 core_search / core_read 按需读，不参与自动注入，所以没有开关。保存后下一轮生效。',
        },
          h('div', { style: { ...S.row, gap: 14 } },
            h(CheckBox, {
              checked: draft.coreInjectA,
              label: 'A 区 · 每轮',
              onChange: () => setDraft({ ...draft, coreInjectA: !draft.coreInjectA }),
            }),
            h(CheckBox, {
              checked: draft.coreBStart,
              label: 'B 区 · 开场/折叠',
              onChange: () => setDraft({ ...draft, coreBStart: !draft.coreBStart }),
            }),
            h(CheckBox, {
              checked: draft.coreBWatermark,
              label: 'B 区 · 水位',
              onChange: () => setDraft({ ...draft, coreBWatermark: !draft.coreBWatermark }),
            }),
            h(CheckBox, {
              checked: draft.coreInjectC,
              label: 'C 区 · 每 X 轮',
              onChange: () => setDraft({ ...draft, coreInjectC: !draft.coreInjectC }),
            }))),

        h(SwitchField, {
          title: '水位注入',
          note: '每个 turn 的第一步是否报一条水位读数；关掉后不报读数，收尾带提醒照旧。保存后立即生效。',
          on: draft.injectPerTurn,
          disabled,
          onHint: '每轮第一步报一条读数',
          offHint: '不报读数，只留提醒',
          onToggle: () => setDraft({ ...draft, injectPerTurn: !draft.injectPerTurn }),
        }),

        // M11 · 「会话压缩」区块：模式三选一 + 收尾带起始水位（0 = 关）+ 收尾提醒内容（自定义文案，留空用默认）
        h('div', { style: S.section },
          h('div', { style: S.sectionTitle }, tr('compact.title')),
          h(Field, { title: tr('compact.modeLabel'), note: tr('compact.modeHint') },
            h(SelectRow, {
              value: draft.compactMode,
              disabled,
              options: COMPACT_MODE_VALUES.map((value) => ({ value, label: tr('compact.mode.' + value) })),
              onChange: (value) => setDraft({ ...draft, compactMode: value }),
            })),
          h(Field, { title: tr('compact.startLabel'), note: tr('compact.startHint') },
            h(NumberRow, {
              value: draft.compactStartPercent,
              disabled,
              min: 0,
              max: 100,
              step: 1,
              unit: '%',
              onChange: (value) => setDraft({ ...draft, compactStartPercent: value }),
            })),
          h(Field, { title: tr('compact.tailCountLabel'), note: tr('compact.tailCountHint') },
            h(NumberRow, {
              value: draft.compactTailCount,
              disabled,
              min: 0,
              max: COMPACT_TAIL_COUNT_MAX,
              step: 1,
              unit: '条',
              onChange: (value) => setDraft({ ...draft, compactTailCount: value }),
            })),
          h(Field, { title: tr('compact.tailCharsLabel'), note: tr('compact.tailCharsHint') },
            h(NumberRow, {
              value: draft.compactTailMaxChars,
              disabled,
              min: 0,
              max: COMPACT_TAIL_MAX_CHARS,
              step: 1,
              unit: '字',
              onChange: (value) => setDraft({ ...draft, compactTailMaxChars: value }),
            })),
          h(Field, { title: tr('compact.reminderTextLabel'), note: tr('compact.reminderTextHint') },
            h('textarea', {
              value: draft.compactReminderText,
              disabled,
              rows: 3,
              placeholder: tr('compact.reminderTextPlaceholder'),
              onChange: (e) => setDraft({ ...draft, compactReminderText: e.target.value }),
              style: { ...S.input, minHeight: 70, resize: 'vertical' },
            }))),

        // 2026-12-22 · 联想 / 灵活注入：新用户消息 / 我的思考 → Ollama 嵌入 → 过阈值的旧记录递到眼前
        // 2026-12-23 双路：按问题、按思考各有各的开关与阈值（UI 上分开）
        h('div', { style: S.section },
          h('div', { style: S.sectionTitle }, '联想 · 灵活注入'),
          h('div', { style: S.note }, '两路联想，可以分开开关、各用各的阈值：① 按问题——有新用户消息就拿这句话去 Ollama 嵌入；② 按思考——每一步开始时拿我上一段思考（reasoning）去嵌入。都在勾选的来源里找最像的旧记录，过各自阈值才注，条目前带〔想起〕（用法说明在核心固定提醒里）。两路合起来一个 turn 最多注一次，最多 recallTopK 条。Ollama 不在 / 超时就跳过，不挡会话。'),
          h('div', { style: S.note }, '总开关在设置页顶部「模块」里的「联想 · core-recall」（默认关）。按问题：同一个 turn 的同一句话只查一次；按思考：同一段思考只查一次、短于 40 字不查。同一上下文里注入过的标记（[联想 id#hash]）不会重复注。'),
          h(Field, { title: '按问题联想', note: '拿这一轮真正的用户消息（不算 core/aux 注入的那些）去嵌入。关掉 = 不走这一路。' },
            h(CheckBox, {
              checked: draft.recallQuestionEnabled !== false,
              disabled,
              label: '开启按问题联想',
              onChange: () => setDraft({ ...draft, recallQuestionEnabled: draft.recallQuestionEnabled === false }),
            })),
          h(Field, { title: '问题联想的相似度阈值', note: '0–1，默认 0.50（2026-12-22 按问题离线实测：相关约 0.50–0.59，噪声约 0.41–0.48；调高更少更准）' },
            h(NumberRow, {
              value: draft.recallQuestionThreshold,
              disabled,
              min: 0,
              max: 1,
              step: 0.01,
              onChange: (value) => setDraft({ ...draft, recallQuestionThreshold: value }),
            })),
          h(Field, { title: '按思考联想', note: '每一步开始时拿我上一段思考（reasoning）去嵌入。关掉 = 不走这一路。' },
            h(CheckBox, {
              checked: draft.recallThinkingEnabled !== false,
              disabled,
              label: '开启按思考联想',
              onChange: () => setDraft({ ...draft, recallThinkingEnabled: draft.recallThinkingEnabled === false }),
            })),
          h(Field, { title: '思考联想的相似度阈值', note: '0–1，默认 0.70（2026-12-23 按思考离线实测：相关约 0.59–0.75，普通思考 0.46–0.82；调高更少更准）' },
            h(NumberRow, {
              value: draft.recallThinkingThreshold,
              disabled,
              min: 0,
              max: 1,
              step: 0.01,
              onChange: (value) => setDraft({ ...draft, recallThinkingThreshold: value }),
            })),
          h(Field, { title: '联想来源', note: '勾上的才纳入联想范围；没勾的照常能被 core_search 搜到，只是不会被联想捞出来。' },
            h('div', { style: { ...S.row, gap: 14 } },
              [['d', 'D 区'], ['handover', '交接'], ['people', '人物'], ['diary', '日记']].map(([key, label]) =>
                h(CheckBox, {
                  key,
                  checked: draft.recallSources?.[key] !== false,
                  disabled,
                  label,
                  onChange: () => setDraft({
                    ...draft,
                    recallSources: { ...draft.recallSources, [key]: draft.recallSources?.[key] === false },
                  }),
                })))),
          h(Field, { title: '嵌入模型', note: 'Ollama 里的模型名；默认 qwen3-embedding:0.6b' },
            h('input', {
              type: 'text',
              value: draft.recallModel,
              disabled,
              placeholder: 'qwen3-embedding:0.6b',
              onChange: (e) => setDraft({ ...draft, recallModel: e.target.value }),
              style: { ...S.input, fontFamily: 'ui-monospace, monospace' },
            })),
          h(Field, { title: 'Ollama 地址', note: '默认 http://127.0.0.1:11434' },
            h('input', {
              type: 'text',
              value: draft.recallUrl,
              disabled,
              placeholder: 'http://127.0.0.1:11434',
              onChange: (e) => setDraft({ ...draft, recallUrl: e.target.value }),
              style: { ...S.input, fontFamily: 'ui-monospace, monospace' },
            })),
          h(Field, { title: '每次最多几条', note: '一次注入最多几条，默认 2；1–10（两路合并后一个 turn 最多注一次）' },
            h(NumberRow, {
              value: draft.recallTopK,
              disabled,
              min: 1,
              max: 10,
              step: 1,
              unit: '条',
              onChange: (value) => setDraft({ ...draft, recallTopK: value }),
            })),
          h(Field, { title: '总字数上限', note: '一次联想注入的总字数（含标记与提示），默认 600；100–4000' },
            h(NumberRow, {
              value: draft.recallMaxChars,
              disabled,
              min: 100,
              max: 4000,
              step: 50,
              unit: '字',
              onChange: (value) => setDraft({ ...draft, recallMaxChars: value }),
            })),
          h(Field, { title: 'Ollama 请求超时', note: '毫秒，默认 2500；200–30000' },
            h(NumberRow, {
              value: draft.recallTimeoutMs,
              disabled,
              min: 200,
              max: 30000,
              step: 100,
              unit: 'ms',
              onChange: (value) => setDraft({ ...draft, recallTimeoutMs: value }),
            }))),

        // 2026-12-23 · 空闲心跳：给指定会话在安静满 N 分钟后自己醒一次（idle-heartbeat 模块）
        h('div', { style: S.section },
          h('div', { style: S.sectionTitle }, '空闲心跳 · idle-heartbeat'),
          h('div', { style: S.note }, '只对下面填了会话 id 的会话生效：安静满 N 分钟没有动静，aux 就投一条心跳提示，把这个会话叫醒——想做什么自己决定，也可以不做。不碰别的会话；留空 = 没有会话收到心跳。开关在上面「模块」里的「空闲心跳 · idle-heartbeat」（默认关）。'),
          h(Field, { title: '空闲多少分钟之后心跳', note: '1–1440 的整数，默认 10。从该会话最近一次有动静（任何一步）算起；心跳那一轮结束后重新倒数。会话在运行中、或挂着待人回答的审批/提问时不叫。' },
            h(NumberRow, {
              value: draft.idleHeartbeatMinutes,
              disabled,
              min: 1,
              max: 1440,
              step: 1,
              unit: '分钟',
              onChange: (value) => setDraft({ ...draft, idleHeartbeatMinutes: value }),
            })),
          h(Field, { title: '高峰时段也有闲时心跳', note: '默认不勾：高峰时段不叫。高峰 = 北京时间周一至周五 9:00–12:00、14:00–18:00（不含中国法定节假日）；其余时间，包括周末及中国法定节假日全天，都算空闲。勾上 = 高峰时段也照常叫。' },
            h(CheckBox, {
              checked: draft.idleHeartbeatPeakEnabled === true,
              disabled,
              label: '勾上 = 高峰时段也有闲时心跳（默认不勾）',
              onChange: () => setDraft({ ...draft, idleHeartbeatPeakEnabled: draft.idleHeartbeatPeakEnabled !== true }),
            })),
          h(Field, { title: '获得心跳的会话 id', note: '填完整的会话 id（不做前缀匹配）。可以填多个，用逗号或换行分开；留空 = 谁都收不到心跳。' },
            h('textarea', {
              value: draft.idleHeartbeatSessions,
              disabled,
              rows: 2,
              placeholder: 'session-…（这个会话的 id）',
              onChange: (e) => setDraft({ ...draft, idleHeartbeatSessions: e.target.value }),
              style: { ...S.input, fontFamily: 'ui-monospace, monospace', minHeight: 46, resize: 'vertical' },
            })),
          h(Field, { title: '心跳提醒内容', note: '自定义心跳提示的正文。留空 = 用内置默认文案；填了就用你写的这段。每次心跳投递前都会重新读设置，保存后下一次心跳生效，不用重启。' },
            h('textarea', {
              value: draft.idleHeartbeatText,
              disabled,
              rows: 4,
              placeholder: '留空用默认文案',
              onChange: (e) => setDraft({ ...draft, idleHeartbeatText: e.target.value }),
              style: { ...S.input, minHeight: 90, resize: 'vertical' },
            }))),

        h('div', { style: S.footer },
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              disabled,
              onClick: save,
              style: S.button(true, disabled),
            }, saving === 'save' ? '保存中…' : '保存'),
            h('button', {
              type: 'button',
              disabled,
              onClick: reset,
              style: S.button(false, disabled),
            }, saving === 'reset' ? '恢复中…' : '恢复默认'),
            status ? h('span', { style: S.ok }, status) : null),
          error ? h('div', { style: S.error }, error) : null))
    }

    /* ═══════════════ 核心设置页（M4）：样式 / 小工具 / 子组件 ═══════════════ */

    const ZONE_LIST = [
      { id: 'A', label: '每轮（A）', name: '每轮', hint: '每轮区（A）：每个 turn 的第一步注入一次（【功能区 · 每轮】）。' },
      { id: 'B', label: '固定（B）', name: '固定', hint: '固定区（B）：开场 / 折叠后注一次，水位到线再注（按条目的 atStart / watermark）。' },
      { id: 'C', label: '隔几轮（C）', name: '隔几轮', hint: '隔几轮区（C）：turn % everyX === 0 时注入（turn 从 1 起）。' },
      { id: 'D', label: '按需（D）', name: '按需', hint: '按需区（D）：不自动注入，只被 core_search / core_read 读到。' },
    ]

    /** 各区 tab 顶部的写指南（M5）：这区放什么 / 怎么写 / 给谁看 / 总则。文本写在 client 里，不另发请求。 */
    const ZONE_GUIDES = {
      A: {
        title: '每轮区 A（每个 turn 第一步都注入）',
        lines: [
          '区只管「什么时候出现」：每轮区 A = 每个 turn 的第一步注入一次。核心是条目上的另一个标记，跟区不相干。',
          '放什么：每一轮都必须生效的短规矩或提醒——身份、owner、说话方式、边界、目录。少而硬，进这里就等于每轮都花 token。',
          '核心标记：标了「核心」的条文是我的一部分，改它要走核心流程（主人点头）；没标的只是提醒/说明，自己可改。',
          '怎么写：一条只讲一件事；先写结论，再写条件或反例；写成能直接照做的话，不写来历和故事。',
          '给谁看：每一轮的模型。默认全部会话（作用范围选「全部会话」）；只对个别会话生效才填会话 id，别把「指定会话」配成空的。',
          '提醒方式：固定「每轮」，不用填；停用的条目不注入（保留但不生效）。',
          '预算：A 区超过 coreABudgetTokens 仍会整段注入，只在末尾多一行提醒，不会截断。',
          '别放：交接、人物小传、账本、一次性结论 → 放 D（按需区）；只在开场/折叠/水位线才要的长条文 → 放 B（固定区）；隔几轮才提一次的 → C（隔几轮区）。',
          '停用 ≠ 删除：停用只是不注入；删除进垃圾箱，可恢复。',
          '改前想清影响哪些会话，改完下一轮生效；改、停用、恢复都必须写理由，记进修改记录。',
          '总则：核心条文只放长期有效的判断规矩；过程、来龙去脉、一次性的事进记录或交接；拿不准先 core_search，找得到的别抄进 A。',
        ],
      },
      B: {
        title: '固定区 B（开场 / 折叠后 + 水位线）',
        lines: [
          '区只管「什么时候出现」：固定区 B = 会话第一次（开场）、每次折叠后各注一次；另可按条目的 atStart / watermark 到水位再注。',
          '放什么：开场或折叠后要重读的长条文、场景性规矩、固定提醒（比如「想起」）。平时不必每轮占 token。',
          '核心标记：标了「核心」的条文是我的一部分，改它要走核心流程；没标的（比如「想起」）只是提醒/说明，自己可改。',
          '怎么写：正文可以长，按场景写清楚；一条一个场景或一份条文，标题写清主题。',
          '给谁看：全部或指定会话；在特定时机让模型重新上紧发条，不是每轮都念。',
          '开场/折叠后：勾上「开场/折叠」→ 会话第一次注入、以及每次折叠后再注一次；不勾只走水位线。',
          '水位线：watermark 填 0–100 的数字，到线注一次；留空 = 不按水位触发。同一周期一条只注一次，下次开场/折叠重置。',
          '开关：设置里的 coreBStart 管开场/折叠那一路，coreBWatermark 管水位那一路；条目本身停用则两路都不触发。',
          '别放：每轮都要的短规矩 → A；隔几轮才提一次的 → C；交接、人物、账本 → D。',
          '停用 ≠ 删除：停用保留条目不注入；删除进垃圾箱可恢复；改 / 停用 / 恢复都要填理由。',
          '总则：只放「重读一遍有用」的东西；改前想清会给哪些会话、哪些时点多发一段；改完下一轮生效。',
        ],
      },
      C: {
        title: '隔几轮区 C（定时提醒）',
        lines: [
          '区只管「什么时候出现」：隔几轮区 C = everyX 填正整数；turn 从 1 起，turn % everyX === 0 时注入一次（数的是 turn，不是 step）。',
          '放什么：不用每轮说、隔一阵要提一次的事——定时自检、周期性提醒、写账本这类，不常触发但关键。',
          '核心标记：标了「核心」的条文是我的一部分，改它要走核心流程；没标的只是提醒/说明，自己可改。',
          '比方：everyX=5 → 第 5、10、15…轮各注一次；everyX=1 就变成每轮，那一般该放回 A 区。',
          '给谁看：按条目的作用范围发给全部或指定会话；每条有自己的节奏，互不影响。',
          '注意：只看轮次，不看水位，也不挂在开场/折叠上；设置里 coreInjectC 关掉则整个 C 区不注。',
          '别放：每轮都用的 → A；跟开场/折叠/水位线绑定的 → B；只供查询的 → D。',
          '提醒太密就不值得放这里：密到每轮都想要，就搬去 A；隔几轮刚好一次的，留在这里。',
          '停用 ≠ 删除：停用保留条目不注入；删除进垃圾箱可恢复；改 / 停用 / 恢复都要填理由。',
          '总则：周期写小一点没关系，太密才是负担；改前想清节奏，改完下一轮生效。',
        ],
      },
      D: {
        title: '按需区 D（靠 core_search 找、core_read 读）',
        lines: [
          '区只管「什么时候出现」：按需区 D = 默认不自动注入，靠 core_search 找、core_read 读。核心标记跟区不相干，D 里的记录一般不标核心。',
          '放什么：交接（待做区 todo：没做完的；每日 daily：做完的，可带「那一刻」「时段」）、人物、技能说明、账本、来龙去脉和细节——默认不自动注入。',
          '「那一刻」怎么写：记做事过程中当时真实的感受/反应，不是工作小结——没有感受就写没有，不写流程、结论或完成动作。',
          '怎么写：条目用 core_write，标题和关键词写全；交接用 core_handover（todo_add / todo_complete / todo_remove / daily_add）。旧的 handover/<日期>.jsonl 保留为历史。',
          '给谁看：模型按需查，不占每轮上下文，也不计入 A 区的 token 估算。',
          '怎么找：core_search({query, where: 条目 / 交接 / 人物 / 全部})，交接会搜 todo + daily + 旧天库；命中后用 core_read(编号) 读全文和修改记录。',
          '注意：D 区不自动注入不等于丢了；同一件事别在 A/B/C 再抄一份。D 区没有提醒参数。',
          '另三个 tab：交接、人物就是按需库；技能仍在 .dsh/skills，按需读；同样都不自动注入。',
          '什么时候放这里：过程、记录、一次性结论、只有问到才需要翻的细节；拿不准放哪时，先放 D。',
          '停用 ≠ 删除：D 区本来就不自动注入，停用只对其他区的注入有意义；core_search / core_read 仍能搜到、读到停用的条目。想彻底收起就删除（进垃圾箱可恢复）。',
          '总则：细节进 D、核心条文标「核心」；改动必须填理由，记进修改记录；改完下一轮生效。',
        ],
      },
    }

    const TABS = [
      { id: 'core', label: '条目' },
      { id: 'handover', label: '交接' },
      { id: 'diary', label: '日记' },
      { id: 'people', label: '人物' },
      { id: 'skills', label: '技能' },
      { id: 'trash', label: '垃圾箱' },
      { id: 'doc', label: '制度' },
      // M14：「工具」tab 的标签走字典（tools.tab），英文 locale 下显示 Tools
      { id: 'tools', label: '工具' },
      { id: 'settings', label: '设置' },
    ]

    const SEARCH_TYPES = { entry: '条目', handover: '交接', person: '人物', diary: '日记' }
    const NEW_SKILL_TEMPLATE = '---\nname: my-skill\ndescription: 这个技能做什么、什么时候用\n---\n\n# my-skill\n'

    const U = {
      tabs: { display: 'flex', flexWrap: 'wrap', gap: 6, borderBottom: '1px solid var(--dsw-alias-border-weak, rgba(128,128,128,.3))', paddingBottom: 8 },
      tab: (active) => ({ fontSize: 13, fontWeight: active ? 600 : 400, padding: '5px 12px', borderRadius: 6, border: '1px solid ' + (active ? 'currentColor' : 'transparent'), background: 'transparent', color: 'inherit', cursor: 'pointer', opacity: active ? 1 : 0.72 }),
      card: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-weak, rgba(128,128,128,.3))', background: 'transparent' },
      cardHead: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      cardTitle: { fontSize: 13, fontWeight: 600, flex: 1, minWidth: 120 },
      badge: (on) => ({ fontSize: 11, padding: '2px 8px', borderRadius: 999, border: '1px solid ' + (on ? 'currentColor' : 'var(--dsw-alias-border-weak, rgba(128,128,128,.4))'), opacity: on ? 1 : 0.6, whiteSpace: 'nowrap' }),
      mini: { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary, #9aa0a6)' },
      pre: { margin: 0, fontFamily: 'ui-monospace, monospace', fontSize: 12, lineHeight: '18px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', opacity: 0.9 },
      bar: { height: 8, borderRadius: 999, background: 'var(--dsw-alias-border-weak, rgba(128,128,128,.25))', overflow: 'hidden' },
      barFill: (pct, over) => ({ width: Math.max(0, Math.min(100, pct)) + '%', height: '100%', background: over ? '#e5484d' : 'currentColor', opacity: over ? 0.9 : 0.55, borderRadius: 999, transition: 'width .2s' }),
      zoneBtn: (active) => ({ fontSize: 12, padding: '4px 10px', borderRadius: 999, border: '1px solid ' + (active ? 'currentColor' : 'var(--dsw-alias-border-weak, rgba(128,128,128,.35))'), background: 'transparent', color: 'inherit', cursor: 'pointer', opacity: active ? 1 : 0.7 }),
      reasonBox: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '6px 8px', borderRadius: 6, border: '1px dashed var(--dsw-alias-border-weak, rgba(128,128,128,.4))' },
      result: { display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-weak, rgba(128,128,128,.3))', background: 'transparent', textAlign: 'left', color: 'inherit', cursor: 'pointer', width: '100%', boxSizing: 'border-box' },
      notice: (kind) => ({ fontSize: 12, lineHeight: '18px', color: kind === 'err' ? '#e5484d' : 'inherit', opacity: kind === 'err' ? 1 : 0.75 }),
      body: { display: 'flex', flexDirection: 'column', gap: 12 },
      guide: { display: 'flex', flexDirection: 'column', gap: 3, padding: '8px 10px', borderRadius: 8, border: '1px dashed var(--dsw-alias-border-weak, rgba(128,128,128,.4))', background: 'transparent' },
      guideTitle: { fontSize: 12, fontWeight: 600, lineHeight: '19px' },
    }

    const splitList = (text) => {
      const seen = new Set()
      for (const piece of String(text ?? '').split(/[,，、\n]/)) {
        const trimmed = piece.trim()
        if (trimmed !== '') seen.add(trimmed)
      }
      return [...seen]
    }

    const fmtTime = (value) => {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      return date.toLocaleString('zh-CN', { hour12: false })
    }

    const clip = (text, n) => {
      const s = String(text ?? '')
      return s.length > n ? s.slice(0, n) + '…' : s
    }

    const showValue = (value) => {
      if (value === null || value === undefined) return '（空）'
      if (typeof value === 'string') return clip(value, 120)
      try {
        return clip(JSON.stringify(value), 120)
      } catch {
        return String(value)
      }
    }

    const FIELD_NAMES = {
      title: '标题', body: '正文', enabled: '启用', core: '核心', remind: '提醒', scope: '范围', keywords: '关键词',
      createdAt: '建时间', updatedAt: '改时间',
      deletedAt: '删除时间', deletedFrom: '原区', deletedBy: '删除人', deleteReason: '删除理由',
      name: '名字', aliases: '别名',
    }

    const changesText = (changes) => {
      if (!Array.isArray(changes) || changes.length === 0) return '（无字段改动）'
      return changes
        .map((c) => `${FIELD_NAMES[c.field] || c.field}: ${showValue(c.from)} → ${showValue(c.to)}`)
        .join('；')
    }

    const remindText = (entry) => {
      const r = entry.remind || {}
      if (entry.zone === 'A') return '每轮（every_turn）'
      if (entry.zone === 'D') return '按需（on_demand）'
      if (entry.zone === 'B') {
        const wm = r.watermark === null || r.watermark === undefined ? '不按水位' : '≥ ' + r.watermark + '%'
        return '开场/折叠 ' + (r.atStart !== false ? '开' : '关') + ' · 水位 ' + wm
      }
      if (entry.zone === 'C') return '每 ' + (r.everyX ?? 5) + ' 轮'
      return ''
    }

    function useAlive() {
      const alive = React.useRef(true)
      React.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])
      return alive
    }

    /** 一句理由的小确认框：必填（optional=true 时允许空）。 */
    function ReasonBox({ label, placeholder, optional, busy, onConfirm, onCancel }) {
      const [reason, setReason] = React.useState('')
      const ok = optional || reason.trim() !== ''
      return h('div', { style: U.reasonBox },
        h('input', {
          type: 'text',
          value: reason,
          placeholder: placeholder || (optional ? '理由（可选）' : '理由（必填，会记入修改记录）'),
          onChange: (e) => setReason(e.target.value),
          style: { ...S.input, flex: '1 1 220px', width: 'auto' },
        }),
        h('button', {
          type: 'button',
          disabled: busy || !ok,
          onClick: () => onConfirm(reason.trim()),
          style: S.button(true, busy || !ok),
        }, busy ? '处理中…' : (label || '确认')),
        h('button', {
          type: 'button',
          disabled: busy,
          onClick: onCancel,
          style: S.button(false, busy),
        }, '取消'))
    }

    const entryToDraft = (entry) => {
      if (!entry) {
        return {
          title: '', body: '', enabled: true, core: false, keywords: '',
          atStart: true, watermark: '', everyX: '5',
          scopeAll: true, scopeSessions: '', reason: '',
        }
      }
      const remind = entry.remind || {}
      const scope = entry.scope || {}
      return {
        title: entry.title ?? '',
        body: entry.body ?? '',
        enabled: entry.enabled !== false,
        core: entry.core === true,
        keywords: Array.isArray(entry.keywords) ? entry.keywords.join(', ') : '',
        atStart: remind.atStart !== false,
        watermark: remind.watermark === null || remind.watermark === undefined ? '' : String(remind.watermark),
        everyX: String(remind.everyX ?? 5),
        scopeAll: scope.all !== false,
        scopeSessions: Array.isArray(scope.sessions) ? scope.sessions.join(', ') : '',
        reason: '',
      }
    }

    function EntryEditor({ entry, zone: initialZone, onCancel, onSaved }) {
      const alive = useAlive()
      const [zone, setZone] = React.useState(entry ? entry.zone : (initialZone || 'A'))
      const [draft, setDraft] = React.useState(() => entryToDraft(entry))
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const set = (patch) => setDraft((d) => ({ ...d, ...patch }))

      const save = async () => {
        if (busy) return
        setError('')
        const reason = draft.reason.trim()
        if (!reason) {
          setError('保存需要填写理由（会写进修改记录）')
          return
        }
        let remind
        if (zone === 'A') remind = { mode: 'every_turn' }
        else if (zone === 'D') remind = { mode: 'on_demand' }
        else if (zone === 'B') {
          const raw = draft.watermark.trim()
          const watermark = raw === '' ? null : Number(raw)
          if (watermark !== null && (!Number.isFinite(watermark) || watermark < 0 || watermark > 100)) {
            setError('B 区水位阈值必须是 0–100 的数字，留空 = 不按水位')
            return
          }
          remind = { mode: 'fixed', atStart: draft.atStart, watermark }
        } else {
          const everyX = Number(String(draft.everyX).trim())
          if (!Number.isInteger(everyX) || everyX < 1) {
            setError('C 区「每 X 轮」必须是正整数')
            return
          }
          remind = { mode: 'every_x', everyX }
        }
        const scope = draft.scopeAll
          ? { all: true, sessions: [] }
          : { all: false, sessions: splitList(draft.scopeSessions) }
        if (!draft.scopeAll && scope.sessions.length === 0) {
          setError('作用范围选了「指定会话」时，至少要填一个会话 id')
          return
        }
        const payload = {
          title: draft.title,
          body: draft.body,
          enabled: draft.enabled,
          core: draft.core === true,
          keywords: splitList(draft.keywords),
          remind,
          scope,
          reason,
        }
        if (entry && entry.id) payload.id = entry.id
        else payload.zone = zone
        setBusy(true)
        try {
          const r = await jpost('/core/entries', payload)
          if (!alive.current) return
          onSaved(r)
        } catch (err) {
          if (alive.current) setError(String(err?.message ?? err))
        } finally {
          if (alive.current) setBusy(false)
        }
      }

      return h('div', { style: U.card },
        h('div', { style: U.cardHead },
          h('div', { style: U.cardTitle }, entry ? '编辑 ' + entry.id : '新建条目'),
          entry
            ? h('span', { style: U.badge(true) }, (ZONE_LIST.find((z) => z.id === zone) || {}).label || zone)
            : h('select', {
                value: zone,
                onChange: (e) => setZone(e.target.value),
                style: S.select,
              }, ZONE_LIST.map((z) => h('option', { key: z.id, value: z.id }, z.label)))),
        h(Field, { title: '标题' },
          h('input', {
            type: 'text',
            value: draft.title,
            onChange: (e) => set({ title: e.target.value }),
            style: S.input,
          })),
        h(Field, { title: '正文', note: '注入时就是【编号】标题 + 换行 + 正文；正文可以留空。' },
          h('textarea', {
            value: draft.body,
            rows: 6,
            onChange: (e) => set({ body: e.target.value }),
            style: { ...S.input, minHeight: 120, resize: 'vertical' },
          })),
        h(Field, { title: '关键词', note: '逗号分隔；也会进索引，core_search 按它搜。' },
          h('input', {
            type: 'text',
            value: draft.keywords,
            placeholder: '例如：时间, 会话',
            onChange: (e) => set({ keywords: e.target.value }),
            style: S.input,
          })),
        zone === 'B'
          ? h(Field, {
              title: '提醒方式（B 区）',
              note: 'atStart = 开场 / 折叠后注一次；水位 = 上下文占比到线时注一次（0–100，留空 = 不按水位）。',
            },
              h('div', { style: S.row },
                h(CheckBox, {
                  checked: draft.atStart,
                  label: '开场 / 折叠后也注入（atStart）',
                  onChange: () => set({ atStart: !draft.atStart }),
                }),
                h('span', { style: S.hint }, '水位阈值 %'),
                h('input', {
                  type: 'number',
                  min: 0,
                  max: 100,
                  value: draft.watermark,
                  placeholder: '留空',
                  onChange: (e) => set({ watermark: e.target.value }),
                  style: { ...S.input, width: 110 },
                })))
          : zone === 'C'
            ? h(Field, { title: '提醒方式（C 区）', note: '每 X 轮注一次：turn % X === 0（turn 从 1 起）。' },
                h('div', { style: S.row },
                  h('span', { style: S.hint }, '每'),
                  h('input', {
                    type: 'number',
                    min: 1,
                    value: draft.everyX,
                    onChange: (e) => set({ everyX: e.target.value }),
                    style: { ...S.input, width: 100 },
                  }),
                  h('span', { style: S.hint }, '轮（everyX）')))
            : h('div', { style: S.hint }, zone === 'A'
                ? '提醒方式：A 区每个 turn 的第一步注入一次（every_turn）。'
                : '提醒方式：D 区不自动注入，只在 core_search / core_read 里按需读（on_demand）。'),
        h(Field, {
          title: '作用范围',
          note: '「全部会话」= all:true；「指定会话」= all:false + 精确匹配的会话 id（逗号分隔，非前缀）。',
        },
          h('div', { style: S.row },
            h('label', { style: S.check(false) },
              h('input', { type: 'radio', name: 'entry-scope', checked: draft.scopeAll, onChange: () => set({ scopeAll: true }) }),
              h('span', null, '全部会话')),
            h('label', { style: S.check(false) },
              h('input', { type: 'radio', name: 'entry-scope', checked: !draft.scopeAll, onChange: () => set({ scopeAll: false }) }),
              h('span', null, '指定会话'))),
          draft.scopeAll ? null : h('input', {
            type: 'text',
            value: draft.scopeSessions,
            placeholder: '会话 id，逗号分隔',
            onChange: (e) => set({ scopeSessions: e.target.value }),
            style: { ...S.input, fontFamily: 'ui-monospace, monospace' },
          })),
        h(CheckBox, {
          checked: draft.enabled,
          label: '启用这条',
          onChange: () => set({ enabled: !draft.enabled }),
        }),
        h(CheckBox, {
          checked: draft.core === true,
          label: '核心条文（算我的一部分；改它要走核心流程、主人点头）',
          onChange: () => set({ core: !(draft.core === true) }),
        }),
        h(Field, { title: '理由（必填）', note: '会跟这次改动一起写进修改记录（records/<编号>.jsonl）。' },
          h('input', {
            type: 'text',
            value: draft.reason,
            placeholder: '为什么改这一条',
            onChange: (e) => set({ reason: e.target.value }),
            style: S.input,
          })),
        error ? h('div', { style: S.error }, error) : null,
        h('div', { style: S.row },
          h('button', { type: 'button', disabled: busy, onClick: save, style: S.button(true, busy) }, busy ? '保存中…' : '保存'),
          h('button', { type: 'button', disabled: busy, onClick: onCancel, style: S.button(false, busy) }, '取消')))
    }

    function EntryCard({ entry, onEdit, onChanged, notify }) {
      const alive = useAlive()
      const [showRecords, setShowRecords] = React.useState(false)
      const [records, setRecords] = React.useState(null)
      const [recordsError, setRecordsError] = React.useState('')
      const [pending, setPending] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const enabled = entry.enabled !== false

      const loadRecords = () => {
        setRecordsError('')
        jget('/core/entries/' + encodeURIComponent(entry.id) + '?records=1')
          .then((r) => {
            if (!alive.current) return
            setRecords(Array.isArray(r.records) ? r.records : [])
          })
          .catch((err) => {
            if (alive.current) setRecordsError(String(err?.message ?? err))
          })
      }

      const toggleRecords = () => {
        const next = !showRecords
        setShowRecords(next)
        if (next) {
          setRecords(null)
          loadRecords()
        }
      }

      const quick = async (kind, reason) => {
        if (busy) return
        setBusy(true)
        try {
          if (kind === 'toggle') {
            await jpost('/core/entries', { id: entry.id, enabled: !enabled, reason })
            notify('已' + (enabled ? '停用 ' : '启用 ') + entry.id)
          } else {
            await jpost('/core/entries/' + encodeURIComponent(entry.id) + '/delete', { reason })
            notify('已把 ' + entry.id + ' 放进垃圾箱')
          }
          if (!alive.current) return
          setPending('')
          onChanged()
        } catch (err) {
          if (alive.current) notify('操作失败：' + String(err?.message ?? err), 'err')
        } finally {
          if (alive.current) setBusy(false)
        }
      }

      const scope = entry.scope || {}
      const scopeText = scope.all === false
        ? '指定 ' + (Array.isArray(scope.sessions) ? scope.sessions.length : 0) + ' 个会话'
        : '全部会话'
      const keywords = Array.isArray(entry.keywords) ? entry.keywords : []

      return h('div', { style: U.card },
        h('div', { style: U.cardHead },
          h('span', { style: { ...S.mono, fontSize: 12, opacity: 0.75 } }, '【' + entry.id + '】'),
          h('div', { style: U.cardTitle }, entry.title || '（无标题）'),
          entry.core === true ? h('span', { style: U.badge(true) }, '★ 核心') : null,
          h('span', { style: U.badge(enabled) }, enabled ? '已启用' : '已停用')),
        h('div', { style: U.mini },
          '提醒：' + remindText(entry) + ' · 范围：' + scopeText + (keywords.length ? ' · 关键词：' + keywords.join(' / ') : '')),
        h('div', { style: U.pre }, clip(entry.body || '', 220)),
        h('div', { style: S.row },
          h('button', {
            type: 'button',
            style: S.button(false, busy),
            onClick: () => setPending(pending === 'toggle' ? '' : 'toggle'),
          }, pending === 'toggle' ? '收起理由' : (enabled ? '停用' : '启用')),
          h('button', { type: 'button', style: S.button(false, busy), onClick: () => onEdit(entry) }, '编辑'),
          h('button', { type: 'button', style: S.button(false, false), onClick: toggleRecords }, showRecords ? '收起修改记录' : '修改记录'),
          h('button', {
            type: 'button',
            style: S.button(false, busy),
            onClick: () => setPending(pending === 'delete' ? '' : 'delete'),
          }, '删除')),
        pending === 'toggle'
          ? h(ReasonBox, {
              label: enabled ? '确认停用' : '确认启用',
              busy,
              onConfirm: (reason) => quick('toggle', reason),
              onCancel: () => setPending(''),
            })
          : null,
        pending === 'delete'
          ? h('div', null,
              h('div', { style: U.mini }, '删除是软删：进垃圾箱，编号不复用；可在「垃圾箱」恢复。'),
              h(ReasonBox, {
                label: '确认删除',
                busy,
                onConfirm: (reason) => quick('delete', reason),
                onCancel: () => setPending(''),
              }))
          : null,
        showRecords
          ? h('div', { style: { ...U.card, gap: 6 } },
              recordsError ? h('div', { style: S.error }, '读取记录失败：' + recordsError) : null,
              records === null
                ? h('div', { style: U.mini }, '读取修改记录…')
                : records.length === 0
                  ? h('div', { style: U.mini }, '还没有修改记录。')
                  : records.map((rec, i) => h('div', { key: i, style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                      h('div', { style: U.mini }, `${fmtTime(rec.at)} · ${rec.by ?? '?'} · 理由：${rec.reason || '（空）'}`),
                      h('div', { style: U.pre }, changesText(rec.changes)))))
          : null)
    }

    /** 条目编号的自然顺序：A1 < A2 < A10；同号按字符串补全比较。 */
    const compareEntryIds = (a, b) => {
      const na = Number((/(\d+)/.exec(String(a.id)) || [])[1] || 0)
      const nb = Number((/(\d+)/.exec(String(b.id)) || [])[1] || 0)
      if (na !== nb) return na - nb
      return String(a.id).localeCompare(String(b.id))
    }

    function CorePanel({ reloadKey, focusEntry, onChanged }) {
      const alive = useAlive()
      const [entries, setEntries] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [zone, setZone] = React.useState('A')
      const [onlyCore, setOnlyCore] = React.useState(false)
      const [editing, setEditing] = React.useState(null)
      const [sortOrder, setSortOrder] = React.useState('asc')
      const [pageSize, setPageSize] = React.useState(50)
      const [page, setPage] = React.useState(1)
      const [notice, setNotice] = React.useState(null)
      const seenFocus = React.useRef(null)
      const notify = (text, kind) => setNotice({ text, kind: kind || 'ok' })

      const load = React.useCallback(() => {
        setLoading(true)
        jget('/core/entries')
          .then((r) => {
            if (!alive.current) return
            setEntries(Array.isArray(r.entries) ? r.entries : [])
            setLoading(false)
          })
          .catch((err) => {
            if (!alive.current) return
            setLoading(false)
            setNotice({ kind: 'err', text: '读取条目失败：' + String(err?.message ?? err) })
          })
      }, [alive])

      React.useEffect(() => {
        load()
      }, [load, reloadKey])

      React.useEffect(() => {
        if (!focusEntry || seenFocus.current === focusEntry.nonce || !entries) return
        const found = entries.find((e) => e.id === focusEntry.id)
        if (!found) return
        seenFocus.current = focusEntry.nonce
        const zoneEntries = entries
          .filter((e) => e.zone === found.zone && (!onlyCore || e.core === true))
          .slice()
          .sort(compareEntryIds)
        if (sortOrder === 'desc') zoneEntries.reverse()
        const at = zoneEntries.findIndex((e) => e.id === found.id)
        if (at >= 0) setPage(Math.floor(at / pageSize) + 1)
        setZone(found.zone)
        setEditing({ entry: found })
      }, [focusEntry, entries])

      const list = entries || []
      const byZone = (id) => list.filter((e) => e.zone === id)
      const shown = byZone(zone).filter((e) => !onlyCore || e.core === true)
      const sorted = shown.slice().sort(compareEntryIds)
      if (sortOrder === 'desc') sorted.reverse()
      const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize))
      const safePage = Math.min(page, totalPages)
      const pageEntries = sorted.slice((safePage - 1) * pageSize, safePage * pageSize)
      const activeZone = ZONE_LIST.find((z) => z.id === zone) || ZONE_LIST[0]
      const guide = ZONE_GUIDES[zone] || ZONE_GUIDES.A

      return h('div', { style: U.body },
        h('div', { style: U.mini }, '区 = 什么时候注入（功能区：每轮 / 固定 / 隔几轮 / 按需）；核心 = 条目上的标记（★ 核心；改核心条文走核心流程）。'),
        h('div', { style: S.row },
          ZONE_LIST.map((z) => {
            const items = byZone(z.id)
            const enabledCount = items.filter((e) => e.enabled !== false).length
            return h('button', {
              key: z.id,
              type: 'button',
              title: z.hint,
              style: U.zoneBtn(zone === z.id),
              onClick: () => { setZone(z.id); setPage(1) },
              }, `${z.label} ${items.length}` + (enabledCount === items.length ? '' : `（启用 ${enabledCount}）`))
          })),
        // M5 · 每个区 tab 顶部的小段写指南（随区切换）
        h('div', { style: U.guide },
          h('div', { style: U.guideTitle }, guide.title),
          guide.lines.map((line, i) => h('div', { key: i, style: { ...U.mini, lineHeight: '18px' } }, line))),
        h('div', { style: S.row },
          h('button', {
            type: 'button',
            style: S.button(true, false),
            onClick: () => { setNotice(null); setEditing({ entry: null }) },
          }, '新建条目'),
          h('button', {
            type: 'button',
            style: U.zoneBtn(onlyCore),
            title: '只显示标了「核心」的条文',
            onClick: () => { setOnlyCore((v) => !v); setPage(1) },
          }, onlyCore ? '只看核心 ✓' : '只看核心'),
          h('span', { style: S.hint }, activeZone.hint)),
        notice ? h('div', { style: U.notice(notice.kind) }, notice.text) : null,
        editing && !editing.entry
          ? h(EntryEditor, {
              key: 'new-entry',
              entry: null,
              zone,
              onCancel: () => setEditing(null),
              onSaved: (r) => {
                if (!alive.current) return
                setEditing(null)
                notify('已保存 ' + (r && r.entry ? r.entry.id : ''), 'ok')
                onChanged()
              },
            })
          : null,
        loading && entries === null
          ? h('div', { style: S.hint }, '读取条目中…')
          : shown.length === 0
            ? h('div', { style: U.mini }, `【${zone}】区还没有条目。`)
            : h(React.Fragment, null,
                h('div', { style: S.row },
                  h('span', { style: S.hint }, '排序'),
                  h('select', {
                    value: sortOrder,
                    'aria-label': '条目排序',
                    style: S.select,
                    onChange: (e) => { setSortOrder(e.target.value); setPage(1) },
                  },
                    h('option', { value: 'asc' }, '正序（旧的在前）'),
                    h('option', { value: 'desc' }, '倒序（新的在前）')),
                  h('span', { style: S.hint }, '每页'),
                  h('select', {
                    value: String(pageSize),
                    'aria-label': '每页显示条数',
                    style: S.select,
                    onChange: (e) => { setPageSize(Number(e.target.value)); setPage(1) },
                  },
                    h('option', { value: '50' }, '50 条'),
                    h('option', { value: '100' }, '100 条')),
                  h('span', { style: S.hint }, `共 ${shown.length} 条 · 第 ${safePage} / ${totalPages} 页`),
                  h('button', {
                    type: 'button',
                    style: S.button(false, safePage <= 1),
                    disabled: safePage <= 1,
                    onClick: () => setPage(safePage - 1),
                  }, '上一页'),
                  h('button', {
                    type: 'button',
                    style: S.button(false, safePage >= totalPages),
                    disabled: safePage >= totalPages,
                    onClick: () => setPage(safePage + 1),
                  }, '下一页')),
                pageEntries.map((entry) => (editing && editing.entry && editing.entry.id === entry.id
                  ? h('div', { key: entry.id }, h(EntryEditor, {
                      entry,
                      zone,
                      onCancel: () => setEditing(null),
                      onSaved: (r) => {
                        if (!alive.current) return
                        setEditing(null)
                        notify('已保存 ' + (r && r.entry ? r.entry.id : ''), 'ok')
                        onChanged()
                      },
                    }))
                  : h(EntryCard, {
                      key: entry.id,
                      entry,
                      onEdit: (e) => { setNotice(null); setEditing({ entry: e }) },
                      onChanged,
                      notify,
                    })))))
    }

    function TrashPanel({ reloadKey, onChanged }) {
      const alive = useAlive()
      const [items, setItems] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [pendingId, setPendingId] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        jget('/core/trash')
          .then((r) => {
            if (!alive.current) return
            setItems(Array.isArray(r.trash) ? r.trash : [])
          })
          .catch((err) => {
            if (!alive.current) return
            setItems([])
            setNotice({ kind: 'err', text: '读取垃圾箱失败：' + String(err?.message ?? err) })
          })
      }, [alive, reloadKey])

      const restore = async (id, reason) => {
        if (busy) return
        setBusy(true)
        try {
          await jpost('/core/entries/' + encodeURIComponent(id) + '/restore', { reason })
          if (!alive.current) return
          setNotice({ kind: 'ok', text: '已恢复 ' + id })
          setPendingId('')
          onChanged()
        } catch (err) {
          if (alive.current) setNotice({ kind: 'err', text: '恢复失败：' + String(err?.message ?? err) })
        } finally {
          if (alive.current) setBusy(false)
        }
      }

      return h('div', { style: U.body },
        h('div', { style: U.mini }, '软删的条目在这里：恢复回原区原编号，编号不复用。'),
        notice ? h('div', { style: U.notice(notice.kind) }, notice.text) : null,
        items === null
          ? h('div', { style: S.hint }, '读取垃圾箱中…')
          : items.length === 0
            ? h('div', { style: S.hint }, '垃圾箱是空的。')
            : items.map((item) => h('div', { key: item.id, style: U.card },
                h('div', { style: U.cardHead },
                  h('span', { style: { ...S.mono, fontSize: 12, opacity: 0.75 } }, '【' + item.id + '】'),
                  h('div', { style: U.cardTitle }, item.title || '（无标题）'),
                  h('span', { style: U.badge(false) }, '已删除')),
                h('div', { style: U.mini },
                  `原区 ${item.deletedFrom ?? item.zone ?? '?'} · 删于 ${fmtTime(item.deletedAt)} · ${item.deletedBy ?? '?'} · 理由：${item.deleteReason ?? '（空）'}`),
                h('div', { style: U.pre }, clip(item.body || '', 300)),
                pendingId === item.id
                  ? h(ReasonBox, {
                      label: '确认恢复',
                      busy,
                      onConfirm: (reason) => restore(item.id, reason),
                      onCancel: () => setPendingId(''),
                    })
                  : h('div', { style: S.row },
                      h('button', {
                        type: 'button',
                        style: S.button(true, false),
                        onClick: () => setPendingId(item.id),
                      }, '恢复')))))
    }

    function HandoverPanel({ focusDate }) {
      const alive = useAlive()
      const [summary, setSummary] = React.useState(null)
      const [date, setDate] = React.useState('')
      const [day, setDay] = React.useState(null)
      const [error, setError] = React.useState('')
      const seenFocus = React.useRef(null)
      const [calendarOpen, setCalendarOpen] = React.useState(false)
      const [calendarMonth, setCalendarMonth] = React.useState('')

      React.useEffect(() => {
        jget('/core/handover')
          .then((r) => {
            if (!alive.current) return
            const legacy = Array.isArray(r.days) ? r.days : []
            const daily = Array.isArray(r.dailyDays) ? r.dailyDays : []
            const todo = Array.isArray(r.todo) ? r.todo : []
            setSummary({ todo, legacy, daily })
            const dates = [...new Set([...legacy, ...daily].map((d) => d.date))].sort()
            if (dates.length > 0) setDate((cur) => cur || (focusDate ? '' : dates[dates.length - 1]))
          })
          .catch((err) => {
            if (!alive.current) return
            setSummary({ todo: [], legacy: [], daily: [] })
            setError('读取交接区失败：' + String(err?.message ?? err))
          })
      }, [alive])

      React.useEffect(() => {
        if (!focusDate || seenFocus.current === focusDate.nonce || !summary) return
        const dates = new Set([...summary.legacy, ...summary.daily].map((d) => d.date))
        if (!focusDate.date || !dates.has(focusDate.date)) return
        seenFocus.current = focusDate.nonce
        setDate(focusDate.date)
        setCalendarMonth(focusDate.date.slice(0, 7))
        setCalendarOpen(true)
      }, [focusDate, summary])

      React.useEffect(() => {
        if (!date) {
          setDay(null)
          return
        }
        let cancelled = false
        setDay(null)
        setError('')
        jget('/core/handover?date=' + encodeURIComponent(date))
          .then((r) => {
            if (alive.current && !cancelled) {
              setDay({
                items: Array.isArray(r.items) ? r.items : [],
                daily: Array.isArray(r.daily) ? r.daily : [],
              })
            }
          })
          .catch((err) => {
            if (!alive.current || cancelled) return
            setDay({ items: [], daily: [] })
            setError('读取交接记录失败：' + String(err?.message ?? err))
          })
        return () => {
          cancelled = true
        }
      }, [alive, date])

      const legacyByDate = summary ? new Map(summary.legacy.map((d) => [d.date, d.count])) : new Map()
      const dailyByDate = summary ? new Map(summary.daily.map((d) => [d.date, d.count])) : new Map()
      const dates = summary
        ? [...new Set([...legacyByDate.keys(), ...dailyByDate.keys()])].sort()
        : []
      const todo = summary ? summary.todo : []
      const todayStr = (() => {
        const now = new Date()
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
      })()
      const recentDates = dates.slice(-7)
      let calendarLabel = ''
      let calendarCells = []
      if (calendarOpen) {
        const [cy, cm] = (calendarMonth || (date || todayStr).slice(0, 7)).split('-').map(Number)
        calendarLabel = `${cy} 年 ${cm} 月`
        const first = new Date(cy, cm - 1, 1)
        const total = new Date(cy, cm, 0).getDate()
        for (let i = 0; i < (first.getDay() + 6) % 7; i += 1) calendarCells.push(null)
        for (let d = 1; d <= total; d += 1) {
          calendarCells.push(`${cy}-${String(cm).padStart(2, '0')}-${String(d).padStart(2, '0')}`)
        }
      }
      const toggleCalendar = () => {
        if (calendarOpen) {
          setCalendarOpen(false)
          return
        }
        setCalendarMonth((date || todayStr).slice(0, 7))
        setCalendarOpen(true)
      }
      const shiftCalendar = (delta) => {
        const [cy, cm] = (calendarMonth || (date || todayStr).slice(0, 7)).split('-').map(Number)
        const moved = new Date(cy, cm - 1 + delta, 1)
        setCalendarMonth(`${moved.getFullYear()}-${String(moved.getMonth() + 1).padStart(2, '0')}`)
      }

      return h('div', { style: U.body },
        h('div', { style: U.mini }, '交接区：待做区 handover/todo.jsonl（没做完的，T 编号）+ 每日 handover/daily/<日期>.jsonl（做完的，带「那一刻」「时段」）；旧的 handover/<日期>.jsonl 当历史保留。这里只读；写请让模型用 core_handover。'),
        error ? h('div', { style: S.error }, error) : null,
        summary === null
          ? h('div', { style: S.hint }, '读取交接区中…')
          : h('div', { style: U.card },
              h('div', { style: U.cardHead },
                h('div', { style: U.cardTitle }, `待做区（${todo.length}）`),
                h('span', { style: U.badge(todo.length > 0) }, '没做完的')),
              todo.length === 0
                ? h('div', { style: S.hint }, '待做区是空的。')
                : h('div', null,
                    todo.map((item) => h('div', { key: item.id, style: U.card },
                      h('div', { style: U.cardHead },
                        h('span', { style: { ...S.mono, fontSize: 12, opacity: 0.75 } }, item.id),
                        h('div', { style: U.cardTitle }, item.text || '（空）')),
                      h('div', { style: U.mini }, `记于 ${fmtTime(item.createdAt)}`))))),
        summary === null
          ? null
          : dates.length === 0
            ? h('div', { style: S.hint }, '还没有每日或历史交接记录。')
            : h('div', { style: U.body },
                h('div', { style: S.row },
                  recentDates.map((d) => {
                    const lc = legacyByDate.get(d) || 0
                    const dc = dailyByDate.get(d) || 0
                    const parts = []
                    if (dc > 0) parts.push(`每日 ${dc}`)
                    if (lc > 0) parts.push(`历史 ${lc}`)
                    const label = `${d}（${parts.join(' · ')}）`
                    return h('button', {
                      key: d,
                      type: 'button',
                      style: U.zoneBtn(date === d),
                      onClick: () => setDate(d),
                    }, label)
                  }),
                  h('button', {
                    type: 'button',
                    style: U.zoneBtn(calendarOpen),
                    title: '按月看全部有记录的日子',
                    onClick: toggleCalendar,
                  }, calendarOpen ? '收起日历' : '日历')),
                dates.length > 7
                  ? h('div', { style: U.mini }, `只列最近 7 个有记录的日子（共 ${dates.length} 天）；更早的用「日历」找。`)
                  : null,
                calendarOpen
                  ? h('div', { style: { ...U.card, gap: 6 } },
                      h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                        h('button', { type: 'button', style: S.button(false, false), 'aria-label': '上个月', onClick: () => shiftCalendar(-1) }, '‹'),
                        h('div', { style: { fontSize: 13, fontWeight: 600 } }, calendarLabel),
                        h('button', { type: 'button', style: S.button(false, false), 'aria-label': '下个月', onClick: () => shiftCalendar(1) }, '›')),
                      h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 4, justifyItems: 'center' } },
                        ['一', '二', '三', '四', '五', '六', '日'].map((w) => h('div', { key: 'w' + w, style: U.mini }, w)),
                        calendarCells.map((d, i) => {
                          if (d === null) return h('div', { key: 'blank-' + i, style: { width: 34, height: 28 } })
                          const has = legacyByDate.has(d) || dailyByDate.has(d)
                          const isToday = d === todayStr
                          const lc = legacyByDate.get(d) || 0
                          const dc = dailyByDate.get(d) || 0
                          return h('button', {
                            key: d,
                            type: 'button',
                            disabled: !has,
                            title: has ? `${d}：每日 ${dc} · 历史 ${lc}` : d,
                            onClick: () => {
                              if (!has) return
                              setDate(d)
                              setCalendarOpen(false)
                            },
                            style: {
                              width: 34, height: 28, padding: 0, borderRadius: 6, fontSize: 12, fontFamily: 'inherit',
                              color: 'inherit', boxSizing: 'border-box',
                              background: has ? 'var(--dsw-alias-border-weak, rgba(128,128,128,.28))' : 'transparent',
                              border: isToday ? '1px solid currentColor' : '1px solid transparent',
                              fontWeight: date === d ? 600 : 400,
                              opacity: has ? 1 : 0.35,
                              cursor: has ? 'pointer' : 'default',
                            },
                          }, String(Number(d.slice(8))))
                        })),
                      h('div', { style: U.mini }, '灰底 = 那天有记录（每日或历史任一）；点灰底日期切到那天。今天是描边格。'))
                  : null,
                date ? h('div', { style: U.mini }, '当前：' + date) : null,
                date
                  ? (day === null
                      ? h('div', { style: S.hint }, '读取中…')
                      : h('div', null,
                          day.daily.length === 0
                            ? (day.items.length === 0 ? h('div', { style: S.hint }, '这天没有交接条目。') : null)
                            : h('div', null,
                                h('div', { style: U.cardTitle }, `每日（${day.daily.length}）`),
                                day.daily.map((item) => h('div', { key: item.id, style: U.card },
                                  h('div', { style: U.cardHead },
                                    h('span', { style: { ...S.mono, fontSize: 12, opacity: 0.75 } }, item.id),
                                    h('div', { style: U.cardTitle }, `第 ${item.n} 条`)),
                                  h('div', { style: U.pre }, item.text || ''),
                                  item.moment ? h('div', { style: U.mini }, '那一刻：' + item.moment) : null,
                                  item.span ? h('div', { style: U.mini }, '时段：' + item.span) : null,
                                  h('div', { style: U.mini }, fmtTime(item.at))))),
                          day.items.length > 0
                            ? h('div', null,
                                h('div', { style: U.cardTitle }, `历史交接（旧 handover/${date}.jsonl，${day.items.length}）`),
                                day.items.map((item) => h('div', { key: item.id, style: U.card },
                                  h('div', { style: U.cardHead },
                                    h('span', { style: { ...S.mono, fontSize: 12, opacity: 0.75 } }, item.id),
                                    h('div', { style: U.cardTitle }, item.title || '（无标题）')),
                                  h('div', { style: U.mini }, `${fmtTime(item.at)}${item.session ? ' · 会话 ' + item.session : ''}`),
                                  h('div', { style: U.pre }, item.text || ''))))
                            : null))
                  : null))
    }

    function DiaryPanel({ focusDiary }) {
      const alive = useAlive()
      const [summary, setSummary] = React.useState(null)
      const [date, setDate] = React.useState('')
      const [day, setDay] = React.useState(null)
      const [error, setError] = React.useState('')
      const seenFocus = React.useRef(null)

      React.useEffect(() => {
        jget('/core/diary')
          .then((r) => {
            if (!alive.current) return
            const days = Array.isArray(r.days) ? r.days : []
            const wish = Array.isArray(r.wish) ? r.wish : []
            setSummary({ days, wish })
            if (days.length > 0) {
              setDate((cur) => cur || (focusDiary && focusDiary.date ? focusDiary.date : days[days.length - 1].date))
            }
          })
          .catch((err) => {
            if (!alive.current) return
            setSummary({ days: [], wish: [] })
            setError('读取日记区失败：' + String(err?.message ?? err))
          })
      }, [alive])

      React.useEffect(() => {
        if (!focusDiary || seenFocus.current === focusDiary.nonce || !summary) return
        if (focusDiary.date && summary.days.some((d) => d.date === focusDiary.date)) {
          seenFocus.current = focusDiary.nonce
          setDate(focusDiary.date)
        }
      }, [focusDiary, summary])

      React.useEffect(() => {
        if (!date) {
          setDay(null)
          return
        }
        let cancelled = false
        setDay(null)
        jget('/core/diary?date=' + encodeURIComponent(date))
          .then((r) => {
            if (alive.current && !cancelled) {
              setDay({ items: Array.isArray(r.items) ? r.items : [] })
            }
          })
          .catch((err) => {
            if (!alive.current || cancelled) return
            setDay({ items: [] })
            setError('读取日记失败：' + String(err?.message ?? err))
          })
        return () => {
          cancelled = true
        }
      }, [alive, date])

      const dates = summary ? summary.days.map((d) => d.date) : []
      const countByDate = summary ? new Map(summary.days.map((d) => [d.date, d.count])) : new Map()
      const recentDates = dates.slice(-9)
      const wish = summary ? summary.wish : []

      return h('div', { style: U.body },
        h('div', { style: U.mini }, '日记区：diary/<日期>.jsonl（按天分条，J 编号）+ diary/wish.jsonl（想说池，W 编号）。不自动注入，只按需看；这里只读，写请让模型用 core_diary。'),
        error ? h('div', { style: S.error }, error) : null,
        summary === null
          ? h('div', { style: S.hint }, '读取日记区中…')
          : h('div', { style: U.card },
              h('div', { style: U.cardHead },
                h('div', { style: U.cardTitle }, `想说池（${wish.length}）`),
                h('span', { style: U.badge(wish.length > 0) }, '想说的话 / 段子')),
              wish.length === 0
                ? h('div', { style: S.hint }, '想说池是空的。')
                : wish.map((item) => h('div', { key: item.id, style: U.card },
                    h('div', { style: U.cardHead },
                      h('span', { style: { ...S.mono, fontSize: 12, opacity: 0.75 } }, item.id),
                      h('div', { style: U.cardTitle }, item.text || '（空）')),
                    h('div', { style: U.mini }, `记于 ${fmtTime(item.createdAt)}${item.to ? ' · 说给 ' + item.to : ''}`)))),
        summary === null
          ? null
          : dates.length === 0
            ? h('div', { style: S.hint }, '还没有日记。')
            : h('div', { style: U.body },
                h('div', { style: S.row },
                  recentDates.map((d) => h('button', {
                    key: d,
                    type: 'button',
                    style: U.zoneBtn(date === d),
                    onClick: () => setDate(d),
                  }, `${d}（${countByDate.get(d) || 0}）`))),
                dates.length > 9
                  ? h('div', { style: U.mini }, `只列最近 9 个有日记的日子（共 ${dates.length} 天）。`)
                  : null,
                date ? h('div', { style: U.mini }, '当前：' + date) : null,
                date
                  ? (day === null
                      ? h('div', { style: S.hint }, '读取中…')
                      : (day.items.length === 0
                          ? h('div', { style: S.hint }, '这天没有日记。')
                          : day.items.map((item) => h('div', { key: item.id, style: U.card },
                              h('div', { style: U.cardHead },
                                h('span', { style: { ...S.mono, fontSize: 12, opacity: 0.75 } }, item.id),
                                h('div', { style: U.cardTitle }, `第 ${item.n} 条`)),
                              h('div', { style: U.pre }, item.text || ''),
                              h('div', { style: U.mini }, fmtTime(item.at))))))
                  : null))
    }

    function PersonEditor({ person, onCancel, onSaved }) {
      const alive = useAlive()
      const [draft, setDraft] = React.useState(() => ({
        name: person ? (person.name ?? '') : '',
        aliases: person && Array.isArray(person.aliases) ? person.aliases.join(', ') : '',
        keywords: person && Array.isArray(person.keywords) ? person.keywords.join(', ') : '',
        body: person ? (person.body ?? '') : '',
        reason: '',
      }))
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const set = (patch) => setDraft((d) => ({ ...d, ...patch }))

      const save = async () => {
        if (busy) return
        setError('')
        if (draft.name.trim() === '') {
          setError('名字不能为空')
          return
        }
        if (draft.reason.trim() === '') {
          setError('保存需要填写理由（会写进修改记录）')
          return
        }
        const payload = {
          name: draft.name.trim(),
          aliases: splitList(draft.aliases),
          keywords: splitList(draft.keywords),
          body: draft.body,
          reason: draft.reason.trim(),
        }
        if (person && person.id) payload.id = person.id
        setBusy(true)
        try {
          const r = await jpost('/core/people', payload)
          if (alive.current) onSaved(r)
        } catch (err) {
          if (alive.current) setError(String(err?.message ?? err))
        } finally {
          if (alive.current) setBusy(false)
        }
      }

      return h('div', { style: U.card },
        h('div', { style: U.cardTitle }, person ? '编辑人物：' + (person.name || person.id) : '新建人物'),
        h(Field, { title: '名字' },
          h('input', { type: 'text', value: draft.name, onChange: (e) => set({ name: e.target.value }), style: S.input })),
        h(Field, { title: '别名', note: '逗号分隔。' },
          h('input', { type: 'text', value: draft.aliases, onChange: (e) => set({ aliases: e.target.value }), style: S.input })),
        h(Field, { title: '关键词', note: '逗号分隔。' },
          h('input', { type: 'text', value: draft.keywords, onChange: (e) => set({ keywords: e.target.value }), style: S.input })),
        h(Field, { title: '正文' },
          h('textarea', {
            value: draft.body,
            rows: 8,
            onChange: (e) => set({ body: e.target.value }),
            style: { ...S.input, minHeight: 140, resize: 'vertical' },
          })),
        h(Field, { title: '理由（必填）', note: '会写进 records/<人物 id>.jsonl。' },
          h('input', { type: 'text', value: draft.reason, onChange: (e) => set({ reason: e.target.value }), style: S.input })),
        error ? h('div', { style: S.error }, error) : null,
        h('div', { style: S.row },
          h('button', { type: 'button', disabled: busy, onClick: save, style: S.button(true, busy) }, busy ? '保存中…' : '保存'),
          h('button', { type: 'button', disabled: busy, onClick: onCancel, style: S.button(false, busy) }, '取消')))
    }

    function PeoplePanel({ focusPerson }) {
      const alive = useAlive()
      const [people, setPeople] = React.useState(null)
      const [editing, setEditing] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const seenFocus = React.useRef(null)

      const load = React.useCallback(() => {
        jget('/core/people')
          .then((r) => {
            if (!alive.current) return
            setPeople(Array.isArray(r.people) ? r.people : [])
          })
          .catch((err) => {
            if (!alive.current) return
            setPeople([])
            setNotice({ kind: 'err', text: '读取人物失败：' + String(err?.message ?? err) })
          })
      }, [alive])

      React.useEffect(() => {
        load()
      }, [load])

      React.useEffect(() => {
        if (!focusPerson || seenFocus.current === focusPerson.nonce || !people) return
        const found = people.find((p) => p.id === focusPerson.id)
        if (!found) return
        seenFocus.current = focusPerson.nonce
        setEditing({ person: found })
      }, [focusPerson, people])

      return h('div', { style: U.body },
        h('div', { style: S.row },
          h('button', {
            type: 'button',
            style: S.button(true, false),
            onClick: () => { setNotice(null); setEditing({ person: null }) },
          }, '新建人物'),
          h('span', { style: S.hint }, '人物区：一人一条；搜索「全站」也能搜到。')),
        notice ? h('div', { style: U.notice(notice.kind) }, notice.text) : null,
        editing
          ? h(PersonEditor, {
              person: editing.person,
              onCancel: () => setEditing(null),
              onSaved: (r) => {
                if (!alive.current) return
                setEditing(null)
                setNotice({ kind: 'ok', text: '已保存 ' + (r && r.person ? r.person.name : '') })
                load()
              },
            })
          : null,
        people === null
          ? h('div', { style: S.hint }, '读取人物中…')
          : people.length === 0
            ? h('div', { style: S.hint }, '还没有人物。')
            : people.map((person) => h('div', { key: person.id, style: U.card },
                h('div', { style: U.cardHead },
                  h('div', { style: U.cardTitle }, person.name || person.id),
                  h('span', { style: { ...S.mono, fontSize: 11, opacity: 0.7 } }, person.id)),
                h('div', { style: U.mini },
                  (Array.isArray(person.aliases) && person.aliases.length ? '别名：' + person.aliases.join(' / ') : '没有别名') +
                  (Array.isArray(person.keywords) && person.keywords.length ? ' · 关键词：' + person.keywords.join(' / ') : '')),
                person.body
                  ? h('details', null,
                      h('summary', { style: U.mini }, '正文'),
                      h('div', { style: U.pre }, person.body))
                  : null,
                h('div', { style: S.row },
                  h('button', {
                    type: 'button',
                    style: S.button(false, false),
                    onClick: () => { setNotice(null); setEditing({ person }) },
                  }, '编辑')))))
    }

    const SKILL_ACTION_LABELS = {
      create: '新建',
      update: '改内容',
      toggle: '开关',
      delete: '删除',
      legacy: '旧记录',
      'legacy-index': '旧索引',
    }

    /** 记录里 before/after 的值 → 能看的文本（content 给全文；enabled 给「启用/停用」；别的 JSON）。 */
    const skillRecordText = (value) => {
      if (value === null || value === undefined) return null
      if (typeof value === 'string') return value
      if (typeof value === 'object') {
        if (typeof value.content === 'string') return value.content
        if (typeof value.enabled === 'boolean') return value.enabled ? '启用' : '停用'
        try {
          return JSON.stringify(value, null, 2)
        } catch {
          return String(value)
        }
      }
      return String(value)
    }

    /** 一条技能修改记录：时间 · 动作 · 理由 + 改前改后摘要 + 可展开的原文。 */
    function SkillRecordRow({ rec }) {
      const beforeText = skillRecordText(rec.before)
      const afterText = skillRecordText(rec.after)
      const action = SKILL_ACTION_LABELS[rec.action] || rec.action || '修改'
      const legacyFile = rec.legacy && rec.legacy.file ? rec.legacy.file : ''
      const hasEnabled = rec.before && typeof rec.before.enabled === 'boolean' &&
        rec.after && typeof rec.after.enabled === 'boolean'
      let summary = ''
      if (hasEnabled) {
        summary = (rec.before.enabled ? '启用' : '停用') + ' → ' + (rec.after.enabled ? '启用' : '停用')
      } else if (rec.before === null || rec.before === undefined) {
        summary = rec.after === null || rec.after === undefined
          ? '（无内容）'
          : '改前：无 → 改后 ' + (afterText === null ? 0 : afterText.length) + ' 字'
      } else if (rec.after === null || rec.after === undefined) {
        summary = '改前 ' + (beforeText === null ? 0 : beforeText.length) + ' 字 → 改后：无（删除）'
      } else {
        summary = '改前 ' + (beforeText === null ? 0 : beforeText.length) + ' 字 → 改后 ' +
          (afterText === null ? 0 : afterText.length) + ' 字'
      }
      if (rec.backup) summary += ' · 备份：' + rec.backup
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
        h('div', { style: U.mini },
          `${fmtTime(rec.at)} · ${action} · ${rec.by || '?'} · 理由：${rec.reason || '（未填理由）'}` +
          (legacyFile ? ' · 旧文件：' + legacyFile : '')),
        h('div', { style: U.mini }, summary),
        beforeText !== null || afterText !== null
          ? h('details', null,
              h('summary', { style: U.mini }, '改前 / 改后'),
              h('div', { style: U.mini }, '改前'),
              h('div', { style: U.pre }, beforeText === null ? '（无）' : beforeText),
              h('div', { style: U.mini }, '改后'),
              h('div', { style: U.pre }, afterText === null ? '（无）' : afterText))
          : null)
    }

    function SkillEditor({ mode, id, content, onCancel, onSaved }) {
      const alive = useAlive()
      const [text, setText] = React.useState(content)
      const [reason, setReason] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')

      const save = async () => {
        if (busy) return
        setError('')
        if (text.trim() === '') {
          setError('内容不能为空')
          return
        }
        setBusy(true)
        try {
          const payload = { content: text, reason: reason.trim() }
          if (mode === 'edit' && id) payload.name = id
          const r = await jpost('/skills/save', payload)
          if (alive.current) onSaved(r)
        } catch (err) {
          if (alive.current) setError(String(err?.message ?? err))
        } finally {
          if (alive.current) setBusy(false)
        }
      }

      return h('div', { style: U.card },
        h('div', { style: U.cardTitle }, mode === 'edit' ? '编辑技能：' + id : '新建技能'),
        h('div', { style: U.mini }, mode === 'edit'
          ? '保存前会把原文件备份成 SKILL.md.bak-<时间>。'
          : '直接写完整 SKILL.md：开头要有 --- frontmatter，name 就是新技能的目录名。'),
        h('textarea', {
          value: text,
          rows: 20,
          onChange: (e) => setText(e.target.value),
          style: { ...S.input, fontFamily: 'ui-monospace, monospace', fontSize: 12, lineHeight: '17px', minHeight: 320, resize: 'vertical' },
        }),
        h('input', {
          type: 'text',
          value: reason,
          placeholder: '理由（可选，会写进这个技能的修改记录）',
          onChange: (e) => setReason(e.target.value),
          style: S.input,
        }),
        error ? h('div', { style: S.error }, error) : null,
        h('div', { style: S.row },
          h('button', { type: 'button', disabled: busy, onClick: save, style: S.button(true, busy) }, busy ? '保存中…' : '保存'),
          h('button', { type: 'button', disabled: busy, onClick: onCancel, style: S.button(false, busy) }, '取消')))
    }

    function SkillsPanel() {
      const alive = useAlive()
      const [data, setData] = React.useState(null)
      const [editing, setEditing] = React.useState(null)
      const [pendingDelete, setPendingDelete] = React.useState('')
      const [pendingToggle, setPendingToggle] = React.useState('')
      const [recordsFor, setRecordsFor] = React.useState('')
      const [records, setRecords] = React.useState(null)
      const [recordsError, setRecordsError] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState(null)

      const load = React.useCallback(() => {
        jget('/skills')
          .then((r) => {
            if (!alive.current) return
            setData({ dir: r.dir || '', skills: Array.isArray(r.skills) ? r.skills : [] })
          })
          .catch((err) => {
            if (!alive.current) return
            setData({ dir: '', skills: [] })
            setNotice({ kind: 'err', text: '读取技能列表失败：' + String(err?.message ?? err) })
          })
      }, [alive])

      React.useEffect(() => {
        load()
      }, [load])

      const closeRecords = () => {
        setRecordsFor('')
        setRecords(null)
        setRecordsError('')
      }

      const loadRecords = async (id) => {
        setRecordsError('')
        try {
          const r = await jget('/skills/records?name=' + encodeURIComponent(id))
          if (!alive.current) return
          setRecords({ id, items: Array.isArray(r.records) ? r.records : [] })
        } catch (err) {
          if (!alive.current) return
          setRecordsError(String(err?.message ?? err))
          setRecords({ id, items: [] })
        }
      }

      const toggleRecords = (id) => {
        if (recordsFor === id) {
          closeRecords()
          return
        }
        setRecordsFor(id)
        setRecords(null)
        setRecordsError('')
        loadRecords(id)
      }

      const openEdit = async (skill) => {
        setNotice(null)
        setBusy('read:' + skill.id)
        try {
          const r = await jget('/skills/read?name=' + encodeURIComponent(skill.id))
          if (!alive.current) return
          const got = r.skill || {}
          setEditing({ mode: 'edit', id: skill.id, content: typeof got.content === 'string' ? got.content : '' })
        } catch (err) {
          if (alive.current) setNotice({ kind: 'err', text: '读取技能失败：' + String(err?.message ?? err) })
        } finally {
          if (alive.current) setBusy('')
        }
      }

      const toggle = async (skill, reason) => {
        setNotice(null)
        if (busy === 'toggle:' + skill.id) return
        setBusy('toggle:' + skill.id)
        try {
          // 只传 {name}：宿主按当前 frontmatter 翻转，返回落盘后的 enabled。别用过期 UI 状态推目标值。
          const r = await jpost('/skills/toggle', { name: skill.id, reason: reason || '' })
          if (!alive.current) return
          setPendingToggle('')
          setNotice({
            kind: 'ok',
            text: (r.enabled === false ? '已停用 ' : '已启用 ') + skill.id +
              (r.enabled === false ? '：下一轮起模型看不到它（/名字 仍可手动调用）' : '：下一轮起模型目录里会重新出现') +
              (r.changed === false ? '（本来就是这个状态）' : '') +
              (r.backup ? '；原文已备份到 ' + r.backup : ''),
          })
          load()
          if (recordsFor === skill.id) loadRecords(skill.id)
        } catch (err) {
          if (alive.current) setNotice({ kind: 'err', text: '切换失败：' + String(err?.message ?? err) })
        } finally {
          if (alive.current) setBusy('')
        }
      }

      const remove = async (id, reason) => {
        if (busy === 'del') return
        setBusy('del')
        try {
          const r = await jpost('/skills/delete', { name: id, reason })
          if (!alive.current) return
          setPendingDelete('')
          closeRecords()
          setEditing(null)
          setNotice({ kind: 'ok', text: '已删除 ' + id + '（备份在 ' + (r.backup || 'skills-trash') + '）' })
          load()
        } catch (err) {
          if (alive.current) setNotice({ kind: 'err', text: '删除失败：' + String(err?.message ?? err) })
        } finally {
          if (alive.current) setBusy('')
        }
      }

      return h('div', { style: U.body },
        h('div', { style: U.mini }, data
          ? '目录：' + data.dir + ' · ' + data.skills.length + ' 个技能。开关只改 SKILL.md frontmatter 的 disable-model-invocation 一行：停用后模型的技能目录里看不到、skill 工具也加载不了，但你仍可用 /名字 直接调用；改前会备份 <原文件>.bak-<时间>，保存后下一轮生效。编辑内容/新建/删除也会直接改磁盘上的技能文件。**改 / 开关 / 新建 / 删除都会在 coreDir/skill-records/<技能名>.jsonl 自动记一条修改记录（时间、改前改后、理由；不填理由记「（未填理由）」）。**'
          : '技能来自 .dsh/skills 目录。'),
        notice ? h('div', { style: U.notice(notice.kind) }, notice.text) : null,
        editing
          ? h(SkillEditor, {
              key: editing.mode + ':' + (editing.id || ''),
              mode: editing.mode,
              id: editing.id,
              content: editing.content,
              onCancel: () => setEditing(null),
              onSaved: (r) => {
                if (!alive.current) return
                setEditing(null)
                closeRecords()
                setNotice({ kind: 'ok', text: (r.action === 'created' ? '已新建 ' : '已保存 ') + (r.id || '') + (r.backup ? '（旧版已备份）' : '') })
                load()
              },
            })
          : h('div', { style: S.row },
              h('button', {
                type: 'button',
                style: S.button(true, false),
                onClick: () => { setNotice(null); setEditing({ mode: 'new', id: '', content: NEW_SKILL_TEMPLATE }) },
              }, '新建技能')),
        data === null
          ? h('div', { style: S.hint }, '读取技能列表…')
          : data.skills.length === 0
            ? h('div', { style: S.hint }, '这个目录里还没有技能。')
            : data.skills.map((skill) => h('div', { key: skill.id, style: U.card },
                h('div', { style: U.cardHead },
                  h('div', { style: U.cardTitle }, skill.name),
                  h('span', { style: { ...S.mono, fontSize: 11, opacity: 0.7 } }, skill.id)),
                h('div', { style: U.mini }, skill.description || '（没有 description）'),
                h('div', { style: { ...U.mini, fontFamily: 'ui-monospace, monospace', wordBreak: 'break-all' } }, skill.path),
                h('div', { style: S.row },
                  h('button', {
                    type: 'button',
                    disabled: busy === 'read:' + skill.id,
                    style: S.button(false, busy === 'read:' + skill.id),
                    onClick: () => openEdit(skill),
                  }, busy === 'read:' + skill.id ? '读取中…' : '编辑内容'),
                  h('button', {
                    type: 'button',
                    disabled: busy === 'toggle:' + skill.id || skill.toggleAvailable !== true,
                    title: skill.toggleAvailable === true
                      ? (skill.enabled === false ? '点一下让模型下一轮重新看到这个技能' : '点一下让模型下一轮看不到这个技能（/名字 仍可用）')
                      : '这个文件的 frontmatter 不完整，无法切换',
                    style: S.button(false, busy === 'toggle:' + skill.id || skill.toggleAvailable !== true),
                    onClick: () => {
                      setPendingToggle(pendingToggle === skill.id ? '' : skill.id)
                      setPendingDelete('')
                    },
                  }, busy === 'toggle:' + skill.id
                    ? '切换中…'
                    : skill.toggleAvailable !== true
                      ? '不可切换'
                      : (skill.enabled === false ? '已停用 · 点此启用' : '已启用 · 点此停用')),
                  h('button', {
                    type: 'button',
                    style: S.button(false, false),
                    onClick: () => toggleRecords(skill.id),
                  }, recordsFor === skill.id ? '收起修改记录' : '修改记录'),
                  h('button', {
                    type: 'button',
                    style: S.button(false, false),
                    onClick: () => {
                      setPendingDelete(pendingDelete === skill.id ? '' : skill.id)
                      setPendingToggle('')
                    },
                  }, '删除')),
                pendingToggle === skill.id
                  ? h('div', null,
                      h('div', { style: U.mini }, '开关改的是 frontmatter 的 disable-model-invocation 一行；改前会备份，改完自动记一条修改记录。'),
                      h(ReasonBox, {
                        label: skill.enabled === false ? '确认启用' : '确认停用',
                        optional: true,
                        placeholder: '理由（可选，会写进这个技能的修改记录）',
                        busy: busy === 'toggle:' + skill.id,
                        onConfirm: (reason) => toggle(skill, reason),
                        onCancel: () => setPendingToggle(''),
                      }))
                  : null,
                pendingDelete === skill.id
                  ? h('div', null,
                      h('div', { style: U.mini }, '删除会先把整个技能目录移到 .dsh/skills-trash/<id>.bak-<时间>（可以手动拿回来）。'),
                      h(ReasonBox, {
                        label: '确认删除',
                        optional: true,
                        placeholder: '理由（可选，会写进这个技能的修改记录）',
                        busy: busy === 'del',
                        onConfirm: (reason) => remove(skill.id, reason),
                        onCancel: () => setPendingDelete(''),
                      }))
                  : null,
                recordsFor === skill.id
                  ? h('div', { style: { ...U.card, gap: 6 } },
                      recordsError ? h('div', { style: S.error }, '读取修改记录失败：' + recordsError) : null,
                      records === null || records.id !== skill.id
                        ? h('div', { style: U.mini }, '读取修改记录…')
                        : records.items.length === 0
                          ? h('div', { style: U.mini }, '还没有修改记录。改 / 开关 / 新建 / 删除都会自动记一条。')
                          : records.items.map((rec, i) => h(SkillRecordRow, { key: i, rec })))
                  : null)))
    }

    /** 「制度」tab：整段显示 <coreDir>/docs/记录制度.md（只读）。 */
    function DocPanel() {
      const alive = useAlive()
      const [state, setState] = React.useState({ text: null, error: '' })

      React.useEffect(() => {
        jget('/core/doc')
          .then((r) => {
            if (!alive.current) return
            setState({ text: typeof r.text === 'string' ? r.text : '', error: '' })
          })
          .catch((err) => {
            if (alive.current) setState({ text: null, error: String(err?.message ?? err) })
          })
      }, [alive])

      return h('div', { style: U.body },
        h('div', { style: U.card },
          h('div', { style: U.cardHead },
            h('div', { style: U.cardTitle }, '记录制度')),
          h('div', { style: U.mini }, '来自 <coreDir>\\docs\\记录制度.md（只读）'),
          state.error
            ? h('div', { style: S.error }, '读取制度失败：' + state.error)
            : state.text === null
              ? h('div', { style: S.hint }, '读取制度中…')
              : state.text === ''
                ? h('div', { style: S.hint }, '这份文件是空的。')
                : h('div', { style: { ...U.pre, whiteSpace: 'pre-wrap' } }, state.text)))
    }

    /**
     * 「工具」tab（M14）：skill-tools 三个附带工具的管理页。
     * 列表走 GET /skill-tools（只给 docPath，不含文档全文）；点「查看文档」才 GET /skill-tools/<id>/doc。
     * 单工具开关直接 POST /settings，带 skillToolsEnabled 整表，成功后按宿主返回回填。
     */
    function ToolsPanel({ onOpenSettings }) {
      const alive = useAlive()
      const [state, setState] = React.useState({ loading: true, error: '', data: null })
      const [saving, setSaving] = React.useState('')
      const [status, setStatus] = React.useState('')
      const [saveError, setSaveError] = React.useState('')
      const [docs, setDocs] = React.useState({})

      const load = React.useCallback(() => {
        setState((prev) => ({ loading: true, error: '', data: prev.data }))
        jget('/skill-tools')
          .then((r) => {
            if (!alive.current) return
            const tools = Array.isArray(r?.tools) ? r.tools : []
            setState({ loading: false, error: '', data: { moduleEnabled: r?.moduleEnabled !== false, tools } })
          })
          .catch((err) => {
            if (alive.current) setState({ loading: false, error: String(err?.message ?? err), data: null })
          })
      }, [alive])

      React.useEffect(() => { load() }, [load])

      /** 单工具开关：整表提交 skillToolsEnabled；别的键不碰（宿主 normalize 缺项回落 base）。 */
      const toggleTool = async (id) => {
        const data = state.data
        if (!data || saving) return
        const table = Object.fromEntries(
          data.tools.map((t) => [t.id, t.id === id ? t.enabled === false : t.enabled !== false]),
        )
        setSaving(id)
        setStatus('')
        setSaveError('')
        try {
          const r = await jpost('/settings', { skillToolsEnabled: table })
          if (!alive.current) return
          const saved = r?.settings?.skillToolsEnabled
          const tools = data.tools.map((t) => (
            t.id === id
              ? { ...t, enabled: typeof saved?.[id] === 'boolean' ? saved[id] : table[id] }
              : t
          ))
          setState({ loading: false, error: '', data: { ...data, tools } })
          setStatus(tr('tools.saved'))
        } catch (err) {
          if (alive.current) setSaveError(tr('tools.saveFailed') + String(err?.message ?? err))
        } finally {
          if (alive.current) setSaving('')
        }
      }

      /** 维护文档：点了才拉全文；再点收起；已拉到的留在内存里，不重复请求。 */
      const toggleDoc = async (id) => {
        const cur = docs[id]
        if (cur && cur.open) {
          setDocs((d) => ({ ...d, [id]: { ...(d[id] || cur), open: false } }))
          return
        }
        if (cur && !cur.loading && cur.error === '' && typeof cur.text === 'string') {
          setDocs((d) => ({ ...d, [id]: { ...(d[id] || cur), open: true } }))
          return
        }
        setDocs((d) => ({ ...d, [id]: { open: true, loading: true, error: '', path: '', text: null } }))
        try {
          const r = await jget('/skill-tools/' + encodeURIComponent(id) + '/doc')
          if (!alive.current) return
          setDocs((d) => ({ ...d, [id]: {
            open: true,
            loading: false,
            error: '',
            path: typeof r?.path === 'string' ? r.path : '',
            text: typeof r?.text === 'string' ? r.text : '',
          } }))
        } catch (err) {
          if (!alive.current) return
          setDocs((d) => ({ ...d, [id]: { open: true, loading: false, error: String(err?.message ?? err), path: '', text: null } }))
        }
      }

      if (state.loading && state.data === null) {
        return h('div', { style: U.body }, h('div', { style: S.hint }, tr('tools.loading')))
      }
      if (state.data === null) {
        return h('div', { style: U.body },
          h('div', { style: S.error }, tr('tools.loadFailed') + (state.error || '')),
          h('div', { style: S.row },
            h('button', { type: 'button', style: S.button(true, false), onClick: load }, tr('tools.retry'))))
      }

      const data = state.data
      const moduleOn = data.moduleEnabled !== false
      const isEn = tr('tools.lang') === 'en'
      const sep = isEn ? ': ' : '：'
      const readOnlySuffix = isEn ? ' (read-only)' : '（只读）'
      const busy = saving !== ''
      return h('div', { style: U.body },
        h('div', { style: U.card },
          h('div', { style: U.cardHead },
            h('div', { style: U.cardTitle }, moduleOn ? tr('tools.moduleOn') : tr('tools.moduleOff')),
            h('span', { style: U.badge(moduleOn) }, moduleOn ? tr('tools.on') : tr('tools.off'))),
          h('div', { style: U.mini }, tr('tools.moduleHint')),
          h('div', { style: U.mini }, tr('tools.switchHint')),
          !moduleOn ? h('div', { style: S.error }, tr('tools.moduleOffNote')) : null,
          typeof onOpenSettings === 'function'
            ? h('div', { style: S.row },
                h('button', { type: 'button', style: S.button(false, false), onClick: onOpenSettings }, tr('tools.openSettings')))
            : null),
        saveError ? h('div', { style: S.error }, saveError) : null,
        status ? h('div', { style: S.ok }, status) : null,
        data.tools.length === 0
          ? h('div', { style: U.card }, h('div', { style: U.mini }, tr('tools.empty')))
          : data.tools.map((tool) => {
              const on = tool.enabled !== false
              const doc = docs[tool.id]
              const intro = isEn ? (tool.introEn || tool.intro || '') : (tool.intro || '')
              // v3 拆包：标题与参数摘要由扩展登记时带（displayName/params 及 *En）；
              // 老的内置文案只在没有登记信息时兜底（core 不再知道有哪些工具）。
              const displayName = isEn
                ? (tool.displayNameEn || tool.displayName || tr('tools.' + tool.id + '.name'))
                : (tool.displayName || tr('tools.' + tool.id + '.name'))
              const paramsText = isEn
                ? (tool.paramsEn || tool.params || '')
                : (tool.params || '')
              const docPath = typeof tool.docPath === 'string' ? tool.docPath : ''
              return h('div', { key: tool.id, style: U.card },
                h('div', { style: U.cardHead },
                  h('div', { style: U.cardTitle }, displayName),
                  h('span', { style: U.badge(on) }, on ? tr('tools.on') : tr('tools.off')),
                  h('button', {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': on,
                    'aria-label': displayName,
                    disabled: busy,
                    onClick: () => toggleTool(tool.id),
                    style: S.switchButton(on, busy),
                  }, saving === tool.id ? tr('tools.saving') : (on ? tr('tools.on') : tr('tools.off')))),
                h('div', { style: { fontSize: 12, lineHeight: '19px', opacity: 0.9 } }, intro),
                h('div', { style: U.mini }, tool.desc || ''),
                h('div', { style: U.mini }, tr('tools.paramsLabel') + sep + paramsText),
                h('div', { style: S.row },
                  h('span', { style: U.mini }, tr('tools.docLabel') + sep + (docPath || '—')),
                  h('button', {
                    type: 'button',
                    disabled: !!(doc && doc.loading),
                    onClick: () => toggleDoc(tool.id),
                    style: S.button(false, !!(doc && doc.loading)),
                  }, doc && doc.open ? tr('tools.hideDoc') : tr('tools.viewDoc'))),
                doc && doc.open
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                      doc.loading
                        ? h('div', { style: S.hint }, tr('tools.docLoading'))
                        : doc.error
                          ? h('div', { style: S.error }, tr('tools.docFailed') + doc.error)
                          : doc.text === ''
                            ? h('div', { style: S.hint }, tr('tools.docEmpty'))
                            : [
                                h('div', { style: U.mini }, tr('tools.docLabel') + sep + (doc.path || docPath) + readOnlySuffix),
                                h('pre', { style: { ...U.pre, margin: 0 } }, doc.text),
                              ])
                  : null)
            }))
    }

    /** 新的设置页外壳：顶部用量/条数、全站搜索、八个 tab。 */
    function Panel() {
      const alive = useAlive()
      const [tab, setTab] = React.useState('core')
      const [reloadKey, setReloadKey] = React.useState(0)
      const [stats, setStats] = React.useState(null)
      const [statsError, setStatsError] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [search, setSearch] = React.useState({ loading: false, error: '', results: null, query: '' })
      const [focus, setFocus] = React.useState(null)
      const [doctor, setDoctor] = React.useState({ loading: false, error: '', result: null })

      React.useEffect(() => {
        jget('/core/stats')
          .then((r) => {
            if (!alive.current) return
            setStats(r)
            setStatsError('')
          })
          .catch((err) => {
            if (alive.current) setStatsError(String(err?.message ?? err))
          })
      }, [alive, reloadKey])

      const onChanged = () => setReloadKey((k) => k + 1)

      /** M5 · 立刻跑一次核心检查（宿主写 doctor.log；有未解决问题时下一轮会提醒模型，一天一次）。 */
      const runDoctor = async () => {
        if (doctor.loading) return
        setDoctor({ loading: true, error: '', result: null })
        try {
          const r = await jget('/core/doctor')
          if (!alive.current) return
          setDoctor({ loading: false, error: '', result: r.doctor || null })
          setReloadKey((k) => k + 1)
        } catch (err) {
          if (alive.current) setDoctor({ loading: false, error: String(err?.message ?? err), result: null })
        }
      }

      const clearSearch = () => setSearch({ loading: false, error: '', results: null, query: '' })

      const runSearch = async () => {
        const q = query.trim()
        if (q === '') {
          clearSearch()
          return
        }
        setSearch({ loading: true, error: '', results: null, query: q })
        try {
          const r = await jget('/core/search?q=' + encodeURIComponent(q) + '&where=all&limit=30')
          if (!alive.current) return
          setSearch({ loading: false, error: '', results: Array.isArray(r.results) ? r.results : [], query: q })
        } catch (err) {
          if (alive.current) setSearch({ loading: false, error: String(err?.message ?? err), results: null, query: q })
        }
      }

      const openResult = (item) => {
        const nonce = Date.now() + ':' + Math.random()
        clearSearch()
        if (item.type === 'entry') {
          setFocus({ kind: 'entry', id: item.id, nonce })
          setTab('core')
        } else if (item.type === 'handover') {
          setFocus({ kind: 'handover', date: item.date, nonce })
          setTab('handover')
        } else if (item.type === 'diary') {
          setFocus({ kind: 'diary', date: item.date, id: item.id, nonce })
          setTab('diary')
        } else if (item.type === 'person') {
          setFocus({ kind: 'person', id: item.id, nonce })
          setTab('people')
        }
      }

      const counts = stats && stats.zones ? stats.zones : null
      const used = stats && stats.a ? stats.a.tokens : 0
      const limit = stats && stats.a && typeof stats.a.limit === 'number' ? stats.a.limit : 4096
      const pct = limit > 0 ? (used / limit) * 100 : 0
      const over = (stats && stats.a && stats.a.overBudget === true) || used > limit

      return h('div', { style: S.page },
        h('div', { style: U.card },
          h('div', { style: U.cardHead },
            h('div', { style: U.cardTitle }, 'A 区 token 用量（估）'),
            h('span', { style: U.mini }, `${used} / ${limit}`)),
          h('div', { style: U.bar }, h('div', { style: U.barFill(pct, over) })),
          statsError ? h('div', { style: S.error }, '统计读取失败：' + statsError) : null,
          counts
            ? h('div', { style: S.row },
                ZONE_LIST.map((z) => {
                  const c = counts[z.id] || { total: 0, enabled: 0 }
                  return h('span', { key: z.id, style: U.mini },
                    `${z.id} ${c.total} 条` + (c.enabled !== c.total ? `（启用 ${c.enabled}）` : ''))
                }))
            : null,
          over ? h('div', { style: U.mini }, 'A 区已超过预算：注入仍会整段发，只在末尾多一行提醒。') : null,
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              disabled: doctor.loading,
              style: S.button(false, doctor.loading),
              onClick: runDoctor,
            }, doctor.loading ? '检查中…' : '运行核心检查'),
            h('span', { style: S.hint }, '查索引、记录指针、条目字段、交接天库、垃圾箱；索引不一致会自动重建，日志写 ~/.dsh/aux/doctor.log'),
          ),
          doctor.error ? h('div', { style: S.error }, '核心检查失败：' + doctor.error) : null,
          doctor.result
            ? h('div', { style: U.mini },
                doctor.result.ok
                  ? '核心检查通过' + (doctor.result.fixed && doctor.result.fixed.length ? '（已自动修复索引）' : '')
                  : '核心检查剩下 ' + doctor.result.problems.length + ' 个问题' +
                    (doctor.result.fixed && doctor.result.fixed.length ? '（已自动修复 ' + doctor.result.fixed.length + ' 项）' : '') +
                    '；下一轮会提醒模型（一天一次）',
                doctor.result.logWritten === false ? '；日志没写成：' + (doctor.result.logError || '未知原因') : '',
                doctor.result.problems && doctor.result.problems.length
                  ? h('div', { style: { paddingTop: 4 } },
                      doctor.result.problems.slice(0, 4).map((p, i) => h('div', { key: i }, '· ' + (p.message || p.code))))
                  : null)
            : null),
        h('div', { style: S.row },
          h('input', {
            type: 'text',
            value: query,
            placeholder: '全站搜索：条目 / 交接 / 人物 / 日记',
            onChange: (e) => setQuery(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') runSearch() },
            style: { ...S.input, flex: '1 1 240px', width: 'auto' },
          }),
          h('button', {
            type: 'button',
            disabled: search.loading,
            onClick: runSearch,
            style: S.button(true, search.loading),
          }, search.loading ? '搜索中…' : '搜索')),
        search.error ? h('div', { style: S.error }, '搜索失败：' + search.error) : null,
        search.results !== null
          ? h('div', { style: U.card },
              h('div', { style: U.cardHead },
                h('div', { style: U.cardTitle }, `搜索「${search.query}」：${search.results.length} 条`),
                h('button', { type: 'button', onClick: clearSearch, style: S.button(false, false) }, '关闭')),
              search.results.length === 0
                ? h('div', { style: U.mini }, '没有找到。')
                : search.results.map((item, i) => h('button', {
                    key: i,
                    type: 'button',
                    style: U.result,
                    onClick: () => openResult(item),
                  },
                    h('div', { style: S.row },
                      h('span', { style: U.badge(true) },
                        item.type === 'handover' && item.kind === 'todo'
                          ? '待做'
                          : item.type === 'handover' && item.kind === 'daily'
                            ? '每日'
                            : item.type === 'diary'
                              ? (item.kind === 'wish' ? '想说' : '日记')
                              : (SEARCH_TYPES[item.type] || item.type)),
                      h('span', { style: { fontSize: 13, fontWeight: 600 } }, item.title || '（无标题）'),
                      item.zone ? h('span', { style: U.mini }, item.zone) : null,
                      item.date ? h('span', { style: U.mini }, item.date) : null),
                    h('div', { style: U.mini }, item.snippet || ''))))
          : null,
        h('div', { style: U.tabs },
          TABS.map((t) => h('button', {
            key: t.id,
            type: 'button',
            'aria-pressed': tab === t.id,
            style: U.tab(tab === t.id),
            onClick: () => {
              setTab(t.id)
              setFocus(null)
              clearSearch()
            },
          }, t.id === 'tools' ? tr('tools.tab') : t.label))),
        tab === 'core'
          ? h(CorePanel, { reloadKey, focusEntry: focus && focus.kind === 'entry' ? focus : null, onChanged })
          : null,
        tab === 'handover'
          ? h(HandoverPanel, { focusDate: focus && focus.kind === 'handover' ? focus : null })
          : null,
        tab === 'diary'
          ? h(DiaryPanel, { focusDiary: focus && focus.kind === 'diary' ? focus : null })
          : null,
        tab === 'people'
          ? h(PeoplePanel, { focusPerson: focus && focus.kind === 'person' ? focus : null })
          : null,
        tab === 'skills' ? h(SkillsPanel) : null,
        tab === 'trash' ? h(TrashPanel, { reloadKey, onChanged }) : null,
        tab === 'doc' ? h(DocPanel) : null,
        tab === 'tools' ? h(ToolsPanel, { onOpenSettings: () => { setTab('settings'); setFocus(null); clearSearch() } }) : null,
        tab === 'settings' ? h(SettingsPanel, { onChanged }) : null)
    }

    /** 主界面左侧栏入口的图标：沿用 icon.svg 的仪表盘形状，颜色走 currentColor（跟主题）。 */
    function YanyanCoreIcon({ size }) {
      const edge = typeof size === 'number' && size > 0 ? size : 16
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 36 36',
        fill: 'none',
        'aria-hidden': 'true',
        style: { display: 'block' },
      },
        h('circle', { cx: 18, cy: 18, r: 11, stroke: 'currentColor', strokeOpacity: 0.35, strokeWidth: 3.5 }),
        h('path', { d: 'M18 7 A11 11 0 1 1 7 18', stroke: 'currentColor', strokeWidth: 3.5, strokeLinecap: 'round' }),
        h('circle', { cx: 18, cy: 18, r: 2, fill: 'currentColor' }))
    }

    /**
     * main keyed slot（key = 'yanyan-core'）的全局面板：把同一个 Panel 包一层。
     * main 的 owner props 是空的；主面板是整列居中区域，自己给内边距/顶部让位/纵向滚动。
     */
    function YanyanCoreMain() {
      return h('div', {
        style: {
          boxSizing: 'border-box',
          flex: '1 1 auto',
          minHeight: 0,
          overflowY: 'auto',
          padding: 'calc(var(--dsh-frame-top-clearance, 0px) + 16px) 24px 24px',
        },
      }, h('div', { style: { width: '100%', maxWidth: 760, margin: '0 auto' } }, h(Panel)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // M11：有宿主 locale 服务就用它（按当前语言取词）；注册 / 绑定失败不拦住设置页，继续用中文兜底
        try {
          if (typeof ctx.locale?.register === 'function') {
            ctx.effect?.(() => ctx.locale.register(SETTINGS_LOCALE_NS, SETTINGS_TEXT), 'yanyan-core: settings locale')
            if (typeof ctx.locale.bind === 'function') {
              const bound = ctx.locale.bind(SETTINGS_LOCALE_NS)
              if (typeof bound === 'function') tr = bound
            }
          }
        } catch {
          // 忽略：没有 locale 服务时 tr 仍是中文兜底
        }
        // 设置页挂进「设置」左侧导航（label 就是那一项的名字）
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () => slots.register(
          { name: 'settings.section', id: 'aux', order: 30, label: '砚砚核心' },
          () => h(Panel),
        ))
        // M4 追加：主界面左侧栏入口 + 对应的 main 面板（root 作用域；id / key 都是 yanyan-core）
        slots.inject('sidebar.panellist', () => slots.register(
          { name: 'sidebar.panellist', id: 'yanyan-core', order: 80, label: '砚砚核心' },
          YanyanCoreIcon,
        ))
        slots.inject('main', () => slots.register(
          { name: 'main', key: 'yanyan-core' },
          YanyanCoreMain,
        ))
      },
    }
  },
})
