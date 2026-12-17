import { duration } from "./speed";
import "./trendMotion.css";

const ease = "cubic-bezier(.2,.74,.22,1)";

// 入场的总错峰时间有上限，30 天图和 7 天图都不需要等待最后一项。
function grow(bars: HTMLElement[], axis: "X" | "Y", previous?: number[]) {
  const span = duration(previous ? 185 : 330);
  if (span === 0) return;
  const step = previous ? 0 : duration(Math.min(15, 105 / Math.max(1, bars.length - 1)));
  bars.forEach((bar, i) => {
    const value = parseFloat(axis === "X" ? bar.style.width : bar.style.height);
    if (!value || previous?.[i] === value) return;
    const scale = (previous?.[i] ?? 0) / value;
    bar.animate(
      [{ transform: `scale${axis}(${scale})` }, { transform: "none" }],
      { id: "chrono-trend-grow", duration: span, delay: i * step, easing: ease, fill: "backwards" },
    );
  });
}

let lastKey = "";
let heights: number[] = [];

// 图表 DOM 每次重绘都会替换。只在同一周期内从旧值平滑更新，普通轮询不重播。
export function chartMotion(chart: HTMLElement, key: string, visible: boolean) {
  const bars = Array.from(chart.querySelectorAll<HTMLElement>(".bar"));
  const previous = key === lastKey && heights.length === bars.length ? heights : undefined;
  lastKey = key;
  heights = bars.map(bar => parseFloat(bar.style.height));
  if (visible) grow(bars, "Y", previous);
}

export function toggleChartMotion(chart: HTMLElement, open: boolean) {
  const bars = Array.from(chart.querySelectorAll<HTMLElement>(".bar"));
  for (const bar of bars) {
    for (const animation of bar.getAnimations()) {
      if (animation.id === "chrono-trend-grow") animation.cancel();
    }
  }
  if (open) grow(bars, "Y");
}

export function detailTrendMotion(box: HTMLElement) {
  grow(Array.from(box.querySelectorAll<HTMLElement>(".det-trend-row .det-day-bar")), "X");
}
