//! Windows supplies pixels. Chrono still draws and moves its own glass.

use std::{
    io::Write,
    sync::{Arc, Mutex, atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed}},
    thread, time::{Duration, Instant},
};
use windows::{
    core::{factory, Interface, IInspectable, IInspectable_Vtbl, BOOL, HRESULT, Result},
    Foundation::TimeSpan,
    Graphics::{Capture::{Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession},
        DirectX::{DirectXPixelFormat, Direct3D11::IDirect3DDevice}},
    UI::WindowId,
    Win32::{Foundation::{HMODULE, HWND, LPARAM}, Graphics::{Direct3D::D3D_DRIVER_TYPE_HARDWARE,
        Direct3D11::*, Dxgi::{IDXGIDevice, IDXGIAdapter}, Gdi::{GetMonitorInfoW, HMONITOR, MONITORINFO, MonitorFromWindow, MONITOR_DEFAULTTONEAREST}},
        UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible},
        System::WinRT::{Graphics::Capture::IGraphicsCaptureItemInterop,
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED}},
};
use windows_collections::IIterable;
use crate::gpu_glass::GpuGlass;

// The installed WinMD defines this display-session interface. windows 0.61 lacks its projection.
windows_core::imp::define_interface!(IDisplaySession, IDisplaySessionVtbl, 0xbb91f61b_218a_587d_8580_2701a74c0525);
#[repr(C)]
pub struct IDisplaySessionVtbl {
    base: IInspectable_Vtbl,
    set_window_exclusion_list: unsafe extern "system" fn(*mut std::ffi::c_void, *mut std::ffi::c_void, *mut u64) -> HRESULT,
    get_window_exclusion_list: unsafe extern "system" fn(*mut std::ffi::c_void, *mut *mut std::ffi::c_void) -> HRESULT,
}

windows_core::imp::define_interface!(IConfiguredFrame, IConfiguredFrameVtbl, 0x71616dc8_fea5_5741_a3d8_591acc39a9ee);
#[repr(C)]
pub struct IConfiguredFrameVtbl {
    base: IInspectable_Vtbl,
    configuration_iteration: unsafe extern "system" fn(*mut std::ffi::c_void, *mut u64) -> HRESULT,
}

struct Apartment;
impl Apartment {
    fn enter() -> Result<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED)?; }
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) { unsafe { RoUninitialize(); } }
}

struct Capture {
    session: GraphicsCaptureSession,
    pool: Direct3D11CaptureFramePool,
}
impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

fn monitor_bounds(monitor: HMONITOR) -> Result<[i32; 4]> {
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    unsafe { GetMonitorInfoW(monitor, &mut info).ok()?; }
    let r = info.rcMonitor;
    Ok([r.left, r.top, r.right - r.left, r.bottom - r.top])
}

fn create_capture(monitor: HMONITOR, device: &ID3D11Device, div: u32, fps: u32) -> Result<(Capture, GpuGlass, [i32; 4])> {
    let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
    let item = unsafe { interop.CreateForMonitor::<GraphicsCaptureItem>(monitor)? };
    let size = item.Size()?;
    let dxgi: IDXGIDevice = device.cast()?;
    let inspectable: IInspectable = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? };
    let winrt_device: IDirect3DDevice = inspectable.cast()?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&winrt_device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 1, size)?;
    let session = pool.CreateCaptureSession(&item)?;
    let capture = Capture { session, pool };
    capture.session.SetIsCursorCaptureEnabled(false)?;
    capture.session.SetIsBorderRequired(false)?;
    if capture.session.IsBorderRequired()? {
        return Err(windows::core::Error::new(windows::core::HRESULT(0x80070005u32 as i32), "Windows requires a capture border"));
    }
    // Older implementations can ignore the hint; the worker also caps frame processing.
    // TimeSpan.Duration 的单位是 100 纳秒，不是纳秒：10_000_000 = 1 秒。
    let _ = capture.session.SetMinUpdateInterval(TimeSpan { Duration: 10_000_000 / fps as i64 });
    let bounds = monitor_bounds(monitor)?;
    if size.Width != bounds[2] || size.Height != bounds[3] {
        return Err(windows::core::Error::new(HRESULT(0x80004005u32 as i32), "Display mode is changing"));
    }
    let gpu = GpuGlass::new(device, size.Width as u32, size.Height as u32, div)?;
    Ok((capture, gpu, bounds))
}

