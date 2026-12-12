import { invoke } from "@tauri-apps/api/core";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { emit, listen } from "@tauri-apps/api/event";
import { LogicalPosition } from "@tauri-apps/api/dpi";
// 只打包 latin 子集：界面里的中文本来就回退到微软雅黑，Fira 不含中日韩字形，
// 其余子集（cyrillic/greek/vietnamese/latin-ext/symbols2）永远用不上，只是白白撑大 exe。
import "@fontsource/fira-code/latin-400.css";
import "@fontsource/fira-code/latin-500.css";
import "@fontsource/fira-code/latin-600.css";
import "@fontsource/fira-code/latin-700.css";
import "@fontsource/fira-sans/latin-400.css";
import "@fontsource/fira-sans/latin-500.css";
import "@fontsource/fira-sans/latin-600.css";
import "@fontsource/fira-sans/latin-700.css";
import "./styles.css";
import { bindBackdropSettings, initBackdrop, isWindowMoving, noteDragStart, reloadBackdropInterval } from "./backdrop";
import { allocate, allocateWindow, calendarMs, dailyTrend, dayBuckets, hourBuckets, prepareRows, rowTimes, trendWindow, type UsageRow, type Totals, type TrendDay } from "./stats";

type TrackerStatus = "stopped" | "local" | "conflict";
const conflictHint = "其他目录或旧版后台正在运行，请先退出该后台。";

type Config = {
  friendly: Record<string, string>;
  hidden: string[];
  games: string[];
  not_games?: string[];
  game_hints?: string[];
};

type UsageMeta = {
  row_count: number;
  total_duration_s: number;
  max_ended_at: string;
};

type UsageSummaries = Record<"day" | "week" | "month", Totals>;

// 运行时从 chrono_config.json 加载（见 lib.rs get_config），不再硬编码。
// 加应用 / 游戏只改 chrono_config.json 这一个文件。
let HIDDEN: Set<string> = new Set();
let GAMES: Set<string> = new Set();
// 用户手动否决过的进程（「取消标记」写进去的）。它只用于界面显示判断 ——
// 实际过滤已经由 games 名单本身完成，这里留着是为了在明细面板上画对按钮状态。
let NOT_GAMES: Set<string> = new Set();
let FRIENDLY: Record<string, string> = {};

// 运行时「隐藏但仍计数」列表(彩蛋功能):圆点 2 秒内连点 3 次打开弹窗勾选。
// 与 config 的 hidden 不同——这些应用的时长仍计入总统计,只是列表不见行。
const HIDDEN_UI_KEY = "chrono-hidden-ui";
let hiddenUI: Set<string> = new Set(); // 存进程名小写

function loadHiddenUI() {
  try {
    const raw = localStorage.getItem(HIDDEN_UI_KEY);
    hiddenUI = raw ? new Set<string>(JSON.parse(raw)) : new Set();
  } catch {
    hiddenUI = new Set();
  }
}

function saveHiddenUI() {
  localStorage.setItem(HIDDEN_UI_KEY, JSON.stringify([...hiddenUI]));
}

function isHiddenUI(name: string) {
  return hiddenUI.has(name.toLowerCase());
}

/** 「游戏」名单是不是手动确认过的（用于明细面板上那颗按钮的文案与状态）。 */
function isMarkedGame(name: string) {
  const low = name.toLowerCase();
  if (NOT_GAMES.has(low)) return false;
  return GAMES.has(low);
}

/**
 * 手动把某个进程标成游戏 / 取消标记。
 *
 * 取消时必须写进 not_games —— 只从 games 里删掉的话，下一次自动扫描（gamedetect
 * 认得出这个 exe）又会把它加回来，用户会觉得"取消了根本没用"。
 */
async function toggleGameMark(name: string) {
  const wantGame = !isMarkedGame(name);
  try {
    await invoke(wantGame ? "game_add" : "game_remove", { name });
  } catch (e) {
    showError(`保存失败：${String(e)}`);
    return;
  }
  await refreshGames();
}

/** 重读 chrono_config.json 里的游戏名单，然后强制重画（扫描完 / 手动标记后都要走）。 */
async function refreshGames() {
  try {
    const cfg = await invoke<Config>("get_config");
    GAMES = new Set(cfg.games.map((s) => s.toLowerCase()));
    NOT_GAMES = new Set((cfg.not_games ?? []).map((s) => s.toLowerCase()));
    FRIENDLY = cfg.friendly;
  } catch {
    return;
  }
  void load(true);
}

// 和谐的应用配色（靛蓝/蓝/紫/蓝绿冷色系），主强调 #5E6AD2 居中
const PROG_COLORS = [
  "#5E6AD2", "#4C82F7", "#3AA7D6", "#7A6FF0", "#33B3A0",
  "#5B8DEF", "#8B5CF6", "#4FA4C9", "#6C8CF5", "#9B6FE8",
];

// 常见引擎/版本后缀，去掉后更易读（如 WYDRO-Win64-Shipping -> WYDRO）
const NAME_SUFFIXES = ["-win64-shipping", "-shipping", "-win64", "_x64", "-x64"];

const state = {
  view: "day" as "day" | "week" | "month",
  date: new Date(),
  gameMode: false,
  trendMode: false, // 「趋势」按钮进入独立趋势视图
  rows: [] as UsageRow[],
  activeDetail: "", // 当前展开明细的应用进程名（空 = 无）
};

// ---- 深色模式 ----
// 换了 key（原来是 "chrono-theme"）：老机器上存着的 "dark" 不再粘着，
// 这一版默认给白色毛玻璃；用户自己点过切换按钮后就以新 key 为准。
const THEME_KEY = "chrono-theme2"; // "dark" | "light"

// View Transition 动画期间 Chromium 会屏蔽整页命中测试（连主题按钮自己都点不到），
// 表现为"必须等它转完才能再按"。记下在飞的那次过渡，好在捕获阶段按坐标接管这一按。
// 只需要 finished：开始新过渡时 Chromium 会自己跳过上一次，不用手动 skip。
let activeVT: { finished: Promise<void> } | null = null;
let fallbackPressAt = 0;
// 弹窗窗口没在跑主窗那套（它自己不广播主题，否则会自己收自己 → 无限循环）
let isModalWin = false;
// 顶栏「记录状态」胶囊的重绘函数：主窗 init 时挂上；弹窗改了设置就用它刷新
let recPillPaint: (() => void) | null = null;
function refreshRecPill() {
  recPillPaint?.();
}
// 「后台记录」当前开不开：关着的时候主窗不再刷「更新于」（用户要的"时间也停住"），
// 顶栏那颗胶囊也会显示成暂停态。初值 true，启动时读一次真实值覆盖。
let RECORDING = true;
// 新机器上第一次跑（文件夹里还没 chrono.db）时只自愈一次：拉记录后台建库 + 重试
let dbHealTried = false;

function applyTheme(theme: "dark" | "light") {
  document.documentElement.setAttribute("data-theme", theme);
  // 主窗换色时广播给开着的弹窗：弹窗窗口读不到主窗的 localStorage，
  // 只能靠事件。只认主窗跟弹窗握手那一次的话，弹窗开着时在主窗换色它不动。
  if (!isModalWin) void emit("chrono-modal-theme", theme);
  // 窗口现在是透明的（玻璃外壳），不能再设原生底色 —— 设了就把整块玻璃盖死。
  // 底色改由 CSS --tint-rgb/--tint-a 那层渐变罩色负责。
}

// 主题切换动画：View Transitions + 径向渐变遮罩的圆形 soft-reveal。
// 旧主题整页作底层，新主题整页作上层；新快照用「中心实、边缘羽化」的圆形遮罩
// 从主题按钮中心放大（--rx/--ry + 可动画半径 --reveal）→ 颜色跟着圆心软边扩散，
// 波前扫过的地带是一条黑↔白渐变的柔和过渡带（由 --soft 决定羽化宽度）。
// 圆内圆外都是完整一致的两套画面，不会出现卡片被"切开一半"的脏边。
// 不支持该 API 或用户偏好减少动态效果时，回退为瞬时切换。
function farthestCorner(x: number, y: number) {
  return Math.max(
    Math.hypot(x, y),
    Math.hypot(innerWidth - x, y),
    Math.hypot(x, innerHeight - y),
    Math.hypot(innerWidth - x, innerHeight - y),
  );
}

function setTheme(next: "dark" | "light") {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const doc = document as Document & {
    startViewTransition?: (update: () => void) => {
      ready: Promise<void>;
      finished: Promise<void>;
    };
  };
  if (reduced || typeof doc.startViewTransition !== "function") {
    applyTheme(next);
    return;
  }

  const btn = $("#theme");
  if (!btn) {
    applyTheme(next);
    return;
  }
  const r = btn.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const radius = farthestCorner(x, y) * 1.05;

  // 把圆形中心、终点半径、羽化宽度注入根元素，CSS 的 ::view-transition-new(root)
  // 遮罩与 revealFeather keyframes 据此做软边放大（无需 WAAPI）。
  const root = document.documentElement;
  root.style.setProperty("--rx", `${x}px`);
  root.style.setProperty("--ry", `${y}px`);
  root.style.setProperty("--reveal-final", `${radius}px`);
  root.style.setProperty("--soft", "46px");

  const vt = doc.startViewTransition(() => applyTheme(next));
  activeVT = vt;
  // 被下一次过渡跳过时 finished 会 reject，两种结果都要清掉标记
  const done = () => {
    if (activeVT === vt) activeVT = null;
  };
  vt.finished.then(done, done);
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === "dark" || saved === "light") {
    applyTheme(saved);
    return;
  }
  // 没手动选过就默认白色毛玻璃（原来跟随系统深色偏好，但这版要的外观就是白玻璃）。
  // 换过 THEME_KEY，所以老机器上存着的 "dark" 不会再把新外观盖掉。
  applyTheme("light");
}

// 主题切换冷却：1s 内点第二下不生效（切换动画本身要几百毫秒，连点只会闪）
let lastThemeAt = -Infinity;
const THEME_COOLDOWN_MS = 1000;

function toggleTheme() {
  const now = performance.now();
  if (now - lastThemeAt < THEME_COOLDOWN_MS) return;
  lastThemeAt = now;
  const dark = document.documentElement.getAttribute("data-theme") === "dark";
  const next: "dark" | "light" = dark ? "light" : "dark";
  setTheme(next);
  localStorage.setItem(THEME_KEY, next);
}

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

function pad(n: number) {
  return n.toString().padStart(2, "0");
}

function toISO(d: Date) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function rangeFor(view: string, d: Date) {
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (view === "day") return [start, new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)];
  if (view === "week") {
    const monday = new Date(start);
    monday.setDate(monday.getDate() - monday.getDay() + (monday.getDay() === 0 ? -6 : 1));
    return [monday, new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7)];
  }
  return [new Date(d.getFullYear(), d.getMonth(), 1), new Date(d.getFullYear(), d.getMonth() + 1, 1)];
}

