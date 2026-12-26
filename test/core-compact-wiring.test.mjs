/**
 * M10 · 压缩接入层测试（普通 node，不用真 DSH 进程；全部数据在 os.tmpdir() 临时目录，
 * USERPROFILE 指到临时 home，不碰真实 ~/.dsh / yanyan-core；不装包、不做 git）。
 *
 * 覆盖：
 *   A 纯逻辑：inspectCompactPlan（范围/锁/配对/node0/token heuristic）、buildStubBatch 形状、
 *     假 Session 上的原子 append / 失败不留痕；
 *   B 备份：gz 解压回 JSONL + meta、原子落盘无 tmp 残留、同范围复用 / 不同范围拒绝覆盖、失败路径；
 *   C core-store：每日条目 backup 字段加/改（只重写命中行，坏行保留）；
 *   D core_handover 判据回调：只 daily_add / todo_complete 成功才回调、要 session id、回调异常不炸工具；
 *   E 提醒（owner 定稿）：旧三档与「交接还没写」彻底停用；只剩 M9 收尾带——归 aux-reminders 模块管，
 *     不看 compactMode（off/dry/live 都带内每轮提醒）、也不看 core-compact（关了仍提醒）；SKILL_REMINDERS 不动；
 *   F 接线（真 apply + 假 ctx）：开场 B 注 → 带内提醒 → daily_add → 下一轮备份+四事件 replace
 *     → B 同轮重注（带待办+最近完成）→ daily.backup；增量游标；dry 不 apply；失败不 reset 可重试；
 *     锁/探测/readEvents 失败只记日志不抛穿；core-compact 模块关 = 旧三档回来且不清。
 *
 * 跑法：`node test/core-compact-wiring.test.mjs`，最后一行 `PASS <用例数>`。
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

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

const tempRoot = mkdtempSync(join(tmpdir(), 'aux-compact-m10-test-'));
const fakeHome = join(tempRoot, 'home');
mkdirSync(fakeHome, { recursive: true });
const oldProfile = process.env.USERPROFILE;
process.env.USERPROFILE = fakeHome;

try {
  const settingsMod = await import('../lib/settings.js');
  const { apply } = await import('../index.js');
  const { createStore, updateDailyBackup, initStore, addDailyItem } = await import('../lib/core-store.js');
  const { buildCoreTools } = await import('../lib/core-tools.js');
  const { planAuxReminders } = await import('../lib/aux-reminders.js');
  const { renderHandoverDigest, planCoreInjection } = await import('../lib/core-inject.js');
  const { latestDayDaily } = await import('../lib/core-wiring.js');
  const applyMod = await import('../lib/core-compact-apply.js');
  const backupMod = await import('../lib/core-compact-backup.js');
  const { localDayInfo } = await import('../lib/aux-clock.js');
  const { planCompactBand } = await import('../lib/core-compact-plan.js');
  const { createCompactState } = await import('../lib/core-compact-state.js');
  const { createCoreCompact } = await import('../lib/core-compact.js');

  /* ───────────────────────── 假 Session（按 M7 协议校验） ───────────────────────── */

  const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);

  function sysEvent(seq) {
    return {
      seq,
      time: 1000 + seq,
      type: 'system/message',
      data: { turn: 0, step: 0, message: { id: 'sys-head', role: 'system', content: [{ type: 'text', text: 'SYS' }] } },
      surfaceOp: 'append',
    };
  }
  function userEvent(seq, text = 'user') {
    return {
      seq,
      time: 1000 + seq,
      type: 'user/message',
      data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
      surfaceOp: 'append',
    };
  }
  function assistantToolCallEvent(seq, calls = 1) {
    return {
      seq,
      time: 1000 + seq,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          id: `a${seq}`,
          role: 'assistant',
          content: Array.from({ length: calls }, (_, i) => ({
            type: 'tool-call',
            id: `call-${i}`,
            name: 'some_tool',
            arguments: '{}',
          })),
        },
        stream: [],
      },
      surfaceOp: 'append',
    };
  }
  function toolResultEvent(seq) {
    return {
      seq,
      time: 1000 + seq,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { id: `tr${seq}`, role: 'tool', toolCallId: 'call-0', content: [{ type: 'text', text: 'ok' }] },
      },
      surfaceOp: 'append',
    };
  }
  function initialEvents() {
    // surface: [0 sys, 1 user, 2 assistant(tool-call), 3 tool/result, 4 user] — 两端配对平衡。
    return [sysEvent(0), userEvent(1, '早期用户消息'), assistantToolCallEvent(2, 1), toolResultEvent(3), userEvent(4, '后续用户消息')];
  }

  /**
   * 假 Session：events 为全量日志；surface.nodes 是当前 surface 顺序。
   * append 先校验全部候选再一次性提交（失败不留半截）；replace 会保护 node0、检查 sourceEventSeqs 覆盖。
   */
  function createFakeSession(id, events = initialEvents(), hooks = {}) {
    const log = [...events];
    const nodes = log.filter((e) => SURFACE_TYPES.has(e.type) && e.surfaceOp === 'append').map((e) => e.seq);
    const surface = { nodes, replaceGeneration: 0 };

    function append(inputs) {
      if (hooks.failAppendNext) {
        hooks.failAppendNext = false;
        throw new Error('simulated append failure');
      }
      if (!Array.isArray(inputs)) throw new Error('inputs must be an array');
      const nodesCopy = [...surface.nodes];
      let gen = surface.replaceGeneration;
      const created = [];
      let seq = log.length;
      for (const input of inputs) {
        if (!Array.isArray(input) || input.length < 2) throw new Error('bad SessionEventInput');
        const [type, data, opts] = input;
        const event = { seq, time: 1000 + seq, type, data: JSON.parse(JSON.stringify(data)) };
        if (SURFACE_TYPES.has(type)) {
          if (opts === undefined || opts.surfaceOp === undefined) throw new Error(`${type} requires surfaceOp`);
          event.surfaceOp = JSON.parse(JSON.stringify(opts.surfaceOp));
          if (opts.sourceEventSeqs !== undefined) {
            const sources = opts.sourceEventSeqs;
            if (!Array.isArray(sources) || sources.length === 0) throw new Error('bad sourceEventSeqs');
            if (new Set(sources).size !== sources.length) throw new Error('duplicate sourceEventSeqs');
            for (const s of sources) {
              if (!Number.isInteger(s) || s < 0 || s >= seq) throw new Error(`sourceEventSeqs must be earlier: ${s} >= ${seq}`);
            }
            event.sourceEventSeqs = [...sources];
          }
          if (event.surfaceOp === 'append') {
            nodesCopy.push(seq);
          } else if (event.surfaceOp?.op === 'replace') {
            const { startSeq, endSeq } = event.surfaceOp;
            const si = nodesCopy.indexOf(startSeq);
            const ei = nodesCopy.indexOf(endSeq);
            if (si === -1 || ei === -1 || si > ei) throw new Error('replace range not on surface');
            if (si === 0 && log[nodesCopy[0]]?.type === 'system/message') {
              throw new Error('surface replace: node 0 holds the system prompt');
            }
            const shadowed = nodesCopy.slice(si, ei + 1);
            const missing = shadowed.filter((s) => !(event.sourceEventSeqs ?? []).includes(s));
            if (missing.length > 0) throw new Error(`sourceEventSeqs missing ${missing.join(',')}`);
            nodesCopy.splice(si, ei - si + 1, seq);
            gen += 1;
          } else {
            throw new Error('bad surfaceOp');
          }
        } else if (opts !== undefined) {
          throw new Error(`${type} is not surface-eligible`);
        }
        created.push(event);
        seq += 1;
      }
      // 全部校验通过 → 原子提交
      log.push(...created);
      surface.nodes = nodesCopy;
      surface.replaceGeneration = gen;
      if (created.some((e) => e.type === 'compaction/summary')) hooks.onReplace?.();
      return created;
    }

    const session = {
      id,
      header: { id },
      events: log,
      surface,
      get seq() {
        return log.length;
      },
      async readEvents(from = 0, to) {
        if (hooks.failReadNext) {
          hooks.failReadNext = false;
          throw new Error('simulated readEvents failure');
        }
        return log.slice(from, to === undefined ? log.length : to);
      },
      eventAt(seq) {
        return log[seq];
      },
      append,
    };
    return { session, hooks };
  }

  const textOf = (message) => message?.content?.[0]?.text ?? '';
  const auxText = (decision) =>
    decision.messages
      .filter((m) => m.source?.kind === 'aux')
      .map(textOf)
      .join('\n');
  const extraTexts = (decision) =>
    decision.messages
      .filter((m) => m.source?.kind === 'aux' && textOf(m).startsWith('额外提醒：'))
      .map(textOf);
  const coreZones = (decision) =>
    decision.messages
      .filter((m) => m.source?.kind === 'core')
      .map((m) => m.source.sections[0].name);
  const coreMessageOf = (decision, zone) =>
    decision.messages.find((m) => m.source?.kind === 'core' && m.source?.sections?.[0]?.name === zone);

  /* ───────────────────────── A. 纯逻辑：inspect / build / append ───────────────────────── */

  function meterFor(weights) {
    return {
      measure(session) {
        const nodes = session.surface.nodes.map((seq, i) => ({ seq, tokens: 900 + i, heuristicTokens: weights[seq] ?? 100 }));
        return { nodes };
      },
    };
  }

  await test('A1. inspectCompactPlan：替换位置 1..末尾；shadowedSeqs/range 按位置；shadowedTokenCount 取 heuristic 合计（不是 route tokens）', () => {
    const { session } = createFakeSession('unit-a1');
    const weights = { 0: 1, 1: 11, 2: 22, 3: 33, 4: 44 };
    const r = applyMod.inspectCompactPlan({ session, events: session.events, tokenMeter: meterFor(weights), turn: 7 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.plan.seq, 5);
    assert.equal(r.plan.firstIdx, 1);
    assert.equal(r.plan.endIdx, 4);
    assert.deepEqual(r.plan.shadowedSeqs, [1, 2, 3, 4]);
    assert.deepEqual(r.plan.shadowedRange, { start: 1, end: 4 });
    assert.equal(r.plan.shadowedTokenCount, 110, '11+22+33+44（heuristic），不是 900+ 的 route tokens');
    assert.equal(r.plan.node0Seq, 0);
    assert.equal(r.plan.turn, 7);
  });

  await test('A2. buildStubBatch：四事件顺序/seq 预测/相邻性/sourceEventSeqs 覆盖/payload 形状（无 rawOutput/llmStreamCall）', () => {
    const { session } = createFakeSession('unit-a2');
    const r = applyMod.inspectCompactPlan({ session, events: session.events, tokenMeter: meterFor({}), turn: 9 });
    const batch = applyMod.buildStubBatch(r.plan, { compactionId: 'cid-fixed', messageId: 'mid-fixed' });
    assert.equal(batch.startSeq, 5);
    assert.equal(batch.summarySeq, 6);
    assert.equal(batch.replaceSeq, 7);
    assert.equal(batch.endSeq, 8);
    assert.deepEqual(batch.inputs.map((x) => x[0]), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']);
    const [start, summary, replace, end] = batch.inputs;
    assert.deepEqual(start[1], { compactionId: 'cid-fixed', turn: 9 });
    assert.equal(start.length, 2, 'compaction/start 不能带 opts');
    assert.deepEqual(end[1], { compactionId: 'cid-fixed', turn: 9 });
    assert.equal(summary.length, 2, 'compaction/summary 不能带 opts（shadow-price 必须紧邻 replace）');
    assert.deepEqual(summary[1].summary, [{ type: 'text', text: applyMod.COMPACT_STUB_TEXT }]);
    assert.equal(summary[1].provider, 'aux');
    assert.equal(summary[1].model, 'stub');
    assert.equal(summary[1].compactionId, 'cid-fixed');
    assert.deepEqual(summary[1].shadowedRange, { start: 1, end: 4 });
    assert.deepEqual(summary[1].shadowedSeqs, [1, 2, 3, 4]);
    assert.equal(summary[1].shadowedTokenCount, 400);
    assert.equal('rawOutput' in summary[1], false);
    assert.equal('llmStreamCall' in summary[1], false);
    assert.deepEqual(replace[1], {
      id: 'mid-fixed',
      role: 'user',
      content: [{ type: 'text', text: applyMod.COMPACT_STUB_TEXT }],
      source: { kind: 'compact-checkpoint', compactionId: 'cid-fixed' },
    });
    assert.deepEqual(replace[2], {
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 4 },
      sourceEventSeqs: [5, 6, 1, 2, 3, 4],
    });
    assert.equal(new Set(replace[2].sourceEventSeqs).size, replace[2].sourceEventSeqs.length, '不重复');
    for (const s of replace[2].sourceEventSeqs) assert.ok(s < batch.replaceSeq, '全部早于替换事件');
  });

  await test('A3. 锁：未闭合 compaction/start → skip；有 end / 更晚的 end-seed → ok；只有旧 start 不算', () => {
    const { session } = createFakeSession('unit-a3');
    const meter = meterFor({});
    const withEvents = (extra) => [...session.events, ...extra];
    const start = { seq: 5, type: 'compaction/start', data: { compactionId: 'x', turn: 3 } };
    assert.equal(applyMod.checkCompactionLock(withEvents([start])).locked, true);
    assert.deepEqual(applyMod.checkCompactionLock(withEvents([start])).reason, 'compaction-lock-busy');
    let r = applyMod.inspectCompactPlan({ session, events: withEvents([start]), tokenMeter: meter, turn: 4 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'compaction-lock-busy');
    // end 之后 → 不锁
    assert.equal(applyMod.checkCompactionLock(withEvents([start, { seq: 6, type: 'compaction/end', data: {} }])).locked, false);
    r = applyMod.inspectCompactPlan({ session, events: withEvents([start, { seq: 6, type: 'compaction/end', data: {} }]), tokenMeter: meter, turn: 4 });
    assert.equal(r.ok, true);
    // 更晚的 end-seed → 旧 start 属于上一生命周期，不锁
    r = applyMod.inspectCompactPlan({ session, events: withEvents([start, { seq: 6, type: 'session/end-seed', data: {} }]), tokenMeter: meter, turn: 4 });
    assert.equal(r.ok, true);
    // 旧 start + 较早的 end-seed + 新的 start → 后一个 start 没被 close → 锁
    assert.equal(
      applyMod.checkCompactionLock(withEvents([
        start,
        { seq: 6, type: 'session/end-seed', data: {} },
        { seq: 7, type: 'compaction/start', data: {} },
      ])).locked,
      true,
    );
  });

  await test('A4. 工具配对：末尾有未配平 tool-call → skip；tool/result 先出现（负余额）→ skip；配平后 ok', () => {
    const meter = meterFor({});
    // 未配平：assistant(tool-call) 是末尾节点
    const unbalanced = [sysEvent(0), userEvent(1), assistantToolCallEvent(2, 1)];
    const s1 = createFakeSession('unit-a4-unbalanced', unbalanced).session;
    let r = applyMod.inspectCompactPlan({ session: s1, events: s1.events, tokenMeter: meter, turn: 3 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'tool-pairing-after-end');
    // 负余额：tool/result 出现在 tool-call 之前
    const negative = [sysEvent(0), userEvent(1), toolResultEvent(2), userEvent(3)];
    const s2 = createFakeSession('unit-a4-negative', negative).session;
    r = applyMod.inspectCompactPlan({ session: s2, events: s2.events, tokenMeter: meter, turn: 3 });
    assert.equal(r.ok, false);
    assert.match(r.reason, /^tool-pairing-negative:2$/);
    // 配平（A1 形状）
    const s3 = createFakeSession('unit-a4-ok').session;
    r = applyMod.inspectCompactPlan({ session: s3, events: s3.events, tokenMeter: meter, turn: 3 });
    assert.equal(r.ok, true);
    // 两个连续 tool-call 一个 result → 仍不平衡
    const half = [sysEvent(0), assistantToolCallEvent(1, 2), toolResultEvent(2)];
    const s4 = createFakeSession('unit-a4-half', half).session;
    r = applyMod.inspectCompactPlan({ session: s4, events: s4.events, tokenMeter: meter, turn: 3 });
    assert.equal(r.reason, 'tool-pairing-after-end');
  });

  await test('A5. node0 / 空 surface / meter 不对齐 / 探测：node0 非 system、只有 node0、meter 缺节点、append/measure 缺失都安全跳过', () => {
    const meter = meterFor({});
    // node0 不是 system/message
    const userHead = [userEvent(0, '不是 system'), userEvent(1, 'x')];
    const s1 = createFakeSession('unit-a5-userhead', userHead).session;
    let r = applyMod.inspectCompactPlan({ session: s1, events: s1.events, tokenMeter: meter, turn: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'node0-not-system');
    // 只有 node0
    const only0 = createFakeSession('unit-a5-only0', [sysEvent(0)]).session;
    r = applyMod.inspectCompactPlan({ session: only0, events: only0.events, tokenMeter: meter, turn: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'nothing-to-clean');
    // meter 节点数量不一致 / seq 顺序不一致
    const s3 = createFakeSession('unit-a5-meter').session;
    const shortMeter = { measure: () => ({ nodes: s3.surface.nodes.slice(0, 2).map((seq) => ({ seq, heuristicTokens: 1 })) }) };
    r = applyMod.inspectCompactPlan({ session: s3, events: s3.events, tokenMeter: shortMeter, turn: 1 });
    assert.equal(r.reason, 'meter-nodes-mismatch');
    const swappedMeter = {
      measure: () => ({ nodes: s3.surface.nodes.slice().reverse().map((seq) => ({ seq, heuristicTokens: 1 })) }),
    };
    r = applyMod.inspectCompactPlan({ session: s3, events: s3.events, tokenMeter: swappedMeter, turn: 1 });
    assert.equal(r.reason, 'meter-nodes-mismatch');
    // 探测失败清单
    assert.equal(applyMod.probeCompactCapability({ session: {}, tokenMeter: {} }).ok, false);
    assert.deepEqual(applyMod.probeCompactCapability({ session: s3, tokenMeter: meter }).ok, true);
    const p = applyMod.probeCompactCapability({ session: { append() {}, readEvents() {}, seq: 0, surface: { nodes: [] } }, tokenMeter: meter });
    assert.equal(p.ok, false);
    assert.ok(p.problems.includes('session.surface.replaceGeneration'));
    // 只有 node0 的可探测 session：inspect 照样 nothing-to-clean
    assert.equal(applyMod.applyCompactStub({ session: only0, events: only0.events, tokenMeter: meter, turn: 1 }).reason, 'nothing-to-clean');
  });

  await test('A6. 假 Session 上的 applyCompactStub：一次 append 四事件、surface 变 [node0, 新 stub seq]；append 抛错时日志/surface 原封不动', () => {
    const { session } = createFakeSession('unit-a6');
    const meter = meterFor({ 0: 1, 1: 11, 2: 22, 3: 33, 4: 44 });
    const before = JSON.stringify(session.events);
    const res = applyMod.applyCompactStub({ session, events: session.events, tokenMeter: meter, turn: 12, compactionId: 'c-1', messageId: 'm-1' });
    assert.equal(res.ok, true);
    assert.equal(session.events.length, 9);
    assert.deepEqual(session.events.slice(5).map((e) => e.seq), [5, 6, 7, 8]);
    assert.deepEqual(session.events.slice(5).map((e) => e.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']);
    assert.deepEqual(session.surface.nodes, [0, 7]);
    assert.equal(session.surface.replaceGeneration, 1);
    assert.equal(session.events[5].data.turn, 12);
    assert.equal(session.events[8].data.turn, 12);
    assert.equal(session.events[7].data.id, 'm-1');
    assert.equal(session.events[7].data.content[0].text, applyMod.COMPACT_STUB_TEXT);
    assert.equal(session.events[7].data.source.compactionId, 'c-1');
    assert.equal(session.events[6].data.shadowedTokenCount, 110);
    // 第二轮：现在 surface 是 [0,7]（user/message，无工具配对问题），再清一次 shadowed 只剩 [7]
    const res2 = applyMod.applyCompactStub({ session, events: session.events, tokenMeter: meter, turn: 13 });
    assert.equal(res2.ok, true);
    assert.deepEqual(session.surface.nodes, [0, 11]);
    assert.deepEqual(session.events[10].data.shadowedSeqs, [7]);
    assert.equal(session.events[10].data.shadowedTokenCount, 100);
    // append 失败：什么都不变
    const s2 = createFakeSession('unit-a6-fail').session;
    const snapEvents = JSON.stringify(s2.events);
    const snapNodes = [...s2.surface.nodes];
    s2.append = () => {
      throw new Error('boom');
    };
    assert.throws(() => applyMod.applyCompactStub({ session: s2, events: s2.events, tokenMeter: meter, turn: 1 }), /boom/);
    assert.equal(JSON.stringify(s2.events), snapEvents);
    assert.deepEqual(s2.surface.nodes, snapNodes);
    assert.ok(before.length > 0);
  });

  /* ───────────────────────── B. 备份 ───────────────────────── */

  await test('B1. writeBackup：backupId=<handoverId>__<sessionId 前 8 位>；meta 记全 sessionId；gzip 解压回 JSONL 与原事件逐项一致；bytes=文件大小；无 tmp 残留', () => {
    const dir = join(tempRoot, 'bk-b1');
    const { session } = createFakeSession('unit-b1');
    const events = session.events.slice(0, 5);
    const r = backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-12', sessionId: 'unit-b1-full-id', fromSeq: 0, toSeq: 5, events, now: 1790000000000 });
    assert.equal(r.reused, false);
    const bid = backupMod.backupIdFor('2026-12-19-12', 'unit-b1-full-id');
    assert.equal(bid, '2026-12-19-12__unit-b1-', 'sessionId 前 8 位；meta 记全 sessionId');
    assert.equal(r.meta.backupId, bid);
    assert.equal(r.meta.sessionId, 'unit-b1-full-id');
    assert.equal(r.meta.fromSeq, 0);
    assert.equal(r.meta.toSeq, 5);
    assert.equal(r.meta.handoverId, '2026-12-19-12');
    assert.equal(r.meta.createdAt, new Date(1790000000000).toISOString());
    assert.equal(r.meta.events, 5);
    assert.equal(r.meta.bytes, statSync(r.paths.gz).size);
    const plain = gunzipSync(readFileSync(r.paths.gz)).toString('utf8');
    const lines = plain.split('\n').filter((l) => l !== '');
    assert.equal(lines.length, 5);
    lines.forEach((line, i) => assert.deepEqual(JSON.parse(line), events[i]));
    assert.deepEqual(JSON.parse(readFileSync(r.paths.meta, 'utf8')), r.meta);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), [], '不留 tmp');
    assert.equal(r.paths.gz, join(dir, `${bid}.jsonl.gz`));
    assert.equal(r.paths.meta, join(dir, `${bid}.meta.json`));
  });

  await test('B2. 备份不撞车：同 handoverId 不同会话各有各的文件；同会话同范围 reused:true；同会话不同范围拒绝覆盖；前 8 位相同仍视为同一 backupId', () => {
    const dir = join(tempRoot, 'bk-b2');
    const { session } = createFakeSession('unit-b2');
    const events = session.events.slice(0, 5);
    const r1 = backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-13', sessionId: 'unit-b2-full-session', fromSeq: 0, toSeq: 5, events });
    const bid1 = backupMod.backupIdFor('2026-12-19-13', 'unit-b2-full-session');
    assert.equal(bid1, '2026-12-19-13__unit-b2-');
    // M16：DSH 真实 id 带 session- 前缀，剥掉前缀再取前 8 位（不能都变成 session-）。
    assert.equal(
      backupMod.backupIdFor('2026-12-19-13', 'session-af794dde-23aa-44c0-aa22-802cae06b166'),
      '2026-12-19-13__af794dde',
    );
    assert.equal(
      backupMod.backupIdFor('2026-12-19-13', 'session-7e1b2c3d-0000-4000-8000-000000000000'),
      '2026-12-19-13__7e1b2c3d',
    );
    assert.equal(backupMod.backupIdFor('2026-12-19-13', 'session-'), '2026-12-19-13__session-', '空余量兜底');
    assert.equal(r1.meta.backupId, bid1);
    assert.equal(r1.meta.sessionId, 'unit-b2-full-session');
    assert.equal(r1.paths.gz, join(dir, `${bid1}.jsonl.gz`));
    // 另一个会话同一个 handoverId：文件名带自己的前 8 位，各自落盘、互不覆盖
    const r2 = backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-13', sessionId: 'other-session-xyz', fromSeq: 0, toSeq: 5, events });
    assert.equal(r2.meta.backupId, '2026-12-19-13__other-se');
    assert.equal(r2.meta.sessionId, 'other-session-xyz');
    assert.notEqual(r2.paths.gz, r1.paths.gz);
    assert.ok(existsSync(r1.paths.gz) && existsSync(r2.paths.gz), '两个会话的备份都在');
    const gzBefore = readFileSync(r1.paths.gz);
    const metaBefore = readFileSync(r1.paths.meta, 'utf8');
    // 同会话同范围 → 复用，不重写
    const same = backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-13', sessionId: 'unit-b2-full-session', fromSeq: 0, toSeq: 5, events });
    assert.equal(same.reused, true);
    assert.equal(same.meta.backupId, bid1);
    assert.deepEqual(readFileSync(r1.paths.gz), gzBefore);
    assert.equal(readFileSync(r1.paths.meta, 'utf8'), metaBefore);
    // 同会话不同范围 → 拒绝且旧文件不动
    for (const args of [
      { sessionId: 'unit-b2-full-session', fromSeq: 0, toSeq: 4, events: events.slice(0, 4) },
      { sessionId: 'unit-b2-full-session', fromSeq: 5, toSeq: 9, events: [{ seq: 5 }, { seq: 6 }, { seq: 7 }, { seq: 8 }] },
    ]) {
      assert.throws(
        () => backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-13', ...args }),
        /拒绝覆盖/,
      );
    }
    // 前 8 位相同的另一个 sessionId 仍是同一个 backupId（按「前 8 位」口径）→ 与旧的不同会话冲突，拒绝覆盖
    assert.throws(
      () => backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-13', sessionId: 'unit-b2-other-tail', fromSeq: 0, toSeq: 5, events: events.slice(0, 1) }),
      /事件数不符/,
      '先校验事件完整性（这里只给 1 条）',
    );
    assert.throws(
      () => backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-13', sessionId: 'unit-b2-other-tail', fromSeq: 0, toSeq: 5, events }),
      /拒绝覆盖/,
    );
    assert.deepEqual(readFileSync(r1.paths.gz), gzBefore);
    assert.equal(readFileSync(r1.paths.meta, 'utf8'), metaBefore);
  });

  await test('B3. 备份失败路径：事件不连续/空范围/目录不可写 → 抛错，不产生最终文件也不留 tmp', () => {
    const dir = join(tempRoot, 'bk-b3');
    const { session } = createFakeSession('unit-b3');
    const events = session.events.slice(0, 5);
    // 事件数不够 / seq 不连续 / 空范围
    assert.throws(() => backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-14', sessionId: 's', fromSeq: 0, toSeq: 5, events: events.slice(0, 4) }), /事件数不符/);
    assert.throws(() => backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-14', sessionId: 's', fromSeq: 0, toSeq: 5, events: [events[0], events[2], events[3], events[4], events[1]] }), /seq 不连续/);
    assert.throws(() => backupMod.writeBackup({ backupDir: dir, handoverId: '2026-12-19-14', sessionId: 's', fromSeq: 3, toSeq: 3, events: [] }), /备份范围为空/);
    assert.throws(() => backupMod.writeBackup({ backupDir: dir, handoverId: '../evil', sessionId: 's', fromSeq: 0, toSeq: 1, events: events.slice(0, 1) }), /handoverId 非法/);
    assert.equal(existsSync(dir), false, '校验失败前不应建目录/落盘');
    // 目录位置被一个文件占住 → mkdir 失败
    const blocked = join(tempRoot, 'bk-b3-blocked');
    writeFileSync(blocked, 'not a dir', 'utf8');
    assert.throws(() => backupMod.writeBackup({ backupDir: blocked, handoverId: '2026-12-19-14', sessionId: 's', fromSeq: 0, toSeq: 5, events }));
    assert.equal(readFileSync(blocked, 'utf8'), 'not a dir');
    // 走 createCompactBackup.backupSession：readEvents 抛错 → 直接抛、无文件
    const failingSession = { async readEvents() { throw new Error('read boom'); } };
    const backup = backupMod.createCompactBackup({ diag() {} });
    const failedId = backupMod.backupIdFor('2026-12-19-15', 's');
    return assert.rejects(
      () => backup.backupSession({ session: failingSession, sessionId: 's', fromSeq: 0, toSeq: 5, handoverId: '2026-12-19-15', backupDir: dir }),
      /read boom/,
    ).then(() => {
      assert.equal(existsSync(backupMod.backupPaths(dir, failedId).gz), false);
      assert.equal(existsSync(backupMod.backupPaths(dir, failedId).meta), false);
    });
  });

  /* ───────────────────────── C. core-store backup 字段 ───────────────────────── */

  await test('C1. core-store：每日条目加/改 backup（updateDailyBackup / addDailyItem 可选 backup）；只重写命中行，坏行/别的条目保留；失败不改盘', () => {
    const root = join(tempRoot, 'store-c1');
    const store = createStore(root);
    const d1 = store.addDailyItem('2026-12-19', { text: '第一条' });
    assert.deepEqual(Object.keys(d1).sort(), ['at', 'id', 'n', 'text'], '不带 backup 时形状不变');
    const d2 = store.addDailyItem('2026-12-19', { text: '第二条', moment: '那一刻' });
    assert.equal(d2.id, '2026-12-19-02');
    const d3 = store.addDailyItem('2026-12-19', { text: '第三条带备份', backup: 'bk-3' });
    assert.equal(d3.backup, 'bk-3');
    assert.equal(d3.id, '2026-12-19-03');
    assert.throws(() => store.addDailyItem('2026-12-19', { text: 'x', backup: 123 }), /backup 必须是字符串/);
    // 坏行保留：手动塞一行坏 JSON
    const file = join(root, 'handover', 'daily', '2026-12-19.jsonl');
    writeFileSync(file, `${readFileSync(file, 'utf8')}{ broken line\n`, 'utf8');
    const updated = store.updateDailyBackup('2026-12-19-01', 'bk-1');
    assert.equal(updated.backup, 'bk-1');
    assert.equal(updated.text, '第一条');
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(lines.length, 4, '三条好 + 一行坏');
    assert.ok(lines.some((l) => l === '{ broken line'), '坏行原样保留');
    const after1 = lines.map((l, i) => (i === 3 ? null : JSON.parse(l)));
    assert.equal(after1[0].backup, 'bk-1');
    assert.equal('backup' in after1[1], false);
    assert.equal(after1[2].backup, 'bk-3');
    // 再改同一条（改值）
    const changed = store.updateDailyBackup('2026-12-19-01', 'bk-1b');
    assert.equal(changed.backup, 'bk-1b');
    const reread = store.listDaily('2026-12-19');
    assert.equal(reread.length, 3);
    assert.equal(reread[0].backup, 'bk-1b');
    assert.equal(reread[1].backup, undefined);
    // 失败：不存在 / 坏 id / 坏 backup
    const before = readFileSync(file, 'utf8');
    assert.throws(() => store.updateDailyBackup('2026-12-19-99', 'bk'), /每日不存在/);
    assert.throws(() => store.updateDailyBackup('bad-id', 'bk'), /无效每日编号/);
    assert.throws(() => store.updateDailyBackup('2026-02-30-01', 'bk'), /无效日期/);
    assert.throws(() => store.updateDailyBackup('2026-12-19-01', '  '), /backup 不能为空/);
    assert.equal(readFileSync(file, 'utf8'), before, '失败不改盘');
    // 顶层导出同一函数
    const modRoot = join(tempRoot, 'store-c1-mod');
    initStore(modRoot);
    const top = addDailyItem('2026-12-20', { text: '顶层 API' });
    assert.equal(top.backup, undefined);
    assert.equal(updateDailyBackup(top.id, 'bk-top').backup, 'bk-top');
    assert.equal(createStore(modRoot).listDaily('2026-12-20')[0].backup, 'bk-top');
  });

  /* ───────────────────────── D. core_handover 回调 ───────────────────────── */

  await test('D1. core_handover 回调：只 daily_add / todo_complete 成功才回调（带 exec.agent.session.id + dailyId=item.id）；其余动作/失败/无 id 不回调；回调抛错不炸工具', async () => {
    const store = createStore(join(tempRoot, 'tools-d1'));
    const calls = [];
    const tools = buildCoreTools({
      getStore: () => store,
      onHandoverWrite: (info) => calls.push({ sessionId: info.sessionId, action: info.action, dailyId: info.dailyId, id: info.result?.item?.id, at: info.at }),
    });
    const handover = tools.find((t) => t.name === 'core_handover');
    const exec = { agent: { session: { id: 'sess-tool', header: { id: 'sess-tool' } } } };
    // todo_add / todo_remove 不算
    const t1 = await handover.execute({ action: 'todo_add', text: '待做A' }, exec);
    assert.equal(t1.ok, true);
    assert.equal(calls.length, 0, 'todo_add 不触发');
    const t2 = await handover.execute({ action: 'todo_remove', id: t1.item.id }, exec);
    assert.equal(t2.ok, true);
    assert.equal(calls.length, 0, 'todo_remove 不触发');
    // todo_complete（产出每日）算
    const t3 = await handover.execute({ action: 'todo_add', text: '待做B' }, exec);
    assert.equal(calls.length, 0);
    const done = await handover.execute({ action: 'todo_complete', id: t3.item.id, date: '2026-12-19' }, exec);
    assert.equal(done.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dailyId, done.item.id, '回调带 dailyId=返回的 item.id');
    assert.deepEqual({ ...calls[0], at: undefined }, { sessionId: 'sess-tool', action: 'todo_complete', dailyId: done.item.id, id: done.item.id, at: undefined });
    assert.equal(typeof calls[0].at, 'string');
    // daily_add 算
    const d = await handover.execute({ action: 'daily_add', text: '做完一件', date: '2026-12-19' }, exec);
    assert.equal(d.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].action, 'daily_add');
    assert.equal(calls[1].id, d.item.id);
    assert.equal(calls[1].dailyId, d.item.id);
    // 失败不算
    await assert.rejects(() => handover.execute({ action: 'daily_add', text: '   ' }, exec), /不能为空/);
    await assert.rejects(() => handover.execute({ action: 'todo_complete', id: 'T99' }, exec), /待做不存在/);
    assert.equal(calls.length, 2, '失败不回调');
    // 没有 exec / session id：不回调
    await handover.execute({ action: 'daily_add', text: '没 exec', date: '2026-12-19' });
    await handover.execute({ action: 'daily_add', text: '没 session id', date: '2026-12-19' }, {});
    await handover.execute({ action: 'daily_add', text: 'session 没 id', date: '2026-12-19' }, { agent: { session: { header: {} } } });
    assert.equal(calls.length, 2, '拿不到 sessionId 不回调');
    // 回调抛错不影响工具结果
    const tools2 = buildCoreTools({ getStore: () => store, onHandoverWrite: () => { throw new Error('cb boom'); } });
    const h2 = tools2.find((t) => t.name === 'core_handover');
    const still = await h2.execute({ action: 'daily_add', text: '回调炸了也要成功', date: '2026-12-19' }, exec);
    assert.equal(still.ok, true);
    assert.ok(store.listDaily('2026-12-19').some((x) => x.text === '回调炸了也要成功'));
  });

  /* ───────────────────────── E. 提醒判定（纯函数） ───────────────────────── */

  const remSettings = (patch) => settingsMod.normalizeSettings({ injectPerTurn: false, ...patch }, settingsMod.DEFAULT_SETTINGS);
  const wm = (percent) => ({ percent, used: percent * 10, window: 1000 });

  const OLD_TEXTS = ['该收尾了——交接写进交接区', '快到折叠线了', '快满了，该换新会话了', '交接还没写'];
  const hasOld = (all) => OLD_TEXTS.some((t) => all.includes(t));

  await test('E1. 旧三档 + 「交接还没写」彻底停用；mode=off 也注入 M9 收尾带（core-compact 开，不看 mode）', () => {
    const settings = remSettings({ compactMode: 'off', compactStartPercent: 40 });
    for (const p of [40, 41]) {
      const r = planAuxReminders({ settings, watermark: wm(p), step: 1, seen: new Set(), handoverHint: '交接区：X', needsHandoverWork: true });
      assert.ok(r.texts.join('\n').includes('该收尾了——手头的事写完'), `mode=off p=${p} 也应有 M9 收尾带`);
      assert.equal(r.compactBand, 40);
    }
    for (const p of [50, 51]) {
      const r = planAuxReminders({ settings, watermark: wm(p), step: 1, seen: new Set(), handoverHint: '交接区：X', needsHandoverWork: true });
      const all = r.texts.join('\n');
      assert.ok(all.includes('该收尾了——手头的事写完'), `mode=off p=${p} 收尾带 50`);
      assert.equal(r.compactBand, 50);
      assert.equal(hasOld(all), false, `p=${p} 不应有任何旧文案：${all}`);
    }
    for (const p of [75, 76, 92, 99]) {
      const r = planAuxReminders({ settings, watermark: wm(p), step: 1, seen: new Set(), handoverHint: '交接区：X', needsHandoverWork: true });
      const all = r.texts.join('\n');
      assert.ok(!all.includes('手头的事写完'), `p=${p} 不在带`);
      assert.equal(hasOld(all), false, `p=${p} 旧三档/旧催都停用：${all}`);
      assert.equal(r.compactBand, null);
    }
    for (const p of [90, 91]) {
      const r = planAuxReminders({ settings, watermark: wm(p), step: 1, seen: new Set(), handoverHint: '交接区：X', needsHandoverWork: true });
      const all = r.texts.join('\n');
      assert.ok(all.includes('该收尾了——手头的事写完'), `mode=off p=${p} 收尾带 90`);
      assert.equal(r.compactBand, 90);
      assert.equal(hasOld(all), false);
    }
    // needsHandoverWork:true 也不再催（65 不在带）
    const nag = planAuxReminders({ settings, watermark: wm(65), step: 1, seen: new Set(), needsHandoverWork: true, handoverHint: '交接区：X' });
    assert.ok(!nag.texts.join('\n').includes('交接还没写'));
    assert.equal(nag.compactBand, null);
    // startPercent=0 关闭收尾带 → 没有任何提醒，也不回旧三档
    const s0 = remSettings({ compactMode: 'off', compactStartPercent: 0 });
    const r0 = planAuxReminders({ settings: s0, watermark: wm(50), step: 1, seen: new Set(), handoverHint: '交接区：X', needsHandoverWork: true });
    assert.ok(!r0.texts.join('\n').includes('手头的事写完'));
    assert.equal(hasOld(r0.texts.join('\n')), false);
    assert.equal(r0.compactBand, null);
  });

  await test('E2. 收尾带归 aux-reminders 管：不看 compactMode（off/dry/live 同一套带，带内每轮）也不看 core-compact（关了仍提醒）；SKILL_REMINDERS（开场/30%）已退役、不回旧三档', () => {
    const modes = ['off', 'dry', 'live'];
    for (const mode of modes) {
      const settings = remSettings({ compactMode: mode, compactStartPercent: 40 });
      for (const [p, bandStart] of [[40, 40], [41, 40], [50, 50], [51, 50], [70, 70], [90, 90], [100, 100], [101, 100]]) {
        const r = planAuxReminders({ settings, watermark: wm(p), step: 1, seen: new Set(), handoverHint: '交接区：X', needsHandoverWork: true });
        const all = r.texts.join('\n');
        assert.ok(all.includes('该收尾了——手头的事写完'), `${mode} p=${p} 应有 M9 收尾带`);
        assert.ok(all.includes('写完了再清'));
        assert.equal(r.compactBand, bandStart, `${mode} p=${p} bandStart`);
        assert.equal(hasOld(all), false, `${mode} p=${p} 旧文案不应出现：${all}`);
      }
      for (const p of [39, 42, 45, 49, 75, 76, 85, 92, 99, 102]) {
        const r = planAuxReminders({ settings, watermark: wm(p), step: 1, seen: new Set(), handoverHint: '交接区：X', needsHandoverWork: true });
        const all = r.texts.join('\n');
        assert.ok(!all.includes('手头的事写完'), `${mode} p=${p} 不在带`);
        assert.equal(hasOld(all), false, `${mode} p=${p} 旧文案不应出现：${all}`);
        assert.equal(r.compactBand, null);
      }
      // 同一带每轮都注入（无 seen 门）：同 seen 重复调用仍带 band
      const seen = new Set();
      const a1 = planAuxReminders({ settings, watermark: wm(40), step: 1, seen });
      const a2 = planAuxReminders({ settings, watermark: wm(41), step: 1, seen });
      assert.equal(a1.compactBand, 40);
      assert.equal(a2.compactBand, 40);
      assert.ok(a2.texts.join('\n').includes('该收尾了——手头的事写完'));
    }
    // M17：SKILL_REMINDERS 两条（开场 / 30%）退役——30% 时不再有任何「翻交接区 / 别端着」的旧话。
    // （交接摘要由折叠后 B 区重注给；观察记录/人物区走 core-wiring boundary 的 sessionExtras。）
    for (const mode of modes) {
      const s = remSettings({ compactMode: mode });
      for (const p of [0, 1, 30, 31, 42, 55]) {
        const a = planAuxReminders({ settings: s, watermark: wm(p), step: 1, seen: new Set() }).texts.join('\n');
        assert.ok(!a.includes('折叠过的先读一眼交接区'), `p=${p} 旧 skill30 不应再弹`);
        assert.ok(!a.includes('开场：别端着'), `p=${p} 旧 skillStart 不应再弹`);
        assert.equal(a, '', `p=${p} 带外且 injectPerTurn=false → 没有 texts：${a}`);
      }
    }
    // core-compact 模块关掉（任何 mode）→ 收尾带照旧（归 aux-reminders 管），也不回旧三档/旧催
    for (const mode of modes) {
      const sModOff = remSettings({ compactMode: mode, modules: { 'core-compact': false } });
      const r = planAuxReminders({ settings: sModOff, watermark: wm(50), step: 1, seen: new Set(), handoverHint: '交接区：X', needsHandoverWork: true });
      const all = r.texts.join('\n');
      assert.ok(all.includes('该收尾了——手头的事写完'), `core-compact 关（${mode}）收尾带照旧`);
      assert.ok(all.includes('写完了再清'));
      assert.equal(hasOld(all), false, `模块关（${mode}）不应回旧三档：${all}`);
      assert.equal(r.compactBand, 50, `core-compact 关（${mode}）仍返回 compactBand`);
    }
  });

  /* ───────────────────────── F. 接线（真 apply + 假 ctx） ───────────────────────── */

  const coreDir = join(tempRoot, 'core');
  const clockFile = join(tempRoot, 'clock.md');
  const settingsFile = join(fakeHome, '.dsh', 'aux-settings.json');
  const stateFile = join(fakeHome, '.dsh', 'aux-state.json');
  const diagLogFile = join(fakeHome, '.dsh', 'aux', 'aux-debug.log');
  const readDiag = () => (existsSync(diagLogFile) ? readFileSync(diagLogFile, 'utf8') : '');
  /** M10 反馈修订后的备份路径：backupId = <handoverId>__<sessionId 前 8 位>。 */
  const bkDir = join(coreDir, 'backup', 'sessions');
  const bkId = (handoverId, sessionId) => backupMod.backupIdFor(handoverId, sessionId);
  const bkGz = (handoverId, sessionId) => join(bkDir, `${bkId(handoverId, sessionId)}.jsonl.gz`);
  const bkMeta = (handoverId, sessionId) => join(bkDir, `${bkId(handoverId, sessionId)}.meta.json`);

  const store = createStore(coreDir);
  store.createEntry({ zone: 'A', title: '每轮一条', body: 'A 正文' }, { by: 'owner', reason: 'seed' });
  store.createEntry({ zone: 'B', title: '固定一条', body: 'B 正文' }, { by: 'owner', reason: 'seed' });
  store.addTodo('待办一件');
  store.addDailyItem('2026-12-18', { text: '更早的完成' });
  const today = localDayInfo(Date.now(), settingsMod.DEFAULT_SETTINGS.timeZone).key;
  store.addDailyItem(today, { text: '今天第一件' });
  store.addDailyItem(today, { text: '今天第二件' });

  settingsMod.writeSettings(
    settingsFile,
    settingsMod.normalizeSettings(
      { coreDir, clockFile, injectPerTurn: false, compactMode: 'off', scopeSessions: [] },
      settingsMod.DEFAULT_SETTINGS,
    ),
  );

  function makeHarness() {
    const h = { route: null, handlers: [], disposers: [], tools: new Map(), pressure: 100, weights: new Map(), projected: undefined };
    h.webServer = {
      register(options) {
        h.route = options;
        return () => {
          if (h.route === options) h.route = null;
        };
      },
    };
    h.toolsService = {
      register(tool) {
        h.tools.set(tool.name, tool);
        return () => h.tools.delete(tool.name);
      },
    };
    const meter = {
      contextPressure() {
        return { pressureTokens: h.pressure, contextWindow: 1000 };
      },
      measure(session) {
        const nodes = (session?.surface?.nodes ?? []).map((seq) => {
          const weight = h.weights.has(seq) ? h.weights.get(seq) : 100;
          return { seq, tokens: weight * 10, heuristicTokens: weight };
        });
        return { nodes };
      },
    };
    const ctx = {
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') h.disposers.push(d);
        return d;
      },
      on(event, handler, options) {
        h.handlers.push({ event, handler, options: options || {} });
        return () => {};
      },
      get(name) {
        if (name === 'webServer') return h.webServer;
        if (name === 'tools') return h.toolsService;
        if (name === 'sessionProjections') {
          // M16：模拟 DSH tokenMeter 的 contextPressure 投影（只有 h.projected 设了才给 projectedTokens）。
          return {
            getProjections() {
              return { values: { contextPressure: h.projected === undefined ? {} : { projectedTokens: h.projected } } };
            },
          };
        }
        return undefined;
      },
      tokenMeter: meter,
    };
    apply(ctx, {});
    h.dispose = () => {
      for (const d of [...h.disposers].reverse()) {
        try {
          d();
        } catch {
          /* ignore */
        }
      }
      h.disposers.length = 0;
      h.handlers.length = 0;
    };
    return h;
  }

  function request(h, method, url, body) {
    assert.ok(h.route, '路由应已挂上');
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
      const req = Readable.from(payload);
      req.method = method;
      req.url = url;
      req.headers = { host: '127.0.0.1:2767' };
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

  async function setSettings(h, patch) {
    const current = await get(h, '/api/aux/settings');
    assert.equal(current.body.ok, true);
    const next = { ...current.body.effective, ...patch };
    const saved = await post(h, '/api/aux/settings', next);
    assert.equal(saved.body.ok, true, JSON.stringify(saved.body));
    return saved.body.settings;
  }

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

  const h = makeHarness();

  function newLiveAgent(id, hooks = {}) {
    // 每次清理成功（fake session 收到 compaction/summary）后压低水位：模拟 token meter 重算 → 10%。
    const fake = createFakeSession(id, initialEvents(), { ...hooks, onReplace: () => { h.pressure = 100; } });
    return { agent: { id, session: fake.session }, session: fake.session, hooks: fake.hooks };
  }

  let turnSeq = 0;
  const nextTurn = () => (turnSeq += 1);
  const tool = (name) => h.tools.get(name);
  const execFor = (agent) => ({ agent });

  await test('F1. 接线：开场 B 注 → 带内注入 M9 提醒 → daily_add 回调 → 下一轮备份+四事件 replace → B 同轮重注（带待办+最近完成）+ daily.backup', async () => {
    // 四个 pre-step handler（2026-12-22 加联想）：注册顺序 aux → core → compact → recall，prepend 下执行顺序反过来。
    const preSteps = h.handlers.filter((x) => x.event === 'agent/pre-step');
    assert.equal(preSteps.length, 4);
    assert.deepEqual(preSteps.map((x) => x.options.prepend), [true, true, true, true]);
    const saved = await setSettings(h, { compactMode: 'live', compactBackupDir: '' });
    assert.equal(saved.compactMode, 'live');
    h.pressure = 100;
    h.weights = new Map([[1, 11], [2, 22], [3, 33], [4, 44]]);
    const { agent, session } = newLiveAgent('sess-live');

    // 第 1 轮（10%）：不在带 → 只做 A/B 开场；B 状态落盘（开场已注）
    const d1 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.deepEqual(coreZones(d1), ['core-A', 'core-B']);
    assert.ok(coreMessageOf(d1, 'core-B').content[0].text.includes('【B1】固定一条'));
    assert.ok(coreMessageOf(d1, 'core-B').content[0].text.includes('【交接区 · 开场摘要】'), '开场 B 带交接摘要');
    assert.equal(session.events.length, 5, '第 1 轮没有清理');
    const stateAfter1 = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(stateAfter1.coreB['sess-live'].baselineSeq, null);

    // 第 2 轮（40%，带 40..41）：compact handler 先跑但状态没写过 → 不清；aux 注 M9 文案并 noteReminder
    h.pressure = 400;
    const d2 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    const aux2 = auxText(d2);
    assert.ok(aux2.includes('上下文 40%：该收尾了——手头的事写完'), `aux 应含 M9 收尾带：${aux2}`);
    assert.ok(!aux2.includes('该收尾了——交接写进交接区'), '旧交接档停用');
    assert.ok(!aux2.includes('快到折叠线了'), '旧折叠档停用');
    assert.equal(session.events.length, 5);
    assert.deepEqual(coreZones(d2), ['core-A'], 'B 这一轮不重注');

    // 模型调 core_handover daily_add（成功）→ 只有产每日条目的写才 noteHandoverWrite
    const added = await tool('core_handover').execute(
      { action: 'daily_add', text: '清理前的最后一件', date: today, moment: '清理那一刻' },
      execFor(agent),
    );
    assert.equal(added.ok, true);
    const handoverId = added.item.id;
    assert.equal(handoverId, `${today}-03`);

    // 第 3 轮（40%）：shouldClean → live → 备份 → replace；之后 next() 用清后水位 10% 做 aux/core → B 重注
    const d3 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 9, '批量追加 4 个事件');
    const appended = session.events.slice(5);
    assert.deepEqual(appended.map((e) => e.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']);
    assert.deepEqual(appended.map((e) => e.seq), [5, 6, 7, 8]);
    assert.equal(appended[0].data.turn, turnSeq);
    assert.equal(appended[2].data.content[0].text, applyMod.COMPACT_STUB_TEXT);
    assert.deepEqual(appended[1].data.shadowedSeqs, [1, 2, 3, 4]);
    assert.deepEqual(appended[1].data.shadowedRange, { start: 1, end: 4 });
    assert.equal(appended[1].data.shadowedTokenCount, 110, 'M10 用 tokenMeter.measure().nodes[].heuristicTokens 合计');
    assert.equal(appended[1].data.provider, 'aux');
    assert.equal(appended[1].data.model, 'stub');
    assert.equal('rawOutput' in appended[1].data, false);
    assert.equal('llmStreamCall' in appended[1].data, false);
    assert.deepEqual(appended[2].data.source, { kind: 'compact-checkpoint', compactionId: appended[0].data.compactionId });
    assert.deepEqual(appended[2].surfaceOp, { op: 'replace', startSeq: 1, endSeq: 4 });
    assert.deepEqual(appended[2].sourceEventSeqs, [5, 6, 1, 2, 3, 4]);
    assert.equal(appended[3].data.compactionId, appended[0].data.compactionId);
    assert.deepEqual(session.surface.nodes, [0, 7], 'surface 只剩 node0 + stub');

    // 备份：backupId=<handoverId>__<sessionId 前 8 位>（这里 sess-live → sess-liv）；文件 + meta + gz 内容
    const backupId = backupMod.backupIdFor(handoverId, 'sess-live');
    assert.equal(backupId, `${handoverId}__sess-liv`);
    const gzPath = join(coreDir, 'backup', 'sessions', `${backupId}.jsonl.gz`);
    const metaPath = join(coreDir, 'backup', 'sessions', `${backupId}.meta.json`);
    assert.ok(existsSync(gzPath), 'gz 应落盘');
    assert.ok(existsSync(metaPath), 'meta 应落盘');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    assert.deepEqual(meta, {
      backupId,
      sessionId: 'sess-live',
      fromSeq: 0,
      toSeq: 5,
      handoverId,
      createdAt: meta.createdAt,
      events: 5,
      bytes: statSync(gzPath).size,
    });
    assert.ok(Number.isFinite(Date.parse(meta.createdAt)));
    const backups = gunzipSync(readFileSync(gzPath)).toString('utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
    assert.equal(backups.length, 5);
    assert.deepEqual(backups.map((e) => e.seq), [0, 1, 2, 3, 4]);
    assert.deepEqual(backups.map((e) => e.type), ['system/message', 'user/message', 'assistant/message', 'tool/result', 'user/message']);
    const dirFiles = readdirSync(join(coreDir, 'backup', 'sessions')).filter((n) => n.includes('.tmp-'));
    assert.deepEqual(dirFiles, [], '不留 tmp');

    // daily.backup 回填
    const linked = store.listDaily(today).find((x) => x.id === handoverId);
    assert.equal(linked.backup, backupId, 'daily.backup 存完整 backupId（含会话标识）');

    // 同一轮重注 B：清后 10% → 没带内提醒；core 用新状态重注 B + A，B 带交接摘要（待办 + 最近 3 条每日）
    const aux3 = auxText(d3);
    assert.ok(!aux3.includes('该收尾了——手头的事写完'), '清后水位 10% 不在带，不再提醒');
    assert.deepEqual(coreZones(d3), ['core-A', 'core-B']);
    const bText = coreMessageOf(d3, 'core-B').content[0].text;
    assert.ok(bText.includes('【B1】固定一条'));
    assert.ok(bText.includes('【交接区 · 开场摘要】'));
    assert.ok(bText.includes('待做（1 条）：'));
    assert.ok(bText.includes('- T1 待办一件'));
    assert.ok(bText.includes(`最近完成（${today}，共 3 条）：`), '最近有记录那天的全部每日条目（不是最近 3 条）');
    assert.ok(bText.includes(`1. [${today}-01] 今天第一件`), '逐条 1. 2. 3. 编号');
    assert.ok(bText.includes(`2. [${today}-02] 今天第二件`));
    assert.ok(bText.includes(`3. [${handoverId}] 清理前的最后一件`), '最近完成含刚写的每日');
    assert.ok(!bText.includes('更早的完成'), '更早一天的条目不进来（只取最近有记录的那天）');
    assert.ok(bText.includes('【清理前 · 最近对话原文】'), '清理前留的原文随同轮 B 区重注');
    assert.ok(bText.includes('用户：早期用户消息'));
    assert.ok(bText.includes('用户：后续用户消息'));
    assert.ok(bText.indexOf('【清理前 · 最近对话原文】') > bText.indexOf('【交接区 · 开场摘要】'), '原文附在交接摘要后面');
    assert.ok(bText.endsWith('</system-reminder>'), '摘要在 system-reminder 框内');
    // state 文件里 B 状态已重建：baselineSeq = 新 summary seq 6
    const stateAfter3 = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(stateAfter3.coreB['sess-live'].baselineSeq, 6);
    assert.equal(typeof stateAfter3.coreB['sess-live'].startAt, 'string');

    // 第 4 轮在同一水位（40%）但没新的写：aux 会重新注带内提醒（state 已 reset → 只提醒），compact 不清
    h.pressure = 400;
    const before4 = session.events.length;
    const d4 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(d4).includes('该收尾了——手头的事写完'), 'reset 后下一轮在带内重新提醒');
    assert.equal(session.events.length, before4, 'reset 后没有新的写，不清第二次');
    assert.deepEqual(coreZones(d4), ['core-A'], 'B 不再重复注');
  });

  await test('F2. 增量游标：第二次成功清理 fromSeq=上次 clean 前 seq(5)、toSeq=9；备份只含 [5,9) 四个清理事件；daily.backup 指向新 id', async () => {
    const { agent, session } = newLiveAgent('sess-live-2');
    h.pressure = 100;
    await runPreStep(h, { agent, turn: nextTurn(), step: 1 }); // A+B 开场
    h.pressure = 400;
    const d2 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(d2).includes('该收尾了——手头的事写完'));
    const a1 = await tool('core_handover').execute({ action: 'daily_add', text: '第二轮第一件', date: today }, execFor(agent));
    const id1 = a1.item.id;
    const d3 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 9);
    assert.deepEqual(coreZones(d3), ['core-A', 'core-B']);
    assert.ok(coreMessageOf(d3, 'core-B').content[0].text.includes(id1));
    // 第一次备份：from 0 → 5
    const b1 = backupMod.backupIdFor(id1, 'sess-live-2');
    assert.equal(b1, `${id1}__sess-liv`);
    const m1 = JSON.parse(readFileSync(join(coreDir, 'backup', 'sessions', `${b1}.meta.json`), 'utf8'));
    assert.equal(m1.backupId, b1);
    assert.equal(m1.handoverId, id1);
    assert.equal(m1.fromSeq, 0);
    assert.equal(m1.toSeq, 5);
    assert.equal(m1.events, 5);

    // 第二次：清后 10% → 拉回 40% → 提醒 → 写 → 清
    h.pressure = 400;
    await runPreStep(h, { agent, turn: nextTurn(), step: 1 }); // 注提醒 + noteReminder
    const a2 = await tool('core_handover').execute({ action: 'daily_add', text: '第二轮第二件', date: today }, execFor(agent));
    const id2 = a2.item.id;
    assert.notEqual(id2, id1);
    const d5 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 13, '第二次清理再追加 4 个事件（seq 9..12）');
    assert.deepEqual(session.surface.nodes, [0, 11]);
    assert.deepEqual(coreZones(d5), ['core-A', 'core-B']);
    const b2 = backupMod.backupIdFor(id2, 'sess-live-2');
    const m2 = JSON.parse(readFileSync(join(coreDir, 'backup', 'sessions', `${b2}.meta.json`), 'utf8'));
    assert.equal(m2.backupId, b2);
    assert.equal(m2.handoverId, id2);
    assert.equal(m2.sessionId, 'sess-live-2');
    assert.equal(m2.fromSeq, 5, '上次成功清理前的 seq');
    assert.equal(m2.toSeq, 9);
    assert.equal(m2.events, 4);
    const ev2 = gunzipSync(readFileSync(join(coreDir, 'backup', 'sessions', `${b2}.jsonl.gz`))).toString('utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
    assert.deepEqual(ev2.map((e) => e.seq), [5, 6, 7, 8]);
    assert.deepEqual(ev2.map((e) => e.type), ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']);
    assert.equal(ev2[2].data.content[0].text, applyMod.COMPACT_STUB_TEXT);
    assert.equal(store.listDaily(today).find((x) => x.id === id2).backup, b2, '新 daily 挂新 backupId（含会话标识）');
    // 第二次的 shadowed 只剩上次的 stub（seq 7）：heuristic 默认 100
    const secondSummary = session.events[10];
    assert.deepEqual(secondSummary.data.shadowedSeqs, [7]);
    assert.equal(secondSummary.data.shadowedTokenCount, 100);
    assert.deepEqual(session.events[11].sourceEventSeqs, [9, 10, 7], '第二次 sourceEventSeqs = start + summary + 1 个 shadowed');
  });

  await test('F3. dry：到点只记日志，不备份不清会话不 reset（同一条件每轮仍 dry）；带内提醒照旧', async () => {
    await setSettings(h, { compactMode: 'dry', compactBackupDir: '' });
    const { agent, session } = newLiveAgent('sess-dry');
    h.pressure = 100;
    await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    h.pressure = 400;
    const d2 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(d2).includes('该收尾了——手头的事写完'));
    const added = await tool('core_handover').execute({ action: 'daily_add', text: 'dry 也要写每日', date: today }, execFor(agent));
    const id = added.item.id;
    const gzPath = bkGz(id, 'sess-dry');
    assert.equal(existsSync(gzPath), false);
    const d3 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 5, 'dry 不 append');
    assert.deepEqual(session.surface.nodes, [0, 1, 2, 3, 4], 'dry 不动 surface');
    assert.equal(existsSync(gzPath), false, 'dry 不备份（M10 选择）');
    assert.equal(store.listDaily(today).find((x) => x.id === id).backup, undefined, '不做 backup 回填');
    assert.ok(auxText(d3).includes('该收尾了——手头的事写完'), 'dry 下带内提醒每轮照旧');
    assert.match(readDiag(), new RegExp(`core compact dry session=sess-dry percent=40 band=40`));
    const d4 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 5, '状态未 reset → 仍条件满足但 dry 不动');
    const diagHits = readDiag().split('\n').filter((l) => l.includes('core compact dry session=sess-dry')).length;
    assert.ok(diagHits >= 2, `dry 日志应每次一条，实际 ${diagHits}`);
    assert.ok(existsSync(join(coreDir, 'backup', 'sessions')), '备份目录已存在（之前用例建过）');
    assert.equal(existsSync(gzPath), false);
    assert.ok(d4.kind === 'enter');
  });

  await test('F4. 失败不 reset：备份目录不可写 → 不 append；修好后下一轮成功；append 抛错 → 同范围备份复用成功（不重复落盘）', async () => {
    await setSettings(h, { compactMode: 'live', compactBackupDir: '' });
    // ── 4a 备份失败 ──
    const blockedDir = join(tempRoot, 'blocked-backup-dir');
    writeFileSync(blockedDir, 'file blocks mkdir', 'utf8');
    await setSettings(h, { compactBackupDir: blockedDir });
    const a = newLiveAgent('sess-fail-backup');
    h.pressure = 100;
    await runPreStep(h, { agent: a.agent, turn: nextTurn(), step: 1 });
    h.pressure = 400;
    await runPreStep(h, { agent: a.agent, turn: nextTurn(), step: 1 });
    const addedA = await tool('core_handover').execute({ action: 'daily_add', text: '备份失败那件', date: today }, execFor(a.agent));
    const dA = await runPreStep(h, { agent: a.agent, turn: nextTurn(), step: 1 });
    assert.equal(a.session.events.length, 5, '备份失败：不 append');
    assert.deepEqual(a.session.surface.nodes, [0, 1, 2, 3, 4]);
    assert.equal(dA.kind, 'enter');
    assert.match(readDiag(), /core compact backup failed session=sess-fail-backup/);
    assert.equal(readFileSync(blockedDir, 'utf8'), 'file blocks mkdir');
    // 修好备份目录（默认跟随 coreDir）→ 下一轮（同一带、状态还在）直接清
    await setSettings(h, { compactBackupDir: '' });
    h.pressure = 400; // 失败那轮 next() 里 aux 仍注了带内提醒，水位还 40%：state 的 handoverWritten 仍在
    const dA2 = await runPreStep(h, { agent: a.agent, turn: nextTurn(), step: 1 });
    assert.equal(a.session.events.length, 9, '修好后成功清');
    assert.deepEqual(a.session.surface.nodes, [0, 7]);
    assert.deepEqual(coreZones(dA2), ['core-A', 'core-B']);
    assert.ok(existsSync(bkGz(addedA.item.id, 'sess-fail-backup')));

    // ── 4b append 失败 → 下一轮复用已写好的同范围备份 ──
    const b = newLiveAgent('sess-fail-apply');
    h.pressure = 100;
    await runPreStep(h, { agent: b.agent, turn: nextTurn(), step: 1 });
    h.pressure = 400;
    await runPreStep(h, { agent: b.agent, turn: nextTurn(), step: 1 });
    const addedB = await tool('core_handover').execute({ action: 'daily_add', text: 'append 失败那件', date: today }, execFor(b.agent));
    const idB = addedB.item.id;
    const gzB = bkGz(idB, 'sess-fail-apply');
    const metaB = bkMeta(idB, 'sess-fail-apply');
    b.hooks.failAppendNext = true;
    const dB1 = await runPreStep(h, { agent: b.agent, turn: nextTurn(), step: 1 });
    assert.equal(b.session.events.length, 5, 'append 失败不提交');
    assert.equal(dB1.kind, 'enter');
    assert.ok(existsSync(gzB) && existsSync(metaB), '备份先落盘成功');
    const metaBefore = readFileSync(metaB, 'utf8');
    const gzStatBefore = statSync(gzB).mtimeMs;
    assert.match(readDiag(), /core compact apply failed session=sess-fail-apply/);
    // 下一轮（同水位 40%、state 未 reset）→ 复用同范围备份（fromSeq 0,toSeq 5）→ append 成功
    h.pressure = 400;
    const dB2 = await runPreStep(h, { agent: b.agent, turn: nextTurn(), step: 1 });
    assert.equal(b.session.events.length, 9, '重试成功');
    assert.deepEqual(b.session.surface.nodes, [0, 7]);
    assert.deepEqual(coreZones(dB2), ['core-A', 'core-B']);
    assert.equal(readFileSync(metaB, 'utf8'), metaBefore, '同范围复用，meta 不重写');
    assert.equal(statSync(gzB).mtimeMs, gzStatBefore, '同范围复用，gz 不重写');
    assert.match(readDiag(), /core compact backup reused/);
  });

  await test('F5. 锁被占：未闭合 compaction/start → 跳过、不备份、不 append；锁清掉后下一轮成功', async () => {
    await setSettings(h, { compactMode: 'live', compactBackupDir: '' });
    const { agent, session } = newLiveAgent('sess-locked');
    h.pressure = 100;
    await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    h.pressure = 400;
    await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    const added = await tool('core_handover').execute({ action: 'daily_add', text: '锁测试的每日', date: today }, execFor(agent));
    const id = added.item.id;
    // 日志里插一个未闭合的 compaction/start（log-only；不改 surface）
    session.events.push({ seq: 5, time: 9999, type: 'compaction/start', data: { compactionId: 'other', turn: null } });
    const d = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 6, '锁被占：只多了那条别人写的 start');
    assert.equal(session.surface.nodes.length, 5);
    assert.equal(existsSync(bkGz(id, 'sess-locked')), false, '锁被占时不备份');
    assert.match(readDiag(), /core compact skip session=sess-locked reason=compaction-lock-busy/);
    assert.equal(d.kind, 'enter');
    // 锁释放（别的压缩补上 end）→ 下一轮成功
    session.events.push({ seq: 6, time: 10000, type: 'compaction/end', data: { compactionId: 'other', turn: null }, error: undefined });
    h.pressure = 400; // 上一轮 next() 在带内仍注了提醒
    const d2 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 11, '解锁后：2 条锁日志 + 4 条清理事件 = 11');
    assert.equal(session.events[9].type, 'user/message');
    assert.deepEqual(session.surface.nodes, [0, 9], 'replace seq = 7(start)+2 = 9');
    assert.ok(existsSync(bkGz(id, 'sess-locked')));
    assert.deepEqual(coreZones(d2), ['core-A', 'core-B']);
  });

  await test('F6. 能力探测 / readEvents 抛错：只记日志、不抛穿 pre-step、不动会话；恢复后下一轮成功', async () => {
    await setSettings(h, { compactMode: 'live', compactBackupDir: '' });
    // 6a 探测失败：session.surface 缺 replaceGeneration
    const a = newLiveAgent('sess-probe-fail');
    delete a.session.surface.replaceGeneration;
    h.pressure = 100;
    await runPreStep(h, { agent: a.agent, turn: nextTurn(), step: 1 });
    h.pressure = 400;
    await runPreStep(h, { agent: a.agent, turn: nextTurn(), step: 1 });
    const addA = await tool('core_handover').execute({ action: 'daily_add', text: '探测失败那件', date: today }, execFor(a.agent));
    const idA = addA.item.id;
    const dA = await runPreStep(h, { agent: a.agent, turn: nextTurn(), step: 1 });
    assert.equal(dA.kind, 'enter', '探测失败也必须正常返回 decision');
    assert.equal(a.session.events.length, 5, '探测失败不 append');
    assert.equal(existsSync(bkGz(idA, 'sess-probe-fail')), false, '探测失败不备份');
    assert.match(readDiag(), /core compact skip session=sess-probe-fail reason=probe:.*replaceGeneration/);

    // 6b readEvents 抛错：compact 的第一次读抛 → skip；aux/core 的读由各自 try 兜住，pre-step 不抛
    const b = newLiveAgent('sess-read-fail');
    h.pressure = 100;
    await runPreStep(h, { agent: b.agent, turn: nextTurn(), step: 1 });
    h.pressure = 400;
    await runPreStep(h, { agent: b.agent, turn: nextTurn(), step: 1 });
    const addB = await tool('core_handover').execute({ action: 'daily_add', text: '读失败那件', date: today }, execFor(b.agent));
    const idB = addB.item.id;
    b.hooks.failReadNext = true;
    const dB = await runPreStep(h, { agent: b.agent, turn: nextTurn(), step: 1 });
    assert.equal(dB.kind, 'enter');
    assert.equal(b.session.events.length, 5, 'readEvents 抛错不 append');
    assert.equal(existsSync(bkGz(idB, 'sess-read-fail')), false);
    assert.match(readDiag(), /core compact skip session=sess-read-fail reason=read-events simulated readEvents failure/);
    // 下一轮恢复：清成功
    h.pressure = 400;
    const dB2 = await runPreStep(h, { agent: b.agent, turn: nextTurn(), step: 1 });
    assert.equal(b.session.events.length, 9);
    assert.deepEqual(b.session.surface.nodes, [0, 7]);
    assert.deepEqual(coreZones(dB2), ['core-A', 'core-B']);

    // 6c 整个 pre-step 被外层 try 兜住：伪造 handlePreStep 抛错的场景由单元级验证 —— 这里验证 signal.aborted 不清理
    const c = newLiveAgent('sess-aborted');
    const controller = new AbortController();
    controller.abort();
    const dc = await runPreStep(h, { agent: c.agent, turn: nextTurn(), step: 1, signal: controller.signal });
    assert.equal(dc.kind, 'enter');
    assert.equal(c.session.events.length, 5, 'aborted：不做任何压缩/清理');
  });

  await test('F7. 接线里的提醒：mode=off 也走带内 M9（只是不清）；live 同一套；旧三档彻底没了；core-compact 关 → 提醒照旧、写后仍不清；重开后（off 期间已提醒+写）下一轮直接清', async () => {
    await setSettings(h, { compactMode: 'off', compactBackupDir: '' });
    h.pressure = 510; // 51% → M9 带 50..51
    const oldRun = newLiveAgent('sess-old-mode');
    const oldAgent = oldRun.agent;
    const dOld = await runPreStep(h, { agent: oldAgent, turn: nextTurn(), step: 1 });
    const oldAux = auxText(dOld);
    assert.ok(oldAux.includes('上下文 51%：该收尾了——手头的事写完'), `mode=off 也应有 M9 收尾带：${oldAux}`);
    assert.equal(hasOld(oldAux), false, `mode=off 不再有旧三档/旧催：${oldAux}`);
    // mode=off：提醒照发，但写了每日、下一轮也不清（mode 只管清不清）
    const addOld = await tool('core_handover').execute({ action: 'daily_add', text: 'mode off 时的每日', date: today }, execFor(oldAgent));
    const dOld2 = await runPreStep(h, { agent: oldAgent, turn: nextTurn(), step: 1 });
    assert.equal(oldRun.session.events.length, 5, 'mode=off：不清会话');
    assert.ok(auxText(dOld2).includes('该收尾了——手头的事写完'), 'mode=off：带内每轮都提醒');
    assert.equal(existsSync(bkGz(addOld.item.id, 'sess-old-mode')), false, 'mode=off：不备份');

    await setSettings(h, { compactMode: 'live' });
    h.pressure = 510;
    const liveAgent = newLiveAgent('sess-band-live').agent;
    const dLive = await runPreStep(h, { agent: liveAgent, turn: nextTurn(), step: 1 });
    const liveAux = auxText(dLive);
    assert.ok(liveAux.includes('上下文 51%：该收尾了——手头的事写完'), 'live 51% 带 50..51 → M9 文案');
    assert.equal(hasOld(liveAux), false, 'live 同样没有旧三档/旧催');

    // core-compact 模块关 + mode=live：收尾提醒照旧（归 aux-reminders 管，不看 core-compact），但写每日后不会清
    await setSettings(h, { compactMode: 'live', modules: { ...settingsMod.DEFAULT_SETTINGS.modules, 'core-compact': false } });
    h.pressure = 510;
    const offMod = newLiveAgent('sess-mod-off');
    const dMod1 = await runPreStep(h, { agent: offMod.agent, turn: nextTurn(), step: 1 });
    const modAux = auxText(dMod1);
    assert.ok(modAux.includes('上下文 51%：该收尾了——手头的事写完'), `core-compact 关：M9 收尾带照旧：${modAux}`);
    assert.equal(hasOld(modAux), false, '模块关：旧三档不回来');
    const add = await tool('core_handover').execute({ action: 'daily_add', text: '模块关时的每日', date: today }, execFor(offMod.agent));
    const dMod2 = await runPreStep(h, { agent: offMod.agent, turn: nextTurn(), step: 1 });
    assert.equal(offMod.session.events.length, 5, 'core-compact 关：绝不清会话');
    assert.equal(existsSync(bkGz(add.item.id, 'sess-mod-off')), false);
    assert.equal(dMod2.kind, 'enter');
    assert.ok(auxText(dMod2).includes('该收尾了——手头的事写完'), 'core-compact 关：带内每轮提醒照旧（写每日后也是）');
    // 打开模块后：off 期间已经「提醒 + 写每日」（noteReminder / noteHandoverWrite 都照常跑了）→ 下一轮直接清
    await setSettings(h, { modules: { ...settingsMod.DEFAULT_SETTINGS.modules, 'core-compact': true } });
    h.pressure = 510;
    const dMod3 = await runPreStep(h, { agent: offMod.agent, turn: nextTurn(), step: 1 });
    assert.equal(offMod.session.events.length, 9, '打开模块后：用 off 期间记下的提醒+写，下一轮直接清');
    assert.deepEqual(coreZones(dMod3), ['core-A', 'core-B']);
    assert.ok(existsSync(bkGz(add.item.id, 'sess-mod-off')), '用模块关时写的那条每日 id 作 handoverId 备份');
    void dLive;
  });

  await test('F8. 多会话：handoverId 用本会话最近一次写成功的每日 id（不是当天最后一条）；backupId 带各自 session 前 8 位互不撞车；回调没带 id 时回退当时的最后一条', async () => {
    await setSettings(h, { compactMode: 'live', compactBackupDir: '', modules: { ...settingsMod.DEFAULT_SETTINGS.modules } });
    // ── 两个会话：A 先写、B 后写（B 的每日是「当天最后一条」）──
    const A = newLiveAgent('alpha-session-001');
    const B = newLiveAgent('bravo-session-002');
    assert.equal(backupMod.backupIdFor('2026-12-19-01', 'alpha-session-001'), '2026-12-19-01__alpha-se');
    assert.equal(backupMod.backupIdFor('2026-12-19-01', 'bravo-session-002'), '2026-12-19-01__bravo-se');

    h.pressure = 100;
    await runPreStep(h, { agent: A.agent, turn: nextTurn(), step: 1 }); // A 开场 B 注
    h.pressure = 400;
    await runPreStep(h, { agent: A.agent, turn: nextTurn(), step: 1 }); // A 带内提醒 → noteReminder
    const addA = await tool('core_handover').execute({ action: 'daily_add', text: 'A 会话最近写的', date: today }, execFor(A.agent));
    const idA = addA.item.id;

    h.pressure = 100;
    await runPreStep(h, { agent: B.agent, turn: nextTurn(), step: 1 }); // B 开场 B 注
    h.pressure = 400;
    await runPreStep(h, { agent: B.agent, turn: nextTurn(), step: 1 }); // B 带内提醒 → noteReminder
    const addB = await tool('core_handover').execute({ action: 'daily_add', text: 'B 会话后写的', date: today }, execFor(B.agent));
    const idB = addB.item.id;
    assert.notEqual(idB, idA);
    const todayItems = [...store.listDaily(today)];
    assert.equal(todayItems[todayItems.length - 1].id, idB, '当天最后一条每日是 B 刚写的');
    assert.equal(store.listDaily(today).find((x) => x.id === idB).backup, undefined, 'B 还没清，没有 backup');

    // A 在带内、写过后 → 清。handoverId 必须是 A 自己写的 idA，绝不能是当天最后一条 idB。
    h.pressure = 400;
    const dA = await runPreStep(h, { agent: A.agent, turn: nextTurn(), step: 1 });
    assert.equal(A.session.events.length, 9, 'A 清成功');
    assert.deepEqual(coreZones(dA), ['core-A', 'core-B']);
    const backupIdA = bkId(idA, 'alpha-session-001');
    const metaA = JSON.parse(readFileSync(bkMeta(idA, 'alpha-session-001'), 'utf8'));
    assert.equal(metaA.backupId, backupIdA);
    assert.equal(metaA.handoverId, idA, '用本会话写的那条，不是当天最后一条');
    assert.equal(metaA.sessionId, 'alpha-session-001');
    assert.equal(metaA.toSeq, 5);
    assert.ok(existsSync(bkGz(idA, 'alpha-session-001')));
    assert.equal(existsSync(bkGz(idB, 'alpha-session-001')), false, '没拿 B 的 id 当 A 的 handoverId');
    assert.equal(store.listDaily(today).find((x) => x.id === idA).backup, backupIdA, 'A 的 daily.backup 存完整 backupId');
    assert.equal(store.listDaily(today).find((x) => x.id === idB).backup, undefined, 'B 的 daily 还没被动过');

    // B 也在带内、写过后 → 清；用自己的 idB 与自己的 session 前 8 位，两个备份文件并存
    h.pressure = 400;
    const dB = await runPreStep(h, { agent: B.agent, turn: nextTurn(), step: 1 });
    assert.equal(B.session.events.length, 9, 'B 清成功');
    assert.deepEqual(coreZones(dB), ['core-A', 'core-B']);
    const backupIdB = bkId(idB, 'bravo-session-002');
    const metaB = JSON.parse(readFileSync(bkMeta(idB, 'bravo-session-002'), 'utf8'));
    assert.equal(metaB.backupId, backupIdB);
    assert.equal(metaB.handoverId, idB);
    assert.equal(metaB.sessionId, 'bravo-session-002');
    assert.equal(store.listDaily(today).find((x) => x.id === idB).backup, backupIdB);
    assert.ok(existsSync(bkGz(idA, 'alpha-session-001')) && existsSync(bkGz(idB, 'bravo-session-002')), '两个会话的备份并存');
    assert.notEqual(backupIdA, backupIdB);

    // ── 回调没带 dailyId（返回不含 id）→ 取当时的最后一条；带了就用带的 ──
    const state2 = createCompactState();
    const seenFallback = [];
    const cc = createCoreCompact({
      ctx: { tokenMeter: {} },
      diag() {},
      getSettings: () => ({}),
      getStore: () => ({}),
      state: state2,
      getLastDailyId: () => {
        const items = [...store.listDaily()];
        seenFallback.push(items.length);
        return items[items.length - 1]?.id ?? null;
      },
    });
    state2.noteReminder('s-fallback', 40);
    assert.equal(cc.noteHandoverWrite('s-fallback', null), true);
    assert.equal(cc.handoverIds.get('s-fallback'), idB, '没带 id → 取当时最后一条每日');
    assert.equal(seenFallback.length, 1);
    state2.noteReminder('s-given', 40);
    assert.equal(cc.noteHandoverWrite('s-given', '2026-12-20-77'), true);
    assert.equal(cc.handoverIds.get('s-given'), '2026-12-20-77', '返回含 id 就用返回的');
    assert.equal(seenFallback.length, 1, '带了 id 不调兜底');
    // 没有活跃提醒时：M9 noteHandoverWrite 返回 false，但「最近一次写成功的每日 id」照记（下次在带内写会覆盖它）
    assert.equal(cc.noteHandoverWrite('s-no-reminder', '2026-12-20-88'), false);
    assert.equal(cc.handoverIds.get('s-no-reminder'), '2026-12-20-88');
  });

  await test('F9. 真机判据坑（最终定案）：50% 提醒 → 51% 写每日 → 下一轮 step1 已 52% 出带 → live 照清 / dry 照记日志（不再要求当前仍在带内；带宽仍 1 个百分点）', async () => {
    await setSettings(h, { compactMode: 'live', compactBackupDir: '', compactReminderText: '', modules: { ...settingsMod.DEFAULT_SETTINGS.modules } });
    const { agent, session } = newLiveAgent('sess-outband');
    h.pressure = 100;
    await runPreStep(h, { agent, turn: nextTurn(), step: 1 }); // 开场 A+B
    h.pressure = 500; // 50%
    const d1 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(d1).includes('上下文 50%：该收尾了——手头的事写完'), '50% 带内提醒');
    assert.equal(session.events.length, 5);
    h.pressure = 510; // 51%（仍在带 50..51）写每日
    const added = await tool('core_handover').execute({ action: 'daily_add', text: '51% 时写的每日', date: today }, execFor(agent));
    // 中间不再跑 pre-step；下一轮 step1 直接 52%（出带：50–51 之外）
    h.pressure = 520;
    const d2 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 9, '52% 已出带但 state 仍记得「提醒+写」→ live 照清');
    assert.deepEqual(session.surface.nodes, [0, 7]);
    const handoverId = added.item.id;
    assert.ok(existsSync(bkGz(handoverId, 'sess-outband')), '备份按本会话最近写的 daily id 落盘');
    const meta = JSON.parse(readFileSync(bkMeta(handoverId, 'sess-outband'), 'utf8'));
    assert.equal(meta.handoverId, handoverId);
    assert.equal(meta.sessionId, 'sess-outband');
    assert.deepEqual(coreZones(d2), ['core-A', 'core-B'], '清后同轮重注 B');
    assert.ok(!auxText(d2).includes('该收尾了——手头的事写完'), '清后水位掉到 10% 不在带 → 本轮不再提醒');

    // dry 对照：同一条路径（50 提醒 → 51 写 → 52 step1）→ 52 已出带，dry 也触发（percent=52 band=none），不清
    await setSettings(h, { compactMode: 'dry' });
    const dry = newLiveAgent('sess-outband-dry');
    h.pressure = 100;
    await runPreStep(h, { agent: dry.agent, turn: nextTurn(), step: 1 });
    h.pressure = 500;
    const dd1 = await runPreStep(h, { agent: dry.agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(dd1).includes('该收尾了——手头的事写完'));
    const addedDry = await tool('core_handover').execute({ action: 'daily_add', text: 'dry 51% 写的每日', date: today }, execFor(dry.agent));
    h.pressure = 520;
    await runPreStep(h, { agent: dry.agent, turn: nextTurn(), step: 1 });
    assert.equal(dry.session.events.length, 5, 'dry 不清会话');
    assert.equal(dry.session.surface.nodes.length, 5, 'dry 不动 surface');
    assert.match(readDiag(), /core compact dry session=sess-outband-dry percent=52 band=none/, '52% 出带也记 dry 日志（band=none）');
    assert.equal(existsSync(bkGz(addedDry.item.id, 'sess-outband-dry')), false, 'dry 不备份');
  });

  await test('F10. 清后同轮水位用 projectedTokens（不是清前旧采样）：60% 带内清完 → 同轮读到 35%，不立刻再挂提醒；旧口径会复发', async () => {
    await setSettings(h, { compactMode: 'live', compactBackupDir: '', compactReminderText: '', injectPerTurn: true, modules: { ...settingsMod.DEFAULT_SETTINGS.modules } });
    h.pressure = 100;
    h.projected = 100;
    // M16：onReplace 故意不压 h.pressure —— 模拟 tokenMeter.contextPressure() 只有清前旧采样。
    const fake = createFakeSession('sess-proj-band', initialEvents(), { onReplace: () => {} });
    const agent = { id: 'sess-proj-band', session: fake.session };
    const d1 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(d1).includes('上下文水位：10%'));
    h.pressure = 600;
    h.projected = 600;
    const d2 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(d2).includes('上下文 60%：该收尾了——手头的事写完'));
    const added = await tool('core_handover').execute(
      { action: 'daily_add', text: '60% 时写的每日（投影回归用）', date: today },
      execFor(agent),
    );
    assert.equal(added.ok, true);
    // 下一轮 step1：shouldClean → 备份+替换（4 事件）；置换后 projectedTokens 掉回 35%，pressureTokens 还是旧 600。
    h.projected = 350;
    const d3 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(fake.session.events.length, 9, 'live 照清（4 个事件追加）');
    assert.deepEqual(fake.session.surface.nodes, [0, 7]);
    const a3 = auxText(d3);
    assert.ok(a3.includes('上下文水位：35%'), `清后同轮应按 projectedTokens 报 35%：${a3}`);
    assert.ok(!a3.includes('该收尾了'), `清后同轮不能按旧采样 60% 再挂提醒（否则又 noteReminder、写了每日下一轮又清）：${a3}`);
    assert.deepEqual(coreZones(d3), ['core-A', 'core-B'], 'B 区照常同轮重注');
    assert.ok(existsSync(bkGz(added.item.id, 'sess-proj-band')), '备份正常');
    // 再一轮 step1（仍 35%）：清后那次没有重新 noteReminder，state 已 reset → 不提醒、也不清。
    const before4 = fake.session.events.length;
    const d4 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(!auxText(d4).includes('该收尾了'), '没有重新挂提醒');
    assert.equal(fake.session.events.length, before4, '没有新的提醒+每日就不清第二次');
    h.projected = undefined;
    await setSettings(h, { injectPerTurn: false });
  });

  await test('F11. M17 群会话特殊提醒：只在开场 / 折叠后（B 区 boundary）给登记了 id 的会话；30% 不再弹旧 skill 提醒；没登记的空', async () => {
    const extras = ['先说群里：遇到谁看人物区', '收尾更新人物区'];
    await setSettings(h, { compactMode: 'live', compactBackupDir: '', compactReminderText: '', injectPerTurn: false, sessionExtras: { 'sess-extras': extras }, modules: { ...settingsMod.DEFAULT_SETTINGS.modules } });
    const { agent, session } = newLiveAgent('sess-extras-1');
    h.pressure = 100;
    const d1 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.deepEqual(extraTexts(d1), extras.map((t) => `额外提醒：${t}`), '开场：登记的会话收到特殊提醒');
    assert.ok(auxText(d1).includes('开场：别端着') === false, '旧开场 skill 文案不再注入');
    // 第二轮不是边界 → 不再注
    h.pressure = 110;
    const d2 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.deepEqual(extraTexts(d2), [], '非 boundary 不再注特殊提醒');
    // 走到折叠：40% 提醒 → daily_add → 下一轮 clean（同轮 B 重注 = boundary）→ extras 再注一次
    h.pressure = 400;
    const d3 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(d3).includes('该收尾了——手头的事写完'));
    const added = await tool('core_handover').execute({ action: 'daily_add', text: 'F11 折叠前写一件', date: today }, execFor(agent));
    assert.equal(added.ok, true);
    const d4 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 9, 'F11 live 照常清');
    assert.deepEqual(extraTexts(d4), extras.map((t) => `额外提醒：${t}`), '折叠后：同轮重注 B 时再注一次特殊提醒');
    assert.deepEqual(coreZones(d4), ['core-A', 'core-B'], 'B 区照常重注');
    // 30%：旧 skillStart / skill30 不再出现，也不带 extras
    h.pressure = 300;
    const d5 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    const a5 = auxText(d5);
    assert.ok(!a5.includes('折叠过的先读一眼交接区'), '旧 30% skill 提醒已退役');
    assert.ok(!a5.includes('开场：别端着'), '旧开场 skill 提醒已退役');
    assert.deepEqual(extraTexts(d5), [], '30% 不是 boundary，不带特殊提醒');
    // 没登记的会话：开场没有额外提醒
    const other = newLiveAgent('sess-not-registered');
    h.pressure = 100;
    const dOther = await runPreStep(h, { agent: other.agent, turn: nextTurn(), step: 1 });
    assert.deepEqual(extraTexts(dOther), [], '没登记 id 的会话无额外提醒');
    await setSettings(h, { sessionExtras: {} });
  });

  await test('F12. 清理前留最近对话原文：条数 / 字数设置生效；条数 0 = 不留；只在清理那一轮重注，不重复注', async () => {
    await setSettings(h, {
      compactMode: 'live',
      compactBackupDir: '',
      compactReminderText: '',
      compactTailCount: 1,
      compactTailMaxChars: 4,
      injectPerTurn: false,
      sessionExtras: {},
      modules: { ...settingsMod.DEFAULT_SETTINGS.modules },
    });
    const { agent, session } = newLiveAgent('sess-tail');
    h.pressure = 100;
    const d1 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 5);
    assert.ok(!coreMessageOf(d1, 'core-B').content[0].text.includes('【清理前 · 最近对话原文】'), '开场没有原文段');
    h.pressure = 400;
    const d2 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(d2).includes('该收尾了——手头的事写完'));
    const added = await tool('core_handover').execute({ action: 'daily_add', text: 'F12 折叠前写一件', date: today }, execFor(agent));
    assert.equal(added.ok, true);
    const d3 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(session.events.length, 9, '照常清');
    const b3 = coreMessageOf(d3, 'core-B').content[0].text;
    assert.ok(b3.includes('【清理前 · 最近对话原文】'));
    assert.ok(b3.includes('用户：后续用…'), '条数 1 取最新一条；4 字上限只留开头 3 字 + 省略号');
    assert.ok(!b3.includes('早期用户消息'), '更早的消息不进来');
    assert.ok(!b3.includes('后续用户消息'), '不是整条（被字数上限截了）');
    // 下一轮：不重注 B，也不再带原文段
    h.pressure = 400;
    const d4 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    const all4 = d4.messages.map((m) => JSON.stringify(m)).join('\n');
    assert.ok(!all4.includes('【清理前 · 最近对话原文】'), '原文段只在清理后的 B 区重注里出现一次');

    // 条数 0 = 不留原文（清理照常成功，只是不带原文段）
    await setSettings(h, { compactTailCount: 0 });
    const off = newLiveAgent('sess-tail-off');
    h.pressure = 100;
    await runPreStep(h, { agent: off.agent, turn: nextTurn(), step: 1 });
    h.pressure = 400;
    await runPreStep(h, { agent: off.agent, turn: nextTurn(), step: 1 });
    const addedOff = await tool('core_handover').execute({ action: 'daily_add', text: 'F12 关闭原文也照清', date: today }, execFor(off.agent));
    assert.equal(addedOff.ok, true);
    const dOff = await runPreStep(h, { agent: off.agent, turn: nextTurn(), step: 1 });
    assert.equal(off.session.events.length, 9, '关闭留原文不影响清理');
    assert.ok(!coreMessageOf(dOff, 'core-B').content[0].text.includes('【清理前 · 最近对话原文】'), '0 = 不留原文');
    await setSettings(h, { compactTailCount: 6, compactTailMaxChars: 1500, injectPerTurn: false });
  });

  /* ───────────────────────── G. 摘要纯函数 / B 注入条件 ───────────────────────── */

  await test('G1. renderHandoverDigest / planCoreInjection：空→不加；待办超 20 条显示提示；digest 只在 startInjected 时附在 B 框内；水位触发的 B 不附', () => {
    assert.equal(renderHandoverDigest({ todos: [], daily: [] }), '');
    assert.equal(renderHandoverDigest({}), '');
    const many = Array.from({ length: 25 }, (_, i) => ({ id: `T${i + 1}`, text: `待做 ${i + 1}` }));
    const dMany = renderHandoverDigest({ todos: many, daily: [{ id: '2026-12-19-09', text: '完成九' }] });
    assert.ok(dMany.includes('待做（25 条）：'));
    assert.equal(dMany.split('\n').filter((l) => l.startsWith('- T')).length, 20);
    assert.ok(dMany.includes('…还有 5 条'));
    assert.ok(dMany.includes('最近完成（2026-12-19，共 1 条）：'));
    assert.ok(dMany.includes('1. [2026-12-19-09] 完成九'));
    assert.equal(renderHandoverDigest({ todos: [many[0]], daily: [] }).includes('最近完成：（无）'), true);
    const noDay = renderHandoverDigest({ todos: [], daily: [{ id: 'x-1', text: '一' }] });
    assert.ok(noDay.includes('待做：（无）'));
    assert.ok(noDay.includes('最近完成（共 1 条）：'), 'id 解析不出日期时用不带日期的标题');
    assert.ok(noDay.includes('1. [x-1] 一'));

    const entries = [
      { id: 'B1', zone: 'B', title: '固定', body: 'B 正文', enabled: true, remind: { atStart: true, watermark: 30 } },
    ];
    const base = { entries, settings: { coreBStart: true, coreBWatermark: true, coreInjectA: true, coreInjectC: true }, sessionId: 's', turn: 1, step: 1, latestCompactionSeq: null, now: '2026-12-19T00:00:00.000Z' };
    const first = planCoreInjection({ ...base, state: null, handoverDigest: '【交接区 · 开场摘要】\n待做：无' });
    assert.equal(first.startInjected, true);
    const b1 = first.messages.find((m) => m.zone === 'B');
    assert.ok(b1.text.includes('【交接区 · 开场摘要】'));
    assert.ok(b1.text.endsWith('</system-reminder>'));
    assert.ok(b1.tokens >= 3);
    // 第二回（同状态、无新 summary）→ 不注 B
    const second = planCoreInjection({ ...base, state: first.state, handoverDigest: '【交接区 · 开场摘要】\n待做：无' });
    assert.equal(second.startInjected, false);
    assert.equal(second.messages.length, 0);
    // 只有水位触发（start 关）→ 有 B 消息但不附 digest
    const wmOnly = planCoreInjection({
      ...base,
      settings: { coreBStart: false, coreBWatermark: true, coreInjectA: true, coreInjectC: true },
      watermarkPercent: 50,
      state: { baselineSeq: null, startAt: null, watermarkNotified: [] },
      handoverDigest: '【交接区 · 开场摘要】\n不该出现',
    });
    assert.equal(wmOnly.startInjected, false);
    const bw = wmOnly.messages.find((m) => m.zone === 'B');
    assert.ok(bw && bw.text.includes('B 正文'));
    assert.ok(!bw.text.includes('不该出现'));
    // 重新 boundary（有更新的 summary seq）→ startInjected 再注并附 digest
    const folded = planCoreInjection({ ...base, state: second.state, latestCompactionSeq: 7, handoverDigest: '【交接区 · 开场摘要】\n待做：有新' });
    assert.equal(folded.startInjected, true);
    assert.ok(folded.messages.find((m) => m.zone === 'B').text.includes('待做：有新'));
  });

  await test('G2. 整链状态机（最终定案）：提醒→写→之后任意 percent（出带/换带）都可清；新带 noteReminder 归零重来；reset 后要重新提醒+写', () => {
    const state = createCompactState();
    const s = remSettings({ compactMode: 'live' });
    // 写先于提醒：noteHandoverWrite 不记
    assert.equal(state.noteHandoverWrite('sess-g2'), false);
    // 带内提醒 → 记 band
    const r = planAuxReminders({ settings: s, watermark: wm(40), step: 1, seen: new Set() });
    assert.equal(r.compactBand, 40);
    state.noteReminder('sess-g2', r.compactBand);
    assert.equal(state.shouldClean('sess-g2', 40, 40), false, '还没写');
    assert.equal(state.noteHandoverWrite('sess-g2'), true);
    assert.equal(state.shouldClean('sess-g2', 41, 40), true);
    assert.equal(state.shouldClean('sess-g2', 45, 40), true, '出带仍可清');
    assert.equal(state.shouldClean('sess-g2', 52, 40), true, '真机场景：51 写、52 出带仍可清');
    assert.equal(state.shouldClean('sess-g2', 71, 40), true, '只是 percent 到了另一带、还没再来提醒 → 仍可清');
    // 新带真的来提醒（noteReminder 新 band）才归零：要重新写
    assert.equal(state.noteReminder('sess-g2', 70), true);
    assert.deepEqual(state.getState('sess-g2'), { remindedBand: 70, handoverWritten: false, pendingBackup: false });
    assert.equal(state.shouldClean('sess-g2', 70, 40), false, '新带提醒后还没写 → false');
    state.reset('sess-g2');
    assert.equal(state.shouldClean('sess-g2', 40, 40), false, 'reset 后要重新提醒+重新写');
    // 收尾带没有 seen 门：mode=off 与 live 都是带内每轮都出，且不再出现旧三档文案
    for (const mode of ['off', 'live']) {
      const settings = remSettings({ compactMode: mode });
      const seen = new Set();
      const t1 = planAuxReminders({ settings, watermark: wm(50), step: 1, seen });
      const t2 = planAuxReminders({ settings, watermark: wm(51), step: 1, seen });
      assert.ok(t1.texts.join('').includes('手头的事写完'));
      assert.equal(t1.compactBand, 50);
      assert.ok(t2.texts.join('').includes('手头的事写完'), `${mode}：带内每轮都说`);
      assert.equal(t2.compactBand, 50);
      assert.equal(hasOld(t1.texts.join('') + t2.texts.join('')), false, `${mode}：不出现旧三档/旧催`);
    }
  });

  await test('G3. 新口径：latestDayDaily 取最大日期那天的全部条目（1.2.3…全列，不截 3 条）；render 渲染当天全部内容（text/moment/span、不截断）', () => {
    // 故意乱序传入：最大日期是 2026-12-20，它的 4 条全取；其它天一条都不取。
    const items = [
      { id: '2026-12-19-01', n: 1, text: '前一天一' },
      { id: '2026-12-20-01', n: 1, text: '最近天一' },
      { id: '2026-12-18-01', n: 1, text: '更早一天' },
      { id: '2026-12-20-02', n: 2, text: '最近天二' },
      { id: '2026-12-19-02', n: 2, text: '前一天二' },
      { id: '2026-12-20-03', n: 3, text: '最近天三' },
      { id: '2026-12-20-04', n: 4, text: '最近天四' },
    ];
    const picked = latestDayDaily(items);
    assert.deepEqual(picked.map((x) => x.id), ['2026-12-20-01', '2026-12-20-02', '2026-12-20-03', '2026-12-20-04'], '最大日期那天的全部 4 条，保持原顺序');
    assert.equal(latestDayDaily([]).length, 0);
    assert.equal(latestDayDaily(null).length, 0);
    assert.equal(latestDayDaily([{ id: 'bad', text: 'x' }]).length, 0);
    assert.equal(latestDayDaily(items).some((x) => x.text.includes('前一天') || x.text.includes('更早')), false);

    // 渲染：编号 1.2.3.4 全列 + 带那一刻/时段 + 长文本不截 200 字
    const longText = `长正文${'甲'.repeat(230)}`;
    const digest = renderHandoverDigest({
      todos: [{ id: 'T1', text: '没做完的' }],
      daily: [
        { id: '2026-12-20-01', n: 1, text: '最近天一', moment: '他说「这个可以」，我想的是接上了', span: '12-19~12-20' },
        { id: '2026-12-20-02', n: 2, text: '最近天二' },
        { id: '2026-12-20-03', n: 3, text: '最近天三', moment: '只有那一刻' },
        { id: '2026-12-20-04', n: 4, text: longText },
      ],
    });
    assert.ok(digest.includes('最近完成（2026-12-20，共 4 条）：'));
    for (let i = 1; i <= 4; i += 1) {
      assert.ok(digest.includes(`${i}. [2026-12-20-0${i}] `), `第 ${i} 条要编号列出`);
    }
    assert.ok(digest.includes('   那一刻：他说「这个可以」，我想的是接上了'));
    assert.ok(digest.includes('   时段：12-19~12-20'));
    assert.ok(digest.includes('   那一刻：只有那一刻'));
    assert.ok(digest.includes(longText), '每日正文不截断（只压换行）');
    assert.ok(!digest.includes('…'), '每日正文没有省略号截断');
    // 换行压平
    const flat = renderHandoverDigest({ todos: [], daily: [{ id: '2026-12-20-01', n: 1, text: '第一行\n第二行', moment: '那一刻\n换行' }] });
    assert.ok(flat.includes('1. [2026-12-20-01] 第一行 第二行'));
    assert.ok(flat.includes('那一刻：那一刻 换行'));
  });

  await test('G4. 收尾提醒自定义文案（接线）：settings.compactReminderText 经 normalize 传给 planAuxReminders → 带内注入「上下文 NN%：<自定义>」代替默认（mode off 也生效）；带外不出现；清空回落默认', async () => {
    await setSettings(h, { compactMode: 'off', compactReminderText: '  自定义收尾：把没做完的写进待办，把做完的写进每日，然后等清。  ', compactBackupDir: '' });
    const saved = (await get(h, '/api/aux/settings')).body.effective;
    assert.equal(saved.compactReminderText, '自定义收尾：把没做完的写进待办，把做完的写进每日，然后等清。', '经 normalize 落盘/生效时 trim');
    const { agent } = newLiveAgent('sess-custom-text');
    h.pressure = 400; // 40%：带 40..41
    const d1 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    const t1 = auxText(d1);
    assert.ok(t1.includes('上下文 40%：自定义收尾：把没做完的写进待办，把做完的写进每日，然后等清。'), `40% 应注入带前缀的自定义文案：${t1}`);
    assert.ok(!t1.includes('手头的事写完'), '自定义文案代替默认（不叠加默认）');
    h.pressure = 410; // 41%：同带 → 每轮都提醒，百分比是当前水位
    const d2 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(auxText(d2).includes('上下文 41%：自定义收尾：把没做完的写进待办，把做完的写进每日，然后等清。'));
    h.pressure = 450; // 45%：空档，不在带
    const d3 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.ok(!auxText(d3).includes('自定义收尾'), '带外不出现自定义文案');
    assert.ok(!auxText(d3).includes('手头的事写完'));
    // 清空 → 回落默认文案（同一个会话）
    await setSettings(h, { compactReminderText: '' });
    h.pressure = 400;
    const d4 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    const t4 = auxText(d4);
    assert.ok(t4.includes('上下文 40%：该收尾了——手头的事写完'), `清空后回默认：${t4}`);
    assert.ok(!t4.includes('自定义收尾'));
    // 自定义文案不改变判定：mode=off 下写每日后仍不清
    const added = await tool('core_handover').execute({ action: 'daily_add', text: '自定义文案模式测试', date: today }, execFor(agent));
    const d5 = await runPreStep(h, { agent, turn: nextTurn(), step: 1 });
    assert.equal(agent.session.events.length, 5, 'mode=off：自定义文案不影响清不清（不清）');
    assert.equal(existsSync(bkGz(added.item.id, 'sess-custom-text')), false);
    assert.ok(auxText(d5).includes('手头的事写完'), 'mode=off 带内每轮提醒照旧');
  });

  h.dispose();
} finally {
  process.env.USERPROFILE = oldProfile;
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`PASS ${passed}`);
