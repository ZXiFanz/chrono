import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { setGlassDiagnostics, takeGlassMetrics } from "./backdrop";
import "./diagnostics.css";

const key = "chrono-diagnostics";
const enabled = () => localStorage.getItem(key) === "1";
const modes: Record<string, string> = {
  live: "实时", static: "静态背景", paused: "已暂停", retrying: "正在重连",
};
type NativeMetrics = { processed: number; repeated: number; gpu_us: number; raw_fps: number; limited: number };
type ResourceSample = [number, number];
type Point = { at: number; fps: number | null; latency: number | null; gap: number | null };
const history: Point[] = [];
const nativeSamples: { at: number; ms: number; data: NativeMetrics }[] = [];
const TEST_MS = 30_000;
let testing = false;
let testStartedAt = 0;
let reportReady = false;
let previous: ResourceSample | null = null;
let previousAt = 0;
let query: number | null = null;
let timer = 0;
let generation = 0;
let frozen = false;
let seconds = 30;
let busy = false;
let latest: { mode: string; tracker: string; values: string[]; dragged: boolean } | null = null;
let cursor: number | null = null;
const el = (id: string) => document.getElementById(id)!;
const number = (value: number | null, digits = 2) =>
  value == null || !Number.isFinite(value) ? "—" : value.toFixed(digits);
function percentile(samples: number[], p: number) {
  return samples.length ? [...samples].sort((a,b) => a-b)[Math.ceil(samples.length * p) - 1] : null;
}

// 原生指标按秒读取。按样本中心划定窗口，GPU 按处理帧数加权，捕获率按时间加权。
function captureSummary(data: NativeMetrics | null, at: number, ms: number, elapsed: number) {
  const start = at - elapsed;
  if (data && at - ms / 2 >= start) nativeSamples.push({ at: at - ms / 2, ms, data });
  while (nativeSamples.length && nativeSamples[0].at < start) nativeSamples.shift();
  if (!nativeSamples.length) return null;
  let gpu = 0, processed = 0, repeated = 0, limited = 0, raw = 0, duration = 0;
  for (const sample of nativeSamples) {
    const item = sample.data;
    gpu += item.gpu_us * item.processed;
    processed += item.processed;
    repeated += item.repeated;
    limited += item.limited;
    // A newly opened stream has no previous sample time.
    if (item.raw_fps > 0 || item.processed + item.limited === 0) {
      raw += item.raw_fps * sample.ms;
      duration += sample.ms;
    }
  }
  return { processed, repeated, limited, gpu_us: gpu / Math.max(processed, 1), raw_fps: duration ? raw / duration : null };
}

