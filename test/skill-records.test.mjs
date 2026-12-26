/**
 * 技能修改记录（M4 追加）的纯 node 测试。
 *
 * 覆盖：记录追加/读回/坏行降级/理由默认值/非法名字；旧 md（含 `_索引.md`）的拆节、时间解析、
 * 按技能名归并、整份索引原样保存、dry-run 不写、apply 写盘、重复 apply 幂等、信息不丢。
 *
 * 全部在 os.tmpdir() 的临时目录里，不碰真实 report-cache / yanyan-core。
 * 跑法：`node test/skill-records.test.mjs`
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_SKILL_RECORD_REASON,
  appendSkillRecord,
  collectLegacySkillRecords,
  importLegacySkillRecords,
  parseLegacyHeadingDate,
  readSkillRecords,
  skillRecordsDir,
  splitLegacyMarkdown,
} from '../lib/skill-records.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'aux-skill-records-test-'));

try {
  const legacyDir = join(tempRoot, 'legacy');
  const coreDir = join(tempRoot, 'core');
  const recordsDir = skillRecordsDir(coreDir);
  mkdirSync(legacyDir, { recursive: true });

  const alphaMd = [
    '# alpha 修改记录',
    '',
    '> 开头说明：这份是测试。',
    '',
    '## 2026-12-01 10:00 · 加一节',
    '',
    '**为什么**：测试。',
    '',
    '- 改了 A',
    '',
    '## 2026-12-02 · 改 B',
    '',
    '- 改 B',
    '',
  ].join('\n');
  const betaMd = '# beta 修改记录\n\n## 2026-11-30 · 新建\n\n- 新建 body\n';
  const indexMd = [
    '# 技能修改记录 · 索引',
    '',
    '> 说明文字，不能丢。',
    '',
    '| 日期 | 技能 | 改了什么 | 因为什么 | 谁改的 |',
    '|---|---|---|---|---|',
    '| 2026-12-01 | alpha / beta（新） | 改了一处 | 测试理由 | 主会话 |',
    '| 2026-12-02 | alpha | 又改 | 因为 | 群会话 |',
    '',
    '## 待补',
    '',
    '- 更早的没有记录。',
    '',
  ].join('\n');
  writeFileSync(join(legacyDir, 'alpha.md'), alphaMd, 'utf8');
  writeFileSync(join(legacyDir, 'beta.md'), betaMd, 'utf8');
  writeFileSync(join(legacyDir, '_索引.md'), indexMd, 'utf8');

  test('S1. appendSkillRecord / readSkillRecords：落盘、默认理由、改前改后、非法名字拒绝', () => {
    assert.equal(skillRecordsDir('C:/some/core').endsWith('skill-records'), true);
    const first = appendSkillRecord(recordsDir, 'alpha', {
      action: 'create',
      reason: '   ',
      after: { content: 'x' },
    });
    assert.equal(first.reason, DEFAULT_SKILL_RECORD_REASON, '空白理由用默认');
    assert.equal(first.by, 'owner');
    assert.equal(typeof first.at, 'string');
    assert.equal(first.before, null);
    assert.deepEqual(first.after, { content: 'x' });

    appendSkillRecord(recordsDir, 'alpha', {
      action: 'toggle',
      reason: '切一下',
      before: { enabled: true },
      after: { enabled: false },
      backup: 'x.bak',
    });
    const list = readSkillRecords(recordsDir, 'alpha');
    assert.equal(list.length, 2);
    assert.equal(list[1].action, 'toggle');
    assert.equal(list[1].reason, '切一下');
    assert.deepEqual(list[1].before, { enabled: true });
    assert.deepEqual(list[1].after, { enabled: false });
    assert.equal(list[1].backup, 'x.bak');
    assert.deepEqual([...list.warnings], []);

    assert.throws(
      () => appendSkillRecord(recordsDir, '../evil', { action: 'create' }),
      /不合法/,
    );
    assert.deepEqual([...readSkillRecords(recordsDir, 'never-recorded')], []);
    assert.ok(existsSync(join(recordsDir, 'alpha.jsonl')), '文件是 <recordsDir>/<技能名>.jsonl');
  });

  test('S2. 坏 JSONL 行跳过并报 warning，不影响好记录', () => {
    appendSkillRecord(recordsDir, 'garbage-skill', { action: 'create', after: { content: 'ok' } });
    const badFile = join(recordsDir, 'garbage-skill.jsonl');
    writeFileSync(badFile, readFileSync(badFile, 'utf8') + '{not json}\n[1,2]\n', 'utf8');
    const list = readSkillRecords(recordsDir, 'garbage-skill');
    assert.equal(list.length, 1);
    assert.equal(list.warnings.length, 2);
    assert.match(list.warnings[0], /跳过损坏/);
    // 坏行不影响再次 append
    appendSkillRecord(recordsDir, 'garbage-skill', { action: 'update', after: { content: 'ok2' } });
    assert.equal(readSkillRecords(recordsDir, 'garbage-skill').length, 2);
  });

  test('S3. splitLegacyMarkdown：按 ## 拆节，标题/引文也算一条，原文不丢行', () => {
    const sections = splitLegacyMarkdown(alphaMd);
    assert.equal(sections.length, 3);
    assert.equal(sections[0].heading, '');
    assert.ok(sections[0].text.includes('# alpha 修改记录'));
    assert.ok(sections[0].text.includes('> 开头说明：这份是测试。'));
    assert.equal(sections[1].heading, '2026-12-01 10:00 · 加一节');
    assert.ok(sections[1].text.includes('**为什么**：测试。'));
    assert.ok(sections[1].text.includes('- 改了 A'));
    assert.equal(sections[2].heading, '2026-12-02 · 改 B');
    // 原文每一行（非空）都至少出现在某个小节里
    for (const line of alphaMd.split(/\r?\n/).filter((l) => l.trim() !== '')) {
      assert.ok(sections.some((s) => s.text.includes(line)), `丢了行：${line}`);
    }
    assert.deepEqual(splitLegacyMarkdown(''), []);
  });

  test('S4. parseLegacyHeadingDate：日期 / 带时刻 / 非法日期', () => {
    assert.equal(
      parseLegacyHeadingDate('2026-12-01 10:00 · 加一节'),
      new Date(2026, 11, 1, 10, 0, 0, 0).toISOString(),
    );
    assert.equal(
      parseLegacyHeadingDate('2026-12-02 · 改 B'),
      new Date(2026, 11, 2, 0, 0, 0, 0).toISOString(),
    );
    assert.equal(parseLegacyHeadingDate('待办'), null);
    assert.equal(parseLegacyHeadingDate('2026-02-30 · 坏日期'), null);
  });

  test('S5. collectLegacySkillRecords：技能 md 按节 + 索引行按技能名归并 + 整份索引原样', () => {
    const collected = collectLegacySkillRecords(legacyDir);
    assert.deepEqual(collected.warnings, []);
    const bySkill = new Map();
    for (const item of collected.records) {
      const list = bySkill.get(item.skillId) ?? [];
      list.push(item);
      bySkill.set(item.skillId, list);
    }
    assert.deepEqual([...bySkill.keys()].sort(), ['_index', 'alpha', 'beta']);
    assert.equal(bySkill.get('alpha').length, 5, 'alpha 3 节 + 索引里 2 行');
    assert.equal(bySkill.get('beta').length, 3, 'beta 2 节 + 索引里 1 行（/ 分隔、去（新））');
    assert.equal(bySkill.get('_index').length, 1);
    const alphaRecords = bySkill.get('alpha').map((x) => x.record);
    assert.ok(alphaRecords.some((r) => r.action === 'legacy' && r.after.content.includes('改了 A')));
    const row = alphaRecords.find((r) => r.action === 'legacy-index');
    assert.ok(row);
    assert.equal(row.reason, '测试理由');
    assert.ok(row.after.content.includes('改了一处'));
    const indexWhole = bySkill.get('_index')[0].record;
    assert.ok(indexWhole.after.content.includes('说明文字，不能丢。'));
    assert.ok(indexWhole.after.content.includes('- 更早的没有记录。'));
    const sources = collected.records.map((x) => x.source);
    assert.equal(new Set(sources).size, sources.length, 'legacy.source 唯一（用于去重）');
  });

  test('S6. importLegacySkillRecords：dry-run 不写、apply 写盘且齐全、再跑幂等、之后 append 不冲突', () => {
    const importDir = join(tempRoot, 'import-core', 'skill-records');
    const dry = importLegacySkillRecords({ legacyDir, recordsDir: importDir, apply: false });
    assert.equal(dry.apply, false);
    assert.equal(dry.planned, 9);
    assert.equal(dry.added, 9);
    assert.equal(dry.skipped, 0);
    assert.ok(!existsSync(importDir), 'dry-run 不应创建 recordsDir');

    const applied = importLegacySkillRecords({ legacyDir, recordsDir: importDir, apply: true });
    assert.equal(applied.apply, true);
    assert.equal(applied.added, 9);
    assert.equal(applied.skipped, 0);
    assert.ok(existsSync(join(importDir, 'alpha.jsonl')));
    assert.ok(existsSync(join(importDir, 'beta.jsonl')));
    assert.ok(existsSync(join(importDir, '_index.jsonl')));

    const alpha = readSkillRecords(importDir, 'alpha');
    assert.equal(alpha.length, 5);
    assert.ok(alpha.every((r) => r.by === 'legacy' && r.before === null && typeof r.at === 'string'));
    assert.ok(alpha.some((r) => r.after && r.after.content.includes('> 开头说明：这份是测试。')));
    assert.ok(alpha.some((r) => r.after && r.after.content.includes('**为什么**：测试。')));
    assert.ok(alpha.some((r) => r.action === 'legacy-index' && r.after.content.includes('改了一处')));
    const beta = readSkillRecords(importDir, 'beta');
    assert.equal(beta.length, 3);
    const idx = readSkillRecords(importDir, '_index');
    assert.equal(idx.length, 1);
    assert.ok(idx[0].after.content.includes('更早的没有记录'));

    const again = importLegacySkillRecords({ legacyDir, recordsDir: importDir, apply: true });
    assert.equal(again.added, 0, '第二次 apply 不再加');
    assert.equal(again.skipped, again.planned);
    assert.equal(readSkillRecords(importDir, 'alpha').length, 5);

    appendSkillRecord(importDir, 'alpha', {
      action: 'update',
      reason: '后来改的',
      before: { content: 'a' },
      after: { content: 'b' },
    });
    assert.equal(readSkillRecords(importDir, 'alpha').length, 6);
    // 迁移只认 legacy.source，新记录不会被当成旧记录
    const third = importLegacySkillRecords({ legacyDir, recordsDir: importDir, apply: true });
    assert.equal(third.added, 0);
  });
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
