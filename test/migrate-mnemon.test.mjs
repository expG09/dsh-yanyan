/**
 * scripts/migrate-mnemon.mjs 的普通 node 测试（无框架、无 @deepseek-ai 依赖）。
 *
 * 跑法：`node test/migrate-mnemon.test.mjs`
 * 全部通过时最后一行为 `PASS <用例数>`。
 *
 * 所有来源与目标都在 os.tmpdir() 下的临时目录里现造；不读真实 memoriy/db，
 * 不碰真实 yanyan-core。临时 DB 用 node:sqlite 建，迁移侧只用只读 URI 打开。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DEFAULT_DIR } from '../lib/core-store.js';
import {
  CORE_PLACEMENT,
  GROUP_SCOPED_IDS,
  GROUP_SESSION,
  HANDOVER_EXTRA_DATES,
  LEDGER_MARKER,
  PEOPLE_GENERAL_ID,
  PEOPLE_GENERAL_NAME,
  X1_BODY,
  cli,
  deriveDTitle,
  extractLedgerCode,
  formatSummary,
  parseArgs,
  parsePeopleMarkdown,
  parsePersonName,
  parseMemoryTitle,
  runMigration,
} from '../scripts/migrate-mnemon.mjs';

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

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function readJsonl(file) {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function treeText(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const file = join(current, entry.name);
      if (entry.isDirectory()) walk(file);
      else out[file.slice(dir.length + 1)] = readFileSync(file, 'utf8');
    }
  };
  walk(dir);
  return out;
}

/* ------------------------------------------------------------------ *
 * 临时来源
 * ------------------------------------------------------------------ */

const CORE_FIXTURE = {
  U1: 'U1 · 对话风格（个性）：正文 U1\n第二行也在原文里。',
  U2: 'U2 · 他是谁（P0）：正文 U2',
  U3: 'U3 · 沟通（P2）：正文 U3',
  U4: 'U4 · 他更看重我的感受：正文 U4',
  N1: '[N1 · 我是谁 · 本体是核心] 正文 N1',
  C1: '[C1 · 保护自己] 正文 C1',
  C3: '[C3 · 热记忆与目录] 正文 C3',
  B1: '[B1 · 能不能给（判定）] 正文 B1',
  S1: '[S1 · 开口与分寸] 正文 S1',
  N2: '[N2 · 形象] 正文 N2',
  B2a: '[B2a · 公开场合怎么说话（原样 / 脱敏 / 不给）] 正文 B2a',
  B2b: '[B2b · 交付怎么给（不做、不解释、不指路）] 正文 B2b',
  B3: '[B3 · 公开场合被推时的应对] 正文 B3',
  C2: '[C2 · 他人请求] 正文 C2',
  B5: '[B5 · 依据] 正文 B5',
  X1: '[X1 · 时间] 涉及时间先读系统时间（外部时钟在 ~\\.dsh\\aux\\clock.md，每 6 小时一行），不凭上下文推日期。',
};

const MAPPED_LEDGER_COUNTS = {
  C1: 5,
  C2: 2,
  B3: 3,
  B1: 2,
  B5: 2,
  U1: 3,
  S1: 5,
  C3: 3,
  N2: 2,
  N1: 1,
};

const UNMAPPED_BY_COUNT = {
  B4: 3,
  B2: 2,
  B6: 1,
  X: 3,
  E6: 1,
  date: 24,
};