export function bindDiagnosticsSettings() {
  const buttons = document.querySelectorAll<HTMLButtonElement>("#dev-pills button");
  const paint = () => buttons.forEach(button => {
    const active = (button.dataset.value === "1") === enabled();
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  buttons.forEach(button => button.addEventListener("click", () => {
    localStorage.setItem(key, button.dataset.value!);
    paint();
    void emit("chrono-settings-changed", { what: "diagnostics" });
  }));
  paint();
}

export function noteQuery(ms: number) {
  if (timer && !frozen) query = ms;
}

function setText(id: string, text: string) {
  const node = el(id);
  if (node.textContent !== text) node.textContent = text;
}

function renderPanel() {
  if (el("dev-panel").hidden) return;
  // 图表先读主题色，再统一写入本次采样，收起时只保留最新数据。
  draw();
  if (!latest) return;
  latest.values.forEach((value, i) => setText("dev-val-" + i, value));
  setText("dev-mode", latest.mode);
  setText("dev-rec", latest.tracker);
}

function draw() {
  const canvas = el("dev-graph") as HTMLCanvasElement;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const style = getComputedStyle(canvas);
  const accent = style.getPropertyValue("--accent");
  const points = history.filter(p => p.at >= history[history.length - 1].at - seconds * 1000);
  const last = points.at(-1);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = style.getPropertyValue("--divider");
  ctx.lineWidth = 2;
  for (const y of [12, 74, 136]) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(680, y); ctx.stroke();
  }
  const metric = (el("dev-series") as HTMLSelectElement).value as "fps" | "latency" | "gap";
  const values = points.flatMap(p => p[metric] === null ? [] : [p[metric]]);
  const min = metric === "fps" && values.length && Math.min(...values) >= 55 ? 55 : 0;
  const max = Math.max(metric === "fps" ? 61 : 10, ...values);
  setText("dev-scale", min + "–" + number(max, 1) + (metric === "fps" ? " FPS" : " ms"));
  if (!last) return;
  ctx.strokeStyle = accent;
  ctx.fillStyle = ctx.strokeStyle;
  ctx.lineJoin = "round";
  ctx.lineWidth = 4;
  ctx.beginPath();
  let prev = -Infinity;
  for (const point of points) {
    const v = point[metric];
    if (v == null) { prev = -Infinity; continue; }
    const x = 674 - (last.at - point.at) / (seconds * 1000) * 668;
    const y = 136 - (v - min) / (max - min) * 124;
    if (point.at - prev > 2500) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    ctx.fillRect(x - 2, y - 2, 4, 4);
    prev = point.at;
  }
  ctx.stroke();
  if (cursor !== null && points.length) {
    const target = last.at - seconds * 1000 * (1 - cursor);
    const point = points.reduce((a,b) => Math.abs(a.at-target) < Math.abs(b.at-target) ? a : b);
    if (Math.abs(point.at-target) > 900) return;
    const x = 674 - (last.at - point.at) / (seconds * 1000) * 668;
    ctx.fillRect(x-1, 5, 2, 138);
    const value = number(point[metric], metric === "fps" ? 1 : 2);
    el("dev-scale").textContent = Math.round((last.at-point.at)/1000) + "s 前 · " + value + (metric === "fps" ? " FPS" : " ms");
  }
}

async function tick() {
  if (busy || frozen || document.hidden || !timer) return;
  const epoch = generation;
  busy = true;
  try {
    const current = performance.now();
    const ms = current - previousAt;
    const data = takeGlassMetrics(false, testing ? TEST_MS : 10_000);
    const [native, resource] = await Promise.all([
      invoke<NativeMetrics>("glass_metrics").catch(() => null),
      invoke<ResourceSample>("viewer_resources").catch(() => null),
    ]);
    if (epoch !== generation || frozen || document.hidden || ms <= 0) return;
    const live = data.mode === "live";
    if (testing && (!live || Math.min(current - testStartedAt, TEST_MS) > data.elapsedMs + 500)) {
      reset();
      setText("dev-status", "测试中断，请保持实时背景并重新开始。");
      return;
    }
    const glass = live ? captureSummary(native, current, ms, data.elapsedMs) : null;
    if (!live) nativeSamples.length = 0;
    const fps = live && data.elapsedMs > 0 ? data.painted * 1000 / data.elapsedMs : null;
    const latency = live ? percentile(data.latencies, .95) : null;
    const gap = live && data.maxGap > 0 ? data.maxGap : null;
    const cpu = resource && previous ? Math.max(0, (resource[0] - previous[0]) / ms * 100) : null;
    previous = resource || null;
    previousAt = current;
    history.push({ at: current, fps, latency, gap });
    while (history.length > 60 || history[0].at < current - 60000) history.shift();
    const mode = live && glass?.repeated && !data.painted ? "画面未变" : modes[data.mode];
    const title = mode === "画面未变" ? "玻璃 · 画面未变" : live ? `玻璃 ${number(fps, 1)} FPS  ·  P95 ${number(latency)} ms` : mode;
    const frames = data.intervals;
    const values = [
      number(fps, 1), number(latency), number(gap),
      number(percentile(data.align, .95)), number(live && glass?.processed ? glass.gpu_us / 1000 : null),
      live && glass?.processed ? `${glass.repeated} / ${glass.processed}` : "—",
      number(cpu, 1), number(resource ? resource[1] / 1048576 : null, 1), number(query),
      number(live && glass ? glass.raw_fps : null, 1), number(live && glass ? glass.limited : null, 0),
      number(frames.low, 1), number(frames.p95), number(frames.p99),
      String(frames.count), String(frames.over33), String(frames.over50),
    ];
    const tracker = el("rec-pill").textContent?.trim().split(" · 点这里")[0] || "—";
    latest = {
      mode, tracker, dragged: data.align.length > 0,
      values: values.map((v, i) => v === "—" || !fields[i][1] ? v : v + " " + fields[i][1]),
    };
    if (testing) {
      const remaining = Math.ceil((TEST_MS - data.elapsedMs) / 1000);
      if (remaining > 0) {
        setText("dev-status", `测试中 · 剩余 ${remaining} 秒，可拖动窗口`);
      } else {
        testing = false;
        reportReady = true;
        frozen = true;
        setGlassDiagnostics(false);
        updateControls();
        setText("dev-status", frames.count < 100 ? "30 秒测试完成 · 有效间隔不足 100，无法计算 1% Low" : "30 秒测试完成 · 已冻结报告");
      }
    }
    renderPanel();
    setText("dev-chip", (reportReady ? "测试完成 · " : "") + title);
  } finally {
    busy = false;
  }
}

const fields = [
  ["玻璃绘制", "FPS"], ["出队到画布 P95", "ms"], ["最长绘制间隔", "ms"],
  ["拖动对齐 P95", "ms"], ["GPU 处理含回读", "ms"], ["跳过 / 处理帧", ""],
  ["主进程 CPU", "%"], ["主进程内存", "MiB"], ["汇总往返含 IPC", "ms"],
  ["原生捕获", "FPS"], ["主动限帧丢弃", "帧"],
  ["1% Low", "FPS"], ["帧间隔 P95", "ms"], ["帧间隔 P99", "ms"],
  ["间隔数", ""], ["超过 33.33 ms", ""], ["超过 50 ms", ""],
];
function updateControls() {
  setText("dev-test", testing ? "取消测试" : "测试 30 秒");
  (el("dev-freeze") as HTMLButtonElement).disabled = testing;
  setText("dev-freeze", frozen ? "继续" : "冻结");
  setText("dev-copy", reportReady ? "复制报告" : "复制摘要");
  (el("dev-copy") as HTMLButtonElement).disabled = testing;
  setText("dev-heading", testing || reportReady ? "帧间隔 · 30 秒" : "帧间隔 · 近 10 秒");
}

function reset(startTest = false) {
  testing = startTest;
  frozen = reportReady = false;
  nativeSamples.length = 0;
  updateControls();
  setText("dev-status", testing ? "测试中 · 剩余 30 秒，可拖动窗口" : "近 10 秒 · 每秒刷新");
  generation++;
  history.length = 0;
  previous = null;
  query = null;
  previousAt = performance.now();
  latest = null;
  el("dev-chip").textContent = "性能采样中…";
  el("dev-mode").textContent = "采样中";
  el("dev-rec").textContent = "—";
  fields.forEach((_,i) => el("dev-val-" + i).textContent = "—");

  el("dev-fallback").hidden = true;
  (el("dev-fallback") as HTMLTextAreaElement).value = "";
  if (timer) {
    setGlassDiagnostics(true);
    takeGlassMetrics(true);
    if (testing) {
      testStartedAt = performance.now();
      clearInterval(timer);
      timer = window.setInterval(tick, 1000);
    }
    void invoke("glass_metrics").catch(() => {});
  }
  if (!el("dev-panel").hidden) draw();

}

function openPanel(open: boolean) {
  el("dev-panel").hidden = !open;
  el("dev-chip").setAttribute("aria-expanded", String(open));
  if (open) renderPanel();
}

export function syncDiagnostics() {
  const on = enabled();
  if (on === !!timer) return;
  const chip = el("dev-chip");
  chip.hidden = !on;
  setGlassDiagnostics(on);
  if (on) {
    timer = window.setInterval(tick, 1000);
  } else {
    clearInterval(timer);
    timer = 0;
    frozen = false;
    el("dev-freeze").textContent = "冻结";
    openPanel(false);
  }
  reset();
}

export function initDiagnostics() {
  document.querySelector(".tb-space")!.insertAdjacentHTML("afterend", `
    <button hidden id="dev-chip" aria-expanded="false" aria-controls="dev-panel" title="打开性能监视器">性能采样中…</button>`);
  document.body.insertAdjacentHTML("beforeend", `
    <section id="dev-panel" hidden aria-label="性能监视器">
      <div class="dev-row"><strong>性能监视器</strong><span id="dev-mode"></span><button id="dev-close" aria-label="收起监视器">×</button></div>
      <div class="dev-row">
        <select id="dev-series" aria-label="曲线指标"><option value="fps">玻璃帧率</option><option value="latency">出队到画布 P95</option><option value="gap">最长绘制间隔</option></select>
        <span id="dev-scale"></span>
        <select id="dev-window" aria-label="历史范围"><option value="30">近 30 秒</option><option value="60">近 60 秒</option></select>
      </div>
      <canvas id="dev-graph" width="680" height="148" aria-label="所选指标的最近变化"></canvas>
      <div id="dev-status" role="status">近 10 秒 · 每秒刷新</div>
      <div class="dev-scroller">
      <div class="dev-grid">${[0, 11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16].map(i =>
        `${i === 12 ? '<strong class="dev-subhead" id="dev-heading">帧间隔 · 近 10 秒</strong>' : ''}<div>${fields[i][0]}<b id="dev-val-${i}">—</b></div>`).join("")}</div>
      <div class="dev-row">采集器<span id="dev-rec">—</span></div>
      <details class="metric-explainer"><summary>指标说明</summary><p>玻璃指标按采样窗口统计，原生数据按秒汇总。CPU、内存、汇总往返和采集器显示最近一次读数。1% Low 取最慢 1% 间隔均值换算，少于 100 个间隔时留空。静止跳帧也会拉长间隔。</p></details>
      </div>
      <div class="dev-row"><button id="dev-test">测试 30 秒</button><button id="dev-freeze">冻结</button><button id="dev-reset">重置</button><button id="dev-copy">复制摘要</button></div>
      <textarea id="dev-fallback" hidden readonly aria-label="手动复制摘要"></textarea>
    </section>`);
  el("dev-chip").onclick = () => openPanel(el("dev-panel").hidden);
  el("dev-close").onclick = () => { openPanel(false); el("dev-chip").focus(); };
  let hoverFrame = 0;
  el("dev-graph").onpointermove = event => {
    cursor = event.offsetX / el("dev-graph").clientWidth;
    if (!hoverFrame) hoverFrame = requestAnimationFrame(() => {
      hoverFrame = 0;
      if (!el("dev-panel").hidden) draw();
    });
  };
  el("dev-graph").onpointerleave = () => { cursor = null; draw(); };
  el("dev-series").onchange = draw;
  el("dev-window").onchange = e => {
    seconds = Number((e.target as HTMLSelectElement).value);
    draw();
  };
  el("dev-test").onclick = () => {
    if (!testing && localStorage.getItem("chrono-glass-live") === "0") {
      setText("dev-status", "请先在设置中开启实时背景。");
      return;
    }
    reset(!testing);
  };
  el("dev-freeze").onclick = () => {
    frozen = !frozen;
    generation++;
    el("dev-freeze").textContent = frozen ? "继续" : "冻结";
    if (frozen) {
      setGlassDiagnostics(false);
      el("dev-chip").textContent = "已冻结 · " + el("dev-chip").textContent;
    } else reset();
  };
  el("dev-reset").onclick = () => reset();
  el("dev-copy").onclick = async () => {
    if (!latest) return;
    const { mode, tracker, values, dragged } = latest;
    const version = document.querySelector(".set-ver")?.textContent || "";
    const scope = reportReady ? "30 秒性能测试" : "近 10 秒";
    const epoch = generation;
    const text = [`Chrono ${version} · ${mode} · ${scope}`, ...fields.map(([label],i) =>
      label + " " + (i === 3 && !dragged ? "本次采样未检测到拖动" : values[i])),
      "按实际画布提交计算，含静止跳帧。1% Low 至少需要 100 个间隔。原生数据按秒汇总。CPU、内存、汇总往返及采集器为最近一次读数。", "采集器 " + tracker].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      if (epoch === generation) el("dev-copy").textContent = "已复制";
    } catch {
      if (!timer || epoch !== generation) return;
      const area = el("dev-fallback") as HTMLTextAreaElement;
      area.hidden = false;
      area.value = text;
      area.select();
    }
  };
  el("dev-panel").onkeydown = e => {
    if (e.key === "Escape") el("dev-close").click();
    e.stopPropagation();
  };
  document.addEventListener("visibilitychange", () => {
    if (!timer || frozen) return;
    const interrupted = testing || el("dev-status").textContent?.startsWith("测试中断");
    reset();
    if (interrupted) setText("dev-status", "测试中断，请保持窗口可见并重新开始。");
  });
  window.addEventListener("storage", e => { if (e.key === key) syncDiagnostics(); });
  syncDiagnostics();
}
