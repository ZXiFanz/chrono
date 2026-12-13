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
