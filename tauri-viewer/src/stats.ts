// 统计核心纯函数：无 DOM、无 Tauri 依赖，可独立单测。
// 日/周/月的聚合、跨午夜按比例分摊都在这里。

export type UsageRow = {
  process_name: string;
  started_at: string;
  ended_at: string;
  duration_s: number;
  started_ms?: number;
  ended_ms?: number;
};

export type Totals = Record<string, number>;

// SQLite stores local timestamps without offsets. Encode the clock readings on a
// uniform calendar so a DST change cannot skip or repeat an hour of the chart.
function parseISOToMs(s: string) {
  const y = Number(s.slice(0, 4));
  const mo = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  const h = Number(s.slice(11, 13));
  const mi = Number(s.slice(14, 16));
  const se = Number(s.slice(17, 19));
  return Date.UTC(y, mo - 1, d, h, mi, se);
}

export function calendarMs(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(),
    date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds());
}

export function prepareRows(rows: UsageRow[]): UsageRow[] {
  return rows.map((row) => {
    const [started_ms, ended_ms] = rowTimes(row);
    return { ...row, started_ms, ended_ms };
  });
}

export function rowTimes(row: UsageRow) {
  const started_ms = row.started_ms ?? parseISOToMs(row.started_at);
  let ended_ms = row.ended_ms ?? parseISOToMs(row.ended_at);
  if (ended_ms <= started_ms) ended_ms = started_ms + Math.max(row.duration_s, 1) * 1000;
  return [started_ms, ended_ms] as const;
}

export function allocate(rows: UsageRow[], start: Date, end: Date): Totals {
  return allocateWindow(rows, calendarMs(start), calendarMs(end));
}

export function allocateWindow(rows: UsageRow[], startMs: number, endMs: number): Totals {
  const totals: Totals = Object.create(null);
  for (const row of rows) {
    if (row.duration_s <= 0) continue;
    const [s, e] = rowTimes(row);
    const overlapStart = Math.max(s, startMs);
    const overlapEnd = Math.min(e, endMs);
    if (overlapEnd <= overlapStart) continue;
    const ratio = (overlapEnd - overlapStart) / (e - s);
    totals[row.process_name] = (totals[row.process_name] || 0) + row.duration_s * ratio;
  }
  return totals;
}

/** 把时间段按“自然小时”切分累加，返回 24 个桶（秒）。 */
export function hourBuckets(rows: UsageRow[], start: Date, end: Date): number[] {
  const buckets = new Array(24).fill(0);
  const startMs = calendarMs(start);
  const endMs = calendarMs(end);
  const hourMs = 3600000;
  for (const row of rows) {
    if (row.duration_s <= 0) continue;
    const [rowStart, rowEnd] = rowTimes(row);
    const s = Math.max(rowStart, startMs);
    const e = Math.min(rowEnd, endMs);
    if (e <= s) continue;
    const secondsPerMs = row.duration_s / (rowEnd - rowStart);
    let current = s;
    while (current < e) {
      const hour = new Date(current).getUTCHours();
      const next = Math.min(e, (Math.floor(current / hourMs) + 1) * hourMs);
      buckets[hour] += (next - current) * secondsPerMs;
      current = next;
    }
  }
  return buckets;
}

/** 把时间段按天切分累加，返回每天一个桶（秒），长度 = 区间天数。 */
export function dayBuckets(rows: UsageRow[], start: Date, end: Date): number[] {
  const dayStartMs = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const startMs = calendarMs(start);
  const endMs = calendarMs(end);
  const dayCount = Math.round((endMs - dayStartMs) / 86400000);
  const buckets = new Array(dayCount).fill(0);
  for (const row of rows) {
    if (row.duration_s <= 0) continue;
    const [rowStart, rowEnd] = rowTimes(row);
    const s = Math.max(rowStart, startMs);
    const e = Math.min(rowEnd, endMs);
    if (e <= s) continue;
    const secondsPerMs = row.duration_s / (rowEnd - rowStart);
    const i0 = Math.floor((s - dayStartMs) / 86400000);
    const i1 = Math.floor((e - dayStartMs) / 86400000);
    for (let i = Math.max(0, i0); i <= Math.min(dayCount - 1, i1); i++) {
      const ds = Math.max(s, dayStartMs + i * 86400000);
      const de = Math.min(e, dayStartMs + (i + 1) * 86400000);
      if (de > ds) buckets[i] += (de - ds) * secondsPerMs;
    }
  }
  return buckets;
}

export type TrendDay = { date: Date; seconds: number };

/**
 * 「最近 days 天、含今天」的查询窗口：[今天-(days-1) 的 00:00, 明天 00:00)。
 * 用本机钟面构造，不做时区换算，与 dayBuckets 的日界一致。
 */
export function trendWindow(days: number, today = new Date()) {
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  return [start, end] as const;
}

/**
 * 单个应用最近 days 天的每日用时（秒），最后一天是今天。
 * 只统计 process_name 完全相同的行；没有记录的那天给 0，不跳过。
 */
export function dailyTrend(rows: UsageRow[], name: string, days: number, today = new Date()): TrendDay[] {
  const [start, end] = trendWindow(days, today);
  const mine = rows.filter((row) => row.process_name === name);
  return dayBuckets(mine, start, end).map((seconds, i) => ({
    date: new Date(start.getFullYear(), start.getMonth(), start.getDate() + i),
    seconds,
  }));
}

