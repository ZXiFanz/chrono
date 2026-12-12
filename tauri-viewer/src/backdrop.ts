// 自研玻璃外壳 v2 —— 背板逻辑
//
// 背板 = 一张**按屏幕坐标对齐**的桌面定格图（Rust 抓整个显示器，前端贴在 canvas 上）。
//
// 窗口出现前抓第一帧。之后由独立屏幕捕获会话与 GPU 处理实时背景，前端只接收最新的结果。

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

const DIV = 8; // 抓屏降采样倍数（模糊也在这张图上算，再放大回去）
// 4 → 640x360（每帧 900KB 原始像素，120fps 时 IPC 扛不住）；6 → 427x240（410KB）
const BLUR = 26; // 目标模糊半径（等效 CSS px）
const SAT = 1.6;
const BRI = 1.04;

const LIVE_KEY = "chrono-glass-live";
const LIVE_FPS = 60;
const POLL_INTERVAL_MS = 1000 / 186; // 沿用同步预览的取帧节奏，空请求不返回像素。

export function bindBackdropSettings(onChange: () => void) {
  const rates = document.querySelectorAll<HTMLButtonElement>("#bg-pills button");
  const paint = () => {
    for (const button of rates) {
      const current = liveEnabled() ? String(LIVE_FPS) : "0";
      const selected = button.dataset.value === current;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-pressed", String(selected));
    }
  };
  for (const button of rates) {
    button.addEventListener("click", () => {
      localStorage.setItem(LIVE_KEY, button.dataset.value ?? "0");
      paint();
      onChange();
    });
  }
  paint();
}

/** 旧版自动和高帧率偏好一并按正式版的 60 FPS 处理。 */
function liveEnabled(): boolean {
  return localStorage.getItem(LIVE_KEY) !== "0";
}

let presentation = 0;
let live = false;
let nextCaptureAt = 0;
let positionDirty = false;
let liveEpoch = 0;
let liveRequests = 0;
let waitForFrames = true;
let stopPending: Promise<unknown> = Promise.resolve();
let retryTimer = 0;
let retryDelay = 500;
let probeClockOffset: number | null = null;
let paintLatencies: number[] = [];
let paintedFrame = 0;
let paintedSinceRequest = 0;
let lastPaintAt = 0;
let largestPaintGap = 0;
let pendingFrame: { bytes: Uint8Array<ArrayBuffer>; sequence: number } | null = null;

let lastMoveAt = 0; // 最后一次检测到窗口移动的时刻

export function noteDragStart() {
  lastMoveAt = performance.now();
}

/** 窗口是不是正在动（或刚停下 400ms 内）。数据刷新那一路也用它避让。 */
export function isWindowMoving(): boolean {
  return moving || performance.now() - lastMoveAt < 400;
}

const appWindow = getCurrentWindow();

let canvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;
const off = document.createElement("canvas");
let liveFrame: ImageData | null = null; // 复用的绘制缓冲（见 paintFrame）

let mon = { x: 0, y: 0, w: 0, h: 0 }; // 显示器物理矩形（由 Rust 的字节头给出）
let scale = 1;
let cw = 0;
let ch = 0;
let ready = false;
let moving = false;
let raf = 0;
let posPending = false;
let lastRealX = Number.NaN;
let lastRealY = Number.NaN;

function buildDom() {
  if (document.getElementById("win-bg")) return;
  const wrap = document.createElement("div");
  wrap.id = "win-bg";

  canvas = document.createElement("canvas");
  canvas.id = "bg-canvas";
  // 像素与 CSS 位移一起交给浏览器合成。
  ctx = canvas.getContext("2d", { alpha: false });

  const noise = document.createElement("div");
  noise.className = "win-noise";
  const tint = document.createElement("div");
  tint.className = "win-tint";
  const rim = document.createElement("div");
  rim.className = "win-rim";

  wrap.append(canvas, noise, tint, rim);
  document.body.insertBefore(wrap, document.body.firstChild);
}

/** 把背板按屏幕坐标摆好（纯改 canvas 的平移，不触发重绘）。 */
function place(cssX: number, cssY: number) {
  if (!canvas) return;
  // 直接写 canvas 的 transform，而不是往 :root 写 --bg-x/--bg-y。
  // 根元素上的自定义属性一变，浏览器要重算整棵树样式；170Hz 屏一帧只有 5.9ms，
  // 这一拍就可能吃掉整帧预算，拖动时表现为"背景跟不上手"（唯一的消费方就是这块 canvas）。
  canvas.style.transform = `translate3d(${(mon.x / scale - cssX).toFixed(1)}px, ${(mon.y / scale - cssY).toFixed(1)}px, 0)`;
}

