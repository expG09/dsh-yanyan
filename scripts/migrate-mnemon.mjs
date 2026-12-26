#!/usr/bin/env node
/**
 * M3 · mnemon → yanyan-core 迁移脚本。
 *
 * 默认 dry-run（只读源、只报数，不创建/不改目标目录）；加 --apply 才写。
 *
 * 用法：
 *   node scripts/migrate-mnemon.mjs                         # dry-run，默认真实目标
 *   node scripts/migrate-mnemon.mjs --to <dir> --apply      # 写临时/指定目录
 *   node scripts/migrate-mnemon.mjs --to <dir> --apply --allow-production   # 仅 owner 点头后
 *
 * 可选：--memories <file> --db <file> --handover-dir <dir> --people <file> --json
 *
 * 安全：
 *   - mnemon.db 用 `file:///…?mode=ro&immutable=1` + readOnly 打开，只 SELECT。
 *   - 不指定 --to 时的默认目标（真实 yanyan-core）若已有数据且没有 --allow-production，
 *     --apply 会在任何写盘动作之前拒绝。
 *   - 已有数据的目标在写盘前整目录复制为 `<dir>.bak-<ISO 时间>`。
 *
 * 只 import node 内置模块与相对路径的 ../lib/core-store.js。
 */
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { DEFAULT_DIR, createStore } from '../lib/core-store.js';

export const MIGRATION_AUDIT = Object.freeze({ by: 'mnemon', reason: 'mnemon 迁入' });
export const LEDGER_MARKER = '账本 · ';
export const HANDOVER_FILE_RE = /^交接-(\d{4}-\d{2}-\d{2})\.md$/;
export const GROUP_SESSION = 'session-af794dde-23aa-44c0-aa22-802cae06b166';
/** owner 2026-12-18 最终：B2a/B2b/B3 挪回 A 区（每轮），scope 只对群会话。 */
export const GROUP_SCOPED_IDS = Object.freeze(['B2a', 'B2b', 'B3']);
/** 19 份非日期交接 → owner 指定的日期归属。 */
export const HANDOVER_EXTRA_DATES = Object.freeze({
  '交接-M7收尾.md': '2026-11-17',
  '交接-20261117晚.md': '2026-11-17',
  '交接-2026-11-18-aa7d42cf.md': '2026-11-18',
  '交接-2026-11-19-凌晨.md': '2026-11-19',
  '交接-QQ图片测试.md': '2026-11-19',
  '交接-2026-11-19-aa7d42cf.md': '2026-11-19',
  '交接-2026-11-20-aa7d42cf.md': '2026-11-20',
  '交接-2026-11-20-60d3946a.md': '2026-11-20',
  '交接-2026-11-21-60d3946a.md': '2026-11-21',
  '交接-2026-11-21-aa7d42cf.md': '2026-11-21',
  '交接-2026-11-22-bb014286.md': '2026-11-22',
  '交接-2026-11-23-bb014286.md': '2026-11-23',
  '交接-2026-11-23-aa7d42cf.md': '2026-11-23',
  '交接-2026-11-24-aa7d42cf.md': '2026-11-24',
  '交接-2026-11-24-bb014286.md': '2026-11-24',
  '交接-2026-11-26-bb014286.md': '2026-11-26',
  '交接-2026-11-28-527ec4e8.md': '2026-11-28',
  '交接-2026-11-27-527ec4e8.md': '2026-11-27',
  '交接-最新.md': '2026-12-14',
});
export const PEOPLE_GENERAL_ID = 'p-general';
export const PEOPLE_GENERAL_NAME = '群与人物备忘（总则）';
/** owner 2026-12-18 定稿：X1 的 body 改写（原句里的 clock.md 旧说法不再用）。 */
export const X1_BODY =
  '用到日期或时间时，去看本轮系统给的时间戳（Time sampled… 那行），别凭上下文推日期。';

/** 旧编号 → 新分区（顺序就是新条目编号的分配顺序）。 */
export const CORE_PLACEMENT = Object.freeze([
  { oldId: 'U1', zone: 'A' },
  { oldId: 'U2', zone: 'A' },
  { oldId: 'U3', zone: 'A' },
  { oldId: 'U4', zone: 'A' },
  { oldId: 'N1', zone: 'A' },
  { oldId: 'C1', zone: 'A' },
  { oldId: 'C3', zone: 'A' },
  { oldId: 'B1', zone: 'A' },
  { oldId: 'S1', zone: 'A' },
  { oldId: 'B2a', zone: 'A' },
  { oldId: 'B2b', zone: 'A' },
  { oldId: 'B3', zone: 'A' },
  { oldId: 'N2', zone: 'B' },
  { oldId: 'X1', zone: 'B' }, // owner 2026-12-18 最终定：X1 挪到 B 区（固定区）
  { oldId: 'C2', zone: 'C' },
  { oldId: 'B5', zone: 'C' },
]);

const CORE_MAP = new Map(CORE_PLACEMENT.map((item, index) => [item.oldId, { ...item, index }]));

