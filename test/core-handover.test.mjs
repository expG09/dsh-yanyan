/**
 * M6 · 交接区新版（待做区 + 每日）测试：核心数据层 + doctor + core_handover 工具。
 *
 * 全部数据都在 os.tmpdir() 下的临时目录里，结束删掉；不碰真实 yanyan-core、~/.dsh。
 * 跑法：`node test/core-handover.test.mjs`，最后一行 `PASS <用例数>`。
 */
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStore, DEFAULT_DIR, renumberTodo } from '../lib/core-store.js';
import { migrateTodoRenumber } from '../scripts/migrate-todo-renumber.mjs';
import { runCoreDoctor } from '../lib/core-doctor.js';
import { buildCoreTools } from '../lib/core-tools.js';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

function readJsonl(file) {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function localDay(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

const root = mkdtempSync(join(tmpdir(), 'yanyan-core-handover-test-'));
const store = createStore(join(root, 'core'));
const defaultDirExisted = existsSync(DEFAULT_DIR);
const defaultIndexPath = join(DEFAULT_DIR, 'index.json');
const defaultBefore = existsSync(defaultIndexPath)
  ? `${statSync(defaultIndexPath).mtimeMs}:${statSync(defaultIndexPath).size}`
  : null;

try {
  await test('H1. 待做区（M15）：新加默认追加末尾、T1/T2 连续；落盘形状/计数；空或非法入参不改盘', () => {
    const t1 = store.addTodo('  写 M6 第一部分  ');
    assert.equal(t1.id, 'T1');
    assert.equal(t1.text, '写 M6 第一部分');
    assert.ok(Number.isFinite(Date.parse(t1.createdAt)));
    const t2 = store.addTodo('第二件没做完的');
    assert.equal(t2.id, 'T2');

    const todoFile = join(store.dir, 'handover', 'todo.jsonl');
    assert.ok(existsSync(todoFile));
    const lines = readJsonl(todoFile);
    assert.deepEqual(lines.map((x) => x.id), ['T1', 'T2']);
    assert.deepEqual(Object.keys(lines[0]).sort(), ['createdAt', 'id', 'text']);
    assert.deepEqual([...store.listTodo()].map((x) => x.id), ['T1', 'T2']);

    const counters = JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8'));
    assert.equal(counters.T, 2);
    assert.deepEqual([counters.A, counters.B, counters.C, counters.D], [0, 0, 0, 0]);

    const before = readFileSync(todoFile, 'utf8');
    assert.throws(() => store.addTodo(''), /不能为空/);
    assert.throws(() => store.addTodo('   '), /不能为空/);
    assert.throws(() => store.addTodo(123), /text/);
    assert.equal(readFileSync(todoFile, 'utf8'), before, '失败的新增不能改 todo.jsonl');
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).T, 2, '失败的新增不能改 counters.T');
  });

  await test('H2. removeTodo：真删、返回被删条目原号；后面的号往前补、T 连续', () => {
    const removed = store.removeTodo('T1');
    assert.equal(removed.id, 'T1');
    assert.equal(removed.text, '写 M6 第一部分');
    assert.deepEqual([...store.listTodo()].map((x) => x.id), ['T1']);
    assert.equal([...store.listTodo()][0].text, '第二件没做完的', '旧 T2 补成 T1');
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).T, 1);

    assert.throws(() => store.removeTodo('T2'), /待做不存在/);
    assert.throws(() => store.removeTodo('A1'), /无效待做编号/);
    assert.throws(() => store.removeTodo('T0'), /无效待做编号/);

    const again = store.addTodo('第三件');
    assert.equal(again.id, 'T2', '删一条后新加放末尾，按当前条数拿号');
    assert.deepEqual([...store.listTodo()].map((x) => x.id), ['T1', 'T2']);
    assert.equal(readJsonl(join(store.dir, 'handover', 'todo.jsonl'))[0].id, 'T1', '落盘文件里的号也补成 T1');
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).T, 2);
  });

  await test('H3. 每日：addDailyItem 自动建当天文件、n/id 连续；moment/span 可选；坏入参不改盘', () => {
    const d1 = store.addDailyItem('2026-12-19', {
      text: '  重写 AUX 今天做完了  ',
      moment: '他说「就这样」，我当时想的是终于接上了',
      span: '12-03~12-15',
    });
    assert.equal(d1.id, '2026-12-19-01');
    assert.equal(d1.n, 1);
    assert.equal(d1.text, '重写 AUX 今天做完了');
    assert.equal(d1.moment, '他说「就这样」，我当时想的是终于接上了');
    assert.equal(d1.span, '12-03~12-15');
    assert.ok(Number.isFinite(Date.parse(d1.at)));

    const file = join(store.dir, 'handover', 'daily', '2026-12-19.jsonl');
    assert.ok(existsSync(file));
    const lines = readJsonl(file);
    assert.equal(lines.length, 1);
    assert.deepEqual(Object.keys(lines[0]), ['id', 'n', 'text', 'moment', 'span', 'at']);
    assert.deepEqual(Object.keys(lines[0]).sort(), ['at', 'id', 'moment', 'n', 'span', 'text']);
    assert.equal(lines[0].date, undefined, '落盘行不带 date 字段（日期在文件名与 id 里）');

    const d2 = store.addDailyItem('2026-12-19', { text: '第二条没写 moment' });
    assert.equal(d2.id, '2026-12-19-02');
    assert.equal(d2.n, 2);
    assert.deepEqual(Object.keys(d2).sort(), ['at', 'id', 'n', 'text'], 'moment/span 省略时不写键');
    const d3 = store.addDailyItem('2026-12-20', { text: '另一天' });
    assert.equal(d3.id, '2026-12-20-01');

    assert.deepEqual([...store.listDaily('2026-12-19')].map((x) => x.id), ['2026-12-19-01', '2026-12-19-02']);
    assert.deepEqual([...store.listDaily()].map((x) => x.id), ['2026-12-19-01', '2026-12-19-02', '2026-12-20-01']);
    assert.deepEqual([...store.listDaily('2027-01-01')], []);

    const before = readFileSync(file, 'utf8');
    assert.throws(() => store.addDailyItem('2026-02-30', { text: '假日期' }), /无效日期/);
    assert.throws(() => store.addDailyItem('2026-12-19', { text: '  ' }), /不能为空/);
    assert.throws(() => store.addDailyItem('2026-12-19', {}), /text/);
    assert.throws(() => store.addDailyItem('2026-12-19', { text: 'x', moment: 1 }), /moment 必须是字符串/);
    assert.throws(() => store.addDailyItem('2026-12-19', { text: 'x', span: ['a'] }), /span 必须是字符串/);
    assert.throws(() => store.addDailyItem('2026-12-19', 'not-object'), /需要 \{ text/);
    assert.equal(readFileSync(file, 'utf8'), before, '失败的写入不能改天文件');

    // date 省略 -> 今天（本地）；在独立 store 里验，避免「今天」撞上主 store 的固定日期
    const defStore = createStore(join(root, 'default-day'));
    const today = localDay();
    const dt = defStore.addDailyItem(undefined, { text: '今天默认日期' });
    assert.equal(dt.id, `${today}-01`);
    assert.equal(dt.n, 1);
    assert.deepEqual([...defStore.listDaily(today)].map((x) => x.id), [`${today}-01`]);
  });

  await test('H4. completeTodo：先校验、删 todo + 加 daily；text 缺省沿用原文（每日正文不带 T 号）；完成后补号', () => {
    assert.deepEqual([...store.listTodo()].map((x) => x.id), ['T1', 'T2']);
    assert.deepEqual([...store.listTodo()].map((x) => x.text), ['第二件没做完的', '第三件']);
    const done = store.completeTodo('T2', {
      date: '2026-12-21',
      text: '测试做完',
      moment: '那一刻的内文',
      span: '12-19~12-21',
    });
    assert.equal(done.todo.id, 'T2');
    assert.equal(done.todo.text, '第三件');
    assert.equal(done.item.id, '2026-12-21-01');
    assert.equal(done.item.n, 1);
    assert.equal(done.item.text, '测试做完');
    assert.equal(done.item.moment, '那一刻的内文');
    assert.equal(done.item.span, '12-19~12-21');
    assert.deepEqual([...store.listTodo()].map((x) => x.id), ['T1']);
    assert.equal([...store.listTodo()][0].text, '第二件没做完的');
    assert.equal([...store.listDaily('2026-12-21')].length, 1);
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).T, 1);

    // 校验失败：todo 还在、daily 不多
    const todoBefore = readFileSync(join(store.dir, 'handover', 'todo.jsonl'), 'utf8');
    const dayBefore = readFileSync(join(store.dir, 'handover', 'daily', '2026-12-21.jsonl'), 'utf8');
    assert.throws(() => store.completeTodo('T1', { date: '2026-02-30', text: 'x' }), /无效日期/);
    assert.throws(() => store.completeTodo('T1', { date: '2026-12-21', text: '   ' }), /不能为空/);
    assert.throws(() => store.completeTodo('T1', { date: '2026-12-21', text: 'x', moment: 5 }), /moment 必须是字符串/);
    assert.throws(() => store.completeTodo('T9', { date: '2026-12-21', text: 'x' }), /待做不存在/);
    assert.throws(() => store.completeTodo('A1', { text: 'x' }), /无效待做编号/);
    assert.throws(() => store.completeTodo('T1', 'not-object'), /第二个参数必须是对象/);
    assert.equal(readFileSync(join(store.dir, 'handover', 'todo.jsonl'), 'utf8'), todoBefore);
    assert.equal(readFileSync(join(store.dir, 'handover', 'daily', '2026-12-21.jsonl'), 'utf8'), dayBefore);

    const t5 = store.addTodo('第五件');
    assert.equal(t5.id, 'T2', '当前只剩 1 条，新加在末尾拿 T2');
    assert.deepEqual([...store.listTodo()].map((x) => x.text), ['第二件没做完的', '第五件']);
    const done4 = store.completeTodo('T2', { date: '2026-12-21' });
    assert.equal(done4.todo.id, 'T2');
    assert.equal(done4.item.id, '2026-12-21-02');
    assert.equal(done4.item.text, '第五件', '省略 text 时沿用待做原文');
    assert.equal(done4.item.text.includes('T2'), false, '每日正文不带 T 号');
    assert.deepEqual([...store.listTodo()].map((x) => [x.id, x.text]), [['T1', '第二件没做完的']]);
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).T, 1, '完成后 counters.T=当前条数');
    const t6 = store.addTodo('第六件');
    assert.equal(t6.id, 'T2', '当前还有 1 条，新加在末尾拿 T2');
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).T, 2);

    // 再用 T1 走一遍 text 省略 + 完成：T2 的第六件补成 T1
    const done1 = store.completeTodo('T1', { date: '2026-12-21' });
    assert.equal(done1.todo.id, 'T1');
    assert.equal(done1.item.id, '2026-12-21-03');
    assert.equal(done1.item.text, '第二件没做完的');
    assert.deepEqual([...store.listTodo()].map((x) => [x.id, x.text]), [['T1', '第六件']]);
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).T, 1);
    const done6 = store.completeTodo('T1', { date: '2026-12-21' });
    assert.equal(done6.todo.id, 'T1');
    assert.equal(done6.todo.text, '第六件');
    assert.equal(done6.item.id, '2026-12-21-04');
    assert.deepEqual(
      [...store.listDaily('2026-12-21')].map((x) => x.text),
      ['测试做完', '第五件', '第二件没做完的', '第六件'],
    );
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).T, 0, '空了 counters.T 也是 0');
    assert.throws(() => store.completeTodo('T1'), /待做不存在/);
    const t7 = store.addTodo('第七件');
    assert.equal(t7.id, 'T1', '空列表新加还是 T1，不因旧水位跳号');
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).T, 1);
  });

  await test('H5. 搜索：todo + daily + 旧 legacy 全覆盖；搜「那一刻」只出带 moment 的每日；span/正文/编号', () => {
    const legacy = store.appendHandover('2026-12-18', {
      title: '旧交接',
      text: '旧天库里的记录 蓝鲸',
      session: 's1',
      at: '2026-12-18T10:00:00.000Z',
    });
    assert.equal(legacy.id, '2026-12-18-01');

    const blue = store.search('蓝鲸', { where: 'handover' });
    assert.equal(blue.length, 1);
    assert.equal(blue[0].id, '2026-12-18-01');
    assert.equal(blue[0].kind, 'legacy');
    assert.equal(blue[0].type, 'handover');

    const todoHit = store.search('T1', { where: 'handover' });
    assert.equal(todoHit.length, 1);
    assert.equal(todoHit[0].id, 'T1');
    assert.equal(todoHit[0].kind, 'todo');
    assert.equal(store.search('第七件', { where: 'handover' })[0].id, 'T1');

    const dailyText = store.search('重写 AUX', { where: 'handover' });
    assert.equal(dailyText.length, 1);
    assert.equal(dailyText[0].kind, 'daily');
    assert.equal(dailyText[0].id, '2026-12-19-01');
    assert.equal(dailyText[0].date, '2026-12-19');
    assert.equal(dailyText[0].n, 1);

    const momentHits = store.search('那一刻', { where: 'handover' });
    assert.deepEqual(momentHits.map((x) => x.id).sort(), ['2026-12-19-01', '2026-12-21-01']);
    assert.ok(momentHits.every((x) => x.kind === 'daily'));
    const heSaid = store.search('他说', { where: 'handover' });
    assert.equal(heSaid.length, 1);
    assert.equal(heSaid[0].id, '2026-12-19-01');
    assert.ok(heSaid[0].snippet.includes('他说'));

    const spanHits = store.search('12-03~12-15', { where: 'handover' });
    assert.equal(spanHits.length, 1);
    assert.equal(spanHits[0].id, '2026-12-19-01');
    assert.equal(spanHits[0].span, '12-03~12-15');

    assert.equal(store.search('测试做完', { where: 'handover' })[0].id, '2026-12-21-01');
    assert.deepEqual(store.search('蓝鲸', { where: 'entries' }), []);
    assert.ok(store.search('蓝鲸').some((x) => x.type === 'handover'));
    assert.equal(store.search('重写', { where: 'handover', limit: 1 }).length, 1);
    assert.ok(Array.isArray(store.searchHandover('第七件')));
    assert.equal(store.searchHandover('第七件')[0].id, 'T1');
  });

  await test('H6. 索引：index.json 认 todo 与 daily；rebuildIndex 可重建；坏行跳过但在坏 store 里仍占号', () => {
    const index = store.readIndex();
    assert.equal(index.todo, [...store.listTodo()].length);
    assert.equal(index.daily['2026-12-19'], store.listDaily('2026-12-19').length);
    assert.equal(index.daily['2026-12-20'], 1);
    assert.equal(index.daily['2026-12-21'], 4);
    assert.equal(index.handover['2026-12-18'], 1, '旧的 legacy 索引还在');
    const rebuilt = store.rebuildIndex();
    assert.deepEqual(rebuilt.daily, index.daily);
    assert.equal(rebuilt.todo, index.todo);
    assert.deepEqual(rebuilt.handover, index.handover);
    const disk = JSON.parse(readFileSync(join(store.dir, 'index.json'), 'utf8'));
    assert.deepEqual(disk.daily, index.daily);
    assert.equal(disk.todo, index.todo);

    // 坏 JSONL：坏行跳过 + warning；每日坏行仍占号，待做坏行不占号（按有效条数续号，坏行原样保留）
    const bad = createStore(join(root, 'bad-lines'));
    bad.addTodo('好的待做');
    assert.equal(bad.addDailyItem('2026-12-20', { text: '好的每日' }).id, '2026-12-20-01');
    appendFileSync(join(bad.dir, 'handover', 'todo.jsonl'), '{ broken\n', 'utf8');
    appendFileSync(join(bad.dir, 'handover', 'daily', '2026-12-20.jsonl'), '[1,2]\n', 'utf8');
    const todos = bad.listTodo();
    assert.deepEqual([...todos].map((x) => x.id), ['T1']);
    assert.ok(todos.warnings.length >= 1);
    const dailies = bad.listDaily('2026-12-20');
    assert.deepEqual([...dailies].map((x) => x.id), ['2026-12-20-01']);
    assert.ok(dailies.warnings.length >= 1);
    assert.equal(bad.addDailyItem('2026-12-20', { text: '坏行之后' }).id, '2026-12-20-03', '坏行占掉了 02');
    assert.equal(bad.addTodo('坏行之后的待做').id, 'T2');
  });

  await test('H7. doctor：认新目录、干净时 OK + counts；坏行/重号/缺 id/编号不符 → 对应 code；只自动修 index', () => {
    const clean = runCoreDoctor({ dir: store.dir });
    assert.equal(clean.ok, true, JSON.stringify(clean.problems));
    assert.deepEqual(clean.problems, []);
    assert.deepEqual(clean.fixed, []);
    assert.equal(clean.counts.todo, [...store.listTodo()].length);
    assert.equal(clean.counts.dailyItems, [...store.listDaily()].length);
    assert.equal(clean.counts.dailyDays, readdirSync(join(store.dir, 'handover', 'daily')).filter((n) => n.endsWith('.jsonl')).length);

    const dir = join(root, 'doctor-new');
    const s = createStore(dir);
    s.addTodo('一');
    s.addDailyItem('2026-12-22', { text: '甲', moment: '他说好' });
    let r = runCoreDoctor({ dir });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.fixed, []);
    assert.equal(r.counts.todo, 1);
    assert.equal(r.counts.dailyDays, 1);
    assert.equal(r.counts.dailyItems, 1);
    assert.ok(!r.problems.some((p) => p.code === 'handover_stray_file'), 'todo.jsonl / daily 不能当旧天库 stray');

    // index 过期 → 自动修（派生数据）
    const idx = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
    idx.todo = 99;
    idx.daily = { '2026-12-22': 99 };
    writeFileSync(join(dir, 'index.json'), `${JSON.stringify(idx)}\n`, 'utf8');
    r = runCoreDoctor({ dir });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.ok(r.fixed.some((f) => f.code === 'index_rebuilt'));
    const fixedIdx = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
    assert.equal(fixedIdx.todo, 1);
    assert.deepEqual(fixedIdx.daily, { '2026-12-22': 1 });

    // 塞坏数据：只报告，不删/不改
    const todoFile = join(dir, 'handover', 'todo.jsonl');
    appendFileSync(todoFile, [
      'not-json',
      '[1]',
      JSON.stringify({ id: 'T1', text: '重复', createdAt: '2026-12-22T00:00:00.000Z' }),
      JSON.stringify({ text: '没 id', createdAt: '2026-12-22T00:00:00.000Z' }),
      JSON.stringify({ id: 'X9', text: '坏 id', createdAt: '2026-12-22T00:00:00.000Z' }),
      JSON.stringify({ id: 'T7', text: '', createdAt: 'nope' }),
    ].join('\n') + '\n', 'utf8');
    const dailyFile = join(dir, 'handover', 'daily', '2026-12-22.jsonl');
    appendFileSync(dailyFile, [
      'not-json',
      JSON.stringify({ id: '2026-12-22-01', n: 1, text: '重复 id', at: '2026-12-22T00:00:00.000Z' }),
      JSON.stringify({ id: '2026-12-22-09', n: 8, text: '序号不符', at: '2026-12-22T00:00:00.000Z' }),
      JSON.stringify({ n: 2, text: '缺 id', at: '2026-12-22T00:00:00.000Z' }),
      JSON.stringify({ id: '2026-12-22-05', n: 5, text: '字段坏', at: 'nope', moment: 7 }),
    ].join('\n') + '\n', 'utf8');
    writeFileSync(join(dir, 'handover', 'daily', 'notes.txt'), 'stray', 'utf8');
    writeFileSync(join(dir, 'handover', 'daily', '2026-02-30.jsonl'), `${JSON.stringify({ id: '2026-02-30-01', n: 1, text: 'x', at: '2026-02-30T00:00:00.000Z' })}\n`, 'utf8');

    const todoBefore = readFileSync(todoFile, 'utf8');
    const dailyBefore = readFileSync(dailyFile, 'utf8');
    r = runCoreDoctor({ dir });
    assert.equal(r.ok, false);
    const codes = r.problems.map((p) => p.code);
    for (const code of [
      'handover_todo_bad_line',
      'handover_todo_duplicate_id',
      'handover_todo_bad_order',
      'handover_todo_missing_id',
      'handover_todo_bad_id',
      'handover_todo_bad_field',
      'handover_daily_bad_line',
      'handover_daily_duplicate_id',
      'handover_daily_bad_n',
      'handover_daily_missing_id',
      'handover_daily_bad_field',
      'handover_daily_stray_file',
      'handover_daily_bad_day_file',
    ]) {
      assert.ok(codes.includes(code), `缺 ${code}；实际 ${codes.join(',')}`);
    }
    assert.equal(readFileSync(todoFile, 'utf8'), todoBefore, 'doctor 不改 todo.jsonl');
    assert.equal(readFileSync(dailyFile, 'utf8'), dailyBefore, 'doctor 不改 daily 天库');
    assert.equal(r.counts.todo, 5, '1 原有 + 4 条对象行（坏 JSON/数组不算）');
    assert.equal(r.counts.dailyItems, 6, '1 原有 + 4 条对象行 + 2026-02-30.jsonl 里那 1 条');
    assert.ok(r.counts.dailyDays >= 2);
  });

  await test('H8. core_handover / core_read / core_search 工具：四种 action 走通，新 id 能读能搜', async () => {
    const toolStore = createStore(join(root, 'tools'));
    const tools = buildCoreTools({ getStore: () => toolStore });
    assert.equal(tools.length, 8, '含 M17 的 core_person 和 2026-12-22 的 core_diary');
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    const tool = byName.core_handover;
    assert.ok(tool, '应有 core_handover 工具');
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.deepEqual(tool.parameters.required, ['action']);
    assert.equal(typeof tool.execute, 'function');
    assert.equal(tool.output.schema.additionalProperties, true);

    const added = await tool.execute({ action: 'todo_add', text: '写 M6 报告' });
    assert.equal(added.ok, true);
    assert.equal(added.item.id, 'T1');
    assert.ok(tool.output.render({}, added)[0].text.includes('已加入待做区【T1】'));

    const daily = await tool.execute({
      action: 'daily_add',
      text: '写完了',
      date: '2026-12-23',
      moment: '他说「辛苦」',
      span: '12-22~12-23',
    });
    assert.equal(daily.item.id, '2026-12-23-01');
    assert.equal(daily.item.moment, '他说「辛苦」');
    let rendered = tool.output.render({}, daily)[0].text;
    assert.ok(rendered.includes('已写入每日【2026-12-23-01】'));
    assert.ok(rendered.includes('那一刻：他说「辛苦」'));
    assert.ok(rendered.includes('时段：12-22~12-23'));

    const completed = await tool.execute({
      action: 'todo_complete',
      id: 'T1',
      date: '2026-12-23',
      text: '报告写完了',
      moment: '那一刻的报告',
    });
    assert.equal(completed.item.id, '2026-12-23-02');
    assert.equal(completed.todo.id, 'T1');
    rendered = tool.output.render({}, completed)[0].text;
    assert.ok(rendered.includes('已完成待做【T1】→ 写入每日【2026-12-23-02】'));
    assert.equal([...toolStore.listTodo()].length, 0);

    const again = await tool.execute({ action: 'todo_add', text: '第二件' });
    assert.equal(again.item.id, 'T1', '待做为空时新加从 T1 起');
    assert.equal((await tool.execute({ action: 'todo_remove', id: 'T1' })).item.id, 'T1');
    assert.equal([...toolStore.listTodo()].length, 0);
    const t3 = await tool.execute({ action: 'todo_add', text: '第三件' });
    assert.equal(t3.item.id, 'T1');

    // core_read 认得新 id
    const readDaily = await byName.core_read.execute({ id: '2026-12-23-02' });
    assert.equal(readDaily.type, 'handover');
    assert.equal(readDaily.kind, 'daily');
    assert.equal(readDaily.handover.text, '报告写完了');
    rendered = byName.core_read.output.render({}, readDaily)[0].text;
    assert.ok(rendered.includes('每日【2026-12-23-02】'));
    assert.ok(rendered.includes('那一刻: 那一刻的报告'));

    const readTodo = await byName.core_read.execute({ id: 'T1' });
    assert.equal(readTodo.kind, 'todo');
    assert.equal(readTodo.handover.text, '第三件');
    rendered = byName.core_read.output.render({}, readTodo)[0].text;
    assert.ok(rendered.includes('待做【T1】'));
    await assert.rejects(() => byName.core_read.execute({ id: 'T2' }), /待做不存在/);

    // core_search 覆盖 todo + daily（含「那一刻」）
    const found = await byName.core_search.execute({ query: '辛苦', where: 'handover' });
    assert.ok(found.results.some((x) => x.id === '2026-12-23-01' && x.kind === 'daily'));
    const momentHits = await byName.core_search.execute({ query: '那一刻' });
    assert.deepEqual(
      momentHits.results.filter((x) => x.kind === 'daily').map((x) => x.id).sort(),
      ['2026-12-23-01', '2026-12-23-02'],
    );
    const todoHit = await byName.core_search.execute({ query: 'T1' });
    assert.ok(todoHit.results.some((x) => x.id === 'T1' && x.kind === 'todo'));
    rendered = byName.core_search.output.render({}, todoHit)[0].text;
    assert.ok(rendered.includes('[待做]'));

    // 错误入参
    await assert.rejects(() => tool.execute({ action: 'nope' }), /action 只能是/);
    await assert.rejects(() => tool.execute({ action: 'todo_add' }), /需要 text/);
    await assert.rejects(() => tool.execute({ action: 'todo_complete' }), /需要 id/);
    await assert.rejects(() => tool.execute({ action: 'todo_remove' }), /需要 id/);
    await assert.rejects(() => tool.execute({ action: 'daily_add', text: '   ' }), /不能为空/);
    await assert.rejects(() => tool.execute({ action: 'daily_add', text: 'x', date: '2026-02-30' }), /无效日期/);
  });

  await test('H10. addTodo position（M15）：插最前/中间、越界夹到末尾、非法 position 不改盘；插队后整体重编号', () => {
    const s = createStore(join(root, 'todo-position'));
    const todoFile = join(s.dir, 'handover', 'todo.jsonl');
    const countersFile = join(s.dir, 'counters.json');
    const textsOf = () => [...s.listTodo()].map((x) => x.text);
    const pairsOf = () => [...s.listTodo()].map((x) => [x.id, x.text]);
    const tOf = () => JSON.parse(readFileSync(countersFile, 'utf8')).T;

    assert.equal(s.addTodo('A').id, 'T1');
    assert.equal(s.addTodo('B').id, 'T2');
    assert.equal(s.addTodo('C').id, 'T3');
    assert.deepEqual(pairsOf(), [['T1', 'A'], ['T2', 'B'], ['T3', 'C']]);

    // 1 = 最前（最高优先）：新项 T1，原来的全部后移一号
    const x = s.addTodo('X', { position: 1 });
    assert.equal(x.id, 'T1');
    assert.deepEqual(pairsOf(), [['T1', 'X'], ['T2', 'A'], ['T3', 'B'], ['T4', 'C']]);
    assert.deepEqual(readJsonl(todoFile).map((it) => it.id), ['T1', 'T2', 'T3', 'T4'], '落盘顺序=优先级=编号顺序');
    assert.equal(tOf(), 4);

    // 中间插入：position=3 → 下标 2，成为 T3，原 T3/T4 后移
    const y = s.addTodo('Y', { position: 3 });
    assert.equal(y.id, 'T3');
    assert.deepEqual(pairsOf(), [['T1', 'X'], ['T2', 'A'], ['T3', 'Y'], ['T4', 'B'], ['T5', 'C']]);
    assert.equal(tOf(), 5);

    // position=n（当前 5 条）→ 插到第 5 位、原 T5 后移成 T6；新项拿 T5
    const z = s.addTodo('Z', { position: 5 });
    assert.equal(z.id, 'T5');
    assert.deepEqual(pairsOf(), [
      ['T1', 'X'], ['T2', 'A'], ['T3', 'Y'], ['T4', 'B'], ['T5', 'Z'], ['T6', 'C'],
    ]);
    assert.equal(tOf(), 6);

    // > n（99）→ 追加末尾、最低优先
    const w = s.addTodo('W', { position: 99 });
    assert.equal(w.id, 'T7');
    assert.deepEqual(pairsOf().at(-1), ['T7', 'W']);
    assert.equal(tOf(), 7);

    // < 1 clamp 到最前；省略 position 也是追加末尾
    const zero = s.addTodo('ZERO', { position: 0 });
    assert.equal(zero.id, 'T1');
    assert.equal(textsOf()[0], 'ZERO');
    const neg = s.addTodo('NEG', { position: -3 });
    assert.equal(neg.id, 'T1');
    assert.equal(textsOf()[0], 'NEG');
    assert.equal(textsOf()[1], 'ZERO');
    assert.equal(textsOf().length, 9);
    assert.equal(tOf(), 9);
    const last = s.addTodo('LAST');
    assert.equal(last.id, 'T10', '省略 position = 末尾 = T(当前条数+1)，不因旧水位跳号');
    assert.equal(textsOf().at(-1), 'LAST');
    assert.equal(tOf(), 10);
    assert.deepEqual(pairsOf().map(([id]) => id), ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9', 'T10']);

    // 非法 position / 非对象 opts：报错且不改任何盘上文件
    const beforeTodo = readFileSync(todoFile, 'utf8');
    const beforeCounters = readFileSync(countersFile, 'utf8');
    for (const position of ['1', NaN, Infinity, -Infinity, true, {}]) {
      assert.throws(() => s.addTodo('bad', { position }), /position 必须是正整数/);
    }
    assert.throws(() => s.addTodo('bad', 'not-object'), /第二个参数必须是对象/);
    assert.throws(() => s.addTodo('', { position: 1 }), /不能为空/);
    assert.equal(readFileSync(todoFile, 'utf8'), beforeTodo);
    assert.equal(readFileSync(countersFile, 'utf8'), beforeCounters);

    // renumber 帮助函数是纯函数：只重写 id，其它字段原样、不改入参
    const source = [{ id: 'T9', text: 'a', createdAt: 'x', extra: { keep: 1 } }, { id: 'T3', text: 'b' }];
    const out = renumberTodo(source);
    assert.deepEqual(out.map((it) => it.id), ['T1', 'T2']);
    assert.deepEqual(out[0].extra, { keep: 1 });
    assert.equal(out[0].createdAt, 'x');
    assert.equal(source[0].id, 'T9', '不改传入数组里的对象');
  });

  await test('H11. completeTodo 完成后重编号（M15）：原 T4→T3 等；返回原号；每日正文不带 T 号；counters.T=当前长度', () => {
    const s = createStore(join(root, 'complete-renumber'));
    for (const text of ['A', 'B', 'C', 'D']) s.addTodo(text);
    const pairsOf = () => [...s.listTodo()].map((x) => [x.id, x.text]);
    const tOf = () => JSON.parse(readFileSync(join(s.dir, 'counters.json'), 'utf8')).T;

    const doneB = s.completeTodo('T2', { date: '2026-12-24' });
    assert.equal(doneB.todo.id, 'T2', '返回调用时的原号');
    assert.equal(doneB.todo.text, 'B');
    assert.equal(doneB.item.text, 'B', 'text 缺省沿用原文、不带 T 号');
    assert.deepEqual(pairsOf(), [['T1', 'A'], ['T2', 'C'], ['T3', 'D']], '旧 T3→T2、旧 T4→T3');
    assert.equal(tOf(), 3);

    const doneA = s.completeTodo('T1', { date: '2026-12-24' });
    assert.equal(doneA.todo.id, 'T1');
    assert.equal(doneA.item.text, 'A');
    assert.deepEqual(pairsOf(), [['T1', 'C'], ['T2', 'D']]);
    assert.equal(tOf(), 2);

    // 当前 T2 是旧 T4 的 D：以最新列表为准
    const doneD = s.completeTodo('T2', { date: '2026-12-24' });
    assert.equal(doneD.todo.id, 'T2');
    assert.equal(doneD.todo.text, 'D');
    assert.deepEqual(pairsOf(), [['T1', 'C']]);
    assert.equal(tOf(), 1);

    const daily = [...s.listDaily('2026-12-24')];
    assert.deepEqual(daily.map((x) => x.text), ['B', 'A', 'D']);
    assert.ok(daily.every((x) => !/T\d/.test(x.text)), '每日正文不带 T 号');
    assert.deepEqual(daily.map((x) => x.id), ['2026-12-24-01', '2026-12-24-02', '2026-12-24-03'], '每日编号照旧只增');
  });

  await test('H12. removeTodo 删除后重编号（M15）：删中间/末尾/最前都补号；返回被删条目原号', () => {
    const s = createStore(join(root, 'remove-renumber'));
    for (const text of ['A', 'B', 'C', 'D']) s.addTodo(text);
    const pairsOf = () => [...s.listTodo()].map((x) => [x.id, x.text]);
    const tOf = () => JSON.parse(readFileSync(join(s.dir, 'counters.json'), 'utf8')).T;

    const removedB = s.removeTodo('T2');
    assert.equal(removedB.id, 'T2');
    assert.equal(removedB.text, 'B');
    assert.deepEqual(pairsOf(), [['T1', 'A'], ['T2', 'C'], ['T3', 'D']]);
    assert.equal(tOf(), 3);

    const removedD = s.removeTodo('T3');
    assert.equal(removedD.id, 'T3');
    assert.equal(removedD.text, 'D');
    assert.deepEqual(pairsOf(), [['T1', 'A'], ['T2', 'C']]);
    assert.equal(tOf(), 2);

    const removedA = s.removeTodo('T1');
    assert.equal(removedA.id, 'T1');
    assert.equal(removedA.text, 'A');
    assert.deepEqual(pairsOf(), [['T1', 'C']], '删最前后旧 T2 的 C 补成 T1');
    assert.equal(tOf(), 1);

    assert.equal(s.addTodo('E').id, 'T2');
    assert.deepEqual(pairsOf(), [['T1', 'C'], ['T2', 'E']]);
    assert.equal(tOf(), 2);
    assert.throws(() => s.removeTodo('T3'), /待做不存在/);
    assert.equal(readJsonl(join(s.dir, 'handover', 'todo.jsonl')).length, 2);
  });

  await test('H13. 旧数据迁移：T3..T6 按现存顺序 → T1..T4、counters.T=4、字段不丢、先备份；幂等；坏行拒绝', () => {
    const dir = join(root, 'legacy-migrate');
    mkdirSync(join(dir, 'handover'), { recursive: true });
    const todoFile = join(dir, 'handover', 'todo.jsonl');
    const countersFile = join(dir, 'counters.json');
    const indexFile = join(dir, 'index.json');
    const legacy = [
      { id: 'T3', text: '旧三', createdAt: '2026-12-18T19:30:45.352Z', extra: 'keep-me' },
      { id: 'T4', text: '旧四', createdAt: '2026-12-19T15:08:45.633Z' },
      { id: 'T5', text: '旧五', createdAt: '2026-12-19T19:30:43.441Z' },
      { id: 'T6', text: '旧六', createdAt: '2026-12-20T02:31:35.739Z' },
    ];
    const beforeTodo = legacy.map((it) => JSON.stringify(it)).join('\n') + '\n';
    const countersObj = { A: 12, B: 3, C: 2, D: 187, T: 6 };
    const indexObj = { updatedAt: 'fixed', zones: {}, keywords: {}, people: [], handover: {}, daily: {}, todo: 4 };
    writeFileSync(todoFile, beforeTodo, 'utf8');
    writeFileSync(countersFile, `${JSON.stringify(countersObj, null, 2)}\n`, 'utf8');
    writeFileSync(indexFile, `${JSON.stringify(indexObj, null, 2)}\n`, 'utf8');
    const beforeCounters = readFileSync(countersFile, 'utf8');
    const beforeIndex = readFileSync(indexFile, 'utf8');
    const backupDir = join(root, 'legacy-backup');

    const report = migrateTodoRenumber({ dir, backupDir });
    assert.equal(report.ok, true);
    assert.equal(report.todoCount, 4);
    assert.deepEqual(report.beforeIds, ['T3', 'T4', 'T5', 'T6']);
    assert.deepEqual(report.afterIds, ['T1', 'T2', 'T3', 'T4']);
    assert.equal(report.todoChanged, true);
    assert.equal(report.counters.beforeT, 6);
    assert.equal(report.counters.afterT, 4);
    assert.equal(report.counters.changed, true);
    assert.equal(report.index.changed, false, 'index.todo 本来已是 4，不用改');

    // 备份 = 改前原文，字节一致
    assert.equal(readFileSync(join(backupDir, 'todo.jsonl'), 'utf8'), beforeTodo);
    assert.equal(readFileSync(join(backupDir, 'counters.json'), 'utf8'), beforeCounters);
    assert.equal(existsSync(join(backupDir, 'index.json')), false);

    const migrated = readJsonl(todoFile);
    assert.deepEqual(migrated.map((x) => x.id), ['T1', 'T2', 'T3', 'T4']);
    assert.deepEqual(migrated.map((x) => x.text), ['旧三', '旧四', '旧五', '旧六'], '顺序与正文不变');
    assert.deepEqual(migrated.map((x) => x.createdAt), legacy.map((x) => x.createdAt));
    assert.equal(migrated[0].extra, 'keep-me', '其它字段不丢');
    const countersAfter = JSON.parse(readFileSync(countersFile, 'utf8'));
    assert.equal(countersAfter.T, 4);
    assert.deepEqual({ A: countersAfter.A, B: countersAfter.B, C: countersAfter.C, D: countersAfter.D }, { A: 12, B: 3, C: 2, D: 187 });
    assert.equal(readFileSync(indexFile, 'utf8'), beforeIndex, '无需改的 index 原样不动');

    const s = createStore(dir);
    assert.deepEqual([...s.listTodo()].map((x) => x.id), ['T1', 'T2', 'T3', 'T4']);
    assert.equal(JSON.parse(readFileSync(countersFile, 'utf8')).T, 4, 'createStore 后 counters.T 仍是 4');

    // 再跑一遍：无变化、不覆盖最初备份
    const again = migrateTodoRenumber({ dir, backupDir });
    assert.equal(again.todoChanged, false);
    assert.equal(again.counters.changed, false);
    assert.equal(again.index.changed, false);
    assert.equal(readFileSync(join(backupDir, 'todo.jsonl'), 'utf8'), beforeTodo);
    assert.equal(readFileSync(todoFile, 'utf8'), migrated.map((it) => JSON.stringify(it)).join('\n') + '\n');

    // index.todo 不一致时：改前备份 index，并把计数改成当前条数
    const idxDir = join(root, 'legacy-index');
    mkdirSync(join(idxDir, 'handover'), { recursive: true });
    writeFileSync(join(idxDir, 'handover', 'todo.jsonl'), `${JSON.stringify({ id: 'T9', text: '九', createdAt: '2026-12-20T00:00:00.000Z' })}\n${JSON.stringify({ id: 'T10', text: '十', createdAt: '2026-12-20T00:00:00.000Z' })}\n`, 'utf8');
    writeFileSync(join(idxDir, 'counters.json'), `${JSON.stringify({ A: 1, T: 99 }, null, 2)}\n`, 'utf8');
    const idxBefore = `${JSON.stringify({ todo: 1, daily: { '2026-12-20': 2 } }, null, 2)}\n`;
    writeFileSync(join(idxDir, 'index.json'), idxBefore, 'utf8');
    const idxBackup = join(root, 'legacy-index-backup');
    const idxReport = migrateTodoRenumber({ dir: idxDir, backupDir: idxBackup });
    assert.equal(idxReport.index.changed, true);
    assert.equal(JSON.parse(readFileSync(join(idxDir, 'index.json'), 'utf8')).todo, 2);
    assert.deepEqual(JSON.parse(readFileSync(join(idxDir, 'index.json'), 'utf8')).daily, { '2026-12-20': 2 }, 'index 其它字段不动');
    assert.equal(readFileSync(join(idxBackup, 'index.json'), 'utf8'), idxBefore);
    assert.equal(JSON.parse(readFileSync(join(idxDir, 'counters.json'), 'utf8')).T, 2);

    // 有坏行：拒绝迁移，原文件与备份目录都不动（不静默丢内容）
    const badDir = join(root, 'legacy-bad');
    mkdirSync(join(badDir, 'handover'), { recursive: true });
    const badFile = join(badDir, 'handover', 'todo.jsonl');
    const badBefore = `${JSON.stringify(legacy[0])}\n{ broken\n${JSON.stringify(legacy[1])}\n`;
    writeFileSync(badFile, badBefore, 'utf8');
    const badBackup = join(root, 'legacy-bad-backup');
    assert.throws(() => migrateTodoRenumber({ dir: badDir, backupDir: badBackup }), /拒绝迁移/);
    assert.equal(readFileSync(badFile, 'utf8'), badBefore);
    assert.equal(existsSync(join(badBackup, 'todo.jsonl')), false);
  });

  await test('H14. core_handover todo_add priority（M15）：schema 声明 + 1=插最前、中间、越界/省略=末尾；非法 priority 拒绝且不改盘', async () => {
    const toolStore = createStore(join(root, 'tool-priority'));
    const tools = buildCoreTools({ getStore: () => toolStore });
    const tool = tools.find((t) => t.name === 'core_handover');
    const schema = tool.parameters.properties.priority;
    assert.equal(schema.type, 'integer');
    assert.equal(schema.minimum, 1);
    assert.match(schema.description, /1=.*最前/);
    assert.match(schema.description, /省略.*末尾/);
    assert.match(tool.description, /T 号 = 优先级/);
    assert.match(tool.description, /完成\/删除后.*补/);

    const pairsOf = () => [...toolStore.listTodo()].map((x) => [x.id, x.text]);
    assert.equal((await tool.execute({ action: 'todo_add', text: 'A' })).item.id, 'T1');
    assert.equal((await tool.execute({ action: 'todo_add', text: 'B' })).item.id, 'T2');
    const c = await tool.execute({ action: 'todo_add', text: 'C', priority: 1 });
    assert.equal(c.item.id, 'T1', 'priority=1 插到最前成为 T1');
    assert.deepEqual(pairsOf(), [['T1', 'C'], ['T2', 'A'], ['T3', 'B']]);

    const d = await tool.execute({ action: 'todo_add', text: 'D', priority: 3 });
    assert.equal(d.item.id, 'T3');
    assert.deepEqual(pairsOf(), [['T1', 'C'], ['T2', 'A'], ['T3', 'D'], ['T4', 'B']]);

    const e = await tool.execute({ action: 'todo_add', text: 'E', priority: 99 });
    assert.equal(e.item.id, 'T5');
    const f = await tool.execute({ action: 'todo_add', text: 'F' });
    assert.equal(f.item.id, 'T6');
    assert.deepEqual(pairsOf().map(([, text]) => text), ['C', 'A', 'D', 'B', 'E', 'F']);

    const todoFile = join(toolStore.dir, 'handover', 'todo.jsonl');
    const countersFile = join(toolStore.dir, 'counters.json');
    const beforeTodo = readFileSync(todoFile, 'utf8');
    const beforeCounters = readFileSync(countersFile, 'utf8');
    for (const bad of [0, -1, 1.5, '1', null, true]) {
      await assert.rejects(
        () => tool.execute({ action: 'todo_add', text: 'bad', priority: bad }),
        /priority 必须是/,
      );
    }
    assert.equal(readFileSync(todoFile, 'utf8'), beforeTodo);
    assert.equal(readFileSync(countersFile, 'utf8'), beforeCounters);

    // 工具层完成：返回原号 T2(A)，后面 D/B/E/F 补号
    const done = await tool.execute({ action: 'todo_complete', id: 'T2', date: '2026-12-25' });
    assert.equal(done.todo.id, 'T2');
    assert.equal(done.todo.text, 'A');
    assert.equal(done.item.text, 'A');
    assert.ok(!/T\d/.test(done.item.text));
    assert.deepEqual(pairsOf(), [['T1', 'C'], ['T2', 'D'], ['T3', 'B'], ['T4', 'E'], ['T5', 'F']]);
    assert.equal(JSON.parse(readFileSync(countersFile, 'utf8')).T, 5);

    const removed = await tool.execute({ action: 'todo_remove', id: 'T1' });
    assert.equal(removed.item.id, 'T1');
    assert.equal(removed.item.text, 'C');
    assert.deepEqual(pairsOf(), [['T1', 'D'], ['T2', 'B'], ['T3', 'E'], ['T4', 'F']]);
    assert.equal(JSON.parse(readFileSync(countersFile, 'utf8')).T, 4);
  });

  await test('H9. 收尾：全程只动 tmpdir，没碰默认真实 yanyan-core 目录', () => {
    assert.equal(existsSync(DEFAULT_DIR), defaultDirExisted);
    const after = existsSync(defaultIndexPath)
      ? `${statSync(defaultIndexPath).mtimeMs}:${statSync(defaultIndexPath).size}`
      : null;
    assert.equal(after, defaultBefore, '默认数据目录的 index.json 不应被测试改动');
  });

  console.log(`PASS ${passed}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
