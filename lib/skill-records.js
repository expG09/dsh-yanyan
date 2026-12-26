/**
 * 技能修改记录（M4 追加）：每个技能一份 `skill-records/<技能名>.jsonl`，一行一条。
 *
 * 存哪儿：`<coreDir>/skill-records/<技能名>.jsonl`（由调用方传 coreDir 推出来；**不放 .dsh/skills**）。
 * 一条记录的形状（JSONL 一行）：
 *   {
 *     at: ISO 时间,
 *     by: 'owner' | 'legacy' | …,
 *     action: 'create' | 'update' | 'toggle' | 'delete' | 'legacy' | 'legacy-index',
 *     reason: 理由（没填就是 DEFAULT_SKILL_RECORD_REASON）,
 *     before: {content} | {enabled} | null,
 *     after:  {content} | {enabled} | null,
 *     backup?: 备份文件绝对路径,
 *     legacy?: { file, heading?, index?, line?, source }   // 旧 md 导入的来源
 *   }
 *
 * 旧记录迁移：`report-cache/技能修改记录/*.md`：
 *   - `<技能名>.md` 按 `## ` 小节拆成多条（每条的 after.content 是小节原文，含标题行；开头/标题/引文
 *     也算一条），时间从标题里的 `YYYY-MM-DD[ HH:MM]` 尽力解析，解析不出用文件 mtime；
 *   - `_索引.md` 的表格行按「技能」列（`/`、`、`、`,` 分隔，去掉「（新）」）拆到各技能的记录里
 *     （after.content 是原始整行），并把整份索引原样存进 `_index.jsonl` 一条（不丢信息）；
 *   - 每条旧记录带 `legacy.source`（如 `md:comfy-env.md:2` / `index:_索引.md:52`），导入时按
 *     existing.legacy.source 去重 → 重复跑 `--apply` 不会重复写。
 *
 * 纯 Node ESM，只依赖 node:fs / node:path，不 import @deepseek-ai/*，不碰 DSH API。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 技能记录目录名（在 coreDir 下）。 */
export const SKILL_RECORDS_DIRNAME = 'skill-records';

/** 没填理由时写进记录的默认文案。 */
export const DEFAULT_SKILL_RECORD_REASON = '（未填理由）';

/** 记录/文件夹名：与 index.js 的 SKILL_ID_RE 一致，另外允许首字符 `_`（`_index` 整份索引）。 */
const RECORD_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** coreDir → `<coreDir>/skill-records`（不创建）。 */
export function skillRecordsDir(coreDir) {
  return join(String(coreDir ?? ''), SKILL_RECORDS_DIRNAME);
}

/** 技能名/记录文件名是否合法；不合法就抛。 */
export function checkSkillRecordId(skillId) {
  if (typeof skillId !== 'string' || !RECORD_ID_RE.test(skillId)) {
    throw new Error(`技能修改记录名不合法: ${String(skillId)}`);
  }
  return skillId;
}

/** 理由：去首尾空白；没填（undefined/null/非字符串/空白）就用默认文案。 */
export function normalizeSkillRecordReason(reason) {
  if (typeof reason !== 'string') return DEFAULT_SKILL_RECORD_REASON;
  const trimmed = reason.trim();
  return trimmed === '' ? DEFAULT_SKILL_RECORD_REASON : trimmed;
}

/**
 * 追加一条技能修改记录。返回落盘的记录对象。
 * `record` 里只认我们关心的字段（其它字段丢掉），`at` 缺省为当前时间，`by` 缺省 'owner'。
 */