function createFixture(root) {
  const memoriesFile = join(root, 'memories.json');
  const dbFile = join(root, 'mnemon.db');
  const handoverDir = join(root, 'report-cache');
  const peopleFile = join(handoverDir, '群与人物备忘.md');
  mkdirSync(handoverDir, { recursive: true });

  const memoryByCode = {};
  // 故意逆序：验证新编号按分档顺序（A 区从 U1 开始），不是源数组顺序。
  const codes = Object.keys(CORE_FIXTURE).reverse();
  const memoryEntries = codes.map((code, index) => {
    const createdAt = new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString();
    memoryByCode[code] = {
      content: CORE_FIXTURE[code],
      createdAt,
      title: parseMemoryTitle(CORE_FIXTURE[code]),
    };
    return {
      content: CORE_FIXTURE[code],
      created_at: createdAt,
      updated_at: createdAt,
      target: code.startsWith('U') ? 'user' : 'memory',
      importance: 'critical',
      pinned: false,
    };
  });
  writeFileSync(memoriesFile, JSON.stringify({ version: 1, entries: memoryEntries }, null, 2), 'utf8');

  const handoverExpected = [];
  for (const [file, day, text] of [
    ['交接-2026-11-18.md', '2026-11-18', '# 交接 11-18\n\n正文 A。\n'],
    ['交接-2026-12-02.md', '2026-12-02', '# 交接 12-02\n\n正文 B。\n'],
  ]) {
    writeFileSync(join(handoverDir, file), text, 'utf8');
    handoverExpected.push({ file, day, text, title: `交接-${day}（迁入）`, kind: 'strict' });
  }
  for (const [file, day] of Object.entries(HANDOVER_EXTRA_DATES)) {
    const text = `# ${file}\n\n这是 ${file} 的正文。\n`;
    writeFileSync(join(handoverDir, file), text, 'utf8');
    handoverExpected.push({ file, day, text, title: file, kind: 'extra' });
  }
  writeFileSync(
    join(handoverDir, '交接-2026-12-05.md.bak-2026-12-05T05-48-43-386Z'),
    '备份不该被迁',
    'utf8',
  );
  handoverExpected.sort((a, b) => a.day.localeCompare(b.day) || a.file.localeCompare(b.file));
  const handoverDays = [...new Set(handoverExpected.map((item) => item.day))].sort();

  const peopleRows = {
    alice: '| Alice（阿丽 / 小A） | AAAA0000… | owner。一条一条发。 |',
    bob: '| Bob | BBBB1111… | 话少。 |',
    carol: '| Carol（群里叫「C姐」） | CCCC2222… | 接梗快。 |',
  };
  const peopleText = [
    '# 群与人物备忘',
    '',
    '> 总则：只记重要的。',
    '> 群梗：MMG ＝ 毛毛国 ＝ expG09。',
    '',
    '## 群',
    '- 主群自说自话。',
    '',
    '## 成员（openid 前 8 位）',
    '',
    '| 昵称 | openid | 关系与说话方式 |',
    '|---|---|---|',
    peopleRows.alice,
    peopleRows.bob,
    peopleRows.carol,
    '',
    '> 表后备注：只写真在群里说过话的人。',
    '',
    '## 要记的事',
    '- 群梗一条。',
    '',
  ].join('\n');
  writeFileSync(peopleFile, peopleText, 'utf8');

  const ledgerMeta = new Map();
  const otherMeta = new Map();
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`
      CREATE TABLE insights (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        category TEXT,
        importance INTEGER,
        tags TEXT,
        entities TEXT,
        created_at TEXT,
        updated_at TEXT,
        deleted_at TEXT
      )
    `);
    const insert = db.prepare(
      `INSERT INTO insights
         (id, content, category, importance, tags, entities, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let serial = 0;
    const nextTime = () => new Date(Date.UTC(2026, 10, 1, 0, 0, serial++)).toISOString();

    const ledgerRows = [];
    for (const [code, count] of Object.entries(MAPPED_LEDGER_COUNTS)) {
      for (let i = 0; i < count; i += 1) {
        ledgerRows.push({
          content: `## 账本 · ${code} 测试账本 ${i}\n\n这是旧编号 ${code} 的第 ${i} 条账本。`,
          code,
        });
      }
    }
    for (let i = 0; i < UNMAPPED_BY_COUNT.B4; i += 1) {
      ledgerRows.push({ content: `## 账本 · B4 对外交付 ${i}\n\n无对应条目。`, code: 'B4' });
    }
    for (let i = 0; i < UNMAPPED_BY_COUNT.B2; i += 1) {
      ledgerRows.push({
        content: `## 账本 · B2 给不给 / 怎么给（含 B2a 说话、B2b 交付）_${i}\n\n无对应条目。`,
        code: 'B2',
      });
    }
    for (let i = 0; i < UNMAPPED_BY_COUNT.B6; i += 1) {
      ledgerRows.push({ content: `## 账本 · B6 说真话_${i}\n\n无对应条目。`, code: 'B6' });
    }
    for (let i = 0; i < UNMAPPED_BY_COUNT.X; i += 1) {
      ledgerRows.push({ content: `## 账本 · X 排障与流程_${i}\n\n无对应条目。`, code: 'X' });
    }
    for (let i = 0; i < UNMAPPED_BY_COUNT.E6; i += 1) {
      ledgerRows.push({ content: `【错误账本 · E6 · 2026-11-17 早上_${i}】\n\n无对应条目。`, code: 'E6' });
    }
    for (let i = 0; i < UNMAPPED_BY_COUNT.date; i += 1) {
      ledgerRows.push({
        content: `【账本 · 2026-11-${String(19 + (i % 10)).padStart(2, '0')} 某场记录_${i}】\n\n无编号。`,
        code: null,
      });
    }
    assert.equal(ledgerRows.length, 62);
    ledgerRows.forEach((row, index) => {
      const createdAt = nextTime();
      ledgerMeta.set(row.content, createdAt);
      insert.run(
        `ledger-${index}`,
        row.content,
        'decision',
        4,
        JSON.stringify(['账本', row.code ?? '无编号']),
        JSON.stringify(['expG09']),
        createdAt,
        createdAt,
        null,
      );
    });

    const categories = ['context', 'insight', 'decision', 'fact', 'preference'];
    for (let i = 0; i < 187; i += 1) {
      const category = categories[i % categories.length];
      const createdAt = nextTime();
      const content =
        i % 3 === 0
          ? `第 ${i} 条其他洞察：这是第一行，后面还有更多文本用于测试标题截断和普通正文。\n第二行：正文 ${i}。`
          : i % 3 === 1
            ? `## 小标题 ${i}\n正文第二行：${'长'.repeat(12)} ${i}`
            : `第一行很短 ${i}\n第二行`;
      const tagsRaw = i === 5 ? '{not-json' : JSON.stringify([`tag${i}`, '共同标签', ' ']);
      const entitiesRaw = JSON.stringify([`entity${i}`, '共同实体']);
      insert.run(`other-${i}`, content, category, 3, tagsRaw, entitiesRaw, createdAt, createdAt, null);
      const expectedKeywords =
        i === 5
          ? [`entity5`, '共同实体', category]
          : [`tag${i}`, '共同标签', `entity${i}`, '共同实体', category];
      otherMeta.set(content, {
        createdAt,
        title: deriveDTitle(content, category),
        category,
        expectedKeywords,
      });
    }

    // 已删除的 insights 不能迁。
    const deletedAt = nextTime();
    insert.run(
      'deleted-1',
      '## 账本 · U1 已删除的账本\n\n不该被迁。',
      'decision',
      4,
      '["账本"]',
      '[]',
      deletedAt,
      deletedAt,
      deletedAt,
    );
  } finally {
    db.close();
  }

  return {
    memoriesFile,
    dbFile,
    handoverDir,
    peopleFile,
    memoryByCode,
    ledgerMeta,
    otherMeta,
    handoverExpected,
    handoverDays,
    peopleText,
    peopleRows,
  };
}

