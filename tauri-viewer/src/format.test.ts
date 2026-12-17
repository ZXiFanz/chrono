import { describe, expect, it } from "vitest";
import { cardPeriods, chartSub, dateLabel, isCurrentPeriod, periodSub, rangeFor } from "./format";

// 2026-12-14 是周一；本周 2026-12-14 ~ 2026-12-20
const NOW = new Date(2026, 11, 14, 15, 30, 0);
const day = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h, 0, 0);
const daysBetween = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / 86400000);
const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

describe("P2 · rangeFor 周期边界", () => {
  it("周一当天就是本周起点；周日归到前一个周一", () => {
    expect(fmt(rangeFor("week", day(2026, 12, 14))[0])).toBe("2026-12-14"); // 周一
    expect(fmt(rangeFor("week", day(2026, 12, 20))[0])).toBe("2026-12-14"); // 周日
    expect(fmt(rangeFor("week", day(2026, 12, 16))[0])).toBe("2026-12-14"); // 周三
    expect(fmt(rangeFor("week", day(2026, 12, 21))[0])).toBe("2026-12-21"); // 下一周一
    // 半开区间：正好 7 天
    expect(daysBetween(rangeFor("week", day(2026, 12, 14))[0], rangeFor("week", day(2026, 12, 14))[1])).toBe(7);
  });

  it("跨年周：2027-01-01（周五）属于 2026-12-28 ~ 2027-01-03", () => {
    const [s, e] = rangeFor("week", day(2027, 1, 1));
    expect(fmt(s)).toBe("2026-12-28");
    expect(fmt(e)).toBe("2027-01-04");
    expect(daysBetween(s, e)).toBe(7);
  });

  it("月：闰年二月 29 天、平年 28 天、大月 31 天、小月 30 天", () => {
    for (const [y, m, days] of [
      [2024, 2, 29],
      [2023, 2, 28],
      [2026, 1, 31],
      [2026, 4, 30],
      [2026, 12, 31],
    ] as const) {
      const [s, e] = rangeFor("month", day(y, m, 15));
      expect(fmt(s)).toBe(`${y}-${String(m).padStart(2, "0")}-01`);
      expect(daysBetween(s, e)).toBe(days);
    }
  });

  it("日：半开区间到次日 00:00", () => {
    const [s, e] = rangeFor("day", day(2026, 12, 31));
    expect(fmt(s)).toBe("2026-12-31");
    expect(fmt(e)).toBe("2027-01-01");
    expect(daysBetween(s, e)).toBe(1);
  });
});

describe("P2 · 日期主标签 dateLabel", () => {
  it("日视图：YYYY年MM月DD日", () => {
    expect(dateLabel("day", day(2026, 12, 14))).toBe("2026年12月14日");
    expect(dateLabel("day", day(2024, 2, 29))).toBe("2024年02月29日");
  });

  it("周视图：同一年显示 周一 - 周日；跨年时结束日期带年份", () => {
    expect(dateLabel("week", day(2026, 12, 16))).toBe("2026年12月14日 - 12月20日");
    expect(dateLabel("week", day(2026, 12, 31))).toBe("2026年12月28日 - 2027年01月03日");
    expect(dateLabel("week", day(2027, 1, 1))).toBe("2026年12月28日 - 2027年01月03日");
    // 跨月但不跨年：结束日期仍省略年份
    expect(dateLabel("week", day(2026, 3, 1))).toBe("2026年02月23日 - 03月01日");
  });

  it("月视图：YYYY年MM月（跨年不串）", () => {
    expect(dateLabel("month", day(2026, 12, 14))).toBe("2026年12月");
    expect(dateLabel("month", day(2027, 1, 5))).toBe("2027年01月");
  });
});

describe("P2 · 当前周期判定 isCurrentPeriod（按周期区间，不按日期大小）", () => {
  it("日：只有今天算当前", () => {
    expect(isCurrentPeriod("day", day(2026, 12, 14), NOW)).toBe(true);
    expect(isCurrentPeriod("day", day(2026, 12, 13), NOW)).toBe(false);
    expect(isCurrentPeriod("day", day(2026, 12, 15), NOW)).toBe(false);
  });

  it("周：同周任意一天（含未来日）算本周；相邻周不算", () => {
    expect(isCurrentPeriod("week", day(2026, 12, 14), NOW)).toBe(true); // 周一
    expect(isCurrentPeriod("week", day(2026, 12, 20), NOW)).toBe(true); // 周日
    expect(isCurrentPeriod("week", day(2026, 12, 21), NOW)).toBe(false); // 下周一
    expect(isCurrentPeriod("week", day(2026, 12, 7), NOW)).toBe(false); // 上周一
  });

  it("月：同月任意一天算本月；相邻月/跨年不算", () => {
    expect(isCurrentPeriod("month", day(2026, 12, 1), NOW)).toBe(true);
    expect(isCurrentPeriod("month", day(2026, 12, 31), NOW)).toBe(true);
    expect(isCurrentPeriod("month", day(2027, 1, 1), NOW)).toBe(false);
    expect(isCurrentPeriod("month", day(2026, 11, 30), NOW)).toBe(false);
  });

  it("跨年周：12-28 那周在 2026-12-28 时算本周；到 2027-01-04 起变历史", () => {
    const inWeek = day(2026, 12, 28);
    expect(isCurrentPeriod("week", inWeek, day(2026, 12, 31))).toBe(true);
    expect(isCurrentPeriod("week", inWeek, day(2027, 1, 3))).toBe(true);
    expect(isCurrentPeriod("week", inWeek, day(2027, 1, 4))).toBe(false);
  });
});

