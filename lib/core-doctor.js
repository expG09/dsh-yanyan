/**
 * 核心数据的每日检查（M5，纯 Node ESM，不 import 任何 @deepseek-ai 包）。
 *
 * 查什么（对应 docs/core/M5-收尾.md §2）：
 *   1. index.json 与 entries/ people/ handover/ 实际数据是否一致；不一致就 rebuildIndex()。
 *   2. records/<id>.jsonl 的 id 是否都有对应条目或人物：条目 = entries/ 或 trash/ 里的软删条目
 *      （软删后记录照留，不能把合法的软删记录报成孤儿）；人物 = people/；`_ledger` 例外。
 *   3. 条目的 scope.sessions 是否「空话」（all=false 但 sessions 为空；all=true 却写了 sessions
 *      被忽略；含空串/非字符串）；remind 是否合法（B: atStart 布尔、watermark 0–100 数字/null；
 *      C: everyX 正整数；A/D 不看 remind）。
 *   4. 交接区：旧天库 handover/<YYYY-MM-DD>.jsonl 与 index.handover 一致；新区的待做区
 *      handover/todo.jsonl（T 编号、重复、字段）与 index.todo 一致、每日
 *      handover/daily/<YYYY-MM-DD>.jsonl（编号、n、重复、id 与文件日期/序号不符、字段）与
 *      index.daily 一致；坏文件名、坏行、缺 id；trash 条目是否还留在 entries/ 或 index.zones
 *      （还留在 entries/ 里 = 会被注入）。
 *   5. 数据目录是否可写（写一个探针文件再删；不落盘任何东西）。
 *
 * 只自动修 index（派生数据，重建是安全的）；其它问题只报告，不改数据。
 * 每次检查写一行（或几行）人读的日志到 options.logFile（index.js 传 ~/.dsh/aux/doctor.log）。
 */

import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createStore } from './core-store.js';
import { randomUUID } from 'node:crypto';

/** 启动后延迟多久跑第一次（给宿主把数据/设置准备完的时间）。 */
export const DOCTOR_INITIAL_DELAY_MS = 15_000;
/** 之后每 24 小时一次。 */
export const DOCTOR_INTERVAL_MS = 24 * 60 * 60 * 1000;

const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const LEDGER_RECORD_ID = '_ledger';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
}

