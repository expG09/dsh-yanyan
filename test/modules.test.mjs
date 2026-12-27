/**
 * M8 模块开关接线测试（普通 node，不用真 DSH 进程）：
 * 用假 ctx 调真正的 `apply(ctx, config)`，验证每个模块开关关掉后对应功能不发生、
 * 其它模块照常；再打开能恢复。全部数据都在 tmpdir（USERPROFILE 也指到临时目录），
 * 不碰真实 ~/.dsh / yanyan-core。
 *
 * 跑法：`node test/modules.test.mjs`
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { createStore } from '../lib/core-store.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'aux-modules-test-'));
const fakeHome = join(tempRoot, 'home');
mkdirSync(fakeHome, { recursive: true });
const oldProfile = process.env.USERPROFILE;
process.env.USERPROFILE = fakeHome;

try {
  const settingsMod = await import('../lib/settings.js');
  const { apply } = await import('../index.js');
  const { createAuxClock } = await import('../lib/aux-clock.js');

  const coreDir = join(tempRoot, 'core');
  const settingsFile = join(fakeHome, '.dsh', 'aux-settings.json');
  const stateFile = join(fakeHome, '.dsh', 'aux-state.json');
  const clockFile = join(tempRoot, 'clock.md');

  const baseSettings = () =>
    settingsMod.normalizeSettings({ coreDir, clockFile, injectPerTurn: true }, settingsMod.DEFAULT_SETTINGS);
  const writeSettingsFile = (patch = {}) => {
    settingsMod.writeSettings(
      settingsFile,
      settingsMod.normalizeSettings({ ...patch, coreDir, clockFile }, settingsMod.DEFAULT_SETTINGS),
    );
  };

  // 种三条核心条目：A 每轮、B 开场、C 每 2 轮。
  const seed = createStore(coreDir);
  seed.createEntry({ zone: 'A', title: '每轮一条', body: 'A 正文' }, { by: 'owner', reason: 'seed' });
  seed.createEntry({ zone: 'B', title: '固定一条', body: 'B 正文' }, { by: 'owner', reason: 'seed' });
  seed.createEntry(
    { zone: 'C', title: '每两轮', body: 'C 正文', remind: { everyX: 2 } },
    { by: 'owner', reason: 'seed' },
  );

  /** v3 拆包：假扩展包登记六个工具（核心不再内置它们；id 照旧，方便验证 skill-tools 是独立开关）。 */
  const FAKE_EXT_TOOL_IDS = ['market_quote', 'contact_sheet', 'meme_lookup', 'comfy_il', 'comfy_anima', 'comfy_moss'];
  function registerFakeExtensionTools(h) {
    const yanyan = h.services.yanyanCore;
    assert.ok(yanyan && typeof yanyan.registerTool === 'function', '应 provide yanyanCore 服务');
    for (const id of FAKE_EXT_TOOL_IDS) {
      const dispose = yanyan.registerTool({
        id,
        title: { zh: `${id} 中文`, en: `${id} en` },
        params: { zh: `${id} 参数`, en: `${id} params` },
        intro: { zh: '假扩展工具', en: 'fake extension tool' },
        docPath: `docs/${id}.md`,
        readDoc: () => `doc ${id}`,
        build: () => ({ name: id, description: `${id} desc`, parameters: {}, execute: async () => ({ ok: true }) }),
      });
      h.disposers.push(dispose);
    }
  }

  /** 假宿主：记录路由 / pre-step handlers / disposers / tools。 */
  function makeHarness() {
    const h = { route: null, handlers: [], disposers: [], tools: new Map(), services: {} };
    h.webServer = {
      register(options) {
        h.route = options;
        return () => {
          h.route = null;
        };
      },
    };
    h.toolsService = {
      register(tool) {
        h.tools.set(tool.name, tool);
        return () => h.tools.delete(tool.name);
      },
    };
    const ctx = {
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') h.disposers.push(dispose);
        return dispose;
      },
      on(event, handler, options) {
        h.handlers.push({ event, handler, options: options || {} });
        return () => {};
      },
      get(name) {
        if (name === 'webServer') return h.webServer;
        if (name === 'tools') return h.toolsService;
        return undefined;
      },
      provide(name, value) {
        h.services[name] = value;
        return () => { delete h.services[name]; };
      },
      tokenMeter: { contextPressure: () => ({ pressureTokens: 10, contextWindow: 1000 }) }, // 1%
    };
    apply(ctx, {});
    registerFakeExtensionTools(h);
    h.dispose = () => {
      for (const dispose of [...h.disposers].reverse()) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
      h.disposers.length = 0;
      h.handlers.length = 0;
    };
    return h;
  }

  /** 发一个假 HTTP 请求到 /api/aux prefix handler。 */
  function request(h, method, url, body, headers) {
    assert.ok(h.route, '路由应已挂上');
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
      Promise.resolve(h.route.handler(req, res)).catch(reject);
    });
  }
  const get = (h, path) => request(h, 'GET', path);
  const post = (h, path, body) => request(h, 'POST', path, body);

  /** 照 cordis 的 prepend 顺序：后注册的 prepend 在最前。 */
  async function runPreStep(h, payload) {
    const prepended = h.handlers
      .filter((x) => x.event === 'agent/pre-step' && x.options.prepend)
      .slice()
      .reverse();
    const normal = h.handlers.filter((x) => x.event === 'agent/pre-step' && !x.options.prepend);
    const list = [...prepended, ...normal];
    const full = { signal: new AbortController().signal, ...payload };
    let index = 0;
    const next = async () => {
      if (index >= list.length) return { kind: 'enter', messages: [] };
      const current = list[index];
      index += 1;
      return current.handler(full, next);
    };
    return next();
  }

  function makeAgent(id) {
    const session = {
      header: { id },
      events: [],
      get seq() {
        return this.events.length;
      },
      async readEvents(from, to) {
        const end = to === undefined ? this.events.length : to;
        return this.events.slice(from, end);
      },
    };
    return { id, session };
  }

  const auxMessages = (d) => d.messages.filter((m) => m.source?.kind === 'aux');
  const coreZones = (d) =>
    d.messages
      .filter((m) => m.source?.kind === 'core')
      .map((m) => m.source.sections[0].name);

  /** 改 state 文件（改某字段）或删掉。 */
  function editState(fn) {
    if (!existsSync(stateFile)) return;
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    fn(state);
    writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  }

  let h = null;

  await test('M1. 旧设置（无 modules）缺省全开；设置 API 可读写 modules；旧设置页不传 modules 不会被冲掉', async () => {
    // 旧格式的 raw 设置文件：没有 modules 字段
    mkdirSync(join(fakeHome, '.dsh'), { recursive: true });
    writeFileSync(
      settingsFile,
      `${JSON.stringify({ coreDir, clockFile, injectPerTurn: true }, null, 2)}\n`,
      'utf8',
    );
    h = makeHarness();

    const first = await get(h, '/api/aux/settings');
    assert.equal(first.status, 200);
    assert.equal(first.body.ok, true);
    assert.equal(first.body.effective.modules['aux-reminders'], true, '旧设置缺省全开');
    for (const id of settingsMod.MODULE_IDS) {
      assert.equal(first.body.effective.modules[id], id !== 'core-recall' && id !== 'idle-heartbeat', `${id} 缺省应为默认值（core-recall / idle-heartbeat 默认关）`);
    }

    // 通过现有设置 API 关掉一个模块
    const off = await post(h, '/api/aux/settings', { modules: { 'aux-reminders': false } });
    assert.equal(off.status, 200);
    assert.equal(off.body.ok, true);
    assert.equal(off.body.settings.modules['aux-reminders'], false);
    assert.equal(off.body.settings.modules['core-wiring'], true, '没提的模块保持开');
    const rawFile = JSON.parse(readFileSync(settingsFile, 'utf8'));
    assert.equal(rawFile.modules['aux-reminders'], false, 'modules 已落盘');
    const reread = await get(h, '/api/aux/settings');
    assert.equal(reread.body.effective.modules['aux-reminders'], false);
    assert.equal(reread.body.settings.modules['aux-reminders'], false);

    // 旧设置页保存时只 POST 它认识的字段（不带 modules）→ 开关应保留
    const legacySave = await post(h, '/api/aux/settings', { injectPerTurn: true, clockIntervalHours: 6 });
    assert.equal(legacySave.status, 200);
    assert.equal(legacySave.body.settings.modules['aux-reminders'], false, '旧设置页保存不应冲掉 modules');

    // 再通过 API 打开
    const on = await post(h, '/api/aux/settings', { modules: { 'aux-reminders': true } });
    assert.equal(on.body.ok, true);
    assert.equal(on.body.settings.modules['aux-reminders'], true);
  });

  await test('M2. aux-reminders 关 → aux 注入（读数）没有，core A/B 还在；打开恢复', async () => {
    writeSettingsFile();
    if (existsSync(stateFile)) rmSync(stateFile, { force: true });
    h.dispose();
    h = makeHarness();

    const baseline = await runPreStep(h, { agent: makeAgent('sess-rem-on'), turn: 1, step: 1 });
    assert.ok(auxMessages(baseline).length >= 1, '开着：至少一条水位读数 aux 注入（skill 提醒已退役）');
    assert.ok(coreZones(baseline).includes('core-A'));
    assert.ok(coreZones(baseline).includes('core-B'));

    const offRes = await post(h, '/api/aux/settings', { modules: { 'aux-reminders': false } });
    assert.equal(offRes.body.ok, true);
    const off = await runPreStep(h, { agent: makeAgent('sess-rem-off'), turn: 1, step: 1 });
    assert.equal(auxMessages(off).length, 0, '关掉后一条 aux 注入都没有');
    assert.equal(coreZones(off).filter((n) => n === 'core-A').length, 1, 'core A 照注');
    assert.equal(coreZones(off).filter((n) => n === 'core-B').length, 1, 'core B 照注');
    assert.ok(
      !off.messages.some((m) => JSON.stringify(m).includes('上下文水位')),
      '读数文本不应出现',
    );

    const backRes = await post(h, '/api/aux/settings', { modules: { 'aux-reminders': true } });
    assert.equal(backRes.body.ok, true);
    const back = await runPreStep(h, { agent: makeAgent('sess-rem-back'), turn: 1, step: 1 });
    assert.ok(auxMessages(back).length >= 1, '打开后 aux 注入恢复');
    assert.ok(coreZones(back).includes('core-A'));
  });

  await test('M3. core-wiring 关 → 核心 A/B 不注，aux 照常；打开恢复', async () => {
    const offRes = await post(h, '/api/aux/settings', { modules: { 'core-wiring': false } });
    assert.equal(offRes.body.ok, true);
    const off = await runPreStep(h, { agent: makeAgent('sess-wiring-off'), turn: 1, step: 1 });
    assert.equal(coreZones(off).length, 0, '关掉后没有任何 core 注入（此时 doctor 尚未跑过）');
    assert.ok(auxMessages(off).length >= 1, 'aux 读数/提醒照常');

    const backRes = await post(h, '/api/aux/settings', { modules: { 'core-wiring': true } });
    assert.equal(backRes.body.ok, true);
    const back = await runPreStep(h, { agent: makeAgent('sess-wiring-back'), turn: 1, step: 1 });
    assert.ok(coreZones(back).includes('core-A'), '打开后 core A 恢复');
    assert.ok(coreZones(back).includes('core-B'), '打开后 core B 恢复');
  });

  await test('M4. doctor 关 → 不注入核心检查、路由 disabled；core-wiring 关时 doctor 仍单独发；打开恢复', async () => {
    // 造一个未解决问题：孤儿记录 A99（没有对应条目）
    mkdirSync(join(coreDir, 'records'), { recursive: true });
    writeFileSync(
      join(coreDir, 'records', 'A99.jsonl'),
      '{"at":"2026-01-01T00:00:00.000Z","by":"owner","reason":"测试孤儿","changes":[]}\n',
      'utf8',
    );
    editState((s) => {
      s.lastCoreDoctorReminderDay = null;
    });

    const run = await get(h, '/api/aux/core/doctor');
    assert.equal(run.status, 200);
    assert.equal(run.body.ok, true);
    assert.equal(run.body.doctor.ok, false, '孤儿记录应让 doctor 报问题');
    assert.ok(run.body.doctor.problems.some((p) => p.code === 'record_orphan'));

    // 全开：doctor 提醒 + core A/B + aux
    editState((s) => {
      s.lastCoreDoctorReminderDay = null;
    });
    h.dispose();
    h = makeHarness(); // 重启拿到新的 lastCoreDoctorReminderDay=null、lastDoctorResult=null
    const run2 = await get(h, '/api/aux/core/doctor');
    assert.equal(run2.body.doctor.ok, false);
    const on = await runPreStep(h, { agent: makeAgent('sess-doctor-on'), turn: 1, step: 1 });
    assert.ok(coreZones(on).includes('core-doctor'), '开着：应有一条核心检查提醒');
    assert.ok(coreZones(on).includes('core-A'));
    assert.ok(coreZones(on).includes('core-B'));
    assert.ok(auxMessages(on).length >= 1);

    // 关掉 doctor：不提醒、不写日期；路由 disabled；core 注入照常
    const offRes = await post(h, '/api/aux/settings', { modules: { doctor: false } });
    assert.equal(offRes.body.ok, true);
    editState((s) => {
      s.lastCoreDoctorReminderDay = null;
    });
    const off = await runPreStep(h, { agent: makeAgent('sess-doctor-off'), turn: 1, step: 1 });
    assert.equal(coreZones(off).filter((n) => n === 'core-doctor').length, 0, '关掉后不注入核心检查');
    assert.ok(coreZones(off).includes('core-A'), 'core A 照常');
    assert.ok(coreZones(off).includes('core-B'), 'core B 照常');
    assert.ok(auxMessages(off).length >= 1, 'aux 照常');
    const stateAfter = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(stateAfter.lastCoreDoctorReminderDay, null, '关掉后不推进 doctor 提醒日期');

    const disabledRoute = await get(h, '/api/aux/core/doctor');
    assert.equal(disabledRoute.status, 200);
    assert.equal(disabledRoute.body.ok, false);
    assert.equal(disabledRoute.body.disabled, true);

    // doctor 开 + core-wiring 关：doctor 独立发，core A/B 不发
    const swap = await post(h, '/api/aux/settings', { modules: { doctor: true, 'core-wiring': false } });
    assert.equal(swap.body.ok, true);
    editState((s) => {
      s.lastCoreDoctorReminderDay = null;
    });
    // 重启一次让内存里的 lastCoreDoctorReminderDay / lastDoctorResult 也回到干净状态，
    // 再通过 doctor 路由生成一次新的检查结果（模拟「有问题的检查结果 + 今天还没提醒过」）。
    h.dispose();
    h = makeHarness();
    const run3 = await get(h, '/api/aux/core/doctor');
    assert.equal(run3.body.ok, true);
    assert.equal(run3.body.doctor.ok, false, '重启后仍能跑出未解决问题');
    const onlyDoctor = await runPreStep(h, { agent: makeAgent('sess-doctor-only'), turn: 1, step: 1 });
    assert.ok(coreZones(onlyDoctor).includes('core-doctor'), 'core-wiring 关时 doctor 仍单独注入');
    assert.ok(!coreZones(onlyDoctor).includes('core-A'), 'core-wiring 关时 A 不注');
    assert.ok(!coreZones(onlyDoctor).includes('core-B'), 'core-wiring 关时 B 不注');
    assert.ok(auxMessages(onlyDoctor).length >= 1, 'aux 照常');

    const restore = await post(h, '/api/aux/settings', { modules: { doctor: true, 'core-wiring': true } });
    assert.equal(restore.body.ok, true);
  });

  await test('M5. aux-clock 关 → 不写时钟行；打开后补写（含上下文百分比）', async () => {
    const unitClockFile = join(tempRoot, 'unit-clock.md');
    const settingsObj = {
      clockFile: unitClockFile,
      timeZone: 'Asia/Shanghai',
      modules: { ...settingsMod.DEFAULT_SETTINGS.modules },
    };
    const clock = createAuxClock({ getSettings: () => settingsObj, initialHours: 1 });
    const disposers = [];
    clock.start({
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') disposers.push(d);
        return d;
      },
    });
    const linesOf = () => readFileSync(unitClockFile, 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(linesOf().length, 1, '启动先补一行');
    clock.setLastPercent(42);

    settingsObj.modules['aux-clock'] = false;
    clock.tick();
    assert.equal(linesOf().length, 1, '关掉后 tick 不写行');

    settingsObj.modules['aux-clock'] = true;
    clock.tick();
    const lines = linesOf();
    assert.equal(lines.length, 2, '打开后恢复写行');
    assert.ok(lines[1].endsWith(' 上下文 42%'), `带水位：${lines[1]}`);
    for (const d of disposers) d();
  });

  await test('M6. aux-state 关 → 不写状态文件、注入照常；打开恢复写 coreB', async () => {
    const offRes = await post(h, '/api/aux/settings', { modules: { 'aux-state': false } });
    assert.equal(offRes.body.ok, true);
    if (existsSync(stateFile)) rmSync(stateFile, { force: true });

    const off = await runPreStep(h, { agent: makeAgent('sess-state-off'), turn: 1, step: 1 });
    assert.equal(existsSync(stateFile), false, '关掉后不写状态文件');
    assert.ok(auxMessages(off).length >= 1, 'aux 照常');
    assert.ok(coreZones(off).includes('core-A'), 'core A 照常');
    assert.ok(coreZones(off).includes('core-B'), 'core B 照常（仅内存态）');

    const onRes = await post(h, '/api/aux/settings', { modules: { 'aux-state': true } });
    assert.equal(onRes.body.ok, true);
    const on = await runPreStep(h, { agent: makeAgent('sess-state-on'), turn: 1, step: 1 });
    assert.ok(coreZones(on).includes('core-B'));
    assert.equal(existsSync(stateFile), true, '打开后状态文件恢复写入');
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.ok(state.coreB && typeof state.coreB['sess-state-on'] === 'object', 'coreB 落盘');
  });

  await test('M7. core-api 关 → 核心数据路由 disabled，设置控制面仍可读可写并重开；打开恢复', async () => {
    const offRes = await post(h, '/api/aux/settings', { modules: { 'core-api': false } });
    assert.equal(offRes.body.ok, true);
    assert.equal(offRes.body.settings.modules['core-api'], false);

    const entriesOff = await get(h, '/api/aux/core/entries');
    assert.equal(entriesOff.status, 200);
    assert.equal(entriesOff.body.ok, false);
    assert.equal(entriesOff.body.disabled, true);
    assert.match(entriesOff.body.error, /core-api/);
    const statsOff = await get(h, '/api/aux/core/stats');
    assert.equal(statsOff.body.disabled, true);

    // 设置控制面仍可用
    const list = await get(h, '/api/aux/settings');
    assert.equal(list.body.ok, true);
    assert.equal(list.body.effective.modules['core-api'], false);
    const onRes = await post(h, '/api/aux/settings', { modules: { 'core-api': true } });
    assert.equal(onRes.body.ok, true);

    const entriesOn = await get(h, '/api/aux/core/entries');
    assert.equal(entriesOn.status, 200);
    assert.equal(entriesOn.body.ok, true);
    assert.ok(Array.isArray(entriesOn.body.entries));
  });

  await test('M8. skill-admin 关 → 技能路由 disabled、不改技能文件；core 路由照常；打开恢复', async () => {
    // 种一个技能，确认关掉时 toggle 不动它
    const skillDir = join(fakeHome, '.dsh', 'skills', 'demo-mod');
    mkdirSync(skillDir, { recursive: true });
    const skillFile = join(skillDir, 'SKILL.md');
    const skillText = '---\nname: demo-mod\ndescription: demo description\n---\n\n# Demo\n';
    writeFileSync(skillFile, skillText, 'utf8');

    const listedOn = await get(h, '/api/aux/skills');
    assert.equal(listedOn.status, 200);
    assert.equal(listedOn.body.ok, true);

    const offRes = await post(h, '/api/aux/settings', { modules: { 'skill-admin': false } });
    assert.equal(offRes.body.ok, true);

    const listedOff = await get(h, '/api/aux/skills');
    assert.equal(listedOff.status, 200);
    assert.equal(listedOff.body.ok, false);
    assert.equal(listedOff.body.disabled, true);
    assert.match(listedOff.body.error, /skill-admin/);

    const toggleOff = await post(h, '/api/aux/skills/toggle', { name: 'demo-mod' });
    assert.equal(toggleOff.body.ok, false);
    assert.equal(toggleOff.body.disabled, true);
    assert.equal(readFileSync(skillFile, 'utf8'), skillText, '关掉时技能文件一个字节都不动');

    // 别的模块照常
    const entries = await get(h, '/api/aux/core/entries');
    assert.equal(entries.status, 200);
    assert.equal(entries.body.ok, true);

    const onRes = await post(h, '/api/aux/settings', { modules: { 'skill-admin': true } });
    assert.equal(onRes.body.ok, true);
    const listedBack = await get(h, '/api/aux/skills');
    assert.equal(listedBack.body.ok, true);
    const toggleOn = await post(h, '/api/aux/skills/toggle', { name: 'demo-mod' });
    assert.equal(toggleOn.status, 200);
    assert.equal(toggleOn.body.ok, true, JSON.stringify(toggleOn.body));
    assert.equal(toggleOn.body.enabled, false, '打开后技能开关功能恢复');
  });

  await test('M9. core-tools 关 → 启动不挂载；打开借 pre-step 补挂；再关 execute 报模块关闭且不写数据；打开恢复', async () => {
    const before = h.tools.size;
    assert.equal(before, 14, '此时八个 core_* 工具 + skill-tools 的六个工具已挂');

    // 以 core-tools=false 重新 apply：启动不挂载
    writeSettingsFile({ modules: { 'core-tools': false } });
    h.dispose();
    h = makeHarness();
    // v3 拆包：扩展工具在扩展登记之后、首次 pre-step 的 sync 才挂上（step=2 不走核心注入）
    await runPreStep(h, { agent: makeAgent('sess-tools-pretest'), turn: 1, step: 2 });
    assert.equal(h.tools.size, 6, '关着时 core 工具不挂；skill-tools 默认开着，挂六个扩展工具');
    assert.equal(h.tools.has('market_quote'), true, 'skill-tools 是独立开关，不受 core-tools 影响');
    assert.equal(h.tools.has('contact_sheet'), true);
    assert.equal(h.tools.has('meme_lookup'), true);
    for (const name of ['comfy_il', 'comfy_anima', 'comfy_moss']) {
      assert.equal(h.tools.has(name), true, `${name} 也不受 core-tools 影响`);
    }
    for (const name of ['core_search', 'core_read', 'core_write', 'core_delete', 'core_restore', 'core_handover', 'core_diary', 'core_person']) {
      assert.equal(h.tools.has(name), false, `${name} 不应注册`);
    }

    // 打开：下一次 pre-step 的懒挂载补挂上
    const onRes = await post(h, '/api/aux/settings', { modules: { 'core-tools': true } });
    assert.equal(onRes.body.ok, true);
    const decision = await runPreStep(h, { agent: makeAgent('sess-tools-on'), turn: 1, step: 1 });
    assert.ok(auxMessages(decision).length >= 1, 'aux 照常');
    assert.equal(h.tools.size, 14, '打开后八个 core_* 工具已挂（skill-tools 六个本来就在）');
    assert.deepEqual([...h.tools.keys()].sort(), [
      'comfy_anima',
      'comfy_il',
      'comfy_moss',
      'contact_sheet',
      'core_delete',
      'core_diary',
      'core_handover',
      'core_person',
      'core_read',
      'core_restore',
      'core_search',
      'core_write',
      'market_quote',
      'meme_lookup',
    ]);

    // 再关：已挂的工具 execute 报模块关闭，不写数据
    const offRes = await post(h, '/api/aux/settings', { modules: { 'core-tools': false } });
    assert.equal(offRes.body.ok, true);
    const countBefore = [...seed.listEntries()].length;
    let writeErr = null;
    try {
      await h.tools.get('core_write').execute({ zone: 'A', title: '禁用时不该写', body: 'x', reason: '禁用测试' });
    } catch (err) {
      writeErr = err;
    }
    assert.ok(writeErr, '关掉后 execute 应抛错');
    assert.match(String(writeErr?.message ?? writeErr), /模块已关闭/);
    assert.equal([...seed.listEntries()].length, countBefore, '关掉时不应写入条目');

    // 打开：工具恢复
    const backRes = await post(h, '/api/aux/settings', { modules: { 'core-tools': true } });
    assert.equal(backRes.body.ok, true);
    const found = await h.tools.get('core_search').execute({ query: '每轮一条' });
    assert.equal(found.ok, true);
    assert.ok(found.results.length >= 1, '打开后工具能正常搜索');
  });

  await test('M10. 模块全关：apply / pre-step / 路由都不抛错，不注入；设置接口仍可读', async () => {
    const allOff = Object.fromEntries(settingsMod.MODULE_IDS.map((id) => [id, false]));
    writeSettingsFile({ modules: allOff });
    h.dispose();
    h = makeHarness();
    assert.equal(h.tools.size, 0, '工具不挂');
    assert.equal(h.handlers.length, 4, '四个 pre-step handler 仍在（2026-12-22 加联想最外层；内部按开关早退）');
    const decision = await runPreStep(h, { agent: makeAgent('sess-all-off'), turn: 1, step: 1 });
    assert.equal(decision.kind, 'enter');
    assert.equal(decision.messages.length, 0, '全关一条都不注入');
    const settingsRes = await get(h, '/api/aux/settings');
    assert.equal(settingsRes.status, 200);
    assert.equal(settingsRes.body.ok, true);
    assert.equal(settingsRes.body.effective.modules.doctor, false);
    const entries = await get(h, '/api/aux/core/entries');
    assert.equal(entries.body.ok, false);
    assert.equal(entries.body.disabled, true);
  });

  h?.dispose();
} finally {
  process.env.USERPROFILE = oldProfile;
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
