import { calendarMs } from "./stats";

export function pad(n: number) {
  return n.toString().padStart(2, "0");
}

export function toISO(d: Date) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function rangeFor(view: string, d: Date) {
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (view === "day") return [start, new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)];
  if (view === "week") {
    const monday = new Date(start);
    monday.setDate(monday.getDate() - monday.getDay() + (monday.getDay() === 0 ? -6 : 1));
    return [monday, new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7)];
  }
  return [new Date(d.getFullYear(), d.getMonth(), 1), new Date(d.getFullYear(), d.getMonth() + 1, 1)];
}

export function esc(s: string) {
  const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return s.replace(/[&<>"']/g, (c) => map[c]);
}

/** 返回第 i 个柱子的时间窗口 [sMs, eMs) 与显示标签。 */
export function bucketWindow(view: string, i: number, start: Date) {
  if (view === "day") {
    const sMs = calendarMs(start) + i * 3600000;
    return { sMs, eMs: sMs + 3600000, label: `${pad(i)}:00–${pad(i)}:59` };
  }
  const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
  const sMs = calendarMs(start) + i * 86400000;
  const wd = ["日", "一", "二", "三", "四", "五", "六"];
  const label =
    view === "week" ? `${d.getMonth() + 1}月${d.getDate()}日 周${wd[d.getDay()]}` : `${d.getMonth() + 1}月${d.getDate()}日`;
  return { sMs, eMs: sMs + 86400000, label };
}

export function fmtDuration(seconds: number) {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m ${pad(sec)}s`;
  if (m > 0) return `${m}m ${pad(sec)}s`;
  return `${sec}s`;
}

export function fmtShort(seconds: number) {
  const s = Math.round(seconds);
  if (s >= 3600) return `${(s / 3600).toFixed(1)}h`;
  const m = Math.floor(s / 60);
  return m >= 1 ? `${m}m` : "<1m";
}

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

/** 顶部日期主标签：日=YYYY年MM月DD日；周=周一至周日（跨年时结束日期补年份）；月=YYYY年MM月。 */
export function dateLabel(view: string, d: Date) {
  if (view === "day") return `${d.getFullYear()}年${pad(d.getMonth() + 1)}月${pad(d.getDate())}日`;
  if (view === "week") {
    const [monday] = rangeFor("week", d);
    const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
    const end =
      monday.getFullYear() === sunday.getFullYear()
        ? `${pad(sunday.getMonth() + 1)}月${pad(sunday.getDate())}日`
        : `${sunday.getFullYear()}年${pad(sunday.getMonth() + 1)}月${pad(sunday.getDate())}日`;
    return `${monday.getFullYear()}年${pad(monday.getMonth() + 1)}月${pad(monday.getDate())}日 - ${end}`;
  }
  return `${d.getFullYear()}年${pad(d.getMonth() + 1)}月`;
}

/**
 * 所选周期是不是“现在”所在的周期。
 * 按周期区间比较，不按日期大小：当前周里选未来一天仍是“本周”，当前月里选其他日仍是“本月”。
 */
export function isCurrentPeriod(view: string, d: Date, now: Date = new Date()) {
  if (view === "day") {
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  }
  if (view === "week") return rangeFor("week", d)[0].getTime() === rangeFor("week", now)[0].getTime();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
}

/** 日期副标题：日=星期X（保留星期信息）；周/月=当前周期“本周/本月”，历史周期“所选周/所选月”。 */
export function periodSub(view: string, d: Date, now: Date = new Date()) {
  if (view === "day") return WEEKDAYS[d.getDay()];
  const current = isCurrentPeriod(view, d, now);
  if (view === "week") return current ? "本周" : "所选周";
  return current ? "本月" : "所选月";
}

/** 图表副标题：与日期副标题同源（都从 isCurrentPeriod 推出来），避免两处判断分叉。 */
export function chartSub(view: string, d: Date, now: Date = new Date()) {
  if (view === "day") return "逐小时分布";
  const current = isCurrentPeriod(view, d, now);
  if (view === "week") return current ? "每日 · 本周" : "每日 · 所选周";
  return current ? "每日 · 本月" : "每日 · 所选月";
}

/** 历史周期按完整天数算日均，本周和本月只算到今天。 */
export function cardPeriods(date: Date, now: Date) {
  const day = isCurrentPeriod("day", date, now) ? "今日使用" : `${date.getMonth() + 1}月${date.getDate()}日使用`;
  const week = isCurrentPeriod("week", date, now);
  const month = isCurrentPeriod("month", date, now);
  return {
    day: { name: day, days: 1 },
    week: { name: week ? "本周使用" : "所选周使用", days: week ? now.getDay() || 7 : 7 },
    month: {
      name: month ? "本月使用" : "所选月使用",
      days: month ? now.getDate() : new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate(),
    },
  };
}
