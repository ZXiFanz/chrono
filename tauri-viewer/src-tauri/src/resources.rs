use windows::Win32::Foundation::FILETIME;
use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};

fn ticks(t: FILETIME) -> u64 {
    (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime)
}

// Only the viewer host process. WebView2 and the separate tracker are excluded.
#[tauri::command]
pub fn viewer_resources() -> Option<(f64, u64)> {
    let mut mem = PROCESS_MEMORY_COUNTERS::default();
    let size = std::mem::size_of_val(&mem) as u32;
    mem.cb = size;
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    unsafe {
        let process = GetCurrentProcess();
        GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user).ok()?;
        GetProcessMemoryInfo(process, &mut mem, size).ok()?;
    }
    let cores = std::thread::available_parallelism().ok()?.get() as f64;
    Some(((ticks(kernel) + ticks(user)) as f64 / 10_000.0 / cores, mem.WorkingSetSize as u64))
}

#[test]
fn viewer_reports_real_working_set() {
    let (ms, bytes) = viewer_resources().unwrap();
    assert!(ms >= 0.0 && bytes > 0);
}