function esc(s: string) {
  const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return s.replace(/[&<>"']/g, (c) => map[c]);
}

/** 返回第 i 个柱子的时间窗口 [sMs, eMs) 与显示标签。 */
function bucketWindow(view: string, i: number, start: Date) {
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

function fmtDuration(seconds: number) {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m ${pad(sec)}s`;
  if (m > 0) return `${m}m ${pad(sec)}s`;
  return `${sec}s`;
}

// ---- 刷新间隔设置 ----
// 与主题一样存 localStorage。最小化/切走时不刷（省资源），切回来补一次。
const REFRESH_KEY = "chrono-refresh";
// 设置面板上次停在哪一栏（记录 / 外观 / 游戏 / 关于）
const SETTINGS_TAB_KEY = "chrono-settings-tab";
const REFRESH_OPTIONS = [1, 5, 10, 30, 60];
let refreshTimer = 0;
let pendingLoads = 0;

function currentRefreshSeconds() {
  const v = Number(localStorage.getItem(REFRESH_KEY));
  // 没设过就按 1 秒（tracker 本身就是每秒采一次，再慢界面就是"落后"的）
  return REFRESH_OPTIONS.includes(v) ? v : 1;
}

function armRefresh() {
  if (refreshTimer) window.clearInterval(refreshTimer);
  refreshTimer = window.setInterval(() => {
    if (document.hidden || pendingLoads) return;
    // 「后台记录」关着时不再自动重画：数据不会变，把「更新于」冻在那儿（用户要的效果）
    if (!RECORDING) return;
    // 拖动中（含刚停下的一小会儿）不重画：重画一屏要六十到一百多毫秒 CPU，
    // 正好压在拖动起步上就是那一下顿。等下一拍再刷，数字不会丢。
    if (isWindowMoving()) return;
    load();
  }, currentRefreshSeconds() * 1000);
}

function fmtShort(seconds: number) {
  const s = Math.round(seconds);
  if (s >= 3600) return `${(s / 3600).toFixed(1)}h`;
  const m = Math.floor(s / 60);
  return m >= 1 ? `${m}m` : "<1m";
}

function friendly(name: string) {
  const hit = FRIENDLY[name.toLowerCase()];
  if (hit) return hit;
  let base = name.toLowerCase().endsWith(".exe") ? name.slice(0, -4) : name;
  const low = base.toLowerCase();
  for (const s of NAME_SUFFIXES) {
    if (low.endsWith(s)) {
      base = base.slice(0, -s.length);
      break;
    }
  }
  return base.replaceAll("_", " ").replaceAll("-", " ").trim() || name;
}

function stableColor(name: string) {
  // 每个应用一个稳定配色（和谐冷色系），在 <canvas>-free 的列表里区分应用身份
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return PROG_COLORS[h % PROG_COLORS.length];
}

function usageSignature(rows: UsageRow[], key: string) {
  let total = 0;
  let last = "";
  let hash = 2166136261;
  for (const row of rows) {
    total += row.duration_s;
    if (row.ended_at > last) last = row.ended_at;
    for (const value of [row.process_name, row.started_at, row.ended_at, row.duration_s]) {
      const text = String(value);
      for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
    }
  }
  return { sig: `${rows.length}:${hash}`, meta: `${key}:${rows.length}:${total}:${last}` };
}

function formatDateLabel() {
  const d = state.date;
  const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
  if (state.view === "day") return `${d.getFullYear()}年${pad(d.getMonth() + 1)}月${pad(d.getDate())}日`;
  if (state.view === "week") {
    const [monday] = rangeFor("week", d);
    const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
    return `${monday.getFullYear()}年${pad(monday.getMonth() + 1)}月${pad(monday.getDate())}日 - ${pad(sunday.getMonth() + 1)}月${pad(sunday.getDate())}日`;
  }
  return `${d.getFullYear()}年${pad(d.getMonth() + 1)}月`;
}

function formatDateSub() {
  const weekdays = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
  if (state.view === "day") return weekdays[state.date.getDay()];
  return state.view === "week" ? "本周" : "本月";
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function renderStats(cardTotals: Record<string, Totals>, label: string) {
  const defs = [
    ["day", "今日使用", "var(--accent)"],
    ["week", "本周使用", "var(--accent)"],
    ["month", "本月使用", "var(--accent)"],
  ] as const;
  const now = new Date();
  const statsEl = $("#stats");
  statsEl.innerHTML = "";
  for (const [key, name, color] of defs) {
    const totals = cardTotals[key];
    const total = Object.values(totals).reduce((a, b) => a + b, 0);
    const count = Object.keys(totals).length;
    const extra = key === "day"
      ? `${count} ${label}`
      : `日均 ${fmtShort(total / Math.max(1, key === "week" ? now.getDay() || 7 : now.getDate()))}`;
    const el = document.createElement("div");
    el.className = "stat";
    el.innerHTML = `
      <div class="stat-label"><span class="dot" style="background:${color}"></span>${name}</div>
      <div class="stat-value">${fmtShort(total)}</div>
      <div class="stat-extra">${extra}</div>`;
    statsEl.appendChild(el);
  }
}

function renderChart(buckets: number[], start: Date) {
  hideTip(); // 重画图表会把柱子全换掉、悬停目标消失：先收掉浮层，免得留个过期的
  const chart = $("#chart");
  const labelsEl = $("#chart-labels");
  const sub = $("#chart-sub");
  let labels: string[];
  if (state.view === "day") {
    labels = Array.from({ length: 24 }, (_, h) => (h % 6 === 0 ? `${h}` : ""));
    sub.textContent = "逐小时分布";
  } else if (state.view === "week") {
    labels = ["一", "二", "三", "四", "五", "六", "日"];
    sub.textContent = "每日 · 本周";
  } else {
    labels = buckets.map((_, i) => {
      const dayNum = start.getDate() + i;
      return i === 0 || i === buckets.length - 1 || dayNum % 5 === 0 ? `${dayNum}` : "";
    });
    sub.textContent = "每日 · 本月";
  }
  const max = Math.max(...buckets, 1);
  chart.innerHTML = buckets
    .map((v, i) => {
      const pct = v <= 0 ? 0 : Math.max(3, (v / max) * 100);
      return `<div class="col" data-i="${i}"><div class="bar" style="height:${pct}%"></div></div>`;
    })
    .join("");
  labelsEl.innerHTML = labels.map((l) => `<span class="lab">${l}</span>`).join("");

  // 浮层只绑在柱子上：柱子上方的空白、空桶都不该弹浮层（柱子底部对齐，所以
  // "落在柱子上" = 鼠标在柱子顶边以下；CSS 的 .bar::after 又补了 6px 命中区）
  chart.querySelectorAll<HTMLElement>(".col").forEach((col) => {
    const bar = col.firstElementChild as HTMLElement | null;
    if (!bar) return;
    bar.addEventListener("mouseenter", (e) => showChartTip(e, Number(col.dataset.i), start));
    bar.addEventListener("mousemove", positionTip);
    bar.addEventListener("mouseleave", hideTipSoon);
  });
}

function showChartTip(e: MouseEvent, i: number, start: Date) {
  const tip = document.getElementById("chart-tip");
  if (!tip) return;
  const { sMs, eMs, label } = bucketWindow(state.view, i, start);
  const totals = allocateWindow(state.rows, sMs, eMs);
  const entries = Object.entries(totals)
    .filter(([name]) => !isHiddenUI(name)) // 浮层不单列隐藏应用(其时长仍计入合计)
    .sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((a, [, v]) => a + v, 0);
  let html = `<div class="tip-title">${label}</div>`;
  if (!entries.length) {
    html += `<div class="tip-empty">无使用</div>`;
  } else {
    // 全量列出（不再截断成"还有 N 个"）：鼠标移进浮层后可直接滚轮翻看
    html += `<div class="tip-list">${entries
      .map(([name, secs]) => `<div class="tip-row"><span>${esc(friendly(name))}</span><span>${fmtShort(secs)}</span></div>`)
      .join("")}</div>`;
    html += `<div class="tip-total"><span>合计</span><span>${fmtShort(total)}</span></div>`;
  }
  cancelTipHide();
  tipScrollTarget = null; // 换了内容，取消上一轮还没滚完的动画
  tip.innerHTML = html;
  tip.style.display = "block";
  positionTip(e);
}

function positionTip(e: MouseEvent) {
  const tip = document.getElementById("chart-tip");
  if (!tip || tip.style.display === "none") return;
  const w = tip.offsetWidth;
  const hh = tip.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const x = Math.max(6, Math.min(e.clientX - w / 2, vw - w - 6));
  const y = Math.max(6, Math.min(e.clientY - hh - 12, vh - hh - 6));
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}

let tipHideTimer: number | undefined;

/** 取消待执行的隐藏（鼠标移进浮层、或从浮层移回柱子上时） */
function cancelTipHide() {
  if (tipHideTimer !== undefined) {
    clearTimeout(tipHideTimer);
    tipHideTimer = undefined;
  }
}

function hideTip() {
  cancelTipHide();
  tipScrollTarget = null; // 顺带停掉没滚完的动画
  const tip = document.getElementById("chart-tip");
  if (tip) tip.style.display = "none";
}

/** 延迟隐藏：留一点时间应付柱子之间 3px 的缝隙，避免闪一下 */
function hideTipSoon() {
  cancelTipHide();
  tipHideTimer = window.setTimeout(hideTip, 70);
}

// 浮层内列表的平滑滚动：把滚轮的目标位置记下来，动画逐帧逼近，
// 而不是直接 scrollTop += deltaY（那样一格一跳，很生硬）。
// 浮层列表只有 168px 高，而一格滚轮是 100px，必须缩小步长，否则一下就冲到底。
const TIP_WHEEL_STEP = 0.3; // 每格滚轮前进 100px × 0.3 ≈ 30px
const TIP_SCROLL_EASE = 0.18; // 每帧逼近剩余距离的比例（越小越缓）
let tipScrollTarget: number | null = null;
let tipScrollRaf = 0;

function smoothTipScroll(list: HTMLElement, delta: number) {
  const max = Math.max(0, list.scrollHeight - list.clientHeight);
  const base = tipScrollTarget ?? list.scrollTop;
  tipScrollTarget = Math.max(0, Math.min(max, base + delta * TIP_WHEEL_STEP));
  if (!tipScrollRaf) tipScrollRaf = requestAnimationFrame(stepTipScroll);
}

function stepTipScroll() {
  const list = document.querySelector<HTMLElement>(".chart-tip .tip-list");
  if (!list || tipScrollTarget === null) {
    tipScrollRaf = 0;
    return;
  }
  const diff = tipScrollTarget - list.scrollTop;
  if (Math.abs(diff) < 0.5) {
    list.scrollTop = tipScrollTarget;
    tipScrollTarget = null;
    tipScrollRaf = 0;
    return;
  }
  list.scrollTop += diff * TIP_SCROLL_EASE;
  tipScrollRaf = requestAnimationFrame(stepTipScroll);
}

/** 时间轴色块悬停：显示该时段的游玩时间 */
function showTextTip(text: string, e: MouseEvent) {
  const tip = document.getElementById("chart-tip");
  if (!tip) return;
  cancelTipHide();
  tip.innerHTML = `<div class="tip-title">${text}</div>`;
  tip.style.display = "block";
  positionTip(e);
}

/** 给（当前已渲染的）时间轴色块绑定悬停浮层 */
function bindTimelineTip() {
  document.querySelectorAll<HTMLElement>("#list .tl-block").forEach((b) => {
    b.addEventListener("mouseenter", (e) => showTextTip(b.dataset.tip || "", e));
    b.addEventListener("mousemove", positionTip);
    b.addEventListener("mouseleave", hideTipSoon);
  });
}

/** 展开某个应用在所选范围内的明细：日 = 时间段列表；周/月 = 每日条形。 */

// ---- 明细里的「历史趋势」 ----
// 7 天 / 30 天，最后一天固定是本机今天（含今天）。数据按需拉：只有用户展开趋势、
// 换档位或点重试时才发请求。普通自动刷新只按缓存重画 —— 既不会把已展开的趋势清掉，
// 也不会每个刷新周期重复查一遍 30 天。
//
// 缓存带「锚」：本地日 + 取数时戳 + 这次查询的起止日。日期标题和柱子都从同一个锚出，
// 所以跨过零点、或者隔一天再点开，都不会出现"标题换了、柱子还是昨天"。锚不是今天的
// 缓存一律作废重取；收起和换应用也会把这个应用的缓存丢掉 —— 再展开就是最新数据。
type TrendRange = 7 | 30;
type TrendAnchor = { day: string; capturedAt: number; start: Date; last: Date };
type TrendEntry = TrendAnchor & { days: TrendDay[] };
const trendCache = new Map<string, TrendEntry>(); // key = 应用 + 档位
const trend = {
  name: "", // 当前趋势属于哪个应用（换应用就重置；旧响应靠它作废）
  range: 7 as TrendRange,
  open: false,
  status: "idle" as "idle" | "loading" | "ready" | "error",
  days: [] as TrendDay[],
  anchor: null as TrendAnchor | null, // 这批数据锚在哪一天、查的是哪一段
  error: "",
};
let trendSeq = 0; // 请求序号：慢响应回来时，旧的那次直接作废

function trendKey(name: string, range: TrendRange) {
  return `${name}|${range}`;
}

/** 本机钟面的「今天」，用来判断一份缓存是不是今天取回来的。 */
function localDay(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtTrendDay(d: Date) {
  return `${pad(d.getMonth() + 1)}月${pad(d.getDate())}日`;
}

/** 趋势行里的短时长：0 就写 0（零记录日不跳过、也不画成破折号）。
    先归到整分再拆小时，免得出现 "1h 60m" / "60m"。 */
function fmtTrendTime(seconds: number) {
  const whole = Math.round(seconds);
  if (whole <= 0) return "0";
  const totalMinutes = Math.round(whole / 60);
  if (totalMinutes <= 0) return "<1m"; // 1~29 秒
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** 趋势块的内容：日期范围 + 7/30 切换 + 加载 / 空 / 失败重试 / 每天一行。 */
function trendBodyHTML(name: string): string {
  if (trend.name !== name || !trend.open) return "";
  // 标题用这批数据的锚（不是"现在"）：和柱子同源，跨零点也不会一半新一半旧
  const [fallbackStart, fallbackEnd] = trendWindow(trend.range);
  const start = trend.anchor?.start ?? fallbackStart;
  const last = trend.anchor?.last ?? new Date(fallbackEnd.getFullYear(), fallbackEnd.getMonth(), fallbackEnd.getDate() - 1);
  const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const captured = trend.status === "ready" && trend.anchor
    ? new Date(trend.anchor.capturedAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : "";
  const ranges = ([7, 30] as const)
    .map((r) => `<button type="button" data-trend-range="${r}" aria-pressed="${trend.range === r}">${r} 天</button>`)
    .join("");
  const total = trend.days.reduce((a, d) => a + d.seconds, 0);
  let body: string;
  if (trend.status === "loading") {
    body = `<div class="det-trend-msg" role="status">正在读取…</div>`;
  } else if (trend.status === "error") {
    body =
      `<div class="det-trend-msg" role="alert">读取失败：${esc(trend.error)}` +
      `<button type="button" class="det-trend-retry" data-trend-retry="${esc(name)}">重试</button></div>`;
  } else if (trend.status !== "ready") {
    body = "";
  } else if (total <= 0) {
    body = `<div class="det-trend-msg">这段时间没有记录</div>`;
  } else {
    const max = Math.max(...trend.days.map((d) => d.seconds), 1);
    const rows = trend.days
      .map((d) => {
        const pct = d.seconds <= 0 ? 0 : Math.max(3, (d.seconds / max) * 100);
        const text = fmtTrendTime(d.seconds);
        const label = `${d.date.getFullYear()}年${d.date.getMonth() + 1}月${d.date.getDate()}日 ${text}`;
        return `<div class="det-day det-trend-row" role="listitem" aria-label="${esc(label)}"><span class="det-day-name">${fmtTrendDay(d.date)}</span><div class="det-day-track"><div class="det-day-bar${d.seconds <= 0 ? " zero" : ""}" style="width:${pct}%"></div></div><span class="det-day-val">${text}</span></div>`;
      })
      .join("");
    body = `<div class="det-trend-list" role="list">${rows}</div>`;
  }
  return (
    `<div class="det-trend"><div class="det-trend-head"><span>历史趋势</span>` +
    `<span class="det-trend-range" role="group" aria-label="趋势范围">${ranges}</span></div>` +
    `<div class="det-trend-note">${ymd(start)} ~ ${ymd(last)} · 共 ${trend.range} 天${captured ? ` · 读取于 ${esc(captured)}` : ""}</div>` +
    `${body}</div>`
  );
}

/** 只重画明细里的趋势块，不重建列表（因此自动刷新不会打断展开状态）。 */
function paintTrend() {
  const detail = document.querySelector<HTMLElement>("#list .row-detail");
  if (!detail) return;
  const name = state.activeDetail;
  const open = trend.name === name && trend.open;
  const entry = detail.querySelector<HTMLButtonElement>("[data-trend-toggle]");
  if (entry) {
    entry.setAttribute("aria-expanded", String(open));
    entry.textContent = open ? "收起趋势" : "历史趋势";
  }
  const box = detail.querySelector<HTMLElement>("[data-trend-box]");
  if (!box) return;
  // 重画会换掉按钮，焦点要跟回去，不然键盘选中就掉到 body 上了
  const active = document.activeElement as HTMLElement | null;
  const keep = active?.dataset.trendRange
    ? `[data-trend-range="${active.dataset.trendRange}"]`
    : active?.dataset.trendRetry !== undefined
      ? "[data-trend-retry]"
      : active?.dataset.trendToggle !== undefined
        ? "[data-trend-toggle]"
        : "";
  box.innerHTML = trendBodyHTML(name);
  if (keep) detail.querySelector<HTMLElement>(keep)?.focus({ preventScroll: true });
}

async function fetchTrend(name: string, range: TrendRange) {
  const seq = ++trendSeq;
  const today = new Date(); // 查询窗口、分桶、标题共用这一个"今天"，跨零点也不会错开
  const [start, end] = trendWindow(range, today);
  const anchor: TrendAnchor = {
    day: localDay(today),
    capturedAt: Date.now(),
    start,
    last: new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1),
  };
  trend.status = "loading";
  trend.days = [];
  trend.anchor = anchor; // 加载态也先把范围显示出来
  trend.error = "";
  paintTrend();
  try {
    const rows = prepareRows(await invoke<UsageRow[]>("load_usage", { start: toISO(start), end: toISO(end) }));
    if (seq !== trendSeq) return; // 已经有更新的一次在飞：这条旧响应直接作废
    if (trend.name !== name || trend.range !== range) return; // 应用或档位已经换了
    const days = dailyTrend(rows, name, range, today); // 只算这个进程，不混别的应用
    trendCache.set(trendKey(name, range), { ...anchor, days });
    trend.days = days;
    trend.status = "ready";
  } catch (e) {
    if (seq !== trendSeq) return;
    if (trend.name !== name || trend.range !== range) return;
    trend.status = "error";
    trend.error = String(e);
  }
  paintTrend();
}

/** 缓存命中就直接画，不再发请求（同一个应用 7↔30 来回切只会各查一次）。 */
function ensureTrend(name: string, range: TrendRange) {
  const key = trendKey(name, range);
  const cached = trendCache.get(key);
  if (cached && cached.day === localDay()) {
    trendSeq++; // 命中缓存也要让在飞的旧请求作废，否则它晚一步回来会盖掉这份
    trend.days = cached.days;
    trend.anchor = { day: cached.day, capturedAt: cached.capturedAt, start: cached.start, last: cached.last };
    trend.status = "ready";
    trend.error = "";
    paintTrend();
    return;
  }
  if (cached) trendCache.delete(key); // 不是今天取的：作废重取
  void fetchTrend(name, range);
}

/** 让这个应用所有在飞的请求作废，并丢掉它的缓存。收起/换应用时用。 */
function dropTrend(name: string) {
  trendSeq++;
  const prefix = `${name}|`;
  for (const key of [...trendCache.keys()]) {
    if (key.startsWith(prefix)) trendCache.delete(key);
  }
}

function clearTrendView() {
  trend.open = false;
  trend.status = "idle";
  trend.days = [];
  trend.anchor = null;
  trend.error = "";
}

function resetTrend(name: string) {
  if (trend.name) dropTrend(trend.name); // 换应用：旧应用的在飞请求和缓存一起丢掉
  trend.name = name;
  trend.range = 7;
  clearTrendView();
}

function toggleTrendPanel() {
  const name = state.activeDetail;
  if (!name) return;
  if (trend.name !== name) resetTrend(name); // 换了应用：从关闭态重新开始
  trend.open = !trend.open;
  if (trend.open) {
    ensureTrend(name, trend.range);
  } else {
    // 收起即失效：在飞的请求作废、缓存丢掉，再展开重新取最新（同一天也一样）
    dropTrend(name);
    clearTrendView();
    paintTrend();
  }
}

function setTrendRange(range: TrendRange) {
  const name = state.activeDetail;
  if (!name || !trend.open) return;
  if (trend.range === range && trend.status !== "error") return; // 同一档位不重复查
  trend.range = range;
  ensureTrend(name, range); // 命中缓存会自己让旧请求失效，没命中就走 fetch
}

/** 明细面板底部那排按钮：「标记为游戏 / 取消标记」+「历史趋势」入口。 */
function detailActions(name: string): string {
  const on = isMarkedGame(name);
  const text = on ? "✓ 已算作游戏 · 点这里取消" : "标记为游戏";
  const open = trend.name === name && trend.open;
  const entry =
    `<button type="button" class="det-mark" data-trend-toggle="${esc(name)}" aria-expanded="${open}"` +
    ` title="这个应用最近 7 / 30 天每天用了多久">${open ? "收起趋势" : "历史趋势"}</button>`;
  return `<div class="det-actions"><button class="det-mark${on ? " on" : ""}" data-game-toggle="${esc(name)}">${text}</button>${entry}</div>`;
}

// 自动刷新只更新统计区域。按下和松开之间替换按钮会让浏览器丢掉 click。
function renderDetail(detail: HTMLElement, name: string) {
  if (!detail.firstElementChild) {
    detail.innerHTML = '<div class="det-head"><span></span><span></span></div>' +
      detailActions(name) + '<div data-detail-body></div>' +
      `<div data-trend-box>${trendBodyHTML(name)}</div>`;
  }
  const [start, end] = rangeFor(state.view, state.date);
  const rows = state.rows.filter((r) => r.process_name === name);
  const total = allocate(rows, start, end)[name] || 0;
  const head = detail.firstElementChild!;
  head.firstElementChild!.textContent = friendly(name);
  head.lastElementChild!.textContent = fmtDuration(total);
  const game = detail.querySelector<HTMLButtonElement>("[data-game-toggle]")!;
  const marked = isMarkedGame(name);
  if (game.classList.contains("on") !== marked) {
    game.classList.toggle("on", marked);
    game.textContent = marked ? "✓ 已算作游戏 · 点这里取消" : "标记为游戏";
  }
  const body = detail.querySelector<HTMLElement>("[data-detail-body]")!;
  if (state.view === "day") {
    const dayStartMs = calendarMs(start);
    const dayEndMs = calendarMs(end);
    const dayLen = dayEndMs - dayStartMs;
    const segs: { s: number; e: number; dur: number }[] = [];
    for (const r of rows) {
      const [rawS, rawE] = rowTimes(r);
      const s = Math.max(rawS, dayStartMs);
      const e = Math.min(rawE, dayEndMs);
      if (!(e > s) || r.duration_s <= 0) continue;
      segs.push({ s, e, dur: r.duration_s * (e - s) / (rawE - rawS) });
    }
    segs.sort((a, b) => a.s - b.s);
    // 前台窗口切换闪烁会把连续的游玩裂成很多小段；把相隔 ≤ 2 分钟的段合并成一块，显示更连贯
    const MERGE_GAP = 120000;
    const merged: { s: number; e: number; dur: number }[] = [];
    for (const g of segs) {
      const last = merged[merged.length - 1];
      if (last && g.s - last.e <= MERGE_GAP) {
        last.e = Math.max(last.e, g.e);
        last.dur += g.dur;
      } else {
        merged.push(g);
      }
    }
    const pct = (ms: number) => Math.max(0, Math.min(100, ((ms - dayStartMs) / dayLen) * 100));
    const fmtT = (t: number) => {
      const time = new Date(t);
      return `${pad(time.getUTCHours())}:${pad(time.getUTCMinutes())}:${pad(time.getUTCSeconds())}`;
    };
    const col = stableColor(name);
    const blocks = merged
      .map((g) => {
        const left = pct(g.s);
        const width = Math.max(pct(g.e) - left, 0.4);
        const tip = `${fmtT(g.s)}–${fmtT(g.e)} · ${fmtDuration(g.dur)}`;
        return `<div class="tl-block" data-tip="${esc(tip)}" style="left:${left}%;width:${width}%;background:${col}"></div>`;
      })
      .join("");
    const axis = ["0", "6", "12", "18", "24"].map((t) => `<span class="tl-tick">${t}</span>`).join("");
    const tl = `<div class="det-timeline"><div class="tl-track">${blocks}</div><div class="tl-axis">${axis}</div></div>`;
    const hint = merged.length
      ? `<div class="det-note">共 ${merged.length} 段 · 鼠标停在色块上看时段</div>`
      : `<div class="det-note">${state.date.toDateString() === new Date().toDateString() ? "今天未使用" : "当日未使用"}</div>`;
    body.innerHTML = tl + hint;
    return;
  }

  const buckets = dayBuckets(rows, start, end);
  const max = Math.max(...buckets, 1);
  const wd = ["日", "一", "二", "三", "四", "五", "六"];
  const items = buckets
    .map((v, i) => {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      const pct = v <= 0 ? 0 : Math.max(6, (v / max) * 100);
      const label = state.view === "week" ? `周${wd[d.getDay()]}` : `${d.getMonth() + 1}月${d.getDate()}日`;
      return `<div class="det-day"><span class="det-day-name">${label}</span><div class="det-day-track"><div class="det-day-bar" style="width:${pct}%"></div></div><span class="det-day-val">${v <= 0 ? "—" : fmtShort(v)}</span></div>`;
    })
    .join("");
  body.innerHTML = items;
}

function toggleDetail(rowEl: HTMLElement, name: string) {
  const list = $("#list");
  list.querySelectorAll(".row-detail").forEach((el) => el.remove());
  list.querySelectorAll(".row.active").forEach((el) => {
    el.classList.remove("active");
    el.setAttribute("aria-expanded", "false");
  });
  if (state.activeDetail === name) {
    state.activeDetail = "";
    // 明细关掉 = 趋势也收起：作废在飞请求、丢掉缓存，下次打开重新取最新
    dropTrend(name);
    clearTrendView();
    return;
  }
  state.activeDetail = name;
  if (trend.name !== name) resetTrend(name); // 换应用：趋势回到关闭态，在飞的旧请求按名称作废
  rowEl.classList.add("active");
  rowEl.setAttribute("aria-expanded", "true");
  const detail = document.createElement("div");
  detail.className = "row-detail";
  renderDetail(detail, name);
  rowEl.insertAdjacentElement("afterend", detail);
  bindTimelineTip();
}

let listFirstRender = true; // 首帧播放行入场动画,之后刷新不再重播
let appFilter = ""; // 应用列表搜索词（原始输入，比较时转小写）

/** 按搜索词隐藏不匹配的行（连同它展开的明细）。只影响列表显示，不动统计。 */
function applyFilter() {
  const list = $("#list");
  const q = appFilter.trim().toLowerCase();
  const rows = Array.from(list.querySelectorAll<HTMLElement>(".row"));
  let shown = 0;
  for (const row of rows) {
    const name = row.dataset.name ?? "";
    const hit = !q || friendly(name).toLowerCase().includes(q) || name.toLowerCase().includes(q);
    row.classList.toggle("filtered-out", !hit);
    const next = row.nextElementSibling;
    if (next && next.classList.contains("row-detail")) next.classList.toggle("filtered-out", !hit);
    if (hit) shown++;
  }
  list.querySelector(".filter-empty")?.remove();
  if (rows.length && !shown) {
    const div = document.createElement("div");
    div.className = "filter-empty";
    div.textContent = `没有匹配「${appFilter.trim()}」的应用`;
    list.appendChild(div);
  }
}

function renderList(selected: Totals, label: string) {
  const list = $("#list");
  const scrollTop = list.scrollTop; // 刷新前记录滚动位置,重建后恢复
  const focused = document.activeElement;
  // 明细里的趋势按钮没有 data-name，另走一条恢复路径（否则会跟着行按钮的匹配规则跑偏）
  const focusedAction =
    focused instanceof HTMLButtonElement && list.contains(focused) && !focused.dataset.name && !focused.dataset.gameToggle
      ? focused
      : null;
  const focusedButton =
    focused instanceof HTMLButtonElement && list.contains(focused) && !focusedAction ? focused : null;
  // 全量(含隐藏应用)用于总时长;列表只展示未隐藏的行
  const all = Object.entries(selected).filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]);
  const visible = all.filter(([name]) => !isHiddenUI(name));
  const hiddenCount = all.length - visible.length;
  const max = visible.length ? visible[0][1] : 1;
  if (state.activeDetail && !visible.some(([name]) => name === state.activeDetail)) {
    dropTrend(state.activeDetail);
    clearTrendView();
    state.activeDetail = "";
  }
  if (!visible.length) {
    const msg = hiddenCount ? `已隐藏 ${hiddenCount} 个应用（圆点连点 3 次可恢复）` : "暂无数据";
    list.innerHTML = `<div class="empty"><div>${msg}</div><div>使用电脑一段时间后再来看看吧</div></div>`;
    const total = all.reduce((a, [, s]) => a + s, 0);
    $("#total").textContent = total > 0 ? `${fmtDuration(total)}（共 ${visible.length} ${label} · ${hiddenCount} 隐藏）` : "";
  } else {
    list.querySelector(".empty")?.remove();
    const rows = new Map<string, HTMLButtonElement>();
    const names = new Set(visible.map(([name]) => name));
    list.querySelectorAll<HTMLButtonElement>(".row").forEach((row) => {
      const name = row.dataset.name!;
      if (names.has(name)) rows.set(name, row);
      else row.remove();
    });
    let detail = list.querySelector<HTMLElement>(".row-detail");
    if (!state.activeDetail) detail?.remove();
    // 按排名从前向后对齐，位置不变的行保持连接，保留焦点和悬停状态。
    let cursor = list.firstElementChild;
    for (const [name, secs] of visible) {
      let row = rows.get(name);
      if (!row) {
        row = document.createElement("button");
        row.type = "button";
        row.className = "row";
        row.dataset.name = name;
        row.innerHTML = '<span class="row-name"></span><span class="row-time"></span><span class="row-bar"></span>';
        (row.lastElementChild as HTMLElement).style.background = stableColor(name);
      }
      const expanded = state.activeDetail === name;
      row.classList.toggle("active", expanded);
      if (row.getAttribute("aria-expanded") !== String(expanded)) row.setAttribute("aria-expanded", String(expanded));
      const display = friendly(name);
      const title = row.firstElementChild!;
      if (title.firstElementChild?.textContent !== display) {
        title.innerHTML = `<span class="row-title">${esc(display)}</span>` +
          (display !== name ? `<span class="row-sub">${esc(name)}</span>` : "");
      }
      const time = row.children[1];
      const duration = fmtDuration(secs);
      if (time.textContent !== duration) time.textContent = duration;
      (row.lastElementChild as HTMLElement).style.width = `${(secs / max) * 100}%`;
      if (row !== cursor) list.insertBefore(row, cursor);
      cursor = row.nextElementSibling;
      if (expanded) {
        detail ??= document.createElement("div");
        detail.classList.add("row-detail");
        renderDetail(detail, name);
        if (detail !== cursor) list.insertBefore(detail, cursor);
        cursor = detail.nextElementSibling;
        bindTimelineTip();
      }
    }
    const total = all.reduce((a, [, s]) => a + s, 0);
    const summary = `${fmtDuration(total)}（共 ${visible.length} ${label}${hiddenCount ? ` · ${hiddenCount} 隐藏` : ""}）`;
    if ($("#total").textContent !== summary) $("#total").textContent = summary;
  }
  // 刷新(非首帧)不重播入场动画,并恢复滚动位置
  list.classList.toggle("no-anim", !listFirstRender);
  listFirstRender = false;
  applyFilter(); // 刷新后保持搜索过滤
  list.scrollTop = scrollTop;
  if (focused === document.activeElement) return;
  if (focusedButton) {
    const replacement = Array.from(list.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
      button.dataset.name === focusedButton.dataset.name && button.dataset.gameToggle === focusedButton.dataset.gameToggle,
    );
    replacement?.focus({ preventScroll: true });
  } else if (focusedAction) {
    const keep = focusedAction.dataset.trendRange
      ? `[data-trend-range="${focusedAction.dataset.trendRange}"]`
      : focusedAction.dataset.trendRetry !== undefined
        ? "[data-trend-retry]"
        : "[data-trend-toggle]";
    list.querySelector<HTMLButtonElement>(`.row-detail ${keep}`)?.focus({ preventScroll: true });
  }
}

// 弹窗打开时给 body 加 modal-open：CSS 里据此把 #app 轻微糊掉（3px）。
// 本窗口 backdrop-filter 不渲染，所以"糊弹窗背后"只能糊 #app 自己。
// 两个弹窗共用这一个判定。
function syncModalBlur() {
  const open =
    !$("#hide-modal").classList.contains("hidden") ||
    !$("#settings-modal").classList.contains("hidden");
  document.body.classList.toggle("modal-open", open);
}

function openHideModal() {
  const modal = $("#hide-modal");
  const listEl = $("#hide-list");
  const [start, end] = rangeFor(state.view, state.date);
  const totals = allocate(state.rows, start, end);
  const entries = Object.entries(totals)
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1]);
  listEl.innerHTML = "";
  if (!entries.length) {
    listEl.innerHTML = `<div class="hide-empty">当前范围内没有可操作的应用</div>`;
  } else {
    for (const [name, secs] of entries) {
      const display = friendly(name);
      const hide = isHiddenUI(name);
      const item = document.createElement("label");
      item.className = "hide-item" + (hide ? " hidden-check" : "");
      item.innerHTML = `
        <input type="checkbox" data-name="${esc(name)}" ${hide ? "checked" : ""} />
        <span class="hide-name">${esc(display)}</span>
        <span class="hide-time">${fmtShort(secs)}</span>`;
      listEl.appendChild(item);
    }
    listEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener("change", () => {
        const name = cb.dataset.name ?? "";
        const low = name.toLowerCase();
        if (cb.checked) hiddenUI.add(low);
        else hiddenUI.delete(low);
        saveHiddenUI();
        cb.closest(".hide-item")?.classList.toggle("hidden-check", cb.checked);
        load(true); // 强制刷新:隐藏集变化不改变 metaSig,普通 load 会短路而不更新列表
      });
    });
  }
  modal.classList.remove("hidden");
  syncModalBlur();
}

function closeHideModal() {
  $("#hide-modal").classList.add("hidden");
  syncModalBlur();
}

// load() 的请求序号：慢响应压着下一拍回来时，旧的那次直接作废，
// 不能让它把状态/签名写回去（否则界面退回旧数据，且要再等一拍才纠正）。
let loadSeq = 0;
let renderedCardsSig = "";
let cachedSelectionKey = "";
let cachedSelectionMeta = "";
let cachedSelectionRows: UsageRow[] = [];
let cachedSelectionRowsSig = "";
let selectionMetaCheckedAt = 0;
let renderedListSig = "";
let renderedChartSig = "";

// 同时只跑一条查询链。连点时立刻让旧响应失效，只保留最后的目标。
let queuedForce = false;
let queuedDir = 0;
async function load(force = false, dir = 0) {
  loadSeq++;
  queuedForce ||= force;
  queuedDir = dir;
  if (pendingLoads) return;
  pendingLoads++;
  try {
    for (;;) {
      const seq = loadSeq;
      await loadUsage(queuedForce, seq, queuedDir);
      if (seq === loadSeq) break;
    }
  } finally {
    queuedForce = false;
    pendingLoads--;
  }
}

async function loadUsage(force: boolean, mySeq: number, dir: number) {
  const now = new Date();
  const cardRanges = {
    day: rangeFor("day", now),
    week: rangeFor("week", now),
    month: rangeFor("month", now),
  };
  const selected = rangeFor(state.view, state.date);
  const selectionKey = `${state.view}:${toISO(selected[0])}:${toISO(selected[1])}:${state.gameMode ? 1 : 0}`;
  const selectionChanged = selectionKey !== cachedSelectionKey;
  let selectionRows = cachedSelectionRows;
  let selectionRowsChanged = false;
  let summaries: UsageSummaries;
  try {
    // 顶部只取数据库分组汇总，不把整月明细为每秒刷新重新搬进前端。
    summaries = await invoke<UsageSummaries>("load_usage_summaries", {
      dayStart: toISO(cardRanges.day[0]), dayEnd: toISO(cardRanges.day[1]),
      weekStart: toISO(cardRanges.week[0]), weekEnd: toISO(cardRanges.week[1]),
      monthStart: toISO(cardRanges.month[0]), monthEnd: toISO(cardRanges.month[1]),
    });
    if (mySeq !== loadSeq) return;
    const includesNow = selected[0].getTime() <= now.getTime() && selected[1].getTime() > now.getTime();
    if (force || selectionChanged || includesNow || Date.now() - selectionMetaCheckedAt >= 60_000) {
      // 切换日期时必读明细。直接用同一份原始行计算标记，省掉一次查询。
      const range = { start: toISO(selected[0]), end: toISO(selected[1]) };
      let needRows = force || selectionChanged;
      if (!needRows) {
        const meta = await invoke<UsageMeta>("load_usage_meta", range);
        if (mySeq !== loadSeq) return;
        needRows = `${selectionKey}:${meta.row_count}:${meta.total_duration_s}:${meta.max_ended_at}` !== cachedSelectionMeta;
      }
      if (needRows) {
        selectionRows = await invoke<UsageRow[]>("load_usage", range);
        if (mySeq !== loadSeq) return;
        const { sig, meta } = usageSignature(selectionRows, selectionKey);
        cachedSelectionRowsSig = sig;
        cachedSelectionMeta = meta;
        cachedSelectionRows = selectionRows;
        selectionRowsChanged = true;
      }
      selectionMetaCheckedAt = Date.now();
    }
  } catch (e) {
    const msg = String(e);
    if (mySeq !== loadSeq) return; // 旧响应，作废（错误也别显示）
    if (msg === "PAUSED_NO_DATABASE") {
      RECORDING = false;
      cachedSelectionKey = cachedSelectionMeta = cachedSelectionRowsSig = "";
      renderedCardsSig = renderedListSig = renderedChartSig = "";
      cachedSelectionRows = [];
      state.rows = [];
      state.activeDetail = "";
      trendSeq++;
      trendCache.clear();
      clearTrendView();
      hideTip();
      hideError();
      const label = state.gameMode ? "款游戏" : "个应用";
      renderStats({ day: {}, week: {}, month: {} }, label);
      renderList({}, label);
      const emptyBuckets = state.view === "day" ? hourBuckets : dayBuckets;
      renderChart(emptyBuckets([], selected[0], selected[1]), selected[0]);
      $("#update-label").textContent = "已暂停";
      $("#today").classList.toggle("hidden", !showTodayBtn());
      $("#date-label").textContent = formatDateLabel();
      $("#date-sub").textContent = formatDateSub();
      return;
    }
    // 别人拿到包、第一次跑：文件夹里还没有 chrono.db（连表都没有）。
    // 这时别摆一句"数据损坏"吓人 —— 直接把记录后台拉起来，它会建库建表，
    // 过两秒重试一次，界面就正常了。只自愈一次，免得反复拉进程。
    if (!dbHealTried && /no such table|unable to open|does not exist|cannot open/i.test(msg)) {
      const enabled = await invoke<boolean>("recording_get").catch(() => false);
      if (mySeq !== loadSeq) return;
      if (!enabled) {
        showError("记录已暂停或配置不可读，未启动记录后台。");
        return;
      }
      dbHealTried = true;
      showError("还没有记录数据：正在启动记录后台并建库…（几秒后自动刷新）");
      void invoke("tracker_start")
        .then(() => window.setTimeout(() => void load(true), 2500))
        .catch((error) => {
          if (mySeq === loadSeq) showError(String(error));
        });
      return;
    }
    showError(`数据加载失败：${msg}`);
    return;
  }
  if (mySeq !== loadSeq) return; // 旧响应，作废
  // 数据就绪才抓取离场层，等待期间不遮挡列表或重复布局。
  if (dir && selectionChanged && !pageGhost) {
    pageGhost = snapshotPages();
    if (pageGhost) void playPageFlip(dir).catch(stopPageFlip);
  }
  // 数据没变化时下面的渲染会短路，所以这两个与数据无关的 UI 必须先更新：
  // 否则空闲期点刷新时「更新于」不动、跨零点后「今天」按钮也不出现。
  // 「后台记录」关着时不更新它 —— 时间停住，一眼看出没在记。
  if (RECORDING) {
    $("#update-label").textContent = `更新于 ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  }
  $("#today").classList.toggle("hidden", !showTodayBtn());
  hideError(); // meta 查询成功即说明数据库可读，错误条该收了（否则短路时会一直挂着）
  const keepName = (name: string) => state.gameMode
    ? GAMES.has(name.toLowerCase())
    : !HIDDEN.has(name.toLowerCase());
  // 慢响应可能压着下一拍回来；旧响应不能覆盖较新的数据或 DOM。
  if (mySeq !== loadSeq) return;
  cachedSelectionKey = selectionKey;
  const cardTotals = Object.fromEntries(
    (Object.keys(cardRanges) as Array<keyof typeof cardRanges>).map((key) => [
      key,
      Object.fromEntries(Object.entries(summaries[key]).filter(([name]) => keepName(name))),
    ]),
  ) as Record<keyof typeof cardRanges, Totals>;
  const label = state.gameMode ? "款游戏" : "个应用";
  const cardsSig = JSON.stringify(
    Object.fromEntries(Object.entries(cardTotals).map(([key, totals]) => [key, Object.entries(totals).sort(([a], [b]) => a.localeCompare(b))])),
  );
  if (force || cardsSig !== renderedCardsSig) {
    renderedCardsSig = cardsSig;
    renderStats(cardTotals, label);
  }
  if (force || selectionChanged || selectionRowsChanged) {
    const filtered = prepareRows(selectionRows.filter((row) => keepName(row.process_name)));
    state.rows = filtered;
    const selectedTotals = allocate(filtered, selected[0], selected[1]);
    const listSig = `${cachedSelectionRowsSig}:${JSON.stringify(Object.entries(selectedTotals).sort(([a], [b]) => a.localeCompare(b)))}`;
    if (force || selectionChanged || listSig !== renderedListSig) {
      renderedListSig = listSig;
      renderList(selectedTotals, label);
    }
    const buckets = state.view === "day"
      ? hourBuckets(filtered, selected[0], selected[1])
      : dayBuckets(filtered, selected[0], selected[1]);
    const chartSig = `${selectionKey}:${buckets.join(",")}`;
    if (force || selectionChanged || chartSig !== renderedChartSig) {
      renderedChartSig = chartSig;
      renderChart(buckets, selected[0]);
    }
  }

  $("#date-label").textContent = formatDateLabel();
  $("#date-sub").textContent = formatDateSub();
}

/** 是否显示「今天」按钮：不在当前日/周/月视图时才显示，便于一键跳回。 */
function showTodayBtn() {
  const now = new Date();
  if (state.view === "day") return state.date.toDateString() !== now.toDateString();
  if (state.view === "week") {
    const [curMonday] = rangeFor("week", now);
    const [selMonday] = rangeFor("week", state.date);
    return curMonday.getTime() !== selMonday.getTime();
  }
  return state.date.getFullYear() !== now.getFullYear() || state.date.getMonth() !== now.getMonth();
}

/** 错误条：数据加载失败时给出提示，而不是静默让「更新于」时间停滞。 */
function showError(msg: string) {
  const bar = $("#error-bar");
  if (!bar) return;
  bar.textContent = msg;
  bar.classList.remove("hidden");
}

function hideError() {
  const bar = $("#error-bar");
  if (bar) bar.classList.add("hidden");
}

// ---- 换日动画：整块横推 ----
// 统计 / 图表 / 列表三块跟方向推过去，头部（标题、日期、日周月）不动。
// 先把当前这一屏克隆一份盖在原位当"正在离开"的那一半，再让真正的那层从另一侧推回来，
// 跑完删掉克隆。只用 transform + opacity —— 大块玻璃上叠 filter / perspective 会让
// WebView2 掉帧（试过 3D 翻页，手感发"飘"就是它）。
const PAGE_SLIDE = { dist: 36, out: 210, in: 230, ease: "cubic-bezier(.22,.61,.36,1)" };
let pageGhost: HTMLElement | null = null;
let pageAnims: Animation[] = [];
let pageFlipTimer = 0;


// 注意：这里**不**按 prefers-reduced-motion 跳过。这台机器的系统「显示动画」是关着的
// （SPI_GETCLIENTAREAANIMATION = 0），WebView2 因此一直报 reduce —— 按它判断的话
// 这个翻页永远都不会播。翻页本身是用户点名要的，不做这个降级。

function stopPageFlip() {
  window.clearTimeout(pageFlipTimer);
  pageAnims.forEach((a) => a.cancel());
  pageAnims = [];
  pageGhost?.remove();
  pageGhost = null;
}

// 长列表的离场层只复制可见行。行高不一致或有搜索过滤时走完整快照。
function clonePageLayer(live: HTMLElement) {
  const list = live.querySelector<HTMLElement>(".list");
  const card = list?.parentElement;
  if (!list || !card || card.parentElement !== live || list.childElementCount < 40 ||
      appFilter.trim() || state.activeDetail || !list.clientHeight) return live.cloneNode(true) as HTMLElement;
  const height = list.firstElementChild?.getBoundingClientRect().height;
  if (!height) return live.cloneNode(true) as HTMLElement;
  const first = Math.max(0, Math.floor(list.scrollTop / height) - 1);
  const end = Math.min(list.childElementCount, Math.ceil((list.scrollTop + list.clientHeight) / height) + 1);
  const copy = list.cloneNode(false) as HTMLElement;
  const spacer = (count: number) => {
    const el = document.createElement("div");
    el.style.height = `${count * height}px`;
    copy.append(el);
  };
  spacer(first);
  for (let i = first; i < end; i++) copy.append(list.children[i].cloneNode(true));
  spacer(list.childElementCount - end);
  const panel = card.cloneNode(false);
  for (const child of card.children) panel.appendChild(child === list ? copy : child.cloneNode(true));
  const layer = live.cloneNode(false) as HTMLElement;
  for (const child of live.children) layer.append(child === card ? panel : child.cloneNode(true));
  return layer;
}

/** 把当前这一屏按原位置复制一份盖住（同宽同高），当作翻页时离开的那一半。 */
function snapshotPages(): HTMLElement | null {
  const live = document.getElementById("pages");
  const app = document.getElementById("app");
  if (!live || !app) return null;
  const box = live.getBoundingClientRect();
  const host = app.getBoundingClientRect();
  const ghost = clonePageLayer(live);
  ghost.removeAttribute("id");
  ghost.classList.add("pages-ghost");
  ghost.style.left = `${box.left - host.left}px`;
  ghost.style.top = `${box.top - host.top}px`;
  ghost.style.width = `${box.width}px`;
  ghost.style.height = `${box.height}px`;
  ghost.inert = true;
  const copyList = ghost.querySelector<HTMLElement>(".list");
  copyList?.classList.add("no-anim"); // 快照不重播首屏行入场动画
  const scroll = live.querySelector(".list")?.scrollTop ?? 0;
  app.appendChild(ghost);
  if (copyList && scroll) copyList.scrollTop = scroll;
  return ghost;
}

function playPageFlip(dir: number) {
  const live = document.getElementById("pages");
  const ghost = pageGhost;
  if (!live || !ghost || !ghost.isConnected || pageAnims.length) return Promise.resolve();
  const { dist, ease } = PAGE_SLIDE;
  // 只用 transform + opacity：大块玻璃上加 filter / perspective 会让 WebView2 掉帧
  const leave = ghost.animate(
    [
      { transform: "none", opacity: 1 },
      { transform: `translate3d(${-dir * dist}px,0,0)`, opacity: 0 },
    ],
    { duration: PAGE_SLIDE.out, easing: ease, fill: "both" },
  );
  const enter = live.animate(
    [
      { transform: `translate3d(${dir * dist}px,0,0)`, opacity: 0 },
      { transform: "none", opacity: 1 },
    ],
    { duration: PAGE_SLIDE.in, easing: ease, fill: "both" },
  );
  pageAnims = [leave, enter];

  return new Promise<void>((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      stopPageFlip(); // 撤掉 fill + 删掉克隆：live 回到自然状态
      resolve();
    };
    const total = Math.max(PAGE_SLIDE.out, PAGE_SLIDE.in);
    pageFlipTimer = window.setTimeout(settle, total * 1.5 + 80); // 兜底：finished 不触发也别留克隆
    Promise.allSettled(pageAnims.map((a) => a.finished)).then(settle);
  });
}

function navigate(dir: number) {
  closeDatePop();
  let d: Date;
  if (state.view === "month") {
    // 用 new Date(y, m+dir, 1) 避免 setMonth 在 31 号跳飞（如 8/31 → 10/1）
    d = new Date(state.date.getFullYear(), state.date.getMonth() + dir, 1);
  } else {
    d = new Date(state.date);
    if (state.view === "day") d.setDate(d.getDate() + dir);
    else d.setDate(d.getDate() + dir * 7);
  }
  state.date = d;
  void load(false, dir);
}

function switchView(view: string) {
  hideTip();
  closeDatePop();
  state.view = view as typeof state.view;
  state.date = new Date();
  document.querySelectorAll("#segmented button").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-view") === view);
  });
  moveIndicator(view);
  load();
}

