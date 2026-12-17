import { duration } from "./speed";
import "./rankMotion.css";

function enabled() {
  return !document.hidden && duration(1) > 0;
}

const moves = new WeakMap<HTMLElement, Animation>();

// Only measure positions when the actual order changes. Interrupted rows start
// from their current visual position, including any partly completed move.
export function beforeRankChange(list: HTMLElement, next: [string, number][], samePage: boolean) {
  const rows = Array.from(list.querySelectorAll<HTMLElement>(".row"));
  const play = samePage && rows.length > 0 && next.length > 0 && enabled();
  list.classList.toggle("rank-smoothing", play && next.length <= 100);
  if (play && rows.length === next.length && rows.every((row, i) => row.dataset.name === next[i][0])) return;
  const old = new Map<HTMLElement, number>();
  const detail = list.querySelector<HTMLElement>(".row-detail");
  if (detail) rows.push(detail);
  if (play) {
    for (const row of rows) {
      if (!row.classList.contains("filtered-out")) old.set(row, row.getBoundingClientRect().top);
    }
  }
  for (const row of rows) moves.get(row)?.cancel();
  if (!old.size) return;

  return () => {
    const viewport = list.getBoundingClientRect();
    const scale = viewport.height / list.offsetHeight || 1;
    const changes: [HTMLElement, number][] = [];
    for (const [row, from] of old) {
      if (row.parentElement !== list || row.classList.contains("filtered-out")) continue;
      const rect = row.getBoundingClientRect();
      if (rect.top > viewport.bottom || rect.bottom < viewport.top) continue;
      const dy = (from - rect.top) / scale;
      if (Math.abs(dy) > 0.5) changes.push([row, dy]);
    }
    for (const [row, dy] of changes) {
      const distance = Math.sign(dy) * Math.min(176, Math.abs(dy));
      const move = row.animate([
        { translate: "0 " + distance + "px", opacity: dy === distance ? 1 : 0 },
        { opacity: dy < 0 ? 0.52 : 1, offset: 0.5 },
        { translate: "0 0", opacity: 1 },
      ], { duration: duration(390), easing: "cubic-bezier(.22,.8,.22,1)" });
      moves.set(row, move);
    }
  };
}

const counters = new WeakMap<HTMLElement, { value: number; target: number; raf: number }>();

// Keep real text, selection and assistive values current. Only the visual
// overlay counts through intermediate values, even during rapid refreshes.
export function countTo(el: HTMLElement, to: number, format: (n: number) => string, animate = true) {
  const text = format(to);
  const prev = counters.get(el);
  if (prev?.target === to && el.textContent === text && animate) return;
  if (prev?.raf) cancelAnimationFrame(prev.raf);
  const from = prev?.value ?? to;
  const counter = { value: to, target: to, raf: 0 };
  counters.set(el, counter);
  if (el.textContent !== text) el.textContent = text;
  if (!animate || !prev || from === to || format(from) === text || !enabled()) {
    delete el.dataset.counting;
    return;
  }
  const start = performance.now();
  const span = duration(420);
  function tick(now: number) {
    const p = Math.max(0, (now - start) / span);
    if (p >= 1 || !el.isConnected || !enabled()) {
      counter.value = to;
      counter.raf = 0;
      delete el.dataset.counting;
      return;
    }
    counter.value = to + (from - to) * (1 - p) ** 3;
    const shown = format(counter.value);
    if (el.dataset.counting !== shown) el.dataset.counting = shown;
    counter.raf = requestAnimationFrame(tick);
  }
  tick(start);
}
