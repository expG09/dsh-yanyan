/**
 * 核心插件 · M2 的五个 `core_*` 工具定义（纯 Node：不 import @deepseek-ai/*、不碰 DSH API）。
 *
 * 返回的是 `ctx.tools.register()` 能接受的 ToolDefinition 形状：
 *   { name, description, parameters, output: { schema, render }, execute }
 *
 * 注意：DSH 的 `defineTool()` 在 @deepseek-ai/dsh-tools 里，本插件是 link 插件、
 * 不能 import 任何 @deepseek-ai 包，所以这里给的是**原始 JSON Schema**：
 *   - parameters 是 `{ type:'object', properties, required }`（不是 defineTool 的 DSL）；
 *   - output.schema 用 `{ type:'object', additionalProperties:true }`（defineTool 的
 *     DSL 里 `{type:'json'}` 编译后等于「无约束 JSON」；原始 schema 没有 `json` 这个 type）。
 *
 * 所有写操作都带 `by: 'agent'`（模型调用的）与非空 reason；失败直接 throw，由工具管线
 * 转成工具错误结果。`getStore()` 每次调用时取一次（设置里的 coreDir 改了下一调用生效）。
 */

const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: true,
  description: '工具结果（JSON 对象；文本摘要见 render 的 text block）',
});

