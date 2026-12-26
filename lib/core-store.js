/**
 * 核心数据层（M1）：条目 / 修改记录 / 垃圾箱 / 索引 / 搜索 / 交接区 / 人物区。
 *
 * 纯 Node ESM，只依赖 node:fs / node:path / node:crypto，**不 import 任何 @deepseek-ai 包**，
 * 也不碰 DSH API——这样单测直接 `node test/core-store.test.mjs` 就能跑。
 *
 * 数据目录（默认 `G:\yanyan-workspace\yanyan-core`，可传别的）：
 *   entries/<id>.json           条目（A/B/C/D 区）
 *   records/<id>.jsonl          修改记录（条目与人物共用，按 id 追写）
 *   trash/<id>.json             软删的条目（原条目 + 删除元数据）
 *   handover/<YYYY-MM-DD>.jsonl 旧交接天库（M3 迁入的 40 条历史；只读保留）
 *   handover/todo.jsonl         待做区（{id:'T1', text, createdAt}；数组顺序=优先级，T 号=下标+1，连续）
 *   handover/daily/<日期>.jsonl 每日（{id, n, text, moment?, span?, at}）
 *   diary/<日期>.jsonl          日记区 · 日记（{id:'J<日期>-NN', n, text, at}；不自动注入）
 *   diary/wish.jsonl            日记区 · 想说池（{id:'W1', text, to?, createdAt}；W 号=优先级，说过就删、后面的号往前补）
 *   people/<id>.json            人物区（一人一条）
 *   counters.json               各区编号水位（条目区不复用；T=当前待做条数）
 *   index.json                  派生索引，可随时 rebuildIndex()
 *
 * 用法（两种，等价）：
 *   const store = initStore(dir);            // 设置模块级活动目录并自动建目录/文件
 *   store.createEntry({ zone: 'A', ... }, { by: 'owner', reason: '...' });
 *   // 或者拿一个独立实例，不影响活动目录：
 *   const store2 = createStore(otherDir);
 *
 * 顶层导出的每个函数都作用于最近一次 initStore(dir) 的目录（没调过就用 DEFAULT_DIR，首次访问时惰性初始化）。
 *
 * 写入：JSON 文件一律先写同目录临时文件再 rename；append 用 appendFileSync。
 * 坏 JSON：读取类 API 跳过坏条目并在返回值上挂**不可枚举**的 `.warnings`（数组），
 *         同时 `getWarnings()` 可取最近一次操作的 warning；不抛错、不崩。
 * 审计：createEntry / updateEntry / softDelete / restore / upsertPerson 必须带非空 by 与 reason。
 *
 * 已知边界：没有跨进程文件锁。原子写保证不会写出半截 JSON，但两个进程**同一瞬间**分配新编号
 * 可能拿到同一个号；同一进程（或串行调用）内不会。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

/** 默认数据目录（与开发计划一致；函数参数可以传别的目录）。 */
export const DEFAULT_DIR = 'G:\\yanyan-workspace\\yanyan-core';

/** 四区：A=每轮 / B=固定位 / C=每X轮 / D=按需。 */
export const ZONES = Object.freeze(['A', 'B', 'C', 'D']);

const ZONE_SET = new Set(ZONES);
const SUBDIRS = Object.freeze(['entries', 'records', 'trash', 'handover', 'handover/daily', 'diary', 'people']);
const ENTRY_ID_RE = /^[A-D][1-9]\d*$/;
/** 人物 id 只允许字母（含中文等 Unicode 字母）、数字、下划线与 `-`，且必须以 `p-` 开头。 */
const PERSON_ID_RE = /^p-[\p{L}\p{N}_-]+$/u;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ENTRY_MUTABLE_FIELDS = Object.freeze(['title', 'body', 'enabled', 'core', 'remind', 'scope', 'keywords']);
const ENTRY_CREATE_FIELDS = Object.freeze(['zone', ...ENTRY_MUTABLE_FIELDS]);
const PERSON_FIELDS = Object.freeze(['name', 'aliases', 'body', 'keywords']);

/** 每个目录最近一次操作的 warning（getWarnings 用）。 */
const lastWarnings = new Map();

function setWarnings(dir, warnings) {
  lastWarnings.set(dir, [...warnings]);
}

function getWarningsFor(dir) {
  return [...(lastWarnings.get(dir) ?? [])];
}

/** 给数组/对象返回结果挂一个不可枚举的 `warnings`（JSON.stringify / 展开不会带上）。 */
function attachWarnings(value, warnings) {
  Object.defineProperty(value, 'warnings', {
    value: [...warnings],
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

function nowIso() {
  return new Date().toISOString();
}

function emptyCounters() {
  return { A: 0, B: 0, C: 0, D: 0 };
}

function isEntryId(id) {
  return typeof id === 'string' && ENTRY_ID_RE.test(id);
}

function isPersonId(id) {
  return typeof id === 'string' && PERSON_ID_RE.test(id);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalDay(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * 把日期统一成 `YYYY-MM-DD`。空/省略 → 今天（本地时区）。
 * `YYYY-MM-DD` 必须真实存在（2026-02-30 会被拒）；带时刻的字符串按本地时区取日期。
 */
function normalizeDay(date) {
  if (date === undefined || date === null || date === '') return formatLocalDay(new Date());
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) throw new Error(`无效日期: ${String(date)}`);
    return formatLocalDay(date);
  }
  if (typeof date === 'number') {
    if (!Number.isFinite(date)) throw new Error(`无效日期: ${String(date)}`);
    return formatLocalDay(new Date(date));
  }
  if (typeof date === 'string') {
    const text = date.trim();
    if (DAY_RE.test(text)) {
      const [y, m, d] = text.split('-').map(Number);
      const probe = new Date(Date.UTC(y, m - 1, d));
      if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
        throw new Error(`无效日期: ${date}`);
      }
      return text;
    }
    const ms = Date.parse(text);
    if (Number.isFinite(ms)) return formatLocalDay(new Date(ms));
    throw new Error(`无效日期: ${date}`);
  }
  throw new Error(`无效日期: ${String(date)}`);
}

/* ------------------------------------------------------------------ *
 * 原子写 / 安全读
 * ------------------------------------------------------------------ */

function writeFileAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 清理失败不掩盖原始异常 */
    }
    throw error;
  }
}

function writeJsonAtomic(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function relLabel(dir, file) {
  return relative(dir, file).replace(/\\/g, '/');
}

/**
 * 读 JSON：缺文件返回 {found:false} 不告警；坏 JSON / 非对象告警并跳过。
 * @returns {{found: boolean, value?: unknown}}
 */
function readJsonFile(file, dir, warnings) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { found: false };
    warnings.push(`读取失败：${relLabel(dir, file)}（${error.message}）`);
    return { found: false };
  }
  try {
    return { found: true, value: JSON.parse(text) };
  } catch (error) {
    warnings.push(`跳过损坏的 JSON：${relLabel(dir, file)}（${error.message}）`);
    return { found: false };
  }
}

/* ------------------------------------------------------------------ *
 * 布局与计数器
 * ------------------------------------------------------------------ */

function countersPath(dir) {
  return join(dir, 'counters.json');
}

function indexPath(dir) {
  return join(dir, 'index.json');
}

function readCounters(dir, warnings) {
  const result = readJsonFile(countersPath(dir), dir, warnings);
  if (!result.found) return emptyCounters();
  if (!isPlainObject(result.value)) {
    warnings.push('counters.json 顶层不是对象，已按 0 处理');
    return emptyCounters();
  }
  const out = emptyCounters();
  for (const zone of ZONES) {
    const raw = result.value[zone];
    if (raw === undefined) continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      warnings.push(`counters.json 的 ${zone} 不是有效数字，已按 0 处理`);
      continue;
    }
    out[zone] = Math.floor(n);
  }
  // 待做区 T 水位（M15 起 = 当前待做条数，不再是历史最大号）。用到了才写进 counters.json；
  // 老文件没有这个键时不补 0，免得改了既有 counters.json 的形状。其它区写计数时会把已有的 T 原样带回去。
  if (result.value.T !== undefined) {
    const t = Number(result.value.T);
    if (!Number.isFinite(t) || t < 0) {
      warnings.push('counters.json 的 T 不是有效数字，已忽略');
    } else {
      out.T = Math.floor(t);
    }
  }
  // 想说池 W（2026-12-22 owner 定：和待做一样编号复用）= 当前想说条数，数组顺序即优先级（W1 最高）。
  // 同样只在用过之后才写进 counters.json。
  if (result.value.W !== undefined) {
    const w = Number(result.value.W);
    if (!Number.isFinite(w) || w < 0) {
      warnings.push('counters.json 的 W 不是有效数字，已忽略');
    } else {
      out.W = Math.floor(w);
    }
  }
  return out;
}

function ensureLayout(dir, warnings) {
  mkdirSync(dir, { recursive: true });
  for (const sub of SUBDIRS) mkdirSync(join(dir, sub), { recursive: true });
  if (!existsSync(countersPath(dir))) {
    writeJsonAtomic(countersPath(dir), emptyCounters());
  } else {
    readCounters(dir, warnings);
  }
  if (!existsSync(indexPath(dir))) {
    writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  }
}

/* ------------------------------------------------------------------ *
 * 条目：校验 / 规范化
 * ------------------------------------------------------------------ */

