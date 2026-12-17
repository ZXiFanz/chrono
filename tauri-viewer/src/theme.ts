import { duration } from "./speed";
import { emit } from "@tauri-apps/api/event";

// ---- 深色模式 ----
// 换了 key（原来是 "chrono-theme"）：老机器上存着的 "dark" 不再粘着，
// 这一版默认给白色毛玻璃；用户自己点过切换按钮后就以新 key 为准。
const THEME_KEY = "chrono-theme2"; // "dark" | "light"

// View Transition 动画期间 Chromium 会屏蔽整页命中测试（连主题按钮自己都点不到），
// 表现为"必须等它转完才能再按"。记下在飞的那次过渡，好在捕获阶段按坐标接管这一按。
// 只需要 finished：开始新过渡时 Chromium 会自己跳过上一次，不用手动 skip。
export let activeVT: { finished: Promise<void> } | null = null;
// 弹窗窗口没在跑主窗那套（它自己不广播主题，否则会自己收自己 → 无限循环）
let isModalWin = false;
export function applyTheme(theme: "dark" | "light") {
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
// 不支持该 API 或用户关闭动画时，回退为瞬时切换。
function farthestCorner(x: number, y: number) {
  return Math.max(
    Math.hypot(x, y),
    Math.hypot(innerWidth - x, y),
    Math.hypot(x, innerHeight - y),
    Math.hypot(innerWidth - x, innerHeight - y),
  );
}

function setTheme(next: "dark" | "light") {
  const doc = document as Document & {
    startViewTransition?: (update: () => void) => {
      ready: Promise<void>;
      finished: Promise<void>;
    };
  };
  if (duration(1) === 0 || typeof doc.startViewTransition !== "function") {
    applyTheme(next);
    return;
  }

  const btn = document.getElementById("theme");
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

export function initTheme(modal = false) {
  isModalWin = modal;
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === "dark" || saved === "light") {
    applyTheme(saved);
    return;
  }
  // 没手动选过就默认白色毛玻璃（原来跟随系统深色偏好，但这版要的外观就是白玻璃）。
  // 换过 THEME_KEY，所以老机器上存着的 "dark" 不会再把新外观盖掉。
  applyTheme("light");
}

// 冷却时间跟随动画速度。关闭动画后可以连续切换。
let lastThemeAt = -Infinity;
const THEME_COOLDOWN_MS = 380;

export function toggleTheme() {
  const now = performance.now();
  if (now - lastThemeAt < duration(THEME_COOLDOWN_MS)) return;
  lastThemeAt = now;
  const dark = document.documentElement.getAttribute("data-theme") === "dark";
  const next: "dark" | "light" = dark ? "light" : "dark";
  setTheme(next);
  localStorage.setItem(THEME_KEY, next);
}