const REASON_PARAM = Object.freeze({
  type: 'string',
  description: '为什么做这次修改（必填，空或只有空白会报错；原文进修改记录）',
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** reason 必填；返回 trim 后的串。 */
function requireReason(args) {
  const reason = typeof args?.reason === 'string' ? args.reason.trim() : '';
  if (reason === '') throw new Error('reason 必填：写清为什么改（会进修改记录）。');
  return reason;
}

/** 截短一段值，用于修改记录里的 from/to 预览。 */
function brief(value, max = 60) {
  if (value === null || value === undefined) return '（无）';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat === '') return '（空）';
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function scopeText(scope) {
  if (isPlainObject(scope) && scope.all === false && Array.isArray(scope.sessions) && scope.sessions.length > 0) {
    return `仅会话 ${scope.sessions.join(', ')}`;
  }
  return '全部会话';
}

function listText(list) {
  return Array.isArray(list) && list.length > 0 ? list.join('、') : '（无）';
}

/** 功能区（只管什么时候注入）的中文名；核心是条目上的 core 标记，另算。 */
const ZONE_NAMES = Object.freeze({ A: '每轮', B: '固定', C: '隔几轮', D: '按需' });

function zoneName(zone) {
  return ZONE_NAMES[zone] ? `${zone}·${ZONE_NAMES[zone]}` : String(zone ?? '?');
}

/* ─────────────── render：把工具返回值变成给模型看的一段文字 ─────────────── */

function renderSearch(value) {
  const results = Array.isArray(value?.results) ? value.results : [];
  if (results.length === 0) {
    return `没搜到匹配 “${value?.query ?? ''}” 的结果（where=${value?.where ?? 'all'}）。可以换个词，或去掉 where 限制。`;
  }
  const lines = [
    `找到 ${results.length} 条（query="${value?.query ?? ''}"，where=${value?.where ?? 'all'}；共 ${value?.count ?? results.length} 条）：`,
  ];
  for (const result of results) {
    const kind =
      result.type === 'entry'
        ? `条目 ${zoneName(result.zone)}${result.core === true ? '·核心' : ''}`
        : result.type === 'handover'
          ? result.kind === 'todo'
            ? '待做'
            : result.kind === 'daily'
              ? '每日'
              : '交接'
          : result.type === 'diary'
            ? result.kind === 'wish'
              ? '想说'
              : '日记'
          : '人物';
    const date = result.date ? ` · ${result.date}` : '';
    lines.push(`- [${kind}] ${result.id} · ${result.title || '（无标题）'}${date}`);
    if (result.snippet) lines.push(`  ${result.snippet}`);
  }
  return lines.join('\n');
}

function renderEntry(entry) {
  return [
    `【${entry.id}】${entry.title ?? ''}`,
    `区: ${zoneName(entry.zone)} ｜ 核心: ${entry.core === true ? '是' : '否'} ｜ 启用: ${entry.enabled === false ? '否' : '是'} ｜ 范围: ${scopeText(entry.scope)}`,
    `关键词: ${listText(entry.keywords)}`,
    `remind: ${JSON.stringify(entry.remind ?? {})}`,
    `创建: ${entry.createdAt ?? '（无）'} ｜ 更新: ${entry.updatedAt ?? '（无）'}`,
    '---',
    typeof entry.body === 'string' && entry.body !== '' ? entry.body : '（正文为空）',
  ].join('\n');
}

function renderRecords(records, limit = 10) {
  const list = Array.isArray(records) ? records : [];
  if (list.length === 0) return '修改记录：（无）';
  const recent = list.slice(-limit).reverse();
  const lines = [`最近修改记录（共 ${list.length} 条，显示最近 ${recent.length} 条，新的在前）：`];
  for (const record of recent) {
    lines.push(`- ${record?.at ?? '（无时间）'} · by=${record?.by ?? '?'} · 原因：${record?.reason ?? ''}`);
    const changes = Array.isArray(record?.changes) ? record.changes : [];
    if (changes.length === 0) {
      lines.push('  改动：（没有字段变化）');
    } else {
      for (const change of changes) {
        lines.push(
          `  改动 ${change?.field}: ${brief(change?.from)} → ${brief(change?.to)}`,
        );
      }
    }
  }
  return lines.join('\n');
}

function renderRead(value) {
  if (value?.type === 'entry') {
    return `${renderEntry(value.entry)}\n\n${renderRecords(value.records)}`;
  }
  if (value?.type === 'handover') {
    const handover = value.handover ?? {};
    if (value.kind === 'todo') {
      return [
        `待做【${handover.id}】`,
        `创建: ${handover.createdAt ?? ''}`,
        '---',
        typeof handover.text === 'string' && handover.text !== '' ? handover.text : '（正文为空）',
      ].join('\n');
    }
    if (value.kind === 'daily') {
      const lines = [`每日【${handover.id}】第 ${handover.n ?? '?'} 条`, `时间: ${handover.at ?? ''}`];
      if (handover.span) lines.push(`时段: ${handover.span}`);
      if (handover.moment) lines.push(`那一刻: ${handover.moment}`);
      lines.push('---');
      lines.push(typeof handover.text === 'string' && handover.text !== '' ? handover.text : '（正文为空）');
      return lines.join('\n');
    }
    return [
      `交接【${handover.id}】${handover.title ?? ''}`,
      `日期: ${handover.date ?? ''} ｜ 会话: ${handover.session ?? '（无）'} ｜ 时间: ${handover.at ?? ''}`,
      '---',
      typeof handover.text === 'string' && handover.text !== '' ? handover.text : '（正文为空）',
    ].join('\n');
  }
  if (value?.type === 'person') {
    const person = value.person ?? {};
    return [
      `人物【${person.id}】${person.name ?? ''}`,
      `别名: ${listText(person.aliases)}`,
      `关键词: ${listText(person.keywords)}`,
      `创建: ${person.createdAt ?? '（无）'} ｜ 更新: ${person.updatedAt ?? '（无）'}`,
      '---',
      typeof person.body === 'string' && person.body !== '' ? person.body : '（正文为空）',
      '',
      renderRecords(value.records),
    ].join('\n');
  }
  if (value?.type === 'diary') {
    const item = value.diary ?? {};
    if (value.kind === 'wish') {
      const lines = [`想说【${item.id}】`, `记于: ${item.createdAt ?? ''}`];
      if (item.to) lines.push(`说给: ${item.to}`);
      lines.push('---');
      lines.push(typeof item.text === 'string' && item.text !== '' ? item.text : '（正文为空）');
      return lines.join('\n');
    }
    return [
      `日记【${item.id}】第 ${item.n ?? '?'} 条`,
      `时间: ${item.at ?? ''}`,
      '---',
      typeof item.text === 'string' && item.text !== '' ? item.text : '（正文为空）',
    ].join('\n');
  }
  return JSON.stringify(value, null, 2);
}

function renderWrite(value) {
  if (value?.action === 'created') {
    return `已新建【${value.id}】${value.entry?.title ?? ''}（${zoneName(value.entry?.zone)} 区，核心=${value.entry?.core === true ? '是' : '否'}，启用=${
      value.entry?.enabled === false ? '否' : '是'
    }）。`;
  }
  const fields = Array.isArray(value?.changed) ? value.changed : [];
  return `已更新【${value?.id}】${value?.entry?.title ?? ''}。${
    fields.length > 0 ? `改动字段：${fields.join('、')}` : '（没有字段变化，仍记了一条修改记录）'
  }`;
}

function renderDelete(value) {
  return `已软删【${value?.id}】→ 垃圾箱（原区 ${value?.deletedFrom ?? '?'}，删除时间 ${value?.deletedAt ?? '?'}）。编号不复用；需要的话用 core_restore 恢复。`;
}

function renderRestore(value) {
  return `已恢复【${value?.id}】到 ${value?.zone ?? '?'} 区（原编号，修改记录里已记这次恢复）。`;
}

function renderHandover(value) {
  const item = value?.item ?? {};
  const moment = item.moment ? `\n那一刻：${item.moment}` : '';
  const span = item.span ? `\n时段：${item.span}` : '';
  if (value?.action === 'todo_add') return `已加入待做区【${item.id}】${item.text ?? ''}`;
  if (value?.action === 'todo_remove') return `已从待做区移除【${item.id}】${item.text ?? ''}`;
  if (value?.action === 'todo_complete') {
    return `已完成待做【${value?.todo?.id ?? ''}】→ 写入每日【${item.id}】${item.text ?? ''}${moment}${span}`;
  }
  return `已写入每日【${item.id}】${item.text ?? ''}${moment}${span}`;
}

function renderDiary(value) {
  const item = value?.item ?? {};
  if (value?.action === 'diary_add') return `已写入日记【${item.id}】${item.text ?? ''}`;
  if (value?.action === 'diary_remove') return `已删除日记【${item.id}】`;
  if (value?.action === 'wish_add') {
    return `已加入想说池【${item.id}】${item.text ?? ''}${item.to ? `（说给 ${item.to}）` : ''}`;
  }
  if (value?.action === 'wish_remove') return `已划掉想说【${item.id}】${item.text ?? ''}`;
  if (value?.action === 'diary_list') {
    const items = Array.isArray(value?.items) ? value.items : [];
    if (items.length === 0) return '没有日记。';
    return [`日记 ${items.length} 条：`, ...items.map((it) => `- 【${it.id}】${it.text ?? ''}`)].join('\n');
  }
  if (value?.action === 'wish_list') {
    const items = Array.isArray(value?.items) ? value.items : [];
    if (items.length === 0) return '想说池是空的。';
    return [
      `想说池 ${items.length} 条：`,
      ...items.map((it) => `- 【${it.id}】${it.to ? `（说给 ${it.to}）` : ''}${it.text ?? ''}`),
    ].join('\n');
  }
  return '已完成。';
}

/* ─────────────── execute：真正干活 ─────────────── */

function searchCore(store, args) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  if (query === '') throw new Error('query 不能为空。');
  const where = typeof args?.where === 'string' && args.where.trim() !== '' ? args.where.trim() : 'all';
  const options = { where };
  if (args?.limit !== undefined) options.limit = args.limit;
  const raw = store.search(query, options);
  const results = raw.map((result) => {
    let date = result.date;
    if (!date) {
      try {
        if (result.type === 'entry') date = store.getEntry(result.id)?.updatedAt;
        else if (result.type === 'person') date = store.getPerson(result.id)?.updatedAt;
      } catch {
        /* 补日期失败不影响搜索结果 */
      }
    }
    return date ? { ...result, date } : { ...result };
  });
  return { ok: true, query, where, count: results.length, results };
}

function readCore(store, args) {
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  if (id === '') throw new Error('id 必填（条目如 A1、交接如 2026-12-18-01、人物如 p-kimi）。');

  if (/^[A-D][1-9]\d*$/.test(id)) {
    const entry = store.getEntry(id);
    if (!entry) {
      let trashed = null;
      try {
        trashed = store.listTrash().find((item) => item?.id === id) ?? null;
      } catch {
        /* 查垃圾箱失败就按不存在报 */
      }
      if (trashed) {
        throw new Error(`条目 ${id} 在垃圾箱里（已软删）；需要的话先用 core_restore 恢复。`);
      }
      throw new Error(`条目不存在: ${id}`);
    }
    // M17 顺手修：store.readRecords 返回的数组挂了 .warnings 自定义属性；DSH 的工具输出校验要求
    // 纯 JSON 值（数组只能有索引 + length），否则 core_read 一律报 “returned invalid output:
    // value is not lossless JSON”。这里拷成纯数组，warnings 不走工具结果。
    return { ok: true, type: 'entry', entry, records: [...store.readRecords(id)] };
  }

  if (/^\d{4}-\d{2}-\d{2}-\d+$/.test(id)) {
    const day = id.slice(0, 10);
    const daily = store.listDaily(day).find((item) => item?.id === id);
    if (daily) return { ok: true, type: 'handover', kind: 'daily', handover: daily, records: [] };
    const handover = store.listHandovers(day).find((item) => item?.id === id);
    if (!handover) throw new Error(`交接不存在: ${id}`);
    return { ok: true, type: 'handover', kind: 'legacy', handover, records: [] };
  }

  if (/^T[1-9]\d*$/.test(id)) {
    const todo = store.listTodo().find((item) => item?.id === id);
    if (!todo) throw new Error(`待做不存在: ${id}（可能已经完成并移进每日）`);
    return { ok: true, type: 'handover', kind: 'todo', handover: todo, records: [] };
  }

  if (/^J\d{4}-\d{2}-\d{2}-\d+$/.test(id)) {
    const diary = store.getDiary(id);
    if (!diary) throw new Error(`日记不存在: ${id}`);
    return { ok: true, type: 'diary', kind: 'daily', diary, records: [] };
  }

  if (/^W[1-9]\d*$/.test(id)) {
    const wish = store.listWish().find((item) => item?.id === id);
    if (!wish) throw new Error(`想说条目不存在: ${id}（可能已经说过并划掉）`);
    return { ok: true, type: 'diary', kind: 'wish', diary: wish, records: [] };
  }

  if (id.startsWith('p-')) {
    const person = store.getPerson(id);
    if (!person) throw new Error(`人物不存在: ${id}`);
    return { ok: true, type: 'person', person, records: [...store.readRecords(id)] };
  }

  throw new Error(`无法识别的 id: ${id}（条目形如 A1，交接形如 2026-12-18-01，人物形如 p-kimi）`);
}

const WRITABLE_FIELDS = Object.freeze(['title', 'body', 'enabled', 'core', 'remind', 'scope', 'keywords']);

function writeCore(store, args, by) {
  const reason = requireReason(args);
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  const zone = typeof args?.zone === 'string' ? args.zone.trim() : '';
  const patch = {};
  for (const field of WRITABLE_FIELDS) {
    if (args && args[field] !== undefined) patch[field] = args[field];
  }

  if (id !== '') {
    // 有 id → update。zone 允许照抄原值，但不允许换区（updateEntry 也不收 zone）。
    const running = store.getEntry(id);
    if (running && zone !== '' && zone !== running.zone) {
      throw new Error(`条目 ${id} 属于 ${running.zone} 区，core_write 不能换区（收到 zone=${zone}）。`);
    }
    // 不存在 / 文件损坏：交给数据层抛（消息更准确：「条目不存在」/「条目文件损坏」）。
    const entry = store.updateEntry(id, patch, { by, reason });
    const records = store.readRecords(id);
    const last = records[records.length - 1];
    const changed = Array.isArray(last?.changes) ? last.changes.map((change) => change?.field) : [];
    return { ok: true, action: 'updated', id, entry, changed };
  }

  // 无 id → create，zone 必填。
  if (zone === '') throw new Error('新建条目必须给 zone（A/B/C/D）；更新已有条目请传 id。');
  const entry = store.createEntry({ zone, ...patch }, { by, reason });
  return { ok: true, action: 'created', id: entry.id, entry };
}

function deleteCore(store, args, by) {
  const reason = requireReason(args);
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  if (id === '') throw new Error('id 必填（要软删的条目编号，如 A1）。');
  const trashed = store.softDelete(id, { by, reason });
  return {
    ok: true,
    id,
    deletedFrom: trashed?.deletedFrom ?? trashed?.zone ?? null,
    deletedAt: trashed?.deletedAt ?? null,
    deleteReason: trashed?.deleteReason ?? reason,
  };
}

function restoreCore(store, args, by) {
  const reason = requireReason(args);
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  if (id === '') throw new Error('id 必填（要从垃圾箱恢复的条目编号，如 A1）。');
  const entry = store.restore(id, { by, reason });
  return { ok: true, id, zone: entry?.zone ?? null, updatedAt: entry?.updatedAt ?? null };
}

function renderPersonWrite(value) {
  const person = value?.person ?? {};
  const fields = Array.isArray(value?.changed) ? value.changed : [];
  return `已写入人物区【${person.id ?? '?'}】${person.name ?? ''}。${
    fields.length > 0 ? `改动字段：${fields.join('、')}` : '（没有字段变化，仍记了一条修改记录）'
  }`;
}

/**
 * M17：人物区写入（新增或更新）。底层 store.upsertPerson 要求 name 非空；更新已有 id 时
 * 省略 name 就沿用原名字，其它没给的字段（aliases/body/keywords）也由底层保留。reason 必填。
 */
function upsertPersonCore(store, args, by) {
  const reason = requireReason(args);
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  const data = {};
  if (id !== '') data.id = id;
  let name = typeof args?.name === 'string' ? args.name : undefined;
  if ((name === undefined || name.trim() === '') && id !== '') {
    const existing = store.getPerson(id);
    if (existing && typeof existing.name === 'string' && existing.name !== '') name = existing.name;
  }
  if (name !== undefined) data.name = name;
  if (args?.aliases !== undefined) data.aliases = args.aliases;
  if (args?.body !== undefined) data.body = args.body;
  if (args?.keywords !== undefined) data.keywords = args.keywords;
  const person = store.upsertPerson(data, { by, reason });
  const records = store.readRecords(person.id);
  const last = records[records.length - 1];
  const changed = Array.isArray(last?.changes) ? last.changes.map((change) => change?.field) : [];
  return { ok: true, person, changed };
}

function handoverCore(store, args) {
  const action = typeof args?.action === 'string' ? args.action.trim() : '';
  const text = typeof args?.text === 'string' ? args.text : undefined;
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  const date = typeof args?.date === 'string' && args.date.trim() !== '' ? args.date.trim() : undefined;
  const moment = typeof args?.moment === 'string' ? args.moment : undefined;
  const span = typeof args?.span === 'string' ? args.span : undefined;
  const priority = args?.priority;

  if (action === 'todo_add') {
    if (text === undefined) throw new Error('todo_add 需要 text（没做完的事）。');
    const opts = {};
    if (priority !== undefined) {
      if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1) {
        throw new Error('todo_add 的 priority 必须是 ≥1 的整数（正整数；1=插到最前第 1 位；省略=末尾）。');
      }
      opts.position = priority;
    }
    return { ok: true, action, item: store.addTodo(text, opts) };
  }
  if (action === 'todo_remove') {
    if (id === '') throw new Error('todo_remove 需要 id（如 T1）。');
    return { ok: true, action, item: store.removeTodo(id) };
  }
  if (action === 'todo_complete') {
    if (id === '') throw new Error('todo_complete 需要 id（如 T1）。');
    const opts = {};
    if (date !== undefined) opts.date = date;
    if (text !== undefined) opts.text = text;
    if (moment !== undefined) opts.moment = moment;
    if (span !== undefined) opts.span = span;
    const result = store.completeTodo(id, opts);
    return { ok: true, action, todo: result.todo, item: result.item };
  }
  if (action === 'daily_add') {
    if (text === undefined) throw new Error('daily_add 需要 text（做完的事）。');
    const opts = { text };
    if (moment !== undefined) opts.moment = moment;
    if (span !== undefined) opts.span = span;
    return { ok: true, action, item: store.addDailyItem(date, opts) };
  }
  throw new Error('action 只能是 todo_add / todo_complete / todo_remove / daily_add。');
}