function gotoToday() {
  closeDatePop();
  const back = state.date.getTime() > Date.now(); // 从未来回来 = 往前翻，从过去回来 = 往后翻
  state.date = new Date();
  state.view = "day";
  document.querySelectorAll("#segmented button").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-view") === "day");
  });
  moveIndicator("day");
  void load(false, back ? -1 : 1);
}

/* ============================================================================
   日期弹层：点标题栏的日期 → 弹出一个小日历 → 选一天跳过去。
   为什么要它：只有 ‹ › 的话，想回到"上个月 12 号"得点很多下；用久了根本回不去。
   ============================================================================ */

/** 每个月「哪几天有记录」，用来画小点。key = "2026-9"。每次打开弹层清空一次。 */
let dpHasData = new Map<string, Set<number>>();
let dpMonth = new Date();
let dpRenderSeq = 0;

async function monthDaysWithData(y: number, m: number): Promise<Set<number>> {
  const key = `${y}-${m}`;
  const cache = dpHasData;
  const hit = cache.get(key);
  if (hit) return hit;
  const days = new Set<number>();
  try {
    const start = new Date(y, m, 1);
    const end = new Date(y, m + 1, 1);
    const rows = prepareRows(await invoke<UsageRow[]>("load_usage", { start: toISO(start), end: toISO(end) }));
    dayBuckets(rows, start, end).forEach((v, i) => {
      if (v > 0) days.add(i + 1);
    });
    cache.set(key, days);
  } catch {
    // 查不到就不画点：别让"看不了哪天有记录"把选日期这件事也拦下来
  }
  return days;
}

