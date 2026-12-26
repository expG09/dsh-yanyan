/**
 * doctor 模块（M8 从 index.js 搬出）：每日核心检查的 wiring —— 定时器、runNow、pre-step 提醒。
 * 纯检查逻辑仍在 lib/core-doctor.js。
 *
 * 模块开关 `doctor` 关掉时：定时器到点不跑检查（不写 doctor.log）、pre-step 不注入提醒；
 * 路由 /api/aux/core/doctor 由 core-api 返回 disabled。打开后下一次定时/调用照常。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { coreDirOf } from './settings.js';
import { renderDoctorReminder, runCoreDoctor, startCoreDoctorTimer } from './core-doctor.js';
import { localDayInfo } from './aux-clock.js';

/**
 * @param {object} deps
 * @param {(msg: string) => void} deps.diag
 * @param {object} deps.stateStore aux-state 的 store（读写 lastCoreDoctorReminderDay）
 * @param {() => object} deps.getSettings 当前生效设置（热更新）
 */
export function createAuxDoctor({ diag, stateStore, getSettings }) {
  /** 最近一次核心检查结果（定时器 / API 触发都可能更新；pre-step 只读它，不现场跑）。 */
  let lastDoctorResult = null;
  /** 核心检查有未解决问题时，上次注入提醒的本地日期（YYYY-MM-DD，持久化在 state 里）。 */
  let lastCoreDoctorReminderDay = stateStore.read().lastCoreDoctorReminderDay;
  /** 核心检查日志固定写在用户数据目录（跟 aux-debug.log 一起，不随 coreDir 走）。 */
  const doctorLogFile = join(homedir(), '.dsh', 'aux', 'doctor.log');

  /**
   * 立刻跑一遍核心检查并写 doctor.log（M5）。任何异常都收成一条 problem，
   * 不让定时器 / 接口 / 会话因检查本身崩掉。
   */
  function runNow() {
    const settings = getSettings();
    const dir = coreDirOf(settings);
    let result;
    try {
      result = runCoreDoctor({ dir, logFile: doctorLogFile, now: new Date() });
    } catch (err) {
      result = {
        ok: false,
        at: new Date().toISOString(),
        dir,
        counts: {},
        fixed: [],
        problems: [{ code: 'doctor_crashed', message: `检查本身出错：${String(err?.message ?? err)}` }],
        warnings: [],
        logFile: doctorLogFile,
        logWritten: false,
      };
    }
    lastDoctorResult = result;
    diag(
      `core doctor ok=${result.ok} problems=${result.problems.length} fixed=${result.fixed.length} log=${doctorLogFile}`,
    );
    return result;
  }

  /**
   * pre-step 用：最近一次检查仍有问题，且今天（settings.timeZone）还没提醒过 → 返回要注入的文本，
   * 并记下今天的日期（持久化进 aux-state.json，重启也不重复）。一天一次，不刷屏。
   */
  function takeReminder(settings) {
    if (!lastDoctorResult || lastDoctorResult.ok) return null;
    const problems = Array.isArray(lastDoctorResult.problems) ? lastDoctorResult.problems : [];
    if (problems.length === 0) return null;
    const today = localDayInfo(Date.now(), settings.timeZone).key;
    if (lastCoreDoctorReminderDay === today) return null;
    lastCoreDoctorReminderDay = today;
    stateStore.write({ ...stateStore.read(), lastCoreDoctorReminderDay: today });
    return renderDoctorReminder(lastDoctorResult);
  }

  /**
   * 挂定时器：启动后延迟 15s 跑第一次，之后每 24h 一次；unref 不单独吊住宿主进程。
   * run 里先看模块开关（关着就什么都不做），这样打开开关不用重启。
   */
  function start(ctx, isEnabled) {
    ctx.effect(() => {
      const stop = startCoreDoctorTimer({
        run: () => {
          if (!isEnabled()) return undefined;
          return runNow();
        },
        onError: (err) => diag(`core doctor timer error ${String(err?.message ?? err)}`),
      });
      return stop;
    }, 'aux: 核心每日检查');
  }

  return { runNow, takeReminder, start };
}
