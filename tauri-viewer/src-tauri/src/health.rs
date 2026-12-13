use windows::core::HSTRING;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Memory::{
    MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP_READ,
};
use windows::Win32::System::SystemInformation::GetTickCount64;

fn read_health(path: &str) -> Option<u64> {
    let name = HSTRING::from(format!("{}-health-v1", super::owner_mutex_name(path)));
    // tracker.py 按数据库路径创建映射。每次只读一个对齐的 64 位字，不持有旧进程的映射。
    unsafe {
        let handle = OpenFileMappingW(FILE_MAP_READ.0, false, &name).ok()?;
        let view = MapViewOfFile(handle, FILE_MAP_READ, 0, 0, 8);
        let _ = CloseHandle(handle);
        if view.Value.is_null() {
            return None;
        }
        let word = view.Value.cast::<u64>().read_volatile();
        let _ = UnmapViewOfFile(view);
        Some(word)
    }
}

fn classify(word: Option<u64>, now: u64) -> &'static str {
    let Some(word) = word else { return "unknown" };
    match word as u8 {
        1..=4 if word >> 8 <= now => "stale",
        1 => "starting",
        2 => "healthy",
        3 => "database_error",
        4 => "sample_error",
        _ => "unknown",
    }
}

#[tauri::command]
pub fn tracker_health() -> &'static str {
    let word = super::db_path().ok().and_then(|path| read_health(&path));
    classify(word, unsafe { GetTickCount64() })
}

#[test]
fn health_expires_and_recovers() {
    let deadline = 5_000_000_000u64;
    let sample = |code| Some((deadline << 8) | code);
    assert_eq!(classify(None, 0), "unknown");
    assert_eq!(classify(Some(0), 0), "unknown");
    for (code, state) in [(1, "starting"), (2, "healthy"), (3, "database_error"), (4, "sample_error")] {
        assert_eq!(classify(sample(code), deadline - 1), state);
        assert_eq!(classify(sample(code), deadline), "stale");
    }
    assert_eq!(classify(Some(((deadline + 1) << 8) | 2), deadline), "healthy");
}