function closeDatePop() {
  dpRenderSeq++;
  const pop = $("#date-pop");
  if (pop) pop.classList.add("hidden");
  $("#date-btn").setAttribute("aria-expanded", "false");
}

async function renderDatePop() {
  const renderSeq = ++dpRenderSeq;
  const y = dpMonth.getFullYear();
  const m = dpMonth.getMonth();
  $("#dp-title").textContent = `${y} 年 ${m + 1} 月`;
  const lead = (new Date(y, m, 1).getDay() + 6) % 7; // 周一开头
  const gridStart = new Date(y, m, 1 - lead);
  const rows = Math.ceil((lead + new Date(y, m + 1, 0).getDate()) / 7);
  const todayKey = new Date().toDateString();
  const selKey = state.date.toDateString();
  const grid = $("#dp-grid");
  const dayButtons = new Map<number, HTMLButtonElement>();
  grid.innerHTML = "";
  for (let i = 0; i < rows * 7; i++) {
    const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
    const inMonth = d.getMonth() === m;
    const b = document.createElement("button");
    b.type = "button";
    b.className =
      "dp-day" +
      (inMonth ? "" : " dim") +
      (d.toDateString() === todayKey ? " today" : "") +
      (d.toDateString() === selKey ? " sel" : "");
    b.textContent = String(d.getDate());
    b.title = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
    b.setAttribute("aria-label", b.title);
    if (d.toDateString() === todayKey) b.setAttribute("aria-current", "date");
    if (inMonth) dayButtons.set(d.getDate(), b);
    b.addEventListener("click", () => {
      // 视图保持不变：日视图看那天、周视图看那周、月视图看那月 —— 它只是个日期导航
      state.date = d;
      closeDatePop();
      $("#date-btn").focus();
      load();
    });
    grid.appendChild(b);
  }
  const has = await monthDaysWithData(y, m);
  if (renderSeq !== dpRenderSeq) return;
  for (const day of has) dayButtons.get(day)?.classList.add("has");
}