function diaryCore(store, args) {
  const action = typeof args?.action === 'string' ? args.action.trim() : '';
  const text = typeof args?.text === 'string' ? args.text : undefined;
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  const date = typeof args?.date === 'string' && args.date.trim() !== '' ? args.date.trim() : undefined;
  const to = typeof args?.to === 'string' ? args.to : undefined;

  if (action === 'diary_add') {
    if (text === undefined) throw new Error('diary_add 需要 text（今天想记的一段）。');
    return { ok: true, action, item: store.addDiaryItem(date, { text }) };
  }
  if (action === 'diary_list') {
    return { ok: true, action, items: [...store.listDiary(date)] };
  }
  if (action === 'diary_remove') {
    if (id === '') throw new Error('diary_remove 需要 id（如 J2026-12-22-01）。');
    return { ok: true, action, item: store.removeDiaryItem(id) };
  }
  if (action === 'wish_add') {
    if (text === undefined) throw new Error('wish_add 需要 text（想说的话 / 段子）。');
    const opts = {};
    if (to !== undefined) opts.to = to;
    if (args?.priority !== undefined) {
      if (typeof args.priority !== 'number' || !Number.isInteger(args.priority) || args.priority < 1) {
        throw new Error('wish_add 的 priority 必须是 ≥1 的整数（正整数；1=插到最前第 1 位；省略=末尾）。');
      }
      opts.position = args.priority;
    }
    return { ok: true, action, item: store.addWish(text, opts) };
  }
  if (action === 'wish_remove') {
    if (id === '') throw new Error('wish_remove 需要 id（如 W1）。');
    return { ok: true, action, item: store.removeWish(id) };
  }
  if (action === 'wish_list') {
    return { ok: true, action, items: [...store.listWish()] };
  }
  throw new Error('action 只能是 diary_add / diary_list / diary_remove / wish_add / wish_remove / wish_list。');
}

