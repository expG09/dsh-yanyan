/**
 * lib/core-store.js 的普通 node 测试（无框架、无 @deepseek-ai 依赖）。
 *
 * 跑法：`node test/core-store.test.mjs`
 * 全部通过时最后一行为 `PASS <用例数>`。
 *
 * 所有数据都写在 os.tmpdir() 下的临时目录里，测试结束删掉；不碰真实 yanyan-core。
 * 覆盖 M1 文档验收 1–8，并补了坏 JSON 降级、编号扫描、空 reason、过滤与索引等边界。
 */
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_DIR,
  appendHandover,
  createEntry,
  createStore,
  getEntry,
  getPerson,
  getWarnings,
  initStore,
  listEntries,
  listHandovers,
  listPeople,
  listTrash,
  nextId,
  readIndex,
  readRecords,
  rebuildIndex,
  restore,
  search,
  searchHandover,
  softDelete,
  updateEntry,
  upsertPerson,
} from '../lib/core-store.js';

let passed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

const OWNER = (reason) => ({ by: 'owner', reason });
const AGENT = (reason) => ({ by: 'agent', reason });

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function readJsonl(file) {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function walk(dir) {
  const out = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, item.name);
    if (item.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const root = mkdtempSync(join(tmpdir(), 'yanyan-core-test-'));

try {
  test('1. initStore 自动建目录、counters、index（不改别处的 store）', () => {
    const store = initStore(root);
    for (const sub of ['entries', 'records', 'trash', 'handover', 'people']) {
      assert.ok(existsSync(join(root, sub)), `缺目录 ${sub}`);
    }
    assert.deepEqual(readJson(join(root, 'counters.json')), { A: 0, B: 0, C: 0, D: 0 });
    const index = readJson(join(root, 'index.json'));
    assert.deepEqual(index.zones, { A: [], B: [], C: [], D: [] });
    assert.deepEqual(index.keywords, {});
    assert.deepEqual(index.people, []);
    assert.deepEqual(index.handover, {});
    assert.equal(typeof DEFAULT_DIR, 'string');
    assert.notEqual(store.dir, DEFAULT_DIR);

    // createStore 也能把缺的嵌套目录自动建起来，且不影响当前活动目录
    const fresh = createStore(join(root, 'fresh', 'nested'));
    assert.ok(existsSync(join(fresh.dir, 'entries')));
    assert.equal(fresh.listEntries().length, 0);
    assert.equal(store.listEntries().length, 0);
    assert.deepEqual(store.getWarnings(), []);
  });

  test('2. 建条目 A1/B1/C1/D1，默认 remind/scope 与落盘正确', () => {
    const a1 = createEntry(
      {
        zone: 'A',
        title: '我是谁',
        body: '我是燕燕，英文名 Yanyan。',
        keywords: ['身份', '昵称'],
      },
      OWNER('初始录入'),
    );
    assert.equal(a1.id, 'A1');
    assert.equal(a1.zone, 'A');
    assert.equal(a1.enabled, true);
    assert.deepEqual(a1.remind, { mode: 'every_turn' });
    assert.deepEqual(a1.scope, { all: true, sessions: [] });
    assert.deepEqual(a1.keywords, ['身份', '昵称']);
    assert.ok(!Number.isNaN(Date.parse(a1.createdAt)));
    assert.ok(!Number.isNaN(Date.parse(a1.updatedAt)));
    assert.deepEqual(readJson(join(root, 'entries', 'A1.json')), a1);
    assert.equal(readRecords('A1').length, 1);
    assert.equal(readRecords('A1')[0].reason, '初始录入');

    const b1 = createEntry(
      {
        zone: 'B',
        title: '固定位一',
        body: '固定槽内容',
        remind: { mode: 'fixed', atStart: false, watermark: 60, slot: 2 },
        keywords: ['固定'],
      },
      OWNER('建 B 区条目'),
    );
    assert.equal(b1.id, 'B1');
    assert.deepEqual(b1.remind, { mode: 'fixed', atStart: false, watermark: 60 });
    assert.deepEqual(readJson(join(root, 'entries', 'B1.json')).remind, {
      mode: 'fixed',
      atStart: false,
      watermark: 60,
    });
    assert.deepEqual(getEntry('B1').remind, { mode: 'fixed', atStart: false, watermark: 60 });

    const c1 = createEntry(
      { zone: 'C', title: '每几轮', body: '周期提醒的正文', keywords: ['周期'] },
      OWNER('建 C 区条目'),
    );
    assert.equal(c1.id, 'C1');
    assert.deepEqual(c1.remind, { mode: 'every_x', everyX: 5 });

    const d1 = createEntry(
      { zone: 'D', title: '按需条目', body: '按需读的条目', keywords: ['按需'] },
      OWNER('建 D 区条目'),
    );
    assert.equal(d1.id, 'D1');
    assert.deepEqual(d1.remind, { mode: 'on_demand' });
    assert.equal(c1.remind.mode, 'every_x');

    assert.deepEqual(
      listEntries().map((e) => e.id),
      ['A1', 'B1', 'C1', 'D1'],
    );
  });

  test('3. nextId 递增（B2、B3），且连续两次不撞号', () => {
    assert.equal(nextId('B'), 'B2');
    assert.equal(nextId('B'), 'B3');
    assert.equal(readJson(join(root, 'counters.json')).B, 3);
    assert.equal(existsSync(join(root, 'entries', 'B2.json')), false);
    assert.equal(existsSync(join(root, 'entries', 'B3.json')), false);
  });

  test('4. 删除 A2 后再建 → 得到 A3，编号不复用', () => {
    const a2 = createEntry(
      { zone: 'A', title: '临时条目', body: '待删除条目', keywords: ['临时'] },
      OWNER('临时录入'),
    );
    assert.equal(a2.id, 'A2');
    const deleted = softDelete('A2', OWNER('过期了'));
    assert.equal(deleted.id, 'A2');
    assert.equal(deleted.deletedFrom, 'A');
    assert.ok(!Number.isNaN(Date.parse(deleted.deletedAt)));
    assert.equal(existsSync(join(root, 'entries', 'A2.json')), false);

    const a3 = createEntry(
      { zone: 'A', title: '删除后新条目', body: '编号应该接着走', keywords: ['新'] },
      OWNER('删除后新建'),
    );
    assert.equal(a3.id, 'A3');
    assert.notEqual(a3.id, 'A2');
    assert.equal(getEntry('A2'), null);
    assert.deepEqual(
      listEntries('A').map((e) => e.id),
      ['A1', 'A3'],
    );
    // 水位只增不减
    assert.equal(readJson(join(root, 'counters.json')).A, 3);
    // 但 A2 还完整躺在垃圾箱里
    assert.equal(listTrash().length, 1);
    assert.equal(listTrash()[0].id, 'A2');
  });

  test('5. updateEntry 写修改记录；空 reason 抛错且不改状态；无改动也留记录', () => {
    const before = readRecords('A1');
    assert.equal(before.length, 1);
    assert.throws(
      () => updateEntry('A1', { body: '不该写进去' }, { by: 'agent', reason: '   ' }),
      /reason/,
    );
    assert.throws(() => updateEntry('A1', { body: '不该写进去' }, { by: '', reason: '理由' }), /by/);
    assert.equal(getEntry('A1').body, '我是燕燕，英文名 Yanyan。');
    assert.equal(readRecords('A1').length, 1);

    const updated = updateEntry(
      'A1',
      { body: '我是燕燕，英文名 Yanyan，在做核心插件。', keywords: ['身份', '昵称', '燕燕'] },
      AGENT('补充英文名'),
    );
    assert.equal(updated.body, '我是燕燕，英文名 Yanyan，在做核心插件。');
    assert.deepEqual(updated.keywords, ['身份', '昵称', '燕燕']);
    const records = readRecords('A1');
    assert.equal(records.length, 2);
    const rec = records[1];
    assert.equal(rec.by, 'agent');
    assert.equal(rec.reason, '补充英文名');
    assert.ok(!Number.isNaN(Date.parse(rec.at)));
    const bodyChange = rec.changes.find((c) => c.field === 'body');
    assert.equal(bodyChange.from, '我是燕燕，英文名 Yanyan。');
    assert.equal(bodyChange.to, '我是燕燕，英文名 Yanyan，在做核心插件。');
    const kwChange = rec.changes.find((c) => c.field === 'keywords');
    assert.deepEqual(kwChange.from, ['身份', '昵称']);
    assert.deepEqual(kwChange.to, ['身份', '昵称', '燕燕']);

    // 空 patch：契约要求仍写一条记录，changes 为 []
    const noopBefore = updated.updatedAt;
    const noop = updateEntry('A1', {}, OWNER('无改动'));
    assert.equal(noop.updatedAt, noopBefore);
    const afterNoop = readRecords('A1');
    assert.equal(afterNoop.length, 3);
    assert.deepEqual(afterNoop[2].changes, []);

    // 禁止改编号/区/创建时间；未知字段直接报错
    assert.throws(
      () => updateEntry('A1', { id: 'A9' }, OWNER('想改编号')),
      /不允许修改字段/,
    );
    assert.throws(() => updateEntry('A1', { zone: 'B' }, OWNER('想改区')), /不允许修改字段/);
    assert.throws(() => updateEntry('A1', { nope: 1 }, OWNER('乱传字段')), /未知字段/);
    assert.equal(readRecords('A1').length, 3);

    // 更新 B 区 remind：部分字段合并，atStart/watermark 能落盘回读；mode 仍自动对齐
    const b1 = updateEntry('B1', { remind: { atStart: true, watermark: 80 } }, OWNER('改水位触发'));
    assert.deepEqual(b1.remind, { mode: 'fixed', atStart: true, watermark: 80 });
    assert.deepEqual(getEntry('B1').remind, { mode: 'fixed', atStart: true, watermark: 80 });
    // 失败的更新不能留下记录
    const b1Records = readRecords('B1').length;
    assert.throws(
      () => updateEntry('B1', { remind: { watermark: 101 } }, OWNER('水位越界')),
      /watermark/,
    );
    assert.equal(readRecords('B1').length, b1Records);
  });

  test('6. 非法入参全部报错，且不推高编号水位', () => {
    const countersBefore = readFileSync(join(root, 'counters.json'), 'utf8');
    const entriesBefore = readdirSync(join(root, 'entries')).length;
    assert.throws(() => createEntry({ zone: 'Z', title: 'x' }, OWNER('坏区')), /未知区/);
    assert.throws(() => createEntry({ zone: 'A', title: 123 }, OWNER('标题不是字符串')), /title/);
    assert.throws(() => createEntry({ zone: 'A', enabled: 'yes' }, OWNER('enabled 不对')), /enabled/);
    assert.throws(() => createEntry({ zone: 'B', remind: { watermark: 101 } }, OWNER('水位越界')), /watermark/);
    assert.throws(() => createEntry({ zone: 'B', remind: { atStart: 'false' } }, OWNER('atStart 非布尔')), /atStart/);
    assert.throws(() => createEntry({ zone: 'C', remind: { everyX: 0 } }, OWNER('周期非法')), /everyX/);
    assert.throws(
      () => createEntry({ zone: 'A', scope: { all: false, sessions: [] } }, OWNER('空作用域')),
      /sessions/,
    );
    assert.throws(() => createEntry({ zone: 'A', keywords: ['ok', 3] }, OWNER('关键词不是字符串')), /keywords/);
    assert.throws(() => nextId('Z'), /未知区/);
    assert.equal(readFileSync(join(root, 'counters.json'), 'utf8'), countersBefore);
    assert.equal(readdirSync(join(root, 'entries')).length, entriesBefore);

    // 最小条目：title/body 可空（默认 ''），编号正常推进到 A4
    const a4 = createEntry({ zone: 'A' }, OWNER('最小条目'));
    assert.equal(a4.id, 'A4');
    assert.equal(a4.title, '');
    assert.equal(a4.body, '');
    assert.equal(readJson(join(root, 'counters.json')).A, 4);
  });

  test('7. 垃圾箱与恢复：listTrash 可见、restore 回原区原编号、记录完整', () => {
    const trash = listTrash();
    assert.equal(trash.length, 1);
    const item = trash[0];
    assert.equal(item.id, 'A2');
    assert.equal(item.zone, 'A');
    assert.equal(item.title, '临时条目');
    assert.equal(item.deletedFrom, 'A');
    assert.equal(item.deletedBy, 'owner');
    assert.equal(item.deleteReason, '过期了');
    assert.ok(!Number.isNaN(Date.parse(item.deletedAt)));

    const beforeRestore = readRecords('A2');
    assert.equal(beforeRestore.length, 2);
    assert.throws(() => restore('A2', OWNER('   ')), /reason/);
    assert.equal(listTrash().length, 1);
    assert.equal(readRecords('A2').length, 2);

    const restored = restore('A2', OWNER('恢复使用'));
    assert.equal(restored.id, 'A2');
    assert.equal(restored.zone, 'A');
    assert.equal(restored.title, '临时条目');
    for (const field of ['deletedAt', 'deletedFrom', 'deletedBy', 'deleteReason']) {
      assert.equal(Object.prototype.hasOwnProperty.call(restored, field), false, `残留 ${field}`);
    }
    assert.equal(getEntry('A2').title, '临时条目');
    assert.equal(listTrash().length, 0);
    assert.deepEqual(
      listEntries('A').map((e) => e.id),
      ['A1', 'A2', 'A3', 'A4'],
    );

    const records = readRecords('A2');
    assert.equal(records.length, 3);
    assert.deepEqual(
      records.map((r) => r.reason),
      ['临时录入', '过期了', '恢复使用'],
    );
    assert.deepEqual(
      records.map((r) => r.by),
      ['owner', 'owner', 'owner'],
    );
    const deleteRec = records[1];
    for (const field of ['deletedAt', 'deletedFrom', 'deletedBy', 'deleteReason']) {
      assert.ok(deleteRec.changes.some((c) => c.field === field), `删除记录缺 ${field}`);
    }
    const restoreRec = records[2];
    const deletedAtBack = restoreRec.changes.find((c) => c.field === 'deletedAt');
    assert.equal(deletedAtBack.to, null);
    assert.equal(deletedAtBack.from, item.deletedAt);
    assert.equal(restoreRec.changes.find((c) => c.field === 'deletedFrom').from, 'A');
    assert.throws(() => restore('A2', OWNER('又恢复一次')), /不在垃圾箱/);
    assert.throws(() => softDelete('A2', { by: 'owner', reason: '  ' }), /reason/);
    assert.ok(getEntry('A2'), '空 reason 的 softDelete 不能真的删掉条目');
  });

  test('8. listEntries 过滤：zone/enabled/scope/keyword/query', () => {
    const d2 = createEntry(
      {
        zone: 'D',
        title: '仅某会话的条目',
        body: '只在指定会话出现',
        enabled: false,
        scope: { all: false, sessions: ['sess-1'] },
        keywords: ['会话专属'],
      },
      OWNER('限定作用域'),
    );
    assert.equal(d2.id, 'D2');
    assert.equal(d2.enabled, false);
    assert.deepEqual(d2.scope, { all: false, sessions: ['sess-1'] });
    assert.deepEqual(d2.remind, { mode: 'on_demand' });

    assert.deepEqual(
      listEntries({ enabled: false }).map((e) => e.id),
      ['D2'],
    );
    assert.ok(!listEntries({ enabled: true }).some((e) => e.id === 'D2'));
    assert.deepEqual(
      listEntries({ zone: ['A', 'D'] }).map((e) => e.id),
      ['A1', 'A2', 'A3', 'A4', 'D1', 'D2'],
    );
    assert.ok(listEntries({ session: 'sess-1' }).some((e) => e.id === 'D2'));
    assert.ok(!listEntries({ session: 'sess-2' }).some((e) => e.id === 'D2'));
    assert.ok(listEntries({ session: 'sess-2' }).some((e) => e.id === 'A1'));
    assert.deepEqual(
      listEntries({ keyword: '身份' }).map((e) => e.id),
      ['A1'],
    );
    assert.deepEqual(
      listEntries({ query: 'YANYAN' }).map((e) => e.id),
      ['A1'],
    );
    assert.deepEqual(
      listEntries({ query: '按需' }).map((e) => e.id),
      ['D1'],
    );
    assert.deepEqual(
      listEntries({ q: '待删除' }).map((e) => e.id),
      ['A2'],
    );
    assert.throws(() => listEntries({ zone: 'E' }), /未知区/);
    assert.throws(() => listEntries(42), /filter/);
  });

  test('9. 交接区：自动建天库、id 连续、list/search、坏日期拒绝', () => {
    const h1 = appendHandover('2026-12-18', {
      title: '上午交接',
      text: '今天交接了 蓝鲸计划 BlueWhale 的进度',
      session: 'session-1',
      at: '2026-12-18T01:00:00.000Z',
    });
    assert.equal(h1.id, '2026-12-18-01');
    assert.equal(h1.date, '2026-12-18');
    assert.equal(h1.session, 'session-1');
    assert.equal(h1.at, '2026-12-18T01:00:00.000Z');

    const h2 = appendHandover('2026-12-18', {
      title: '下午交接',
      text: '补一条：测试已经跑通',
      session: 'session-2',
    });
    assert.equal(h2.id, '2026-12-18-02');
    assert.ok(!Number.isNaN(Date.parse(h2.at)));

    const dayFile = join(root, 'handover', '2026-12-18.jsonl');
    assert.ok(existsSync(dayFile));
    const lines = readJsonl(dayFile);
    assert.equal(lines.length, 2);
    assert.deepEqual(
      lines.map((x) => x.id),
      ['2026-12-18-01', '2026-12-18-02'],
    );

    const h3 = appendHandover('2026-12-19', {
      title: '第二天',
      text: '另一天的事',
      session: 'session-1',
      at: '2026-12-19T01:00:00+08:00',
    });
    assert.equal(h3.id, '2026-12-19-01');
    assert.ok(existsSync(join(root, 'handover', '2026-12-19.jsonl')));

    assert.deepEqual(
      listHandovers('2026-12-18').map((x) => x.id),
      ['2026-12-18-01', '2026-12-18-02'],
    );
    assert.equal(listHandovers('2026-12-19').length, 1);
    assert.deepEqual(
      listHandovers().map((x) => x.id),
      ['2026-12-18-01', '2026-12-18-02', '2026-12-19-01'],
    );
    assert.deepEqual(listHandovers('2027-01-01'), []);

    const hits = searchHandover('蓝鲸');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].type, 'handover');
    assert.equal(hits[0].id, '2026-12-18-01');
    assert.equal(hits[0].date, '2026-12-18');
    assert.ok(hits[0].snippet.includes('蓝鲸'));
    assert.equal(searchHandover('BlueWhale').length, 1);
    assert.equal(searchHandover('BlueWhale', 5)[0].id, '2026-12-18-01');
    assert.equal(searchHandover('第二天')[0].id, '2026-12-19-01');

    assert.throws(
      () => appendHandover('2026-02-30', { title: '假日期', text: 'x' }),
      /无效日期/,
    );
    assert.throws(() => appendHandover('2026-12-18', { title: '  ', text: 'x' }), /title/);
    assert.throws(() => appendHandover('2026-12-18', { title: 'x', text: 'y', at: 'not-a-date' }), /at/);
    assert.equal(readJsonl(dayFile).length, 2, '失败的 append 不能改天库');
  });

  test('10. 人物区：没有 id 用 name（或别名）生成安全 id，如 p-kimi；建/改、保留 createdAt、记录', () => {
    const p1 = upsertPerson(
      { name: 'Kimi', aliases: ['小Ki'], body: '喜欢冲浪的人', keywords: ['朋友', '冲浪'] },
      OWNER('新人物'),
    );
    assert.equal(p1.id, 'p-kimi');
    assert.equal(p1.name, 'Kimi');
    assert.deepEqual(p1.aliases, ['小Ki']);
    assert.equal(p1.body, '喜欢冲浪的人');
    assert.deepEqual(p1.keywords, ['朋友', '冲浪']);
    assert.ok(existsSync(join(root, 'people', 'p-kimi.json')));
    assert.equal(readRecords('p-kimi').length, 1);

    const p2 = upsertPerson(
      { name: 'Kimi', aliases: ['小Ki', 'Kimi酱'], body: '喜欢冲浪和拍照的人' },
      AGENT('补充拍照'),
    );
    assert.equal(p2.id, 'p-kimi');
    assert.equal(p2.createdAt, p1.createdAt);
    assert.deepEqual(p2.aliases, ['小Ki', 'Kimi酱']);
    assert.equal(p2.body, '喜欢冲浪和拍照的人');
    assert.deepEqual(p2.keywords, ['朋友', '冲浪'], '省略的 keywords 应保留');
    const pRecords = readRecords('p-kimi');
    assert.equal(pRecords.length, 2);
    assert.equal(pRecords[1].reason, '补充拍照');
    assert.ok(pRecords[1].changes.some((c) => c.field === 'aliases'));
    assert.ok(pRecords[1].changes.some((c) => c.field === 'body'));
    assert.throws(() => upsertPerson({ name: 'Kimi' }, { by: 'agent', reason: '   ' }), /reason/);

    // 同名且省略其余字段 = 无改动：保留原值，仍按契约写一条 changes 为空的记录
    const beforeNoop = readRecords('p-kimi').length;
    const noop = upsertPerson({ name: 'Kimi' }, OWNER('无改动'));
    assert.equal(noop.body, '喜欢冲浪和拍照的人');
    assert.deepEqual(noop.keywords, ['朋友', '冲浪']);
    const afterNoop = readRecords('p-kimi');
    assert.equal(afterNoop.length, beforeNoop + 1);
    assert.deepEqual(afterNoop[afterNoop.length - 1].changes, []);

    const p3 = upsertPerson(
      { name: '阿燕', aliases: ['燕燕'], body: '是本人', keywords: ['我'] },
      OWNER('中文人物'),
    );
    assert.equal(p3.id, 'p-阿燕');
    assert.equal(getPerson('p-阿燕').name, '阿燕');

    const people = listPeople();
    assert.equal(people.length, 2);
    assert.deepEqual(
      people.map((p) => p.id).sort(),
      ['p-kimi', 'p-阿燕'].sort(),
    );
    assert.equal(getPerson('p-nope'), null);
    assert.equal(getPerson('../evil'), null);
    assert.throws(
      () => upsertPerson({ id: '../evil', name: '坏人' }, OWNER('坏 id')),
      /无效人物 id/,
    );
  });

  test('11. 索引：自动更新 + rebuildIndex 重建，条目/关键词/人物/交接都在', () => {
    const auto = readJson(join(root, 'index.json'));
    assert.ok(auto.keywords['燕燕'].includes('A1'));
    assert.ok(auto.zones.D.some((e) => e.id === 'D2'));

    const index = rebuildIndex();
    assert.ok(Array.isArray(index.warnings));
    assert.ok(!Number.isNaN(Date.parse(index.updatedAt)));
    assert.deepEqual(Object.keys(index.zones), ['A', 'B', 'C', 'D']);
    assert.deepEqual(
      index.zones.A.map((e) => e.id),
      ['A1', 'A2', 'A3', 'A4'],
    );
    assert.deepEqual(
      index.zones.B.map((e) => e.id),
      ['B1'],
    );
    assert.deepEqual(
      index.zones.C.map((e) => e.id),
      ['C1'],
    );
    assert.deepEqual(
      index.zones.D.map((e) => e.id),
      ['D1', 'D2'],
    );
    assert.deepEqual(Object.keys(index.zones.A[0]).sort(), ['enabled', 'id', 'keywords', 'title']);
    assert.equal(index.zones.A[0].title, '我是谁');
    assert.deepEqual(index.zones.A[0].keywords, ['身份', '昵称', '燕燕']);
    assert.equal(index.zones.A[0].enabled, true);
    assert.equal(index.zones.D.find((e) => e.id === 'D2').enabled, false);

    assert.deepEqual(index.keywords['身份'], ['A1']);
    assert.deepEqual(index.keywords['燕燕'], ['A1']);
    assert.deepEqual(index.keywords['临时'], ['A2']);
    assert.deepEqual(index.keywords['会话专属'], ['D2']);
    assert.deepEqual(index.keywords['按需'], ['D1']);

    assert.equal(index.people.length, 2);
    const kimi = index.people.find((p) => p.id === 'p-kimi');
    assert.equal(kimi.name, 'Kimi');
    assert.deepEqual(kimi.aliases, ['小Ki', 'Kimi酱']);
    assert.deepEqual(index.handover, { '2026-12-18': 2, '2026-12-19': 1 });

    const disk = readJson(join(root, 'index.json'));
    assert.deepEqual(disk.zones, index.zones);
    assert.deepEqual(disk.keywords, index.keywords);
    assert.deepEqual(disk.people, index.people);
    assert.deepEqual(disk.handover, index.handover);
    assert.equal(Object.prototype.hasOwnProperty.call(disk, 'warnings'), false);
    assert.deepEqual(readIndex().zones.A, index.zones.A);
  });

  test('12. search：条目/交接/人物都能找到；where、limit、大小写、空查询', () => {
    const entryHits = search('yanyan', { where: 'entries' });
    assert.equal(entryHits.length, 1);
    assert.equal(entryHits[0].type, 'entry');
    assert.equal(entryHits[0].id, 'A1');
    assert.equal(entryHits[0].zone, 'A');
    assert.ok(entryHits[0].snippet.includes('Yanyan'));
    assert.equal(typeof entryHits[0].score, 'number');

    const keywordHit = search('身份', { where: 'entries' });
    assert.equal(keywordHit.length, 1);
    assert.equal(keywordHit[0].id, 'A1');
    assert.equal(typeof keywordHit[0].snippet, 'string');

    const handoverHits = search('蓝鲸');
    assert.equal(handoverHits.length, 1);
    assert.equal(handoverHits[0].type, 'handover');
    assert.equal(handoverHits[0].id, '2026-12-18-01');
    assert.equal(handoverHits[0].date, '2026-12-18');
    assert.ok(handoverHits[0].snippet.includes('蓝鲸'));
    assert.equal(search('bluewhale')[0].id, '2026-12-18-01');

    const personHits = search('冲浪', { where: 'people' });
    assert.equal(personHits.length, 1);
    assert.equal(personHits[0].type, 'person');
    assert.equal(personHits[0].id, 'p-kimi');
    assert.equal(search('小ki', { where: 'people' })[0].id, 'p-kimi');
    assert.equal(search('Kimi', { where: 'all' }).some((h) => h.id === 'p-kimi'), true);
    assert.equal(search('阿燕', { where: 'people' })[0].id, 'p-阿燕');

    assert.deepEqual(search('蓝鲸计划', { where: 'entries' }), []);
    assert.deepEqual(search('蓝鲸计划', { where: 'people' }), []);
    assert.equal(search('蓝鲸计划', { where: 'handover' }).length, 1);
    assert.deepEqual(search('冲浪', { where: 'entries' }), []);

    assert.deepEqual(search(''), []);
    assert.deepEqual(search('   '), []);
    assert.equal(search('燕', { limit: 1 }).length, 1);
    assert.deepEqual(search('燕', { limit: 0 }), []);
    assert.throws(() => search('燕', { where: 'nope' }), /where/);
    assert.ok(Array.isArray(search('燕').warnings));
  });

  test('13. 坏 JSON：跳过并报 warning，不崩；坏文件名仍占编号', () => {
    const badDir = join(root, 'bad-json');
    const bad = createStore(badDir);
    bad.createEntry({ zone: 'A', title: '好条目', body: 'ok', keywords: ['好'] }, OWNER('建'));
    writeFileSync(join(badDir, 'entries', 'A2.json'), '{ this is not json', 'utf8');

    const listed = bad.listEntries();
    assert.deepEqual(
      listed.map((e) => e.id),
      ['A1'],
    );
    assert.ok(listed.warnings.length >= 1);
    assert.ok(bad.getWarnings().some((w) => w.includes('A2.json')));
    assert.equal(bad.getEntry('A2'), null);
    assert.throws(() => bad.updateEntry('A2', { title: 'x' }, OWNER('修坏条目')), /损坏/);
    assert.throws(() => bad.softDelete('A2', OWNER('删坏条目')), /损坏/);
    // 扫文件名：坏掉的 A2.json 也算「A2 用过」
    assert.equal(bad.nextId('A'), 'A3');

    appendFileSync(join(badDir, 'records', 'A1.jsonl'), 'not-json\n', 'utf8');
    const recs = bad.readRecords('A1');
    assert.equal(recs.length, 1);
    assert.ok(recs.warnings.length >= 1);
    assert.ok(recs.warnings.some((w) => w.includes('records/A1.jsonl:2')));

    bad.appendHandover('2026-12-18', { title: '坏的邻居', text: '这条是好的' });
    appendFileSync(join(badDir, 'handover', '2026-12-18.jsonl'), '{broken\n', 'utf8');
    const handovers = bad.listHandovers();
    assert.equal(handovers.length, 1);
    assert.ok(handovers.warnings.length >= 1);
    const hits = bad.search('好的');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].type, 'handover');
    assert.ok(hits.warnings.length >= 1);

    writeFileSync(join(badDir, 'people', 'p-bad.json'), 'not json', 'utf8');
    const people = bad.listPeople();
    assert.deepEqual(people, []);
    assert.ok(people.warnings.length >= 1);
  });

  test('14. 编号不复用：counters 被改小也扫 entries/trash/records 取大', () => {
    const reuseDir = join(root, 'reuse');
    const reuse = createStore(reuseDir);
    const zeros = JSON.stringify({ A: 0, B: 0, C: 0, D: 0 });
    const counterFile = join(reuseDir, 'counters.json');

    const r1 = reuse.createEntry({ zone: 'A', title: 'R1', body: 'x' }, OWNER('建'));
    assert.equal(r1.id, 'A1');

    writeFileSync(counterFile, zeros, 'utf8');
    assert.equal(reuse.nextId('A'), 'A2', 'entries 里的 A1 要算');

    reuse.softDelete('A1', OWNER('删掉'));
    writeFileSync(counterFile, zeros, 'utf8');
    assert.equal(reuse.nextId('A'), 'A2', 'trash 里的 A1 要算');

    rmSync(join(reuseDir, 'trash', 'A1.json'));
    writeFileSync(counterFile, zeros, 'utf8');
    assert.equal(reuse.nextId('A'), 'A2', 'records 里的 A1 要算');

    assert.throws(
      () => reuse.createEntry({ id: 'A1', zone: 'A', title: '重复' }, OWNER('试复用')),
      /不能复用/,
    );
    assert.equal(reuse.listTrash().length, 0);
  });

  test('15. 五个写操作空 reason 一律抛错，且不动任何状态', () => {
    const guardDir = join(root, 'guard');
    const guard = createStore(guardDir);
    guard.createEntry({ zone: 'A', title: '守卫', body: 'x' }, OWNER('建'));
    const countersBefore = readFileSync(join(guardDir, 'counters.json'), 'utf8');

    const calls = [
      ['createEntry', () => guard.createEntry({ zone: 'A', title: '不该建' }, OWNER('   '))],
      ['updateEntry', () => guard.updateEntry('A1', { title: '改' }, { by: 'agent', reason: '' })],
      ['softDelete', () => guard.softDelete('A1', { by: 'owner', reason: '' })],
      ['restore', () => guard.restore('A1', { by: 'owner', reason: '' })],
      ['upsertPerson', () => guard.upsertPerson({ name: '某人' }, { by: 'owner', reason: ' ' })],
    ];
    for (const [name, fn] of calls) {
      assert.throws(fn, /reason/, `${name} 空 reason 应抛错`);
    }
    assert.throws(() => guard.createEntry({ zone: 'A' }, { reason: '理由' }), /by/);
    assert.equal(readFileSync(join(guardDir, 'counters.json'), 'utf8'), countersBefore);
    assert.equal(guard.listEntries().length, 1);
    assert.equal(guard.getEntry('A1').title, '守卫');
    assert.equal(guard.readRecords('A1').length, 1);
    assert.equal(guard.listPeople().length, 0);
    assert.equal(guard.listTrash().length, 0);
  });

  test('16. 人物 id：name 洗不出 slug 时退回第一个别名', () => {
    const aliasStore = createStore(join(root, 'alias'));
    const person = aliasStore.upsertPerson(
      { name: '🙂', aliases: ['Smile'], body: 'x' },
      OWNER('别名生成 id'),
    );
    assert.equal(person.id, 'p-smile');
    assert.equal(aliasStore.getPerson('p-smile').name, '🙂');
  });

  test('17. B 区 remind：atStart/watermark 落盘回读、默认值、边界校验、slot 忽略', () => {
    const remindDir = join(root, 'remind');
    const s = createStore(remindDir);

    // 不给 remind：atStart 默认 true，watermark 默认 null
    const def = s.createEntry({ zone: 'B', title: 'B 默认' }, OWNER('B 默认 remind'));
    assert.deepEqual(def.remind, { mode: 'fixed', atStart: true, watermark: null });
    assert.deepEqual(s.getEntry(def.id).remind, { mode: 'fixed', atStart: true, watermark: null });

    // M2 验收复现：传 {mode:'fixed', atStart:false, watermark:60, slot:2}，前两个不能丢；slot 忽略
    const explicit = s.createEntry(
      { zone: 'B', title: 'B 水位', remind: { mode: 'fixed', atStart: false, watermark: 60, slot: 2 } },
      OWNER('B 水位条目'),
    );
    assert.deepEqual(explicit.remind, { mode: 'fixed', atStart: false, watermark: 60 });
    assert.deepEqual(s.getEntry(explicit.id).remind, { mode: 'fixed', atStart: false, watermark: 60 });
    assert.deepEqual(readJson(join(remindDir, 'entries', `${explicit.id}.json`)).remind, {
      mode: 'fixed',
      atStart: false,
      watermark: 60,
    });

    // 部分更新合并：只改 watermark，atStart 保持 false
    const merged = s.updateEntry(explicit.id, { remind: { watermark: 80 } }, AGENT('只改水位'));
    assert.deepEqual(merged.remind, { mode: 'fixed', atStart: false, watermark: 80 });
    assert.deepEqual(s.getEntry(explicit.id).remind, { mode: 'fixed', atStart: false, watermark: 80 });

    // 边界：0 / 100 / null / 数字字符串
    assert.deepEqual(
      s.updateEntry(explicit.id, { remind: { atStart: true, watermark: 0 } }, AGENT('归零')).remind,
      { mode: 'fixed', atStart: true, watermark: 0 },
    );
    assert.deepEqual(
      s.updateEntry(explicit.id, { remind: { watermark: 100 } }, AGENT('满水位')).remind,
      { mode: 'fixed', atStart: true, watermark: 100 },
    );
    assert.deepEqual(
      s.updateEntry(explicit.id, { remind: { watermark: '60' } }, AGENT('数字字符串')).remind,
      { mode: 'fixed', atStart: true, watermark: 60 },
    );
    assert.deepEqual(
      s.updateEntry(explicit.id, { remind: { watermark: null } }, AGENT('关水位')).remind,
      { mode: 'fixed', atStart: true, watermark: null },
    );

    // 只给 watermark 时 atStart 缺省 true；旧 slot 传了也忽略、不报错
    const legacy = s.createEntry(
      { zone: 'B', title: '旧 slot', remind: { mode: 'fixed', watermark: 30, slot: 9 } },
      OWNER('旧 slot 被忽略'),
    );
    assert.deepEqual(legacy.remind, { mode: 'fixed', atStart: true, watermark: 30 });

    // 非法值拒绝，不动原值
    assert.throws(() => s.createEntry({ zone: 'B', remind: { watermark: 101 } }, OWNER('越界')), /watermark/);
    assert.throws(() => s.createEntry({ zone: 'B', remind: { watermark: -1 } }, OWNER('负数')), /watermark/);
    assert.throws(() => s.createEntry({ zone: 'B', remind: { watermark: 'abc' } }, OWNER('不是数字')), /watermark/);
    assert.throws(() => s.createEntry({ zone: 'B', remind: { atStart: 'false' } }, OWNER('不是布尔')), /atStart/);
    assert.throws(
      () => s.updateEntry(explicit.id, { remind: { watermark: 120 } }, AGENT('回写越界')),
      /watermark/,
    );
    assert.deepEqual(s.getEntry(explicit.id).remind, { mode: 'fixed', atStart: true, watermark: null });
  });

  test('18. core 是条目标记、不是区：默认 false、可显式 true、可改、能筛、搜索带回标记', () => {
    const s = createStore(join(root, 'coreflag'));
    const plain = s.createEntry({ zone: 'A', title: '提醒', body: '提醒正文' }, OWNER('seed'));
    assert.equal(plain.core, false, '不传 core = 不是核心');
    const marked = s.createEntry({ zone: 'D', title: '条文', body: '条文正文', core: true }, OWNER('seed'));
    assert.equal(marked.core, true, 'D 区也能标核心；core 跟 zone 两个维度');
    assert.throws(() => s.createEntry({ zone: 'A', title: 'bad', core: 'true' }, OWNER('seed')), /core/);
    assert.throws(() => s.updateEntry(plain.id, { core: 'no' }, AGENT('坏值')), /core/);
    const changed = s.updateEntry(plain.id, { core: true }, AGENT('标成核心'));
    assert.equal(changed.core, true);
    const rec = s.readRecords(plain.id).at(-1);
    assert.ok(rec.changes.some((c) => c.field === 'core' && c.to === true), '修改记录里有 core 改动');
    assert.deepEqual(s.listEntries({ core: true }).map((e) => e.id).sort(), [plain.id, marked.id].sort());
    assert.deepEqual(s.listEntries({ core: false }).map((e) => e.id), []);
    assert.throws(() => s.listEntries({ core: 'x' }), /core/);
    const hits = s.search('提醒', { where: 'entries' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].core, true);
    // zone 与 core 互不干扰：改 core 不动 zone
    assert.equal(s.getEntry(plain.id).zone, 'A');
    assert.equal(s.getEntry(marked.id).zone, 'D');
  });

  test('19. 收尾：main 目录无临时文件残留，JSON/JSONL 全部是合法内容', () => {
    const files = walk(root);
    const leftovers = files.filter((f) => f.includes('.tmp-'));
    assert.deepEqual(leftovers, []);

    for (const file of files) {
      const rel = file.slice(root.length + 1);
      // 这两个子 store 是故意写坏的，不参与「全部合法」检查
      if (rel.startsWith('reuse') || rel.startsWith('bad-json')) continue;
      if (file.endsWith('.json')) {
        assert.doesNotThrow(() => JSON.parse(readFileSync(file, 'utf8')), `${file} 应为合法 JSON`);
      } else if (file.endsWith('.jsonl')) {
        for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
          if (line.trim() === '') continue;
          assert.doesNotThrow(() => JSON.parse(line), `${file} 的 JSONL 行应合法`);
        }
      }
    }

    assert.equal(readdirSync(join(root, 'entries')).filter((n) => n.endsWith('.json')).length, 8);
    assert.deepEqual(readdirSync(join(root, 'trash')), []);
    assert.equal(readdirSync(join(root, 'people')).filter((n) => n.endsWith('.json')).length, 2);
    assert.equal(readdirSync(join(root, 'handover')).filter((n) => n.endsWith('.jsonl')).length, 2);
    assert.equal(readdirSync(join(root, 'records')).filter((n) => n.endsWith('.jsonl')).length, 10);
    assert.ok(Array.isArray(getWarnings()));
  });

  console.log(`PASS ${passed}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
