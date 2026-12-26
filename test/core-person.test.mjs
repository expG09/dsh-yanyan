/**
 * M17 · core_person 写人物区回归（普通 node，临时目录）。
 *
 * 2026-12-20：群会话特殊提醒开始指向「人物区」（yanyan-core/people/p-*.json）——遇到谁先
 * core_search where=people / core_read，收尾时更新。此前 core_* 只有 search/read 人物，没有写入口；
 * 这个工具补上 upsert（按 id 更新时 name 可省、没给的字段保留、reason 进修改记录）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/core-store.js';
import { buildCoreTools } from '../lib/core-tools.js';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
  passed += 1;
  console.log(`ok - ${name}`);
}

const root = mkdtempSync(join(tmpdir(), 'yanyan-core-person-test-'));
try {
  const store = createStore(join(root, 'core'));
  const tools = buildCoreTools({ getStore: () => store });
  const personTool = tools.find((t) => t.name === 'core_person');
  const readTool = tools.find((t) => t.name === 'core_read');
  const searchTool = tools.find((t) => t.name === 'core_search');

  await test('P1. core_person 存在；新建人物 → p-<slug>，name/aliases/body/keywords 落盘，修改记录 by=agent + reason', async () => {
    assert.ok(personTool, '应有 core_person 工具');
    const out = await personTool.execute({
      name: 'Kimi',
      aliases: ['小K', 'kimi'],
      body: '第一版：常发猫，说话直接。',
      keywords: ['猫'],
      reason: 'P1 测试新建人物',
    });
    assert.equal(out.ok, true);
    assert.equal(out.person.id, 'p-kimi');
    assert.equal(out.person.name, 'Kimi');
    assert.deepEqual(out.person.aliases, ['小K', 'kimi']);
    assert.deepEqual(out.person.keywords, ['猫']);
    assert.equal(out.person.body, '第一版：常发猫，说话直接。');
    assert.ok(existsSync(join(store.dir, 'people', 'p-kimi.json')));
    const saved = JSON.parse(readFileSync(join(store.dir, 'people', 'p-kimi.json'), 'utf8'));
    assert.equal(saved.name, 'Kimi');
    const record = store.readRecords('p-kimi').at(-1);
    assert.equal(record.by, 'agent');
    assert.equal(record.reason, 'P1 测试新建人物');
    assert.deepEqual(out.changed.sort(), ['aliases', 'body', 'keywords', 'name'].sort());
  });

  await test('P2. 更新已有 id：name 可省（沿用原名），没给的字段保留；只改 body 只记 body 这一处改动', async () => {
    const out = await personTool.execute({ id: 'p-kimi', body: '第二版：只在更新时给了 body。', reason: 'P2 测试更新' });
    assert.equal(out.ok, true);
    assert.equal(out.person.name, 'Kimi');
    assert.deepEqual(out.person.aliases, ['小K', 'kimi'], '没给 aliases → 保留');
    assert.deepEqual(out.person.keywords, ['猫'], '没给 keywords → 保留');
    assert.equal(out.person.body, '第二版：只在更新时给了 body。');
    assert.deepEqual(out.changed, ['body']);
    const last = store.readRecords('p-kimi').at(-1);
    assert.equal(last.reason, 'P2 测试更新');
    assert.equal(last.by, 'agent');
  });

  await test('P3. 写完能从人物区读回来：core_read 全文含新 body；core_search where=people 能搜到；记录里有修改', async () => {
    const read = await readTool.execute({ id: 'p-kimi' });
    assert.equal(
      Reflect.ownKeys(read.records).length,
      read.records.length + 1,
      'M17：records 是纯数组（没有 .warnings 自定义属性）——DSH 的 lossless JSON 校验只收这种',
    );
    const renderedRead = readTool.output.render({ id: 'p-kimi' }, read).map((b) => b.text).join('\n');
    assert.ok(renderedRead.includes('第二版：只在更新时给了 body。'));
    assert.ok(renderedRead.includes('小K'));
    const found = await searchTool.execute({ query: '第二版', where: 'people' });
    const renderedSearch = searchTool.output.render({ query: '第二版', where: 'people' }, found).map((b) => b.text).join('\n');
    assert.ok(renderedSearch.includes('p-kimi'));
    assert.ok(store.readRecords('p-kimi').length >= 2, '新建 + 更新共至少 2 条修改记录');
  });

  await test('P4. 校验：reason 必填；新建无 name 拒；aliases/keywords 非数组拒；未知 id 无 name 不会偷偷建；失败不改盘', async () => {
    await assert.rejects(() => personTool.execute({ name: '没理由' }), /reason 必填/);
    await assert.rejects(() => personTool.execute({ reason: '没名字的新建' }), /name 不能为空/);
    await assert.rejects(
      () => personTool.execute({ id: 'p-kimi', aliases: '不是数组', reason: '坏 aliases' }),
      /aliases 必须是字符串数组/,
    );
    await assert.rejects(
      () => personTool.execute({ id: 'p-kimi', keywords: '不是数组', reason: '坏 keywords' }),
      /keywords/,
    );
    await assert.rejects(() => personTool.execute({ id: 'p-ghost', body: '没有名字', reason: '未知 id' }), /name 不能为空/);
    assert.equal(existsSync(join(store.dir, 'people', 'p-ghost.json')), false, '失败不产生文件');
    assert.ok(store.getPerson('p-kimi').body.includes('第二版'), '失败不改已有内容');
    assert.equal(store.getPerson('bad-id'), null, '非法人物 id 查不到（不写盘）');
  });

  await test('P5. 人物区仍不接收 core_write：core_write 的 zone 只有 A/B/C/D，碰到 p-kimi 走不了条目更新', async () => {
    const writeTool = tools.find((t) => t.name === 'core_write');
    await assert.rejects(
      () => writeTool.execute({ id: 'p-kimi', zone: 'D', body: '错用 core_write', reason: '测试' }),
      /无效条目编号|条目不存在|无法识别|不存在/,
    );
    assert.equal(store.getPerson('p-kimi').body, '第二版：只在更新时给了 body。', 'core_write 没碰人物');
  });

  await test('P6. core_read 读条目/人物时 records 都先拷成纯数组（剥离 .warnings 自定义属性，过 DSH lossless JSON 校验）', async () => {
    const e = store.createEntry({ zone: 'D', title: '读回归', body: '正文' }, { by: 'agent', reason: 'P6' });
    const fromEntry = await readTool.execute({ id: e.id });
    const fromPerson = await readTool.execute({ id: 'p-kimi' });
    for (const r of [fromEntry, fromPerson]) {
      assert.ok(Array.isArray(r.records));
      assert.equal(Reflect.ownKeys(r.records).length, r.records.length + 1);
      assert.ok(r.records.length >= 1);
    }
    assert.equal(Object.prototype.hasOwnProperty.call(fromEntry.records, 'warnings'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(fromPerson.records, 'warnings'), false);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
