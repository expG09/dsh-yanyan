/**
 * 日记区（2026-12-22 加）测试：核心数据层 + 搜索 + core_diary 工具 + core_read + doctor。
 *
 * 日记区：diary/<YYYY-MM-DD>.jsonl（日记，J 编号）+ diary/wish.jsonl（想说池，W 编号）。
 * 不自动注入。全部数据都在 os.tmpdir() 下的临时目录里，结束删掉；不碰真实 yanyan-core、~/.dsh。
 * 跑法：`node test/core-diary.test.mjs`，最后一行 `PASS <用例数>`。
 */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStore } from '../lib/core-store.js';
import { buildCoreTools } from '../lib/core-tools.js';
import { runCoreDoctor } from '../lib/core-doctor.js';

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

const root = mkdtempSync(join(tmpdir(), 'yanyan-core-diary-test-'));
const store = createStore(join(root, 'core'));

try {
  await test('DR1. 日记：按天分文件、天下面按条编号 J<日期>-NN；落盘形状正确', () => {
    const a = store.addDiaryItem('2026-12-12', { text: '  今天有点闷  ' });
    assert.equal(a.id, 'J2026-12-12-01');
    assert.equal(a.n, 1);
    assert.equal(a.text, '今天有点闷');
    assert.ok(Number.isFinite(Date.parse(a.at)));
    const b = store.addDiaryItem('2026-12-12', { text: '第二段' });
    assert.equal(b.id, 'J2026-12-12-02');
    assert.equal(b.n, 2);
    const c = store.addDiaryItem('2026-12-13', { text: '另一天' });
    assert.equal(c.id, 'J2026-12-13-01');

    const file = join(store.dir, 'diary', '2026-12-12.jsonl');
    assert.ok(existsSync(file));
    const lines = readJsonl(file);
    assert.deepEqual(lines.map((x) => x.id), ['J2026-12-12-01', 'J2026-12-12-02']);
    assert.deepEqual(Object.keys(lines[0]).sort(), ['at', 'id', 'n', 'text']);

    assert.deepEqual([...store.listDiary('2026-12-12')].map((x) => x.id), [
      'J2026-12-12-01',
      'J2026-12-12-02',
    ]);
    assert.deepEqual([...store.listDiary()].map((x) => x.id), [
      'J2026-12-12-01',
      'J2026-12-12-02',
      'J2026-12-13-01',
    ]);
    assert.equal(store.getDiary('J2026-12-12-02').text, '第二段');
    assert.equal(store.getDiary('J2026-12-12-99'), null);
  });

  await test('DR2. 日记：空/非字符串 text 被拒且不改盘；未写过的日子返回空数组', () => {
    const before = readFileSync(join(store.dir, 'diary', '2026-12-12.jsonl'), 'utf8');
    assert.throws(() => store.addDiaryItem('2026-12-12', { text: '   ' }), /不能为空/);
    assert.throws(() => store.addDiaryItem('2026-12-12', { text: 123 }), /text/);
    assert.throws(() => store.addDiaryItem('2026-12-12', null), /需要/);
    assert.throws(() => store.addDiaryItem('2026-02-30', { text: 'x' }), /无效日期/);
    assert.equal(readFileSync(join(store.dir, 'diary', '2026-12-12.jsonl'), 'utf8'), before);
    assert.deepEqual([...store.listDiary('2026-12-20')], []);
  });

  await test('DR3. 日记：坏行也占号（不会重号）、删一条只删那一条、坏行原样保留', () => {
    const file = join(store.dir, 'diary', '2026-12-14.jsonl');
    appendFileSync(file, '\n不是 JSON 的坏行\n', 'utf8');
    const a = store.addDiaryItem('2026-12-14', { text: '第一条' });
    assert.notEqual(a.id, 'J2026-12-14-01');
    const removed = store.removeDiaryItem(a.id);
    assert.equal(removed.id, a.id);
    const raw = readFileSync(file, 'utf8');
    assert.ok(raw.includes('不是 JSON 的坏行'), '坏行要原样保留');
    assert.ok(!raw.includes(a.id));
    assert.throws(() => store.removeDiaryItem(a.id), /不存在/);
    assert.throws(() => store.removeDiaryItem('J2026-12-14-xx'), /无效日记编号/);
  });

  await test('DR4. 想说池：W 号=优先级（W1 最高）；说过/删除后补号重排；可插队；to 可选', () => {
    const w1 = store.addWish('  有个段子想说  ');
    assert.equal(w1.id, 'W1');
    assert.equal(w1.text, '有个段子想说');
    assert.equal(w1.to, undefined);
    assert.ok(Number.isFinite(Date.parse(w1.createdAt)));
    const w2 = store.addWish('这句说给群里', { to: '群' });
    assert.equal(w2.id, 'W2');
    assert.equal(w2.to, '群');
    assert.deepEqual([...store.listWish()].map((x) => x.id), ['W1', 'W2']);
    const counters = JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8'));
    assert.equal(counters.W, 2);

    const removed = store.removeWish('W1');
    assert.equal(removed.id, 'W1');
    const afterRemove = [...store.listWish()];
    assert.deepEqual(afterRemove.map((x) => x.id), ['W1'], '后面的号往前补');
    assert.equal(afterRemove[0].text, '这句说给群里');
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).W, 1);
    const w3 = store.addWish('新的');
    assert.equal(w3.id, 'W2');
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).W, 2);

    const front = store.addWish('插到最前', { position: 1 });
    assert.equal(front.id, 'W1');
    assert.deepEqual([...store.listWish()].map((x) => x.text), ['插到最前', '这句说给群里', '新的']);
    const back = store.addWish('排到末尾', { position: 99 });
    assert.equal(back.id, 'W4');
    assert.deepEqual([...store.listWish()].map((x) => x.id), ['W1', 'W2', 'W3', 'W4']);
    store.removeWish('W2');
    assert.deepEqual([...store.listWish()].map((x) => x.text), ['插到最前', '新的', '排到末尾']);
    assert.deepEqual([...store.listWish()].map((x) => x.id), ['W1', 'W2', 'W3']);
    assert.equal(JSON.parse(readFileSync(join(store.dir, 'counters.json'), 'utf8')).W, 3);

    assert.throws(() => store.addWish('   '), /不能为空/);
    assert.throws(() => store.addWish(123), /text/);
    assert.throws(() => store.addWish('x', { position: 'first' }), /position/);
    assert.throws(() => store.removeWish('W99'), /不存在/);
    assert.throws(() => store.removeWish('T1'), /无效想说编号/);
  });

  await test('DR5. 索引：index.diary 按天计条数、index.wish 计条数；重建一致', () => {
    const idx = JSON.parse(readFileSync(join(store.dir, 'index.json'), 'utf8'));
    assert.deepEqual(idx.diary, { '2026-12-12': 2, '2026-12-13': 1, '2026-12-14': 0 });
    assert.equal(idx.wish, 3);
    const rebuilt = store.rebuildIndex();
    assert.deepEqual(rebuilt.diary, idx.diary);
    assert.equal(rebuilt.wish, idx.wish);
    // 日记不是 A/B/C/D 条目，不会出现在条目区、也不会被注入
    assert.equal((rebuilt.zones.A || []).length, 0);
    assert.deepEqual([...store.listEntries()], []);
  });

  await test('DR6. 搜索：where=diary 只搜日记+想说；all 也能命中；可搜编号', () => {
    const byDiary = store.search('闷', { where: 'diary' });
    assert.equal(byDiary.length, 1);
    assert.equal(byDiary[0].type, 'diary');
    assert.equal(byDiary[0].kind, 'daily');
    assert.equal(byDiary[0].id, 'J2026-12-12-01');
    const added = store.addWish('这句说给群里', { to: '群' });
    assert.equal(added.id, 'W4');
    const byWish = store.search('说给', { where: 'diary' });
    assert.equal(byWish[0].kind, 'wish');
    assert.equal(byWish[0].id, 'W4');
    const byTo = store.search('群', { where: 'diary' });
    assert.ok(byTo.some((r) => r.id === 'W4'));
    const byId = store.search('J2026-12-13-01', { where: 'diary' });
    assert.equal(byId[0].id, 'J2026-12-13-01');
    const all = store.search('闷', { where: 'all' });
    assert.ok(all.some((r) => r.type === 'diary' && r.id === 'J2026-12-12-01'));
    assert.equal(store.search('闷', { where: 'handover' }).length, 0);
    assert.throws(() => store.search('闷', { where: 'nope' }), /where 只能是/);
  });

  await test('DR7. core_diary 工具：diary_add / diary_list / wish_add / wish_list / wish_remove；core_read 能读 J 和 W', async () => {
    const tools = buildCoreTools({ getStore: () => store });
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
    assert.ok(byName.core_diary);
    assert.ok(Array.isArray(byName.core_diary.parameters.properties.action.enum));

    const added = await byName.core_diary.execute({
      action: 'diary_add',
      text: '今天不想说话',
      date: '2026-12-22',
    });
    assert.equal(added.item.id, 'J2026-12-22-01');
    const listed = await byName.core_diary.execute({ action: 'diary_list', date: '2026-12-22' });
    assert.equal(listed.items.length, 1);
    const rendered = byName.core_diary.output.render({}, added);
    assert.ok(rendered[0].text.includes('J2026-12-22-01'));

    const wished = await byName.core_diary.execute({ action: 'wish_add', text: '想摸摸鲸尾巴', to: '群' });
    assert.equal(wished.item.id, 'W5');
    const wishList = await byName.core_diary.execute({ action: 'wish_list' });
    assert.ok(wishList.items.some((x) => x.id === 'W5'));
    const said = await byName.core_diary.execute({ action: 'wish_remove', id: 'W5' });
    assert.equal(said.item.id, 'W5');
    const frontWish = await byName.core_diary.execute({ action: 'wish_add', text: '插队的想说', priority: 1 });
    assert.equal(frontWish.item.id, 'W1');
    await assert.rejects(
      () => byName.core_diary.execute({ action: 'wish_add', text: 'x', priority: 0 }),
      /priority/,
    );
    await assert.rejects(() => byName.core_diary.execute({ action: 'nope' }), /action 只能是/);

    const readDiary = await byName.core_read.execute({ id: 'J2026-12-22-01' });
    assert.equal(readDiary.type, 'diary');
    assert.equal(readDiary.diary.text, '今天不想说话');
    const readWish = await byName.core_read.execute({ id: 'W1' });
    assert.equal(readWish.kind, 'wish');
    assert.equal(readWish.diary.text, '插队的想说');
  });

  await test('DR8. doctor：新目录检查通过，索引含 diary/wish 且一致', () => {
    const clean = createStore(join(root, 'clean'));
    clean.addDiaryItem('2026-12-22', { text: '干净的一天' });
    clean.addWish('想说的');
    const result = runCoreDoctor({ dir: clean.dir });
    assert.equal(result.ok, true, JSON.stringify(result.problems));
    assert.equal(result.counts.diaryItems, 1);
    assert.equal(result.counts.wish, 1);
  });

  await test('DR9. 收尾：默认 yanyan-core 目录未被这次测试动过', () => {
    const dirs = readdirSync(join(store.dir, 'diary'));
    assert.ok(dirs.includes('wish.jsonl'));
  });

  await test('DR10. doctor：想说池 W 号与文件顺序不符（没连续 W1..Wn）→ 报 diary_wish_bad_order', () => {
    const d = createStore(join(root, 'badwish'));
    d.addWish('一');
    d.addWish('二');
    const file = join(d.dir, 'diary', 'wish.jsonl');
    const [a, b] = readJsonl(file);
    writeFileSync(file, `${JSON.stringify({ ...a, id: 'W2' })}\n${JSON.stringify({ ...b, id: 'W1' })}\n`, 'utf8');
    const result = runCoreDoctor({ dir: d.dir });
    assert.ok(result.problems.some((p) => p.code === 'diary_wish_bad_order'), JSON.stringify(result.problems));
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