export function defaultDbCandidates() {
  const home = homedir();
  return [
    // 实机实际位置（2026-12-18 探到）：.mnemon-data 在 profile 下
    join(home, '.dsh', 'profiles', 'desktop', '.mnemon-data', 'data', 'default', 'mnemon.db'),
    // M3 文档里写的旧路径（可能存在也可能不存在）
    join(home, '.mnemon-data', 'data', 'default', 'mnemon.db'),
  ];
}

export const DEFAULT_HANDOVER_DIR = 'G:\\yanyan-workspace\\report-cache';
export const DEFAULT_PEOPLE_FILE = join(DEFAULT_HANDOVER_DIR, '群与人物备忘.md');

export function defaultMemoriesFile() {
  return join(homedir(), '.mnemon', 'runtime', 'memories.json');
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function isEntryIdBase(base) {
  return /^[A-D][1-9]\d*$/.test(base);
}

function recordKey(record) {
  if (!record || typeof record !== 'object') return null;
  return JSON.stringify([
    record.at ?? null,
    record.by ?? null,
    record.reason ?? null,
    Object.prototype.hasOwnProperty.call(record, 'changes') ? record.changes : null,
  ]);
}

export function extractLedgerCode(content) {
  const text = String(content ?? '');
  const at = text.indexOf(LEDGER_MARKER);
  if (at < 0) return null;
  const tail = text.slice(at + LEDGER_MARKER.length).trimStart();
  const firstLine = tail.split(/\r?\n/, 1)[0];
  const m = /^([A-Za-z][A-Za-z0-9]*)/.exec(firstLine);
  return m ? m[1] : null;
}

export function deriveDTitle(content, category) {
  const line = String(content ?? '')
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part !== '');
  if (!line) {
    const cat = typeof category === 'string' ? category.trim() : '';
    return cat === '' ? '（无标题）' : cat;
  }
  return Array.from(line).slice(0, 30).join('');
}

export function parseMemoryCode(content) {
  const m = /^\s*\[?([A-Z]+\d+[a-z]?)\s*·/.exec(String(content ?? ''));
  return m ? m[1] : null;
}

export function parseMemoryTitle(content) {
  const text = String(content ?? '').trimStart();
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end > 0) return text.slice(1, end).trim();
  }
  const firstLine = text.split(/\r?\n/, 1)[0];
  const m = /^([A-Z]+\d+[a-z]?)\s*·\s*(.+)$/u.exec(firstLine);
  if (!m) return null;
  let rest = m[2];
  const cut = rest.search(/[：:]/);
  if (cut >= 0) rest = rest.slice(0, cut);
  return `${m[1]} · ${rest.trim()}`;
}

/* ------------------------------------------------------------------ *
 * 来源（只读）
 * ------------------------------------------------------------------ */

function readRuntimeMemories(file, warnings) {
  if (!existsSync(file)) throw new Error(`memories.json 不存在：${file}`);
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`memories.json 解析失败：${file}（${error.message}）`);
  }
  if (!data || !Array.isArray(data.entries)) {
    throw new Error(`memories.json 缺少 entries 数组：${file}`);
  }
  const items = [];
  const seen = new Set();
  data.entries.forEach((raw, index) => {
    const content = raw && typeof raw.content === 'string' ? raw.content : '';
    if (content.trim() === '') {
      warnings.push(`memories[${index}] 没有 content，跳过`);
      return;
    }
    const code = parseMemoryCode(content);
    const place = code ? CORE_MAP.get(code) : undefined;
    if (!place) {
      warnings.push(`memories[${index}] 编号未识别（未迁）：${content.slice(0, 30).replace(/\s+/g, ' ')}`);
      return;
    }
    if (seen.has(code)) {
      warnings.push(`memories[${index}] 编号重复（只取第一条）：${code}`);
      return;
    }
    seen.add(code);
    const body = code === 'X1' ? X1_BODY : content;
    items.push({
      oldId: code,
      zone: place.zone,
      order: place.index,
      title: parseMemoryTitle(content) ?? code,
      content,
      body,
      scope: GROUP_SCOPED_IDS.includes(code)
        ? { all: false, sessions: [GROUP_SESSION] }
        : { all: true, sessions: [] },
      createdAt:
        typeof raw.created_at === 'string' && raw.created_at.trim() !== '' ? raw.created_at : '',
    });
  });
  items.sort((a, b) => a.order - b.order);
  return { total: data.entries.length, items };
}