/// 当前时刻，换算成 SystemRelativeTime 的同源单位（100ns，开机起算）。
/// WGC 的帧时间戳来自 QPC，直接用 GetTickCount64 相减会得到负数（被 clamp 成 0）。
pub(crate) fn now_100ns() -> i64 {
    use std::sync::OnceLock;
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    static FREQ: OnceLock<i64> = OnceLock::new();
    let freq = *FREQ.get_or_init(|| unsafe {
        let mut f = 0i64;
        let _ = QueryPerformanceFrequency(&mut f);
        f.max(1)
    });
    unsafe {
        let mut c = 0i64;
        let _ = QueryPerformanceCounter(&mut c);
        ((c as i128 * 10_000_000) / freq as i128) as i64
    }
}

fn own_windows(hwnd: HWND) -> Result<Vec<WindowId>> {
    unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)); }
        if pid == std::process::id() {
            let windows = unsafe { &mut *(data.0 as *mut Vec<u64>) };
            windows.push(hwnd.0 as usize as u64);
        }
        BOOL(1)
    }
    let mut windows = vec![hwnd.0 as usize as u64];
    unsafe { EnumWindows(Some(collect), LPARAM(&mut windows as *mut Vec<u64> as isize))?; }
    windows.sort_unstable();
    windows.dedup();
    Ok(windows.into_iter().map(|value| WindowId { Value: value }).collect())
}

fn set_filter(session: &GraphicsCaptureSession, windows: &[WindowId]) -> Result<u64> {
    let filter: IDisplaySession = session.cast()?;
    let list: IIterable<WindowId> = windows.to_vec().into();
    let mut iteration = 0;
    unsafe { (filter.vtable().set_window_exclusion_list)(filter.as_raw(), list.as_raw(), &mut iteration).ok()?; }
    Ok(iteration)
}

fn frame_iteration(frame: &Direct3D11CaptureFrame) -> Result<u64> {
    let configured: IConfiguredFrame = frame.cast()?;
    let mut iteration = 0;
    unsafe { (configured.vtable().configuration_iteration)(configured.as_raw(), &mut iteration).ok()?; }
    Ok(iteration)
}

struct Shared {
    latest: Mutex<Option<Vec<u8>>>,
    new_frame: tokio::sync::Notify,
    error: Mutex<Option<String>>,
    stop: AtomicBool,
    delivered: AtomicUsize,
    painted: AtomicUsize,
    paint_gap: AtomicUsize,
    // 探针：这一帧打包好之后，隔了多久才被前端取走（抓屏→交付 的延迟）
    produced_at: Mutex<Option<Instant>>,
    age_sum_us: AtomicUsize,
    age_max_us: AtomicUsize,
    age_n: AtomicUsize,
    paint_latencies: Mutex<Vec<u32>>,
}

#[derive(Clone)]
pub struct Stream(Arc<Shared>);
impl Stream {
    pub fn start(hwnd: isize, div: u32) -> std::io::Result<Self> {
        let state = Arc::new(Shared {
            latest: Mutex::new(None), error: Mutex::new(None),
            new_frame: tokio::sync::Notify::new(),
            stop: AtomicBool::new(false), delivered: AtomicUsize::new(0),
            painted: AtomicUsize::new(0),
            paint_gap: AtomicUsize::new(0),
            produced_at: Mutex::new(None),
            age_sum_us: AtomicUsize::new(0),
            age_max_us: AtomicUsize::new(0),
            age_n: AtomicUsize::new(0),
            paint_latencies: Mutex::new(Vec::new()),
        });
        let worker = state.clone();
        thread::Builder::new().name("chrono-glass".into()).spawn(move || {
            if let Err(error) = run(HWND(hwnd as *mut _), div, &worker) {
                *worker.error.lock().unwrap() = Some(error.to_string());
            }
            worker.stop.store(true, Relaxed);
            worker.new_frame.notify_one();
        })?;
        Ok(Self(state))
    }

