/**
 * M4 · 设置页宿主路由测试（普通 node，不用真 DSH 进程）。
 *
 * 做法：假 ctx 调真正的 apply(ctx, {})，拿到挂到 webServer 上的 /api/aux prefix handler，
 * 再用假 req/res（Readable + 收集 writeHead/end）直接调路由。
 *
 * 隔离：先把 USERPROFILE 指到临时目录再动态 import index.js，于是 home 下的
 *   aux-settings.json / aux-state.json / aux-debug.log / .dsh/skills / .dsh/skills-trash
 *   全在临时目录；coreDir 也显式指到临时目录。真实 `G:\yanyan-workspace\yanyan-core`
 *   与真实 `~\.dsh\skills` 一律不碰。
 *
 * 跑法：`node test/core-api.test.mjs`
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
import { Readable } from 'node:stream';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'aux-core-api-test-'));
const fakeHome = join(tempRoot, 'home');
mkdirSync(fakeHome, { recursive: true });
const oldProfile = process.env.USERPROFILE;
process.env.USERPROFILE = fakeHome;

const disposers = [];

try {
  const settingsMod = await import('../lib/settings.js');
  const { apply } = await import('../index.js');
  const { createStore } = await import('../lib/core-store.js');

  const coreDir = join(tempRoot, 'core');
  const settingsFile = join(fakeHome, '.dsh', 'aux-settings.json');
  settingsMod.writeSettings(
    settingsFile,
    settingsMod.normalizeSettings({ coreDir }, settingsMod.DEFAULT_SETTINGS),
  );
  const seed = createStore(coreDir);

  /* 种一个技能：<fakeHome>/.dsh/skills/demo-skill/SKILL.md */
  const skillsDir = join(fakeHome, '.dsh', 'skills');
  mkdirSync(join(skillsDir, 'demo-skill'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: demo description\n---\n\n# Demo\n',
    'utf8',
  );

  /* ── 假 ctx / webServer：抓住 /api/aux prefix handler ── */
  let route = null;
  const fakeWebServer = {
    register(options) {
      route = options;
      return () => {
        route = null;
      };
    },
  };
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    on() {
      return () => {};
    },
    get(name) {
      if (name === 'webServer') return fakeWebServer;
      return undefined;
    },
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: 0, contextWindow: 1000 }),
    },
  };
  apply(ctx, {});
  assert.ok(route, 'apply 后应挂上 webServer 路由');
  assert.equal(route.kind, 'prefix');
  assert.equal(route.path, '/api/aux');
  assert.equal(typeof route.handler, 'function');

  function request(method, url, body, headers) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
      const req = Readable.from(payload);
      req.method = method;
      req.url = url;
      req.headers = { host: '127.0.0.1:2767', ...(headers || {}) };
      let status = 0;
      const res = {
        writeHead(code) {
          status = code;
        },
        end(data) {
          let parsed = null;
          try {
            parsed = data === undefined || data === '' ? null : JSON.parse(String(data));
          } catch {
            parsed = null;
          }
          resolve({ status, body: parsed });
        },
      };
      Promise.resolve(route.handler(req, res)).catch(reject);
    });
  }
  const get = (path, headers) => request('GET', path, undefined, headers);
  const post = (path, body, headers) => request('POST', path, body, headers);

  await test('R1. GET /core/entries 空库；非法 zone → 400', async () => {
    const r = await get('/api/aux/core/entries');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.entries, []);
    const bad = await get('/api/aux/core/entries?zone=Z');
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /未知区/);
  });

  await test('R2. POST /core/entries 新建 A1：默认值/关键词/记录', async () => {
    const r = await post('/api/aux/core/entries', {
      zone: 'A',
      title: '每轮一条',
      body: 'A 正文 alpha',
      keywords: ['kw1', 'kw2'],
      reason: '建 A1',
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.action, 'created');
    const entry = r.body.entry;
    assert.equal(entry.id, 'A1');
    assert.equal(entry.zone, 'A');
    assert.equal(entry.enabled, true);
    assert.equal(entry.core, false, 'core 默认 false：不传不算核心');
    assert.deepEqual(entry.remind, { mode: 'every_turn' });
    assert.deepEqual(entry.scope, { all: true, sessions: [] });
    assert.deepEqual(entry.keywords, ['kw1', 'kw2']);
    assert.equal(r.body.warnings.length, 0);
  });

  await test('R3. POST /core/entries 无 reason / 空 reason → 400，且不新增、不占号', async () => {
    const before = (await get('/api/aux/core/entries')).body.entries.length;
    const missing = await post('/api/aux/core/entries', { zone: 'A', title: '无理由', body: 'x' });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.ok, false);
    assert.match(missing.body.error, /reason/);
    const blank = await post('/api/aux/core/entries', { zone: 'A', title: '空理由', body: 'x', reason: '   ' });
    assert.equal(blank.status, 400);
    assert.match(blank.body.error, /reason/);
    const after = (await get('/api/aux/core/entries')).body.entries;
    assert.equal(after.length, before);
    // 失败的新建不应把编号水位推高：下一条成功的仍是 A2
    const next = await post('/api/aux/core/entries', { zone: 'A', title: '下一条', body: 'y', reason: '建 A2' });
    assert.equal(next.body.entry.id, 'A2');
    await post('/api/aux/core/entries/A2/delete', { reason: '测号段' });
  });

  await test('R4. POST /core/entries 有 id → 部分更新并写记录；无 reason 拒绝；404', async () => {
    const bad = await post('/api/aux/core/entries', { id: 'A1', title: '不该生效' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /reason/);
    const r = await post('/api/aux/core/entries', {
      id: 'A1',
      title: '每轮一条（改）',
      enabled: false,
      core: true,
      keywords: ['kw1'],
      reason: '改标题并停用',
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.action, 'updated');
    assert.equal(r.body.entry.title, '每轮一条（改）');
    assert.equal(r.body.entry.enabled, false);
    assert.equal(r.body.entry.core, true, 'core 能通过 API 改');
    assert.deepEqual(r.body.entry.keywords, ['kw1']);

    const one = await get('/api/aux/core/entries/A1?records=1');
    assert.equal(one.status, 200);
    assert.equal(one.body.entry.enabled, false);
    assert.equal(one.body.records.length, 2, 'create + update 两条记录');
    assert.equal(one.body.records[0].reason, '改标题并停用');
    assert.equal(one.body.records[0].by, 'owner');
    assert.ok(one.body.records[0].changes.some((c) => c.field === 'title'));
    assert.ok(one.body.records[0].changes.some((c) => c.field === 'enabled'));
    assert.ok(one.body.records[0].changes.some((c) => c.field === 'core' && c.to === true));

    const noRecords = await get('/api/aux/core/entries/A1');
    assert.equal(noRecords.status, 200);
    assert.equal(noRecords.body.records, undefined);

    const missing = await get('/api/aux/core/entries/A99');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.ok, false);
  });

  await test('R5. B 的 atStart/watermark、C 的 everyX/scope 能落盘；不能换区', async () => {
    const b = await post('/api/aux/core/entries', {
      zone: 'B',
      title: '固定',
      body: 'B 正文',
      remind: { mode: 'fixed', atStart: false, watermark: 60 },
      reason: '建 B1',
    });
    assert.equal(b.status, 200);
    assert.deepEqual(b.body.entry.remind, { mode: 'fixed', atStart: false, watermark: 60 });

    const c = await post('/api/aux/core/entries', {
      zone: 'C',
      title: '每两轮',
      body: 'C 正文',
      remind: { mode: 'every_x', everyX: 2 },
      scope: { all: false, sessions: ['sess-1'] },
      reason: '建 C1',
    });
    assert.equal(c.status, 200);
    assert.deepEqual(c.body.entry.remind, { mode: 'every_x', everyX: 2 });
    assert.deepEqual(c.body.entry.scope, { all: false, sessions: ['sess-1'] });

    const move = await post('/api/aux/core/entries', { id: 'B1', zone: 'C', reason: '想换区' });
    assert.equal(move.status, 400);
    assert.match(move.body.error, /不能换区/);
  });

  await test('R6. GET /core/entries?zone=B 只回 B 区；不带 zone 全回（按区/编号排序）', async () => {
    const b = await get('/api/aux/core/entries?zone=B');
    assert.equal(b.status, 200);
    assert.deepEqual(b.body.entries.map((e) => e.id), ['B1']);
    const all = await get('/api/aux/core/entries');
    assert.deepEqual(all.body.entries.map((e) => e.id), ['A1', 'B1', 'C1']);
  });

  await test('R7. GET /core/search：条目命中、where 过滤、空查询、非法 where', async () => {
    const r = await get('/api/aux/core/search?q=' + encodeURIComponent('正文'));
    assert.equal(r.status, 200);
    assert.ok(r.body.results.some((x) => x.type === 'entry' && x.id === 'B1'));
    const entryOnly = await get('/api/aux/core/search?q=' + encodeURIComponent('正文') + '&where=entries');
    assert.ok(entryOnly.body.results.every((x) => x.type === 'entry'));
    const empty = await get('/api/aux/core/search?q=');
    assert.deepEqual(empty.body.results, []);
    const bad = await get('/api/aux/core/search?q=x&where=nope');
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /where/);
  });

  await test('R8. GET /core/stats：A token 估算/上限、各区条数、开关、B 状态', async () => {
    const on = await post('/api/aux/core/entries', { id: 'A1', enabled: true, reason: '重新启用' });
    assert.equal(on.status, 200);
    const r = await get('/api/aux/core/stats');
    assert.equal(r.status, 200);
    assert.equal(r.body.a.limit, 4096);
    assert.ok(r.body.a.tokens > 0 && r.body.a.tokens <= 4096);
    assert.equal(r.body.a.overBudget, false);
    assert.deepEqual(r.body.zones.A, { total: 1, enabled: 1 });
    assert.deepEqual(r.body.zones.B, { total: 1, enabled: 1 });
    assert.deepEqual(r.body.zones.C, { total: 1, enabled: 1 });
    assert.deepEqual(r.body.zones.D, { total: 0, enabled: 0 });
    assert.equal(r.body.switches.coreInjectA, true);
    assert.equal(r.body.switches.coreBStart, true);
    assert.equal(r.body.switches.coreBWatermark, true);
    assert.equal(r.body.switches.coreInjectC, true);
    assert.ok(Array.isArray(r.body.b.sessions));

    const off = await post('/api/aux/core/entries', { id: 'A1', enabled: false, reason: '停用看统计' });
    assert.equal(off.status, 200);
    const statsOff = await get('/api/aux/core/stats');
    assert.equal(statsOff.body.a.tokens, 0, 'A 区没有可用条目时不应算 token');
    await post('/api/aux/core/entries', { id: 'A1', enabled: true, reason: '再启用' });
  });

  await test('R9. 软删 → 垃圾箱 → 恢复：编号原区，理由进记录；无 reason 拒绝', async () => {
    const bad = await post('/api/aux/core/entries/A1/delete', {});
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /reason/);

    const del = await post('/api/aux/core/entries/A1/delete', { reason: '测试软删' });
    assert.equal(del.status, 200);
    assert.equal(del.body.action, 'delete');
    assert.equal(del.body.entry.deletedFrom, 'A');

    let list = await get('/api/aux/core/entries');
    assert.ok(!list.body.entries.some((e) => e.id === 'A1'));
    const trash = await get('/api/aux/core/trash');
    assert.equal(trash.status, 200);
    const trashed = trash.body.trash.find((item) => item.id === 'A1');
    assert.ok(trashed);
    assert.equal(trashed.deletedFrom, 'A');
    assert.equal(trashed.deleteReason, '测试软删');

    const badRestore = await post('/api/aux/core/entries/A1/restore', {});
    assert.equal(badRestore.status, 400);

    const restore = await post('/api/aux/core/entries/A1/restore', { reason: '恢复' });
    assert.equal(restore.status, 200);
    assert.equal(restore.body.entry.id, 'A1');
    assert.equal(restore.body.entry.zone, 'A');

    const trash2 = await get('/api/aux/core/trash');
    assert.ok(!trash2.body.trash.some((item) => item.id === 'A1'), '恢复后 A1 应离开垃圾箱');
    list = await get('/api/aux/core/entries');
    assert.ok(list.body.entries.some((e) => e.id === 'A1'));

    const rec = await get('/api/aux/core/entries/A1?records=1');
    assert.ok(rec.body.records.some((x) => x.reason === '测试软删'));
    assert.ok(rec.body.records.some((x) => x.reason === '恢复'));

    const again = await post('/api/aux/core/entries/A1/restore', { reason: '再恢复' });
    assert.equal(again.status, 404);
  });

  await test('R10. 人物：GET 空 → POST 建/改（aliases 逗号串可收；reason 必填）', async () => {
    const empty = await get('/api/aux/core/people');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.people, []);

    const bad = await post('/api/aux/core/people', { name: 'Kimi' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /reason/);

    const created = await post('/api/aux/core/people', {
      name: 'Kimi',
      aliases: '小K, kimi',
      body: '朋友',
      keywords: ['ai'],
      reason: '建人物',
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.person.id, 'p-kimi');
    assert.deepEqual(created.body.person.aliases, ['小K', 'kimi']);

    const updated = await post('/api/aux/core/people', {
      id: 'p-kimi',
      name: 'Kimi',
      body: '朋友（改）',
      reason: '改人物',
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.person.body, '朋友（改）');
    assert.deepEqual(updated.body.person.aliases, ['小K', 'kimi'], '省略 aliases 保留旧值');

    const r = await get('/api/aux/core/people');
    assert.equal(r.body.people.length, 1);
    assert.equal(r.body.people[0].id, 'p-kimi');
  });

  await test('R11. 交接：种子两条 → 列日期/条数 → 按日取条；坏日期 400', async () => {
    seed.appendHandover('2026-12-17', {
      title: '昨天的事',
      text: '昨天正文',
      session: 's1',
      at: '2026-12-17T10:00:00.000Z',
    });
    seed.appendHandover('2026-12-18', {
      title: '今天的事',
      text: '今天正文',
      session: 's1',
      at: '2026-12-18T10:00:00.000Z',
    });
    seed.appendHandover('2026-12-18', { title: '今天第二件', text: '正文二', session: 's1' });

    const days = await get('/api/aux/core/handover');
    assert.equal(days.status, 200);
    assert.deepEqual(days.body.days, [
      { date: '2026-12-17', count: 1 },
      { date: '2026-12-18', count: 2 },
    ]);

    const day = await get('/api/aux/core/handover?date=2026-12-18');
    assert.equal(day.status, 200);
    assert.equal(day.body.items.length, 2);
    assert.equal(day.body.items[0].title, '今天的事');
    assert.equal(day.body.items[0].id, '2026-12-18-01');

    const bad = await get('/api/aux/core/handover?date=2026-02-30');
    assert.equal(bad.status, 400);

    const s = await get('/api/aux/core/search?q=' + encodeURIComponent('昨天的事'));
    assert.ok(s.body.results.some((x) => x.type === 'handover' && x.date === '2026-12-17'));
  });

  await test('R11b. 交接新版：GET 同时回待做区 + 每日日期；?date 回 daily/items/todo；搜索认得新条目', async () => {
    const t1 = seed.addTodo('把 M6 收尾');
    assert.equal(t1.id, 'T1');
    const d1 = seed.addDailyItem('2026-12-19', {
      text: '写了交接区新版',
      moment: '他说「可以」，我当时想的是终于齐了',
      span: '12-18~12-19',
    });
    assert.equal(d1.id, '2026-12-19-01');

    const list = await get('/api/aux/core/handover');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.todo.map((x) => x.id), ['T1']);
    assert.deepEqual(list.body.dailyDays, [{ date: '2026-12-19', count: 1 }]);
    assert.deepEqual(list.body.days, [
      { date: '2026-12-17', count: 1 },
      { date: '2026-12-18', count: 2 },
    ], 'days 仍是旧 legacy 的日期列表（旧字段形状不变）');

    const day = await get('/api/aux/core/handover?date=2026-12-19');
    assert.equal(day.status, 200);
    assert.deepEqual(day.body.items, [], '这天没有旧 legacy');
    assert.equal(day.body.daily.length, 1);
    assert.ok(day.body.daily[0].moment.includes('他说'));
    assert.equal(day.body.daily[0].span, '12-18~12-19');
    assert.deepEqual(day.body.todo.map((x) => x.id), ['T1']);

    const day18 = await get('/api/aux/core/handover?date=2026-12-18');
    assert.equal(day18.body.items.length, 2, '旧天库照旧能看');
    assert.deepEqual(day18.body.daily, []);

    const s = await get('/api/aux/core/search?q=' + encodeURIComponent('那一刻'));
    assert.ok(s.body.results.some((x) => x.type === 'handover' && x.kind === 'daily' && x.id === '2026-12-19-01'));
    const t = await get('/api/aux/core/search?q=T1');
    assert.ok(t.body.results.some((x) => x.kind === 'todo' && x.id === 'T1'));
  });

  await test('R12. GET /skills 列表字段；GET /skills/read 取全文；未知/穿越名 4xx', async () => {
    const r = await get('/api/aux/skills');
    assert.equal(r.status, 200);
    assert.equal(r.body.dir, skillsDir);
    assert.equal(r.body.togglePending, undefined, 'M5 起不再有 501 留桩标记');
    const demo = r.body.skills.find((s) => s.id === 'demo-skill');
    assert.ok(demo);
    assert.equal(demo.name, 'demo-skill');
    assert.equal(demo.description, 'demo description');
    assert.equal(demo.path, join(skillsDir, 'demo-skill', 'SKILL.md'));
    assert.equal(demo.enabled, true);
    assert.equal(demo.toggleAvailable, true);

    const read = await get('/api/aux/skills/read?name=demo-skill');
    assert.equal(read.status, 200);
    assert.match(read.body.skill.content, /^---\nname: demo-skill/);

    const nope = await get('/api/aux/skills/read?name=no-such');
    assert.equal(nope.status, 404);
    const evil = await get('/api/aux/skills/read?name=' + encodeURIComponent('..\\..\\secret'));
    assert.equal(evil.status, 400);
  });

  await test('R13. 技能新建→改（留 .bak 原件）→删（进 skills-trash）；toggle 真实现：翻转/备份/只改一行/幂等/400/404', async () => {
    const content = '---\nname: fresh-skill\ndescription: fresh desc\n---\n\n# Fresh\n';
    const created = await post('/api/aux/skills/save', {
      name: 'fresh-skill',
      content,
      reason: '新建技能',
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.action, 'created');
    assert.equal(created.body.backup, null);
    assert.ok(existsSync(join(skillsDir, 'fresh-skill', 'SKILL.md')));

    const content2 = content + '\nmore\n';
    const updated = await post('/api/aux/skills/save', { name: 'fresh-skill', content: content2 });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.action, 'updated');
    assert.ok(typeof updated.body.backup === 'string' && updated.body.backup.includes('.bak-'));
    assert.equal(readFileSync(join(skillsDir, 'fresh-skill', 'SKILL.md'), 'utf8'), content2);
    assert.equal(readFileSync(updated.body.backup, 'utf8'), content, '备份应保存改前原文');

    const bad = await post('/api/aux/skills/save', { name: 'x', content: 'no frontmatter' });
    assert.equal(bad.status, 400);
    const bad2 = await post('/api/aux/skills/save', { name: 'x', content: '---\nname: x\n---\nbody' });
    assert.equal(bad2.status, 400);
    const badName = await post('/api/aux/skills/save', {
      name: '../escape',
      content: '---\nname: x\ndescription: y\n---\nz',
    });
    assert.equal(badName.status, 400);

    const del = await post('/api/aux/skills/delete', { name: 'fresh-skill', reason: '删测试技能' });
    assert.equal(del.status, 200);
    assert.equal(del.body.softDeleted, true);
    assert.ok(existsSync(del.body.backup));
    assert.ok(del.body.backup.includes('skills-trash'));
    assert.ok(!existsSync(join(skillsDir, 'fresh-skill')));

    const list = await get('/api/aux/skills');
    assert.ok(!list.body.skills.some((s) => s.id === 'fresh-skill'));
    const delAgain = await post('/api/aux/skills/delete', { name: 'fresh-skill' });
    assert.equal(delAgain.status, 404);

    /* ── 真开关：demo-skill 原本没有 disable-model-invocation，enabled=true ── */
    const demoFile = join(skillsDir, 'demo-skill', 'SKILL.md');
    const original = '---\nname: demo-skill\ndescription: demo description\n---\n\n# Demo\n';
    assert.equal(readFileSync(demoFile, 'utf8'), original);

    const off = await post('/api/aux/skills/toggle', { name: 'demo-skill' });
    assert.equal(off.status, 200);
    assert.equal(off.body.ok, true);
    assert.equal(off.body.id, 'demo-skill');
    assert.equal(off.body.enabled, false);
    assert.equal(off.body.toggleAvailable, true);
    assert.equal(off.body.changed, true);
    assert.equal(typeof off.body.backup, 'string');
    assert.ok(off.body.backup.startsWith(demoFile + '.bak-'), '备份是 <原文件>.bak-<时间>');
    assert.equal(readFileSync(off.body.backup, 'utf8'), original, '备份保存完整原文（可逆）');
    const offText = readFileSync(demoFile, 'utf8');
    // 只动 frontmatter 那一行：插入 disable-model-invocation: true 在闭合 --- 前
    assert.equal(offText, original.replace('---\n\n# Demo\n', 'disable-model-invocation: true\n---\n\n# Demo\n'));
    assert.equal(offText.split('\n').length, original.split('\n').length + 1, '只多一行');
    assert.equal(offText.replace('disable-model-invocation: true\n', ''), original, '其余字节完全一致');
    assert.ok(!offText.includes('\r'), '没有顺手改成别的换行');

    let skillsNow = await get('/api/aux/skills');
    let demoNow = skillsNow.body.skills.find((s) => s.id === 'demo-skill');
    assert.equal(demoNow.enabled, false);
    assert.equal(demoNow.toggleAvailable, true);
    assert.equal(skillsNow.body.skills.filter((s) => s.id === 'demo-skill').length, 1, '备份文件不会被当成技能');
    const readOff = await get('/api/aux/skills/read?name=demo-skill');
    assert.match(readOff.body.skill.content, /^---\nname: demo-skill\ndescription: demo description\ndisable-model-invocation: true\n---\n/);
    assert.equal(readOff.body.skill.enabled, false);

    /* ── 再切回：已有键时只换值 true→false，不多出一行 ── */
    const on = await post('/api/aux/skills/toggle', { name: 'demo-skill' });
    assert.equal(on.status, 200);
    assert.equal(on.body.enabled, true);
    assert.equal(on.body.toggleAvailable, true);
    assert.equal(on.body.changed, true);
    assert.ok(on.body.backup.startsWith(demoFile + '.bak-'));
    assert.equal(readFileSync(on.body.backup, 'utf8'), offText, '第二次备份保存改动前（停用）的原文');
    const onText = readFileSync(demoFile, 'utf8');
    assert.equal(onText, offText.replace('disable-model-invocation: true', 'disable-model-invocation: false'));
    assert.equal(onText.split('\n').length, offText.split('\n').length, '替换不增行');

    /* ── 显式 enabled 是幂等的；同值不再写盘/备份 ── */
    const filesBefore = readdirSync(join(skillsDir, 'demo-skill')).sort();
    const same = await post('/api/aux/skills/toggle', { name: 'demo-skill', enabled: true });
    assert.equal(same.status, 200);
    assert.equal(same.body.enabled, true);
    assert.equal(same.body.changed, false);
    assert.equal(same.body.backup, null);
    assert.equal(readFileSync(demoFile, 'utf8'), onText);
    assert.deepEqual(readdirSync(join(skillsDir, 'demo-skill')).sort(), filesBefore, '幂等不新增备份');

    const explicitOff = await post('/api/aux/skills/toggle', { name: 'demo-skill', enabled: false });
    assert.equal(explicitOff.status, 200);
    assert.equal(explicitOff.body.enabled, false);
    assert.equal(explicitOff.body.changed, true);
    const backOn = await post('/api/aux/skills/toggle', { name: 'demo-skill' });
    assert.equal(backOn.status, 200);
    assert.equal(backOn.body.enabled, true);

    /* ── 扁平 md 也能开关（扫描器支持）── */
    const flatPath = join(skillsDir, 'flat-skill.md');
    writeFileSync(flatPath, '---\nname: flat-skill\ndescription: flat desc\n---\nflat body\n', 'utf8');
    const flatList = await get('/api/aux/skills');
    const flat = flatList.body.skills.find((s) => s.id === 'flat-skill');
    assert.ok(flat);
    assert.equal(flat.enabled, true);
    assert.equal(flat.toggleAvailable, true);
    const flatOff = await post('/api/aux/skills/toggle', { name: 'flat-skill' });
    assert.equal(flatOff.status, 200);
    assert.equal(flatOff.body.enabled, false);
    assert.ok(flatOff.body.backup.startsWith(flatPath + '.bak-'));
    assert.match(readFileSync(flatPath, 'utf8'), /\ndisable-model-invocation: true\n---\n/);

    /* ── 没有 frontmatter 的文件：列出来但不可切（400），不硬写 ── */
    writeFileSync(join(skillsDir, 'broken-skill.md'), '# no frontmatter\n', 'utf8');
    const brokenList = await get('/api/aux/skills');
    const broken = brokenList.body.skills.find((s) => s.id === 'broken-skill');
    assert.ok(broken);
    assert.equal(broken.enabled, false);
    assert.equal(broken.toggleAvailable, false);
    const brokenToggle = await post('/api/aux/skills/toggle', { name: 'broken-skill' });
    assert.equal(brokenToggle.status, 400);
    assert.match(brokenToggle.body.error, /frontmatter/);
    assert.equal(readFileSync(join(skillsDir, 'broken-skill.md'), 'utf8'), '# no frontmatter\n');

    /* ── 非法请求 ── */
    const badEnabled = await post('/api/aux/skills/toggle', { name: 'demo-skill', enabled: 'false' });
    assert.equal(badEnabled.status, 400);
    assert.match(badEnabled.body.error, /enabled/);
    const missingName = await post('/api/aux/skills/toggle', {});
    assert.equal(missingName.status, 400);
    const traversal = await post('/api/aux/skills/toggle', { name: '../escape' });
    assert.equal(traversal.status, 400);
    const noSkill = await post('/api/aux/skills/toggle', { name: 'no-such-skill' });
    assert.equal(noSkill.status, 404);
    assert.equal(noSkill.body.ok, false);
  });

  await test('R13b. 技能修改记录：改/新建/删/开关自动记一条；GET /skills/records 新→旧；默认理由/带理由', async () => {
    const content = '---\nname: fresh-skill\ndescription: fresh desc\n---\n\n# Fresh\n';
    const content2 = content + '\nmore\n';

    const recFile = join(coreDir, 'skill-records', 'fresh-skill.jsonl');
    assert.ok(existsSync(recFile), '记录写在 coreDir/skill-records/<技能名>.jsonl');
    assert.ok(!existsSync(join(skillsDir, 'skill-records')), '不放 .dsh/skills 里');

    const r = await get('/api/aux/skills/records?name=fresh-skill');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.name, 'fresh-skill');
    const recs = r.body.records;
    assert.equal(recs.length, 3, 'R13 里新建 + 改（没填理由）+ 删 各一条');
    assert.equal(recs[0].action, 'delete');
    assert.equal(recs[0].reason, '删测试技能');
    assert.equal(recs[0].before.content, content2);
    assert.equal(recs[0].after, null);
    assert.ok(typeof recs[0].backup === 'string' && recs[0].backup.includes('skills-trash'));
    assert.equal(recs[1].action, 'update');
    assert.equal(recs[1].reason, '（未填理由）', '没填理由记默认');
    assert.equal(recs[1].before.content, content);
    assert.equal(recs[1].after.content, content2);
    assert.equal(recs[2].action, 'create');
    assert.equal(recs[2].reason, '新建技能');
    assert.equal(recs[2].before, null);
    assert.equal(recs[2].after.content, content);
    assert.ok(recs.every((x) => typeof x.at === 'string' && x.by === 'owner'));
    assert.equal(typeof r.body.total, 'number');
    assert.equal(r.body.total, 3);

    /* demo-skill 在 R13 里 4 次 changed=true 的开关 → 4 条 toggle；同值 changed=false 不记 */
    const demoRecs = await get('/api/aux/skills/records?name=demo-skill');
    assert.equal(demoRecs.status, 200);
    const beforeReason = demoRecs.body.records;
    assert.equal(beforeReason.length, 4, '只记真的变了的 4 次开关');
    assert.ok(beforeReason.every((x) => x.action === 'toggle' && x.by === 'owner' && x.reason === '（未填理由）'));
    assert.equal(beforeReason[3].before.enabled, true);
    assert.equal(beforeReason[3].after.enabled, false);
    assert.ok(typeof beforeReason[3].backup === 'string' && beforeReason[3].backup.includes('.bak-'));
    assert.equal(beforeReason[0].before.enabled, false);
    assert.equal(beforeReason[0].after.enabled, true);

    const withReason = await post('/api/aux/skills/toggle', { name: 'demo-skill', reason: '带理由的开关' });
    assert.equal(withReason.status, 200);
    assert.equal(withReason.body.enabled, false);
    const afterReason = await get('/api/aux/skills/records?name=demo-skill');
    assert.equal(afterReason.body.records.length, 5);
    assert.equal(afterReason.body.records[0].reason, '带理由的开关');
    assert.equal(afterReason.body.records[0].before.enabled, true);
    assert.equal(afterReason.body.records[0].after.enabled, false);

    /* 其它技能各记各的：flat-skill 在 R13 里切过一次 */
    const flatRecs = await get('/api/aux/skills/records?name=flat-skill');
    assert.equal(flatRecs.status, 200);
    assert.equal(flatRecs.body.records.length, 1);
    assert.equal(flatRecs.body.records[0].action, 'toggle');
    assert.equal(flatRecs.body.records[0].before.enabled, true);
    assert.equal(flatRecs.body.records[0].after.enabled, false);

    /* 没记录过的名字 → 空数组；非法名字 → 400 */
    const emptyRec = await get('/api/aux/skills/records?name=never-recorded');
    assert.equal(emptyRec.status, 200);
    assert.deepEqual(emptyRec.body.records, []);
    assert.equal(emptyRec.body.total, 0);
    const badName = await get('/api/aux/skills/records?name=' + encodeURIComponent('../x'));
    assert.equal(badName.status, 400);
  });

  await test('R14. 同源 Origin：外站 403、同源 200；未知接口 404', async () => {
    const evil = await post(
      '/api/aux/core/entries',
      { zone: 'A', title: 'x', reason: 'x' },
      { origin: 'http://evil.example' },
    );
    assert.equal(evil.status, 403);
    assert.match(evil.body.error, /同源/);
    const same = await get('/api/aux/core/entries', { origin: 'http://127.0.0.1:2767' });
    assert.equal(same.status, 200);
    const unknown = await get('/api/aux/nope');
    assert.equal(unknown.status, 404);
  });

  await test('R15. GET /core/doctor：立刻跑一次、写 doctor.log、返回 counts/problems/fixed', async () => {
    const r = await get('/api/aux/core/doctor');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    const d = r.body.doctor;
    assert.equal(d.ok, true, `临时库应健康；实际 problems=${JSON.stringify(d.problems)}`);
    assert.deepEqual(d.problems, []);
    assert.deepEqual(d.fixed, []);
    assert.equal(d.counts.entries, 3);
    assert.equal(d.counts.people, 1);
    assert.equal(d.counts.trash, 1, 'A2 软删后留在垃圾箱');
    assert.equal(d.counts.handoverDays, 2);
    assert.equal(d.counts.handoverItems, 3);
    assert.equal(typeof d.at, 'string');
    const logFile = join(fakeHome, '.dsh', 'aux', 'doctor.log');
    assert.equal(d.logFile, logFile);
    assert.equal(d.logWritten, true);
    assert.ok(existsSync(logFile));
    const log = readFileSync(logFile, 'utf8');
    assert.match(log, /核心检查 OK/);
    assert.ok(log.includes('entries=3'));
  });

  await test('R16. GET /core/doc：没文件 404；有文件返回 text（只读，不顺手建文件）', async () => {
    const docDir = join(coreDir, 'docs');
    const docFile = join(docDir, '记录制度.md');
    assert.ok(!existsSync(docFile), '临时库里一开始应当没有这份文件');
    const missing = await get('/api/aux/core/doc');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.ok, false);
    assert.match(missing.body.error, /记录制度/);
    assert.ok(!existsSync(docFile), '缺文件时只回 404，不应建目录/建文件');

    mkdirSync(docDir, { recursive: true });
    const text = '# 记录制度\n\n- 第一条：写要留理由。\n- 第二条：删是软删。\n';
    writeFileSync(docFile, text, 'utf8');
    const r = await get('/api/aux/core/doc');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.text, text);
    assert.equal(readFileSync(docFile, 'utf8'), text, '读取不应改文件');
  });

  await test('R17. 收尾：dispose 后路由注销（临时目录里数据完整）', async () => {
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    assert.equal(route, null, 'dispose 后 /api/aux 路由应注销');
  });
} finally {
  process.env.USERPROFILE = oldProfile;
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
