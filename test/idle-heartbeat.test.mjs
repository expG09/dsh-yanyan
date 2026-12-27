/**
 * idle-heartbeat（空闲心跳）测试 · 纯 node，不用真 DSH：
 *   - 模块关 / 没列会话 / 没到点 / 已列但没动静：都不叫；
 *   - 到点且安静：调一次 sessionController.prompt(queue)，内容带心跳提示；
 *   - 投出去后重新倒数；noteActivity 也重新倒数；
 *   - 运行中 / 挂着待人回答 → 跳；待回答清掉再叫；
 *   - 失败记日志、60 秒退避、之后重试；没有 sessionController 只记日志不抛；
 *   - start() 挂 setInterval 且 ctx.effect 负责清理；sessionIdOf 取值。
 *
 * 跑法：`node test/idle-heartbeat.test.mjs`
 */
import assert from 'node:assert/strict';
import { createIdleHeartbeat, IDLE_HEARTBEAT_PROMPT, sessionIdOf, IDLE_HEARTBEAT_RETRY_MS } from '../lib/idle-heartbeat.js';
import { isPeakHour, CHINA_HOLIDAYS } from '../lib/china-holidays.js';
import { normalizeSettings } from '../lib/settings.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('ok - ' + name);
}

const T0 = 1_700_000_000_000;
const MIN = 60_000;

function settingsOf(over = {}) {
  return normalizeSettings(
    {
      modules: { 'idle-heartbeat': true },
      idleHeartbeatMinutes: 10,
      idleHeartbeatSessions: ['session-a'],
      ...over,
    },
    {},
  );
}

/** 假的 sessionController：默认 running=false、pendingInput=[]、prompt 成功。 */
function fakeController({ state = { running: false, pendingInput: [] }, promptError = null, stateError = null } = {}) {
  const calls = [];
  return {
    calls,
    stateCalls: [],
    async state(req) {
      this.stateCalls.push(req);
      if (stateError) throw stateError;
      return typeof state === 'function' ? state(req) : state;
    },
    async prompt(req, signal) {
      calls.push({ req, hasSignal: Boolean(signal) });
      if (promptError) throw promptError;
      return { accepted: true };
    },
  };
}

function makeCtx(controller) {
  return { get(name) { return name === 'sessionController' ? controller : undefined; } };
}

let clock = T0;
const now = () => clock;
function resetClock() { clock = T0; }

await test('sessionIdOf：session.header.id / session.id / agent.id 都能取；没有返回 null', () => {
  assert.equal(sessionIdOf({ session: { header: { id: 'session-x' } } }), 'session-x');
  assert.equal(sessionIdOf({ session: { id: 'session-y' } }), 'session-y');
  assert.equal(sessionIdOf({ id: 'session-z' }), 'session-z');
  assert.equal(sessionIdOf({}), null);
  assert.equal(sessionIdOf(null), null);
});

await test('模块关着：到点也不叫', async () => {
  resetClock();
  const ctl = fakeController();
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => settingsOf({ modules: { 'idle-heartbeat': false } }), now });
  clock += 30 * MIN;
  await hb.tick();
  assert.equal(ctl.calls.length, 0);
});

await test('会话列表为空：谁都不叫（跟 scopeSessions 的「空 = 全部」不同）', async () => {
  resetClock();
  const ctl = fakeController();
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => settingsOf({ idleHeartbeatSessions: [] }), now });
  clock += 30 * MIN;
  await hb.tick();
  assert.equal(ctl.calls.length, 0);
});

await test('没到 10 分钟不叫；到了叫一次：prompt(queue) + 心跳提示；投完重新倒数', async () => {
  resetClock();
  const ctl = fakeController();
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => settingsOf(), now });
  clock += 9 * MIN;
  await hb.tick();
  assert.equal(ctl.calls.length, 0, '9 分钟不该叫');
  clock += MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 1, '10 分钟到点叫一次');
  const { req, hasSignal } = ctl.calls[0];
  assert.equal(req.sessionId, 'session-a');
  assert.equal(req.mode, 'queue');
  assert.equal(typeof req.requestId, 'string');
  assert.ok(req.requestId.startsWith('idle-heartbeat-'));
  assert.equal(req.content.length, 1);
  assert.equal(req.content[0].type, 'text');
  assert.equal(req.content[0].text, IDLE_HEARTBEAT_PROMPT);
  assert.ok(req.content[0].text.includes('<<NO_REPLY>>'));
  assert.ok(hasSignal, 'prompt 应带超时 signal');
  // 立刻再 tick：刚投出去 = 刚活动，不再叫
  await hb.tick();
  assert.equal(ctl.calls.length, 1, '投完后重新倒数，不重复叫');
  // 再过 9 分钟，不叫
  clock += 9 * MIN;
  await hb.tick();
  assert.equal(ctl.calls.length, 1);
  // 过了 10 分钟，再叫
  clock += MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 2, '下一轮再叫');
});