function normalizeKeywords(value, fallback = []) {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) throw new Error('keywords 必须是字符串数组');
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('keywords 必须是字符串数组');
    const word = item.trim();
    if (word !== '' && !out.includes(word)) out.push(word);
  }
  return out;
}

function normalizeScope(value) {
  if (value === undefined || value === null) return { all: true, sessions: [] };
  if (!isPlainObject(value)) throw new Error('scope 必须是对象');
  if (value.all !== undefined && typeof value.all !== 'boolean') {
    throw new Error('scope.all 必须是布尔值');
  }
  if (value.sessions !== undefined && !Array.isArray(value.sessions)) {
    throw new Error('scope.sessions 必须是字符串数组');
  }
  const sessions = [];
  for (const item of value.sessions ?? []) {
    if (typeof item !== 'string') throw new Error('scope.sessions 必须是字符串数组');
    const session = item.trim();
    if (session !== '' && !sessions.includes(session)) sessions.push(session);
  }
  const all = value.all === undefined ? sessions.length === 0 : value.all;
  if (!all && sessions.length === 0) {
    throw new Error('scope.all=false 时 sessions 不能为空');
  }
  // 全量生效时 sessions 无意义，按契约规范化为空数组
  return all ? { all: true, sessions: [] } : { all: false, sessions };
}

function normalizeRemind(zone, value) {
  if (value !== undefined && value !== null && !isPlainObject(value)) {
    throw new Error('remind 必须是对象');
  }
  const src = isPlainObject(value) ? value : {};
  if (zone === 'A') return { mode: 'every_turn' };
  if (zone === 'D') return { mode: 'on_demand' };
  if (zone === 'B') {
    // B 区按编号排序注入，旧字段 slot 没有语义：不校验、不输出（传了也忽略）
    const atStart = src.atStart === undefined ? true : src.atStart;
    if (typeof atStart !== 'boolean') {
      throw new Error('B 区 remind.atStart 必须是布尔值');
    }
    let watermark = src.watermark === undefined ? null : src.watermark;
    if (watermark !== null) {
      if (typeof watermark === 'string' && watermark.trim() !== '') watermark = Number(watermark);
      if (typeof watermark !== 'number' || !Number.isFinite(watermark) || watermark < 0 || watermark > 100) {
        throw new Error('B 区 remind.watermark 必须是 0–100 的数字或 null');
      }
    }
    return { mode: 'fixed', atStart, watermark };
  }
  // C 区
  let everyX = src.everyX === undefined ? 5 : src.everyX;
  if (typeof everyX === 'string' && everyX.trim() !== '') everyX = Number(everyX);
  if (!Number.isInteger(everyX) || everyX < 1) {
    throw new Error('C 区 remind.everyX 必须是正整数');
  }
  return { mode: 'every_x', everyX };
}

