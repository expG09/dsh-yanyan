/**
 * M2 接线测试（普通 node，不用真 DSH 进程）：用一个假 ctx 调 `apply(ctx, config)`，
 * 验证 index.js 里真正挂上去的 pre-step handler / 工具注册 / state 文件 / 压缩扫描。
 *
 * 隔离：先把 USERPROFILE 指到临时目录再动态 import index.js，于是 home 下的
 *   `~/.dsh/aux-settings.json`、`~/.dsh/aux-state.json`、`~/.dsh/aux/aux-debug.log`、
 *   默认 clockFile 全在临时目录里；coreDir 也显式指向临时目录。
 *   真实 `G:\yanyan-workspace\yanyan-core` 与真实 aux-state.json 一律不碰。
 *
 * 跑法：`node test/core-inject-wiring.test.mjs`
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStore } from '../lib/core-store.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'aux-core-wiring-test-'));
const fakeHome = join(tempRoot, 'home');
mkdirSync(fakeHome, { recursive: true });
const oldProfile = process.env.USERPROFILE;
process.env.USERPROFILE = fakeHome;

try {
  const settingsMod = await import('../lib/settings.js');
  const { apply } = await import('../index.js');

  const coreDir = join(tempRoot, 'core');
  const settingsFile = join(fakeHome, '.dsh', 'aux-settings.json');
  settingsMod.writeSettings(
    settingsFile,
    settingsMod.normalizeSettings({ coreDir }, settingsMod.DEFAULT_SETTINGS),
  );

  // 种三条：A 每轮、B 固定（atStart 缺省 → true）、C 每 2 轮。
  const seedStore = createStore(coreDir);
  seedStore.createEntry({ zone: 'A', title: '每轮一条', body: 'A 正文' }, { by: 'owner', reason: 'seed' });
  seedStore.createEntry({ zone: 'B', title: '固定一条', body: 'B 正文' }, { by: 'owner', reason: 'seed' });
  seedStore.createEntry(
    { zone: 'C', title: '每两轮', body: 'C 正文', remind: { everyX: 2 } },
    { by: 'owner', reason: 'seed' },
  );

  /* ── 假 ctx：记录 effect / on / get，tools.register 收进 map ── */
  const handlers = [];
  const disposers = [];
  const toolsMap = new Map();
  const fakeTools = {
    register(tool) {
      toolsMap.set(tool.name, tool);
      return () => toolsMap.delete(tool.name);
    },
  };
  let pressureTokens = 120;
  /** v3 拆包：核心会 provide('yanyanCore')，扩展包就是通过这个服务登记工具的。 */
  const services = {};
  const ctx = {
    effect(fn, _label) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    on(event, handler, options) {
      handlers.push({ event, handler, options: options || {} });
      return () => {};
    },
    get(name) {
      if (name === 'tools') return fakeTools;
      return undefined; // webServer 不存在 / tools 可用
    },
    provide(name, value) {
      services[name] = value;
      return () => { delete services[name]; };
    },
    tokenMeter: {
      contextPressure: () => ({ pressureTokens, contextWindow: 1000 }),
    },
  };
  apply(ctx, {});
  const yanyanCore = services.yanyanCore;

  /** 模拟 cordis 的 prepend 顺序：后注册的 prepend 在最前面（unshift）。 */
  function orderedPreSteps() {
    const prepended = handlers
      .filter((h) => h.event === 'agent/pre-step' && h.options.prepend)
      .slice()
      .reverse();
    const normal = handlers.filter((h) => h.event === 'agent/pre-step' && !h.options.prepend);
    return [...prepended, ...normal];
  }
  async function runPreStep(payload) {
    // 原 aux handler 直接读 signal.aborted，宿主一定会给；假 ctx 里补一个。
    const fullPayload = { signal: new AbortController().signal, ...payload };
    const list = orderedPreSteps();
    let index = 0;
    const next = async () => {
      if (index >= list.length) return { kind: 'enter', messages: [] };
      const current = list[index];
      index += 1;
      return current.handler(fullPayload, next);
    };
    return next();
  }

  const session = {
    header: { id: 'sess-wire' },
    events: [],
    get seq() {
      return this.events.length;
    },
    async readEvents(from, to) {
      const end = to === undefined ? this.events.length : to;
      return this.events.slice(from, end);
    },
  };
  const agent = { id: 'sess-wire', session };
  const stateFile = join(fakeHome, '.dsh', 'aux-state.json');
  const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const names = (decision) => decision.messages.map((m) => m.source?.kind);
  const sectionNames = (decision) =>
    decision.messages.map((m) => m.source?.sections?.[0]?.name ?? null);
  const coreSectionNames = (decision) =>
    decision.messages
      .filter((m) => m.source?.kind === 'core')
      .map((m) => m.source.sections[0].name);

  await test('W1. apply 后：pre-step 四个 handler，八个 core_* 工具已注册；yanyanCore 服务就绪（扩展工具要另外登记）', () => {
    const preSteps = orderedPreSteps();
    assert.equal(preSteps.length, 4, '应有 aux 原有 + 核心 + M10 compact + 联想（2026-12-22）四个 pre-step handler');
    assert.equal(preSteps[0].options.prepend, true);
    assert.equal(preSteps[1].options.prepend, true);
    assert.equal(preSteps[2].options.prepend, true);
    assert.equal(preSteps[3].options.prepend, true);
    assert.deepEqual([...toolsMap.keys()].sort(), [
      'core_delete',
      'core_diary',
      'core_handover',
      'core_person',
      'core_read',
      'core_restore',
      'core_search',
      'core_write',
    ], 'v3 拆包后核心只注册自己的 core_* 工具；扩展工具由扩展包登记');
    assert.equal(typeof toolsMap.get('core_search').execute, 'function');
    assert.ok(yanyanCore && typeof yanyanCore.registerTool === 'function', '应 provide yanyanCore 服务');
    assert.equal(typeof yanyanCore.getSettings, 'function');
    assert.equal(typeof yanyanCore.diag, 'function');
  });

  await test('W1b. 扩展工具登记 → 下一次 pre-step 的 sync 挂上；单工具开关关掉的不挂；撤销登记 → sync 注销', async () => {
    const def = (id) => ({
      id,
      title: { zh: `${id} 中文`, en: `${id} en` },
      params: { zh: `${id} 参数`, en: `${id} params` },
      intro: { zh: '介绍', en: 'intro' },
      docPath: `docs/${id}.md`,
      readDoc: () => `doc ${id}`,
      build: () => ({ name: id, description: `${id} desc`, parameters: {}, execute: async () => ({ ok: true }) }),
    });
    const disposeFake = yanyanCore.registerTool(def('fake_tool'));
    await runPreStep({ agent, turn: 99, step: 2 });
    assert.equal(toolsMap.has('fake_tool'), true, '登记后下一次 pre-step 应挂上');
    const res = await toolsMap.get('fake_tool').execute({});
    assert.deepEqual(res, { ok: true });
    const settings = yanyanCore.getSettings();
    assert.equal('fake_tool' in (settings.skillToolsEnabled ?? {}), false, '单工具开关缺省当开');
    disposeFake();
    await runPreStep({ agent, turn: 100, step: 2 });
    assert.equal(toolsMap.has('fake_tool'), false, '撤销登记后下一次 pre-step 应把宿主里的工具注销');
    await runPreStep({ agent, turn: 101, step: 2 });
  });

  await test('W2. 第一轮 step=1：aux 原消息在前，核心 A / B（开场）追加在后；source.kind=core、带唯一 id', async () => {
    const decision = await runPreStep({ agent, turn: 1, step: 1 });
    assert.equal(decision.kind, 'enter');
    const kinds = names(decision);
    assert.ok(kinds.includes('aux'), 'aux 原有注入仍然在');
    assert.equal(kinds.filter((k) => k === 'core').length, 2);
    assert.deepEqual(kinds.slice(-2), ['core', 'core']);
    assert.ok(
      kinds.slice(0, kinds.indexOf('core')).every((k) => k === 'aux'),
      'aux 原有消息全部排在 core 消息之前',
    );
    const coreMessages = decision.messages.filter((m) => m.source?.kind === 'core');
    assert.deepEqual(coreMessages.map((m) => m.source.sections[0].name), ['core-A', 'core-B']);
    assert.equal(coreMessages[0].role, 'user');
    assert.equal(coreMessages[0].source.form, 'snapshot');
    assert.ok(coreMessages[0].content[0].text.startsWith('<system-reminder>\n【功能区 · 每轮】\n'));
    assert.ok(coreMessages[0].content[0].text.includes('【A1】每轮一条\nA 正文'));
    assert.equal(coreMessages[0].source.sections[0].text, coreMessages[0].content[0].text);
    assert.ok(coreMessages[1].content[0].text.includes('【功能区 · 固定】'));
    assert.ok(coreMessages[1].content[0].text.includes('【B1】固定一条'));
    const ids = decision.messages.map((m) => m.id);
    assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0));
    assert.equal(new Set(ids).size, ids.length, '每条消息的 id 都唯一');

    const state = readState();
    assert.ok(state.coreB && typeof state.coreB['sess-wire'] === 'object', 'B 状态写进 aux-state.json');
    assert.equal(state.coreB['sess-wire'].baselineSeq, null);
    assert.deepEqual(state.coreB['sess-wire'].watermarkNotified, []);
    assert.equal(typeof state.coreB['sess-wire'].startAt, 'string');
  });

  await test('W3. 第二轮 step=1：不重注 B；C 每 2 轮到点（turn=2）；A 照注', async () => {
    const decision = await runPreStep({ agent, turn: 2, step: 1 });
    const sections = coreSectionNames(decision);
    assert.deepEqual(sections, ['core-A', 'core-C']);
    assert.ok(!decision.messages.some((m) => m.source?.sections?.[0]?.name === 'core-B'));
    assert.ok(decision.messages.some((m) => m.source?.sections?.[0]?.name === 'core-C'));
    const cMessage = decision.messages.find((m) => m.source?.sections?.[0]?.name === 'core-C');
    assert.ok(cMessage.content[0].text.includes('【功能区 · 隔几轮】'));
    assert.ok(cMessage.content[0].text.includes('【C1】每两轮'));
  });

  await test('W4. 会话日志里出现 compaction/summary 事件后，下一轮 step=1 再注一次 B（按 seq 记）', async () => {
    session.events.push({ seq: 0, type: 'compaction/summary' });
    const before = readState().coreB['sess-wire'];
    assert.equal(before.baselineSeq, null);

    const decision = await runPreStep({ agent, turn: 3, step: 1 });
    const sections = coreSectionNames(decision);
    assert.deepEqual(sections, ['core-A', 'core-B']);
    const bMessage = decision.messages.find((m) => m.source?.sections?.[0]?.name === 'core-B');
    assert.ok(bMessage.content[0].text.includes('【B1】固定一条'));

    const after = readState().coreB['sess-wire'];
    assert.equal(after.baselineSeq, 0);
    assert.equal(typeof after.startAt, 'string');

    // 同一个 seq 的下一次 pre-step：不再注 B（turn 4 只有 A、C）。
    const again = await runPreStep({ agent, turn: 4, step: 1 });
    const sections2 = coreSectionNames(again);
    assert.deepEqual(sections2, ['core-A', 'core-C']);
    assert.equal(readState().coreB['sess-wire'].baselineSeq, 0);
  });

  await test('W5. step !== 1：一条 core 消息都不追加（aux 原有提醒照常）', async () => {
    const decision = await runPreStep({ agent, turn: 5, step: 2 });
    assert.equal(names(decision).filter((k) => k === 'core').length, 0);
    const decision3 = await runPreStep({ agent, turn: 5, step: 3 });
    assert.equal(names(decision3).filter((k) => k === 'core').length, 0);
  });

  await test('W6. 工具接的是 settings.coreDir 的 store：core_write / core_search / core_read 走通', async () => {
    const written = await toolsMap.get('core_write').execute({
      zone: 'D',
      title: '按需一条',
      body: 'D 正文',
      reason: '接线测试',
    });
    assert.equal(written.ok, true);
    assert.equal(written.action, 'created');
    assert.equal(seedStore.getEntry('D1').title, '按需一条');
    const found = await toolsMap.get('core_search').execute({ query: '按需' });
    assert.ok(found.results.some((r) => r.id === 'D1' && r.zone === 'D'));
    const got = await toolsMap.get('core_read').execute({ id: 'D1' });
    assert.equal(got.type, 'entry');
    assert.equal(got.entry.body, 'D 正文');
    assert.ok(Array.isArray(got.records) && got.records.length >= 1);

    // D 区不参与注入。
    const decision = await runPreStep({ agent, turn: 6, step: 1 });
    assert.ok(!decision.messages.some((m) => m.source?.kind === 'core' && m.content[0].text.includes('【D1】')));
  });

  await test('W6b. M6 交接写入切换 + M10 定稿提醒：70% 带内用 core_handover 写交接区（M9 收尾带，旧「交接还没写」没了）；不生成交接 md；写了每日后带内仍每轮提醒', async () => {
    pressureTokens = 700; // 70%：M9 收尾带 70..71 内（默认起点 40）
    const s2 = {
      header: { id: 'sess-m6' },
      events: [],
      get seq() {
        return this.events.length;
      },
      async readEvents(from, to) {
        return this.events.slice(from, to === undefined ? this.events.length : to);
      },
    };
    const agent2 = { id: 'sess-m6', session: s2 };
    const first = await runPreStep({ agent: agent2, turn: 10, step: 1 });
    const auxText = first.messages
      .filter((m) => m.source?.kind === 'aux')
      .map((m) => m.content[0].text)
      .join('\n');
    assert.ok(auxText.includes('core_handover'), '提醒里应带上 core_handover 用法');
    assert.ok(auxText.includes('该收尾了——手头的事写完'), '70% 在 M9 收尾带 70..71 内 → 收尾带提醒');
    assert.ok(auxText.includes('写完了再清'));
    assert.ok(!auxText.includes('交接还没写'), '旧的「交接还没写」每轮催已停用');

    // 不再往 ~/.dsh/aux（旧的兜底交接目录）写 交接-*.md
    const auxHome = join(fakeHome, '.dsh', 'aux');
    const mdInHome = readdirSync(auxHome).filter((n) => /^交接-.*\.md$/.test(n));
    assert.deepEqual(mdInHome, [], '不应生成交接 md 模板');

    // 通过 core_handover 写今天的一条每日（按设置里的 Asia/Shanghai 取日期）
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date());
    const getPart = (type) => parts.find((p) => p.type === type)?.value ?? '';
    const day = `${getPart('year')}-${getPart('month')}-${getPart('day')}`;
    const written = await toolsMap.get('core_handover').execute({
      action: 'daily_add',
      date: day,
      text: 'M6 交接触发测试',
      moment: '他说「写完了」，我当时想的是终于接上了',
    });
    assert.equal(written.ok, true);
    assert.ok(seedStore.listDaily(day).some((x) => x.id === written.item.id));
    const read = await toolsMap.get('core_read').execute({ id: written.item.id });
    assert.equal(read.kind, 'daily');
    assert.ok(read.handover.moment.includes('他说'));

    const second = await runPreStep({ agent: agent2, turn: 11, step: 1 });
    const auxText2 = second.messages
      .filter((m) => m.source?.kind === 'aux')
      .map((m) => m.content[0].text)
      .join('\n');
    assert.ok(!auxText2.includes('交接还没写'), '旧每轮催永远不再出现');
    assert.ok(auxText2.includes('该收尾了——手头的事写完'), '收尾带带内每轮提醒（写了每日也不因 seen 停）');
    pressureTokens = 120;
  });

  await test('W7. 收尾：dispose 后工具注销；state 文件里 lastMemoryReminderDay 与 coreB 还在，lastRotateReminderAt 已移除', async () => {
    const state = readState();
    assert.equal('lastRotateReminderAt' in state, false, '换会话提醒状态字段应已移除');
    assert.ok('lastMemoryReminderDay' in state);
    assert.ok(state.coreB && state.coreB['sess-wire']);
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    assert.equal(toolsMap.size, 0, 'dispose 后六个 core_* 工具与三个 skill-tools 工具都应该注销');
  });
} finally {
  process.env.USERPROFILE = oldProfile;
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