/**
 * 造 core_* 工具定义（M2 的五个 + M6 的 core_handover）。
 * @param {{ getStore: () => object, by?: string }} options
 *   getStore 返回 M1 的 store 实例（需要有 search/getEntry/getPerson/listHandovers/readRecords/
 *   createEntry/updateEntry/softDelete/restore/listTrash 等方法）；by 默认 'agent'。
 *   M10 追加可选 `onHandoverWrite({sessionId, action, dailyId, result, at})`：core_handover 成功后，
 *   只有 daily_add / todo_complete（产每日条目的写）才回调；需要 exec.agent.session.id（或
 *   exec.agent.session.header.id / exec.agent.id）拿 sessionId，拿不到就不回调；dailyId 取返回的
 *   `result.item.id`（没有就是 null，由上层回退到「当时的最后一条」）。回调抛错不影响工具结果。
 * @returns {Array<object>}
 */
export function buildCoreTools(options = {}) {
  const getStore = options?.getStore;
  if (typeof getStore !== 'function') throw new Error('buildCoreTools 需要 getStore() 函数。');
  const by = typeof options?.by === 'string' && options.by.trim() !== '' ? options.by.trim() : 'agent';
  const onHandoverWrite = typeof options?.onHandoverWrite === 'function' ? options.onHandoverWrite : null;

  const textOutput = (render) => ({
    schema: OUTPUT_SCHEMA,
    render: (_args, value) => [{ type: 'text', text: render(value) }],
  });

  return [
    {
      name: 'core_search',
      description:
        '搜索记忆：条目（entries：功能区 A 每轮 / B 固定 / C 隔几轮 / D 按需；标了核心的会带「核心」）、交接（handover：待做 todo + 每日 daily + 旧天库 legacy）、人物（people）、日记区（diary：日记 + 想说池）。子串匹配，大小写不敏感；返回 id / 区或日期 / 标题 / 摘要。拿到 id 后用 core_read 读全文。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索词（子串；trim 后为空会报错）' },
          where: {
            type: 'string',
            enum: ['entries', 'handover', 'people', 'diary', 'all'],
            description: '在哪搜：entries 条目 / handover 交接 / people 人物 / diary 日记区（日记+想说）/ all 全部（默认 all）',
          },
          limit: { type: 'integer', description: '最多返回几条（默认 20）' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: textOutput(renderSearch),
      execute: async (args) => searchCore(getStore(), args),
    },
    {
      name: 'core_read',
      description:
        '读一条记忆的全文 + 最近修改记录（条目会显示区、是否核心）。id 可以是条目编号（A1/B2/C3/D4）、待做编号（T1）、每日/旧交接编号（YYYY-MM-DD-NN，如 2026-12-18-01）、日记编号（J2026-12-22-01）、想说编号（W1）或人物 id（p-kimi）。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '条目编号 / 交接编号 / 人物 id' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      output: textOutput(renderRead),
      execute: async (args) => readCore(getStore(), args),
    },
    {
      name: 'core_write',
      description:
        '写记忆条目。不传 id → 新建（zone 必填，是功能区 = 什么时候注入：A 每轮 / B 固定（开场·折叠后·水位触发） / C 隔几轮 / D 按需）；' +
        '传 id → 更新该条目给的字段（不能换区、不能换编号）。reason 必填，会进修改记录（by 记 agent）。' +
        'core 是条目标记，跟区是两个维度：core:true = 核心条文（我的一部分，改它要走核心流程、主人点头），不传/ false = 提醒、说明、记录（自己可改）。' +
        'remind：B 区 {slot?: 1-3, atStart?: boolean, watermark?: 0-100|null}；C 区 {everyX?: 正整数}；A/D 不用。' +
        'scope：{all: boolean, sessions: string[]}，all=false 时 sessions 必填。删除用 core_delete（软删），恢复用 core_restore。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要更新的条目编号（如 A1）；不传就是新建' },
          zone: {
            type: 'string',
            enum: ['A', 'B', 'C', 'D'],
            description: '区：A 每轮 / B 固定区 / C 每 X 轮 / D 按需召回。新建必填；更新时不能换区',
          },
          title: { type: 'string', description: '标题' },
          body: { type: 'string', description: '正文（整段替换）' },
          enabled: { type: 'boolean', description: '是否启用（默认 true）' },
          core: {
            type: 'boolean',
            description: '是否核心条文（true=我的一部分，改它要走核心流程；不传=false，只是提醒/说明/记录）。跟 zone 无关。',
          },
          remind: {
            type: 'object',
            description:
              '提醒方式。B 区：{slot?: 1-3, atStart?: boolean, watermark?: 0-100|null}；C 区：{everyX?: 正整数}；A/D 不需要',
            properties: {
              mode: {
                type: 'string',
                enum: ['every_turn', 'fixed', 'every_x', 'on_demand'],
                description: '由区决定，可省略（回传 core_read 看到的值也没问题）',
              },
              slot: { type: 'integer', description: 'B 区：固定位 1–3' },
              atStart: { type: 'boolean', description: 'B 区：开场/折叠后是否注入（默认 true）' },
              watermark: {
                oneOf: [{ type: 'number' }, { type: 'null' }],
                description: 'B 区：上下文水位阈值（0–100），到线注一次；null = 不按水位',
              },
              everyX: { type: 'integer', description: 'C 区：每 X 轮注入一次（默认 5）' },
            },
            additionalProperties: false,
          },
          scope: {
            type: 'object',
            description: '生效范围：{all:true, sessions:[]} 或 {all:false, sessions:[会话 id…]}',
            properties: {
              all: { type: 'boolean', description: 'true=所有会话；false=只在 sessions 里的会话' },
              sessions: { type: 'array', items: { type: 'string' }, description: '会话 id 列表' },
            },
            additionalProperties: false,
          },
          keywords: {
            type: 'array',
            items: { type: 'string' },
            description: '搜索关键词（可选）',
          },
          reason: { ...REASON_PARAM },
        },
        required: ['reason'],
        additionalProperties: false,
      },
      output: textOutput(renderWrite),
      execute: async (args) => writeCore(getStore(), args, by),
    },
    {
      name: 'core_delete',
      description:
        '软删一条核心记忆条目：挪进垃圾箱（原区、原编号、删除时间都留着；编号不复用；修改记录保留）。id 如 A1；reason 必填。恢复用 core_restore。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要软删的条目编号（如 A1）' },
          reason: { ...REASON_PARAM },
        },
        required: ['id', 'reason'],
        additionalProperties: false,
      },
      output: textOutput(renderDelete),
      execute: async (args) => deleteCore(getStore(), args, by),
    },
    {
      name: 'core_restore',
      description:
        '从垃圾箱恢复一条软删的核心记忆条目（回到原区、原编号）。id 如 A1；reason 必填。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要恢复的条目编号（如 A1）' },
          reason: { ...REASON_PARAM },
        },
        required: ['id', 'reason'],
        additionalProperties: false,
      },
      output: textOutput(renderRestore),
      execute: async (args) => restoreCore(getStore(), args, by),
    },
    {
      name: 'core_handover',
      description:
        '写交接区（M6）。待做区 todo：没做完的事；T 号 = 优先级（T1 最高、号小优先），列表按号排、不留空号；' +
        '新加默认放末尾（最低优先），可插队；完成/删除后后面的号自动往前补（重编号）。' +
        '每日 daily：做完的事（按天编号，带「那一刻」/「涵盖时段」）。' +
        'action=todo_add 需要 text，可带 priority（1=插到最前第 1 位；省略=加在末尾）；' +
        'todo_complete 需要 id（如 T1），text 省略=沿用待做原文，可带 date（哪天做完的，默认今天）/moment/span；' +
        'todo_remove 需要 id；daily_add 需要 text，可带 date（默认今天）/moment（那一刻：谁说了什么 + 我当时真实的感受/反应；没有就写没有，不写流程或结论）/span（涵盖时段，如 12-03~12-15）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['todo_add', 'todo_complete', 'todo_remove', 'daily_add'],
            description: 'todo_add 加待做 / todo_complete 完成待做并写进每日 / todo_remove 删待做 / daily_add 直接写每日',
          },
          text: { type: 'string', description: '正文（todo_add / daily_add 必填；todo_complete 省略则沿用待做原文）' },
          id: { type: 'string', description: '待做编号（todo_complete / todo_remove 必填，如 T1；T 号=当前优先级，T1 最高；完成/删除后会重编号，以最新列表为准）' },
          priority: {
            type: 'integer',
            minimum: 1,
            description: '仅 todo_add：插队位次（≥1 的整数；1=插到最前成为 T1，2=插到第 2 位……；大于当前条数或省略=追加末尾、最低优先）。完成/删除后其余待做自动补号重排。',
          },
          date: { type: 'string', description: '日期 YYYY-MM-DD（daily_add / todo_complete 用；默认今天）' },
          moment: { type: 'string', description: '那一刻：谁说了什么 + 我当时真实的感受/反应（没有感受就写没有；不写流程、结论或完成动作；可搜）' },
          span: { type: 'string', description: '涵盖时段，跨了多天时写，如 12-03~12-15' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: textOutput(renderHandover),
      execute: async (args, exec) => {
        const result = await handoverCore(getStore(), args);
        // M10 判据回调：只在成功后、只在产每日条目的写（daily_add / todo_complete）时触发。
        if (
          onHandoverWrite !== null &&
          result !== null &&
          typeof result === 'object' &&
          (result.action === 'daily_add' || result.action === 'todo_complete')
        ) {
          const agent = exec?.agent;
          const rawId =
            agent?.session?.id ??
            agent?.session?.header?.id ??
            (typeof agent?.id === 'string' ? agent.id : undefined);
          if (typeof rawId === 'string' && rawId !== '') {
            const dailyId =
              result?.item && typeof result.item.id === 'string' && result.item.id !== ''
                ? result.item.id
                : null;
            try {
              onHandoverWrite({
                sessionId: rawId,
                action: result.action,
                dailyId,
                result,
                at: new Date().toISOString(),
              });
            } catch {
              /* 判据回调失败不能把已经写成功的工具调用变成失败 */
            }
          }
        }
        return result;
      },
    },
    {
      name: 'core_diary',
      description:
        '写日记区（不自动注入，只按需看）。日记：按天分文件、天下面按条目分，id 形如 J2026-12-22-01；想记什么就记什么（心里冒出来的、别扭的、没说出口的），没感觉就不写。' +
        '想说池 wish：想说的话 / 段子；W 号 = 优先级（W1 最高、号小优先），列表按号排、不留空号；新加默认放末尾，可给 priority 插队；说过/删除后后面的号自动往前补（重编号），以最新列表为准。' +
        'action=diary_add 需要 text，可带 date（默认今天）；diary_list 可带 date（不给=全部）；diary_remove 需要 id；' +
        'wish_add 需要 text，可带 to（说给谁，可选）/ priority（1=插到最前第 1 位；省略=末尾）；wish_remove 需要 id；wish_list 不要参数。' +
        '读单条也可以用 core_read（J… / W…）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['diary_add', 'diary_list', 'diary_remove', 'wish_add', 'wish_remove', 'wish_list'],
            description: 'diary_add 写一条日记 / diary_list 看日记 / diary_remove 删一条日记 / wish_add 加想说 / wish_remove 划掉想说 / wish_list 看想说池',
          },
          text: { type: 'string', description: '正文（diary_add / wish_add 必填）' },
          id: { type: 'string', description: '编号（diary_remove 填 J…；wish_remove 填 W…）' },
          date: { type: 'string', description: '日期 YYYY-MM-DD（diary_add / diary_list 用；diary_add 不给=今天）' },
          to: { type: 'string', description: '仅 wish_add：说给谁（可选，比如某个群、某个人）' },
          priority: {
            type: 'integer',
            minimum: 1,
            description: '仅 wish_add：插队位次（≥1 的整数；1=插到最前成为 W1，2=插到第 2 位……；大于当前条数或省略=追加末尾、最低优先）。说过/删除后其余想说自动补号重排，以最新列表为准。',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: textOutput(renderDiary),
      execute: async (args) => diaryCore(getStore(), args),
    },
    {
      name: 'core_person',
      description:
        '写人物区（新增或更新一个人物条目，一人一条）。传 id（如 p-expg09）→ 更新该人物：name 省略沿用原名，只改给到的字段，其余保留；不传 id → 按 name 自动建。aliases / keywords 是整表替换，body 是整段替换。reason 必填、进修改记录。读人物用 core_search where=people 或 core_read。群会话遇到谁先看人物区那个人的条目，收尾时用本工具更新。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '人物 id（如 p-expg09）；更新时填，新建可省略（按 name 自动生成）' },
          name: { type: 'string', description: '人物名或称呼（新建必填；更新时可省略=沿用原名）' },
          aliases: { type: 'array', items: { type: 'string' }, description: '别名列表（整表替换）' },
          body: { type: 'string', description: '人物正文（整段替换）：对这个人的了解、观察、接法、备忘' },
          keywords: { type: 'array', items: { type: 'string' }, description: '搜索关键词（整表替换）' },
          reason: { ...REASON_PARAM },
        },
        required: ['reason'],
        additionalProperties: false,
      },
      output: textOutput(renderPersonWrite),
      execute: async (args) => upsertPersonCore(getStore(), args, by),
    },
  ];
}