function assertString(value, label) {
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`);
  return value;
}

function requireAudit(opts) {
  if (!isPlainObject(opts)) throw new Error('缺少 { by, reason }');
  const by = typeof opts.by === 'string' ? opts.by.trim() : '';
  if (by === '') throw new Error('by 不能为空');
  if (typeof opts.reason !== 'string' || opts.reason.trim() === '') {
    throw new Error('reason 不能为空');
  }
  return { by, reason: opts.reason.trim() };
}

function diffFields(before, after, fields) {
  const changes = [];
  for (const field of fields) {
    const from = before ? before[field] : null;
    const to = after ? after[field] : null;
    if (JSON.stringify(from) !== JSON.stringify(to)) {
      changes.push({ field, from: cloneValue(from), to: cloneValue(to) });
    }
  }
  return changes;
}

/* ------------------------------------------------------------------ *
 * 条目：读写与扫描
 * ------------------------------------------------------------------ */

function entryPath(dir, id) {
  return join(dir, 'entries', `${id}.json`);
}

function trashPath(dir, id) {
  return join(dir, 'trash', `${id}.json`);
}

function recordsPath(dir, id) {
  return join(dir, 'records', `${id}.jsonl`);
}

function personPath(dir, id) {
  return join(dir, 'people', `${id}.json`);
}

function appendRecord(dir, id, record) {
  mkdirSync(join(dir, 'records'), { recursive: true });
  appendFileSync(recordsPath(dir, id), `${JSON.stringify(record)}\n`, 'utf8');
}

function getEntryIn(dir, id, warnings) {
  if (!isEntryId(id)) return null;
  const result = readJsonFile(entryPath(dir, id), dir, warnings);
  if (!result.found) return null;
  if (!isPlainObject(result.value)) {
    warnings.push(`跳过损坏的条目：entries/${id}.json（顶层不是对象）`);
    return null;
  }
  return result.value;
}

function compareEntries(a, b) {
  const za = ZONES.indexOf(a.zone);
  const zb = ZONES.indexOf(b.zone);
  if (za !== zb) return za - zb;
  const na = Number(String(a.id).slice(1));
  const nb = Number(String(b.id).slice(1));
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return String(a.id).localeCompare(String(b.id));
}

function scanEntries(dir, warnings) {
  const dirPath = join(dir, 'entries');
  let names;
  try {
    names = readdirSync(dirPath);
  } catch (error) {
    if (error && error.code !== 'ENOENT') warnings.push(`读取目录失败：entries（${error.message}）`);
    return [];
  }
  const out = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const result = readJsonFile(join(dirPath, name), dir, warnings);
    if (!result.found) continue;
    if (!isPlainObject(result.value)) {
      warnings.push(`跳过损坏的条目：entries/${name}（顶层不是对象）`);
      continue;
    }
    out.push(result.value);
  }
  out.sort(compareEntries);
  return out;
}

function filterEntries(entries, filter) {
  if (filter === undefined || filter === null) return entries;
  let f = filter;
  if (typeof f === 'string') f = { zone: f };
  if (!isPlainObject(f)) throw new Error('listEntries 的 filter 必须是对象或区字母');
  let zoneSet = null;
  if (f.zone !== undefined) {
    const list = Array.isArray(f.zone) ? f.zone : [f.zone];
    for (const zone of list) {
      if (!ZONE_SET.has(zone)) throw new Error(`未知区: ${String(zone)}（只允许 A/B/C/D）`);
    }
    zoneSet = new Set(list);
  }
  if (f.enabled !== undefined && typeof f.enabled !== 'boolean') {
    throw new Error('filter.enabled 必须是布尔值');
  }
  if (f.core !== undefined && typeof f.core !== 'boolean') {
    throw new Error('filter.core 必须是布尔值');
  }
  const session = f.session ?? f.sessionId;
  if (session !== undefined && typeof session !== 'string') {
    throw new Error('filter.session 必须是字符串');
  }
  if (f.keyword !== undefined && typeof f.keyword !== 'string') {
    throw new Error('filter.keyword 必须是字符串');
  }
  const q = f.query ?? f.q;
  if (q !== undefined && typeof q !== 'string') throw new Error('filter.query 必须是字符串');
  const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
  const keyword = typeof f.keyword === 'string' ? f.keyword.trim().toLowerCase() : '';

  return entries.filter((entry) => {
    if (zoneSet && !zoneSet.has(entry.zone)) return false;
    if (f.enabled !== undefined && (entry.enabled !== false) !== f.enabled) return false;
    // core 是条目标记（true=核心条文），和 zone（什么时候注入）是两个维度；老条目没这个字段按 false 算
    if (f.core !== undefined && (entry.core === true) !== f.core) return false;
    if (typeof session === 'string' && session.trim() !== '') {
      const scope = isPlainObject(entry.scope) ? entry.scope : { all: true };
      if (scope.all === false) {
        const sessions = Array.isArray(scope.sessions) ? scope.sessions : [];
        if (!sessions.includes(session.trim())) return false;
      }
    }
    if (keyword !== '') {
      const keywords = Array.isArray(entry.keywords) ? entry.keywords : [];
      if (!keywords.some((k) => String(k).toLowerCase() === keyword)) return false;
    }
    if (needle !== '') {
      const hay = [
        entry.title,
        entry.body,
        ...(Array.isArray(entry.keywords) ? entry.keywords : []),
      ].map((v) => String(v ?? '').toLowerCase());
      if (!hay.some((v) => v.includes(needle))) return false;
    }
    return true;
  });
}

function listEntriesIn(dir, filter) {
  const warnings = [];
  ensureLayout(dir, warnings);
  let entries = scanEntries(dir, warnings);
  entries = filterEntries(entries, filter);
  setWarnings(dir, warnings);
  return attachWarnings(entries, warnings);
}

function getEntryInner(dir, id) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const entry = getEntryIn(dir, id, warnings);
  setWarnings(dir, warnings);
  return entry;
}

/* ------------------------------------------------------------------ *
 * 编号：counters + 三处文件扫描取大
 * ------------------------------------------------------------------ */

function readIdBasenames(dirPath, suffix, warnings, label) {
  let names;
  try {
    names = readdirSync(dirPath);
  } catch (error) {
    if (error && error.code !== 'ENOENT') warnings.push(`读取目录失败：${label}（${error.message}）`);
    return [];
  }
  return names.filter((n) => n.endsWith(suffix)).map((n) => n.slice(0, -suffix.length));
}

/** 扫 entries/、trash/、records/ 的文件名（不解析 JSON，坏文件里的编号也算已用过）。 */
function highestUsedNumber(dir, zone, warnings) {
  let max = 0;
  for (const base of readIdBasenames(join(dir, 'entries'), '.json', warnings, 'entries')) {
    if (base.startsWith(zone) && isEntryId(base)) max = Math.max(max, Number(base.slice(1)));
  }
  for (const base of readIdBasenames(join(dir, 'trash'), '.json', warnings, 'trash')) {
    if (base.startsWith(zone) && isEntryId(base)) max = Math.max(max, Number(base.slice(1)));
  }
  for (const base of readIdBasenames(join(dir, 'records'), '.jsonl', warnings, 'records')) {
    if (base.startsWith(zone) && isEntryId(base)) max = Math.max(max, Number(base.slice(1)));
  }
  return max;
}

function nextIdIn(dir, zone, warnings) {
  if (!ZONE_SET.has(zone)) throw new Error(`未知区: ${String(zone)}（只允许 A/B/C/D）`);
  const counters = readCounters(dir, warnings);
  const max = Math.max(counters[zone] ?? 0, highestUsedNumber(dir, zone, warnings));
  const next = max + 1;
  counters[zone] = next;
  writeJsonAtomic(countersPath(dir), counters);
  return `${zone}${next}`;
}

function nextIdPublic(dir, zone) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const id = nextIdIn(dir, zone, warnings);
  setWarnings(dir, warnings);
  return id;
}

function bumpCounter(dir, id, warnings) {
  const zone = id[0];
  const n = Number(id.slice(1));
  const counters = readCounters(dir, warnings);
  if ((counters[zone] ?? 0) < n) {
    counters[zone] = n;
    writeJsonAtomic(countersPath(dir), counters);
  }
}

function entryIdUsed(dir, id) {
  return existsSync(entryPath(dir, id)) || existsSync(trashPath(dir, id)) || existsSync(recordsPath(dir, id));
}

/* ------------------------------------------------------------------ *
 * 条目 CRUD
 * ------------------------------------------------------------------ */

function createEntryIn(dir, data, opts) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const { by, reason } = requireAudit(opts);
  if (!isPlainObject(data)) throw new Error('createEntry 需要条目对象');
  const zone = data.zone;
  if (!ZONE_SET.has(zone)) throw new Error(`未知区: ${String(zone)}（只允许 A/B/C/D）`);

  // 先校验完再分配编号：参数非法不应该把编号水位推高
  const title = data.title === undefined ? '' : assertString(data.title, 'title');
  const body = data.body === undefined ? '' : assertString(data.body, 'body');
  if (data.enabled !== undefined && typeof data.enabled !== 'boolean') {
    throw new Error('enabled 必须是布尔值');
  }
  const enabled = data.enabled === undefined ? true : data.enabled;
  // 核心条目标记：只有 core:true 才算核心；不传 = 不是核心（提醒/说明/记录层）
  if (data.core !== undefined && typeof data.core !== 'boolean') {
    throw new Error('core 必须是布尔值');
  }
  const core = data.core === true;
  const remind = normalizeRemind(zone, data.remind);
  const scope = normalizeScope(data.scope);
  const keywords = normalizeKeywords(data.keywords);
  const now = nowIso();
  const createdAt =
    typeof data.createdAt === 'string' && data.createdAt.trim() !== '' ? data.createdAt : now;

  let id;
  let allocated = false;
  if (data.id !== undefined && data.id !== null && data.id !== '') {
    if (!isEntryId(data.id)) throw new Error(`无效条目编号: ${String(data.id)}`);
    if (data.id[0] !== zone) throw new Error(`编号 ${data.id} 与区 ${zone} 不一致`);
    const counters = readCounters(dir, warnings);
    const highest = Math.max(counters[zone] ?? 0, highestUsedNumber(dir, zone, warnings));
    if (Number(data.id.slice(1)) <= highest || entryIdUsed(dir, data.id)) {
      throw new Error(`编号已存在或已分配，不能复用: ${data.id}`);
    }
    id = data.id;
  } else {
    id = nextIdIn(dir, zone, warnings);
    allocated = true;
  }

  const entry = {
    id,
    zone,
    title,
    body,
    enabled,
    core,
    remind,
    scope,
    keywords,
    createdAt,
    updatedAt: now,
  };

  writeJsonAtomic(entryPath(dir, id), entry);
  if (!allocated) bumpCounter(dir, id, warnings);
  const changes = ENTRY_CREATE_FIELDS.map((field) => ({
    field,
    from: null,
    to: cloneValue(entry[field]),
  }));
  appendRecord(dir, id, { at: now, by, reason, changes });
  writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  setWarnings(dir, warnings);
  return entry;
}

function updateEntryIn(dir, id, patch, opts) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const { by, reason } = requireAudit(opts);
  if (!isEntryId(id)) throw new Error(`无效条目编号: ${String(id)}`);
  const existing = getEntryIn(dir, id, warnings);
  if (!existing) {
    if (existsSync(entryPath(dir, id))) {
      setWarnings(dir, warnings);
      throw new Error(`条目文件损坏: ${id}`);
    }
    throw new Error(`条目不存在: ${id}`);
  }
  if (!isPlainObject(patch)) throw new Error('updateEntry 的 patch 必须是对象');
  for (const key of Object.keys(patch)) {
    if (['id', 'zone', 'createdAt', 'updatedAt'].includes(key)) {
      throw new Error(`不允许修改字段: ${key}`);
    }
    if (!ENTRY_MUTABLE_FIELDS.includes(key)) throw new Error(`未知字段: ${key}`);
  }

  const next = { ...existing };
  const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
  if (has('title')) next.title = assertString(patch.title, 'title');
  if (has('body')) next.body = assertString(patch.body, 'body');
  if (has('enabled')) {
    if (typeof patch.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
    next.enabled = patch.enabled;
  }
  if (has('core')) {
    if (typeof patch.core !== 'boolean') throw new Error('core 必须是布尔值');
    next.core = patch.core;
  }
  if (has('keywords')) next.keywords = normalizeKeywords(patch.keywords);
  if (has('scope')) next.scope = normalizeScope(patch.scope);
  if (has('remind')) {
    if (!isPlainObject(patch.remind)) throw new Error('remind 必须是对象');
    next.remind = normalizeRemind(existing.zone, { ...existing.remind, ...patch.remind });
  }

  const changes = diffFields(existing, next, ENTRY_MUTABLE_FIELDS);
  const now = nowIso();
  if (changes.length > 0) {
    next.updatedAt = now;
    writeJsonAtomic(entryPath(dir, id), next);
    appendRecord(dir, id, { at: now, by, reason, changes });
    writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  } else {
    // 契约：每次 updateEntry 都写记录；没改任何字段时 changes 为空，文件与 updatedAt 不动
    appendRecord(dir, id, { at: now, by, reason, changes: [] });
  }
  setWarnings(dir, warnings);
  return next;
}

function softDeleteIn(dir, id, opts) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const { by, reason } = requireAudit(opts);
  if (!isEntryId(id)) throw new Error(`无效条目编号: ${String(id)}`);
  const entry = getEntryIn(dir, id, warnings);
  if (!entry) {
    if (existsSync(entryPath(dir, id))) {
      setWarnings(dir, warnings);
      throw new Error(`条目文件损坏: ${id}`);
    }
    if (existsSync(trashPath(dir, id))) throw new Error(`条目已在垃圾箱: ${id}`);
    throw new Error(`条目不存在: ${id}`);
  }
  if (existsSync(trashPath(dir, id))) throw new Error(`垃圾箱已有同编号条目: ${id}`);

  const now = nowIso();
  const trashed = {
    ...entry,
    deletedAt: now,
    deletedFrom: entry.zone,
    deletedBy: by,
    deleteReason: reason,
  };
  writeJsonAtomic(trashPath(dir, id), trashed);
  try {
    unlinkSync(entryPath(dir, id));
  } catch (error) {
    // 回滚：否则 entries 与 trash 同时存在同编号，后续恢复会卡死
    try {
      unlinkSync(trashPath(dir, id));
    } catch {
      /* 尽力而为 */
    }
    throw error;
  }
  const changes = [
    { field: 'deletedAt', from: null, to: now },
    { field: 'deletedFrom', from: null, to: entry.zone },
    { field: 'deletedBy', from: null, to: by },
    { field: 'deleteReason', from: null, to: reason },
  ];
  appendRecord(dir, id, { at: now, by, reason, changes });
  writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  setWarnings(dir, warnings);
  return trashed;
}

function restoreIn(dir, id, opts) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const { by, reason } = requireAudit(opts);
  if (!isEntryId(id)) throw new Error(`无效条目编号: ${String(id)}`);
  const result = readJsonFile(trashPath(dir, id), dir, warnings);
  if (!result.found) {
    if (existsSync(trashPath(dir, id))) {
      setWarnings(dir, warnings);
      throw new Error(`垃圾箱条目损坏: ${id}`);
    }
    if (existsSync(entryPath(dir, id))) throw new Error(`条目不在垃圾箱: ${id}`);
    throw new Error(`垃圾箱中没有条目: ${id}`);
  }
  if (!isPlainObject(result.value)) throw new Error(`垃圾箱条目损坏: ${id}`);
  if (existsSync(entryPath(dir, id))) throw new Error(`entries 已有同编号条目，不能恢复: ${id}`);

  const trashed = result.value;
  const restored = { ...trashed };
  const changes = [];
  for (const field of ['deletedAt', 'deletedFrom', 'deletedBy', 'deleteReason']) {
    if (Object.prototype.hasOwnProperty.call(trashed, field)) {
      changes.push({ field, from: trashed[field], to: null });
      delete restored[field];
    }
  }
  const now = nowIso();
  restored.updatedAt = now;
  writeJsonAtomic(entryPath(dir, id), restored);
  try {
    unlinkSync(trashPath(dir, id));
  } catch (error) {
    try {
      unlinkSync(entryPath(dir, id));
    } catch {
      /* 尽力而为 */
    }
    throw error;
  }
  appendRecord(dir, id, { at: now, by, reason, changes });
  writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  setWarnings(dir, warnings);
  return restored;
}

function listTrashIn(dir) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const dirPath = join(dir, 'trash');
  let names = [];
  try {
    names = readdirSync(dirPath);
  } catch (error) {
    if (error && error.code !== 'ENOENT') warnings.push(`读取目录失败：trash（${error.message}）`);
  }
  const out = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const result = readJsonFile(join(dirPath, name), dir, warnings);
    if (!result.found) continue;
    if (!isPlainObject(result.value)) {
      warnings.push(`跳过损坏的垃圾箱条目：trash/${name}（顶层不是对象）`);
      continue;
    }
    out.push(result.value);
  }
  out.sort(compareEntries);
  setWarnings(dir, warnings);
  return attachWarnings(out, warnings);
}

function readRecordsIn(dir, id) {
  const warnings = [];
  ensureLayout(dir, warnings);
  if (!isEntryId(id) && !isPersonId(id)) {
    setWarnings(dir, warnings);
    return attachWarnings([], warnings);
  }
  const file = recordsPath(dir, id);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      warnings.push(`读取失败：records/${id}.jsonl（${error.message}）`);
    }
    setWarnings(dir, warnings);
    return attachWarnings([], warnings);
  }
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (isPlainObject(parsed)) out.push(parsed);
      else warnings.push(`跳过损坏的记录行：records/${id}.jsonl:${i + 1}（顶层不是对象）`);
    } catch (error) {
      warnings.push(`跳过损坏的记录行：records/${id}.jsonl:${i + 1}（${error.message}）`);
    }
  }
  setWarnings(dir, warnings);
  return attachWarnings(out, warnings);
}

/* ------------------------------------------------------------------ *
 * 索引
 * ------------------------------------------------------------------ */

function scanPeople(dir, warnings) {
  const dirPath = join(dir, 'people');
  let names = [];
  try {
    names = readdirSync(dirPath);
  } catch (error) {
    if (error && error.code !== 'ENOENT') warnings.push(`读取目录失败：people（${error.message}）`);
  }
  const out = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const result = readJsonFile(join(dirPath, name), dir, warnings);
    if (!result.found) continue;
    if (!isPlainObject(result.value)) {
      warnings.push(`跳过损坏的人物：people/${name}（顶层不是对象）`);
      continue;
    }
    out.push(result.value);
  }
  out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return out;
}

function handoverDirPath(dir) {
  return join(dir, 'handover');
}

function handoverDailyDirPath(dir) {
  return join(dir, 'handover', 'daily');
}

function handoverTodoPath(dir) {
  return join(dir, 'handover', 'todo.jsonl');
}

function handoverDayFiles(dir) {
  let names = [];
  try {
    names = readdirSync(handoverDirPath(dir));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.jsonl') && DAY_RE.test(n.slice(0, -'.jsonl'.length)))
    .map((n) => n.slice(0, -'.jsonl'.length))
    .sort();
}

function handoverDailyFiles(dir) {
  let names = [];
  try {
    names = readdirSync(handoverDailyDirPath(dir));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.jsonl') && DAY_RE.test(n.slice(0, -'.jsonl'.length)))
    .map((n) => n.slice(0, -'.jsonl'.length))
    .sort();
}

/** 给读出来的数组挂上不可枚举的 lineCount（坏行也占号，下次追加不能复用它后面的号）。 */
function withLineCount(items, lineCount) {
  Object.defineProperty(items, 'lineCount', {
    value: lineCount,
    enumerable: false,
    configurable: true,
  });
  return items;
}

/**
 * 读一个 JSONL：缺文件 → 空数组；坏 JSON / 顶层不是对象 → 记 warning 并跳过。
 * 返回的数组带不可枚举的 `lineCount`（非空行数，含坏行）。
 */
function readJsonlObjects(file, label, warnings) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      warnings.push(`读取失败：${label}（${error.message}）`);
    }
    return withLineCount([], 0);
  }
  const items = [];
  let lineCount = 0;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue;
    lineCount += 1;
    try {
      const parsed = JSON.parse(lines[i]);
      if (!isPlainObject(parsed)) {
        warnings.push(`跳过损坏的行：${label}:${i + 1}（顶层不是对象）`);
        continue;
      }
      items.push(parsed);
    } catch (error) {
      warnings.push(`跳过损坏的行：${label}:${i + 1}（${error.message}）`);
    }
  }
  return withLineCount(items, lineCount);
}

function readHandoverDay(dir, day, warnings) {
  const items = readJsonlObjects(join(handoverDirPath(dir), `${day}.jsonl`), `handover/${day}.jsonl`, warnings);
  // 旧天库每条自带 date；坏数据缺了就在读的时候补上，给 appendHandover 兜底
  for (const item of items) if (typeof item.date !== 'string') item.date = day;
  return items;
}

function readHandoverDaily(dir, day, warnings) {
  return readJsonlObjects(
    join(handoverDailyDirPath(dir), `${day}.jsonl`),
    `handover/daily/${day}.jsonl`,
    warnings,
  );
}

function readTodo(dir, warnings) {
  return readJsonlObjects(handoverTodoPath(dir), 'handover/todo.jsonl', warnings);
}

/** 追加一行 JSONL（文件可能没有结尾换行，先补一个）。 */
function appendJsonlLine(file, item) {
  let existing = '';
  try {
    existing = readFileSync(file, 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  mkdirSync(dirname(file), { recursive: true });
  const prefix = existing !== '' && !existing.endsWith('\n') ? '\n' : '';
  appendFileSync(file, `${prefix}${JSON.stringify(item)}\n`, 'utf8');
}

/** 整份 JSONL 原子重写（删除一条时用）。 */
function writeJsonlAtomic(file, items) {
  const text = items.map((item) => JSON.stringify(item)).join('\n');
  writeFileAtomic(file, text === '' ? '' : `${text}\n`);
}

function buildIndex(dir, warnings) {
  const entries = scanEntries(dir, warnings);
  const zones = { A: [], B: [], C: [], D: [] };
  const keywordMap = new Map();
  for (const entry of entries) {
    if (!Object.prototype.hasOwnProperty.call(zones, entry.zone)) {
      warnings.push(`索引跳过 zone 非法的条目：${String(entry.id)}（zone=${String(entry.zone)}）`);
      continue;
    }
    const keywords = Array.isArray(entry.keywords) ? entry.keywords : [];
    zones[entry.zone].push({
      id: entry.id,
      title: typeof entry.title === 'string' ? entry.title : '',
      keywords: [...keywords],
      enabled: entry.enabled !== false,
    });
    for (const word of keywords) {
      if (typeof word !== 'string' || word === '') continue;
      const ids = keywordMap.get(word) ?? [];
      if (!ids.includes(entry.id)) ids.push(entry.id);
      keywordMap.set(word, ids);
    }
  }
  // Object.fromEntries 走 CreateDataProperty，关键词即便叫 __proto__ 也不会改原型
  const keywords = Object.fromEntries(
    [...keywordMap.keys()].sort().map((word) => [word, keywordMap.get(word)]),
  );
  const people = scanPeople(dir, warnings).map((person) => ({
    id: person.id,
    name: typeof person.name === 'string' ? person.name : '',
    aliases: Array.isArray(person.aliases) ? person.aliases : [],
    keywords: Array.isArray(person.keywords) ? person.keywords : [],
  }));
  const handover = {};
  for (const day of handoverDayFiles(dir)) {
    handover[day] = readHandoverDay(dir, day, warnings).length;
  }
  const daily = {};
  for (const day of handoverDailyFiles(dir)) {
    daily[day] = readHandoverDaily(dir, day, warnings).length;
  }
  const todo = readTodo(dir, warnings).length;
  const diary = {};
  for (const day of diaryDayFiles(dir)) {
    diary[day] = readDiaryDay(dir, day, warnings).length;
  }
  const wish = readWish(dir, warnings).length;
  return { updatedAt: nowIso(), zones, keywords, people, handover, daily, todo, diary, wish };
}

function rebuildIndexIn(dir) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const index = buildIndex(dir, warnings);
  writeJsonAtomic(indexPath(dir), index);
  setWarnings(dir, warnings);
  return attachWarnings(index, warnings);
}

function readIndexIn(dir) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const result = readJsonFile(indexPath(dir), dir, warnings);
  if (!result.found || !isPlainObject(result.value)) {
    if (result.found) warnings.push('index.json 顶层不是对象，已重建');
    const index = buildIndex(dir, warnings);
    writeJsonAtomic(indexPath(dir), index);
    setWarnings(dir, warnings);
    return attachWarnings(index, warnings);
  }
  setWarnings(dir, warnings);
  return result.value;
}

/* ------------------------------------------------------------------ *
 * 搜索
 * ------------------------------------------------------------------ */

function makeSnippet(text, q) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat === '') return '';
  const at = flat.toLowerCase().indexOf(q);
  if (at === -1) return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
  const start = Math.max(0, at - 40);
  const end = Math.min(flat.length, at + q.length + 80);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

const SEARCH_WHERE = new Map([
  ['all', 'all'],
  ['entries', 'entry'],
  ['entry', 'entry'],
  ['handover', 'handover'],
  ['handovers', 'handover'],
  ['people', 'person'],
  ['person', 'person'],
  ['diary', 'diary'],
  ['diaries', 'diary'],
]);

function searchIn(dir, query, opts) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const options = isPlainObject(opts) ? opts : {};
  const whereRaw = options.where === undefined ? 'all' : String(options.where).toLowerCase();
  const where = SEARCH_WHERE.get(whereRaw);
  if (!where) {
    throw new Error(`where 只能是 entries/handover/people/diary/all，收到: ${String(options.where)}`);
  }
  const rawLimit = options.limit === undefined ? 20 : Number(options.limit);
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 20;
  const q = String(query ?? '').trim().toLowerCase();
  if (q === '') {
    setWarnings(dir, warnings);
    return attachWarnings([], warnings);
  }

  const results = [];
  const wantEntry = where === 'all' || where === 'entry';
  const wantHandover = where === 'all' || where === 'handover';
  const wantPerson = where === 'all' || where === 'person';
  const wantDiary = where === 'all' || where === 'diary';

  if (wantEntry) {
    for (const entry of scanEntries(dir, warnings)) {
      const title = typeof entry.title === 'string' ? entry.title : '';
      const body = typeof entry.body === 'string' ? entry.body : '';
      const keywords = Array.isArray(entry.keywords) ? entry.keywords.map((k) => String(k)) : [];
      const titleHit = title.toLowerCase().includes(q);
      const bodyHit = body.toLowerCase().includes(q);
      const keywordHit = keywords.some((k) => k.toLowerCase().includes(q));
      const score = (titleHit ? 10 : 0) + (keywordHit ? 6 : 0) + (bodyHit ? 3 : 0);
      if (score === 0) continue;
      results.push({
        type: 'entry',
        id: entry.id,
        title,
        snippet: makeSnippet(bodyHit ? body : title, q),
        zone: entry.zone,
        core: entry.core === true,
        score,
      });
    }
  }

  if (wantHandover) {
    // 旧天库（M3 迁入的历史 40 条）
    for (const day of handoverDayFiles(dir)) {
      for (const item of readHandoverDay(dir, day, warnings)) {
        const title = typeof item.title === 'string' ? item.title : '';
        const text = typeof item.text === 'string' ? item.text : '';
        const titleHit = title.toLowerCase().includes(q);
        const textHit = text.toLowerCase().includes(q);
        const score = (titleHit ? 8 : 0) + (textHit ? 3 : 0);
        if (score === 0) continue;
        results.push({
          type: 'handover',
          kind: 'legacy',
          id: item.id,
          title,
          snippet: makeSnippet(textHit ? text : title, q),
          date: item.date ?? day,
          score,
        });
      }
    }
    // 每日（M6）：text / moment（那一刻）/ span（时段）都可搜；搜「那一刻」只命中带 moment 的条目
    for (const day of handoverDailyFiles(dir)) {
      for (const item of readHandoverDaily(dir, day, warnings)) {
        const text = typeof item.text === 'string' ? item.text : '';
        const moment = typeof item.moment === 'string' ? item.moment : '';
        const span = typeof item.span === 'string' ? item.span : '';
        const momentText = moment === '' ? '' : `那一刻：${moment}`;
        const textHit = text.toLowerCase().includes(q);
        const momentHit = momentText !== '' && momentText.toLowerCase().includes(q);
        const spanHit = span !== '' && span.toLowerCase().includes(q);
        const score = (textHit ? 5 : 0) + (momentHit ? 4 : 0) + (spanHit ? 2 : 0);
        if (score === 0) continue;
        const hitSource = textHit ? text : momentHit ? momentText : span;
        const shortTitle = text.replace(/\s+/g, ' ').trim();
        results.push({
          type: 'handover',
          kind: 'daily',
          id: item.id,
          title: shortTitle.length > 60 ? `${shortTitle.slice(0, 60)}…` : shortTitle,
          snippet: makeSnippet(hitSource, q),
          date: day,
          n: item.n,
          ...(moment !== '' ? { moment } : {}),
          ...(span !== '' ? { span } : {}),
          score,
        });
      }
    }
    // 待做区（M6）：正文或编号可搜（编号命中给高分，方便 core_search T2 直接找）
    for (const item of readTodo(dir, warnings)) {
      const text = typeof item.text === 'string' ? item.text : '';
      const id = typeof item.id === 'string' ? item.id : '';
      const textHit = text.toLowerCase().includes(q);
      const idHit = id.toLowerCase().includes(q);
      const score = (textHit ? 5 : 0) + (idHit ? 8 : 0);
      if (score === 0) continue;
      const shortTitle = text.replace(/\s+/g, ' ').trim();
      results.push({
        type: 'handover',
        kind: 'todo',
        id,
        title: shortTitle.length > 60 ? `${shortTitle.slice(0, 60)}…` : shortTitle,
        snippet: makeSnippet(textHit ? text : id, q),
        ...(typeof item.createdAt === 'string' ? { createdAt: item.createdAt } : {}),
        score,
      });
    }
  }

  if (wantDiary) {
    // 日记区 · 日记：按天分文件，正文与编号都可搜
    for (const day of diaryDayFiles(dir)) {
      for (const item of readDiaryDay(dir, day, warnings)) {
        const text = typeof item.text === 'string' ? item.text : '';
        const id = typeof item.id === 'string' ? item.id : '';
        const textHit = text.toLowerCase().includes(q);
        const idHit = id.toLowerCase().includes(q);
        const score = (textHit ? 5 : 0) + (idHit ? 8 : 0);
        if (score === 0) continue;
        const shortTitle = text.replace(/\s+/g, ' ').trim();
        results.push({
          type: 'diary',
          kind: 'daily',
          id,
          title: shortTitle.length > 60 ? `${shortTitle.slice(0, 60)}…` : shortTitle,
          snippet: makeSnippet(textHit ? text : id, q),
          date: day,
          n: item.n,
          score,
        });
      }
    }
    // 日记区 · 想说池：text / to / 编号都可搜
    for (const item of readWish(dir, warnings)) {
      const text = typeof item.text === 'string' ? item.text : '';
      const to = typeof item.to === 'string' ? item.to : '';
      const id = typeof item.id === 'string' ? item.id : '';
      const textHit = text.toLowerCase().includes(q);
      const toHit = to !== '' && to.toLowerCase().includes(q);
      const idHit = id.toLowerCase().includes(q);
      const score = (textHit ? 5 : 0) + (toHit ? 3 : 0) + (idHit ? 8 : 0);
      if (score === 0) continue;
      const shortTitle = text.replace(/\s+/g, ' ').trim();
      results.push({
        type: 'diary',
        kind: 'wish',
        id,
        title: shortTitle.length > 60 ? `${shortTitle.slice(0, 60)}…` : shortTitle,
        snippet: makeSnippet(textHit ? text : toHit ? to : id, q),
        ...(typeof item.createdAt === 'string' ? { createdAt: item.createdAt } : {}),
        ...(to !== '' ? { to } : {}),
        score,
      });
    }
  }

  if (wantPerson) {
    for (const person of scanPeople(dir, warnings)) {
      const name = typeof person.name === 'string' ? person.name : '';
      const aliases = Array.isArray(person.aliases) ? person.aliases.map((a) => String(a)) : [];
      const keywords = Array.isArray(person.keywords) ? person.keywords.map((k) => String(k)) : [];
      const body = typeof person.body === 'string' ? person.body : '';
      const nameHit = name.toLowerCase().includes(q);
      const aliasHit = aliases.some((a) => a.toLowerCase().includes(q));
      const keywordHit = keywords.some((k) => k.toLowerCase().includes(q));
      const bodyHit = body.toLowerCase().includes(q);
      const score =
        (nameHit ? 10 : 0) + (aliasHit ? 6 : 0) + (keywordHit ? 5 : 0) + (bodyHit ? 3 : 0);
      if (score === 0) continue;
      const snippetSource = bodyHit
        ? body
        : nameHit
          ? name
          : aliasHit
            ? aliases.join(' / ')
            : keywords.join(' / ');
      results.push({
        type: 'person',
        id: person.id,
        title: name,
        snippet: makeSnippet(snippetSource, q),
        score,
      });
    }
  }

  const typeOrder = { entry: 0, handover: 1, diary: 1, person: 2 };
  results.sort(
    (a, b) =>
      (b.score ?? 0) - (a.score ?? 0) ||
      (typeOrder[a.type] ?? 9) - (typeOrder[b.type] ?? 9) ||
      String(a.id).localeCompare(String(b.id)),
  );
  setWarnings(dir, warnings);
  return attachWarnings(results.slice(0, limit), warnings);
}

/* ------------------------------------------------------------------ *
 * 交接区
 * ------------------------------------------------------------------ */

function appendHandoverIn(dir, date, payload) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const day = normalizeDay(date);
  if (!isPlainObject(payload)) throw new Error('appendHandover 需要 { title, text, session, at }');
  const title = assertString(payload.title === undefined ? '' : payload.title, 'title');
  if (title.trim() === '') throw new Error('title 不能为空');
  const text = assertString(payload.text === undefined ? '' : payload.text, 'text');
  let session = null;
  if (payload.session !== undefined && payload.session !== null) {
    if (typeof payload.session !== 'string') throw new Error('session 必须是字符串');
    session = payload.session;
  }
  let at;
  if (payload.at === undefined || payload.at === null || payload.at === '') {
    at = nowIso();
  } else if (typeof payload.at === 'string') {
    if (!Number.isFinite(Date.parse(payload.at))) throw new Error(`at 不是有效时间: ${payload.at}`);
    at = payload.at;
  } else if (payload.at instanceof Date || typeof payload.at === 'number') {
    const when = payload.at instanceof Date ? payload.at : new Date(payload.at);
    if (Number.isNaN(when.getTime())) throw new Error(`at 不是有效时间: ${String(payload.at)}`);
    at = when.toISOString();
  } else {
    throw new Error('at 必须是 ISO 时间字符串');
  }

  const previousItems = readHandoverDay(dir, day, warnings);
  // 坏行也要占号：否则一条坏行后 append 可能再发同一个 NN
  let maxNumber = previousItems.lineCount ?? previousItems.length;
  for (const item of previousItems) {
    const match = typeof item.id === 'string' ? new RegExp(`^${day}-(\\d+)$`).exec(item.id) : null;
    if (match) maxNumber = Math.max(maxNumber, Number(match[1]));
  }
  const id = `${day}-${String(maxNumber + 1).padStart(2, '0')}`;
  const item = { id, date: day, title, text, session, at };

  mkdirSync(handoverDirPath(dir), { recursive: true });
  const file = join(handoverDirPath(dir), `${day}.jsonl`);
  let existing = '';
  try {
    existing = readFileSync(file, 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  const prefix = existing !== '' && !existing.endsWith('\n') ? '\n' : '';
  appendFileSync(file, `${prefix}${JSON.stringify(item)}\n`, 'utf8');
  writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  setWarnings(dir, warnings);
  return item;
}

function listHandoversIn(dir, date) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const days = date === undefined || date === null || date === '' ? handoverDayFiles(dir) : [normalizeDay(date)];
  const out = [];
  for (const day of days) {
    for (const item of readHandoverDay(dir, day, warnings)) out.push(item);
  }
  setWarnings(dir, warnings);
  return attachWarnings(out, warnings);
}

/* ------------------------------------------------------------------ *
 * 交接区新版（M6）：待做区 todo.jsonl + 每日 daily/<日期>.jsonl
 * ------------------------------------------------------------------ */

const TODO_ID_RE = /^T[1-9]\d*$/;

function isTodoId(id) {
  return typeof id === 'string' && TODO_ID_RE.test(id);
}

/**
 * M15：待做编号 = 优先级。数组顺序即优先级顺序（下标 0 最高），
 * id 一律按位置重写为 T1..Tn；其它字段原样保留。纯函数，不改传入对象，返回新数组。
 */
export function renumberTodo(items) {
  return items.map((item, index) => ({ ...item, id: `T${index + 1}` }));
}

/** M15：opts.position 按 1 起算（1=最前）；省略/null→末尾；数值越界夹到 [1, n+1]。 */
function resolveTodoPosition(position, length) {
  if (position === undefined || position === null) return length;
  if (typeof position !== 'number' || !Number.isFinite(position)) {
    throw new Error('position 必须是正整数（1=最前；省略=末尾）');
  }
  const n = Math.trunc(position);
  if (n < 1) return 0;
  if (n > length) return length;
  return n - 1;
}

/** 写完待做后对齐派生数据：counters.T = 当前条数，index 重建（含 daily/todo 计数）。 */
function writeTodoCountersAndIndex(dir, count, warnings) {
  const counters = readCounters(dir, warnings);
  counters.T = count;
  writeJsonAtomic(countersPath(dir), counters);
  writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
}

/** text/正文：必须是字符串，去掉首尾空白后非空。 */
function requireText(value, label = 'text') {
  const text = assertString(value, label);
  if (text.trim() === '') throw new Error(`${label} 不能为空`);
  return text.trim();
}

/** 可选文本字段（moment / span）：undefined/null/空白 → 省略；非字符串 → 报错。 */
function optionalText(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`);
  const text = value.trim();
  return text === '' ? undefined : text;
}