/** 稳定序列化：对象键排序，用来比较两份派生索引（忽略键顺序、updatedAt）。 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function indexFingerprint(index) {
  const src = isPlainObject(index) ? index : {};
  return canonical({
    zones: src.zones,
    keywords: src.keywords,
    people: src.people,
    handover: src.handover,
    // M6 新字段；老 index 缺这两个键时按空处理，不因为升级本身天天报「不一致」
    daily: src.daily ?? {},
    todo: src.todo ?? 0,
    // 日记区（2026-12-22 加）：老 index 缺这两个键时同样按空处理
    diary: src.diary ?? {},
    wish: src.wish ?? 0,
  });
}

function isRealDay(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  if (month < 1 || month > 12 || date < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return date <= daysInMonth;
}

/** 读目录；不存在返回 []，其它错误抛出去（调用方收成 problem）。 */
function listDir(path) {
  try {
    return readdirSync(path);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * 检查一个条目里不会自动修的两类字段，返回问题数组 [{code,message}]（不抛错）。
 *   - scope：DSH 注入层对坏 scope 的宽容行为（scope 不是对象 → 当 all:true）不是我们想要的，
 *     所以只要字段存在且不合契约就报；all=false 且 sessions 为空 = 谁都不生效（空话）；
 *     all=true 却写了 sessions = 白写（会被忽略）。
 *   - remind：按区检查注入层真正会读的字段。
 */
export function validateEntryFields(entry) {
  const problems = [];
  const id = typeof entry?.id === 'string' && entry.id !== '' ? entry.id : '(无 id)';
  const push = (code, message) => problems.push({ code, message: `【${id}】${message}` });

  if (!['A', 'B', 'C', 'D'].includes(entry?.zone)) {
    push('entry_zone_invalid', `zone 非法（${JSON.stringify(entry?.zone)}），不会被任何区注入`);
  }

  // core：条目标记（true=核心条文），不是区；缺省/老条目按 false，出现就必须是布尔
  if (entry?.core !== undefined && typeof entry.core !== 'boolean') {
    push('entry_core_invalid', `core 必须是布尔值（当前 ${JSON.stringify(entry.core)}）`);
  }

  // scope
  const scope = entry?.scope;
  if (scope !== undefined && scope !== null) {
    if (!isPlainObject(scope)) {
      push('scope_invalid', 'scope 必须是对象');
    } else {
      let all = undefined;
      let sessions = [];
      let scopeOk = true;
      if (scope.all !== undefined) {
        if (typeof scope.all !== 'boolean') {
          push('scope_invalid', 'scope.all 必须是布尔值');
          scopeOk = false;
        } else {
          all = scope.all;
        }
      }
      if (scope.sessions !== undefined) {
        if (!Array.isArray(scope.sessions)) {
          push('scope_invalid', 'scope.sessions 必须是字符串数组');
          scopeOk = false;
        } else {
          sessions = scope.sessions;
          if (sessions.some((item) => typeof item !== 'string' || item.trim() === '')) {
            push('scope_invalid', 'scope.sessions 含空串或非字符串项');
            scopeOk = false;
          }
          if (new Set(sessions.map((item) => String(item).trim())).size !== sessions.length) {
            push('scope_invalid', 'scope.sessions 有重复项（同一会话写了两遍）');
            scopeOk = false;
          }
        }
      }
      const validSessions = sessions.filter((item) => typeof item === 'string' && item.trim() !== '');
      const effectiveAll = all === undefined ? validSessions.length === 0 : all;
      if (scopeOk) {
        if (!effectiveAll && validSessions.length === 0) {
          push('scope_empty', 'scope.all=false 但 sessions 为空：这条规则对谁都不生效（空话）');
        } else if (effectiveAll === true && validSessions.length > 0) {
          push(
            'scope_ignored_sessions',
            `scope.all=true 却写了 ${validSessions.length} 个 sessions：全量生效时 sessions 会被忽略（白写）`,
          );
        }
      }
    }
  }

  // remind
  const remind = entry?.remind;
  if (remind !== undefined && remind !== null) {
    if (!isPlainObject(remind)) {
      push('remind_invalid', 'remind 必须是对象');
    } else if (entry?.zone === 'B') {
      if (remind.atStart !== undefined && typeof remind.atStart !== 'boolean') {
        push('remind_invalid', `B 区 remind.atStart 必须是布尔值（当前 ${JSON.stringify(remind.atStart)}）`);
      }
      const watermark = remind.watermark;
      if (
        watermark !== undefined &&
        watermark !== null &&
        (typeof watermark !== 'number' || !Number.isFinite(watermark) || watermark < 0 || watermark > 100)
      ) {
        push(
          'remind_invalid',
          `B 区 remind.watermark 必须是 0–100 的数字或 null（当前 ${JSON.stringify(watermark)}）`,
        );
      }
    } else if (entry?.zone === 'C') {
      if (remind.everyX !== undefined) {
        let everyX = remind.everyX;
        if (typeof everyX === 'string' && everyX.trim() !== '') everyX = Number(everyX);
        if (!Number.isInteger(everyX) || everyX < 1) {
          push('remind_invalid', `C 区 remind.everyX 必须是正整数（当前 ${JSON.stringify(remind.everyX)}）`);
        }
      }
    }
  }

  return problems;
}

/** 产出一段可读的检查日志（多行，以换行结尾）。 */
export function formatDoctorLogEntry(result) {
  const counts = isPlainObject(result.counts) ? result.counts : {};
  const countText = ['entries', 'people', 'trash', 'records', 'handoverDays', 'handoverItems', 'dailyDays', 'dailyItems', 'todo', 'diaryDays', 'diaryItems', 'wish']
    .filter((key) => typeof counts[key] === 'number')
    .map((key) => `${key}=${counts[key]}`)
    .join(' ');
  const lines = [
    `${result.at} 核心检查 ${result.ok ? 'OK' : `发现 ${result.problems.length} 个问题`} dir=${result.dir}${countText ? ` ${countText}` : ''}`,
  ];
  for (const fixed of result.fixed ?? []) lines.push(`  已修复[${fixed.code}] ${fixed.message}`);
  for (const problem of result.problems ?? []) lines.push(`  问题[${problem.code}] ${problem.message}`);
  return `${lines.join('\n')}\n`;
}

/** 给 pre-step 的简短提醒文本（<system-reminder> 包着，带「核心检查」）。 */
export function renderDoctorReminder(result) {
  const problems = Array.isArray(result?.problems) ? result.problems : [];
  const clip = (text, n) => (text.length > n ? `${text.slice(0, n)}…` : text);
  const shown = problems.slice(0, 3).map((problem) => {
    const message = String(problem?.message ?? problem ?? '').replace(/\s+/g, ' ').trim();
    return clip(message, 140);
  });
  const more = problems.length > shown.length ? `；另有 ${problems.length - shown.length} 个` : '';
  const where = result?.logFile ? `详见 ${result.logFile}` : '详见 doctor.log';
  return [
    '<system-reminder>',
    `核心检查：发现 ${problems.length} 个问题——${shown.join('；')}${more}。${where}`,
    '</system-reminder>',
  ].join('\n');
}

/**
 * 立刻跑一遍检查（同步）。不抛错：连“建 store 都失败”也收成 problems 返回。
 * @param {{dir:string, logFile?:string, now?:Date}} options dir 必须是 coreDir 绝对路径（会 resolve）。
 */
export function runCoreDoctor(options = {}) {
  if (typeof options.dir !== 'string' || options.dir.trim() === '') {
    throw new TypeError('runCoreDoctor 需要非空的 dir（coreDir）');
  }
  const dir = resolve(options.dir.trim());
  const logFile = typeof options.logFile === 'string' && options.logFile.trim() !== ''
    ? resolve(options.logFile.trim())
    : null;
  const now = options.now instanceof Date ? options.now : new Date();
  const problems = [];
  const fixed = [];
  const warnings = [];
  const counts = {};
  const seenProblems = new Set();

  const addProblem = (code, message) => {
    const key = `${code}\u0000${message}`;
    if (seenProblems.has(key)) return;
    seenProblems.add(key);
    problems.push({ code, message });
  };
  const addWarning = (text) => {
    if (typeof text !== 'string' || text === '') return;
    if (!warnings.includes(text)) warnings.push(text);
  };
  const takeWarnings = (value) => {
    if (!value || !Array.isArray(value.warnings)) return;
    for (const text of value.warnings) addWarning(text);
  };

  const finish = () => {
    for (const text of warnings) addProblem('store_warning', text);
    const result = {
      ok: problems.length === 0,
      at: now.toISOString(),
      dir,
      counts,
      fixed,
      problems,
      warnings,
      logFile,
      logWritten: false,
    };
    if (logFile !== null) {
      try {
        mkdirSync(dirname(logFile), { recursive: true });
        appendFileSync(logFile, formatDoctorLogEntry(result), 'utf8');
        result.logWritten = true;
      } catch (error) {
        result.logWritten = false;
        result.logError = errorMessage(error);
        addProblem('doctor_log_unwritable', `写检查日志失败（${logFile}）：${result.logError}`);
        result.ok = false;
      }
    }
    return result;
  };

  // 5. 数据目录可写（先探针；不可写也继续尽量读/报告，别把“写不进去”说成“没问题”）
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.doctor-write-test-${process.pid}-${randomUUID()}`);
    writeFileSync(probe, 'ok', 'utf8');
    try {
      unlinkSync(probe);
    } catch {
      /* 删不掉不影响「能写」的结论 */
    }
  } catch (error) {
    addProblem('core_dir_not_writable', `数据目录不可写（${dir}）：${errorMessage(error)}`);
  }

  // 1. 先读旧 index.json —— 必须在 createStore 之前：core-store 的 ensureLayout 遇到缺失的
  //    index 会自动建一个，之后就看不出来“它原来缺了”，fixed 也就不会记这一笔。
  let oldIndex = null;
  let oldIndexBad = false;
  try {
    oldIndex = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
    if (!isPlainObject(oldIndex)) oldIndexBad = true;
  } catch (error) {
    oldIndexBad = true;
    oldIndex = null;
  }

  let store;
  try {
    store = createStore(dir);
  } catch (error) {
    addProblem('core_layout_failed', `无法打开核心数据目录（${dir}）：${errorMessage(error)}`);
    return finish();
  }

  // 1. index.json：总是 rebuild（派生数据），再和旧的（忽略 updatedAt）比，变了才算修过。
  let rebuiltIndex = null;
  try {
    rebuiltIndex = store.rebuildIndex();
    takeWarnings(rebuiltIndex);
    if (oldIndexBad) {
      fixed.push({ code: 'index_rebuilt', message: 'index.json 缺失或损坏，已按实际数据重建' });
    } else if (indexFingerprint(oldIndex) !== indexFingerprint(rebuiltIndex)) {
      fixed.push({ code: 'index_rebuilt', message: 'index.json 与 entries / people / handover 实际数据不一致，已重建' });
    }
  } catch (error) {
    addProblem('index_rebuild_failed', `重建 index.json 失败：${errorMessage(error)}`);
  }
  const indexRef = rebuiltIndex ?? oldIndex;

  // 2/3. 条目、人物、垃圾箱（读失败不崩）
  let entries = [];
  let people = [];
  let trash = [];
  const entryFiles = listDirSafe(join(dir, 'entries'), addProblem, 'entries_read_failed');
  const peopleFiles = listDirSafe(join(dir, 'people'), addProblem, 'people_read_failed');
  const trashFiles = listDirSafe(join(dir, 'trash'), addProblem, 'trash_read_failed');
  try {
    entries = store.listEntries();
    takeWarnings(entries);
  } catch (error) {
    addProblem('entries_read_failed', `读取条目失败：${errorMessage(error)}`);
  }
  try {
    people = store.listPeople();
    takeWarnings(people);
  } catch (error) {
    addProblem('people_read_failed', `读取人物失败：${errorMessage(error)}`);
  }
  try {
    trash = store.listTrash();
    takeWarnings(trash);
  } catch (error) {
    addProblem('trash_read_failed', `读取垃圾箱失败：${errorMessage(error)}`);
  }
  counts.entries = Array.isArray(entries) ? entries.length : 0;
  counts.people = Array.isArray(people) ? people.length : 0;
  counts.trash = Array.isArray(trash) ? trash.length : 0;

  const entryIds = new Set();
  for (const entry of entries) {
    if (entry && typeof entry.id === 'string') entryIds.add(entry.id);
    for (const problem of validateEntryFields(entry)) addProblem(problem.code, problem.message);
  }
  // 文件名与条目 id 必须一致：否则 records/trash 按 id 找会对不上，注入也只认对象里的 zone/id。
  const entryFileStems = new Set(
    (Array.isArray(entryFiles) ? entryFiles : [])
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length)),
  );
  for (const entry of entries) {
    if (entry && typeof entry.id === 'string' && !entryFileStems.has(entry.id)) {
      addProblem('entry_file_mismatch', `条目 id=${entry.id} 在 entries/ 里没有同名文件（id 与文件名不一致）`);
    }
  }
  for (const stem of entryFileStems) {
    if (entryIds.has(stem)) continue;
    const obj = readJsonSafe(join(dir, 'entries', `${stem}.json`));
    if (isPlainObject(obj)) {
      addProblem('entry_file_mismatch', `entries/${stem}.json 里的 id 是 ${JSON.stringify(obj.id)}，与文件名不一致`);
    }
  }
  const personIds = new Set();
  for (const person of people) {
    if (person && typeof person.id === 'string') personIds.add(person.id);
  }
  const trashIds = new Set();
  for (const item of trash) {
    if (item && typeof item.id === 'string') trashIds.add(item.id);
  }
  for (const name of Array.isArray(trashFiles) ? trashFiles : []) {
    if (!name.endsWith('.json')) continue;
    trashIds.add(name.slice(0, -'.json'.length));
  }
  for (const name of Array.isArray(peopleFiles) ? peopleFiles : []) {
    if (!name.endsWith('.json')) continue;
    const stem = name.slice(0, -'.json'.length);
    if (people.some((person) => person && person.id === stem)) continue;
    const obj = readJsonSafe(join(dir, 'people', name));
    if (isPlainObject(obj)) {
      addProblem('person_file_mismatch', `people/${name} 里的 id 是 ${JSON.stringify(obj.id)}，与文件名不一致`);
    }
  }

  // 2. records/<id>.jsonl → 条目（含软删进 trash 的）/人物；_ledger 例外
  let records = [];
  try {
    records = listDir(join(dir, 'records'));
  } catch (error) {
    addProblem('records_read_failed', `读取修改记录目录失败：${errorMessage(error)}`);
  }
  counts.records = records.filter((name) => name.endsWith('.jsonl')).length;
  for (const name of records) {
    if (!name.endsWith('.jsonl')) continue;
    const id = name.slice(0, -'.jsonl'.length);
    if (id === LEDGER_RECORD_ID) continue;
    if (!entryIds.has(id) && !trashIds.has(id) && !personIds.has(id)) {
      addProblem('record_orphan', `records/${name} 的 id "${id}" 找不到对应条目或人物（_ledger 之外都是孤儿指针）`);
    }
  }

  // 4a. 交接天库：文件名/行/ id / index.handover 与实际条数
  const handoverIndex = {};
  let handoverDays = 0;
  let handoverItems = 0;
  let handoverNames = [];
  try {
    handoverNames = listDir(join(dir, 'handover'));
  } catch (error) {
    addProblem('handover_read_failed', `读取 handover 目录失败：${errorMessage(error)}`);
  }
  for (const name of handoverNames) {
    // M6：新区的东西单独查，别当旧天库的 stray
    if (name === 'daily' || name === 'todo.jsonl') continue;
    const match = DAY_FILE_RE.exec(name);
    if (!match) {
      addProblem('handover_stray_file', `handover/${name} 不是合法的交接天库文件名（应为 YYYY-MM-DD.jsonl）`);
      continue;
    }
    const day = match[1];
    if (!isRealDay(day)) {
      addProblem('handover_bad_day_file', `handover/${name} 的日期不存在（${day}）`);
    }
    // 注意：core-store 的 handoverDayFiles 只按文件名正则认日期（2026-02-30 也算），
    // buildIndex 会把它计入 index.handover。所以这里也计入 handoverIndex 用于一致性比较，
    // 否则报完 bad_day_file 还会每天多报一条本可以避免的 handover_index_mismatch。
    handoverDays += 1;
    let text;
    try {
      text = readFileSync(join(dir, 'handover', name), 'utf8');
    } catch (error) {
      addProblem('handover_read_failed', `读取 handover/${name} 失败：${errorMessage(error)}`);
      continue;
    }
    const lines = text.split(/\r?\n/);
    let valid = 0;
    const seenIds = new Set();
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].trim() === '') continue;
      let parsed;
      try {
        parsed = JSON.parse(lines[i]);
      } catch (error) {
        addProblem('handover_bad_line', `handover/${name}:${i + 1} JSON 解析失败：${errorMessage(error)}`);
        continue;
      }
      if (!isPlainObject(parsed)) {
        addProblem('handover_bad_line', `handover/${name}:${i + 1} 顶层不是对象`);
        continue;
      }
      valid += 1;
      handoverItems += 1;
      if (typeof parsed.id === 'string' && parsed.id !== '') {
        if (seenIds.has(parsed.id)) {
          addProblem('handover_duplicate_id', `handover/${name} 里交接 id 重复：${parsed.id}`);
        }
        seenIds.add(parsed.id);
      } else {
        addProblem('handover_missing_id', `handover/${name}:${i + 1} 缺 id`);
      }
      if (typeof parsed.date === 'string' && parsed.date !== day) {
        addProblem('handover_date_mismatch', `handover/${name}:${i + 1} 的 date=${parsed.date} 与文件日期不符`);
      }
    }
    handoverIndex[day] = valid;
  }
  counts.handoverDays = handoverDays;
  counts.handoverItems = handoverItems;

  // 4a-2. 待做区 handover/todo.jsonl（M6）
  let todoCount = 0;
  {
    const todoFile = join(dir, 'handover', 'todo.jsonl');
    let text = null;
    try {
      text = readFileSync(todoFile, 'utf8');
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        addProblem('handover_todo_read_failed', `读取 handover/todo.jsonl 失败：${errorMessage(error)}`);
      }
    }
    if (text !== null) {
      const lines = text.split(/\r?\n/);
      const seenTodoIds = new Set();
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].trim() === '') continue;
        let parsed;
        try {
          parsed = JSON.parse(lines[i]);
        } catch (error) {
          addProblem('handover_todo_bad_line', `handover/todo.jsonl:${i + 1} JSON 解析失败：${errorMessage(error)}`);
          continue;
        }
        if (!isPlainObject(parsed)) {
          addProblem('handover_todo_bad_line', `handover/todo.jsonl:${i + 1} 顶层不是对象`);
          continue;
        }
        todoCount += 1;
        if (typeof parsed.id !== 'string' || parsed.id.trim() === '') {
          addProblem('handover_todo_missing_id', `handover/todo.jsonl:${i + 1} 缺 id`);
        } else {
          const id = parsed.id.trim();
          if (!/^T[1-9]\d*$/.test(id)) {
            addProblem('handover_todo_bad_id', `handover/todo.jsonl:${i + 1} 的 id=${parsed.id} 不是合法的待做编号（应为 T1、T2…）`);
          }
          if (seenTodoIds.has(id)) {
            addProblem('handover_todo_duplicate_id', `handover/todo.jsonl 里待做 id 重复：${id}`);
          }
          seenTodoIds.add(id);
          // M15：T 号 = 优先级 = 文件里的位置；合法格式的号若没按顺序连续排就是坏数据。
          if (/^T[1-9]\d*$/.test(id) && id !== `T${todoCount}`) {
            addProblem(
              'handover_todo_bad_order',
              `handover/todo.jsonl:${i + 1} 的 id=${parsed.id} 与文件顺序不符（第 ${todoCount} 条应为 T${todoCount}；T 号=优先级，应连续编号 T1..Tn）`,
            );
          }
        }
        if (typeof parsed.text !== 'string' || parsed.text.trim() === '') {
          addProblem('handover_todo_bad_field', `handover/todo.jsonl:${i + 1} 的 text 缺失或为空`);
        }
        if (typeof parsed.createdAt !== 'string' || !Number.isFinite(Date.parse(parsed.createdAt))) {
          addProblem('handover_todo_bad_field', `handover/todo.jsonl:${i + 1} 的 createdAt 缺失或不是有效时间`);
        }
      }
    }
  }
  counts.todo = todoCount;

  // 4a-3. 每日 handover/daily/<YYYY-MM-DD>.jsonl（M6）
  const dailyIndex = {};
  let dailyDays = 0;
  let dailyItems = 0;
  let dailyNames = [];
  try {
    dailyNames = listDir(join(dir, 'handover', 'daily'));
  } catch (error) {
    addProblem('handover_daily_read_failed', `读取 handover/daily 目录失败：${errorMessage(error)}`);
  }
  for (const name of dailyNames) {
    const match = DAY_FILE_RE.exec(name);
    if (!match) {
      addProblem('handover_daily_stray_file', `handover/daily/${name} 不是合法的交接天库文件名（应为 YYYY-MM-DD.jsonl）`);
      continue;
    }
    const day = match[1];
    if (!isRealDay(day)) {
      addProblem('handover_daily_bad_day_file', `handover/daily/${name} 的日期不存在（${day}）`);
    }
    // 与旧天库同口径：core-store 只按文件名正则计 index.daily，这里也计入以做一致性比较
    dailyDays += 1;
    let text;
    try {
      text = readFileSync(join(dir, 'handover', 'daily', name), 'utf8');
    } catch (error) {
      addProblem('handover_daily_read_failed', `读取 handover/daily/${name} 失败：${errorMessage(error)}`);
      continue;
    }
    const lines = text.split(/\r?\n/);
    let valid = 0;
    const seenIds = new Set();
    const idRe = new RegExp(`^${day}-(\\d+)$`);
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].trim() === '') continue;
      let parsed;
      try {
        parsed = JSON.parse(lines[i]);
      } catch (error) {
        addProblem('handover_daily_bad_line', `handover/daily/${name}:${i + 1} JSON 解析失败：${errorMessage(error)}`);
        continue;
      }
      if (!isPlainObject(parsed)) {
        addProblem('handover_daily_bad_line', `handover/daily/${name}:${i + 1} 顶层不是对象`);
        continue;
      }
      valid += 1;
      dailyItems += 1;
      let idSuffix = null;
      if (typeof parsed.id !== 'string' || parsed.id.trim() === '') {
        addProblem('handover_daily_missing_id', `handover/daily/${name}:${i + 1} 缺 id`);
      } else {
        const matchId = idRe.exec(parsed.id.trim());
        if (!matchId) {
          addProblem('handover_daily_bad_id', `handover/daily/${name}:${i + 1} 的 id=${parsed.id} 不符 ${day}-N`);
        } else {
          idSuffix = Number(matchId[1]);
        }
        if (seenIds.has(parsed.id)) {
          addProblem('handover_daily_duplicate_id', `handover/daily/${name} 里每日 id 重复：${parsed.id}`);
        }
        seenIds.add(parsed.id);
      }
      const n = parsed.n;
      if (!Number.isInteger(n) || n < 1) {
        addProblem('handover_daily_bad_n', `handover/daily/${name}:${i + 1} 的 n=${JSON.stringify(n)} 不是正整数`);
      } else if (idSuffix !== null && idSuffix !== n) {
        addProblem('handover_daily_bad_n', `handover/daily/${name}:${i + 1} 的 n=${n} 与 id 序号 ${idSuffix} 不一致`);
      }
      if (typeof parsed.text !== 'string' || parsed.text.trim() === '') {
        addProblem('handover_daily_bad_field', `handover/daily/${name}:${i + 1} 的 text 缺失或为空`);
      }
      if (typeof parsed.at !== 'string' || !Number.isFinite(Date.parse(parsed.at))) {
        addProblem('handover_daily_bad_field', `handover/daily/${name}:${i + 1} 的 at 缺失或不是有效时间`);
      }
      // M10：daily 条目可带 backup（备份 id）；同样只要求是字符串。
      for (const field of ['moment', 'span', 'backup', 'recalledAt']) {
        if (parsed[field] !== undefined && typeof parsed[field] !== 'string') {
          addProblem('handover_daily_bad_field', `handover/daily/${name}:${i + 1} 的 ${field} 必须是字符串`);
        }
      }
    }
    dailyIndex[day] = valid;
  }
  counts.dailyDays = dailyDays;
  counts.dailyItems = dailyItems;

  // 4a-4. 日记区 diary/<YYYY-MM-DD>.jsonl（日记）+ diary/wish.jsonl（想说池）
  const diaryIndex = {};
  let diaryDays = 0;
  let diaryItems = 0;
  let diaryNames = [];
  try {
    diaryNames = listDir(join(dir, 'diary'));
  } catch (error) {
    addProblem('diary_read_failed', `读取 diary 目录失败：${errorMessage(error)}`);
  }
  for (const name of diaryNames) {
    if (name === 'wish.jsonl') continue;
    const match = DAY_FILE_RE.exec(name);
    if (!match) {
      addProblem('diary_stray_file', `diary/${name} 不是合法的日记文件名（应为 YYYY-MM-DD.jsonl 或 wish.jsonl）`);
      continue;
    }
    const day = match[1];
    if (!isRealDay(day)) {
      addProblem('diary_bad_day_file', `diary/${name} 的日期不存在（${day}）`);
    }
    diaryDays += 1;
    let text;
    try {
      text = readFileSync(join(dir, 'diary', name), 'utf8');
    } catch (error) {
      addProblem('diary_read_failed', `读取 diary/${name} 失败：${errorMessage(error)}`);
      continue;
    }
    let valid = 0;
    const seenIds = new Set();
    const idRe = new RegExp(`^J${day}-(\\d+)$`);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].trim() === '') continue;
      let parsed;
      try {
        parsed = JSON.parse(lines[i]);
      } catch (error) {
        addProblem('diary_bad_line', `diary/${name}:${i + 1} JSON 解析失败：${errorMessage(error)}`);
        continue;
      }
      if (!isPlainObject(parsed)) {
        addProblem('diary_bad_line', `diary/${name}:${i + 1} 顶层不是对象`);
        continue;
      }
      valid += 1;
      diaryItems += 1;
      let idSuffix = null;
      if (typeof parsed.id !== 'string' || parsed.id.trim() === '') {
        addProblem('diary_missing_id', `diary/${name}:${i + 1} 缺 id`);
      } else {
        const matchId = idRe.exec(parsed.id.trim());
        if (!matchId) {
          addProblem('diary_bad_id', `diary/${name}:${i + 1} 的 id=${parsed.id} 不符 J${day}-N`);
        } else {
          idSuffix = Number(matchId[1]);
        }
        if (seenIds.has(parsed.id)) {
          addProblem('diary_duplicate_id', `diary/${name} 里日记 id 重复：${parsed.id}`);
        }
        seenIds.add(parsed.id);
      }
      const n = parsed.n;
      if (!Number.isInteger(n) || n < 1) {
        addProblem('diary_bad_n', `diary/${name}:${i + 1} 的 n=${JSON.stringify(n)} 不是正整数`);
      } else if (idSuffix !== null && idSuffix !== n) {
        addProblem('diary_bad_n', `diary/${name}:${i + 1} 的 n=${n} 与 id 序号 ${idSuffix} 不一致`);
      }
      if (typeof parsed.text !== 'string' || parsed.text.trim() === '') {
        addProblem('diary_bad_field', `diary/${name}:${i + 1} 的 text 缺失或为空`);
      }
      if (typeof parsed.at !== 'string' || !Number.isFinite(Date.parse(parsed.at))) {
        addProblem('diary_bad_field', `diary/${name}:${i + 1} 的 at 缺失或不是有效时间`);
      }
    }
    diaryIndex[day] = valid;
  }
  counts.diaryDays = diaryDays;
  counts.diaryItems = diaryItems;

  let wishCount = 0;
  {
    const wishFile = join(dir, 'diary', 'wish.jsonl');
    let text = null;
    try {
      text = readFileSync(wishFile, 'utf8');
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        addProblem('diary_wish_read_failed', `读取 diary/wish.jsonl 失败：${errorMessage(error)}`);
      }
    }
    if (text !== null) {
      const lines = text.split(/\r?\n/);
      const seenWishIds = new Set();
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].trim() === '') continue;
        let parsed;
        try {
          parsed = JSON.parse(lines[i]);
        } catch (error) {
          addProblem('diary_wish_bad_line', `diary/wish.jsonl:${i + 1} JSON 解析失败：${errorMessage(error)}`);
          continue;
        }
        if (!isPlainObject(parsed)) {
          addProblem('diary_wish_bad_line', `diary/wish.jsonl:${i + 1} 顶层不是对象`);
          continue;
        }
        wishCount += 1;
        if (typeof parsed.id !== 'string' || !/^W[1-9]\d*$/.test(parsed.id)) {
          addProblem('diary_wish_bad_id', `diary/wish.jsonl:${i + 1} 的 id=${JSON.stringify(parsed.id)} 不是合法的想说编号（应为 W1、W2…）`);
        } else if (seenWishIds.has(parsed.id)) {
          addProblem('diary_wish_duplicate_id', `diary/wish.jsonl 里想说 id 重复：${parsed.id}`);
        } else {
          seenWishIds.add(parsed.id);
        }
        // W 号 = 优先级 = 文件里的位置（2026-12-22 owner 定，同待做 T）：合法格式的号没按顺序连续排就是坏数据。
        if (/^W[1-9]\d*$/.test(parsed.id) && parsed.id !== `W${wishCount}`) {
          addProblem(
            'diary_wish_bad_order',
            `diary/wish.jsonl:${i + 1} 的 id=${parsed.id} 与文件顺序不符（第 ${wishCount} 条应为 W${wishCount}；W 号=优先级，应连续编号 W1..Wn）`,
          );
        }
        if (typeof parsed.text !== 'string' || parsed.text.trim() === '') {
          addProblem('diary_wish_bad_field', `diary/wish.jsonl:${i + 1} 的 text 缺失或为空`);
        }
        if (parsed.to !== undefined && (typeof parsed.to !== 'string' || parsed.to.trim() === '')) {
          addProblem('diary_wish_bad_field', `diary/wish.jsonl:${i + 1} 的 to 必须是非空字符串（可省略）`);
        }
        if (typeof parsed.createdAt !== 'string' || !Number.isFinite(Date.parse(parsed.createdAt))) {
          addProblem('diary_wish_bad_field', `diary/wish.jsonl:${i + 1} 的 createdAt 缺失或不是有效时间`);
        }
      }
    }
  }
  counts.wish = wishCount;

  if (indexRef !== null) {
    const idxHandover = isPlainObject(indexRef.handover) ? indexRef.handover : {};
    const days = new Set([...Object.keys(idxHandover), ...Object.keys(handoverIndex)]);
    const diffs = [];
    for (const day of [...days].sort()) {
      const a = idxHandover[day];
      const b = handoverIndex[day];
      if (a !== b) diffs.push(`${day}: index=${JSON.stringify(a)} 实际=${JSON.stringify(b)}`);
    }
    if (diffs.length > 0) {
      addProblem('handover_index_mismatch', `index.handover 与 handover/ 天库条数不一致：${diffs.slice(0, 6).join('；')}${diffs.length > 6 ? '…' : ''}`);
    }
    const idxDaily = isPlainObject(indexRef.daily) ? indexRef.daily : {};
    const dailyDaySet = new Set([...Object.keys(idxDaily), ...Object.keys(dailyIndex)]);
    const dailyDiffs = [];
    for (const day of [...dailyDaySet].sort()) {
      const a = idxDaily[day];
      const b = dailyIndex[day];
      if (a !== b) dailyDiffs.push(`${day}: index=${JSON.stringify(a)} 实际=${JSON.stringify(b)}`);
    }
    if (dailyDiffs.length > 0) {
      addProblem('handover_daily_index_mismatch', `index.daily 与 handover/daily/ 天库条数不一致：${dailyDiffs.slice(0, 6).join('；')}${dailyDiffs.length > 6 ? '…' : ''}`);
    }
    const idxTodo = typeof indexRef.todo === 'number' ? indexRef.todo : 0;
    if (idxTodo !== todoCount) {
      addProblem('handover_todo_index_mismatch', `index.todo=${JSON.stringify(indexRef.todo)} 与 handover/todo.jsonl 实际条数 ${todoCount} 不一致`);
    }
    const idxDiary = isPlainObject(indexRef.diary) ? indexRef.diary : {};
    const diaryDaySet = new Set([...Object.keys(idxDiary), ...Object.keys(diaryIndex)]);
    const diaryDiffs = [];
    for (const day of [...diaryDaySet].sort()) {
      const a = idxDiary[day];
      const b = diaryIndex[day];
      if (a !== b) diaryDiffs.push(`${day}: index=${JSON.stringify(a)} 实际=${JSON.stringify(b)}`);
    }
    if (diaryDiffs.length > 0) {
      addProblem('diary_index_mismatch', `index.diary 与 diary/ 天库条数不一致：${diaryDiffs.slice(0, 6).join('；')}${diaryDiffs.length > 6 ? '…' : ''}`);
    }
    const idxWish = typeof indexRef.wish === 'number' ? indexRef.wish : 0;
    if (idxWish !== wishCount) {
      addProblem('diary_wish_index_mismatch', `index.wish=${JSON.stringify(indexRef.wish)} 与 diary/wish.jsonl 实际条数 ${wishCount} 不一致`);
    }
  }

  // 4b. trash 里的条目是否还被注入：还在 entries/ 同名（listEntries 会读到 → 会被注入），
  //     或还在 index.zones 里（重建索引后不该在；重建失败时可能就是旧的残影）。
  for (const id of trashIds) {
    if (entryIds.has(id)) {
      addProblem('trash_still_active', `垃圾箱里的 ${id} 在 entries/ 里还有一份同名条目，会被当启用条目读取/注入`);
    }
  }
  if (indexRef !== null && isPlainObject(indexRef.zones)) {
    for (const zone of Object.keys(indexRef.zones)) {
      const list = indexRef.zones[zone];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const id = item && typeof item === 'object' ? item.id : item;
        if (typeof id === 'string' && trashIds.has(id) && !entryIds.has(id)) {
          addProblem('trash_in_index', `垃圾箱里的 ${id} 仍出现在 index.zones.${zone} 里`);
        }
      }
    }
  }

  return finish();
}

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function listDirSafe(path, addProblem, code) {
  try {
    return listDir(path);
  } catch (error) {
    addProblem(code, `读取目录失败（${path}）：${errorMessage(error)}`);
    return [];
  }
}

/**
 * 启动延迟一小会跑第一次，之后每 24h 跑一次。可注入 timers 以便单测；返回 stop 函数。
 * run 的错误不会逃出去打断定时器（交给 onError 记日志）；返回 Promise 也会被接住。
 */
export function startCoreDoctorTimer(options = {}) {
  const run = options.run;
  if (typeof run !== 'function') throw new TypeError('startCoreDoctorTimer 需要 run 函数');
  const delayMs = options.delayMs ?? DOCTOR_INITIAL_DELAY_MS;
  const intervalMs = options.intervalMs ?? DOCTOR_INTERVAL_MS;
  const timers = options.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval };
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  let disposed = false;
  let firstHandle = null;
  let intervalHandle = null;

  const tick = () => {
    try {
      const outcome = run();
      if (outcome && typeof outcome.catch === 'function') {
        outcome.catch((error) => onError(error));
      }
    } catch (error) {
      onError(error);
    }
  };

  firstHandle = timers.setTimeout(() => {
    firstHandle = null;
    if (disposed) return;
    tick();
    if (disposed) return;
    intervalHandle = timers.setInterval(tick, intervalMs);
    if (intervalHandle && typeof intervalHandle.unref === 'function') intervalHandle.unref();
  }, delayMs);
  if (firstHandle && typeof firstHandle.unref === 'function') firstHandle.unref();

  return function stop() {
    if (disposed) return;
    disposed = true;
    if (firstHandle !== null) {
      timers.clearTimeout(firstHandle);
      firstHandle = null;
    }
    if (intervalHandle !== null) {
      timers.clearInterval(intervalHandle);
      intervalHandle = null;
    }
  };
}