function openDatePop() {
  dpMonth = new Date(state.date.getFullYear(), state.date.getMonth(), 1);
  dpHasData = new Map(); // 每次打开都读取最新标记，旧请求只保留在自己的缓存里
  $("#date-pop").classList.remove("hidden");
  $("#date-btn").setAttribute("aria-expanded", "true");
  void renderDatePop();
}

function toggleTrend() {
  hideTip();
  state.trendMode = !state.trendMode;
  document.body.classList.toggle("trend-on", state.trendMode);
  $("#trend").classList.toggle("on", state.trendMode);
  load();
}

function toggleGame() {
  state.gameMode = !state.gameMode;
  $("#game").classList.toggle("on", state.gameMode);
  load();
}

function moveIndicator(view: string) {
  const seg = $("#segmented");
  const btn = seg.querySelector<HTMLButtonElement>(`[data-view="${view}"]`);
  if (!btn) return;
  const indicator = $("#seg-indicator");
  const x = btn.offsetLeft;
  const width = `${btn.offsetWidth}px`;
  indicator.style.transform = `translateX(${x}px)`;
  if (indicator.style.width !== width) indicator.style.width = width;
}

/** 自绘无边框标题栏：拖拽区 + 最小化/最大化/关闭 + 阴影 */
function bindTitlebar() {
  const appWindow = getCurrentWindow();
  const maxBtn = $("#tb-max");
  const titlebar = $("#titlebar");

  const syncMaxIcon = () =>
    appWindow
      .isMaximized()
      .then((max) => maxBtn.classList.toggle("is-max", max))
      .catch(() => {});

  // 标题栏整条可拖拽（按钮除外）：显式调用 startDragging，比 data-tauri-drag-region 更可控
  titlebar.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".tb-controls")) return;
    if ((e.target as HTMLElement).closest(".tb-dot")) return; // 圆点留作彩蛋连点,不拖拽
    noteDragStart();
    e.preventDefault();
    appWindow.startDragging().catch(() => {});
  });

  $("#tb-min").addEventListener("click", () => appWindow.minimize().catch(() => {}));
  maxBtn.addEventListener("click", () => {
    appWindow
      .isMaximized()
      .then((max) => (max ? appWindow.unmaximize() : appWindow.maximize()))
      .then(syncMaxIcon)
      .catch(() => {});
  });
  $("#tb-close").addEventListener("click", () => appWindow.close().catch(() => {}));

  // 最大化/还原时同步图标；拖到顶也能自动切回「还原」图标
  appWindow.onResized(syncMaxIcon).catch(() => {});
  // 不设投影：DWM 的投影是按「窗口矩形 + 系统 8px 圆角」画的，而这块玻璃自己的圆角是 26px，
  // 一开就会在四个角露出方形的投影边（看着像角上多出来一块）。窗口本体已经透出桌面，
  // 没有投影反而更贴。
  appWindow.setShadow(false).catch(() => {});
}