function listTodoIn(dir) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const items = [...readTodo(dir, warnings)];
  setWarnings(dir, warnings);
  return attachWarnings(items, warnings);
}

function addTodoIn(dir, text, opts) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const clean = requireText(text, 'text');
  const options = opts === undefined || opts === null ? {} : opts;
  if (!isPlainObject(options)) throw new Error('addTodo 的第二个参数必须是对象');
  const items = [...readTodo(dir, warnings)];
  const at = resolveTodoPosition(options.position, items.length);
  const now = nowIso();
  // 默认追加且现有编号已经连续：直接 append，坏行原样留着（不让新增顺手删掉坏数据）。
  if (at === items.length && items.every((item, index) => item?.id === `T${index + 1}`)) {
    const item = { id: `T${items.length + 1}`, text: clean, createdAt: now };
    appendJsonlLine(handoverTodoPath(dir), item);
    writeTodoCountersAndIndex(dir, items.length + 1, warnings);
    setWarnings(dir, warnings);
    return item;
  }
  // 插队（或旧数据有空号）：整份按新顺序重写并重编号，新项的号 = 插入位置 + 1。
  const item = { id: '', text: clean, createdAt: now };
  items.splice(at, 0, item);
  const renumbered = renumberTodo(items);
  writeJsonlAtomic(handoverTodoPath(dir), renumbered);
  writeTodoCountersAndIndex(dir, renumbered.length, warnings);
  setWarnings(dir, warnings);
  return renumbered[at];
}