await test('2026-12-27 idleHeartbeatText：非空用自定义文案；空/纯空白回落默认；热读——改了设置下一跳就用新的，不用重建', async () => {
  resetClock();
  const ctl = fakeController();
  let current = settingsOf({ idleHeartbeatText: '  自定义这一跳的文案  ' });
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => current, now });
  clock += 10 * MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 1);
  assert.equal(ctl.calls.at(-1).req.content[0].text, '自定义这一跳的文案');
  current = settingsOf({ idleHeartbeatText: '   ' });
  clock += 10 * MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 2);
  assert.equal(ctl.calls.at(-1).req.content[0].text, IDLE_HEARTBEAT_PROMPT, '空 / 纯空白 → 内置默认');
  current = settingsOf({ idleHeartbeatText: '新的心跳文案' });
  clock += 10 * MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 3);
  assert.equal(ctl.calls.at(-1).req.content[0].text, '新的心跳文案', '不重建实例，下一跳就读到新文案');
});

await test('noteActivity 重新倒数：安静 9 分钟后有动静 → 再等 10 分钟才叫', async () => {
  resetClock();
  const ctl = fakeController();
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => settingsOf(), now });
  clock += 9 * MIN;
  hb.noteActivity('session-a');
  clock += 9 * MIN; // 距 note 9 分钟、距 start 18 分钟
  await hb.tick();
  assert.equal(ctl.calls.length, 0, 'noteActivity 后重新数 10 分钟');
  clock += MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 1);
});

await test('只叫列表里的会话；别的会话有动静也不会被叫，也不影响列表里的倒数', async () => {
  resetClock();
  const ctl = fakeController();
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => settingsOf(), now });
  clock += 10 * MIN + 1;
  hb.noteActivity('session-b');
  await hb.tick();
  assert.equal(ctl.calls.length, 1);
  assert.equal(ctl.calls[0].req.sessionId, 'session-a');
  assert.ok(ctl.calls.every((c) => c.req.sessionId !== 'session-b'), 'session-b 没列就不叫');
});

await test('多个会话各自倒数：哪个到点叫哪个', async () => {
  resetClock();
  const ctl = fakeController();
  const hb = createIdleHeartbeat({
    ctx: makeCtx(ctl),
    getSettings: () => settingsOf({ idleHeartbeatSessions: ['session-a', 'session-b'] }),
    now,
  });
  clock += 5 * MIN;
  hb.noteActivity('session-b');
  clock += 5 * MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 1);
  assert.equal(ctl.calls[0].req.sessionId, 'session-a');
  clock += 5 * MIN;
  await hb.tick();
  assert.equal(ctl.calls.length, 2);
  assert.equal(ctl.calls[1].req.sessionId, 'session-b');
});

await test('会话 running 或挂着待人回答的提问/审批时不叫；清掉之后才叫', async () => {
  resetClock();
  let state = { running: true, pendingInput: [] };
  const ctl = fakeController({ state: () => state });
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => settingsOf(), now });
  clock += 10 * MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 0, 'running 不叫');
  state = { running: false, pendingInput: ['question'] };
  await hb.tick();
  assert.equal(ctl.calls.length, 0, 'pendingInput 不叫');
  state = { running: false, pendingInput: [] };
  await hb.tick();
  assert.equal(ctl.calls.length, 1, '空闲后才叫');
});

await test('state() 抛错：记日志但仍尝试 prompt（不让读状态失败挡住心跳）', async () => {
  resetClock();
  const logs = [];
  const ctl = fakeController({ stateError: new Error('state boom') });
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), diag: (l) => logs.push(l), getSettings: () => settingsOf(), now });
  clock += 10 * MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 1);
  assert.ok(logs.some((l) => l.includes('state failed') && l.includes('state boom')));
});

await test('prompt 抛错：记日志、60 秒内退避不狂敲、之后可重试成功', async () => {
  resetClock();
  const logs = [];
  let fail = true;
  const calls = [];
  const ctl = {
    async state() { return { running: false, pendingInput: [] }; },
    async prompt(req) { calls.push(req); if (fail) throw new Error('prompt boom'); return { accepted: true }; },
  };
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), diag: (l) => logs.push(l), getSettings: () => settingsOf(), now });
  clock += 10 * MIN + 1;
  await hb.tick();
  assert.equal(calls.length, 1);
  assert.ok(logs.some((l) => l.includes('idle heartbeat failed') && l.includes('prompt boom')));
  clock += 30_000; // 30 秒后：还在退避
  await hb.tick();
  assert.equal(calls.length, 1, '退避期内不重试');
  clock += IDLE_HEARTBEAT_RETRY_MS;
  fail = false;
  await hb.tick();
  assert.equal(calls.length, 2, '退避结束后重试');
  assert.ok(logs.some((l) => l.includes('delivered')));
});