    pub fn record_paints(&self, painted: usize, paint_gap: usize, latencies: Vec<u32>) {
        self.0.painted.fetch_add(painted, Relaxed);
        self.0.paint_gap.fetch_max(paint_gap, Relaxed);
        if !latencies.is_empty() {
            let mut samples = self.0.paint_latencies.lock().unwrap();
            let remaining = 1024usize.saturating_sub(samples.len());
            samples.extend(latencies.into_iter().take(remaining));
        }
    }

    pub fn take(&self) -> std::result::Result<Option<Vec<u8>>, String> {
        if let Some(error) = self.0.error.lock().unwrap().as_ref() { return Err(error.clone()); }
        if let Some(frame) = self.0.latest.lock().unwrap().take() {
            self.0.delivered.fetch_add(1, Relaxed);
            if let Some(at) = *self.0.produced_at.lock().unwrap() {
                let us = at.elapsed().as_micros() as usize;
                self.0.age_sum_us.fetch_add(us, Relaxed);
                self.0.age_max_us.fetch_max(us, Relaxed);
                self.0.age_n.fetch_add(1, Relaxed);
            }
            return Ok(Some(frame));
        }
        Ok(None)
    }

    pub async fn wait_for_frame(&self) -> std::result::Result<Vec<u8>, String> {
        tokio::time::timeout(Duration::from_millis(500), async {
            loop {
                let ready = self.0.new_frame.notified();
                if let Some(frame) = self.take()? { return Ok(frame); }
                if self.0.stop.load(Relaxed) { return Ok(Vec::new()); }
                ready.await;
            }
        }).await.unwrap_or_else(|_| Ok(Vec::new()))
    }

    pub fn stop(&self) {
        self.0.stop.store(true, Relaxed);
        self.0.new_frame.notify_one();
    }
}

// 仅跳过逐字节相同的画面。低频重发可恢复被页面切换丢弃的最后一帧。
fn should_send(previous: &[u8], current: &[u8], elapsed: Duration) -> bool {
    elapsed >= Duration::from_millis(500) || previous != current
}

#[test]
fn glass_repeats_only_for_recovery() {
    let tick = Duration::from_millis(16);
    assert!(should_send(&[], &[1, 2], tick));
    assert!(!should_send(&[1, 2], &[1, 2], tick));
    assert!(should_send(&[1, 2], &[1, 3], tick));
    assert!(should_send(&[1, 2], &[1, 2], Duration::from_millis(500)));
}

