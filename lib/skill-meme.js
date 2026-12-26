/**
 * skill-tools · `meme_lookup`：把原 meme-lookup 技能的首选查询（梗Wiki 公开 API）包成工具。
 *
 * 纯 Node（只用内置 fetch/AbortController，不 import 任何 @deepseek-ai 包）。
 * 参数：query（梗名/用语，必填，trim 后非空）。
 * 请求：GET https://cnmeme.wiki/api/v1/public/memes?q=<encodeURIComponent(query)>&limit=5
 *   15s 超时（AbortController）；不设 cooldown（owner 说不用）。
 * 返回：1–3 条 {title, slug, summary, tags, url}；url = https://cnmeme.wiki/entry/<encodeURIComponent(slug)>
 *   （2026-12-20 探到：页面路由是 /entry/<slug>；详情接口 GET /api/v1/public/memes/<slug> 有 content_html，
 *    本工具只用列表里的摘要，不额外打详情，保持快和短）。
 *   每条带 note：「梗Wiki 没收录≠不存在；没查到可退萌娘百科/搜索。」
 * 空结果：ok:true + count:0 + 同样 note，render 明说「梗Wiki 没收录「query」」。
 * 失败（query 空 / HTTP 非 2xx / 返回不是 JSON 或没有 items / 网络错 / 超时）：
 *   {ok:false, error:'短中文说明'}，不抛穿；模块开关关闭时由挂载层抛「模块已关闭：skill-tools」。
 */
/** 错误说明里最多保留的字符数（短报错，不把 traceback 整个倒给模型）。 */
const MAX_ERROR_DETAIL = 200;

/** 取一段短说明：多行时取最后一行非空内容，截到 max 字。 */
function shortDetail(value, max = MAX_ERROR_DETAIL) {
  const lines = String(value ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const last = lines.length > 0 ? lines[lines.length - 1] : '';
  return last.length > max ? `${last.slice(0, max)}…` : last;
}

export const MEME_API_BASE = 'https://cnmeme.wiki';
export const DEFAULT_MEME_TIMEOUT_MS = 15000;
export const MEME_MAX_RESULTS = 3;
export const MEME_FALLBACK_NOTE = '梗Wiki 没收录≠不存在；没查到可退萌娘百科/搜索。';

const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: true,
  description: '工具结果（ok=true 时 items 是梗Wiki 条目；失败时 error 是短说明）',
});

/** 把一条 API item 规整成要展示的形状；不是对象就返回 null。 */
function normalizeMemeItem(raw, apiBase) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
  const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
  const title = rawTitle !== '' ? rawTitle : slug;
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  if (title === '' && summary === '') return null;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((tag) => typeof tag === 'string' && tag.trim() !== '').map((tag) => tag.trim())
    : [];
  const url = slug !== '' ? `${apiBase}/entry/${encodeURIComponent(slug)}` : '';
  return { title: title !== '' ? title : '（无标题）', slug, summary, tags, url };
}

function isAbortOrTimeout(error) {
  const name = error?.name;
  return name === 'TimeoutError' || name === 'AbortError' || error?.code === 'ABORT_ERR';
}

/** 把 execute 的返回值渲染成给模型看的短文本（标题/摘要/tags/来源 + 兜底一句）。 */
export function renderMemeLookupOutput(value) {
  if (value === null || typeof value !== 'object') return '梗查询失败。';
  if (value.ok !== true) {
    return typeof value.error === 'string' && value.error !== '' ? value.error : '梗查询失败。';
  }
  const query = typeof value.query === 'string' ? value.query : '';
  const items = Array.isArray(value.items) ? value.items : [];
  const lines = [];
  if (items.length === 0) {
    lines.push(`梗Wiki 没收录「${query}」。`);
  } else {
    lines.push(`梗Wiki 查到 ${items.length} 条（query=「${query}」）：`);
    for (const item of items) {
      lines.push(`- ${item.title}`);
      if (item.summary) lines.push(`  摘要：${item.summary}`);
      if (Array.isArray(item.tags) && item.tags.length > 0) lines.push(`  tags：${item.tags.join('、')}`);
      if (item.url) lines.push(`  来源：${item.url}`);
    }
  }
  lines.push(MEME_FALLBACK_NOTE);
  return lines.join('\n');
}

/**
 * 造 `meme_lookup` 工具定义。
 * @param {object} [options]
 * @param {(url:string, init:object) => Promise<object>} [options.fetch]  fetch 实现（测试注入用；默认 globalThis.fetch）
 * @param {number} [options.timeoutMs] 超时毫秒（默认 15000）
 * @param {string} [options.apiBase] API 基地址（默认 https://cnmeme.wiki；测试可改）
 */
export function buildMemeLookupTool(options = {}) {
  const fetchImpl =
    typeof options.fetch === 'function'
      ? options.fetch
      : typeof globalThis.fetch === 'function'
        ? (url, init) => globalThis.fetch(url, init)
        : null;
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_MEME_TIMEOUT_MS;
  const apiBase =
    typeof options.apiBase === 'string' && options.apiBase.trim() !== ''
      ? options.apiBase.trim().replace(/\/+$/, '')
      : MEME_API_BASE;

  async function execute(args) {
    const query = typeof args?.query === 'string' ? args.query.trim() : '';
    if (query === '') return { ok: false, error: 'query 必填：梗名或用语。' };
    if (fetchImpl === null) return { ok: false, error: '当前环境没有 fetch，查不了梗Wiki。' };

    const url = `${apiBase}/api/v1/public/memes?q=${encodeURIComponent(query)}&limit=5`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'dsh-yanyan' },
        signal: controller.signal,
      });
    } catch (error) {
      if (isAbortOrTimeout(error)) {
        return { ok: false, error: `梗Wiki 查询超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）。` };
      }
      return { ok: false, error: `梗Wiki 请求失败：${shortDetail(error?.message ?? error)}` };
    } finally {
      clearTimeout(timer);
    }

    if (response === null || typeof response !== 'object') {
      return { ok: false, error: '梗Wiki 返回异常。' };
    }
    const status = typeof response.status === 'number' ? response.status : null;
    if (response.ok === false || (status !== null && (status < 200 || status >= 300))) {
      return { ok: false, error: `梗Wiki 返回 HTTP ${status ?? '错误'}。` };
    }
    let data;
    try {
      data = await response.json();
    } catch (error) {
      return { ok: false, error: `梗Wiki 返回不是 JSON：${shortDetail(error?.message ?? error)}` };
    }
    if (data === null || typeof data !== 'object' || !Array.isArray(data.items)) {
      return { ok: false, error: '梗Wiki 返回格式看不懂（没有 items）。' };
    }

    const items = [];
    for (const raw of data.items) {
      const item = normalizeMemeItem(raw, apiBase);
      if (item !== null) items.push(item);
      if (items.length >= MEME_MAX_RESULTS) break;
    }
    return { ok: true, query, count: items.length, items, note: MEME_FALLBACK_NOTE };
  }

  return {
    name: 'meme_lookup',
    description:
      '查梗：梗名/用语 → 梗Wiki 的标题、摘要、tags 与来源链接（1–3 条；没收录会直说）。用前不用读技能。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '梗名或用语（如：打工人）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderMemeLookupOutput(value) }],
    },
    execute,
  };
}
