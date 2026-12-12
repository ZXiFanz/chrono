import { describe, expect, it } from "vitest";
import {
  allocate,
  allocateWindow,
  calendarMs,
  dailyTrend,
  dayBuckets,
  hourBuckets,
  prepareRows,
  trendWindow,
} from "./stats";

// 窗口：2026-08-03 00:00 ~ 2026-08-04 00:00（一天）
const start = new Date(2026, 7, 3, 0, 0, 0);
const end = new Date(2026, 7, 4, 0, 0, 0);

describe("allocate（按比例分摊）", () => {
  it("跨午夜的记录只计入窗口内部分", () => {
    // 23:00 → 次日 01:00，共 2h；窗口只覆盖 23:00–24:00 这 1h
    const rows = [
      { process_name: "chrome.exe", started_at: "2026-08-03T23:00:00", ended_at: "2026-08-04T01:00:00", duration_s: 7200 },
    ];
    const totals = allocate(rows, start, end);
    expect(totals["chrome.exe"]).toBeCloseTo(3600);
  });

  it("窗口内的记录全额计入", () => {
    const rows = [
      { process_name: "Code.exe", started_at: "2026-08-03T09:00:00", ended_at: "2026-08-03T10:00:00", duration_s: 3600 },
    ];
    const totals = allocate(rows, start, end);
    expect(totals["Code.exe"]).toBeCloseTo(3600);
  });

  it("窗口外的记录不计入", () => {
    const rows = [
      { process_name: "chrome.exe", started_at: "2026-08-05T09:00:00", ended_at: "2026-08-05T10:00:00", duration_s: 3600 },
    ];
    expect(Object.keys(allocate(rows, start, end)).length).toBe(0);
  });

  it("同进程多段累加", () => {
    const rows = [
      { process_name: "game.exe", started_at: "2026-08-03T08:00:00", ended_at: "2026-08-03T09:00:00", duration_s: 3600 },
      { process_name: "game.exe", started_at: "2026-08-03T20:00:00", ended_at: "2026-08-03T21:00:00", duration_s: 3600 },
    ];
    const totals = allocate(rows, start, end);
    expect(totals["game.exe"]).toBeCloseTo(7200);
  });
});

describe("hourBuckets（按小时桶）", () => {
  it("零跨度记录（起点=终点）按 duration_s 落到时间轴上", () => {
    // 老数据里 55% 的行是"一次采样"：started_at == ended_at，时长只在 duration_s 里。
    // 补终点时必须用 duration_s，否则图表只认到 ~1 秒，与列表/卡片的总时长对不上。
    const rows = [
      { process_name: "chrome.exe", started_at: "2026-08-03T09:00:00", ended_at: "2026-08-03T09:00:00", duration_s: 30 },
    ];
    expect(hourBuckets(rows, start, end)[9]).toBeCloseTo(30);
    expect(allocate(rows, start, end)["chrome.exe"]).toBeCloseTo(30);
  });

  it("prepareRows 把零跨度记录的终点补成 duration_s", () => {
    const [row] = prepareRows([
      { process_name: "chrome.exe", started_at: "2026-08-03T09:00:00", ended_at: "2026-08-03T09:00:00", duration_s: 30 },
    ]);
    expect(row.ended_ms! - row.started_ms!).toBe(30000);
  });

  it("跨午夜记录落入正确的小时桶", () => {
    const rows = [
      { process_name: "chrome.exe", started_at: "2026-08-03T23:00:00", ended_at: "2026-08-04T01:00:00", duration_s: 7200 },
    ];
    const buckets = hourBuckets(rows, start, end);
    expect(buckets[23]).toBeCloseTo(3600); // 23:00–24:00 计入 23 点
    expect(buckets[0]).toBe(0);            // 00:00 之后的 1h 在窗口外
  });

  it("秋季时钟回拨时按记录里的钟面小时分组", () => {
    const start = new Date(2026, 10, 1);
    const end = new Date(2026, 10, 2);
    const rows = prepareRows([
      { process_name: "game.exe", started_at: "2026-11-01T00:30:00", ended_at: "2026-11-01T02:30:00", duration_s: 7200 },
    ]);
    const buckets = hourBuckets(rows, start, end);
    expect(buckets.slice(0, 4)).toEqual([1800, 3600, 1800, 0]);
    const first = calendarMs(start) + 3600000;
    expect(allocateWindow(rows, first, first + 3600000)["game.exe"]).toBe(buckets[1]);
  });

  it("春季时钟前拨时保留记录里的时长", () => {
    const start = new Date(2026, 2, 8);
    const end = new Date(2026, 2, 9);
    const rows = [
      { process_name: "game.exe", started_at: "2026-03-08T01:30:00", ended_at: "2026-03-08T03:30:00", duration_s: 7200 },
    ];
    expect(hourBuckets(rows, start, end).slice(0, 5)).toEqual([0, 1800, 3600, 1800, 0]);
    expect(allocate(rows, start, end)["game.exe"]).toBe(7200);
  });
});