fn run(hwnd: HWND, div: u32, shared: &Shared) -> Result<()> {
    let _apartment = Apartment::enter()?;
    let mut device = None;
    let mut context = None;
    unsafe { D3D11CreateDevice(None::<&IDXGIAdapter>, D3D_DRIVER_TYPE_HARDWARE, HMODULE::default(),
        D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut device), None, Some(&mut context))?; }
    let device = device.unwrap();
    let context = context.unwrap();
    let mut trace = std::env::var_os("CHRONO_GLASS_PROBE")
        .and_then(|path| std::fs::OpenOptions::new().create(true).append(true).open(path).ok());
    let mut report = Instant::now();
    let mut produced = 0usize;
    let mut frame_number = 0u32;
    let fps = 60;
    let step = Duration::from_nanos(1_000_000_000 / fps as u64);
    // CHRONO_GLASS_LOOP=event 用 FrameArrived 唤醒；默认 timer 保留旧节奏做对照。
    let event_mode = std::env::var("CHRONO_GLASS_LOOP").map(|v| v == "event").unwrap_or(true);
    let mut pixels = Vec::new();
    let mut previous = Vec::new();
    let mut repeated = 0usize;
    // 探针用的分阶段耗时：GPU（含 CPU 回读）和重复帧数量
    let mut gpu_us_total = 0u64;
    let mut gpu_us_peak = 0u64;
    let mut timed_frames = 0u64;
    // 抓屏延迟：WGC 交付的这帧，距离它被系统合成已经过去多久
    let mut cap_age_sum_ms = 0u64;
    let mut cap_age_peak_ms = 0u64;
    let mut cap_age_n = 0u64;
    let mut cap_err: u32 = 0;
    while !shared.stop.load(Relaxed) && unsafe { IsWindow(Some(hwnd)).as_bool() } {
        // WebView 在最小化时不一定报告 hidden。释放捕获会话，恢复时重新绑定屏幕。
        if unsafe { IsIconic(hwnd).as_bool() || !IsWindowVisible(hwnd).as_bool() } {
            thread::sleep(Duration::from_millis(80));
            continue;
        }
        let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        let (capture, gpu, bounds) = create_capture(monitor, &device, div, fps)?;
        let header = [bounds[0], bounds[1], bounds[2] / div as i32, bounds[3] / div as i32];
        let mut windows = own_windows(hwnd)?;
        let mut iteration = set_filter(&capture.session, &windows)?;
        previous.clear();
        let mut last_sent = Instant::now();
        capture.session.StartCapture()?;
        // 事件驱动：帧一到就醒，不用按固定节奏空转（定时轮询平均多等半拍）。
        let (frame_tx, frame_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let _frame_token = capture.pool.FrameArrived(&windows::Foundation::TypedEventHandler::new(
            move |_, _| { let _ = frame_tx.try_send(()); Ok(()) }))?;
        let mut next_check = Instant::now();
        let mut next_frame = next_check;
        while !shared.stop.load(Relaxed) {
            let now = Instant::now();
            if now >= next_check {
                if !unsafe { IsWindow(Some(hwnd)).as_bool() } { return Ok(()); }
                if unsafe { IsIconic(hwnd).as_bool() || !IsWindowVisible(hwnd).as_bool() }
                    || monitor != unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) }
                    || monitor_bounds(monitor)? != bounds {
                    *shared.latest.lock().unwrap() = None;
                    break;
                }
                let current = own_windows(hwnd)?;
                if current != windows {
                    iteration = set_filter(&capture.session, &current)?;
                    windows = current;
                    previous.clear();
                    *shared.latest.lock().unwrap() = None;
                }
                next_check = now + Duration::from_millis(200);
            }
            // Drain queued frames first. The webview only gets the latest result.
            let mut newest = None;
            for _ in 0..2 {
                let frame = match capture.pool.TryGetNextFrame() {
                    Ok(frame) => frame,
                    // The WinRT null result indicates an empty frame pool.
                    Err(e) if e.code().is_ok() => break,
                    Err(e) => return Err(e),
                };
                newest = Some(frame);
            }
            if let Some(frame) = newest {
                let size = frame.ContentSize()?;
                if size.Width != bounds[2] || size.Height != bounds[3] {
                    *shared.latest.lock().unwrap() = None;
                    return Err(windows::core::Error::new(HRESULT(0x80004005u32 as i32), "Capture size changed"));
                }
                if frame_iteration(&frame)? >= iteration {
                    let captured_at = match frame.SystemRelativeTime() {
                        Ok(t) => t.Duration,
                        Err(e) => { cap_err = e.code().0 as u32; -1 }
                    };
                    let capture_age_ms = if captured_at >= 0 { ((now_100ns() - captured_at) / 10_000).max(0) as u64 } else { 0 };
                    cap_age_sum_ms += capture_age_ms;
                    cap_age_peak_ms = cap_age_peak_ms.max(capture_age_ms);
                    cap_age_n += 1;
                    let surface: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
                    let texture: ID3D11Texture2D = unsafe { surface.GetInterface()? };
                    let t_gpu = Instant::now();
                    gpu.frame(&context, &texture, &mut pixels)?;
                    let gpu_us = t_gpu.elapsed().as_micros() as u64;
                    gpu_us_total += gpu_us;
                    gpu_us_peak = gpu_us_peak.max(gpu_us);
                    timed_frames += 1;
                    if should_send(&previous, &pixels, last_sent.elapsed()) {
                        let mut packet = Vec::with_capacity(28 + pixels.len());
                        for value in header { packet.extend_from_slice(&value.to_le_bytes()); }
                        frame_number += 1;
                        packet.extend_from_slice(&frame_number.to_le_bytes());
                        packet.extend_from_slice(&captured_at.to_le_bytes());
                        packet.extend_from_slice(&pixels);
                        *shared.produced_at.lock().unwrap() = Some(Instant::now());
                        *shared.latest.lock().unwrap() = Some(packet);
                        shared.new_frame.notify_one();
                        produced += 1;
                        std::mem::swap(&mut previous, &mut pixels);
                        last_sent = Instant::now();
                    } else {
                        repeated += 1;
                    }
                }
            }
            if trace.is_some() && report.elapsed() >= Duration::from_secs(1) {
                let delivered = shared.delivered.swap(0, Relaxed);
                let painted = shared.painted.swap(0, Relaxed);
                let peak_gap_ms = shared.paint_gap.swap(0, Relaxed) as f64 / 1000.0;
                let n = timed_frames.max(1);
                let age_n = shared.age_n.swap(0, Relaxed).max(1);
                let age_avg_ms = shared.age_sum_us.swap(0, Relaxed) as f64 / age_n as f64 / 1000.0;
                let age_max_ms = shared.age_max_us.swap(0, Relaxed) as f64 / 1000.0;
                let mut latencies = std::mem::take(&mut *shared.paint_latencies.lock().unwrap());
                latencies.sort_unstable();
                let percentile = |percent: usize| latencies.get((latencies.len() * percent).div_ceil(100).saturating_sub(1)).copied().unwrap_or(0) as f64 / 1000.0;
                let _ = writeln!(trace.as_mut().unwrap(), "{:.3}s, produced={produced}, delivered={delivered}, painted={painted}, peak_gap_ms={peak_gap_ms:.1}, age_avg_ms={age_avg_ms:.1}, age_max_ms={age_max_ms:.1}, cap_age_avg_ms={}, cap_age_max_ms={}, cap_err=0x{:X}, gpu_avg_us={}, gpu_peak_us={gpu_us_peak}, repeated={repeated}, hwnd={:?}",
                    report.elapsed().as_secs_f64(), cap_age_sum_ms / cap_age_n.max(1), cap_age_peak_ms, cap_err, gpu_us_total / n, hwnd.0);
                let _ = writeln!(trace.as_mut().unwrap(), "capture_to_canvas n={}, p50_ms={:.2}, p95_ms={:.2}, max_ms={:.2}", latencies.len(), percentile(50), percentile(95), percentile(100));
                produced = 0;
                gpu_us_total = 0; gpu_us_peak = 0; repeated = 0; timed_frames = 0;
                cap_age_sum_ms = 0; cap_age_peak_ms = 0; cap_age_n = 0; cap_err = 0;
                report = Instant::now();
            }
            next_frame += step;
            if event_mode {
                // 等到"有新帧"或超时（两个节奏），超时也照常往下走，事件丢了不会卡死
                let _ = frame_rx.recv_timeout(step * 2);
            } else {
                let now = Instant::now();
                if next_frame <= now { next_frame = now + step; }
                thread::sleep(next_frame - now);
            }
        }
    }
    Ok(())
}