function bind() {
  bindTitlebar();
  $("#theme").addEventListener("click", () => {
    if (performance.now() - fallbackPressAt < 400) return; // 这一按已被兜底处理过
    toggleTheme();
  });

  // 过渡动画期间整页收不到指针事件（Chromium 屏蔽命中测试），按钮的 click 根本不会触发：
  // 在捕获阶段按坐标接管这一按，于是动画途中连点也能立刻切，不用等它转完。
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!activeVT) return; // 没在动画中：正常走按钮自己的 click
      const r = $("#theme").getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
      e.preventDefault(); // 此时事件目标是 <html>，别让它顺带选中文字
      fallbackPressAt = performance.now();
      toggleTheme();
    },
    true,
  );

  // 刷新间隔：设置面板里一组横排选项，点一下即切换
  const refreshPills = document.querySelectorAll<HTMLButtonElement>("#refresh-pills button");
  const markRefresh = () => {
    const cur = String(currentRefreshSeconds());
    refreshPills.forEach((b) => b.classList.toggle("active", b.dataset.value === cur));
  };
  refreshPills.forEach((b) => {
    b.addEventListener("click", () => {
      localStorage.setItem(REFRESH_KEY, b.dataset.value || "60");
      markRefresh();
      armRefresh();
      load(true);
    });
  });
  markRefresh();

  bindBackdropSettings(reloadBackdropInterval);

  // 「?」按钮：点击把反馈邮箱复制到剪贴板，并在浮层里回一句结果
  $("#feedback").addEventListener("click", async () => {
    const mail = "zhangxifan3@163.com";
    let ok = true;
    try {
      await navigator.clipboard.writeText(mail);
    } catch {
      // WebView2 里 Clipboard API 偶尔不可用，退回老办法
      try {
        const ta = document.createElement("textarea");
        ta.value = mail;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch {
        ok = false;
      }
    }
    const hint = document.getElementById("fb-hint");
    if (hint) {
      hint.textContent = ok ? "已复制到剪贴板 ✓" : "复制失败，请手动输入";
      window.setTimeout(() => {
        hint.textContent = "点一下可直接复制";
      }, 1800);
    }
  });
  $("#prev").addEventListener("click", () => navigate(-1));
  $("#next").addEventListener("click", () => navigate(1));
  $("#today").addEventListener("click", gotoToday);
  $("#game").addEventListener("click", toggleGame);
  $("#trend").addEventListener("click", toggleTrend);

  // 日期弹层：点日期开合；翻月；「今天」；点别处或 Esc 关掉
  $("#date-btn").addEventListener("click", (e) => {
    e.stopPropagation(); // 不然冒泡到下面那个 document 监听里，刚开就被关
    if ($("#date-pop").classList.contains("hidden")) openDatePop();
    else closeDatePop();
  });
  $("#dp-prev").addEventListener("click", () => {
    dpMonth = new Date(dpMonth.getFullYear(), dpMonth.getMonth() - 1, 1);
    void renderDatePop();
  });
  $("#dp-next").addEventListener("click", () => {
    dpMonth = new Date(dpMonth.getFullYear(), dpMonth.getMonth() + 1, 1);
    void renderDatePop();
  });
  $("#dp-today").addEventListener("click", () => {
    gotoToday();
    $("#date-btn").focus();
  });
  document.addEventListener("click", (e) => {
    if ($("#date-pop").classList.contains("hidden")) return;
    if ((e.target as HTMLElement).closest("#date-pop, #date-btn")) return;
    closeDatePop();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#date-pop").classList.contains("hidden")) {
      closeDatePop();
      $("#date-btn").focus();
    }
  });
  $("#list").addEventListener("click", (e) => {
    const rowEl = (e.target as HTMLElement).closest<HTMLElement>(".row");
    if (!rowEl) return;
    const name = rowEl.dataset.name;
    if (!name) return;
    toggleDetail(rowEl, name);
  });
  // 明细面板里的「标记为游戏 / 取消标记」。按钮在 .row-detail 里而不是 .row 里，
  // 所以上面那个 handler 碰不到它，得单独挂一个。
  $("#list").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-game-toggle]");
    if (!btn) return;
    e.stopPropagation();
    void toggleGameMark(btn.dataset.gameToggle || "");
  });
  // 明细里的「历史趋势」：展开/收起、7/30 切换、失败重试。同样是 .row-detail 里的按钮。
  $("#list").addEventListener("click", (e) => {
    const el = e.target as HTMLElement;
    if (el.closest("[data-trend-toggle]")) {
      e.stopPropagation();
      toggleTrendPanel();
      return;
    }
    const range = el.closest<HTMLElement>("[data-trend-range]");
    if (range) {
      e.stopPropagation();
      setTrendRange(Number(range.dataset.trendRange) === 30 ? 30 : 7);
      return;
    }
    if (el.closest("[data-trend-retry]")) {
      e.stopPropagation();
      const name = state.activeDetail;
      if (name && trend.name === name) void fetchTrend(name, trend.range);
    }
  });
  document.querySelectorAll("#segmented button").forEach((b) => {
    b.addEventListener("click", () => switchView(b.getAttribute("data-view") || "day"));
  });

  // 应用搜索：只过滤列表显示，Escape 清空
  const search = $("#app-search") as HTMLInputElement;
  search.addEventListener("input", () => {
    appFilter = search.value;
    applyFilter();
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      search.value = "";
      appFilter = "";
      applyFilter();
      search.blur();
    }
  });

  // 彩蛋：标题栏圆点 2 秒内连点 3 次 → 打开「隐藏应用」弹窗（独立小窗）
  let dotClicks: number[] = [];
  $("#tb-dot").addEventListener("click", () => {
    const now = performance.now();
    dotClicks = dotClicks.filter((t) => now - t < 2000);
    dotClicks.push(now);
    if (dotClicks.length >= 3) {
      dotClicks = [];
      const [s, e] = rangeFor(state.view, state.date);
      void openModal("hide", JSON.stringify({ start: toISO(s), end: toISO(e) }));
    }
  });

  // 设置弹窗：齿轮按钮打开（独立小窗，可拖到主窗口之外）
  // 设置弹窗：齿轮按一下开、再按一下关（用户就是这么想的）。
  // 300ms 内连点忽略第二次，免得双击变成"开了又立刻关"。
  let gearAt = 0;
  $("#settings").addEventListener("click", () => {
    const now = performance.now();
    if (now - gearAt < 300) return;
    gearAt = now;
    void invoke<boolean>("modal_open", { kind: "settings" })
      .then((open) => {
        if (open) void invoke("close_modal", { kind: "settings" }).catch(() => {});
        else void openModal("settings");
      })
      .catch(() => void openModal("settings"));
  });

  // 弹窗里改了设置 / 勾了隐藏 → 主窗口跟着刷新
  void listen<{ what: string }>("chrono-settings-changed", ({ payload }) => {
    if (payload.what === "purge") {
      dbHealTried = false;
      closeDatePop();
      dpHasData = new Map();
      void load(true);
    }
    if (payload.what === "backdrop") {
      reloadBackdropInterval();
      return;
    }
    armRefresh();
    refreshRecPill(); // 「后台记录」被改过的话，顶栏那颗状态胶囊也要跟着变
    // 顺便把「后台记录」的真实状态读回来：关着就不再刷「更新于」，开着立刻恢复跳
    void invoke<boolean>("recording_get")
      .then((on) => {
        RECORDING = on;
        if (on && payload.what !== "purge") void load(true);
      })
      .catch(() => {});
  });
  void listen("chrono-modal-hello", () => {
    void emit("chrono-modal-theme", document.documentElement.getAttribute("data-theme") || "dark");
  });
  void listen("chrono-hidden-changed", () => {
    loadHiddenUI(); // 弹窗窗口刚改了 localStorage，主窗内存里那份是旧的，必须重读
    void load(true);
  });
  // 设置弹窗里点了「重新扫描游戏」→ 名单可能变了，重读配置再重画
  void listen("chrono-games-changed", () => {
    void refreshGames();
  });
  // 弹窗拖动后会把自己的位置报过来 —— 位置只由主窗口记，避免两个窗口各写各的
  void listen<{ kind: string; x: number; y: number }>("chrono-modal-moved", (e) => {
    const p = e.payload;
    if (!p || (p.kind !== "settings" && p.kind !== "hide")) return;
    localStorage.setItem(modalPosKey(p.kind as ModalKind), JSON.stringify({ x: p.x, y: p.y }));
  });
  document.addEventListener("keydown", (e) => {
    // 弹窗现在是独立窗口，主窗口不再需要这个避让判断（DOM 那两块永远 hidden）
    // Ctrl/Cmd+F 聚焦搜索框
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      const s = $("#app-search") as HTMLInputElement;
      s.focus();
      s.select();
      return;
    }
    // 焦点在输入框里时不翻页（否则按 ←/→ 会改日期）
    const tag = (e.target as HTMLElement).tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.key === "ArrowLeft") navigate(-1);
    if (e.key === "ArrowRight") navigate(1);
    if (e.key === "F5") {
      e.preventDefault();
      load();
    }
  });
  window.addEventListener("resize", () => moveIndicator(state.view));
  moveIndicator(state.view);

  // 鼠标离开整个图表区域就一定收掉浮层（柱子的 mouseleave 在柱子被重画/隐藏时可能漏掉）
  $("#chart").addEventListener("mouseleave", hideTip);
  // 悬停在柱子上滚滚轮 → 翻看浮层里的全部应用（手不用移开柱子）
  $("#chart").addEventListener(
    "wheel",
    (e) => {
      const tip = document.getElementById("chart-tip");
      if (!tip || tip.style.display === "none") return; // 没弹浮层就别拦滚轮
      const list = tip.querySelector<HTMLElement>(".tip-list");
      if (!list || list.scrollHeight <= list.clientHeight) return; // 内容没超出
      // deltaMode=1 时 deltaY 是"行数"，换算成像素
      smoothTipScroll(list, e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY);
      e.preventDefault();
      e.stopPropagation();
    },
    { passive: false },
  );
}