describe("dayBuckets（按天桶）", () => {
  it("单天窗口：跨午夜记录只计入当天部分", () => {
    const rows = [
      { process_name: "chrome.exe", started_at: "2026-08-03T23:00:00", ended_at: "2026-08-04T01:00:00", duration_s: 7200 },
    ];
    const buckets = dayBuckets(rows, start, end);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toBeCloseTo(3600);
  });

  it("多天窗口：按天正确分摊", () => {
    const multiStart = new Date(2026, 7, 3, 0, 0, 0);
    const multiEnd = new Date(2026, 7, 5, 0, 0, 0); // 08-03 ~ 08-05，2 天
    const rows = [
      { process_name: "game.exe", started_at: "2026-08-04T22:00:00", ended_at: "2026-08-05T02:00:00", duration_s: 4 * 3600 },
    ];
    const buckets = dayBuckets(rows, multiStart, multiEnd);
    expect(buckets).toHaveLength(2);
    expect(buckets[1]).toBeCloseTo(2 * 3600); // 08-04 22:00–24:00
  });

  it("时钟变更后的午夜仍是新的自然日", () => {
    const start = new Date(2026, 2, 8);
    const end = new Date(2026, 2, 10);
    const rows = [
      { process_name: "game.exe", started_at: "2026-03-09T00:15:00", ended_at: "2026-03-09T01:15:00", duration_s: 3600 },
    ];
    expect(dayBuckets(rows, start, end)).toEqual([0, 3600]);
  });
});

describe("dailyTrend（单应用历史趋势）", () => {
  const today = new Date(2026, 11, 10, 20, 30, 0); // 12-10 20:30，最后一天必须是今天

  it("窗口以今天为最后一天，含今天", () => {
    const [start, end] = trendWindow(7, today);
    expect(start).toEqual(new Date(2026, 11, 4, 0, 0, 0));
    expect(end).toEqual(new Date(2026, 11, 11, 0, 0, 0));
    expect(trendWindow(30, today)[0]).toEqual(new Date(2026, 10, 11, 0, 0, 0));
  });

  it("只算指定进程，混进来的其他应用不计", () => {
    const rows = [
      { process_name: "game.exe", started_at: "2026-12-10T09:00:00", ended_at: "2026-12-10T10:00:00", duration_s: 3600 },
      { process_name: "chrome.exe", started_at: "2026-12-10T09:00:00", ended_at: "2026-12-10T12:00:00", duration_s: 10800 },
    ];
    const days = dailyTrend(rows, "game.exe", 7, today);
    expect(days).toHaveLength(7);
    expect(days[6].seconds).toBeCloseTo(3600); // 今天
    expect(days.reduce((a, d) => a + d.seconds, 0)).toBeCloseTo(3600);
  });

  it("没有记录的日子给 0，位置和日期对得上", () => {
    const rows = [
      { process_name: "game.exe", started_at: "2026-12-08T09:00:00", ended_at: "2026-12-08T09:30:00", duration_s: 1800 },
    ];
    const days = dailyTrend(rows, "game.exe", 7, today);
    expect(days.map((d) => Math.round(d.seconds))).toEqual([0, 0, 0, 0, 1800, 0, 0]);
    expect(days[4].date).toEqual(new Date(2026, 11, 8));
    expect(days[6].date).toEqual(new Date(2026, 11, 10));
  });

  it("跨午夜的记录按比例摊到两天", () => {
    const rows = [
      { process_name: "game.exe", started_at: "2026-12-08T23:00:00", ended_at: "2026-12-09T01:00:00", duration_s: 7200 },
    ];
    const days = dailyTrend(rows, "game.exe", 7, today);
    expect(days.map((d) => Math.round(d.seconds))).toEqual([0, 0, 0, 0, 3600, 3600, 0]);
  });

  it("30 天窗口返回 30 个桶", () => {
    expect(dailyTrend([], "game.exe", 30, today)).toHaveLength(30);
  });
});
