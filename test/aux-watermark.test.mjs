/**
 * M16 · readWatermark 回归（纯函数，普通 node）。
 *
 * 2026-12-20 真会话压缩后：tokenMeter.contextPressure() 只给最近一次 provider 采样 pressureTokens
 * （清前 69%），压缩置换要等下一枪才反映；同轮 aux / core 的读数与判带因此读到旧值，清前若在带内
 * 会立刻再挂提醒 → 写每日 → 下一轮又清。修法：读 tokenMeter 的 contextPressure 投影里的
 * projectedTokens（采样 + 那次采样以来 surface 的带符号增减，已含置换的负增量），读不到再回落旧口径。
 */
import assert from 'node:assert/strict';
import { readWatermark } from '../lib/aux-reminders.js';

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

const fakeSession = { header: { id: 'session-af794dde-23aa-44c0-aa22-802cae06b166' } };
const meter = (pressureTokens, contextWindow = 1048576) => ({
  contextPressure: () => ({ pressureTokens, contextWindow }),
});
const projections = (projectedTokens, seen) => ({
  getProjections(session, keys) {
    if (seen) seen.push({ session, keys });
    return { values: { contextPressure: { projectedTokens } } };
  },
});

await test('W1. 优先用投影 projectedTokens（已含置换），不是旧的 pressureTokens；只问 contextPressure 一个 key', () => {
  const seen = [];
  const w = readWatermark(meter(724622), fakeSession, projections(368500, seen));
  assert.deepEqual(w, { used: 368500, window: 1048576, percent: 35 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].session, fakeSession);
  assert.deepEqual(seen[0].keys, ['contextPressure']);
});

await test('W2. 清后同轮回归：pressureTokens 仍是带内的旧采样 60%，projectedTokens 已回落到 35% → 判 35%，不会误挂 60% 提醒', () => {
  const w = readWatermark(meter(600, 1000), fakeSession, projections(350));
  assert.deepEqual(w, { used: 350, window: 1000, percent: 35 });
  assert.notEqual(w.percent, 60);
});

await test('W3. projectedTokens=0 是有效值（刚清空也有基线），不能因为 0 是 falsy 就回落旧值', () => {
  const w = readWatermark(meter(650, 1000), fakeSession, projections(0));
  assert.deepEqual(w, { used: 0, window: 1000, percent: 0 });
});

await test('W4. 回落旧口径：没有 sessionProjections / 没有 getProjections / 投影抛错 / projectedTokens 缺失或不合法 → 用 pressureTokens', () => {
  const cases = [
    readWatermark(meter(600, 1000), fakeSession),
    readWatermark(meter(600, 1000), fakeSession, {}),
    readWatermark(meter(600, 1000), fakeSession, { getProjections() { throw new Error('projection boom'); } }),
    readWatermark(meter(600, 1000), fakeSession, { getProjections: () => ({ values: {} }) }),
    readWatermark(meter(600, 1000), fakeSession, projections(undefined)),
    readWatermark(meter(600, 1000), fakeSession, projections(-1)),
    readWatermark(meter(600, 1000), fakeSession, projections(Number.NaN)),
    readWatermark(meter(600, 1000), fakeSession, projections('100')),
    readWatermark(meter(600, 1000), fakeSession, projections(Infinity)),
  ];
  for (const w of cases) assert.deepEqual(w, { used: 600, window: 1000, percent: 60 });
});

await test('W5. pressureTokens 缺失但投影可用 → 仍可读；两边都没有有效 used → null', () => {
  assert.deepEqual(
    readWatermark({ contextPressure: () => ({ contextWindow: 1000 }) }, fakeSession, projections(200)),
    { used: 200, window: 1000, percent: 20 },
  );
  assert.equal(readWatermark({ contextPressure: () => ({ contextWindow: 1000 }) }, fakeSession, projections(undefined)), null);
  assert.equal(readWatermark({ contextPressure: () => ({ contextWindow: 1000 }) }, fakeSession), null);
});

await test('W6. 读不到/读坏一律 null，不抛：contextPressure 返回 null / 抛错 / window 非法 / used 非法', () => {
  assert.equal(readWatermark(null, fakeSession, projections(100)), null);
  assert.equal(readWatermark({ contextPressure: () => null }, fakeSession, projections(100)), null);
  assert.equal(readWatermark({ contextPressure: () => { throw new Error('meter boom'); } }, fakeSession, projections(100)), null);
  assert.equal(readWatermark(meter(100, 0), fakeSession, projections(100)), null);
  assert.equal(readWatermark(meter(100, -1), fakeSession, projections(100)), null);
  assert.equal(readWatermark(meter(100, Number.NaN), fakeSession, projections(100)), null);
  assert.equal(readWatermark(meter(-1, 1000), fakeSession, projections(-1)), null);
  assert.equal(readWatermark(meter('x', 1000), fakeSession, projections(undefined)), null);
});

console.log(`PASS ${passed}`);