function rememberPosition(x: number, y: number) {
  if (lastRealX === x && lastRealY === y) return false;
  lastRealX = x;
  lastRealY = y;
  positionDirty = true;
  schedulePresentation();
  return true;
}

/**
 * 跟手更新：每个 rAF 直接问窗口的真实位置（GetWindowRect），只写 transform。
 *
 * 只在订阅不到 onMoved 时才跑这条兜底路（一次 IPC ≈ 亚毫秒，但每秒 60~170 次
 * 等于把主进程唤醒同样多次，是跟手差的来源）。加了背压判断，上一拍没回来就不发新的。
 */
async function follow() {
  raf = requestAnimationFrame(() => void follow());
  if (posPending) return;
  posPending = true;
  try {
    const pos = await appWindow.outerPosition();
    const x = pos.x / scale;
    const y = pos.y / scale;
    const moved = Math.abs(x - lastRealX) >= 1 || Math.abs(y - lastRealY) >= 1;
    rememberPosition(x, y);
    if (moved) {
      moving = true;
      lastMoveAt = performance.now();
    } else if (moving) {
      moving = false;
      paintLightTarget();
    }
  } catch {
    /* 拿不到位置就等下一拍 */
  } finally {
    posPending = false;
  }
}

function paintFrame(buf: Uint8Array<ArrayBuffer>, live: boolean) {
    if (!canvas || !ctx) return;
    const headerSize = live ? 28 : 16;
    if (buf.length < headerSize) return;
    const head = new DataView(buf.buffer, buf.byteOffset, headerSize);
    const mx = head.getInt32(0, true);
    const my = head.getInt32(4, true);
    const nw = head.getInt32(8, true);
    const nh = head.getInt32(12, true);
    const px = buf.subarray(headerSize);
    if (!nw || !nh || px.length !== nw * nh * 4) return;
    if (live) {
      const sequence = head.getUint32(16, true);
      if (sequence <= paintedFrame) return;
      paintedFrame = sequence;
    }
    const monitorChanged = mx !== mon.x || my !== mon.y;
    mon = { x: mx, y: my, w: nw * DIV, h: nh * DIV };
    if (canvas.width !== nw || canvas.height !== nh) {
      canvas.width = nw;
      canvas.height = nh;
    }
    if (live) {
      // 复用一个 ImageData：以前每帧都 new 一张 230KB 的，180 帧/秒 = 41MB/s 垃圾，
      // GC 一来就是一次可见的卡顿（探针里的"最大绘制间隔"）。
      if (!liveFrame || liveFrame.width !== nw || liveFrame.height !== nh) liveFrame = new ImageData(nw, nh);
      liveFrame.data.set(px);
      ctx.putImageData(liveFrame, 0, 0);
    } else {
      const rgba = new Uint8ClampedArray(px.buffer, px.byteOffset, px.byteLength);
      const frame = new ImageData(rgba, nw, nh);
      off.width = nw;
      off.height = nh;
      off.getContext("2d")?.putImageData(frame, 0, 0);
      ctx.filter = `blur(${(BLUR / DIV).toFixed(2)}px) saturate(${SAT}) brightness(${BRI})`;
      ctx.drawImage(off, 0, 0);
      off.width = off.height = 0; // 绘制后释放未模糊的首帧缩略图
    }
    if (live) {
      paintedSinceRequest++;
      const now = performance.now();
      if (probeClockOffset !== null) {
        const capturedAt = Number(head.getBigInt64(20, true)) / 10_000;
        if (capturedAt >= 0) paintLatencies.push(Math.max(0, Math.round((now + probeClockOffset - capturedAt) * 1000)));
      }
      if (lastPaintAt) largestPaintGap = Math.max(largestPaintGap, now - lastPaintAt);
      lastPaintAt = now;
    }
    if (monitorChanged) positionDirty = true;

    if (nw !== cw || nh !== ch) {
      cw = nw;
      ch = nh;
      canvas.style.width = ((nw * DIV) / scale).toFixed(1) + "px";
      canvas.style.height = ((nh * DIV) / scale).toFixed(1) + "px";
    }

    if (!ready) {
      ready = true;
      document.documentElement.dataset.bgReady = "1";
    }
}

async function captureFirstFrame() {
  try {
    const raw = await invoke<ArrayBuffer | number[]>("backdrop_snapshot", { widthDiv: DIV });
    paintFrame(raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw), false);
  } catch {
    // 保留前景界面，即使启动时抓屏失败。
  }
}