function removeTodoIn(dir, id) {
  const warnings = [];
  ensureLayout(dir, warnings);
  if (!isTodoId(id)) throw new Error(`无效待做编号: ${String(id)}（形如 T1）`);
  const items = [...readTodo(dir, warnings)];
  const at = items.findIndex((item) => item?.id === id);
  if (at === -1) throw new Error(`待做不存在: ${id}`);
  const [removed] = items.splice(at, 1);
  const renumbered = renumberTodo(items);
  writeJsonlAtomic(handoverTodoPath(dir), renumbered);
  writeTodoCountersAndIndex(dir, renumbered.length, warnings);
  setWarnings(dir, warnings);
  return removed;
}

/** 往某天的每日里追加一条（内部：不更新 index，由调用方统一更新）。 */
function appendDailyItemRaw(dir, day, fields, warnings) {
  const previous = readHandoverDaily(dir, day, warnings);
  // 坏行也占号：否则坏行之后的追加可能再发同一个号
  let maxNumber = previous.lineCount ?? previous.length;
  const idRe = new RegExp(`^${day}-(\\d+)$`);
  for (const item of previous) {
    const match = typeof item.id === 'string' ? idRe.exec(item.id) : null;
    if (match) maxNumber = Math.max(maxNumber, Number(match[1]));
  }
  const n = maxNumber + 1;
  const item = { id: `${day}-${String(n).padStart(2, '0')}`, n, text: fields.text };
  if (fields.moment !== undefined) item.moment = fields.moment;
  if (fields.span !== undefined) item.span = fields.span;
  // M10：每日条目可带 backup（对应备份的 id/文件名）；只在给了的时候写键，旧形状不变。
  if (fields.backup !== undefined) item.backup = fields.backup;
  item.at = nowIso();
  appendJsonlLine(join(handoverDailyDirPath(dir), `${day}.jsonl`), item);
  return item;
}