describe("P2 · 副标题文案 periodSub / chartSub", () => {
  it("日视图保留星期信息（当前/历史都一样）", () => {
    expect(periodSub("day", day(2026, 12, 14), NOW)).toBe("星期一");
    expect(periodSub("day", day(2026, 12, 13), NOW)).toBe("星期日");
    expect(periodSub("day", day(2026, 12, 15), NOW)).toBe("星期二");
  });

  it("周视图：当前周期“本周”，历史周期“所选周”", () => {
    expect(periodSub("week", day(2026, 12, 16), NOW)).toBe("本周");
    expect(periodSub("week", day(2026, 12, 7), NOW)).toBe("所选周");
    expect(periodSub("week", day(2026, 12, 21), NOW)).toBe("所选周");
  });

  it("月视图：当前周期“本月”，历史周期“所选月”", () => {
    expect(periodSub("month", day(2026, 12, 1), NOW)).toBe("本月");
    expect(periodSub("month", day(2026, 11, 30), NOW)).toBe("所选月");
    expect(periodSub("month", day(2027, 1, 1), NOW)).toBe("所选月");
  });

  it("图表副标题与日期副标题同源：日/周/月 × 当前/历史", () => {
    expect(chartSub("day", day(2026, 12, 14), NOW)).toBe("逐小时分布");
    expect(chartSub("week", day(2026, 12, 16), NOW)).toBe("每日 · 本周");
    expect(chartSub("week", day(2026, 12, 7), NOW)).toBe("每日 · 所选周");
    expect(chartSub("month", day(2026, 12, 1), NOW)).toBe("每日 · 本月");
    expect(chartSub("month", day(2026, 11, 1), NOW)).toBe("每日 · 所选月");
  });

  it("跨零点：周日 23:59 还是本周，周一 00:01 变所选周（桶不变也必须换文案）", () => {
    const selectedWeek = day(2026, 12, 14); // 选中 12-14 那周
    const sundayLate = new Date(2026, 11, 20, 23, 59, 59);
    const mondayEarly = new Date(2026, 11, 21, 0, 0, 1);
    expect(periodSub("week", selectedWeek, sundayLate)).toBe("本周");
    expect(chartSub("week", selectedWeek, sundayLate)).toBe("每日 · 本周");
    expect(periodSub("week", selectedWeek, mondayEarly)).toBe("所选周");
    expect(chartSub("week", selectedWeek, mondayEarly)).toBe("每日 · 所选周");
    expect(isCurrentPeriod("week", selectedWeek, mondayEarly)).toBe(false);

    // 月边界同理：12-31 23:59 还是本月，01-01 00:01 变所选月
    const selectedMonth = day(2026, 12, 10);
    const decLate = new Date(2026, 11, 31, 23, 59, 59);
    const janEarly = new Date(2027, 0, 1, 0, 0, 1);
    expect(periodSub("month", selectedMonth, decLate)).toBe("本月");
    expect(periodSub("month", selectedMonth, janEarly)).toBe("所选月");
    expect(chartSub("month", selectedMonth, janEarly)).toBe("每日 · 所选月");
  });
});

describe("日期卡片", () => {
  it("所选周已经结束，当月日均仍只算到今天", () => {
    const cards = cardPeriods(day(2026, 12, 11), NOW);
    expect(cards.day.name).toBe("12月11日使用");
    expect(cards.week).toEqual({ name: "所选周使用", days: 7 });
    expect(cards.month).toEqual({ name: "本月使用", days: 14 });
  });

  it("历史闰月使用整月天数，回到今天恢复本周和今日", () => {
    const past = cardPeriods(day(2024, 2, 6), NOW);
    expect(past.day.name).toBe("2月6日使用");
    expect(past.month).toEqual({ name: "所选月使用", days: 29 });
    const today = cardPeriods(NOW, NOW);
    expect(today.day.name).toBe("今日使用");
    expect(today.week).toEqual({ name: "本周使用", days: 1 });
  });
});