function readStringArray(raw, label, warnings) {
  if (raw === null || raw === undefined || raw === '') return [];
  let value;
  try {
    value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (error) {
    warnings.push(`${label} JSON 解析失败（按空处理）：${error.message}`);
    return [];
  }
  if (!Array.isArray(value)) {
    warnings.push(`${label} 不是数组（按空处理）`);
    return [];
  }
  const out = [];
  for (const part of value) {
    if (typeof part !== 'string') continue;
    const word = part.trim();
    if (word !== '' && !out.includes(word)) out.push(word);
  }
  return out;
}

function readInsights(dbFile, warnings) {
  if (!existsSync(dbFile)) throw new Error(`mnemon.db 不存在：${dbFile}；可用 --db 指定`);
  let db;
  try {
    const url = `${pathToFileURL(dbFile).href}?mode=ro&immutable=1`;
    db = new DatabaseSync(url, { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON');
    } catch {
      /* query_only 只是额外保险；readOnly + immutable 已经是只读 */
    }
  } catch (error) {
    throw new Error(`打开 mnemon.db 失败（只读 immutable）：${dbFile}（${error.message}）`);
  }
  try {
    let rows;
    try {
      rows = db
        .prepare(
          `SELECT id, content, category, importance, tags, entities, created_at, updated_at
             FROM insights
            WHERE deleted_at IS NULL
            ORDER BY created_at, id`,
        )
        .all();
    } catch (error) {
      throw new Error(`读取 insights 失败：${error.message}`);
    }
    const ledger = [];
    const others = [];
    for (const row of rows) {
      const content = typeof row.content === 'string' ? row.content : '';
      if (content.trim() === '') {
        warnings.push(`insights[${row.id}] content 为空，跳过`);
        continue;
      }
      const id = typeof row.id === 'string' ? row.id : String(row.id ?? '');
      const createdAt = typeof row.created_at === 'string' ? row.created_at : '';
      const category = typeof row.category === 'string' ? row.category : '';
      if (content.includes(LEDGER_MARKER)) {
        ledger.push({ id, content, category, createdAt });
        continue;
      }
      const tags = readStringArray(row.tags, `insights[${id}].tags`, warnings);
      const entities = readStringArray(row.entities, `insights[${id}].entities`, warnings);
      const keywords = [];
      for (const word of [...tags, ...entities, category]) {
        if (typeof word !== 'string') continue;
        const trimmed = word.trim();
        if (trimmed !== '' && !keywords.includes(trimmed)) keywords.push(trimmed);
      }
      others.push({
        id,
        content,
        category,
        createdAt,
        title: deriveDTitle(content, category),
        keywords,
      });
    }
    return { total: rows.length, ledger, others };
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

function readHandoverSources(dir, warnings) {
  if (!existsSync(dir)) {
    warnings.push(`旧交接目录不存在：${dir}`);
    return { items: [], otherFiles: [], bakCount: 0 };
  }
  let names = [];
  try {
    names = readdirSync(dir);
  } catch (error) {
    warnings.push(`读取旧交接目录失败：${dir}（${error.message}）`);
    return { items: [], otherFiles: [], bakCount: 0 };
  }
  const items = [];
  const otherFiles = [];
  let bakCount = 0;
  for (const name of names.sort()) {
    const match = HANDOVER_FILE_RE.exec(name);
    if (match) {
      const text = readFileSync(join(dir, name), 'utf8');
      items.push({
        day: match[1],
        file: name,
        text,
        title: `交接-${match[1]}（迁入）`,
        kind: 'strict',
      });
    } else if (name.startsWith('交接-') && name.includes('.md.bak-')) {
      bakCount += 1;
    } else if (Object.prototype.hasOwnProperty.call(HANDOVER_EXTRA_DATES, name)) {
      items.push({
        day: HANDOVER_EXTRA_DATES[name],
        file: name,
        text: readFileSync(join(dir, name), 'utf8'),
        title: name,
        kind: 'extra',
      });
    } else if (name.startsWith('交接-') && name.endsWith('.md')) {
      otherFiles.push(name);
    }
  }
  items.sort((a, b) => a.day.localeCompare(b.day) || a.file.localeCompare(b.file));
  return { items, otherFiles, bakCount };
}

const TABLE_ROW_RE = /^\|\s*(.*?)\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|\s*$/;

function isTableSeparator(row) {
  const match = TABLE_ROW_RE.exec(row.trim());
  if (!match) return false;
  return [match[1], match[2], match[3]].every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function personSlug(name) {
  return String(name ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

/** 表格第一格 → name + aliases（括号里的 / 、 简称与「」引用）。 */
export function parsePersonName(rawName) {
  const text = String(rawName ?? '').trim();
  const match = /^([^（(]+?)\s*[（(](.*)[）)]\s*$/.exec(text);
  if (!match) return { name: text, aliases: [] };
  const name = match[1].trim();
  const inner = match[2].trim();
  const aliases = [];
  const quoted = [];
  const rest = inner.replace(/[「“"]([^」”"]+)[」”"]/gu, (_all, quotedName) => {
    quoted.push(quotedName.trim());
    return ' ';
  });
  for (const word of quoted) {
    if (word !== '' && word !== name && !aliases.includes(word)) aliases.push(word);
  }
  for (const part of rest.split(/[\/、，,;；]+/u)) {
    const token = part
      .trim()
      .replace(/^(网名|群里叫|群名|外号|简称|又叫|也叫|叫)\s*/u, '')
      .replace(/^[「“"]+|[」”"]+$/gu, '')
      .trim();
    if (token !== '' && token !== name && !aliases.includes(token)) aliases.push(token);
  }
  return { name, aliases };
}

/** 把 群与人物备忘.md 拆成 成员表格行（一人一条）与没有表格的其余正文。 */
export function parsePeopleMarkdown(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let headerIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const match = TABLE_ROW_RE.exec(lines[i].trim());
    if (match && match[1].trim() === '昵称' && match[2].trim() === 'openid') {
      headerIndex = i;
      break;
    }
  }
  const members = [];
  let tableEnd = -1;
  if (headerIndex >= 0) {
    let j = headerIndex + 1;
    if (j < lines.length && isTableSeparator(lines[j])) j += 1;
    const seenIds = new Set();
    for (; j < lines.length; j += 1) {
      if (!lines[j].trim().startsWith('|')) break;
      const match = TABLE_ROW_RE.exec(lines[j].trim());
      if (!match) continue;
      const { name, aliases } = parsePersonName(match[1]);
      if (name === '') continue;
      const slug = personSlug(name) || `person-${members.length + 1}`;
      let id = `p-${slug}`;
      if (seenIds.has(id)) {
        let n = 2;
        while (seenIds.has(`${id}-${n}`)) n += 1;
        id = `${id}-${n}`;
      }
      seenIds.add(id);
      members.push({ id, name, aliases, body: lines[j].trim(), keywords: [] });
    }
    tableEnd = j;
  }
  const generalLines =
    headerIndex >= 0 ? [...lines.slice(0, headerIndex), ...lines.slice(tableEnd)] : lines;
  const generalBody = generalLines.join('\n').trim();
  const general = generalBody
    ? {
        id: PEOPLE_GENERAL_ID,
        name: PEOPLE_GENERAL_NAME,
        aliases: [],
        body: generalBody,
        keywords: [],
      }
    : null;
  return { members, general };
}

function readPeopleSource(file, warnings) {
  if (!existsSync(file)) {
    warnings.push(`人物底本不存在：${file}`);
    return { exists: false, text: '', members: [], general: null };
  }
  const text = readFileSync(file, 'utf8');
  const parsed = parsePeopleMarkdown(text);
  if (parsed.members.length === 0) {
    warnings.push(`人物底本里没有解析到成员表格：${file}`);
  }
  return { exists: true, text, members: parsed.members, general: parsed.general };
}

/* ------------------------------------------------------------------ *
 * 目标目录快照（只读；dry-run 不能触发 createStore 建目录）
 * ------------------------------------------------------------------ */

function readTargetSnapshot(dir, warnings) {
  const snapshot = {
    exists: existsSync(dir),
    entries: [],
    people: [],
    handover: new Map(),
    records: [],
    recordKeys: new Set(),
  };
  if (!snapshot.exists) return snapshot;
  const list = (sub) => {
    try {
      return readdirSync(join(dir, sub));
    } catch {
      return [];
    }
  };

  for (const name of list('entries').filter((n) => n.endsWith('.json')).sort()) {
    const value = parseJsonObject(readFileSync(join(dir, 'entries', name), 'utf8'));
    if (!value) {
      warnings.push(`目标 entries/${name} 不是合法 JSON 对象，已忽略`);
      continue;
    }
    snapshot.entries.push(value);
  }
  for (const name of list('people').filter((n) => n.endsWith('.json')).sort()) {
    const value = parseJsonObject(readFileSync(join(dir, 'people', name), 'utf8'));
    if (!value) {
      warnings.push(`目标 people/${name} 不是合法 JSON 对象，已忽略`);
      continue;
    }
    snapshot.people.push(value);
  }
  for (const name of list('handover').filter((n) => n.endsWith('.jsonl')).sort()) {
    const day = name.slice(0, -'.jsonl'.length);
    let items = [];
    try {
      items = readFileSync(join(dir, 'handover', name), 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '')
        .map((line) => parseJsonObject(line))
        .filter(Boolean);
    } catch (error) {
      warnings.push(`目标 handover/${name} 读取失败：${error.message}`);
    }
    snapshot.handover.set(day, items);
  }
  for (const name of list('records').filter((n) => n.endsWith('.jsonl')).sort()) {
    let text = '';
    try {
      text = readFileSync(join(dir, 'records', name), 'utf8');
    } catch {
      continue;
    }
    const fileId = name.slice(0, -'.jsonl'.length);
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === '') continue;
      const record = parseJsonObject(line);
      if (!record) continue;
      snapshot.records.push({ fileId, record });
      const key = recordKey(record);
      if (key) snapshot.recordKeys.add(key);
    }
  }
  return snapshot;
}

function readNextNumbers(dir) {
  const max = { A: 0, B: 0, C: 0, D: 0 };
  const bump = (value) => {
    if (typeof value !== 'string' || !isEntryIdBase(value)) return;
    const zone = value[0];
    max[zone] = Math.max(max[zone], Number(value.slice(1)));
  };
  try {
    const counters = parseJsonObject(readFileSync(join(dir, 'counters.json'), 'utf8'));
    if (counters) {
      for (const zone of ['A', 'B', 'C', 'D']) {
        const n = Number(counters[zone]);
        if (Number.isFinite(n) && n > 0) max[zone] = Math.max(max[zone], Math.floor(n));
      }
    }
  } catch {
    /* 没有 counters.json 按 0 */
  }
  for (const sub of ['entries', 'trash']) {
    try {
      for (const name of readdirSync(join(dir, sub))) {
        if (name.endsWith('.json')) bump(name.slice(0, -'.json'.length));
      }
    } catch {
      /* ignore */
    }
  }
  try {
    for (const name of readdirSync(join(dir, 'records'))) {
      if (name.endsWith('.jsonl')) bump(name.slice(0, -'.jsonl'.length));
    }
  } catch {
    /* ignore */
  }
  return max;
}

/* ------------------------------------------------------------------ *
 * 计划（dry-run 与 apply 用同一套匹配/去重规则）
 * ------------------------------------------------------------------ */

function buildPlan(source, snapshot, nums) {
  const next = { ...nums };
  const alloc = (zone) => {
    next[zone] += 1;
    return `${zone}${next[zone]}`;
  };
  const extraWarnings = [];

  const core = source.memories.items.map((item) => {
    let existing = snapshot.entries.find(
      (entry) => entry.zone === item.zone && entry.title === item.title,
    );
    if (!existing) {
      existing = snapshot.entries.find(
        (entry) => entry.zone === item.zone && entry.body === item.body,
      );
    }
    if (existing && existing.body !== item.body) {
      extraWarnings.push(
        `核心条目已存在但正文不同（保留原样，不覆盖）：${existing.id} ${item.title}`,
      );
    }
    const id = existing ? existing.id : alloc(item.zone);
    return { ...item, id, action: existing ? 'skip' : 'create' };
  });
  const oldToNew = new Map(core.map((item) => [item.oldId, item.id]));

  const others = source.insights.others.map((item) => {
    let existing = snapshot.entries.find(
      (entry) => entry.zone === 'D' && entry.body === item.content,
    );
    if (!existing) {
      existing = snapshot.entries.find(
        (entry) =>
          entry.zone === 'D' && entry.title === item.title && entry.createdAt === item.createdAt,
      );
    }
    if (existing && existing.body !== item.content) {
      extraWarnings.push(
        `D 区已有同标题同创建时间的条目但正文不同（保留原样，不覆盖）：${existing.id} ${item.title}`,
      );
    }
    const id = existing ? existing.id : alloc('D');
    return { ...item, id, action: existing ? 'skip' : 'create' };
  });

  const ledger = source.insights.ledger.map((item) => {
    const oldCode = extractLedgerCode(item.content);
    const targetId = oldCode ? oldToNew.get(oldCode) ?? null : null;
    const record = { at: item.createdAt, by: 'mnemon', reason: item.content, changes: [] };
    const key = recordKey(record);
    return {
      ...item,
      oldCode,
      targetId,
      record,
      action: snapshot.recordKeys.has(key) ? 'skip' : 'create',
    };
  });

  const handovers = source.handovers.items.map((item) => {
    const title = item.title;
    const existingItems = snapshot.handover.get(item.day) ?? [];
    const existing = existingItems.find(
      (entry) =>
        entry && (entry.title === title || (entry.text === item.text && item.text !== '')),
    );
    return {
      ...item,
      title,
      action: existing ? 'skip' : 'create',
    };
  });

  const people = [];
  if (source.people.exists) {
    const specs = [
      ...source.people.members,
      ...(source.people.general ? [source.people.general] : []),
    ];
    for (const person of specs) {
      const existing = snapshot.people.find((item) => item.id === person.id);
      if (existing && existing.body !== person.body) {
        extraWarnings.push(`人物 ${person.id} 已存在但正文不同（保留原样，不覆盖）`);
      }
      people.push({ ...person, action: existing ? 'skip' : 'create' });
    }
  }

  return { core, others, ledger, handovers, people, extraWarnings };
}

function summarize(plan, ctx) {
  const byZone = {};
  for (const zone of ['A', 'B', 'C']) {
    byZone[zone] = { total: 0, create: 0, skip: 0 };
  }
  for (const item of plan.core) {
    byZone[item.zone].total += 1;
    byZone[item.zone][item.action === 'create' ? 'create' : 'skip'] += 1;
  }
  const coreCreate = plan.core.filter((item) => item.action === 'create').length;
  const othersCreate = plan.others.filter((item) => item.action === 'create').length;
  const ledgerCreate = plan.ledger.filter((item) => item.action === 'create').length;
  const ledgerMapped = plan.ledger.filter((item) => item.targetId).length;
  const ledgerUnmapped = plan.ledger.length - ledgerMapped;
  const handoverCreate = plan.handovers.filter((item) => item.action === 'create').length;
  const handoverStrict = plan.handovers.filter((item) => item.kind === 'strict').length;
  const handoverExtra = plan.handovers.filter((item) => item.kind === 'extra').length;
  const peopleCreate = plan.people.filter((item) => item.action === 'create').length;

  return {
    ok: true,
    mode: ctx.apply ? 'apply' : 'dry-run',
    target: ctx.to,
    targetExisted: ctx.snapshot.exists,
    sources: {
      memoriesFile: ctx.memoriesFile,
      dbFile: ctx.dbFile,
      handoverDir: ctx.handoverDir,
      peopleFile: ctx.peopleFile,
      memoriesTotal: ctx.memoriesTotal,
      memoriesSkipped: ctx.memoriesTotal - plan.core.length,
      insightsTotal: ctx.insightsTotal,
      ledgerTotal: plan.ledger.length,
      otherTotal: plan.others.length,
      handoverMatched: plan.handovers.length,
      handoverStrict,
      handoverExtra,
      handoverOtherFiles: ctx.handoverOtherFiles,
      handoverBakCount: ctx.handoverBakCount,
    },
    planned: {
      core: {
        total: plan.core.length,
        create: coreCreate,
        skip: plan.core.length - coreCreate,
        byZone,
      },
      others: {
        total: plan.others.length,
        create: othersCreate,
        skip: plan.others.length - othersCreate,
      },
      ledgerRecords: {
        total: plan.ledger.length,
        create: ledgerCreate,
        skip: plan.ledger.length - ledgerCreate,
        mapped: ledgerMapped,
        unmapped: ledgerUnmapped,
      },
      handover: {
        total: plan.handovers.length,
        create: handoverCreate,
        skip: plan.handovers.length - handoverCreate,
        days: [...new Set(plan.handovers.map((item) => item.day))],
      },
      people: {
        total: plan.people.length,
        create: peopleCreate,
        skip: plan.people.length - peopleCreate,
        ids: plan.people.map((item) => item.id),
        names: plan.people.map((item) => item.name),
      },
    },
    mapping: plan.core.map((item) => ({
      oldId: item.oldId,
      newId: item.id,
      zone: item.zone,
      title: item.title,
    })),
    samples: {
      core: plan.core.slice(0, 4).map((item) => ({
        id: item.id,
        zone: item.zone,
        title: item.title,
        bodyLength: item.body.length,
      })),
      others: plan.others.slice(0, 3).map((item) => ({
        id: item.id,
        title: item.title,
        bodyLength: item.content.length,
        keywords: item.keywords.slice(0, 4),
      })),
    },
    backup: null,
    written: null,
    after: null,
    warnings: [...ctx.warnings, ...plan.extraWarnings],
  };
}

/* ------------------------------------------------------------------ *
 * 写盘
 * ------------------------------------------------------------------ */

function backupIfNeeded(to) {
  if (!existsSync(to)) return null;
  let names;
  try {
    names = readdirSync(to);
  } catch {
    return null;
  }
  if (names.length === 0) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let dest = `${to}.bak-${stamp}`;
  let n = 1;
  while (existsSync(dest)) dest = `${to}.bak-${stamp}-${n++}`;
  cpSync(to, dest, { recursive: true });
  return dest;
}

function appendJsonl(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  let prefix = '';
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8');
    if (existing !== '' && !existing.endsWith('\n')) prefix = '\n';
  }
  appendFileSync(file, `${prefix}${JSON.stringify(value)}\n`, 'utf8');
}

function countAfter(dir, warnings) {
  const snapshot = readTargetSnapshot(dir, warnings);
  const zones = { A: 0, B: 0, C: 0, D: 0 };
  for (const entry of snapshot.entries) {
    if (Object.prototype.hasOwnProperty.call(zones, entry.zone)) zones[entry.zone] += 1;
  }
  const ledgerRecords = snapshot.records.filter(
    ({ record }) =>
      record.by === 'mnemon' && Array.isArray(record.changes) && record.changes.length === 0,
  ).length;
  let handoverItems = 0;
  for (const items of snapshot.handover.values()) handoverItems += items.length;
  return {
    entriesTotal: snapshot.entries.length,
    zones,
    ledgerRecords,
    recordsTotal: snapshot.records.length,
    handoverDays: [...snapshot.handover.keys()].sort(),
    handoverItems,
    people: snapshot.people.map((person) => person.id),
  };
}

function samePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function findDbFile(explicit) {
  if (explicit) return resolve(explicit);
  for (const candidate of defaultDbCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `找不到 mnemon.db；试过：\n  ${defaultDbCandidates().join('\n  ')}\n可用 --db 指定`,
  );
}

/* ------------------------------------------------------------------ *
 * 主入口
 * ------------------------------------------------------------------ */

export function runMigration(options = {}) {
  const apply = options.apply === true;
  const to = resolve(options.to ?? DEFAULT_DIR);
  if (apply && options.allowProduction !== true && samePath(to, DEFAULT_DIR)) {
    throw new Error(
      `拒绝写入真实数据目录：${to}\n真实 yanyan-core 要等 owner 点头；确认后加 --allow-production（或先 --to 指向临时目录）`,
    );
  }
  const memoriesFile = resolve(options.memoriesFile ?? defaultMemoriesFile());
  const dbFile = findDbFile(options.dbFile);
  const handoverDir = resolve(options.handoverDir ?? DEFAULT_HANDOVER_DIR);
  const peopleFile = resolve(options.peopleFile ?? join(handoverDir, '群与人物备忘.md'));

  const warnings = [];
  const memories = readRuntimeMemories(memoriesFile, warnings);
  const insights = readInsights(dbFile, warnings);
  const handovers = readHandoverSources(handoverDir, warnings);
  const people = readPeopleSource(peopleFile, warnings);

  const source = { memories, insights, handovers, people };
  const snapshot = readTargetSnapshot(to, warnings);
  const nums = readNextNumbers(to);
  const plan = buildPlan(source, snapshot, nums);

  const summary = summarize(plan, {
    apply,
    to,
    snapshot,
    memoriesFile,
    dbFile,
    handoverDir,
    peopleFile,
    memoriesTotal: memories.total,
    insightsTotal: insights.total,
    handoverOtherFiles: handovers.otherFiles,
    handoverBakCount: handovers.bakCount,
    warnings,
  });

  if (!apply) return summary;

  summary.backup = backupIfNeeded(to);
  const store = createStore(to);
  const oldToNew = new Map();
  const written = {
    core: 0,
    others: 0,
    ledgerRecords: 0,
    ledgerAttached: 0,
    ledgerUnattached: 0,
    handover: 0,
    people: 0,
  };

  for (const item of plan.core) {
    if (item.action === 'create') {
      const data = {
        zone: item.zone,
        title: item.title,
        body: item.body,
        keywords: [],
        scope: item.scope,
        createdAt: item.createdAt || undefined,
      };
      if (item.zone === 'B') data.remind = { mode: 'fixed', atStart: true, watermark: null };
      if (item.zone === 'C') data.remind = { mode: 'every_x', everyX: 5 };
      const created = store.createEntry(data, MIGRATION_AUDIT);
      item.id = created.id;
      written.core += 1;
    }
    oldToNew.set(item.oldId, item.id);
  }

  for (const item of plan.others) {
    if (item.action !== 'create') continue;
    store.createEntry(
      {
        zone: 'D',
        title: item.title,
        body: item.content,
        keywords: item.keywords,
        scope: { all: true, sessions: [] },
        createdAt: item.createdAt || undefined,
      },
      MIGRATION_AUDIT,
    );
    written.others += 1;
  }

  // 账本：M1 没有「追加自定义 at/reason 的 record」API，按文档 JSONL 格式直接追写。
  const recordKeys = new Set(snapshot.recordKeys);
  for (const item of plan.ledger) {
    const key = recordKey(item.record);
    if (recordKeys.has(key)) continue;
    const targetId = item.oldCode ? oldToNew.get(item.oldCode) ?? null : null;
    const file = targetId
      ? join(to, 'records', `${targetId}.jsonl`)
      : join(to, 'records', '_ledger.jsonl');
    appendJsonl(file, item.record);
    recordKeys.add(key);
    written.ledgerRecords += 1;
    if (targetId) written.ledgerAttached += 1;
    else written.ledgerUnattached += 1;
  }

  for (const item of plan.handovers) {
    if (item.action !== 'create') continue;
    store.appendHandover(item.day, { title: item.title, text: item.text, session: '' });
    written.handover += 1;
  }

  for (const person of plan.people) {
    if (person.action !== 'create') continue;
    store.upsertPerson(
      {
        id: person.id,
        name: person.name,
        aliases: person.aliases,
        body: person.body,
        keywords: person.keywords ?? [],
      },
      MIGRATION_AUDIT,
    );
    written.people += 1;
  }

  if (written.core + written.others + written.handover + written.people > 0) {
    store.rebuildIndex();
  }
  const storeWarnings = store.getWarnings();
  for (const warning of storeWarnings) summary.warnings.push(`core-store: ${warning}`);

  summary.written = written;
  summary.mapping = plan.core.map((item) => ({
    oldId: item.oldId,
    newId: item.id,
    zone: item.zone,
    title: item.title,
  }));
  summary.after = countAfter(to, summary.warnings);
  return summary;
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

export function parseArgs(argv) {
  const out = {
    apply: false,
    to: DEFAULT_DIR,
    memoriesFile: undefined,
    dbFile: undefined,
    handoverDir: undefined,
    peopleFile: undefined,
    allowProduction: false,
    json: false,
    help: false,
  };
  const valueOf = (arg, index) => {
    const eq = arg.indexOf('=');
    if (eq >= 0) return { value: arg.slice(eq + 1), next: index };
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`参数缺少值：${arg}`);
    }
    return { value, next: index + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const key = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    switch (key) {
      case '--apply':
        out.apply = true;
        break;
      case '--dry-run':
        out.apply = false;
        break;
      case '--to': {
        const { value, next } = valueOf(arg, i);
        out.to = value;
        i = next;
        break;
      }
      case '--memories': {
        const { value, next } = valueOf(arg, i);
        out.memoriesFile = value;
        i = next;
        break;
      }
      case '--db': {
        const { value, next } = valueOf(arg, i);
        out.dbFile = value;
        i = next;
        break;
      }
      case '--handover-dir': {
        const { value, next } = valueOf(arg, i);
        out.handoverDir = value;
        i = next;
        break;
      }
      case '--people': {
        const { value, next } = valueOf(arg, i);
        out.peopleFile = value;
        i = next;
        break;
      }
      case '--allow-production':
        out.allowProduction = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  return out;
}

export const USAGE = [
  '用法：node scripts/migrate-mnemon.mjs [--apply] [--to <dir>] [--json]',
  '',
  '默认 dry-run（只报数、不写盘）。--apply 才写；目标已有数据会先备份到 <dir>.bak-<时间>。',
  '真实数据目录（默认 yanyan-core）的 --apply 还需要 --allow-production（等 owner 点头）。',
  '',
  '可选来源覆盖（测试/换机用）：',
  '  --memories <file>      默认 ~/.mnemon/runtime/memories.json',
  '  --db <file>            默认探测 ~/.dsh/profiles/desktop/.mnemon-data/data/default/mnemon.db',
  '                         与 ~/.mnemon-data/data/default/mnemon.db',
  '  --handover-dir <dir>   默认 G:\\yanyan-workspace\\report-cache',
  '  --people <file>        默认 <handover-dir>/群与人物备忘.md',
].join('\n');

export function formatSummary(summary) {
  const lines = [];
  lines.push(
    `[M3 迁移] 模式：${summary.mode === 'apply' ? 'APPLY（写盘）' : 'DRY-RUN（不写盘；加 --apply 才写）'}`,
  );
  lines.push(`目标目录：${summary.target}${summary.targetExisted ? '（已存在）' : '（不存在）'}`);
  const s = summary.sources;
  const p = summary.planned;
  lines.push('来源：');
  lines.push(`  memories.json：${s.memoriesFile}（${s.memoriesTotal} 条）`);
  lines.push(
    `  mnemon.db：${s.dbFile}（活跃 insights ${s.insightsTotal}：账本 ${s.ledgerTotal} / 其他 ${s.otherTotal}；只读 immutable=1）`,
  );
  lines.push(
    `  旧交接：${s.handoverDir}（严格 交接-YYYY-MM-DD.md ${s.handoverStrict} 份 + 日期归属 ${s.handoverExtra} 份 = ${s.handoverMatched} 份；未识别 ${s.handoverOtherFiles.length} 份；.bak 跳过 ${s.handoverBakCount} 份）`,
  );
  lines.push(`  人物底本：${s.peopleFile}（解析出 ${p.people.total} 条）`);
  lines.push('');
  lines.push('计划（对现有目标的去重后）：');
  lines.push(
    `  核心条目：${p.core.total} 条 → A ${p.core.byZone.A.total} / B ${p.core.byZone.B.total} / C ${p.core.byZone.C.total} / D 0；新建 ${p.core.create}，已存在跳过 ${p.core.skip}`,
  );
  for (const sample of summary.samples.core) {
    lines.push(`    ${sample.id}  [${sample.zone}] ${sample.title}`);
  }
  lines.push(
    `  D 区：${p.others.total} 条；新建 ${p.others.create}，已存在跳过 ${p.others.skip}`,
  );
  for (const sample of summary.samples.others) {
    lines.push(`    ${sample.id}  ${sample.title}`);
  }
  lines.push(
    `  账本记录：${p.ledgerRecords.total} 条 → 挂条目 ${p.ledgerRecords.mapped} / _ledger.jsonl ${p.ledgerRecords.unmapped}；待写 ${p.ledgerRecords.create}，已有跳过 ${p.ledgerRecords.skip}`,
  );
  lines.push(
    `  交接：${p.handover.total} 条（${p.handover.days.length} 天）；新建 ${p.handover.create}，跳过 ${p.handover.skip}`,
  );
  lines.push(
    `  人物：${p.people.total} 条（${p.people.ids.join(', ')}）；新建 ${p.people.create}，跳过 ${p.people.skip}`,
  );
  if (summary.backup) lines.push(`  已备份：${summary.backup}`);
  if (summary.written) {
    const w = summary.written;
    lines.push('');
    lines.push(
      `实际写入：核心 ${w.core}，D ${w.others}，账本记录 ${w.ledgerRecords}（挂条目 ${w.ledgerAttached} / _ledger ${w.ledgerUnattached}），交接 ${w.handover}，人物 ${w.people}`,
    );
  }
  if (summary.after) {
    const a = summary.after;
    lines.push(
      `写后核对：A ${a.zones.A} / B ${a.zones.B} / C ${a.zones.C} / D ${a.zones.D}（共 ${a.entriesTotal} 条）；账本记录 ${a.ledgerRecords} 条；交接 ${a.handoverItems} 条（${a.handoverDays.length} 天）；人物 ${a.people.length} 条（${a.people.join(', ') || '无'}）；records 总行 ${a.recordsTotal}`,
    );
  }
  const warnings = summary.warnings ?? [];
  if (warnings.length > 0) {
    lines.push('');
    lines.push(`警告（${warnings.length}）：`);
    for (const warning of warnings.slice(0, 20)) lines.push(`  - ${warning}`);
    if (warnings.length > 20) lines.push(`  … 另有 ${warnings.length - 20} 条（--json 看全量）`);
  }
  if (s.handoverOtherFiles.length > 0) {
    lines.push('');
    lines.push(
      `未识别的交接文件（${s.handoverOtherFiles.length} 份，未迁）：${s.handoverOtherFiles.join('、')}`,
    );
  }
  return lines.join('\n');
}

export function cli(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`[M3 迁移] 参数错误：${error.message}\n\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  try {
    const summary = runMigration({
      apply: args.apply,
      to: args.to,
      memoriesFile: args.memoriesFile,
      dbFile: args.dbFile,
      handoverDir: args.handoverDir,
      peopleFile: args.peopleFile,
      allowProduction: args.allowProduction,
    });
    process.stdout.write(
      args.json ? `${JSON.stringify(summary, null, 2)}\n` : `${formatSummary(summary)}\n`,
    );
  } catch (error) {
    process.stderr.write(`[M3 迁移] 失败：${error && error.stack ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) cli(process.argv.slice(2));