await test('没有 sessionController：只记日志，不抛，不设 lastSeen（后面拿到 controller 还能叫）', async () => {
  resetClock();
  const logs = [];
  let controller = undefined;
  const ctx = { get: () => controller };
  const hb = createIdleHeartbeat({ ctx, diag: (l) => logs.push(l), getSettings: () => settingsOf(), now });
  clock += 10 * MIN + 1;
  await hb.tick();
  assert.ok(logs.some((l) => l.includes('unavailable')));
  controller = fakeController();
  clock += MIN;
  await hb.tick();
  assert.equal(controller.calls.length, 1);
});

await test('start()：挂 setInterval，返回的清理函数清掉它（ctx.effect 内注册）', () => {
  const cleared = [];
  let disposer = null;
  const hb = createIdleHeartbeat({
    ctx: makeCtx(fakeController()),
    getSettings: () => settingsOf(),
    now,
    setIntervalFn: (fn, ms) => ({ fn, ms, unref() {} }),
    clearIntervalFn: (timer) => cleared.push(timer),
    tickMs: 1234,
  });
  const hostCtx = { effect(fn) { disposer = fn(); } };
  hb.start(hostCtx);
  assert.equal(typeof disposer, 'function');
  disposer();
  assert.equal(cleared.length, 1, 'effect 清理应 clearInterval');
  assert.equal(cleared[0].ms, 1234);
});

await test('isPeakHour：北京时间工作日 9:00–12:00、14:00–18:00（左闭右开），其余不算', () => {
  const bj = (s) => Date.parse(s + '+08:00');
  assert.equal(isPeakHour(bj('2026-12-24T08:59:59')), false);
  assert.equal(isPeakHour(bj('2026-12-24T09:00:00')), true);
  assert.equal(isPeakHour(bj('2026-12-24T11:59:59')), true);
  assert.equal(isPeakHour(bj('2026-12-24T12:00:00')), false);
  assert.equal(isPeakHour(bj('2026-12-24T13:59:59')), false);
  assert.equal(isPeakHour(bj('2026-12-24T14:00:00')), true);
  assert.equal(isPeakHour(bj('2026-12-24T17:59:59')), true);
  assert.equal(isPeakHour(bj('2026-12-24T18:00:00')), false);
  assert.equal(isPeakHour(bj('2026-12-24T23:00:00')), false);
});

await test('isPeakHour：周末、2026/2027 官方放假日全天都不算高峰；调休上班的周末仍不算', () => {
  assert.equal(isPeakHour(Date.parse('2026-12-26T10:00:00+08:00')), false, '周六');
  assert.equal(isPeakHour(Date.parse('2026-12-27T15:00:00+08:00')), false, '周日');
  assert.equal(isPeakHour(Date.parse('2026-12-25T10:00:00+08:00')), true, '普通周五');
  assert.equal(isPeakHour(Date.parse('2026-10-01T10:00:00+08:00')), false, '国庆（周四）');
  assert.equal(isPeakHour(Date.parse('2026-02-23T15:00:00+08:00')), false, '春节最后一天（周一）');
  assert.equal(isPeakHour(Date.parse('2026-02-28T10:00:00+08:00')), false, '调休上班的周六仍按周末');
  assert.equal(isPeakHour(Date.parse('2027-06-09T10:00:00+08:00')), false, '2027 端午（周三）');
  assert.equal(isPeakHour(Date.parse('2027-10-07T15:00:00+08:00')), false, '2027 国庆最后一天');
  assert.equal(CHINA_HOLIDAYS.size, 62, '2026 共 33 天 + 2027 共 29 天');
});

await test('高峰时段开关默认不勾：高峰不叫；到 12:00 算空闲就照常叫', async () => {
  clock = Date.parse('2026-12-24T09:30:00+08:00');
  const ctl = fakeController();
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => settingsOf(), now });
  clock += 10 * MIN + 1; // 09:40:01 高峰
  await hb.tick();
  assert.equal(ctl.calls.length, 0, '默认不勾 → 高峰时段不叫');
  clock = Date.parse('2026-12-24T12:00:00+08:00');
  await hb.tick();
  assert.equal(ctl.calls.length, 1, '12:00 算空闲 → 叫');
});

await test('高峰时段开关勾上：高峰也照常叫', async () => {
  clock = Date.parse('2026-12-24T09:30:00+08:00');
  const ctl = fakeController();
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => settingsOf({ idleHeartbeatPeakEnabled: true }), now });
  clock += 10 * MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 1);
});

await test('默认不勾：中国法定节假日（周四）与周末照常叫', async () => {
  clock = Date.parse('2026-10-01T09:30:00+08:00');
  const ctl = fakeController();
  const hb = createIdleHeartbeat({ ctx: makeCtx(ctl), getSettings: () => settingsOf(), now });
  clock += 10 * MIN + 1;
  await hb.tick();
  assert.equal(ctl.calls.length, 1, '国庆节照常叫');
  clock = Date.parse('2026-12-26T09:30:00+08:00');
  await hb.tick();
  assert.equal(ctl.calls.length, 2, '周六照常叫');
});

console.log('PASS ' + passed);
