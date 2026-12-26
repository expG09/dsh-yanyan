/**
 * 中国法定节假日（放假日期）与「高峰时段」判断（2026-12-24）。
 *
 * 高峰时段（owner 定）：北京时间（Asia/Shanghai，UTC+8，无夏令时）
 *   周一至周五、且不是中国法定节假日：09:00–12:00、14:00–18:00。
 *   其余全部算空闲：周末、节假日全天、两个时段之外的钟点。
 * 端点：左闭右开 —— 09:00 起算高峰，12:00 起不算；14:00 起算，18:00 起不算。
 * 调休上班的周末仍按周末算（只看周几，不看是否调休）。
 *
 * 数据来源：国务院办公厅关于 2026 年、2027 年部分节假日安排的通知
 * （gov.cn 政策文件库；2026 年 11-04 发布，2027 年 11-05 发布）。
 * 列的是「放假调休」的日期区间。
 * 只收录了 2026–2027：表外的年份只认周末和钟点，不认节假日；
 * 新的一年放假安排出来后要往表里补。
 */

/** [开始, 结束]（含两端），北京时间日期 YYYY-MM-DD。 */
export const CHINA_HOLIDAY_RANGES = Object.freeze([
  // 2026（国办发明电〔2025〕7号）
  ['2026-01-01', '2026-01-03'], // 元旦
  ['2026-02-15', '2026-02-23'], // 春节
  ['2026-04-04', '2026-04-06'], // 清明节
  ['2026-05-01', '2026-05-05'], // 劳动节
  ['2026-06-19', '2026-06-21'], // 端午节
  ['2026-09-25', '2026-09-27'], // 中秋节
  ['2026-10-01', '2026-10-07'], // 国庆节
  // 2027（国办发明电〔2026〕10号）
  ['2027-01-01', '2027-01-03'], // 元旦
  ['2027-02-05', '2027-02-13'], // 春节
  ['2027-04-03', '2027-04-05'], // 清明节
  ['2027-05-01', '2027-05-05'], // 劳动节
  ['2027-06-09', '2027-06-09'], // 端午节
  ['2027-09-15', '2027-09-15'], // 中秋节
  ['2027-10-01', '2027-10-07'], // 国庆节
]);

/** 把 YYYY-MM-DD 转成 UTC 零点的毫秒数（只做日期算术，不涉时区）。 */
function dayMs(dateText) {
  const [y, m, d] = dateText.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/** 所有放假日期的集合（YYYY-MM-DD）。 */
export const CHINA_HOLIDAYS = (() => {
  const set = new Set();
  for (const [from, to] of CHINA_HOLIDAY_RANGES) {
    const end = dayMs(to);
    for (let t = dayMs(from); t <= end; t += 86_400_000) {
      set.add(new Date(t).toISOString().slice(0, 10));
    }
  }
  return set;
})();

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

/** 把一个时间点换算成北京时间（UTC+8）的各个字段；不依赖宿主时区。 */
export function beijingParts(atMs) {
  const d = new Date(atMs + BEIJING_OFFSET_MS);
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  const da = d.getUTCDate();
  const date = `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
  return {
    date,
    weekday: d.getUTCDay(), // 0 = 周日 … 6 = 周六
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

/** 北京时间这一天的日期是不是在放假表里。 */
export function isChinaHoliday(atMs) {
  return CHINA_HOLIDAYS.has(beijingParts(atMs).date);
}

/** 这个时间点是不是高峰时段。 */
export function isPeakHour(atMs) {
  const { date, weekday, minutes } = beijingParts(atMs);
  if (weekday === 0 || weekday === 6) return false;
  if (CHINA_HOLIDAYS.has(date)) return false;
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60);
}