function stopLiveStream() {
  live = false;
  pendingFrame = null;
  paintedFrame = 0;
  lastPaintAt = 0;
  stopPending = stopPending.then(() => invoke("stop_backdrop_live")).catch(() => {});
}

async function receiveLiveFrame(epoch: number) {
  liveRequests++;
  try {
    const painted = paintedSinceRequest;
    const paintGapMicros = Math.round(largestPaintGap * 1000);
    paintedSinceRequest = 0;
    largestPaintGap = 0;
    const samples = paintLatencies;
    paintLatencies = [];
    const raw = await invoke<ArrayBuffer | number[]>("backdrop_live_frame", {
      widthDiv: DIV, painted, paintGapMicros, waitForFrame: waitForFrames, paintLatencies: samples,
    });
    if (epoch !== liveEpoch || document.hidden) return;
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw);
    if (bytes.byteLength <= 28) return;
    const sequence = new DataView(bytes.buffer, bytes.byteOffset, 28).getUint32(16, true);
    if (sequence <= paintedFrame || sequence <= (pendingFrame?.sequence ?? 0)) return;
    retryDelay = 500;
    pendingFrame = { bytes, sequence };
    schedulePresentation();
  } catch {
    if (epoch === liveEpoch) {
      // 关闭出错的原生流，保留最后一帧。退避重试避免不支持捕获时反复占用 GPU。
      ++liveEpoch;
      stopLiveStream();
      if (!document.hidden && liveEnabled()) {
        retryTimer = window.setTimeout(reloadBackdropInterval, retryDelay);
        retryDelay = Math.min(30000, retryDelay * 2);
      }
    }
  } finally {
    liveRequests--;
  }
}

async function configureDelivery() {
  let lowestRoundTrip = Infinity;
  try {
    for (let i = 0; i < 7; i++) {
      const before = performance.now();
      const [nativeTime, wait, probe] = await invoke<[number, boolean, boolean]>("backdrop_clock");
      const after = performance.now();
      waitForFrames = wait;
      if (!probe) break;
      if (after - before < lowestRoundTrip) {
        lowestRoundTrip = after - before;
        probeClockOffset = nativeTime - (before + after) / 2;
      }
    }
  } catch { waitForFrames = false; }
}

async function waitForLiveFrames(epoch: number) {
  await stopPending;
  while (epoch === liveEpoch && live && !document.hidden) await receiveLiveFrame(epoch);
}

function schedulePresentation() {
  if (!presentation && !document.hidden) presentation = requestAnimationFrame(present);
}

function present(now: number) {
  presentation = 0;
  if (document.hidden) return;
  // 两个异步来源都只留最新值。先更新像素，再用同一拍的最终坐标对齐。
  const frame = pendingFrame;
  pendingFrame = null;
  if (frame) paintFrame(frame.bytes, true);
  if (positionDirty && Number.isFinite(lastRealX)) {
    positionDirty = false;
    place(lastRealX, lastRealY);
  }
  if (!live || waitForFrames) return;
  if (now + 1 >= nextCaptureAt && liveRequests < 3) {
    nextCaptureAt += POLL_INTERVAL_MS;
    if (now - nextCaptureAt > POLL_INTERVAL_MS) nextCaptureAt = now;
    void receiveLiveFrame(liveEpoch);
  }
  schedulePresentation();
}

/** 设置页改了「背景抓取」后，主窗口重读一次并应用（改设置的是弹窗，写的是 localStorage）。 */
export function reloadBackdropInterval() {
  window.clearTimeout(retryTimer);
  const epoch = ++liveEpoch;
  pendingFrame = null;
  live = !document.hidden && liveEnabled();
  if (!live) {
    stopLiveStream();
  } else if (waitForFrames) {
    void waitForLiveFrames(epoch);
  }
  nextCaptureAt = performance.now();
  schedulePresentation();
}

/* ---- 高光跟随鼠标 ----
   参考 glassfx(MIT)：JS 把"光标在该元素内的位置"写进变量，CSS 用
   radial-gradient(<固定半径> circle at var(--mx) var(--my)) 把高光摆在光标处。
   描边角度仍然按"窗口中心 → 光标"的方向算（受光那一侧更亮）。 */
let lx = 0; // 目标（光标在窗口内的位置，px）
let ly = 0;
let cx = 0; // 当前（缓动后）
let cy = 0;
let lightRaf = 0;
let lastLightAt = 0;

