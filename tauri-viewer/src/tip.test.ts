import { describe, expect, it } from "vitest";
import { allocateWindow, calendarMs, dayBuckets, hourBuckets, prepareRows } from "./stats";
import { renderTipHtml, summarizeTip } from "./tip";

// 窗口：2026-08-03 00:00 ~ 2026-08-04 00:00（一天，周一）
const start = new Date(2026, 7, 3, 0, 0, 0);
const end = new Date(2026, 7, 4, 0, 0, 0);

const iso = (h: number, m = 0, s = 0) =>
  `2026-08-03T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;

const row = (name: string, h: number, m: number, duration: number) => ({
  process_name: name,
  started_at: iso(h, m),
  ended_at: iso(h, m + Math.ceil(duration / 60)),
  duration_s: duration,
});

const hiddenOf = (names: string[]) => {
  const set = new Set(names.map((n) => n.toLowerCase()));
  return (name: string) => set.has(name.toLowerCase());
};

const hourRange = (h: number) => {
  const s = new Date(2026, 7, 3, h, 0, 0);
  return [calendarMs(s), calendarMs(new Date(2026, 7, 3, h + 1, 0, 0))] as const;
};

describe("P1 隐藏应用与趋势合计", () => {
  it("同一小时 可见 600s + 界面隐藏 300s：柱 900、合计 900、只列可见 600、隐藏项不露名", () => {
    const rows = prepareRows([
      row("Visible.exe", 10, 0, 600),
      row("SecretApp.exe", 10, 10, 300),
    ]);
    // 柱（小时桶）计入隐藏项
    expect(hourBuckets(rows, start, end)[10]).toBeCloseTo(900);
    // 浮层数据与柱同源
    const [sMs, eMs] = hourRange(10);
    const tip = summarizeTip(allocateWindow(rows, sMs, eMs), hiddenOf(["SecretApp.exe"]));
    expect(tip.hasData).toBe(true);
    expect(tip.total).toBeCloseTo(900);
    expect(tip.visible).toEqual([["Visible.exe", 600]]);
    expect(tip.hiddenSeconds).toBeCloseTo(300);
    expect(tip.hiddenCount).toBe(1);

    const html = renderTipHtml("10:00–10:59", tip, (n) => n.replace(".exe", ""));
    expect(html).toContain("Visible");
    expect(html).toContain("10m"); // 可见 600s
    expect(html).toContain("已隐藏 1 个应用");
    expect(html).toContain("5m"); // 隐藏 300s
    expect(html).toContain("合计");
    expect(html).toContain("15m"); // 合计 900s
    expect(html).not.toContain("Secret"); // 原始名与别名都不能出现
    expect(html).not.toContain("无使用");
  });

  it("全部是隐藏项：显示匿名隐藏时长与合计，不显示“无使用”", () => {
    const rows = prepareRows([row("A.exe", 10, 0, 100), row("B.exe", 10, 2, 200)]);
    const [sMs, eMs] = hourRange(10);
    const tip = summarizeTip(allocateWindow(rows, sMs, eMs), hiddenOf(["a.exe", "b.exe"]));
    expect(tip.hasData).toBe(true);
    expect(tip.visible).toEqual([]);
    expect(tip.total).toBeCloseTo(300);
    expect(tip.hiddenSeconds).toBeCloseTo(300);
    expect(tip.hiddenCount).toBe(2);

    const html = renderTipHtml("10:00–10:59", tip, (n) => `别名:${n}`);
    expect(html).toContain("已隐藏 2 个应用");
    expect(html).toContain("合计");
    expect(html).toContain("5m");
    expect(html).not.toContain("无使用");
    expect(html).not.toContain("A.exe");
    expect(html).not.toContain("B.exe");
    expect(html).not.toContain("别名:");
  });

  it("真正的空桶：仍是“无使用”，没有合计、没有隐藏摘要", () => {
    const [sMs, eMs] = hourRange(3);
    const tip = summarizeTip(allocateWindow([], sMs, eMs), hiddenOf(["A.exe"]));
    expect(tip.hasData).toBe(false);
    expect(tip.total).toBe(0);
    expect(tip.visible).toEqual([]);
    expect(tip.hiddenCount).toBe(0);

    const html = renderTipHtml("03:00–03:59", tip, (n) => n);
    expect(html).toContain("无使用");
    expect(html).not.toContain("合计");
    expect(html).not.toContain("已隐藏");
  });

  it("多个可见/隐藏混合：只列可见项（降序），合计含全部", () => {
    const rows = prepareRows([
      row("z.exe", 10, 0, 50),
      row("v.exe", 10, 1, 600),
      row("h1.exe", 10, 11, 100),
      row("h2.exe", 10, 13, 200),
    ]);
    const [sMs, eMs] = hourRange(10);
    const tip = summarizeTip(allocateWindow(rows, sMs, eMs), hiddenOf(["h1.exe", "h2.exe"]));
    expect(tip.total).toBeCloseTo(950);
    expect(tip.visible).toEqual([["v.exe", 600], ["z.exe", 50]]);
    expect(tip.hiddenSeconds).toBeCloseTo(300);
    expect(tip.hiddenCount).toBe(2);
    const html = renderTipHtml("10:00–10:59", tip, (n) => n);
    expect(html.indexOf("v.exe")).toBeLessThan(html.indexOf("z.exe"));
    expect(html).not.toContain("h1.exe");
    expect(html).not.toContain("h2.exe");
    expect(html).toContain("已隐藏 2 个应用");
  });

  it("没有隐藏项时不出现隐藏摘要", () => {
    const rows = prepareRows([row("only.exe", 10, 0, 900)]);
    const [sMs, eMs] = hourRange(10);
    const tip = summarizeTip(allocateWindow(rows, sMs, eMs), hiddenOf(["nobody.exe"]));
    expect(tip.hiddenCount).toBe(0);
    const html = renderTipHtml("10:00–10:59", tip, (n) => n);
    expect(html).not.toContain("已隐藏");
    expect(html).toContain("15m");
  });

  it("displayName 只对可见项调用（隐藏项别名不会被求值）", () => {
    const called: string[] = [];
    const displayName = (n: string) => {
      called.push(n);
      return `别名-${n}`;
    };
    const rows = prepareRows([row("visible.exe", 10, 0, 600), row("secret.exe", 10, 10, 300)]);
    const [sMs, eMs] = hourRange(10);
    const tip = summarizeTip(allocateWindow(rows, sMs, eMs), hiddenOf(["secret.exe"]));
    renderTipHtml("t", tip, displayName);
    expect(called).toEqual(["visible.exe"]);
  });

  it("跨午夜：隐藏应用按小时比例分摊，每个桶的合计各自正确、不露名", () => {
    // 23:00 → 次日 01:00，共 2h 的隐藏应用；零跨度/跨天由 stats 的分摊负责
    const rows = prepareRows([
      { process_name: "Late.exe", started_at: "2026-08-03T23:00:00", ended_at: "2026-08-04T01:00:00", duration_s: 7200 },
    ]);
    const buckets = hourBuckets(rows, start, end);
    expect(buckets[23]).toBeCloseTo(3600);
    expect(buckets[0]).toBeCloseTo(0);

    const [s23, e23] = [calendarMs(new Date(2026, 7, 3, 23, 0, 0)), calendarMs(new Date(2026, 7, 4, 0, 0, 0))];
    const tip23 = summarizeTip(allocateWindow(rows, s23, e23), hiddenOf(["late.exe"]));
    expect(tip23.total).toBeCloseTo(3600);
    expect(tip23.hiddenSeconds).toBeCloseTo(3600);
    expect(tip23.hiddenCount).toBe(1);
    expect(tip23.visible).toEqual([]);
    const html23 = renderTipHtml("23:00–23:59", tip23, (n) => n);
    expect(html23).toContain("1.0h");
    expect(html23).not.toContain("Late");
    expect(html23).not.toContain("无使用");

    // 次日 00:00–01:00 桶
    const nextDayStart = new Date(2026, 7, 4, 0, 0, 0);
    const nextBuckets = hourBuckets(rows, nextDayStart, new Date(2026, 7, 5, 0, 0, 0));
    expect(nextBuckets[0]).toBeCloseTo(3600);

    // 周/月：dayBuckets 同样把跨天份额分到两天
    const weekStart = new Date(2026, 7, 3, 0, 0, 0);
    const weekEnd = new Date(2026, 7, 10, 0, 0, 0);
    const days = dayBuckets(rows, weekStart, weekEnd);
    expect(days[0]).toBeCloseTo(3600);
    expect(days[1]).toBeCloseTo(3600);
  });

  it("日/周/月：桶合计与提示合计一致（可见 600 + 隐藏 300）", () => {
    const rows = prepareRows([row("v.exe", 10, 0, 600), row("h.exe", 10, 10, 300)]);
    // 日
    const [sMs, eMs] = hourRange(10);
    expect(hourBuckets(rows, start, end)[10]).toBeCloseTo(900);
    expect(summarizeTip(allocateWindow(rows, sMs, eMs), hiddenOf(["h.exe"])).total).toBeCloseTo(900);
    // 周（7 天）
    const weekStart = new Date(2026, 7, 3, 0, 0, 0);
    const weekEnd = new Date(2026, 7, 10, 0, 0, 0);
    expect(dayBuckets(rows, weekStart, weekEnd)[0]).toBeCloseTo(900);
    expect(summarizeTip(allocateWindow(rows, calendarMs(weekStart), calendarMs(new Date(2026, 7, 4, 0, 0, 0))), hiddenOf(["h.exe"])).total).toBeCloseTo(900);
    // 月（31 天，8 月）
    const monthStart = new Date(2026, 7, 1, 0, 0, 0);
    const monthEnd = new Date(2026, 8, 1, 0, 0, 0);
    expect(dayBuckets(rows, monthStart, monthEnd)[2]).toBeCloseTo(900);
    expect(summarizeTip(allocateWindow(rows, calendarMs(new Date(2026, 7, 3, 0, 0, 0)), calendarMs(new Date(2026, 7, 4, 0, 0, 0))), hiddenOf(["h.exe"])).total).toBeCloseTo(900);
  });

  it("游戏筛选语义：进入图表前已按 keepName 过滤，隐藏的游戏仍计入合计（同 600+300）", () => {
    // main.ts 的 keepName 在游戏模式下只保留 GAMES（配置过滤，发生在进入图表前）。
    // 这里模拟“过滤后的有效数据 = 隐藏游戏 + 可见游戏”，验证合计仍为 900。
    const rows = prepareRows([row("Game.exe", 10, 0, 600), row("HiddenGame.exe", 10, 10, 300)]);
    const [sMs, eMs] = hourRange(10);
    const tip = summarizeTip(allocateWindow(rows, sMs, eMs), hiddenOf(["hiddengame.exe"]));
    expect(tip.total).toBeCloseTo(900);
    expect(tip.visible).toEqual([["Game.exe", 600]]);
    expect(tip.hiddenCount).toBe(1);
    const html = renderTipHtml("10:00–10:59", tip, (n) => n);
    expect(html).not.toContain("HiddenGame");
    expect(html).toContain("15m");
  });
});
