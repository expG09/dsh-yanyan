/**
 * 压缩 · 会话原文备份（M10）。
 *
 * 原文来源：`await session.readEvents(fromSeq, toSeq)`（DSH 0.3.0-rc.4 的 Session 公开接口，
 * 返回冻结的事件数组，含注入消息 / 工具调用与结果 / compaction 日志；不含本轮未提交的触发消息）。
 * 写入：`<backupDir>/<backupId>.jsonl.gz`（每行一个事件 JSON，gzip）+ `<backupId>.meta.json`。
 * `backupId = <handoverId>__<sessionId 前 8 位>`（M10 反馈修订：防多会话同日撞名；meta 里仍记全
 * sessionId 与原始 handoverId；每日条目的 `backup` 字段存完整 backupId）。
 * 2026-12-20 修订（M16）：DSH 的 sessionId 带 `session-` 前缀，直接 slice(0,8) 只取到 `session-`，
 * 所有会话后缀一样。先剥掉这个前缀再取前 8 位（如 session-af794dde-… → af794dde）；不带前缀的
 * 旧式 id 照旧取前 8 位。
 *
 * 约束（按 M10 文档）：
 *   - 增量：fromSeq = 上次成功清理前的 seq（无则 0），toSeq = 本次 pre-step 开始时的 session.seq；
 *     readEvents 是半开区间 [fromSeq, toSeq)，所以正好覆盖 fromSeq .. toSeq-1 的事件；
 *   - 原子写：先写 tmp 再 rename；备份落盘成功才返回，调用方才能动会话；
 *   - 备份不删：同一 backupId 目标已存在时——
 *       · 若 meta 与本次范围完全一致（同 session/fromSeq/toSeq/handoverId），视为上次「备份成功、
 *         apply 失败」的重试，直接复用（不重写）；
 *       · 否则抛错，不覆盖已有备份（宁可这轮不清，也不丢旧备份）；
 *   - 备份目录不存在会自动建。
 *
 * 本模块不 import 任何 @deepseek-ai 包；只用 node 内置模块。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

/**
 * 某份备份的 backupId：`<handoverId>__<sessionId 前 8 位>`。
 * handoverId 形如 `2026-12-19-12`（本会话最近一次写成功的每日条目 id）；sessionId 非空。
 */
export function backupIdFor(handoverId, sessionId) {
  if (typeof handoverId !== 'string' || !/^\d{4}-\d{2}-\d{2}-\d+$/.test(handoverId)) {
    throw new Error(`handoverId 非法: ${String(handoverId)}（形如 2026-12-19-12）`);
  }
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionId 不能为空');
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId;
  const suffixSource = bare === '' ? sessionId : bare;
  return `${handoverId}__${suffixSource.slice(0, 8)}`;
}

/** 某份备份的两个落盘路径（第二个参数是 backupId，不是 handoverId）。 */
export function backupPaths(backupDir, backupId) {
  return {
    gz: join(backupDir, `${backupId}.jsonl.gz`),
    meta: join(backupDir, `${backupId}.meta.json`),
  };
}

/** 事件数组 → JSONL 文本（每条一行，末尾换行；不接收空数组：空增量没有备份意义）。 */
export function serializeEventsJsonl(events) {
  return `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
}

function tmpPathFor(file) {
  return `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
}

function cleanup(files) {
  for (const file of files) {
    try {
      unlinkSync(file);
    } catch {
      /* 清理失败不掩盖原始异常 */
    }
  }
}

/** 检查事件数组是否正好连续覆盖 [fromSeq, toSeq)。 */
function assertEventRange(events, fromSeq, toSeq) {
  if (!Number.isInteger(fromSeq) || !Number.isInteger(toSeq) || fromSeq < 0 || toSeq < fromSeq) {
    throw new Error(`备份范围非法: [${String(fromSeq)}, ${String(toSeq)})`);
  }
  if (!Array.isArray(events)) throw new Error('备份事件不是数组');
  const expected = toSeq - fromSeq;
  if (expected === 0) throw new Error(`备份范围为空（${fromSeq}..${toSeq}），没有可备份的事件`);
  if (events.length !== expected) {
    throw new Error(`备份事件数不符: 实际 ${events.length}，应为 ${expected}（${fromSeq}..${toSeq}）`);
  }
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (event === null || typeof event !== 'object' || event.seq !== fromSeq + i) {
      throw new Error(`备份事件 seq 不连续: 第 ${i} 条应是 ${fromSeq + i}，实际 ${String(event?.seq)}`);
    }
  }
}

/**
 * 写一份备份（不做 readEvents，I/O 全在这）。
 *
 * @param {object} input
 * @param {string} input.backupDir 备份目录
 * @param {string} input.handoverId 本会话最近一次写成功的每日条目 id
 * @param {string} input.sessionId
 * @param {number} input.fromSeq 含
 * @param {number} input.toSeq 不含
 * @param {Array<object>} input.events 必须正好是 [fromSeq, toSeq) 的事件
 * @param {number|string} [input.now] 时间（默认 Date.now()）
 * @returns {{meta: object, reused: boolean, paths: {gz: string, meta: string}}}
 */
