//! 启动时抓静态背板，后续仅用 Chrono 自己的捕获会话更新背景。

use std::ffi::c_void;
use std::sync::Mutex;
use crate::filtered_capture::{GlassMetrics, MEASURE_GLASS, Stream};

static LIVE: Mutex<Option<Stream>> = Mutex::new(None);

#[link(name = "user32")]
extern "system" {
    fn GetDC(hwnd: isize) -> isize;
    fn ReleaseDC(hwnd: isize, hdc: isize) -> i32;
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateCompatibleDC(hdc: isize) -> isize;
    fn DeleteDC(hdc: isize) -> i32;
    fn SelectObject(hdc: isize, obj: isize) -> isize;
    fn DeleteObject(obj: isize) -> i32;
    fn SetStretchBltMode(hdc: isize, mode: i32) -> i32;
    fn SetBrushOrgEx(hdc: isize, x: i32, y: i32, prev: *mut c_void) -> i32;
    #[allow(clippy::too_many_arguments)]
    fn StretchBlt(
        dst: isize, x: i32, y: i32, w: i32, h: i32,
        src: isize, src_x: i32, src_y: i32, src_w: i32, src_h: i32, rop: u32,
    ) -> i32;
    fn CreateDIBSection(
        hdc: isize, bmi: *const BitmapInfo, usage: u32,
        bits: *mut *mut c_void, section: isize, offset: u32,
    ) -> isize;
}

const SRCCOPY: u32 = 0x00CC_0020;
/// 缩小时取平均。HALFTONE 更平滑但慢好几倍 —— 抓完这张小图上面还要盖 26px 模糊，
/// 那点差别完全看不出来，所以用快的。
const COLORONCOLOR: i32 = 3;
const DIB_RGB_COLORS: u32 = 0;
const BI_RGB: u32 = 0;

#[repr(C)]
struct BitmapInfoHeader {
    size: u32,
    width: i32,
    height: i32, // 负数 = 自上而下
    planes: u16,
    bit_count: u16,
    compression: u32,
    size_image: u32,
    x_pels_per_meter: i32,
    y_pels_per_meter: i32,
    clr_used: u32,
    clr_important: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct RgbQuad { blue: u8, green: u8, red: u8, reserved: u8 }

#[repr(C)]
struct BitmapInfo { header: BitmapInfoHeader, colors: [RgbQuad; 1] }

fn scaled_size(w: i32, h: i32, width_div: u32) -> (i32, i32) {
    let div = width_div.clamp(1, 32) as i32;
    ((w / div).max(8), (h / div).max(8))
}

/// 把桌面 (x, y, w, h) 那块直接缩到 nw x nh，返回 RGBA8（行优先）。失败返回 None。
fn grab(x: i32, y: i32, w: i32, h: i32, width_div: u32) -> Option<Vec<u8>> {
    if w <= 0 || h <= 0 { return None; }
    let (nw, nh) = scaled_size(w, h, width_div);

    // GetDC(NULL) = 整个虚拟桌面的 DC，坐标系和 current_monitor().position() 一致。
    let screen = unsafe { GetDC(0) };
    if screen == 0 { return None; }
    let mem = unsafe { CreateCompatibleDC(screen) };
    if mem == 0 { unsafe { ReleaseDC(0, screen) }; return None; }

    let bmi = BitmapInfo {
        header: BitmapInfoHeader {
            size: std::mem::size_of::<BitmapInfoHeader>() as u32,
            width: nw,
            height: -nh, // 自上而下，行序和前端 imageData 要的一致
            planes: 1,
            bit_count: 32,
            compression: BI_RGB,
            size_image: 0,
            x_pels_per_meter: 0,
            y_pels_per_meter: 0,
            clr_used: 0,
            clr_important: 0,
        },
        colors: [RgbQuad { blue: 0, green: 0, red: 0, reserved: 0 }],
    };

    let mut bits: *mut c_void = std::ptr::null_mut();
    let dib = unsafe { CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &mut bits, 0, 0) };
    if dib == 0 || bits.is_null() {
        unsafe { DeleteDC(mem); ReleaseDC(0, screen); }
        return None;
    }

    let old = unsafe { SelectObject(mem, dib) };
    let ok = unsafe {
        SetStretchBltMode(mem, COLORONCOLOR);
        SetBrushOrgEx(mem, 0, 0, std::ptr::null_mut());
        StretchBlt(mem, 0, 0, nw, nh, screen, x, y, w, h, SRCCOPY)
    };