export function appendSkillRecord(recordsDir, skillId, record = {}) {
  checkSkillRecordId(skillId);
  const src = isPlainObject(record) ? record : {};
  const entry = {
    at: typeof src.at === 'string' && src.at.trim() !== '' ? src.at : new Date().toISOString(),
    by: typeof src.by === 'string' && src.by.trim() !== '' ? src.by.trim() : 'owner',
    action: typeof src.action === 'string' && src.action.trim() !== '' ? src.action.trim() : 'unknown',
    reason: normalizeSkillRecordReason(src.reason),
    before: src.before === undefined ? null : src.before,
    after: src.after === undefined ? null : src.after,
  };
  if (typeof src.backup === 'string' && src.backup !== '') entry.backup = src.backup;
  if (isPlainObject(src.legacy)) entry.legacy = src.legacy;
  mkdirSync(recordsDir, { recursive: true });
  appendFileSync(join(recordsDir, `${skillId}.jsonl`), `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

/**
 * 读一个技能的全部修改记录（文件顺序：旧→新）。坏行跳过，警告挂在返回数组的**不可枚举**
 * `.warnings` 上（JSON.stringify / 展开都不会带上）；文件不存在返回空数组。
 */
export function readSkillRecords(recordsDir, skillId) {
  checkSkillRecordId(skillId);
  const file = join(recordsDir, `${skillId}.jsonl`);
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const records = [];
  const warnings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue;
    try {
      const parsed = JSON.parse(lines[i]);
      if (!isPlainObject(parsed)) {
        warnings.push(`跳过损坏的技能记录行：${skillId}.jsonl:${i + 1}（顶层不是对象）`);
        continue;
      }
      records.push(parsed);
    } catch (err) {
      warnings.push(`跳过损坏的技能记录行：${skillId}.jsonl:${i + 1}（${errorMessage(err)}）`);
    }
  }
  Object.defineProperty(records, 'warnings', {
    value: warnings,
    enumerable: false,
    configurable: true,
  });
  return records;
}

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

/* ─────────────────────────── 旧 md 记录解析 ─────────────────────────── */

function toLf(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
}

/**
 * 把一份旧 `<技能名>.md` 按 `## ` 小节切开。返回 `[{heading, text}]`：
 *   - heading 是 `## ` 后面的那行（不含 `## `）；文件开头（标题/引文）那段的 heading 是 ''；
 *   - text 是该小节的原文（含它的 `## ` 标题行；开头段含 `# 标题` 与引文）；
 *   - 空小节丢掉。把各条 text 用 '\n' 连起来 = 原文件（除结尾空行）。
 */
export function splitLegacyMarkdown(text) {
  const lines = toLf(text).split('\n');
  const sections = [];
  let current = null;
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (current !== null) sections.push(current);
      current = { heading: line.replace(/^##\s+/, '').trim(), lines: [line] };
    } else {
      if (current === null) current = { heading: '', lines: [] };
      current.lines.push(line);
    }
  }
  if (current !== null) sections.push(current);
  return sections
    .map((section) => ({ heading: section.heading, text: section.lines.join('\n') }))
    .filter((section) => section.text.trim() !== '');
}

/** 从旧标题（`## 2026-11-28 22:25 · …`）里尽力解析时间；解析不出返回 null。 */
export function parseLegacyHeadingDate(heading) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(String(heading ?? '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return null;
  }
  return date.toISOString();
}

/** 把 `|` 表格行拆成单元格（去掉首尾空单元）；不是表格行返回 []。 */
function splitTableRow(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return [];
  const parts = trimmed.split('|');
  parts.shift();
  parts.pop();
  return parts.map((cell) => cell.trim());
}

/** 索引表的「技能」列 → 技能名数组（去掉「（新）」，按 / 、 , 分隔去重）。 */
export function parseSkillNamesFromIndexCell(cell) {
  const cleaned = String(cell ?? '').replace(/[（(]\s*新\s*[)）]/g, '');
  const names = [];
  for (const piece of cleaned.split(/[/、,，]/)) {
    const name = piece.trim();
    if (name !== '' && RECORD_ID_RE.test(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * 读旧目录（`report-cache/技能修改记录`）里所有 md，转成待写入的记录（不写盘）。
 * 返回 `{ records: [{skillId, source, record}], warnings: [] }`，每条 record 已带 legacy.source。
 */
export function collectLegacySkillRecords(legacyDir) {
  const out = { records: [], warnings: [] };
  let names;
  try {
    names = readdirSync(legacyDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return out;
    throw err;
  }
  const mdFiles = names.filter((name) => name.toLowerCase().endsWith('.md')).sort();
  for (const fileName of mdFiles) {
    const file = join(legacyDir, fileName);
    let stat;
    let raw;
    try {
      stat = statSync(file);
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      out.warnings.push(`跳过读不了的旧记录 ${fileName}：${errorMessage(err)}`);
      continue;
    }
    const mtimeIso = stat.mtime.toISOString();
    const baseName = fileName.replace(/\.md$/i, '');
    if (baseName.startsWith('_')) {
      // 索引类文件：整份原样存一份到 _index.jsonl（不丢信息），再把表格行按技能拆到各技能。
      const wholeSource = `index:${fileName}:whole`;
      out.records.push({
        skillId: '_index',
        source: wholeSource,
        record: {
          at: mtimeIso,
          by: 'legacy',
          action: 'legacy-index',
          reason: `旧《技能修改记录》索引原样保存（${fileName}）`,
          before: null,
          after: { content: raw },
          legacy: { file: fileName, whole: true, source: wholeSource },
        },
      });
      const lines = toLf(raw).split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const cells = splitTableRow(lines[i]);
        if (cells.length < 5) continue;
        const [dateCell, skillCell, what, why, who] = cells;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateCell)) continue;
        const skills = parseSkillNamesFromIndexCell(skillCell);
        if (skills.length === 0) continue;
        const at = parseLegacyHeadingDate(dateCell) ?? mtimeIso;
        for (const skillId of skills) {
          const source = `index:${fileName}:${i + 1}:${skillId}`;
          out.records.push({
            skillId,
            source,
            record: {
              at,
              by: 'legacy',
              action: 'legacy-index',
              reason: why !== '' ? why : '旧《技能修改记录》索引行',
              before: null,
              after: { content: lines[i].trim() },
              legacy: { file: fileName, heading: dateCell, line: i + 1, source },
            },
          });
        }
      }
    } else {
      if (!RECORD_ID_RE.test(baseName)) {
        out.warnings.push(`跳过名字不合法的旧记录文件：${fileName}`);
        continue;
      }
      const sections = splitLegacyMarkdown(raw);
      for (let i = 0; i < sections.length; i += 1) {
        const section = sections[i];
        const source = `md:${fileName}:${i}`;
        const heading = section.heading;
        out.records.push({
          skillId: baseName,
          source,
          record: {
            at: parseLegacyHeadingDate(heading) ?? mtimeIso,
            by: 'legacy',
            action: 'legacy',
            reason: heading !== '' ? heading : `旧《技能修改记录》开头（${fileName}）`,
            before: null,
            after: { content: section.text },
            legacy: { file: fileName, heading, index: i, source },
          },
        });
      }
    }
  }
  return out;
}

/**
 * 导入旧 md → `<recordsDir>/<skillId>.jsonl`。
 * 默认 dry-run（不写盘）；`apply:true` 才写。按 existing.legacy.source 去重，可反复跑。
 * 返回 `{ ok, apply, legacyDir, recordsDir, planned, added, skipped, skills: [...], warnings }`。
 */
export function importLegacySkillRecords(options = {}) {
  const legacyDir = options.legacyDir;
  const recordsDir = options.recordsDir;
  const apply = options.apply === true;
  if (typeof legacyDir !== 'string' || legacyDir === '') throw new Error('缺少 legacyDir');
  if (typeof recordsDir !== 'string' || recordsDir === '') throw new Error('缺少 recordsDir');

  const collected = collectLegacySkillRecords(legacyDir);
  const bySkill = new Map();
  for (const item of collected.records) {
    const list = bySkill.get(item.skillId) ?? [];
    list.push(item);
    bySkill.set(item.skillId, list);
  }
  const result = {
    ok: true,
    apply,
    legacyDir,
    recordsDir,
    planned: collected.records.length,
    added: 0,
    skipped: 0,
    skills: [],
    warnings: [...collected.warnings],
  };
  for (const [skillId, items] of bySkill) {
    let existing = [];
    try {
      existing = readSkillRecords(recordsDir, skillId);
    } catch (err) {
      result.warnings.push(`读已有记录失败 ${skillId}：${errorMessage(err)}`);
      existing = [];
    }
    const seen = new Set(
      existing.map((record) => (record && record.legacy ? record.legacy.source : null)).filter(Boolean),
    );
    let added = 0;
    let skipped = 0;
    for (const item of items) {
      if (seen.has(item.source)) {
        skipped += 1;
        continue;
      }
      if (apply) appendSkillRecord(recordsDir, skillId, item.record);
      seen.add(item.source);
      added += 1;
    }
    result.added += added;
    result.skipped += skipped;
    result.skills.push({ skillId, planned: items.length, added, skipped });
  }
  return result;
}
