// 只统计窗口内首尾均可见的相邻画布提交，不用每秒平均帧率推断慢帧。
export function paintStats(stamps: number[]) {
  const gaps: number[] = [];
  for (let i = 1; i < stamps.length; i++) {
    const gap = stamps[i] - stamps[i-1];
    if (gap > 0) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const n = gaps.length;
  const slow = gaps.slice(-Math.ceil(n / 100));
  return {
    count: n,
    low: n < 100 ? null : 1000 * slow.length / slow.reduce((a, b) => a + b, 0),
    p95: gaps[Math.ceil(n * .95) - 1] ?? null,
    p99: gaps[Math.ceil(n * .99) - 1] ?? null,
    over33: gaps.filter(ms => ms > 33.33).length,
    over50: gaps.filter(ms => ms > 50).length,
  };
}