export function writeBackup({ backupDir, handoverId, sessionId, fromSeq, toSeq, events, now = Date.now() }) {
  if (typeof backupDir !== 'string' || backupDir.trim() === '') throw new Error('备份目录不能为空');
  if (typeof handoverId !== 'string' || !/^\d{4}-\d{2}-\d{2}-\d+$/.test(handoverId)) {
    throw new Error(`handoverId 非法: ${String(handoverId)}（形如 2026-12-19-12）`);
  }
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionId 不能为空');
  assertEventRange(events, fromSeq, toSeq);

  const backupId = backupIdFor(handoverId, sessionId);
  const paths = backupPaths(backupDir, backupId);
  const existingBoth = existsSync(paths.gz) && existsSync(paths.meta);
  if (existingBoth) {
    // 上次备份已成功（可能是备份成功后 apply 失败的重试）：同范围就复用；不同就拒绝覆盖。
    let existing = null;
    try {
      existing = JSON.parse(readFileSync(paths.meta, 'utf8'));
    } catch {
      existing = null;
    }
    if (
      existing !== null &&
      existing.backupId === backupId &&
      existing.sessionId === sessionId &&
      existing.fromSeq === fromSeq &&
      existing.toSeq === toSeq &&
      existing.handoverId === handoverId
    ) {
      return { meta: existing, reused: true, paths };
    }
    throw new Error(`备份已存在且范围不同，拒绝覆盖: ${paths.gz}`);
  }

  const createdAt = new Date(typeof now === 'number' ? now : Date.parse(String(now))).toISOString();
  const jsonl = serializeEventsJsonl(events);
  const gzBuffer = gzipSync(Buffer.from(jsonl, 'utf8'));
  const meta = {
    backupId,
    sessionId,
    fromSeq,
    toSeq,
    handoverId,
    createdAt,
    events: events.length,
    bytes: gzBuffer.length,
  };
  const metaText = `${JSON.stringify(meta, null, 2)}\n`;

  mkdirSync(backupDir, { recursive: true });
  const tmpGz = tmpPathFor(paths.gz);
  const tmpMeta = tmpPathFor(paths.meta);
  try {
    writeFileSync(tmpGz, gzBuffer);
    writeFileSync(tmpMeta, metaText, 'utf8');
    renameSync(tmpGz, paths.gz);
    renameSync(tmpMeta, paths.meta);
  } catch (error) {
    cleanup([tmpGz, tmpMeta]);
    throw error;
  }
  return { meta, reused: false, paths };
}

/**
 * 会话备份器：读原文 → 写 gz + meta。
 */
export function createCompactBackup({ diag = () => {} } = {}) {
  /**
   * @param {object} input
   * @param {any} input.session 活着的 DSH Session（需要 readEvents）
   * @param {string} input.sessionId
   * @param {number} input.fromSeq
   * @param {number} input.toSeq
   * @param {string} input.handoverId
   * @param {string} input.backupDir
   * @param {number|string} [input.now]
   * @returns {Promise<{meta: object, reused: boolean, paths: {gz: string, meta: string}}>}
   */
  async function backupSession({ session, sessionId, fromSeq, toSeq, handoverId, backupDir, now }) {
    if (!session || typeof session.readEvents !== 'function') {
      throw new Error('会话不支持 readEvents，无法备份原文');
    }
    if (typeof backupDir !== 'string' || backupDir.trim() === '') throw new Error('备份目录不能为空');
    if (typeof handoverId !== 'string' || !/^\d{4}-\d{2}-\d{2}-\d+$/.test(handoverId)) {
      throw new Error(`handoverId 非法: ${String(handoverId)}（形如 2026-12-19-12）`);
    }
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionId 不能为空');
    if (!Number.isInteger(fromSeq) || !Number.isInteger(toSeq) || fromSeq < 0 || toSeq < fromSeq) {
      throw new Error(`备份范围非法: [${String(fromSeq)}, ${String(toSeq)})`);
    }
    // 先把范围合法性/重试复用判掉，避免无谓 I/O。
    const backupId = backupIdFor(handoverId, sessionId);
    const paths = backupPaths(backupDir, backupId);
    if (existsSync(paths.gz) && existsSync(paths.meta)) {
      let existing = null;
      try {
        existing = JSON.parse(readFileSync(paths.meta, 'utf8'));
      } catch {
        existing = null;
      }
      if (
        existing !== null &&
        existing.backupId === backupId &&
        existing.sessionId === sessionId &&
        existing.fromSeq === fromSeq &&
        existing.toSeq === toSeq &&
        existing.handoverId === handoverId
      ) {
        diag(`core compact backup reused backupId=${backupId} fromSeq=${fromSeq} toSeq=${toSeq}`);
        return { meta: existing, reused: true, paths };
      }
      throw new Error(`备份已存在且范围不同，拒绝覆盖: ${paths.gz}`);
    }
    const events = await session.readEvents(fromSeq, toSeq);
    const result = writeBackup({ backupDir, handoverId, sessionId, fromSeq, toSeq, events, now });
    diag(`core compact backup ok backupId=${backupId} fromSeq=${fromSeq} toSeq=${toSeq} events=${events.length} bytes=${result.meta.bytes} reused=${result.reused}`);
    return result;
  }

  return { backupSession };
}