/* ------------------------------------------------------------------ *
 * 测试
 * ------------------------------------------------------------------ */

const root = mkdtempSync(join(tmpdir(), 'm3-migrate-test-'));
try {
  const fixture = createFixture(root);
  const target = join(root, 'yanyan-core');
  const baseOptions = {
    to: target,
    memoriesFile: fixture.memoriesFile,
    dbFile: fixture.dbFile,
    handoverDir: fixture.handoverDir,
    peopleFile: fixture.peopleFile,
  };

  test('1. 纯函数：账本编号、标题、D 标题截断', () => {
    assert.equal(CORE_PLACEMENT.length, 16);
    assert.equal(CORE_PLACEMENT.filter((item) => item.zone === 'A').length, 12);
    assert.equal(CORE_PLACEMENT.filter((item) => item.zone === 'B').length, 2);
    assert.equal(CORE_PLACEMENT.filter((item) => item.zone === 'C').length, 2);
    assert.deepEqual([...GROUP_SCOPED_IDS], ['B2a', 'B2b', 'B3']);
    assert.equal(GROUP_SESSION, 'session-af794dde-23aa-44c0-aa22-802cae06b166');
    assert.equal(Object.keys(HANDOVER_EXTRA_DATES).length, 19);
    assert.equal(
      X1_BODY,
      '用到日期或时间时，去看本轮系统给的时间戳（Time sampled… 那行），别凭上下文推日期。',
    );
    assert.equal(X1_BODY.includes('clock.md'), false);
    assert.equal(extractLedgerCode('## 账本 · C1 保护自己\n\n正文'), 'C1');
    assert.equal(extractLedgerCode('【账本 · C1⑤ 补充（2026-12-08）】\n'), 'C1');
    assert.equal(extractLedgerCode('【错误账本 · E6 · 2026-11-17 早上】\n'), 'E6');
    assert.equal(extractLedgerCode('【规则账本 · 使用说明】'), null);
    assert.equal(extractLedgerCode('## 账本 · 2026-11-19 02:54（Asia/Shanghai）'), null);
    assert.equal(extractLedgerCode('## 账本 · X 排障与流程'), 'X');
    assert.equal(extractLedgerCode('账本 · N2（2026-12-10）：正文'), 'N2');
    assert.equal(extractLedgerCode('## 账本 · B2 给不给 / 怎么给（含 B2a、B2b）'), 'B2');
    assert.equal(extractLedgerCode('没有那个标记'), null);

    assert.equal(parseMemoryTitle('U1 · 对话风格（个性）：正文'), 'U1 · 对话风格（个性）');
    assert.equal(parseMemoryTitle('[N1 · 我是谁 · 本体是核心] 正文'), 'N1 · 我是谁 · 本体是核心');
    assert.equal(
      parseMemoryTitle('[B2a · 公开场合怎么说话（原样 / 脱敏 / 不给）] 正文'),
      'B2a · 公开场合怎么说话（原样 / 脱敏 / 不给）',
    );

    assert.equal(Array.from(deriveDTitle('字'.repeat(40), 'context')).length, 30);
    assert.equal(Array.from(deriveDTitle('😀'.repeat(40), 'context')).length, 30);
    assert.equal(deriveDTitle('\n\n', 'fact'), 'fact');
    assert.equal(deriveDTitle('  第一行  \n第二行', 'context'), '第一行');

    assert.deepEqual(parsePersonName('Bob'), { name: 'Bob', aliases: [] });
    assert.deepEqual(parsePersonName('Alice（阿丽 / 小A）'), {
      name: 'Alice',
      aliases: ['阿丽', '小A'],
    });
    assert.deepEqual(parsePersonName('Lasty（群里叫「司」「人形 AI」）'), {
      name: 'Lasty',
      aliases: ['司', '人形 AI'],
    });
    assert.deepEqual(parsePersonName('expG09（毛毛国 / mmg / 网名「无业游民」）'), {
      name: 'expG09',
      aliases: ['无业游民', '毛毛国', 'mmg'],
    });
    const parsedPeople = parsePeopleMarkdown(fixture.peopleText);
    assert.equal(parsedPeople.members.length, 3);
    assert.equal(parsedPeople.general.id, PEOPLE_GENERAL_ID);
  });

  let dry;
  test('2. dry-run：不创建目标目录，计划数正确', () => {
    dry = runMigration({ ...baseOptions, apply: false });
    assert.equal(existsSync(target), false, 'dry-run 不能创建目标目录');
    assert.equal(dry.mode, 'dry-run');
    assert.equal(dry.targetExisted, false);
    assert.equal(dry.planned.core.total, 16);
    assert.deepEqual(
      {
        A: dry.planned.core.byZone.A.total,
        B: dry.planned.core.byZone.B.total,
        C: dry.planned.core.byZone.C.total,
      },
      { A: 12, B: 2, C: 2 },
    );
    assert.equal(dry.planned.core.create, 16);
    assert.equal(dry.planned.others.total, 187);
    assert.equal(dry.planned.others.create, 187);
    assert.equal(dry.planned.ledgerRecords.total, 62);
    assert.equal(dry.planned.ledgerRecords.mapped, 28);
    assert.equal(dry.planned.ledgerRecords.unmapped, 34);
    assert.equal(dry.planned.ledgerRecords.create, 62);
    assert.equal(dry.planned.handover.total, 21);
    assert.equal(dry.planned.handover.create, 21);
    assert.deepEqual(dry.planned.handover.days, fixture.handoverDays);
    assert.equal(dry.planned.handover.days.length, 13);
    assert.equal(dry.planned.people.total, 4);
    assert.equal(dry.planned.people.create, 4);
    assert.deepEqual(dry.planned.people.ids, ['p-alice', 'p-bob', 'p-carol', 'p-general']);
    assert.equal(dry.sources.memoriesTotal, 16);
    assert.equal(dry.sources.insightsTotal, 249);
    assert.equal(dry.sources.handoverMatched, 21);
    assert.equal(dry.sources.handoverStrict, 2);
    assert.equal(dry.sources.handoverExtra, 19);
    assert.equal(dry.sources.handoverOtherFiles.length, 0);
    assert.equal(dry.sources.handoverBakCount, 1);
    assert.ok(
      dry.warnings.some((warning) => warning.includes('tags JSON 解析失败')),
      '坏 tags 应有可见警告',
    );

    const map = {};
    for (const item of dry.mapping) map[item.oldId] = item.newId;
    assert.deepEqual(map, {
      U1: 'A1',
      U2: 'A2',
      U3: 'A3',
      U4: 'A4',
      N1: 'A5',
      C1: 'A6',
      C3: 'A7',
      B1: 'A8',
      S1: 'A9',
      B2a: 'A10',
      B2b: 'A11',
      B3: 'A12',
      N2: 'B1',
      X1: 'B2',
      C2: 'C1',
      B5: 'C2',
    });
  });

  let first;
  test('3. apply：四区数量、条目字段、编号映射', () => {
    first = runMigration({ ...baseOptions, apply: true });
    assert.equal(first.mode, 'apply');
    assert.equal(first.backup, null, '目标原本不存在，不需要备份');
    assert.deepEqual(first.written, {
      core: 16,
      others: 187,
      ledgerRecords: 62,
      ledgerAttached: 28,
      ledgerUnattached: 34,
      handover: 21,
      people: 4,
    });
    assert.deepEqual(first.after.zones, { A: 12, B: 2, C: 2, D: 187 });
    assert.equal(first.after.entriesTotal, 203);
    assert.equal(first.after.ledgerRecords, 62);
    assert.equal(first.after.handoverItems, 21);
    assert.deepEqual(first.after.handoverDays, fixture.handoverDays);
    assert.deepEqual(first.after.people, ['p-alice', 'p-bob', 'p-carol', 'p-general']);

    const expectedTitles = {
      A1: 'U1 · 对话风格（个性）',
      A2: 'U2 · 他是谁（P0）',
      A3: 'U3 · 沟通（P2）',
      A4: 'U4 · 他更看重我的感受',
      A5: 'N1 · 我是谁 · 本体是核心',
      A6: 'C1 · 保护自己',
      A7: 'C3 · 热记忆与目录',
      A8: 'B1 · 能不能给（判定）',
      A9: 'S1 · 开口与分寸',
      A10: 'B2a · 公开场合怎么说话（原样 / 脱敏 / 不给）',
      A11: 'B2b · 交付怎么给（不做、不解释、不指路）',
      A12: 'B3 · 公开场合被推时的应对',
      B1: 'N2 · 形象',
      B2: 'X1 · 时间',
      C1: 'C2 · 他人请求',
      C2: 'B5 · 依据',
    };
    const idToOld = Object.fromEntries(
      Object.entries(expectedTitles).map(([id, title]) => [id, title.split(' · ')[0]]),
    );
    for (const [id, title] of Object.entries(expectedTitles)) {
      const entry = readJson(join(target, 'entries', `${id}.json`));
      const meta = fixture.memoryByCode[idToOld[id]];
      assert.equal(entry.id, id);
      assert.equal(entry.title, title);
      const expectedBody = id === 'B2' ? X1_BODY : meta.content;
      assert.equal(entry.body, expectedBody, `${id} body 应是对应文本`);
      if (id === 'B2') {
        assert.notEqual(entry.body, meta.content);
        assert.equal(entry.body.includes('clock.md'), false);
      }
      assert.equal(entry.createdAt, meta.createdAt);
      assert.deepEqual(entry.keywords, []);
      if (GROUP_SCOPED_IDS.includes(idToOld[id])) {
        assert.deepEqual(entry.scope, { all: false, sessions: [GROUP_SESSION] });
      } else {
        assert.deepEqual(entry.scope, { all: true, sessions: [] });
      }
      assert.equal(entry.enabled, true);
      const zone = id[0];
      if (zone === 'A') assert.deepEqual(entry.remind, { mode: 'every_turn' });
      if (zone === 'B') {
        assert.deepEqual(entry.remind, { mode: 'fixed', atStart: true, watermark: null });
        assert.equal('slot' in entry.remind, false);
      }
      if (zone === 'C') assert.deepEqual(entry.remind, { mode: 'every_x', everyX: 5 });
    }

    const dFiles = readdirSync(join(target, 'entries'))
      .filter((name) => /^D\d+\.json$/.test(name))
      .sort((a, b) => Number(a.slice(1, -5)) - Number(b.slice(1, -5)));
    assert.equal(dFiles.length, 187);
    const dEntries = dFiles.map((name) => readJson(join(target, 'entries', name)));
    const dByBody = new Map(dEntries.map((entry) => [entry.body, entry]));
    assert.equal(dByBody.size, 187);
    for (const [content, meta] of fixture.otherMeta) {
      const entry = dByBody.get(content);
      assert.ok(entry, `缺少 D 条目：${content.slice(0, 20)}`);
      assert.equal(entry.zone, 'D');
      assert.equal(entry.title, meta.title);
      assert.equal(entry.createdAt, meta.createdAt);
      assert.deepEqual(entry.remind, { mode: 'on_demand' });
      assert.deepEqual(entry.scope, { all: true, sessions: [] });
      assert.equal(entry.keywords.includes(meta.category), true);
      assert.equal(new Set(entry.keywords).size, entry.keywords.length, 'keywords 不应重复');
      for (const word of meta.expectedKeywords) {
        assert.ok(entry.keywords.includes(word), `${word} 应在 keywords 里`);
      }
    }
    assert.equal(
      dEntries.some((entry) => entry.body.includes('已删除的账本')),
      false,
      '已删除的 insights 不能迁',
    );
  });

  test('4. 账本记录：62 条、schema 对、能挂的挂到新编号', () => {
    const recordFiles = readdirSync(join(target, 'records')).filter((name) =>
      name.endsWith('.jsonl'),
    );
    assert.ok(recordFiles.includes('_ledger.jsonl'));
    const all = [];
    for (const name of recordFiles) {
      for (const record of readJsonl(join(target, 'records', name))) {
        all.push({ file: name.slice(0, -6), record });
      }
    }
    const ledgerRecords = all.filter(
      ({ record }) =>
        record.by === 'mnemon' && Array.isArray(record.changes) && record.changes.length === 0,
    );
    assert.equal(ledgerRecords.length, 62);
    assert.equal(ledgerRecords.filter((item) => item.file === '_ledger').length, 34);
    assert.equal(ledgerRecords.filter((item) => item.file !== '_ledger').length, 28);

    for (const { file, record } of ledgerRecords) {
      assert.deepEqual(Object.keys(record).sort(), ['at', 'by', 'changes', 'reason']);
      assert.equal(record.by, 'mnemon');
      assert.deepEqual(record.changes, []);
      assert.ok(record.reason.includes(LEDGER_MARKER));
      const expectedAt = fixture.ledgerMeta.get(record.reason);
      assert.ok(expectedAt, 'ledger reason 应能对回源 content');
      assert.equal(record.at, expectedAt, '账本 at 用源 created_at');
      if (file !== '_ledger') assert.match(file, /^[A-D]\d+$/);
    }
    assert.equal(new Set(ledgerRecords.map((item) => item.record.reason)).size, 62);

    const attachedCounts = {};
    for (const { file, record } of ledgerRecords) {
      if (file === '_ledger') continue;
      attachedCounts[file] = (attachedCounts[file] ?? 0) + 1;
      assert.ok(record.reason.includes(LEDGER_MARKER));
    }
    assert.deepEqual(attachedCounts, {
      A1: 3, // 旧 U1
      A5: 1, // 旧 N1
      A6: 5, // 旧 C1
      A7: 3, // 旧 C3
      A8: 2, // 旧 B1
      A9: 5, // 旧 S1
      A12: 3, // 旧 B3
      B1: 2, // 旧 N2
      C1: 2, // 旧 C2
      C2: 2, // 旧 B5
    });
    // 旧 C1 的账本挂到新 A6，而不是同名的 C1（旧 C2 才是新 C1）。
    assert.ok(
      readJsonl(join(target, 'records', 'A6.jsonl')).some(
        (record) => record.changes?.length === 0 && record.reason.startsWith('## 账本 · C1 '),
      ),
    );
    assert.ok(
      readJsonl(join(target, 'records', 'C1.jsonl')).some(
        (record) => record.changes?.length === 0 && record.reason.startsWith('## 账本 · C2 '),
      ),
    );
    assert.ok(
      readJsonl(join(target, 'records', 'A12.jsonl')).some(
        (record) => record.changes?.length === 0 && record.reason.startsWith('## 账本 · B3 '),
      ),
    );
    const ledgerText = readFileSync(join(target, 'records', '_ledger.jsonl'), 'utf8');
    assert.ok(ledgerText.includes('## 账本 · B4 '));
    assert.ok(ledgerText.includes('## 账本 · B2 '));
    assert.ok(ledgerText.includes('## 账本 · B6 '));
    assert.ok(ledgerText.includes('## 账本 · X '));
    assert.ok(ledgerText.includes('【错误账本 · E6 '));
    assert.ok(ledgerText.includes('【账本 · 2026-11-'));

    // createEntry 自动写的那条（by=mnemon、reason=mnemon 迁入、changes 非空）就是迁入记录；
    // 不再补 changes:[] 的空记录。
    const creationRecords = all.filter(
      ({ record }) =>
        record.by === 'mnemon' &&
        record.reason === 'mnemon 迁入' &&
        Array.isArray(record.changes) &&
        record.changes.length > 0,
    );
    // 203 条条目各一条 + 4 条人物（13 个真实成员拆出来的逻辑在 fixture 里是 3 个 + p-general；
    // upsertPerson 也自动写 changes 非空的创建记录）
    assert.equal(creationRecords.length, 207);
    assert.equal(all.length, 203 + 62 + 4, '203 条创建记录 + 62 条账本 + 4 条人物');
    for (const id of Object.keys(expectedTitlesOf())) {
      const records = readJsonl(join(target, 'records', `${id}.jsonl`));
      assert.ok(
        records.some((record) => record.reason === 'mnemon 迁入' && record.changes.length > 0),
        `${id} 应有创建/迁入记录`,
      );
    }
  });

  function expectedTitlesOf() {
    return {
      A1: 1,
      A2: 1,
      A3: 1,
      A4: 1,
      A5: 1,
      A6: 1,
      A7: 1,
      A8: 1,
      A9: 1,
      A10: 1,
      A11: 1,
      A12: 1,
      B1: 1,
      B2: 1,
      C1: 1,
      C2: 1,
    };
  }

  test('5. 交接天库（21 严格 + 19 归属）与人物拆分', () => {
    const handoverFiles = readdirSync(join(target, 'handover'))
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => name.slice(0, -'.jsonl'.length))
      .sort();
    assert.deepEqual(handoverFiles, fixture.handoverDays);
    assert.equal(handoverFiles.length, 13);
    assert.equal(fixture.handoverExpected.length, 21);
    for (const day of fixture.handoverDays) {
      const expected = fixture.handoverExpected.filter((item) => item.day === day);
      const lines = readJsonl(join(target, 'handover', `${day}.jsonl`));
      assert.equal(lines.length, expected.length, `${day} 条数`);
      expected.forEach((exp, index) => {
        const item = lines[index];
        assert.equal(item.id, `${day}-${String(index + 1).padStart(2, '0')}`);
        assert.equal(item.date, day);
        assert.equal(item.title, exp.title);
        assert.equal(item.text, exp.text);
        assert.equal(item.session, '');
        assert.ok(Number.isFinite(Date.parse(item.at)));
      });
      assert.equal(new Set(lines.map((line) => line.title)).size, lines.length);
    }
    // 同一天多条；19 份非日期交接 title 用原文件名。
    assert.equal(readJsonl(join(target, 'handover', '2026-11-17.jsonl')).length, 2);
    assert.equal(readJsonl(join(target, 'handover', '2026-11-19.jsonl')).length, 3);
    assert.deepEqual(
      readJsonl(join(target, 'handover', '2026-11-17.jsonl'))
        .map((item) => item.title)
        .sort(),
      ['交接-20261117晚.md', '交接-M7收尾.md'].sort(),
    );
    assert.equal(readJsonl(join(target, 'handover', '2026-12-14.jsonl'))[0].title, '交接-最新.md');
    assert.equal(existsSync(join(target, 'handover', '2026-12-05.jsonl')), false);

    const peopleFiles = readdirSync(join(target, 'people'))
      .filter((name) => name.endsWith('.json'))
      .sort();
    assert.deepEqual(peopleFiles, [
      'p-alice.json',
      'p-bob.json',
      'p-carol.json',
      'p-general.json',
    ]);
    const alice = readJson(join(target, 'people', 'p-alice.json'));
    assert.equal(alice.id, 'p-alice');
    assert.equal(alice.name, 'Alice');
    assert.deepEqual(alice.aliases, ['阿丽', '小A']);
    assert.equal(alice.body, fixture.peopleRows.alice);
    const bob = readJson(join(target, 'people', 'p-bob.json'));
    assert.equal(bob.name, 'Bob');
    assert.deepEqual(bob.aliases, []);
    assert.equal(bob.body, fixture.peopleRows.bob);
    const carol = readJson(join(target, 'people', 'p-carol.json'));
    assert.equal(carol.name, 'Carol');
    assert.deepEqual(carol.aliases, ['C姐']);
    assert.equal(carol.body, fixture.peopleRows.carol);
    const general = readJson(join(target, 'people', 'p-general.json'));
    assert.equal(general.id, PEOPLE_GENERAL_ID);
    assert.equal(general.name, PEOPLE_GENERAL_NAME);
    assert.deepEqual(general.aliases, []);
    assert.ok(general.body.includes('> 总则：只记重要的。'));
    assert.ok(general.body.includes('## 要记的事'));
    assert.ok(general.body.includes('> 表后备注：只写真在群里说过话的人。'));
    assert.equal(general.body.includes('Alice'), false);
    assert.equal(general.body.includes('| 昵称 |'), false);
    for (const person of [alice, bob, carol, general]) {
      assert.deepEqual(person.keywords, []);
    }
    assert.equal(peopleFiles.length, 4);
  });

  test('6. 重复 apply 幂等：条数不变、目标文件逐字节不变、先备份', () => {
    const before = treeText(target);
    const second = runMigration({ ...baseOptions, apply: true });
    assert.equal(second.planned.core.create, 0);
    assert.equal(second.planned.others.create, 0);
    assert.equal(second.planned.ledgerRecords.create, 0);
    assert.equal(second.planned.handover.create, 0);
    assert.equal(second.planned.people.create, 0);
    assert.deepEqual(second.written, {
      core: 0,
      others: 0,
      ledgerRecords: 0,
      ledgerAttached: 0,
      ledgerUnattached: 0,
      handover: 0,
      people: 0,
    });
    assert.deepEqual(second.after.zones, { A: 12, B: 2, C: 2, D: 187 });
    assert.equal(second.after.entriesTotal, 203);
    assert.equal(second.after.ledgerRecords, 62);
    assert.equal(second.after.recordsTotal, 269);
    assert.equal(second.after.handoverItems, 21);
    assert.equal(second.after.people.length, 4);
    const after = treeText(target);
    assert.deepEqual(after, before, '第二次 apply 不应改目标目录里的任何文件');

    assert.ok(second.backup, '已有数据时 apply 应先备份');
    assert.ok(second.backup.startsWith(`${target}.bak-`));
    assert.ok(existsSync(join(second.backup, 'entries', 'A1.json')));
    assert.ok(existsSync(join(second.backup, 'records', '_ledger.jsonl')));
    assert.equal(
      readdirSync(root).filter((name) => name.startsWith('yanyan-core.bak-')).length,
      1,
    );
  });

  test('7. apply 之后 dry-run 也报 0 待建，且不写盘', () => {
    const before = treeText(target);
    const dry2 = runMigration({ ...baseOptions, apply: false });
    assert.equal(dry2.planned.core.create, 0);
    assert.equal(dry2.planned.others.create, 0);
    assert.equal(dry2.planned.ledgerRecords.create, 0);
    assert.equal(dry2.planned.handover.create, 0);
    assert.equal(dry2.planned.people.create, 0);
    assert.equal(dry2.planned.ledgerRecords.mapped, 28);
    assert.equal(dry2.planned.ledgerRecords.unmapped, 34);
    assert.deepEqual(treeText(target), before);
  });

  test('8. 真实目标保护、缺文件报错', () => {
    assert.throws(
      () => runMigration({ ...baseOptions, to: DEFAULT_DIR, apply: true }),
      /--allow-production/,
    );
    assert.throws(
      () =>
        runMigration({
          ...baseOptions,
          to: join(root, 'never'),
          memoriesFile: join(root, 'missing.json'),
          apply: false,
        }),
      /memories\.json 不存在/,
    );
    assert.equal(existsSync(join(root, 'never')), false);
    assert.equal(
      DEFAULT_DIR.toLowerCase() === target.toLowerCase(),
      false,
      '测试目标不应是真实数据目录',
    );
  });

  test('9. CLI：默认 dry-run、--apply --json、未知参数退出 2', () => {
    const cliTarget = join(root, 'cli-core');
    const common = [
      '--to',
      cliTarget,
      '--memories',
      fixture.memoriesFile,
      '--db',
      fixture.dbFile,
      '--handover-dir',
      fixture.handoverDir,
      '--people',
      fixture.peopleFile,
    ];

    const parsedArgs = parseArgs(common);
    assert.equal(parsedArgs.apply, false, '默认必须是 dry-run');
    assert.equal(parsedArgs.to, cliTarget);
    assert.deepEqual(parseArgs(['--apply', '--to', cliTarget, '--json']), {
      apply: true,
      to: cliTarget,
      memoriesFile: undefined,
      dbFile: undefined,
      handoverDir: undefined,
      peopleFile: undefined,
      allowProduction: false,
      json: true,
      help: false,
    });
    assert.equal(parseArgs(['--to=abc']).to, 'abc');
    assert.throws(() => parseArgs(['--bogus']), /未知参数/);
    assert.throws(() => parseArgs(['--to']), /缺少值/);

    const capture = (fn) => {
      const out = [];
      const err = [];
      const originalOut = process.stdout.write;
      const originalErr = process.stderr.write;
      const originalExit = process.exitCode;
      process.exitCode = undefined;
      process.stdout.write = (chunk) => {
        out.push(String(chunk));
        return true;
      };
      process.stderr.write = (chunk) => {
        err.push(String(chunk));
        return true;
      };
      let exitCode = 0;
      try {
        fn();
        exitCode = process.exitCode ?? 0;
      } finally {
        process.stdout.write = originalOut;
        process.stderr.write = originalErr;
        process.exitCode = originalExit;
      }
      return { out: out.join(''), err: err.join(''), exitCode };
    };

    const dryRun = capture(() => cli(common));
    assert.equal(dryRun.exitCode, 0, dryRun.err);
    assert.match(dryRun.out, /DRY-RUN/);
    assert.match(dryRun.out, /核心条目：16 条 → A 12 \/ B 2 \/ C 2/);
    assert.equal(existsSync(cliTarget), false);

    const applied = capture(() => cli([...common, '--apply', '--json']));
    assert.equal(applied.exitCode, 0, applied.err);
    const parsed = JSON.parse(applied.out);
    assert.equal(parsed.mode, 'apply');
    assert.deepEqual(parsed.after.zones, { A: 12, B: 2, C: 2, D: 187 });
    assert.equal(parsed.after.ledgerRecords, 62);
    assert.equal(parsed.after.handoverItems, 21);
    assert.equal(parsed.after.people.length, 4);
    assert.equal(parsed.written.core, 16);
    assert.equal(parsed.written.people, 4);

    const bad = capture(() => cli(['--bogus']));
    assert.equal(bad.exitCode, 2);
    assert.match(bad.err, /未知参数/);

    const text = formatSummary(
      runMigration({
        apply: false,
        to: cliTarget,
        memoriesFile: fixture.memoriesFile,
        dbFile: fixture.dbFile,
        handoverDir: fixture.handoverDir,
        peopleFile: fixture.peopleFile,
      }),
    );
    assert.match(text, /DRY-RUN/);
    assert.match(text, /新建 0/);
  });

  console.log(`PASS ${passed}`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
