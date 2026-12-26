/**
 * aux 的状态文件读写：
 *   - `~/.dsh/aux-state.json`：lastMemoryReminderDay / lastCoreDoctorReminderDay / coreB。
 *     `lastRotateReminderAt`（换会话提醒）已彻底移除：旧文件里残留的该键读取时忽略、写回时不再写出
 *     （`lastMemoryReminderDay` 仍原样保留）。
 *   - `~/.dsh/aux/handover-filled.json`：per-session 的「交接已填」时间戳（6 小时宽限用）。
 *
 * 模块开关 `aux-state` 关掉时：读按空状态、写直接返回 false（文件不读不写），
 * 其它模块照常跑（依赖它的功能退化为内存态/不记状态）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { normalizeCoreBStore } from './core-inject.js';

/**
 * 状态文件：`%USERPROFILE%\.dsh\aux-state.json`。
 *
 * 这个文件只放状态、不放用户设置（设置永远在 aux-settings.json）。读不到、写不进
 * 都不许影响会话：读失败当「从没提醒过」，写失败吞掉，宿主另有内存兜底。
 */
export function makeStateStore(file, { isEnabled = () => true } = {}) {
  const empty = () => ({
    lastMemoryReminderDay: null,
    lastCoreDoctorReminderDay: null,
    coreB: {},
  });

  /**
   * 返回 `{ lastMemoryReminderDay, lastCoreDoctorReminderDay, coreB }`。
   * 前两个值要么是字符串要么是 null；coreB 是 `sessionId → B 区注入状态`（M2 加，坏项丢掉）。
   * lastCoreDoctorReminderDay 是 M5 的「核心检查问题提醒」最后一次注入的本地日期。
   * 旧文件里的 `lastRotateReminderAt` 被忽略（不再出现在返回对象里）。
   */
  function read() {
    if (!isEnabled()) return empty();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return empty();
      }
      const day = parsed.lastMemoryReminderDay;
      const doctorDay = parsed.lastCoreDoctorReminderDay;
      return {
        lastMemoryReminderDay: typeof day === 'string' ? day : null,
        lastCoreDoctorReminderDay: typeof doctorDay === 'string' ? doctorDay : null,
        coreB: normalizeCoreBStore(parsed.coreB),
      };
    } catch {
      return empty();
    }
  }

  /** 写回状态；成功返回 true，失败 false（不抛）。coreB 只留规整后的已知字段。 */
  function write(state) {
    if (!isEnabled()) return false;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const body = {
        lastMemoryReminderDay: state.lastMemoryReminderDay ?? null,
        lastCoreDoctorReminderDay:
          typeof state.lastCoreDoctorReminderDay === 'string' ? state.lastCoreDoctorReminderDay : null,
        coreB: normalizeCoreBStore(state.coreB),
      };
      writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  return { read, write };
}

/** 「本会话的交接段最后一次被检测到已填」的时间戳；用来做 6 小时宽限。 */
export function makeFilledStore(file, { isEnabled = () => true } = {}) {
  function readAll() {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {
    get(sessionId) {
      if (!isEnabled()) return 0;
      const all = readAll();
      const v = all[sessionId];
      return Number.isFinite(v) ? v : 0;
    },
    set(sessionId, at) {
      if (!isEnabled()) return;
      try {
        const all = readAll();
        all[sessionId] = at;
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, 'utf8');
      } catch {
        /* 记不上就退回"没有记录"，最多多催一次 */
      }
    },
  };
}