function addDailyItemIn(dir, date, data) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const fields = data === undefined ? {} : data;
  if (!isPlainObject(fields)) throw new Error('addDailyItem 需要 { text, moment?, span? }');
  const day = normalizeDay(date);
  const text = requireText(fields.text, 'text');
  const moment = optionalText(fields.moment, 'moment');
  const span = optionalText(fields.span, 'span');
  const backup = optionalText(fields.backup, 'backup');
  const item = appendDailyItemRaw(dir, day, { text, moment, span, backup }, warnings);
  writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  setWarnings(dir, warnings);
  return item;
}

/**
 * M10：给某条每日条目加/改 `backup` 字段（存备份 id）。只重写命中的那一行，其余行（含坏行）
 * 原样保留，所以不会顺手丢掉坏数据、也不动 index（条数没变）。
 * id 形如 `2026-12-19-12`；找不到该条 / 编号或 backup 非法 → 抛错，不改文件。
 */
function updateDailyBackupIn(dir, id, backupId) {
  const warnings = [];
  ensureLayout(dir, warnings);
  if (typeof id !== 'string') throw new Error(`无效每日编号: ${String(id)}（形如 2026-12-19-12）`);
  const dailyId = id.trim();
  const match = /^(\d{4}-\d{2}-\d{2})-(\d+)$/.exec(dailyId);
  if (!match) throw new Error(`无效每日编号: ${String(id)}（形如 2026-12-19-12）`);
  const day = normalizeDay(match[1]);
  const backup = requireText(backupId, 'backup');
  const file = join(handoverDailyDirPath(dir), `${day}.jsonl`);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error(`每日不存在: ${dailyId}`);
    throw error;
  }
  const lines = text.split(/\r?\n/);
  let updated = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue;
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      continue; // 坏行原样保留
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id === dailyId) {
      updated = { ...parsed, backup };
      lines[i] = JSON.stringify(updated);
      break;
    }
  }
  if (updated === null) throw new Error(`每日不存在: ${dailyId}`);
  writeFileAtomic(file, lines.join('\n'));
  return updated;
}

