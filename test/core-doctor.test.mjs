/**
 * M5 · 每日核心检查（doctor）纯逻辑测试：只用 os.tmpdir() 下的临时数据目录。
 * 不碰真实 yanyan-core、~/.dsh、也不 import index.js。
 * 跑法：node test/core-doctor.test.mjs
 */
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/core-store.js';
import {
  DOCTOR_INITIAL_DELAY_MS,
  DOCTOR_INTERVAL_MS,
  formatDoctorLogEntry,
  renderDoctorReminder,
  runCoreDoctor,
  startCoreDoctorTimer,
  validateEntryFields,
} from '../lib/core-doctor.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'aux-core-doctor-test-'));
let dirSeq = 0;
function newDir(tag) {
  dirSeq += 1;
  const dir = join(tempRoot, `${tag}-${dirSeq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function codes(result) {
  return result.problems.map((p) => p.code);
}
function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}
function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
const entryBase = {
  id: 'A1', zone: 'A', title: 't', body: 'b', enabled: true,
  remind: { mode: 'every_turn' }, scope: { all: true, sessions: [] }, keywords: [],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

try {
  await test('D1. 健康数据：OK、无 fixed/problems、counts 正确、写 doctor.log；第二遍无新修复', () => {
    const dir = newDir('clean');
    const store = createStore(dir);
    store.createEntry({ zone: 'A', title: '每轮', body: 'A 正文', keywords: ['kw'] }, { by: 'owner', reason: 'seed' });
    store.createEntry({ zone: 'B', title: '固定', body: 'B 正文', remind: { atStart: true, watermark: 50 } }, { by: 'owner', reason: 'seed' });
    store.createEntry({ zone: 'C', title: '周期', body: 'C 正文', remind: { everyX: 2 } }, { by: 'owner', reason: 'seed' });
    store.upsertPerson({ name: '张三', body: '人物' }, { by: 'owner', reason: 'seed' });
    store.appendHandover('2026-12-18', { title: '一件事', text: '交接正文', session: 's1' });
    appendFileSync(join(dir, 'records', '_ledger.jsonl'), `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', by: 'owner', reason: 'seed', changes: [] })}\n`, 'utf8');

    const logFile = join(tempRoot, 'clean-doctor.log');
    const now = new Date('2026-12-18T12:00:00.000Z');
    const r = runCoreDoctor({ dir, logFile, now });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.fixed, []);
    assert.equal(r.at, '2026-12-18T12:00:00.000Z');
    assert.equal(r.dir, dir);
    assert.deepEqual(r.counts, {
      entries: 3, people: 1, trash: 0, records: 5,
      handoverDays: 1, handoverItems: 1, dailyDays: 0, dailyItems: 0, todo: 0,
      diaryDays: 0, diaryItems: 0, wish: 0,
    });
    assert.equal(r.warnings.length, 0);
    assert.equal(r.logFile, logFile);
    assert.equal(r.logWritten, true);
    assert.ok(existsSync(logFile));
    const log = readFileSync(logFile, 'utf8');
    assert.match(log, /2026-12-18T12:00:00\.000Z 核心检查 OK/);
    assert.ok(log.includes(`dir=${dir}`));
    assert.ok(log.includes('entries=3 people=1 trash=0 records=5 handoverDays=1 handoverItems=1 dailyDays=0 dailyItems=0 todo=0 diaryDays=0 diaryItems=0 wish=0'));

    const again = runCoreDoctor({ dir, logFile, now });
    assert.equal(again.ok, true);
    assert.deepEqual(again.fixed, []);
    assert.deepEqual(again.problems, []);
    assert.ok(readFileSync(logFile, 'utf8').includes('核心检查 OK'));
  });

  await test('D2. index.json：缺失/损坏/不一致 → 自动 rebuild；内容相同只差 updatedAt/键顺序不算修', () => {
    const dir = newDir('index');
    const store = createStore(dir);
    store.createEntry({ zone: 'A', title: '每轮', body: 'A 正文', keywords: ['kw'] }, { by: 'owner', reason: 'seed' });
    store.upsertPerson({ name: 'Bob', body: 'x' }, { by: 'owner', reason: 'seed' });
    const indexFile = join(dir, 'index.json');

    // 缺失
    unlinkSync(indexFile);
    let r = runCoreDoctor({ dir });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.fixed.map((f) => f.code), ['index_rebuilt']);
    assert.match(r.fixed[0].message, /缺失|损坏/);
    let idx = readJson(indexFile);
    assert.equal(idx.zones.A.length, 1);
    assert.equal(idx.people.length, 1);

    // 与 entries/ 不一致（凭空多一条 + 关键词错）
    idx.zones.A.push({ id: 'A99', title: '旧索引残影', keywords: [], enabled: true });
    idx.keywords = { stale: ['A99'] };
    writeJson(indexFile, idx);
    r = runCoreDoctor({ dir });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.fixed.map((f) => f.code), ['index_rebuilt']);
    assert.match(r.fixed[0].message, /不一致/);
    idx = readJson(indexFile);
    assert.equal(idx.zones.A.length, 1);
    assert.equal(idx.zones.A[0].id, 'A1');
    assert.deepEqual(Object.keys(idx.keywords), ['kw']);

    // 坏 JSON → 重建，且修复后不应还留一个未解决问题
    writeFileSync(indexFile, '{ not json', 'utf8');
    r = runCoreDoctor({ dir });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.fixed.map((f) => f.code), ['index_rebuilt']);
    assert.equal(readJson(indexFile).zones.A.length, 1);

    // 只差 updatedAt / 键顺序 → 派生数据一致，不报修复
    idx = readJson(indexFile);
    writeJson(indexFile, {
      updatedAt: '1999-01-01T00:00:00.000Z',
      handover: idx.handover,
      people: idx.people,
      keywords: idx.keywords,
      zones: idx.zones,
    });
    r = runCoreDoctor({ dir });
    assert.equal(r.ok, true);
    assert.deepEqual(r.fixed, [], '同内容不同时间戳/键顺序 = 一致');
  });

  await test('D3. records：孤儿 id 报错；软删进 trash 的条目、人物、_ledger 不算孤儿', () => {
    const dir = newDir('records');
    const store = createStore(dir);
    store.createEntry({ zone: 'A', title: 'a', body: 'x' }, { by: 'owner', reason: 'seed' });
    store.createEntry({ zone: 'D', title: 'd', body: 'y' }, { by: 'owner', reason: 'seed' });
    store.upsertPerson({ name: 'Bob', body: 'p' }, { by: 'owner', reason: 'seed' });
    store.softDelete('D1', { by: 'owner', reason: '软删测试' });
    assert.ok(existsSync(join(dir, 'records', 'D1.jsonl')));
    writeFileSync(join(dir, 'records', '_ledger.jsonl'), '{"at":"2026-01-01T00:00:00.000Z","by":"owner","reason":"x","changes":[]}\n', 'utf8');

    let r = runCoreDoctor({ dir });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.problems, []);
    assert.equal(r.counts.trash, 1);
    assert.equal(r.counts.records, 4, 'records：A1 / D1（软删仍留记录）/ p-bob / _ledger = 4');
  });

  await test('D3b. records 孤儿指针（条目/人物都不存在）→ record_orphan；清掉后恢复 OK', () => {
    const dir = newDir('records-orphan');
    const store = createStore(dir);
    store.createEntry({ zone: 'A', title: 'a', body: 'x' }, { by: 'owner', reason: 'seed' });
    store.upsertPerson({ name: 'Bob', body: 'p' }, { by: 'owner', reason: 'seed' });
    writeFileSync(join(dir, 'records', '_ledger.jsonl'), '{"at":"2026-01-01T00:00:00.000Z","by":"owner","reason":"x","changes":[]}\n', 'utf8');
    writeFileSync(join(dir, 'records', 'D99.jsonl'), '{"at":"2026-01-01T00:00:00.000Z","by":"owner","reason":"x","changes":[]}\n', 'utf8');
    writeFileSync(join(dir, 'records', 'p-ghost.jsonl'), '{"at":"2026-01-01T00:00:00.000Z","by":"owner","reason":"x","changes":[]}\n', 'utf8');
    let r = runCoreDoctor({ dir });
    assert.equal(r.ok, false);
    assert.equal(r.problems.filter((p) => p.code === 'record_orphan').length, 2);
    assert.match(r.problems[0].message, /D99/);
    assert.match(r.problems[1].message, /p-ghost/);
    assert.ok(r.problems.every((p) => p.code !== 'store_warning'), '孤儿指针不是坏 JSON，不该多报 warning');
    // 只报告，不删除/不改孤儿记录
    assert.ok(existsSync(join(dir, 'records', 'D99.jsonl')));
    unlinkSync(join(dir, 'records', 'D99.jsonl'));
    unlinkSync(join(dir, 'records', 'p-ghost.jsonl'));
    r = runCoreDoctor({ dir });
    assert.equal(r.ok, true);
    assert.deepEqual(r.problems, []);
  });

  await test('D4. validateEntryFields：scope 空话/被忽略/非法 与 remind 各字段口径', () => {
    const valid = (patch) => validateEntryFields({ ...entryBase, ...patch });
    assert.deepEqual(valid({}), []);
    assert.deepEqual(valid({ scope: undefined }), [], '缺省 scope = 全部会话，不算问题');
    assert.deepEqual(valid({ scope: { all: false, sessions: ['s1'] } }), []);
    assert.deepEqual(validateEntryFields({ ...entryBase, zone: 'D', remind: { mode: 'on_demand' } }), []);

    const scopeCodes = (scope) => validateEntryFields({ ...entryBase, scope }).map((p) => p.code);
    assert.deepEqual(scopeCodes({ all: false, sessions: [] }), ['scope_empty']);
    assert.deepEqual(scopeCodes({ all: false }), ['scope_empty']);
    assert.deepEqual(scopeCodes({ all: true, sessions: ['s1'] }), ['scope_ignored_sessions']);
    assert.deepEqual(scopeCodes({ sessions: ['s1'] }), []); // all 省略：sessions 非空 → all=false，等效指定会话
    assert.deepEqual(scopeCodes({ all: false, sessions: ['  '] }), ['scope_invalid']);
    assert.deepEqual(scopeCodes({ all: false, sessions: [1] }), ['scope_invalid']);
    assert.deepEqual(scopeCodes({ all: false, sessions: ['s1', 's1'] }), ['scope_invalid']);
    assert.deepEqual(scopeCodes({ all: 'yes', sessions: ['s1'] }), ['scope_invalid']);
    assert.deepEqual(scopeCodes({ all: false, sessions: 's1' }), ['scope_invalid']);
    assert.deepEqual(scopeCodes('all'), ['scope_invalid']);
    assert.deepEqual(scopeCodes([]), ['scope_invalid']);

    const b = (remind) => validateEntryFields({ ...entryBase, zone: 'B', remind }).map((p) => p.code);
    assert.deepEqual(b(undefined), []);
    assert.deepEqual(b({}), []);
    assert.deepEqual(b({ mode: 'fixed', atStart: true, watermark: null }), []);
    assert.deepEqual(b({ atStart: false, watermark: 0 }), []);
    assert.deepEqual(b({ atStart: true, watermark: 100 }), []);
    assert.deepEqual(b({ watermark: 150 }), ['remind_invalid']);
    assert.deepEqual(b({ watermark: -1 }), ['remind_invalid']);
    assert.deepEqual(b({ watermark: '50' }), ['remind_invalid'], '注入层 validWatermark 只认 number');
    assert.deepEqual(b({ watermark: NaN }), ['remind_invalid']);
    assert.deepEqual(b({ watermark: Infinity }), ['remind_invalid']);
    assert.deepEqual(b({ atStart: 'yes' }), ['remind_invalid']);
    assert.deepEqual(b({ atStart: true, watermark: 999, mode: 'x' }).length, 1, '只认有语义的字段，mode 不单独报');

    const c = (remind) => validateEntryFields({ ...entryBase, zone: 'C', remind }).map((p) => p.code);
    assert.deepEqual(c(undefined), []);
    assert.deepEqual(c({}), []);
    assert.deepEqual(c({ mode: 'every_x', everyX: 3 }), []);
    assert.deepEqual(c({ everyX: '3' }), [], '与 store normalizeRemind 一致：数字字符串可收');
    assert.deepEqual(c({ everyX: 0 }), ['remind_invalid']);
    assert.deepEqual(c({ everyX: -2 }), ['remind_invalid']);
    assert.deepEqual(c({ everyX: 1.5 }), ['remind_invalid']);
    assert.deepEqual(c({ everyX: 'abc' }), ['remind_invalid']);
    assert.deepEqual(c({ everyX: null }), ['remind_invalid']);
    assert.deepEqual(c({ everyX: ' ' }), ['remind_invalid']);

    assert.deepEqual(validateEntryFields({ ...entryBase, remind: 'x' }).map((p) => p.code), ['remind_invalid']);
    assert.deepEqual(validateEntryFields({ ...entryBase, remind: [] }).map((p) => p.code), ['remind_invalid']);
    assert.deepEqual(validateEntryFields({ ...entryBase, zone: 'E' }).map((p) => p.code), ['entry_zone_invalid']);
    assert.deepEqual(valid({ core: true }), []);
    assert.deepEqual(valid({ core: false }), []);
    assert.deepEqual(valid({ core: undefined }), [], '老条目没有 core 字段按非核心算，不算问题');
    assert.deepEqual(validateEntryFields({ ...entryBase, core: 'yes' }).map((p) => p.code), ['entry_core_invalid']);
  });

  await test('D4b. doctor 集成：字段问题只报不改（不自动修数据）；index 照常一致', () => {
    const dir = newDir('fields');
    const store = createStore(dir);
    store.createEntry({ zone: 'B', title: '固定', body: 'B', remind: { atStart: true, watermark: 50 } }, { by: 'owner', reason: 'seed' });
    const file = join(dir, 'entries', 'B1.json');
    const raw = readJson(file);
    raw.remind = { atStart: 'yes', watermark: 150 };
    raw.scope = { all: false, sessions: [] };
    writeJson(file, raw);
    const before = readFileSync(file, 'utf8');
    const r = runCoreDoctor({ dir });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('scope_empty'));
    assert.equal(r.problems.filter((p) => p.code === 'remind_invalid').length, 2);
    assert.equal(readFileSync(file, 'utf8'), before, '医生不改条目的 scope/remind');
    const after = readJson(file);
    assert.deepEqual(after.remind, raw.remind);
    assert.deepEqual(after.scope, raw.scope);
  });

  await test('D5. 交接天库：坏行/坏 id/重复 id/日期不符/ stray / 不存在的日期 → 报告；index.handover 与实际一致', () => {
    const dir = newDir('handover');
    const store = createStore(dir);
    store.appendHandover('2026-12-18', { title: '一', text: 'x', session: 's1' });
    store.appendHandover('2026-12-18', { title: '二', text: 'y', session: 's1' });
    let r = runCoreDoctor({ dir });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.counts, {
      entries: 0, people: 0, trash: 0, records: 0,
      handoverDays: 1, handoverItems: 2, dailyDays: 0, dailyItems: 0, todo: 0,
      diaryDays: 0, diaryItems: 0, wish: 0,
    });

    const dayFile = join(dir, 'handover', '2026-12-18.jsonl');
    appendFileSync(dayFile, [
      'not-json',
      '[1,2]',
      JSON.stringify({ id: '2026-12-18-01', date: '2026-12-17', title: '重复 id + 日期不符', text: 'z', session: 's1' }),
      JSON.stringify({ date: '2026-12-18', title: '没有 id', text: 'w', session: 's1' }),
      '',
    ].join('\n'), 'utf8');
    writeFileSync(join(dir, 'handover', 'stray.txt'), 'hello', 'utf8');
    writeFileSync(join(dir, 'handover', '2026-02-30.jsonl'), `${JSON.stringify({ id: 'bad-day-01' })}\n`, 'utf8');
    r = runCoreDoctor({ dir });
    assert.equal(r.ok, false);
    const found = codes(r);
    assert.equal(found.filter((c) => c === 'handover_bad_line').length, 2, `两条坏行：${found}`);
    assert.ok(found.includes('handover_duplicate_id'), found.join(','));
    assert.ok(found.includes('handover_date_mismatch'), found.join(','));
    assert.ok(found.includes('handover_missing_id'), found.join(','));
    assert.ok(found.includes('handover_stray_file'), found.join(','));
    assert.ok(found.includes('handover_bad_day_file'), found.join(','));
    assert.ok(!found.includes('handover_index_mismatch'), '重建后 index.handover 与实际有效条数应一致');
    assert.ok(r.fixed.some((f) => f.code === 'index_rebuilt'), '旧 index 的 handover 计数过期 → 重建');
    const idx = readJson(join(dir, 'index.json'));
    assert.equal(idx.handover['2026-12-18'], 4, '2 原有 + 重复 id 那条 + 缺 id 那条 = 4 条合法对象');
    // core-store 的 buildIndex 只用文件名正则认日期，2026-02-30.jsonl 也会进索引；
    // 所以 handover_index_mismatch 不该报（bad_day_file 已经单独报了）。
    assert.equal(idx.handover['2026-02-30'], 1);
    assert.equal(r.counts.handoverDays, 2);
    assert.equal(r.counts.handoverItems, 5);
  });

  await test('D6. trash：软删后不在 entries/ → OK；trash 与 entries 同名共存 → trash_still_active，重建索引后又出现', () => {
    const dir = newDir('trash');
    const store = createStore(dir);
    store.createEntry({ zone: 'A', title: '一', body: 'x' }, { by: 'owner', reason: 'seed' });
    const active = readJson(join(dir, 'entries', 'A1.json'));
    store.softDelete('A1', { by: 'owner', reason: '软删' });
    let r = runCoreDoctor({ dir });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.counts.entries, 0);
    assert.equal(r.counts.trash, 1);
    assert.deepEqual(r.fixed, []);

    // 模拟“垃圾箱里的条目还在 entries/”（会被 listEntries 读到 → 参与注入）
    writeJson(join(dir, 'entries', 'A1.json'), active);
    r = runCoreDoctor({ dir });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('trash_still_active'), codes(r).join(','));
    const idx = readJson(join(dir, 'index.json'));
    assert.ok(idx.zones.A.some((item) => item.id === 'A1'), '说明它已经回到派生索引里，确实会被注入');
    assert.ok(r.fixed.some((f) => f.code === 'index_rebuilt'));

    unlinkSync(join(dir, 'entries', 'A1.json'));
    r = runCoreDoctor({ dir });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.problems, []);
    assert.equal(r.counts.trash, 1, '只报告，不删垃圾箱');
    assert.equal(readJson(join(dir, 'index.json')).zones.A.length, 0);
  });

  await test('D7. 数据目录不可写/打不开 → core_dir_not_writable + core_layout_failed，不崩', () => {
    const blocker = join(tempRoot, 'blocker-file');
    writeFileSync(blocker, 'not a directory', 'utf8');
    const logFile = join(tempRoot, 'unwritable-doctor.log');
    const r = runCoreDoctor({ dir: join(blocker, 'core'), logFile });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('core_dir_not_writable'), codes(r).join(','));
    assert.ok(codes(r).includes('core_layout_failed'), codes(r).join(','));
    assert.equal(r.logWritten, true);
    assert.match(readFileSync(logFile, 'utf8'), /核心检查 发现 2 个问题/);
    assert.match(readFileSync(logFile, 'utf8'), /core_dir_not_writable/);
  });

  await test('D8. doctor.log 写不进去 → logWritten=false + doctor_log_unwritable，ok=false（失败要看得见）', () => {
    const dir = newDir('logfail');
    createStore(dir);
    const blocker = join(tempRoot, 'log-blocker-file');
    writeFileSync(blocker, 'not a directory', 'utf8');
    const logFile = join(blocker, 'doctor.log');
    const r = runCoreDoctor({ dir, logFile });
    assert.equal(r.ok, false);
    assert.equal(r.logWritten, false);
    assert.equal(typeof r.logError, 'string');
    assert.ok(r.logError.length > 0);
    assert.ok(codes(r).includes('doctor_log_unwritable'), codes(r).join(','));
    assert.deepEqual(r.fixed, []);
  });

  await test('D9. formatDoctorLogEntry / renderDoctorReminder：人读日志、简短提醒、3 条截断 + 另有 N 个', () => {
    const result = {
      ok: false, at: '2026-12-18T00:00:00.000Z', dir: 'D:/x', counts: { entries: 2, handoverDays: 0 },
      fixed: [{ code: 'index_rebuilt', message: '索引已重建' }],
      problems: [
        { code: 'a', message: '第一条' }, { code: 'b', message: '第二条' },
        { code: 'c', message: '第三条' }, { code: 'd', message: '第四条' },
      ],
      logFile: 'C:/x/doctor.log',
    };
    const log = formatDoctorLogEntry(result);
    assert.ok(log.endsWith('\n'));
    assert.match(log, /核心检查 发现 4 个问题/);
    assert.match(log, /已修复\[index_rebuilt\] 索引已重建/);
    assert.match(log, /问题\[a\] 第一条/);
    assert.match(log, /问题\[d\] 第四条/);
    const reminder = renderDoctorReminder(result);
    assert.ok(reminder.startsWith('<system-reminder>\n'));
    assert.ok(reminder.endsWith('\n</system-reminder>'));
    assert.match(reminder, /核心检查：发现 4 个问题/);
    assert.ok(reminder.includes('第一条') && reminder.includes('第三条'));
    assert.ok(!reminder.includes('第四条'), '只放前三条');
    assert.ok(reminder.includes('另有 1 个'));
    assert.ok(reminder.includes('C:/x/doctor.log'));
  });

  await test('D10. 定时器：启动后延迟一次 → 之后每 24h；可 stop；run 同步/异步抛错不逃逸', async () => {
    assert.equal(DOCTOR_INITIAL_DELAY_MS, 15000);
    assert.equal(DOCTOR_INTERVAL_MS, 86400000);
    function makeFakeTimers() {
      let seq = 0;
      const timeouts = new Map();
      const intervals = new Map();
      const cleared = [];
      return {
        timeouts, intervals, cleared,
        timers: {
          setTimeout(fn, ms) {
            seq += 1;
            const handle = { id: seq, unref() {} };
            // 像真定时器一样：触发后自己从待触发表里移除。
            timeouts.set(seq, { fn: () => { timeouts.delete(handle.id); fn(); }, ms });
            return handle;
          },
          clearTimeout(handle) { cleared.push(['timeout', handle.id]); timeouts.delete(handle.id); },
          setInterval(fn, ms) {
            seq += 1;
            const handle = { id: seq, unref() {} };
            intervals.set(seq, { fn, ms });
            return handle;
          },
          clearInterval(handle) { cleared.push(['interval', handle.id]); intervals.delete(handle.id); },
        },
      };
    }

    const fake = makeFakeTimers();
    let runs = 0;
    const stop = startCoreDoctorTimer({
      run: () => { runs += 1; },
      delayMs: 1234, intervalMs: 5678, timers: fake.timers,
    });
    assert.equal(runs, 0, 'apply 后不立刻跑');
    assert.equal(fake.timeouts.size, 1);
    assert.equal(fake.intervals.size, 0);
    assert.equal([...fake.timeouts.values()][0].ms, 1234);
    // 触发首次
    [...fake.timeouts.values()][0].fn();
    assert.equal(runs, 1);
    assert.equal(fake.timeouts.size, 0);
    assert.equal(fake.intervals.size, 1);
    assert.equal([...fake.intervals.values()][0].ms, 5678);
    // 触发周期
    [...fake.intervals.values()][0].fn();
    assert.equal(runs, 2);
    stop();
    stop(); // 再次 stop 幂等
    assert.equal(fake.intervals.size, 0);
    assert.ok(fake.cleared.some(([kind]) => kind === 'interval'));
    stop(); // 不会重复清除

    // stop 在首次触发前：清掉 timeout，且后来回调即使被错调也不跑
    const fake2 = makeFakeTimers();
    let runs2 = 0;
    const stop2 = startCoreDoctorTimer({ run: () => { runs2 += 1; }, delayMs: 10, intervalMs: 20, timers: fake2.timers });
    const firstFn = [...fake2.timeouts.values()][0].fn;
    stop2();
    assert.equal(fake2.timeouts.size, 0);
    firstFn();
    assert.equal(runs2, 0);
    assert.equal(fake2.intervals.size, 0, 'stop 后不应再建 interval');

    // run 抛错：onError 接到，interval 仍照建，下一拍仍能跑
    const fake3 = makeFakeTimers();
    const errors = [];
    const seen = [];
    startCoreDoctorTimer({
      run: () => { seen.push(1); if (seen.length === 1) throw new Error('boom'); },
      delayMs: 1, intervalMs: 2, timers: fake3.timers, onError: (e) => errors.push(String(e?.message ?? e)),
    });
    [...fake3.timeouts.values()][0].fn();
    assert.deepEqual(errors, ['boom']);
    assert.equal(fake3.intervals.size, 1);
    [...fake3.intervals.values()][0].fn();
    assert.equal(seen.length, 2);
    assert.equal(errors.length, 1);

    // run 返回 rejected Promise：也接住，不产生 unhandledRejection
    const fake4 = makeFakeTimers();
    const asyncErrors = [];
    startCoreDoctorTimer({
      run: () => Promise.reject(new Error('async-boom')),
      delayMs: 1, intervalMs: 2, timers: fake4.timers, onError: (e) => asyncErrors.push(String(e?.message ?? e)),
    });
    [...fake4.timeouts.values()][0].fn();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(asyncErrors, ['async-boom']);

    assert.throws(() => startCoreDoctorTimer({}), /run/);
  });

  await test('D11. runCoreDoctor 入参守卫：空 dir → TypeError', () => {
    assert.throws(() => runCoreDoctor({}), /dir/);
    assert.throws(() => runCoreDoctor({ dir: '  ' }), /dir/);
  });
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