async function init() {
  // 弹窗窗口：同一个 index.html，靠窗口标签区分（modal-settings / modal-hide）
  const label = getCurrentWindow().label;
  const modalKind = label.startsWith("modal-") ? (label.slice(6) as ModalKind) : null;
  if (modalKind === "settings" || modalKind === "hide") {
    isModalWin = true;
    initTheme();
    loadHiddenUI();
    const cfg = await invoke<Config>("get_config");
    HIDDEN = new Set(cfg.hidden.map((s) => s.toLowerCase()));
    GAMES = new Set(cfg.games.map((s) => s.toLowerCase()));
    NOT_GAMES = new Set((cfg.not_games ?? []).map((s) => s.toLowerCase()));
    FRIENDLY = cfg.friendly;
    const extra = localStorage.getItem(`chrono-modal-range-${modalKind}`) ?? "";
    await initModalWindow(modalKind, extra);
    return;
  }

  // 尽早应用主题（在任何 await 之前），避免启动时默认浅色导致白底闪烁
  initTheme();
  // 「后台记录」开着 **并且** 「开机自动启动」也开着，打开查看器时才顺手把后台拉起来（算自启的兜底）。
  // 自启动关掉的人：打开查看器就纯粹看历史，要用就点顶栏那颗胶囊 ——
  // 不然"明明关了自启，它自己又起来了"，看着就像开关没生效（实测踩过这个坑）。
  void invoke<boolean>("recording_get")
    .then((on) => {
      RECORDING = on; // 关着的话，主窗连「更新于」都不再刷新（时间停住）
      if (!on) return;
      void invoke<boolean>("autostart_get")
        .then((auto) => {
          if (auto) void invoke("tracker_start").catch(() => {});
        })
        .catch(() => {});
    })
    .catch(() => {});

  // 顶栏那颗「记录状态」胶囊：在跑=绿点·正在记录中；没在跑=橙点·点这里开始（点一下就开始记）。
  const recPill = $<HTMLButtonElement>("#rec-pill");
  if (recPill) {
    let pillState = ""; // 记住上次画的是哪一档：状态没变就别重建 innerHTML（每 5 秒一次白活）
    let pillBusy = false;
    const paintPill = () => {
      void Promise.all([
        invoke<boolean>("recording_get").catch(() => false),
        invoke<TrackerStatus>("tracker_status").catch(() => "stopped" as const),
      ]).then(([on, running]) => {
        if (pillBusy) return; // 正在启动中，别把"正在启动…"覆盖掉
        const conflict = running === "conflict";
        const live = on && running === "local";
        const key = conflict ? "conflict" : live ? "live" : on ? "off" : "paused";
        recPill.classList.add("show");
        recPill.classList.toggle("live", live);
        recPill.classList.toggle("off", !live);
        recPill.disabled = live || conflict;
        if (key === pillState) return;
        if (pillState === "conflict") {
          dbHealTried = false;
          if (on && !pendingLoads) void load(true);
        }
        pillState = key;
        if (conflict) {
          recPill.textContent = "本目录未记录 · 后台冲突";
          recPill.title = conflictHint;
          return;
        }
        recPill.innerHTML = live
          ? '<span class="dot"></span>正在记录中'
          : on
            ? '<span class="dot"></span>未在记录 · 点这里开始'
            : '<span class="dot"></span>已暂停 · 点这里开始';
        recPill.title = live
          ? "记录后台正在跑"
          : "点一下就开始记录（会把「后台记录」打开并把记录后台拉起来）";
      });
    };
    recPillPaint = paintPill;
    recPill.addEventListener("click", () => {
      if (pillBusy || recPill.classList.contains("live")) return;
      pillBusy = true;
      recPill.disabled = true;
      recPill.innerHTML = '<span class="dot"></span>正在启动…';
      void invoke<boolean>("recording_set", { on: true })
        .then((on) => {
          RECORDING = on;
          dbHealTried = false;
          return invoke("tracker_start");
        })
        .then(() => {
          pillBusy = false;
          pillState = ""; // 强制重画一次
          paintPill();
          void load(true);
          // onefile 起来要几秒，过一会儿再确认一次，确认到绿点为止
          for (const ms of [1500, 3500, 7000]) window.setTimeout(paintPill, ms);
        })
        .catch(() => {
          pillBusy = false;
          pillState = "";
          paintPill();
        });
    });
    paintPill();
    // 窗口不可见时（最小化/切走）不必每 5 秒查一次
    window.setInterval(() => {
      if (!document.hidden) paintPill();
    }, 5000);
  }
  // 玻璃背板：抓一帧桌面 + 上屏（内部自己 catch，失败就让窗口保持透明）
  void initBackdrop();
  loadHiddenUI();
  const cfg = await invoke<Config>("get_config");
  HIDDEN = new Set(cfg.hidden.map((s) => s.toLowerCase()));
  GAMES = new Set(cfg.games.map((s) => s.toLowerCase()));
  NOT_GAMES = new Set((cfg.not_games ?? []).map((s) => s.toLowerCase()));
  FRIENDLY = cfg.friendly;
  const tip = document.createElement("div");
  tip.id = "chart-tip";
  tip.className = "chart-tip";
  tip.style.display = "none";
  document.body.appendChild(tip);
  bind();
  await load(true);
  armRefresh();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) load();
  });
}

/* ============================================================================
   独立弹窗窗口
   弹窗不再是主窗口里的一块 DOM —— 那样拖到主窗口矩形之外会被裁掉。
   现在每个弹窗 = 一个无边框透明小窗：可以拖到屏幕任意位置、包括主窗口外面，
   位置会记住，主窗口关掉时它跟着关（Rust 侧设为 owner 关系）。
   ============================================================================ */
type ModalKind = "settings" | "hide";

const MODAL_SIZE: Record<ModalKind, [number, number]> = {
  // 高度不是拍脑袋定的：用 headless Edge 加载真实 dist 量过每一种栏目布局下
  // 面板的自然高度（面板宽 420）。现在用的是「左侧栏目栏」那版，实测 445px，
  // 留了点余量给「记录后台：已暂停…」这类会换行的状态小字。
  // 这个数以前改过三次（648 → 684 → 840 → 480），前几次都是加了设置项之后又被裁。
  // CSS 那边有 max-height 兜底：以后再不够也只会让列表滚动，不会再被裁掉。
  settings: [420, 480],
  hide: [420, 560],
};
const MODAL_PAD = 24; // 窗口四周留白：给面板的投影用，窗口本身透明

function modalPosKey(kind: ModalKind) {
  return `chrono-modal-pos-${kind}`;
}

function readModalPos(kind: ModalKind): { x: number; y: number } | null {
  try {
    const raw = localStorage.getItem(modalPosKey(kind));
    if (!raw) return null;
    const v = JSON.parse(raw) as { x?: number; y?: number };
    return typeof v.x === "number" && typeof v.y === "number" ? { x: v.x, y: v.y } : null;
  } catch {
    return null;
  }
}

/** 默认位置 = 主窗口正中（用户要的"回到中心点"，横向竖向都居中）。 */
async function defaultModalPos(w: number, h: number): Promise<{ x: number; y: number }> {
  try {
    const win = getCurrentWindow();
    const [p, s, sf, monitor] = await Promise.all([
      win.outerPosition(), win.outerSize(), win.scaleFactor(), currentMonitor().catch(() => null),
    ]);
    const sc = sf || 1;
    // outerPosition / outerSize 给的是**物理**像素，而 w / h 是**逻辑**像素（open_modal 按
    // LogicalPosition 用）。统一到物理空间里算完再换回逻辑，100% 缩放时与原来的写法等价。
    const pw = w * sc;
    const ph = h * sc;
    let x = p.x + (s.width - pw) / 2;
    let y = p.y + (s.height - ph) / 2;
    // 居中是以主窗口为基准算的：主窗口贴着屏幕下沿时，弹窗底部会伸到屏幕外 ——
    // 伸出去的部分就是用户看到的"下面被吃了"。夹回可视区内。
    // 副屏工作区原点可能为负，任务栏也不一定在底部。
    const area = monitor?.workArea;
    if (area) {
      const { x: left, y: top } = area.position;
      x = left + Math.max(0, Math.min(x - left, area.size.width - pw));
      y = top + Math.max(0, Math.min(y - top, area.size.height - ph));
    }
    return { x: Math.round(x / sc), y: Math.round(y / sc) };
  } catch {
    return { x: 200, y: 160 };
  }
}

async function openModal(kind: ModalKind, extra = "") {
  const [pw, ph] = MODAL_SIZE[kind];
  const w = pw + MODAL_PAD * 2;
  const h = ph + MODAL_PAD * 2;
  // 不记忆位置：每次都在主窗口正中打开（用户要的"回到中心点"）
  const pos = await defaultModalPos(w, h);
  // 不给 URL 带 query（Tauri 的 App 路径里 query 可能被转义）：
  // 是哪个弹窗由窗口标签决定（modal-settings / modal-hide）。
  // 隐藏列表要用的时间范围先写进 localStorage，弹窗窗口自己读。
  if (extra) localStorage.setItem(`chrono-modal-range-${kind}`, extra);
  await invoke("open_modal", {
    kind,
    url: "index.html",
    x: pos.x,
    y: pos.y,
    w,
    h,
  }).catch(() => {});
}

