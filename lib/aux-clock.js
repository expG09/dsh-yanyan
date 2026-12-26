/**
 * aux-clock（M8 从 index.js 搬出）：
 *   - 本地时间工具：buildFormatter / localDayInfo（提醒、doctor 也共用）；
 *   - 时钟：按 clockIntervalHours 往 clockFile 追加 `YYYY-MM-DD HH:mm[ 上下文 NN%]`，
 *     进程启动先补一行，设置里的间隔改了下一拍按新间隔走。
 *
 * 换会话提醒（rotate）已整体移除（不再注入、不再写「该换会话」标记行、设置字段与状态字段都已删除）；
 * lastMemoryReminderDay 仍由 aux-state 原样读写。
 *
 * 模块开关 `aux-clock` 关掉时：定时器还在（可热开），但 tick 直接返回、不写任何时钟行。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { moduleEnabled } from './settings.js';

/** 小时数转定时器毫秒；normalize 后已经保证落在 1–168，这里再兜一道。 */
export function intervalMsOf(hours) {
  const value = Number(hours);
  return (Number.isFinite(value) && value > 0 ? value : 1) * 3600 * 1000;
}

/** 两段式本地时间：['2026-11-18', '08:50']；格式化器不可用时为 null。 */
export function buildFormatter(timeZone) {
  const options = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  };
  try {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone });
  } catch {
    // timeZone 无效时回落到进程所在时区，和以前的处理一致
    try {
      return new Intl.DateTimeFormat('en-US', options);
    } catch {
      return null;
    }
  }
}

/** 按 timeZone 取本地日期 `YYYY-MM-DD` 与周几（0=周日；-1=拿不到）。 */
export function localDayInfo(nowMs, timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
    });
    const parts = fmt.formatToParts(new Date(nowMs));
    const get = (type) => parts.find((part) => part.type === type)?.value ?? '';
    const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      key: `${get('year')}-${get('month')}-${get('day')}`,
      weekday: weekdayMap[get('weekday')] ?? -1,
    };
  } catch {
    const d = new Date(nowMs);
    return {
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      weekday: d.getDay(),
    };
  }
}

/**
 * @param {object} options
 * @param {() => object} options.getSettings 返回当前生效设置（热更新由调用方负责）
 * @param {number} options.initialHours 构造时的 clockIntervalHours（避免构造期回调）
 */
export function createAuxClock({ getSettings, initialHours }) {
  /** 定时器句柄与当前间隔；间隔改了要重建定时器，保存后下一拍就按新频率走。 */
  let clockTimer = null;
  let clockIntervalMs = intervalMsOf(initialHours);
  /** 最近一次读到的水位，供时钟行使用；没读到就写纯时间。 */
  let lastPercent = null;

  /** 时间格式化器按 timeZone 缓存；时区改了才重建。 */
  let formatter = null;
  let formatterZone = null;

  function localParts(timeZone) {
    if (formatterZone !== timeZone) {
      formatterZone = timeZone;
      formatter = buildFormatter(timeZone);
    }
    if (formatter === null) return null;
    const parts = formatter.formatToParts(new Date());
    const at = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return [`${at.year}-${at.month}-${at.day}`, `${at.hour}:${at.minute}`];
  }

  /**
   * 追加一行时钟；写失败（目录、权限、格式化器缺失）静默跳过。
   * 模块开关关掉时直接返回，不写任何行。
   */
  function clockTick() {
    const settings = getSettings();
    if (!moduleEnabled(settings, 'aux-clock')) return;
    const clockFile = settings.clockFile;
    if (!clockFile) return;
    const parts = localParts(settings.timeZone);
    if (parts === null) return;
    const suffix = lastPercent === null ? '' : ` 上下文 ${lastPercent}%`;
    try {
      mkdirSync(dirname(clockFile), { recursive: true });
      appendFileSync(clockFile, `${parts[0]} ${parts[1]}${suffix}\n`, 'utf8');
    } catch {
      // 时钟写失败不影响会话
    }
  }

  /** 间隔变了就重建定时器；还没建（启动阶段）就只记下新间隔。 */
  function syncClockTimer() {
    const nextMs = intervalMsOf(getSettings().clockIntervalHours);
    if (nextMs === clockIntervalMs) return;
    clockIntervalMs = nextMs;
    if (clockTimer === null) return;
    clearInterval(clockTimer);
    clockTimer = setInterval(clockTick, clockIntervalMs);
    clockTimer.unref?.();
  }

  function setLastPercent(percent) {
    lastPercent = percent;
  }

  function getLastPercent() {
    return lastPercent;
  }

  /** 注册时钟定时器（进程起来先补一行，之后按间隔写）。 */
  function start(ctx) {
    ctx.effect(() => {
      // 进程起来先补一行：上次关机期间的空白在这里收口
      clockTick();
      clockIntervalMs = intervalMsOf(getSettings().clockIntervalHours);
      clockTimer = setInterval(clockTick, clockIntervalMs);
      // 别让这个定时器单独吊住宿主进程
      clockTimer.unref?.();
      return () => {
        if (clockTimer !== null) {
          clearInterval(clockTimer);
          clockTimer = null;
        }
      };
    }, 'aux: 时钟定时器');
  }

  return { tick: clockTick, syncClockTimer, setLastPercent, getLastPercent, start };
}