/**
 * 一件事做完了：从待做区删掉，写进当天的每日；剩下的按原顺序补号重排（T1..Tn 连续）。
 * text 省略时沿用待做原文；date 省略 = 今天（本地）。
 * 返回 { todo: 被删掉的待做条目（id 是调用时那个原号）, item: 新写入的每日条目 }。
 */
function completeTodoIn(dir, id, options) {
  const warnings = [];
  ensureLayout(dir, warnings);
  if (!isTodoId(id)) throw new Error(`无效待做编号: ${String(id)}（形如 T1）`);
  const opts = options === undefined || options === null ? {} : options;
  if (!isPlainObject(opts)) throw new Error('completeTodo 的第二个参数必须是对象');
  const items = [...readTodo(dir, warnings)];
  const at = items.findIndex((item) => item?.id === id);
  if (at === -1) throw new Error(`待做不存在: ${id}`);
  const todo = items[at];
  // 先全部校验完再落盘：参数不合法不能删掉待做、也不能写出半条每日
  const text = requireText(opts.text === undefined ? todo.text : opts.text, 'text');
  const day = normalizeDay(opts.date);
  const moment = optionalText(opts.moment, 'moment');
  const span = optionalText(opts.span, 'span');
  const item = appendDailyItemRaw(dir, day, { text, moment, span }, warnings);
  items.splice(at, 1);
  const renumbered = renumberTodo(items);
  writeJsonlAtomic(handoverTodoPath(dir), renumbered);
  writeTodoCountersAndIndex(dir, renumbered.length, warnings);
  setWarnings(dir, warnings);
  return { todo, item };
}

function listDailyIn(dir, date) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const days =
    date === undefined || date === null || date === ''
      ? handoverDailyFiles(dir)
      : [normalizeDay(date)];
  const out = [];
  for (const day of days) {
    for (const item of readHandoverDaily(dir, day, warnings)) out.push(item);
  }
  setWarnings(dir, warnings);
  return attachWarnings(out, warnings);
}

/* ------------------------------------------------------------------ *
 * 日记区：日记（diary/<YYYY-MM-DD>.jsonl，一天一个文件、天下面多条）
 *         + 想说池（diary/wish.jsonl，说过就删；W 号 = 优先级，和待做一样复用补号）
 * 不自动注入——只靠 core_search / core_read / core_diary 取。
 * ------------------------------------------------------------------ */

function diaryDirPath(dir) {
  return join(dir, 'diary');
}

function diaryDayFilePath(dir, day) {
  return join(diaryDirPath(dir), `${day}.jsonl`);
}

function diaryWishPath(dir) {
  return join(diaryDirPath(dir), 'wish.jsonl');
}

function diaryDayFiles(dir) {
  let names = [];
  try {
    names = readdirSync(diaryDirPath(dir));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.jsonl') && DAY_RE.test(n.slice(0, -'.jsonl'.length)))
    .map((n) => n.slice(0, -'.jsonl'.length))
    .sort();
}

function readDiaryDay(dir, day, warnings) {
  return readJsonlObjects(diaryDayFilePath(dir, day), `diary/${day}.jsonl`, warnings);
}

function readWish(dir, warnings) {
  return readJsonlObjects(diaryWishPath(dir), 'diary/wish.jsonl', warnings);
}

const WISH_ID_RE = /^W[1-9]\d*$/;
const DIARY_ID_RE = /^J(\d{4}-\d{2}-\d{2})-(\d+)$/;

function isWishId(id) {
  return typeof id === 'string' && WISH_ID_RE.test(id);
}

function listDiaryIn(dir, date) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const days = date === undefined || date === null || date === '' ? diaryDayFiles(dir) : [normalizeDay(date)];
  const out = [];
  for (const day of days) {
    for (const item of readDiaryDay(dir, day, warnings)) out.push(item);
  }
  setWarnings(dir, warnings);
  return attachWarnings(out, warnings);
}

function addDiaryItemIn(dir, date, data) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const fields = data === undefined ? {} : data;
  if (!isPlainObject(fields)) throw new Error('addDiaryItem 需要 { text }');
  const day = normalizeDay(date);
  const text = requireText(fields.text, 'text');
  const previous = readDiaryDay(dir, day, warnings);
  // 坏行也占号：否则坏行之后的追加可能再发同一个号
  let maxNumber = previous.lineCount ?? previous.length;
  const idRe = new RegExp(`^J${day}-(\\d+)$`);
  for (const item of previous) {
    const match = typeof item.id === 'string' ? idRe.exec(item.id) : null;
    if (match) maxNumber = Math.max(maxNumber, Number(match[1]));
  }
  const n = maxNumber + 1;
  const item = { id: `J${day}-${String(n).padStart(2, '0')}`, n, text, at: nowIso() };
  appendJsonlLine(diaryDayFilePath(dir, day), item);
  writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  setWarnings(dir, warnings);
  return item;
}

function getDiaryItemIn(dir, id) {
  const warnings = [];
  ensureLayout(dir, warnings);
  let found = null;
  const match = typeof id === 'string' ? DIARY_ID_RE.exec(id) : null;
  if (match) {
    try {
      const day = normalizeDay(match[1]);
      found = readDiaryDay(dir, day, warnings).find((item) => item?.id === id) ?? null;
    } catch {
      found = null;
    }
  }
  setWarnings(dir, warnings);
  return found;
}

/**
 * 从一份 JSONL 里按 id 删掉一条：坏行原样保留，其余行原样写回。
 * 找不到 → 抛错，不改文件。
 */
function removeJsonlLineById(file, id, label) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error(`${label}不存在: ${id}`);
    throw error;
  }
  const lines = text.split(/\r?\n/);
  let removed = null;
  const kept = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    let parsed = null;
    try {
      parsed = JSON.parse(line);
    } catch {
      /* 坏行原样保留 */
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id === id) {
      if (removed === null) {
        removed = parsed;
        continue;
      }
    }
    kept.push(line);
  }
  if (removed === null) throw new Error(`${label}不存在: ${id}`);
  writeFileAtomic(file, kept.length === 0 ? '' : `${kept.join('\n')}\n`);
  return removed;
}

function removeDiaryItemIn(dir, id) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const match = typeof id === 'string' ? DIARY_ID_RE.exec(id) : null;
  if (!match) throw new Error(`无效日记编号: ${String(id)}（形如 J2026-12-22-01）`);
  const day = normalizeDay(match[1]);
  const removed = removeJsonlLineById(diaryDayFilePath(dir, day), id, '日记条目');
  writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  setWarnings(dir, warnings);
  return removed;
}

function listWishIn(dir) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const items = [...readWish(dir, warnings)];
  setWarnings(dir, warnings);
  return attachWarnings(items, warnings);
}

/** 想说池编号 = 优先级（同待做）：数组顺序即优先级（下标 0 最高），id 一律按位置重写为 W1..Wn。纯函数。 */
export function renumberWish(items) {
  return items.map((item, index) => ({ ...item, id: `W${index + 1}` }));
}

/** 写完想说池后对齐派生数据：counters.W = 当前条数，index 重建。 */
function writeWishCountersAndIndex(dir, count, warnings) {
  const counters = readCounters(dir, warnings);
  counters.W = count;
  writeJsonAtomic(countersPath(dir), counters);
  writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
}

/**
 * 加一条想说：默认追加末尾（最低优先）；opts.position 按 1 起算（1=最前，越界夹到末尾）——
 * 插队或旧数据不连续时整份按新顺序重写并重编号，新项的号 = 插入位置 + 1。
 */
function addWishIn(dir, text, opts) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const clean = requireText(text, 'text');
  const options = opts === undefined || opts === null ? {} : opts;
  if (!isPlainObject(options)) throw new Error('addWish 的第二个参数必须是对象');
  const to = optionalText(options.to, 'to');
  const items = [...readWish(dir, warnings)];
  const at = resolveTodoPosition(options.position, items.length);
  const now = nowIso();
  // 默认追加且现有编号已经连续：直接 append（坏行原样留着，不让新增顺手删掉坏数据）。
  if (at === items.length && items.every((item, index) => item?.id === `W${index + 1}`)) {
    const item = {
      id: `W${items.length + 1}`,
      text: clean,
      ...(to !== undefined ? { to } : {}),
      createdAt: now,
    };
    appendJsonlLine(diaryWishPath(dir), item);
    writeWishCountersAndIndex(dir, items.length + 1, warnings);
    setWarnings(dir, warnings);
    return item;
  }
  const item = { id: '', text: clean, ...(to !== undefined ? { to } : {}), createdAt: now };
  items.splice(at, 0, item);
  const renumbered = renumberWish(items);
  writeJsonlAtomic(diaryWishPath(dir), renumbered);
  writeWishCountersAndIndex(dir, renumbered.length, warnings);
  setWarnings(dir, warnings);
  return renumbered[at];
}