    let out = if ok == 0 {
        None
    } else {
        let src = unsafe { std::slice::from_raw_parts(bits as *const u8, (nw * nh * 4) as usize) };
        let mut buf = vec![0u8; src.len()];
        for (dst, px) in buf.chunks_exact_mut(4).zip(src.chunks_exact(4)) {
            dst[0] = px[2]; // B -> R
            dst[1] = px[1]; // G
            dst[2] = px[0]; // R -> B
            dst[3] = 255;   // 抓屏的 alpha 不可信，一律置不透明
        }
        Some(buf)
    };

    // 每帧都要还回去，否则 GDI 句柄会漏
    unsafe {
        if old != 0 && old != -1 { SelectObject(mem, old); }
        DeleteObject(dib);
        DeleteDC(mem);
        ReleaseDC(0, screen);
    }

    out
}

/// 窗口所在显示器的物理矩形 (x, y, w, h)，虚拟桌面坐标。
fn monitor_rect(window: &tauri::Window) -> Option<(i32, i32, i32, i32)> {
    let m = window.current_monitor().ok()??;
    let p = m.position();
    let s = m.size();
    if s.width == 0 || s.height == 0 { return None; }
    Some((p.x, p.y, s.width as i32, s.height as i32))
}

/// 抓一帧「窗口所在显示器」的桌面：按 1/width_div 缩小，RGBA8 行优先。
///
/// 抓整屏而不是只抓窗口那一块，是为了让背板**按屏幕坐标对齐**：
/// 前端把它当成一张贴在整个屏幕上的定格图，窗口拖动时只改平移量 → 纯合成、不重绘，
/// 60fps 跟手；窗口挪到哪，玻璃里就是那块桌面的真实位置。
///
/// 返回 = 16 字节头（显示器 x, y, 宽, 高，各 i32 小端）+ 像素，前端照着头建 canvas；
/// 两边不用各算一套尺寸/坐标，也就不会画歪。
#[tauri::command(async)]
pub fn backdrop_snapshot(window: tauri::Window, width_div: u32) -> Result<tauri::ipc::Response, String> {
    let Some((x, y, w, h)) = monitor_rect(&window) else { return Ok(tauri::ipc::Response::new(Vec::<u8>::new())); };
    let (nw, nh) = scaled_size(w, h, width_div);
    let pixels = grab(x, y, w, h, width_div);
    let mut out = Vec::new();
    if let Some(px) = pixels.filter(|p| p.len() == (nw * nh * 4) as usize) {
        out.reserve(16 + px.len());
        for value in [x, y, nw, nh] { out.extend_from_slice(&value.to_le_bytes()); }
        out.extend_from_slice(&px);
    }
    Ok(tauri::ipc::Response::new(out))
}

// 传 enabled 时切换并丢弃上一段统计，普通读取仅取走当前区间的汇总。
#[tauri::command]
pub fn glass_metrics(enabled: Option<bool>) -> GlassMetrics {
    if let Some(enabled) = enabled {
        MEASURE_GLASS.store(enabled, std::sync::atomic::Ordering::Relaxed);
    }
    LIVE.lock().ok().and_then(|live| live.as_ref().map(Stream::take_metrics)).unwrap_or_default()
}

#[tauri::command]
pub fn backdrop_clock() -> (f64, bool, bool, bool) {
    (
        crate::filtered_capture::now_100ns() as f64 / 10_000.0,
        std::env::var("CHRONO_GLASS_DELIVERY").as_deref() != Ok("poll"),
        std::env::var_os("CHRONO_GLASS_PROBE").is_some(),
        std::env::var("CHRONO_GLASS_DELIVERY").as_deref() != Ok("raf"),
    )
}

#[tauri::command]
pub async fn backdrop_live_frame(
    window: tauri::Window, width_div: u32, painted: Option<usize>, paint_gap_micros: Option<usize>,
    wait_for_frame: bool, paint_latencies: Option<Vec<u32>>, paint_gaps: Option<Vec<u32>>,
    paint_stages: Option<Vec<[i64; 7]>>,
) -> Result<tauri::ipc::Response, String> {
    let stream = {
        let mut live = LIVE.lock().map_err(|_| "无法读取背景捕获状态")?;
        if live.is_none() {
            let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
            *live = Some(Stream::start(hwnd, width_div.clamp(1, 32)).map_err(|e| e.to_string())?);
        }
        live.as_ref().unwrap().clone()
    };
    if let Some(painted) = painted {
        stream.record_paints(painted, paint_gap_micros.unwrap_or_default(),
            paint_latencies.unwrap_or_default(), paint_gaps, paint_stages);
    }
    let bytes = if wait_for_frame { stream.wait_for_frame().await? } else { stream.take()?.unwrap_or_default() };
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command(async)]
pub fn stop_backdrop_live() {
    if let Ok(mut live) = LIVE.lock() {
        if let Some(stream) = live.take() { stream.stop(); }
    }
}