/** 弹窗窗口自己的初始化（同一个 index.html，靠窗口标签区分是哪个弹窗）。 */
async function initModalWindow(kind: ModalKind, extra: string) {
  document.body.classList.add("modal-mode");
  const win = getCurrentWindow();

  const mine = kind === "settings" ? $("#settings-modal") : $("#hide-modal");
  const other = kind === "settings" ? $("#hide-modal") : $("#settings-modal");
  other.remove();
  mine.classList.remove("hidden");

  // 位置：拖完停下 + 关窗前，把自己的位置**发给主窗口**（主窗口是唯一记位置的地方）。
  // 之前两边各写各的 localStorage 不可靠，所以才会每次开回主窗中心。
  let posTimer = 0;
  const remember = () => {
    void Promise.all([win.outerPosition(), win.scaleFactor()])
      .then(([p, sc]) => {
        const s = sc || 1;
        void emit("chrono-modal-moved", { kind, x: p.x / s, y: p.y / s });
      })
      .catch(() => {});
  };
  win
    .onMoved(() => {
      window.clearTimeout(posTimer);
      posTimer = window.setTimeout(remember, 350);
    })
    .catch(() => {});

  // 顶栏按下 = 交给系统拖窗口（和主窗口标题栏一个做法，所以是"拖到哪停哪"）
  mine.querySelector(".hide-head")?.addEventListener("pointerdown", (e) => {
    if ((e.target as HTMLElement).closest(".hide-close")) return;
    void win.startDragging().catch(() => {});
  });
  mine.querySelector(".hide-close")?.addEventListener("click", () => {
    remember();
    void win.close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") void win.close();
  });

  // 这个窗口是 visible(false) 建出来的（见 src-tauri/src/lib.rs 的 open_modal）：
  // 面板画好、主题也对上了再 show。不等的话会连闪两下 ——
  // ① body 还没加 modal-mode，先把整套主界面渲染进这个小窗；
  // ② 弹窗自己读不到主窗主题，先按"跟随系统偏好"画一版，再被主窗回过来的主题改掉。
  let revealed = false;
  const reveal = () => {
    if (revealed) return;
    revealed = true;
    void win.show().catch(() => {});
  };
  window.setTimeout(reveal, 400); // 兜底：主窗万一没回主题，也不能点了齿轮什么都不出

  void listen<string>("chrono-modal-theme", (e) => {
    applyTheme(e.payload === "light" ? "light" : "dark");
    window.setTimeout(reveal, 40); // 主题应用后留一帧再显示
  });
  void emit("chrono-modal-hello", { kind });

  // 弹窗不做"背后模糊"那层：抓屏会把整个 app 拖卡（实测过），而且现在主窗那层玻璃
  // 只在露面之前抓一次，弹窗上没有这种时机。
  // 现在就是一块半透明面板，罩色见 styles.css 的 --modal-tint。

  // 边缘光圈（.hide-panel::after）跟主界面一样认光源方向：窗口中心 → 光标。
  // 主窗那套在 backdrop.ts 的 paintLight() 里，弹窗窗口没跑 initBackdrop，所以这里单独补两行。
  // 必须节流：每次 pointermove 都往根元素写自定义属性 = 整棵树样式重算 + 面板渐变重绘，
  // 高刷鼠标下能到几百 Hz（主窗那边是 30Hz 节流的，这里以前漏了）。
  let lightPending = false;
  let lastLightAt = 0;
  document.addEventListener(
    "pointermove",
    (e) => {
      if (lightPending) return;
      lightPending = true;
      const x = e.clientX;
      const y = e.clientY;
      window.setTimeout(
        () => {
          lightPending = false;
          const now = performance.now();
          if (now - lastLightAt < 33) return; // 30Hz 够了
          lastLightAt = now;
          const a = (Math.atan2(x - innerWidth / 2, -(y - innerHeight / 2)) * 180) / Math.PI + 180;
          document.documentElement.style.setProperty("--lightangle", a.toFixed(1) + "deg");
        },
        Math.max(0, 33 - (performance.now() - lastLightAt)),
      );
    },
    { passive: true },
  );

  if (kind === "settings") {
    // ── 左侧栏目：切页 + 记住上次看的那一栏 ──
    // 为什么要分栏：六组设置一路堆到底，面板自然高 835px，而弹窗窗口只放得下 684px，
    // 最下面会被裁掉（实测）。分栏之后面板高度只跟「最高的那一栏」有关。
    const railBtns = Array.from(document.querySelectorAll<HTMLButtonElement>("#set-rail button"));
    const railInd = document.getElementById("set-rail-ind");
    const panes = Array.from(
      document.querySelectorAll<HTMLElement>("#settings-modal .set-list > [data-pane]"),
    );

    let paneAnimation: Animation | undefined;
    const moveRailInd = (btn?: HTMLButtonElement) => {
      if (!railInd || !btn) return;
      const y = btn.offsetTop;
      const height = `${btn.offsetHeight}px`;
      railInd.style.transform = `translateY(${y}px)`;
      if (railInd.style.height !== height) railInd.style.height = height;
    };

    /**
     * 切栏目。
     * animate=false 只给首次定位用 —— 刚从 localStorage 恢复上次那一栏，一打开就播动画很怪。
     * 内容入场方向跟着栏目顺序走：往下切就从下往上浮，往回切就从上往下浮。
     */
    const showTab = (tab: string, animate = true) => {
      const prev = railBtns.findIndex((b) => b.classList.contains("active"));
      // 上次存的栏目可能已经没了（「外观」整栏随背景更新一起删掉），
      // 不兜这一下 next=-1：所有 pane 都被藏起来，设置面板一打开就是一片空白。
      let next = railBtns.findIndex((b) => b.dataset.tab === tab);
      if (next < 0) {
        tab = "rec";
        next = railBtns.findIndex((b) => b.dataset.tab === "rec");
      }
      moveRailInd(railBtns[next]);
      railBtns.forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
      const flip = animate && prev >= 0 && next >= 0 && prev !== next;
      panes.forEach((p) => {
        const on = p.dataset.pane === tab;
        p.classList.toggle("hidden", !on); // 必须先显示出来，否则动画在 display:none 上不会播
        if (!on || !flip) return;
        paneAnimation?.cancel();
        paneAnimation = p.animate(
          [
            { opacity: 0, transform: `translateY(${next > prev ? 8 : -8}px)` },
            { opacity: 1, transform: "translateY(0)" },
          ],
          { duration: 220, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        );
      });
      // 弹窗是 visible(false) 建出来的，首次拿 offsetTop 时布局可能还没算完 —— 隔一帧再摆一次
      if (!animate) requestAnimationFrame(() => moveRailInd(railBtns.find((b) => b.classList.contains("active"))));
    };

    railBtns.forEach((b) =>
      b.addEventListener("click", () => {
        const tab = b.dataset.tab || "rec";
        localStorage.setItem(SETTINGS_TAB_KEY, tab);
        showTab(tab);
      }),
    );
    showTab(localStorage.getItem(SETTINGS_TAB_KEY) || "rec", false);

    // ── 游戏识别：让 tracker 重新扫一遍本机的游戏库（gamedetect.py）──
    // 扫描要枚举各游戏安装目录、读注册表，约 1~3 秒，所以给个 busy 状态。
    const gPills = document.querySelectorAll<HTMLButtonElement>("#game-pills button");
    const gState = document.getElementById("game-state");
    let gBusy = false;
    gPills.forEach((b) =>
      b.addEventListener("click", () => {
        if (gBusy) return;
        gBusy = true;
        b.classList.add("busy");
        if (gState) gState.textContent = "正在扫描本机游戏库…";
        void invoke<number>("rescan_games")
          .then((n) => {
            if (gState) {
              gState.textContent = n > 0 ? `扫描完成：新认出 ${n} 款游戏` : "扫描完成：没有新发现";
            }
            void emit("chrono-games-changed", {}); // 主窗据此重读名单再重画
          })
          .catch((e) => {
            if (gState) gState.textContent = `扫描失败：${String(e)}`;
          })
          .finally(() => {
            gBusy = false;
            b.classList.remove("busy");
          });
      }),
    );

    const rPills = document.querySelectorAll<HTMLButtonElement>("#refresh-pills button");
    const markR = () => {
      const cur = String(currentRefreshSeconds());
      rPills.forEach((b) => b.classList.toggle("active", b.dataset.value === cur));
    };
    rPills.forEach((b) =>
      b.addEventListener("click", () => {
        localStorage.setItem(REFRESH_KEY, b.dataset.value || "1");
        markR();
        void emit("chrono-settings-changed", { what: "refresh" });
      }),
    );
    markR();

    bindBackdropSettings(() => void emit("chrono-settings-changed", { what: "backdrop" }));

    // ── 开机自动启动：读真实状态（有计划任务就管任务的启用/禁用，没有才用启动文件夹的 .lnk）──
    const aPills = document.querySelectorAll<HTMLButtonElement>("#auto-pills button");
    const markA = (on: boolean) =>
      aPills.forEach((b) => b.classList.toggle("active", b.dataset.value === (on ? "1" : "0")));
    let autoBusy = false;
    aPills.forEach((b) =>
      b.addEventListener("click", () => {
        if (autoBusy) return;
        autoBusy = true;
        b.classList.add("busy"); // 先给视觉回应
        const want = b.dataset.value === "1";
        markA(want); // 先亮，失败再回滚
        void invoke<boolean>("autostart_set", { on: want })
          .then((now) => markA(now))
          .catch(() => markA(!want))
          .finally(() => {
            autoBusy = false;
            b.classList.remove("busy");
          });
      }),
    );
    void invoke<boolean>("autostart_get")
      .then(markA)
      .catch(() => {});

    // ── 后台记录：写入 chrono_config.json 的 recording，tracker 一个轮询周期内生效 ──
    // 打开的时候还要确保记录后台真的在跑：把「开机自启动」关掉的人，重启后什么都没有在跑，
    // 只写配置是没用的（没人去读它）。
    const cPills = document.querySelectorAll<HTMLButtonElement>("#rec-pills button");
    const recStateEl = document.getElementById("rec-state");
    const markC = (on: boolean) =>
      cPills.forEach((b) => b.classList.toggle("active", b.dataset.value === (on ? "1" : "0")));
    const paintRecState = (on: boolean, running: TrackerStatus) => {
      markC(on);
      if (!recStateEl) return;
      // 这一行要同时看两个东西：开关状态 + 进程在不在。
      // 关掉「后台记录」时进程是**照旧常驻**的（只是不写库），所以不能只看进程，
      // 否则关了还显示"运行中"（用户看到就是这样）。
      recStateEl.textContent = running === "conflict" ? conflictHint : !on
        ? "记录后台：已暂停"
        : running === "local"
          ? "记录后台：运行中"
          : "记录后台：没在跑（点上面的「开」会把它拉起来）";
    };
    const refreshRecState = () =>
      void Promise.all([
        invoke<boolean>("recording_get").catch(() => true),
        invoke<TrackerStatus>("tracker_status").catch(() => "stopped" as const),
      ])
        .then(([on, running]) => paintRecState(on, running))
        .catch(() => {});
    let recBusy = false;
    cPills.forEach((b) =>
      b.addEventListener("click", () => {
        if (recBusy || uBusy) return;
        recBusy = true;
        b.classList.add("busy"); // 点下去先给个视觉回应（点"本来就亮着"的按钮时尤其重要）
        const want = b.dataset.value === "1";
        markC(want);
        if (recStateEl) {
          recStateEl.textContent = want ? "记录后台：正在启动…" : "记录后台：已暂停（进程还在，但不再统计）";
        }
        void invoke<boolean>("recording_set", { on: want })
          .then((now) => {
            markC(now);
            void emit("chrono-settings-changed", { what: "recording" }); // 让主窗顶栏那颗胶囊跟着变
            if (!now) {
              // 关了：立刻按"开关+进程"两个条件重画一次，免得残留的定时器把它刷回"运行中"
              refreshRecState();
              return;
            }
            // 开了 → 把后台叫起来；onefile 起得慢，隔一会儿再刷几次状态
            return invoke("tracker_start").then(() => {
              refreshRecState();
              window.setTimeout(refreshRecState, 2500);
              window.setTimeout(refreshRecState, 6000);
            });
          })
          .catch(() => {
            markC(!want);
            refreshRecState();
          })
          .finally(() => {
            recBusy = false;
            b.classList.remove("busy");
          });
      }),
    );
    void invoke<boolean>("recording_get")
      .then((on) => {
        markC(on);
        refreshRecState();
      })
      .catch(() => {});

    // ── 卸载：① 卸载（保留记录）② 连记录一起删除（点两下确认）──
    const uPills = document.querySelectorAll<HTMLButtonElement>("#unin-pills button");
    const uState = document.getElementById("unin-state");
    let uArmed = "";
    let uBusy = false;
    const purgeBtn = Array.from(uPills).find((b) => b.dataset.value === "purge");
    const disarm = () => {
      uArmed = "";
      if (purgeBtn) purgeBtn.textContent = "连记录一起删除";
    };
    uPills.forEach((b) =>
      b.addEventListener("click", () => {
        if (uBusy || recBusy) return;
        const kind = b.dataset.value ?? "soft";
        // 删记录是不可逆的：先变成"确定删除？"，再点一下才真删（6 秒不点就退回）
        if (kind === "purge" && uArmed !== "purge") {
          uArmed = "purge";
          b.textContent = "确定删除？";
          if (uState) uState.textContent = "再点一下这个按钮，记录就真删了（找不回来）";
          window.setTimeout(() => {
            if (uArmed === "purge" && !uBusy) disarm();
          }, 6000);
          return;
        }
        uBusy = true;
        b.classList.add("busy");
        disarm();
        if (uState) uState.textContent = "正在处理…";
        void invoke<string>(kind === "purge" ? "uninstall_purge" : "uninstall_soft")
          .then((msg) => {
            if (uState) uState.textContent = msg || "完成";
            // 自启被关掉、记录后台被停掉，界面上的开关和状态跟着改
            markA(false);
            if (kind !== "purge") refreshRecState();
            refreshRecPill();
          })
          .catch((e) => {
            if (uState) uState.textContent = `失败：${String(e)}`;
          })
          .finally(() => {
            if (kind === "purge") {
              refreshRecState();
              void emit("chrono-settings-changed", { what: "purge" });
            }
            uBusy = false;
            b.classList.remove("busy");
          });
      }),
    );

    // 底部：真正的记录文件路径
    const dbEl = document.getElementById("set-dbpath");
    if (dbEl) {
      void invoke<string>("db_file")
        .then((p) => {
          dbEl.textContent = p;
        })
        .catch(() => {});
    }
    return;
  }

  // ── 隐藏应用 ──
  let start = "";
  let end = "";
  try {
    const rng = JSON.parse(extra || "{}") as { start?: string; end?: string };
    start = rng.start ?? "";
    end = rng.end ?? "";
  } catch {
    /* 没有范围就按空范围查（= 全部） */
  }
  const listEl = $("#hide-list");
  listEl.innerHTML = "";
  let rows: UsageRow[] = [];
  try {
    rows = await invoke<UsageRow[]>("load_usage", { start, end });
  } catch {
    rows = [];
  }
  const totals = allocate(rows, new Date(start), new Date(end));
  const entries = Object.entries(totals)
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1]);
  if (!entries.length) {
    listEl.innerHTML = `<div class="hide-empty">当前范围内没有可操作的应用</div>`;
    return;
  }
  for (const [name, secs] of entries) {
    const hide = isHiddenUI(name);
    const item = document.createElement("label");
    item.className = "hide-item" + (hide ? " hidden-check" : "");
    item.innerHTML = `
      <input type="checkbox" data-name="${esc(name)}" ${hide ? "checked" : ""} />
      <span class="hide-name">${esc(friendly(name))}</span>
      <span class="hide-time">${fmtShort(secs)}</span>`;
    listEl.appendChild(item);
  }
  listEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener("change", () => {
      const low = (cb.dataset.name ?? "").toLowerCase();
      if (cb.checked) hiddenUI.add(low);
      else hiddenUI.delete(low);
      saveHiddenUI();
      cb.closest(".hide-item")?.classList.toggle("hidden-check", cb.checked);
      void emit("chrono-hidden-changed", {});
    });
  });
}

init();