/** 说过就划掉：删掉那条，剩下的按原顺序补号（W1..Wn 连续）。 */
function removeWishIn(dir, id) {
  const warnings = [];
  ensureLayout(dir, warnings);
  if (!isWishId(id)) throw new Error(`无效想说编号: ${String(id)}（形如 W1）`);
  const items = [...readWish(dir, warnings)];
  const at = items.findIndex((item) => item?.id === id);
  if (at === -1) throw new Error(`想说条目不存在: ${id}`);
  const [removed] = items.splice(at, 1);
  const renumbered = renumberWish(items);
  writeJsonlAtomic(diaryWishPath(dir), renumbered);
  writeWishCountersAndIndex(dir, renumbered.length, warnings);
  setWarnings(dir, warnings);
  return removed;
}

/* ------------------------------------------------------------------ *
 * 人物区
 * ------------------------------------------------------------------ */

function getPersonIn(dir, id, warnings) {
  if (!isPersonId(id)) return null;
  const result = readJsonFile(personPath(dir, id), dir, warnings);
  if (!result.found) return null;
  if (!isPlainObject(result.value)) {
    warnings.push(`跳过损坏的人物：people/${id}.json（顶层不是对象）`);
    return null;
  }
  return result.value;
}

function slugify(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

function hash8(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 8);
}

function normalizeAliases(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('aliases 必须是字符串数组');
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('aliases 必须是字符串数组');
    const alias = item.trim();
    if (alias !== '' && !out.includes(alias)) out.push(alias);
  }
  return out;
}

function upsertPersonIn(dir, data, opts) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const { by, reason } = requireAudit(opts);
  if (!isPlainObject(data)) throw new Error('upsertPerson 需要人物对象');
  if (typeof data.name !== 'string' || data.name.trim() === '') throw new Error('name 不能为空');
  const name = data.name.trim();

  let id;
  if (data.id !== undefined && data.id !== null && data.id !== '') {
    if (!isPersonId(data.id)) throw new Error(`无效人物 id: ${String(data.id)}（需形如 p-kimi）`);
    id = data.id;
  } else {
    // 没有 id：用 name 生成安全 id（name 洗不出 slug 时退回第一个别名），如 Kimi -> p-kimi
    const aliasBasis = Array.isArray(data.aliases) && typeof data.aliases[0] === 'string'
      ? data.aliases[0]
      : '';
    const slug = slugify(name) || slugify(aliasBasis);
    id = slug !== '' ? `p-${slug}` : `p-${hash8(name)}`;
  }

  const existing = getPersonIn(dir, id, warnings);
  if (!existing && existsSync(personPath(dir, id))) {
    setWarnings(dir, warnings);
    throw new Error(`人物文件损坏: ${id}`);
  }
  const now = nowIso();
  const aliases = data.aliases === undefined ? normalizeAliases(existing?.aliases) : normalizeAliases(data.aliases);
  const body =
    data.body === undefined
      ? typeof existing?.body === 'string'
        ? existing.body
        : ''
      : assertString(data.body, 'body');
  const keywords =
    data.keywords === undefined
      ? normalizeKeywords(existing?.keywords)
      : normalizeKeywords(data.keywords);

  const person = {
    id,
    name,
    aliases,
    body,
    keywords,
    createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : now,
    updatedAt: typeof existing?.updatedAt === 'string' ? existing.updatedAt : now,
  };
  const changes = existing
    ? diffFields(existing, person, PERSON_FIELDS)
    : PERSON_FIELDS.map((field) => ({ field, from: null, to: cloneValue(person[field]) }));

  if (!existing || changes.length > 0) {
    if (existing) person.updatedAt = now;
    writeJsonAtomic(personPath(dir, id), person);
    appendRecord(dir, id, { at: now, by, reason, changes });
    writeJsonAtomic(indexPath(dir), buildIndex(dir, warnings));
  } else {
    appendRecord(dir, id, { at: now, by, reason, changes: [] });
  }
  setWarnings(dir, warnings);
  return person;
}

function listPeopleIn(dir) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const people = scanPeople(dir, warnings);
  setWarnings(dir, warnings);
  return attachWarnings(people, warnings);
}

function getPersonByIdIn(dir, id) {
  const warnings = [];
  ensureLayout(dir, warnings);
  const person = getPersonIn(dir, id, warnings);
  setWarnings(dir, warnings);
  return person;
}

/* ------------------------------------------------------------------ *
 * 实例与顶层导出
 * ------------------------------------------------------------------ */

function buildStore(root) {
  const store = {
    dir: root,
    initStore: () => initStore(root),
    listEntries: (filter) => listEntriesIn(root, filter),
    getEntry: (id) => getEntryInner(root, id),
    createEntry: (data, opts) => createEntryIn(root, data, opts),
    updateEntry: (id, patch, opts) => updateEntryIn(root, id, patch, opts),
    softDelete: (id, opts) => softDeleteIn(root, id, opts),
    restore: (id, opts) => restoreIn(root, id, opts),
    listTrash: () => listTrashIn(root),
    readRecords: (id) => readRecordsIn(root, id),
    rebuildIndex: () => rebuildIndexIn(root),
    readIndex: () => readIndexIn(root),
    search: (query, opts) => searchIn(root, query, opts),
    appendHandover: (date, payload) => appendHandoverIn(root, date, payload),
    listHandovers: (date) => listHandoversIn(root, date),
    searchHandover: (query, limit) =>
      searchIn(root, query, { where: 'handover', limit: limit === undefined ? 20 : limit }),
    listTodo: () => listTodoIn(root),
    addTodo: (text, opts) => addTodoIn(root, text, opts),
    completeTodo: (id, options) => completeTodoIn(root, id, options),
    removeTodo: (id) => removeTodoIn(root, id),
    addDailyItem: (date, data) => addDailyItemIn(root, date, data),
    listDaily: (date) => listDailyIn(root, date),
    updateDailyBackup: (id, backupId) => updateDailyBackupIn(root, id, backupId),
    listDiary: (date) => listDiaryIn(root, date),
    addDiaryItem: (date, data) => addDiaryItemIn(root, date, data),
    getDiary: (id) => getDiaryItemIn(root, id),
    removeDiaryItem: (id) => removeDiaryItemIn(root, id),
    listWish: () => listWishIn(root),
    addWish: (text, opts) => addWishIn(root, text, opts),
    removeWish: (id) => removeWishIn(root, id),
    upsertPerson: (data, opts) => upsertPersonIn(root, data, opts),
    listPeople: () => listPeopleIn(root),
    getPerson: (id) => getPersonByIdIn(root, id),
    nextId: (zone) => nextIdPublic(root, zone),
    getWarnings: () => getWarningsFor(root),
  };
  return store;
}

/** 建一个独立实例（不影响模块级活动目录）。目录/子目录/counters/index 缺啥建啥。 */
export function createStore(dir = DEFAULT_DIR) {
  if (typeof dir !== 'string' || dir.trim() === '') throw new Error('数据目录必须是非空字符串');
  const root = resolve(dir.trim());
  const warnings = [];
  ensureLayout(root, warnings);
  setWarnings(root, warnings);
  return buildStore(root);
}

let activeStore = null;

/** 设置模块级活动目录；此后顶层函数都读写这里。返回绑定好的 store 对象。 */
export function initStore(dir = DEFAULT_DIR) {
  activeStore = createStore(dir);
  return activeStore;
}

function active() {
  if (activeStore === null) activeStore = createStore(DEFAULT_DIR);
  return activeStore;
}

export function listEntries(filter) {
  return active().listEntries(filter);
}

export function getEntry(id) {
  return active().getEntry(id);
}

export function createEntry(data, opts) {
  return active().createEntry(data, opts);
}

export function updateEntry(id, patch, opts) {
  return active().updateEntry(id, patch, opts);
}

export function softDelete(id, opts) {
  return active().softDelete(id, opts);
}

export function restore(id, opts) {
  return active().restore(id, opts);
}

export function listTrash() {
  return active().listTrash();
}

export function readRecords(id) {
  return active().readRecords(id);
}

export function rebuildIndex() {
  return active().rebuildIndex();
}

export function readIndex() {
  return active().readIndex();
}

export function search(query, opts) {
  return active().search(query, opts);
}

export function appendHandover(date, payload) {
  return active().appendHandover(date, payload);
}

export function listHandovers(date) {
  return active().listHandovers(date);
}

export function searchHandover(query, limit) {
  return active().searchHandover(query, limit);
}

export function listTodo() {
  return active().listTodo();
}

export function addTodo(text, opts) {
  return active().addTodo(text, opts);
}

export function completeTodo(id, options) {
  return active().completeTodo(id, options);
}

export function removeTodo(id) {
  return active().removeTodo(id);
}

export function addDailyItem(date, data) {
  return active().addDailyItem(date, data);
}

export function listDaily(date) {
  return active().listDaily(date);
}

export function updateDailyBackup(id, backupId) {
  return active().updateDailyBackup(id, backupId);
}

export function listDiary(date) {
  return active().listDiary(date);
}

export function addDiaryItem(date, data) {
  return active().addDiaryItem(date, data);
}

export function getDiary(id) {
  return active().getDiary(id);
}

export function removeDiaryItem(id) {
  return active().removeDiaryItem(id);
}

export function listWish() {
  return active().listWish();
}

export function addWish(text, opts) {
  return active().addWish(text, opts);
}

export function removeWish(id) {
  return active().removeWish(id);
}

export function upsertPerson(data, opts) {
  return active().upsertPerson(data, opts);
}

export function listPeople() {
  return active().listPeople();
}

export function getPerson(id) {
  return active().getPerson(id);
}

export function nextId(zone) {
  return active().nextId(zone);
}

export function getWarnings() {
  return active().getWarnings();
}
