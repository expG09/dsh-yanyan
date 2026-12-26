/**
 * M5 · 每日核心检查接线测试（普通 node，不用真 DSH 进程）：
 *   - mock.timers 真跑 index.js 里的定时器：15s 后首次、之后 24h 一次（doctor.log 真写盘）
 *   - 假 webServer 调 GET /api/aux/core/doctor
 *   - 假 ctx 的 agent/pre-step：有未解决问题 → 注入一条 <system-reminder> 核心检查；
 *     同一天不重复；重启后（state 文件里记着今天）不重复；状态改旧后重新 apply 又会提醒；没问题不注。
 *
 * 隔离：USERPROFILE 先指到临时目录再 import index.js，coreDir 指到临时目录；
 * 真实 ~/.dsh、真实 G:\yanyan-workspace\yanyan-core 一律不碰。
 * 跑法：node test/core-doctor-wiring.test.mjs
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import { createStore } from '../lib/core-store.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'aux-doctor-wiring-test-'));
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
  const seed = createStore(coreDir);
  seed.createEntry({ zone: 'A', title: '每轮', body: 'A 正文' }, { by: 'owner', reason: 'seed' });

  const stateFile = join(fakeHome, '.dsh', 'aux-state.json');
  const doctorLog = join(fakeHome, '.dsh', 'aux', 'doctor.log');
  const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const todayKey = () => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date());
    const get = (type) => parts.find((p) => p.type === type).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  };

  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

  /** 一个独立的假宿主（重启用）：apply 后拿到 route / pre-step handlers / disposers。 */
  function makeHarness() {
    const h = { route: null, handlers: [], disposers: [], tools: new Map() };
    const webServer = {
      register(options) {
        h.route = options;
        return () => { h.route = null; };
      },
    };
    const tools = {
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
        if (name === 'webServer') return webServer;
        if (name === 'tools') return tools;
        return undefined;
      },
      tokenMeter: { contextPressure: () => ({ pressureTokens: 100, contextWindow: 1000 }) },
    };
    apply(ctx, {});
    h.dispose = () => {
      for (const dispose of [...h.disposers].reverse()) {
        try { dispose(); } catch { /* ignore */ }
      }
      h.disposers.length = 0;
      h.handlers.length = 0;
    };
    return h;
  }

  function request(h, method, url) {
    assert.ok(h.route, '路由应已挂上');
    return new Promise((resolve, reject) => {
      const req = Readable.from([]);
      req.method = method;
      req.url = url;
      req.headers = { host: '127.0.0.1:2767' };
      let status = 0;
      const res = {
        writeHead(code) { status = code; },
        end(data) {
          let parsed = null;
          try { parsed = data === undefined || data === '' ? null : JSON.parse(String(data)); } catch { parsed = null; }
          resolve({ status, body: parsed });
        },
      };
      Promise.resolve(h.route.handler(req, res)).catch(reject);
    });
  }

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

  function makeAgent(id = 'sess-doctor-wire') {
    const session = {
      header: { id },
      events: [],
      get seq() { return this.events.length; },
      async readEvents(from, to) {
        const end = to === undefined ? this.events.length : to;
        return this.events.slice(from, end);
      },
    };
    return { id, session };
  }
  const doctorMessages = (decision) =>
    decision.messages.filter((m) => m.source?.kind === 'core' && m.source?.sections?.[0]?.name === 'core-doctor');

  let h = makeHarness();

  await test('W1. apply 后定时器待命：14999ms 还没跑，15000ms 首次跑出 doctor.log', async () => {
    assert.ok(h.route, '路由已挂');
    assert.equal(existsSync(doctorLog), false, 'apply 时不应立刻写 doctor.log');
    await mock.timers.tick(14999);
    assert.equal(existsSync(doctorLog), false, '启动后先等一小会（15s）');
    await mock.timers.tick(1);
    assert.ok(existsSync(doctorLog), '15s 后应跑第一次并写日志');
    const log = readFileSync(doctorLog, 'utf8');
    assert.match(log, /核心检查 OK/);
    assert.ok(log.includes(`dir=${coreDir}`));
    assert.ok(log.includes('entries=1'));
  });

  await test('W2. GET /api/aux/core/doctor 立刻跑一次：健康 → doctor.ok、写日志', async () => {
    const r = await request(h, 'GET', '/api/aux/core/doctor');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    const d = r.body.doctor;
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    assert.deepEqual(d.problems, []);
    assert.equal(d.logFile, doctorLog);
    assert.equal(d.logWritten, true);
    assert.equal(d.counts.entries, 1);
    const log = readFileSync(doctorLog, 'utf8');
    assert.ok((log.match(/核心检查 OK/g) || []).length >= 2, '定时一次 + 手动一次');
  });

  await test('W3. 每 24h 自动再跑：孤儿记录指针被写进 doctor.log', async () => {
    writeFileSync(
      join(coreDir, 'records', 'A99.jsonl'),
      '{"at":"2026-01-01T00:00:00.000Z","by":"owner","reason":"测试孤儿","changes":[]}\n',
      'utf8',
    );
    const before = readFileSync(doctorLog, 'utf8');
    await mock.timers.tick(24 * 60 * 60 * 1000);
    const after = readFileSync(doctorLog, 'utf8');
    assert.notEqual(after, before, '24h 那一拍应再跑一次');
    assert.match(after, /核心检查 发现 1 个问题/);
    assert.ok(after.includes('record_orphan'));
    assert.ok(after.includes('records/A99.jsonl'));
  });

  await test('W4. pre-step step=1：有未解决问题 → 注入一条 <system-reminder> 核心检查（一天一次，同轮不重复）', async () => {
    const agent = makeAgent();
    const d1 = await runPreStep(h, { agent, turn: 1, step: 1 });
    assert.equal(d1.kind, 'enter');
    const docs = doctorMessages(d1);
    assert.equal(docs.length, 1, '应有一条核心检查提醒');
    const m = docs[0];
    assert.equal(m.role, 'user');
    assert.equal(typeof m.id, 'string');
    assert.ok(m.id.length > 0);
    assert.equal(m.source.form, 'snapshot');
    assert.ok(m.source.kind === 'core', 'source.kind=core（与其他核心注入一致）');
    assert.ok(Array.isArray(m.source.sections) && m.source.sections.length === 1);
    const text = m.content[0].text;
    assert.ok(text.startsWith('<system-reminder>\n核心检查：'), '应包在 system-reminder 里并带「核心检查」');
    assert.ok(text.endsWith('\n</system-reminder>'));
    assert.ok(text.includes('A99'), '提醒里带简短问题摘要');
    assert.ok(text.includes(doctorLog), '指向 doctor.log');
    assert.equal(m.source.sections[0].text, text);
    assert.ok(d1.messages.some((x) => x.source?.kind === 'core' && x.source?.sections?.[0]?.name === 'core-A'), '正常核心注照发');
    assert.equal(readState().lastCoreDoctorReminderDay, todayKey(), '注入后落 state（today）');

    const d2 = await runPreStep(h, { agent, turn: 2, step: 1 });
    assert.equal(doctorMessages(d2).length, 0, '同一天不重复提醒');
    const d3 = await runPreStep(h, { agent, turn: 2, step: 2 });
    assert.equal(doctorMessages(d3).length, 0, '非 step=1 不提醒');
  });

  await test('W5. 重启（重新 apply）：state 记着今天 → 不重复；state 日期改旧 → 提醒一次并更新回今天', async () => {
    h.dispose();
    assert.equal(h.route, null, '旧实例路由已撤');
    h = makeHarness();
    await mock.timers.tick(15000); // 重启后等定时器跑第一次检查（lastDoctorResult 才有值）
    const d1 = await runPreStep(h, { agent: makeAgent(), turn: 1, step: 1 });
    assert.equal(doctorMessages(d1).length, 0, '重启后当天仍不重复（状态持久化）');

    // 模拟「到了另一天」：把 state 里的日期改成旧日期，再重启一次。
    const state = readState();
    state.lastCoreDoctorReminderDay = '2000-01-01';
    writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    h.dispose();
    h = makeHarness();
    await mock.timers.tick(15000);
    const d2 = await runPreStep(h, { agent: makeAgent(), turn: 1, step: 1 });
    assert.equal(doctorMessages(d2).length, 1, '新的一天应再提醒一次');
    assert.equal(readState().lastCoreDoctorReminderDay, todayKey());
    const d3 = await runPreStep(h, { agent: makeAgent(), turn: 2, step: 1 });
    assert.equal(doctorMessages(d3).length, 0, '更新回今天后不再重复');
  });

  await test('W6. 问题清掉后（doctor OK）：只写日志，不再提醒；重启也不提醒', async () => {
    rmSync(join(coreDir, 'records', 'A99.jsonl'));
    const r = await request(h, 'GET', '/api/aux/core/doctor');
    assert.equal(r.body.doctor.ok, true, JSON.stringify(r.body.doctor.problems));
    const d1 = await runPreStep(h, { agent: makeAgent('sess-after-fix'), turn: 9, step: 1 });
    assert.equal(doctorMessages(d1).length, 0);

    const state = readState();
    state.lastCoreDoctorReminderDay = '1999-12-31';
    writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    h.dispose();
    h = makeHarness();
    await mock.timers.tick(15000);
    const d2 = await runPreStep(h, { agent: makeAgent('sess-after-fix'), turn: 1, step: 1 });
    assert.equal(doctorMessages(d2).length, 0, '没有未解决问题就不注入提醒（哪怕换了一天）');
  });

  await test('W7. 收尾：dispose 清掉定时器（不再写日志）、路由注销', async () => {
    const before = readFileSync(doctorLog, 'utf8');
    h.dispose();
    assert.equal(h.route, null);
    await mock.timers.tick(3 * 24 * 60 * 60 * 1000);
    assert.equal(readFileSync(doctorLog, 'utf8'), before, 'dispose 后定时器不再触发');
  });
} finally {
  try { mock.timers.reset(); } catch { /* ignore */ }
  process.env.USERPROFILE = oldProfile;
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
