import { expect, it } from "vitest";
import { paintStats } from "./paintStats";

it("counts each slow interval and omits 1% Low before 100 samples", () => {
  expect(paintStats([]).p99).toBeNull();
  expect(paintStats([0, 33.33, 83.33, 143.33, 143.33])).toMatchObject({
    count: 3, low: null, over33: 2, over50: 1,
  });
});

it("uses the mean of the slowest 1% frame times, not a percentile of FPS", () => {
  const stamps = Array.from({ length: 199 }, (_, i) => i * 16);
  stamps.push(198 * 16 + 40, 198 * 16 + 100);
  expect(paintStats(stamps)).toEqual({
    count: 200, low: 20, p95: 16, p99: 16, over33: 2, over50: 1,
  });
});