function paintLight() {
  const w = window.innerWidth || 1;
  const h = window.innerHeight || 1;
  const r = document.documentElement.style;
  // 受光方向：从窗口中心指向光标；算出渐变角（0°=向上）
  const a = (Math.atan2(cx - w / 2, -(cy - h / 2)) * 180) / Math.PI + 180;
  r.setProperty("--lightangle", a.toFixed(1) + "deg");
}

function stepLight(now: number) {
  // 拖窗口时别同时重绘渐变层（那是每帧一次整窗重绘，手感会毛）
  if (moving) {
    lightRaf = 0;
    return;
  }
  cx += (lx - cx) * 0.18;
  cy += (ly - cy) * 0.18;
  if (now - lastLightAt > 33) {
    lastLightAt = now;
    paintLight(); // 30Hz 就够，渐变层重绘不便宜
  }
  if (Math.abs(lx - cx) < 0.6 && Math.abs(ly - cy) < 0.6) {
    cx = lx;
    cy = ly;
    paintLight();
    lightRaf = 0;
    return;
  }
  lightRaf = requestAnimationFrame(stepLight);
}

function paintLightTarget() {
  if (!lightRaf) lightRaf = requestAnimationFrame(stepLight);
}

function onPointer(e: PointerEvent) {
  if (moving) return;
  if (!document.getElementById("win-bg")) return;
  lx = e.clientX;
  ly = e.clientY;
  paintLightTarget();
}

export async function initBackdrop() {
  buildDom();
  // 初始光源放在上方中间偏左，和以前那张静图的感觉一致
  lx = cx = (window.innerWidth || 900) * 0.42;
  ly = cy = (window.innerHeight || 700) * 0.16;
  paintLight();
  window.addEventListener("pointermove", onPointer, { passive: true });

  try {
    scale = (await appWindow.scaleFactor()) || 1;
    const pos = await appWindow.outerPosition();
    lastRealX = pos.x / scale;
    lastRealY = pos.y / scale;
  } catch {
    scale = 1;
  }

  // 第一次抓屏是趁窗口还没露面时抓的（tauri.conf.json: visible=false）：桌面上没有我们，
  // 抓到的是纯净桌面，所以这一帧不需要隐身标记。
  // 抓失败也要把窗口放出来，只是没有玻璃底。
  // 兜底：Rust 侧 setup 里还有个 3 秒强显，防前端整个起不来时窗口永远不出现。
  await Promise.all([configureDelivery(), captureFirstFrame()]);
  if (Number.isFinite(lastRealX)) {
    place(lastRealX, lastRealY);
    positionDirty = false;
  }
  await appWindow.show().catch(() => {});
  paintLightTarget();
  document.addEventListener("visibilitychange", reloadBackdropInterval);
  reloadBackdropInterval();
  await appWindow.onScaleChanged(({ payload }) => {
    const next = payload.scaleFactor;
    if (!(next > 0) || next === scale) return;
    // 保存的是逻辑坐标。跨屏时先还原物理位置，再按新的 DPI 换算。
    lastRealX *= scale / next;
    lastRealY *= scale / next;
    scale = next;
    if (canvas && cw && ch) {
      canvas.style.width = ((cw * DIV) / scale).toFixed(1) + "px";
      canvas.style.height = ((ch * DIV) / scale).toFixed(1) + "px";
    }
    positionDirty = true;
    schedulePresentation();
    const x = lastRealX, y = lastRealY;
    void appWindow.outerPosition().then(pos => {
      if (scale === next && x === lastRealX && y === lastRealY) {
        rememberPosition(pos.x / scale, pos.y / scale);
      }
    }).catch(() => {});
  }).catch(() => {});

  // 位置更新：优先走 onMoved 事件（窗口一动系统消息立刻到，不用等下一帧），
  // 订阅成功就**不再跑那个每帧一次 outerPosition() 的 rAF 轮询**。
  // 订阅不到（某些环境/权限）才退回 rAF 轮询。
  let moveEndTimer = 0;
  let useRafPoll = true;
  try {
    await appWindow.onMoved(({ payload }) => {
      const x = payload.x / scale;
      const y = payload.y / scale;
      if (!rememberPosition(x, y)) return;
      moving = true;
      lastMoveAt = performance.now();
      // 看门狗：最后动过之后 140ms 没新事件 = 停手了。
      window.clearTimeout(moveEndTimer);
      moveEndTimer = window.setTimeout(() => {
        if (moving) {
          moving = false;
          paintLightTarget();
        }
      }, 140);
    });
    useRafPoll = false;
  } catch {
    /* 订阅失败：仍靠 rAF 轮询兜底 */
  }
  if (useRafPoll) raf = requestAnimationFrame(() => void follow());
}





