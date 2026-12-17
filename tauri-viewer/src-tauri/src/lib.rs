mod capture;
mod health;
mod resources;
mod usage;
mod filtered_capture;
mod gpu_glass;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Config {
    friendly: HashMap<String, String>,
    hidden: Vec<String>,
    games: Vec<String>,
    // 后加的字段：老配置里没有，用 serde(default) 兜住，不然整份解析会失败掉进 fallback
    #[serde(default)]
    not_games: Vec<String>,
    #[serde(default)]
    game_hints: Vec<String>,
}

// 启动时固定数据来源。外部文件被移动或删除后，查看器不能静默切回安装目录。
struct DatabaseSource {
    path: std::path::PathBuf,
    external: bool,
}

impl DatabaseSource {
    fn select(local: std::path::PathBuf, selected: Option<std::path::PathBuf>) -> Self {
        if let Some(path) = selected {
            // Windows 短目录名、长路径前缀和文件名大小写都可能不同。
            // 同时核对父目录、文件名和最终目标，不能把其他位置的同名链接当成本地库。
            let same_local = || {
                let same_name = path.file_name()?.eq_ignore_ascii_case(local.file_name()?);
                Some(same_name
                    && path.parent()?.canonicalize().ok()? == local.parent()?.canonicalize().ok()?
                    && path.canonicalize().ok()? == local.canonicalize().ok()?)
            };
            if path != local && same_local() != Some(true) {
                return Self { path, external: true };
            }
        }
        Self { path: local, external: false }
    }

    fn require_local(&self) -> Result<(), String> {
        if self.external {
            Err("当前查看的是外部数据库，仅支持只读浏览。".into())
        } else {
            Ok(())
        }
    }
}

fn database_source() -> Result<&'static DatabaseSource, String> {
    static SOURCE: std::sync::OnceLock<Result<DatabaseSource, String>> = std::sync::OnceLock::new();
    SOURCE.get_or_init(|| {
        let local = std::env::current_exe().map_err(|e| e.to_string())?.with_file_name("chrono.db");
        let selected = std::env::var_os("CHRONO_DB")
            .filter(|value| !value.is_empty())
            .map(std::path::absolute)
            .transpose()
            .map_err(|e| e.to_string())?;
        #[cfg(debug_assertions)]
        let selected = selected.or_else(|| {
            let dev = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../chrono.db");
            dev.is_file().then_some(dev)
        });
        Ok(DatabaseSource::select(local, selected))
    }).as_ref().map_err(Clone::clone)
}

fn db_path() -> Result<String, String> {
    Ok(database_source()?.path.to_string_lossy().into_owned())
}

#[cfg(all(test, windows))]
#[test]
fn existing_local_database_alias_keeps_install_path() {
    let local = std::env::temp_dir().join(format!("chrono-alias-{}.db", std::process::id()));
    std::fs::File::create_new(&local).unwrap();
    let upper = local.with_file_name(local.file_name().unwrap().to_ascii_uppercase());
    for alias in [upper, local.canonicalize().unwrap()] {
        let selected = DatabaseSource::select(local.clone(), Some(alias));
        assert!(!selected.external);
        assert_eq!(selected.path, local);
    }
    std::fs::remove_file(local).unwrap();
}

#[test]
fn external_database_stays_read_only_even_if_missing() {
    let local = std::path::PathBuf::from(r"D:\app\chrono.db");
    let external = std::path::PathBuf::from(r"D:\other\missing.db");
    assert!(DatabaseSource::select(local.clone(), None).require_local().is_ok());
    assert!(DatabaseSource::select(local.clone(), Some(local.clone())).require_local().is_ok());
    let selected = DatabaseSource::select(local, Some(external.clone()));
    assert_eq!(selected.path, external);
    assert!(selected.require_local().is_err());
}

fn config_path() -> Result<std::path::PathBuf, String> {
    let db = db_path()?;
    let dir = std::path::Path::new(&db)
        .parent()
        .ok_or_else(|| "无法定位数据目录".to_string())?;
    Ok(dir.join("chrono_config.json"))
}

fn read_config() -> Config {
    // chrono_config.json 缺失/损坏时的最小兜底：至少仍隐藏自身进程
    let fallback = Config {
        friendly: HashMap::new(),
        hidden: vec![
            "wscript.exe".to_string(),
            "chrono-viewer.exe".to_string(),
            "chrono-tracker.exe".to_string(),
        ],
        games: Vec::new(),
        not_games: Vec::new(),
        game_hints: Vec::new(),
    };
    let path = match config_path() {
        Ok(p) => p,
        Err(_) => return fallback,
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(_) => return fallback,
    };
    parse_config(&text, fallback)
}

fn parse_config(text: &str, mut fallback: Config) -> Config {
    // Preserve exclusion rules when older or partial configs omit unrelated lists.
    let Ok(mut json) = serde_json::from_str::<serde_json::Value>(text) else { return fallback };
    if let Some(hidden) = json.get("hidden").and_then(|h| h.as_array()) {
        fallback.hidden = hidden.iter().filter_map(|s| s.as_str()).map(str::to_lowercase).collect();
    }
    if let Some(fields) = json.as_object_mut() {
        fields.remove("hidden");
    }
    let mut parsed = serde_json::from_value::<Config>(json).unwrap_or_default();
    parsed.hidden = fallback.hidden;
    parsed
}

#[test]
fn exclusion_survives_partial_config() {
    let fallback = || Config {hidden: vec!["self.exe".into()], ..Config::default()};
    for s in [r#"{"hidden":["Private.EXE"]}"#, r#"{"hidden":["Private.EXE"],"games":false}"#] {
        assert_eq!(parse_config(s, fallback()).hidden, ["private.exe"]);
    }
    assert_eq!(parse_config("{}", fallback()).hidden, ["self.exe"]);
    assert!(parse_config(r#"{"hidden":[]}"#, fallback()).hidden.is_empty());
}

#[tauri::command(async)]
fn get_config() -> Config {
    read_config()
}

/// 打开一个"弹窗窗口"：独立小窗（无边框 + 透明 + 不在任务栏 + 归属主窗）。
///
/// 为什么要单开窗口：主窗口里的一块 DOM 画到窗口矩形之外会被裁掉 ——
/// 想让弹窗能被拖到主窗口外面、放到屏幕任意位置，它就必须是独立窗口。
/// 归属主窗（owner）保证：永远压在主窗之上、主窗最小化时一起收、主窗关掉时一起关。
#[tauri::command]
async fn open_modal(
    app: tauri::AppHandle,
    kind: String,
    url: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(), String> {
    use tauri::Manager;
    let label = format!("modal-{kind}");
    // 已经开着就销毁重建（换个位置）。
    // destroy() 是把销毁丢给事件循环去做的，可能还没落地：紧接着用同一个 label 再 build
    // 会报 "already exists"，前端 .catch 一吞 = 弹窗再也打不开（实测"点第二下齿轮弹窗就没了"）。
    // 所以先等它真的从管理器里消失（最多 1 秒）；万一还没消失，就直接把旧窗挪过去显示出来，
    // 总之不能让这次点击什么都没发生。
    if let Some(old) = app.get_webview_window(&label) {
        let _ = old.destroy();
        for _ in 0..50 {
            if app.get_webview_window(&label).is_none() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if let Some(still) = app.get_webview_window(&label) {
            let _ = still.set_position(tauri::LogicalPosition::new(x, y));
            let _ = still.show();
            return Ok(());
        }
    }
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "拿不到主窗口".to_string())?;
    let modal = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App(url.into()))
        .title("Chrono")
        .inner_size(w, h)
        .position(x, y)
        .decorations(false)
        .transparent(true)
        .resizable(false)
        .skip_taskbar(true)
        .shadow(false)
        .visible(false) // 先不显示：等前端把面板画好再 show()，否则会先闪一下空白/主界面
        .parent(&main)
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?;
    if kind == "settings" {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tauri::{Emitter, WindowEvent};
        // 原生拖动会接管鼠标，WebView 的 pointerup / blur 可能早于移动事件。
        // 每次新建窗口单独记录实际初始位置，不受鼠标事件先后或松手影响。
        let scale = modal.scale_factor().unwrap_or(1.0);
        let origin = modal.outer_position().unwrap_or_else(|_| {
            tauri::LogicalPosition::new(x, y).to_physical::<i32>(scale)
        });
        let cleared = AtomicBool::new(false);
        modal.on_window_event(move |event| {
            if cleared.load(Ordering::Relaxed) {
                return;
            }
            let clear = match event {
                WindowEvent::Moved(p) => {
                    let dx = p.x as f64 - origin.x as f64;
                    let dy = p.y as f64 - origin.y as f64;
                    dx.hypot(dy) >= 4.0 * scale
                }
                WindowEvent::Destroyed => true,
                _ => false,
            };
            if clear && app.emit("chrono-settings-clear", ()).is_ok() {
                cleared.store(true, Ordering::Relaxed);
            }
        });
    }
    Ok(())
}

/// 关掉某个弹窗窗口（前端一般自己 close 就行，这个留给主窗兜底用）。
#[tauri::command]
fn close_modal(app: tauri::AppHandle, kind: String) {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window(&format!("modal-{kind}")) {
        let _ = w.close();
    }
}

/// 某个弹窗现在还开着吗（主窗用：齿轮按一下开、再按一下关）。
#[tauri::command]
fn modal_open(app: tauri::AppHandle, kind: String) -> bool {
    use tauri::Manager;
    app.get_webview_window(&format!("modal-{kind}")).is_some()
}

const RELEASE_PAGE: &str = "https://github.com/ZXiFanz/chrono/releases/latest";

#[tauri::command]
fn open_release_page() -> Result<(), String> {
    use windows::core::{w, HSTRING, PCWSTR};
    use windows::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    let url = HSTRING::from(RELEASE_PAGE);
    let result = unsafe {
        ShellExecuteW(None, w!("open"), &url, PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL)
    };
    if result.0 as isize <= 32 {
        return Err("无法打开默认浏览器".into());
    }
    Ok(())
}

/// 一键卸载（**保留记录**）：关掉开机自启、清理快捷方式并停止后台。
/// 记录（chrono.db）和整个文件夹都留着 —— 想彻底删就自己删文件夹（exe 自己删不掉自己）。
#[tauri::command(async)]
fn uninstall_soft(app: tauri::AppHandle) -> Result<String, String> {
    use tauri::Manager;
    database_source()?.require_local()?;
    let mut done: Vec<String> = Vec::new();
    let tracker = tracker_exe_path()?;
    let viewer = std::env::current_exe().map_err(|e| e.to_string())?;

    // 1) 开机自启：有计划任务就禁用（不删任务，方便以后想用还能开回来），顺手清 .lnk
    if owned_task_state(&tracker, Some(false))?.is_some() {
        done.push("已关掉开机自启".to_string());
    }
    if let Ok(lnk) = startup_lnk_path() {
        if remove_owned_shortcut(&lnk, &tracker)? {
            done.push("已删掉启动文件夹里的快捷方式".to_string());
        }
    }

    // 2) 清理指向本安装的开始菜单和桌面快捷方式。
    if let Ok(programs) = start_menu_programs_dir() {
        if remove_owned_shortcut(&programs.join("Chrono 屏幕时间.lnk"), &viewer)? {
            done.push("已删掉开始菜单快捷方式".to_string());
        }
    }
    if let Ok(d) = app.path().desktop_dir() {
        let lnk = d.join("Chrono 屏幕时间.lnk");
        if remove_owned_shortcut(&lnk, &viewer)? {
            done.push("已删掉桌面图标".to_string());
        }
    }

    // 3) 停掉记录后台（只停"我们这个文件夹里"那个，别误杀别处的安装）
    run_ps(
        "$ErrorActionPreference = 'Stop'; \
         $p = @(Get-Process chrono-tracker -ErrorAction SilentlyContinue | Where-Object { \
           [string]::Equals($_.Path, $env:CHRONO_OWNER, [StringComparison]::OrdinalIgnoreCase) }); \
         if ($p.Count) { $p | Stop-Process -Force; foreach ($item in $p) { if (-not $item.WaitForExit(5000)) { throw 'Tracker did not stop' } } }",
        &[("CHRONO_OWNER", tracker.as_os_str())],
    )?;
    done.push("已停止本安装的记录后台".to_string());

    Ok(if done.is_empty() {
        "没有需要清理的东西".to_string()
    } else {
        done.join("；")
    })
}

fn remove_owned_shortcut(path: &std::path::Path, owner: &std::path::Path) -> Result<bool, String> {
    manage_shortcut(path, owner, "remove")
}

/// 卸载并清理本安装的记录文件及可识别的自动快照。
#[tauri::command(async)]
fn uninstall_purge(app: tauri::AppHandle) -> Result<String, String> {
    database_source()?.require_local()?;
    let tracker = tracker_exe_path()?;
    let dir = tracker.parent().ok_or("无法定位安装目录")?;
    let db = db_path()?;
    if std::path::Path::new(&db) != dir.join("chrono.db") {
        return Err("查看器连接到了外部或开发数据库，无法从这里删除记录。".into());
    }
    purge_records(dir, || uninstall_soft(app))
}

fn is_link(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 { return true; }
    }
    meta.file_type().is_symlink()
}

#[cfg(windows)]
fn single_link(path: &std::path::Path) -> std::io::Result<bool> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    // 普通硬链接不带重解析标志，查询 FILE_STANDARD_INFO 才能区分。
    #[repr(C)]
    #[derive(Default)]
    struct FileStandardInfo {
        allocation_size: i64,
        end_of_file: i64,
        number_of_links: u32,
        delete_pending: u8,
        directory: u8,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(handle: *mut std::ffi::c_void, class: i32,
            info: *mut FileStandardInfo, size: u32) -> i32;
    }
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
    const STANDARD_INFO: i32 = 1;
    let file = std::fs::File::options().access_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(path)?;
    let mut info = FileStandardInfo::default();
    let ok = unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), STANDARD_INFO,
        &mut info, std::mem::size_of::<FileStandardInfo>() as u32) };
    if ok == 0 { return Err(std::io::Error::last_os_error()); }
    Ok(info.number_of_links == 1)
}

// 缺失的文件无需删除。无法核实、目录、链接和重解析点都要保留。
fn plain_record_file(path: &std::path::Path) -> Result<bool, String> {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("无法检查 {}，已停止清理（{e}）", path.display())),
    };
    let plain = meta.is_file() && !is_link(&meta);
    #[cfg(windows)]
    let plain = plain && single_link(path).unwrap_or(false);
    #[cfg(unix)]
    let plain = plain && std::os::unix::fs::MetadataExt::nlink(&meta) == 1;
    if !plain { return Err(format!("无法确认 {} 为独立普通文件，已保留并停止清理。", path.display())); }
    Ok(true)
}

fn snapshot_name(name: &str) -> bool {
    // 与 tracker_backup.py 的两种快照名称一致，仅接受真实日历日期。
    fn digits(s: &str, len: usize) -> bool {
        s.len() == len && s.bytes().all(|c| c.is_ascii_digit())
    }
    let Some(stem) = name.strip_prefix("chrono-").and_then(|s| s.strip_suffix(".db")) else {
        return false;
    };
    let date = if let Some(stamp) = stem.strip_prefix("preprune-") {
        let Some((date, rest)) = stamp.split_once('-') else { return false };
        let Some((time, micros)) = rest.split_once('-') else { return false };
        if !digits(time, 6) || !digits(micros, 6)
            || &time[..2] >= "24" || &time[2..4] >= "60" || &time[4..] >= "60" { return false; }
        date
    } else {
        stem
    };
    if !digits(date, 8) { return false; }
    let year = date[..4].parse::<u32>().unwrap();
    let month = date[4..6].parse::<u32>().unwrap();
    let day = date[6..].parse::<u32>().unwrap();
    let last = match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return false,
    };
    year != 0 && (1..=last).contains(&day)
}

fn purge_backups(dir: &std::path::Path, deleted: &mut usize) -> bool {
    let meta = match dir.symlink_metadata() {
        Ok(m) => m,
        Err(e) => return e.kind() == std::io::ErrorKind::NotFound,
    };
    if !meta.is_dir() || is_link(&meta) { return false; }
    let Ok(entries) = dir.read_dir() else { return false };
    let mut clean = true;
    for entry in entries {
        let Ok(entry) = entry else { clean = false; continue };
        let path = entry.path();
        if entry.file_name().to_str().is_some_and(snapshot_name)
            && plain_record_file(&path) == Ok(true)
            && std::fs::remove_file(&path).is_ok() {
            *deleted += 1;
        } else {
            clean = false;
        }
    }
    // 仅允许移除空目录，即使检查后有人放入了新文件，也不会递归删除。
    clean && std::fs::remove_dir(dir).is_ok()
}

fn purge_records(dir: &std::path::Path, stop: impl FnOnce() -> Result<String, String>) -> Result<String, String> {
    // 与启动请求串行化。先持久暂停，清理中断时也不能自动恢复采集。
    #[cfg(windows)]
    let _guard = config_mutex::Guard::acquire()?;
    if dir.ancestors().any(|p| !matches!(p.symlink_metadata(), Ok(m) if m.is_dir() && !is_link(&m))) {
        return Err("无法确认安装目录，已停止清理。".into());
    }
    let config = dir.join("chrono_config.json");
    plain_record_file(&config)?;
    set_recording(&config, false)?;
    let mut msg = stop()?;

    // 先整体检查主库及其边车文件，遇到链接时不拆散这一组。
    let mut files = Vec::new();
    for name in ["chrono.db", "chrono.db-wal", "chrono.db-shm"] {
        let path = dir.join(name);
        if plain_record_file(&path)? { files.push(path); }
    }
    for path in &files {
        std::fs::remove_file(path)
            .map_err(|e| format!("{} 删除失败，已停止清理（{e}）。", path.display()))?;
    }
    let mut deleted = files.len();
    let clean = purge_backups(&dir.join("_backup_db_auto"), &mut deleted);
    msg.push_str(&format!("；已删除记录文件 {deleted} 项"));
    if !clean {
        msg.push_str("；_backup_db_auto 存在未识别、受保护或无法删除的项目，可能仍有记录，请手动核对。");
    }
    Ok(msg)
}

// ─────────────────────── 设置面板里的两个开关 ───────────────────────
// 「开机自动启动」= 启动文件夹里那个 ChronoTracker.lnk，和 install.ps1 建的是同一个，
// 不另写注册表，免得出现两处自启；「后台记录」= chrono_config.json 的 "recording"，
// tracker 每轮自查一次配置 mtime，秒级生效。

fn start_menu_programs_dir() -> Result<std::path::PathBuf, String> {
    let appdata = std::env::var("APPDATA").map_err(|_| "拿不到 APPDATA".to_string())?;
    Ok(std::path::Path::new(&appdata).join("Microsoft\\Windows\\Start Menu\\Programs"))
}

fn startup_lnk_path() -> Result<std::path::PathBuf, String> {
    Ok(start_menu_programs_dir()?.join("Startup\\ChronoTracker.lnk"))
}

fn tracker_exe_path() -> Result<std::path::PathBuf, String> {
    let dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .ok_or_else(|| "无法定位程序目录".to_string())?;
    Ok(dir.join("chrono-tracker.exe"))
}

/// 启动 PowerShell 时把路径作为环境变量传入，避免将文件名拼成命令。
fn run_ps(script: &str, env: &[(&str, &std::ffi::OsStr)]) -> Result<String, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .envs(env.iter().copied())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                "PowerShell 执行失败".to_string()
            } else {
                err
            });
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (script, env);
        Err("仅支持 Windows".to_string())
    }
}

fn manage_shortcut(
    path: &std::path::Path,
    owner: &std::path::Path,
    action: &str,
) -> Result<bool, String> {
    let result = run_ps(
        r#"$ErrorActionPreference = 'Stop'
           $present = Test-Path -LiteralPath $env:CHRONO_LINK -PathType Leaf
           if (!$present -and $env:CHRONO_ACTION -ne 'create') { exit 0 }
           $shell = New-Object -ComObject WScript.Shell
           $shortcut = $shell.CreateShortcut($env:CHRONO_LINK)
           $owned = $present -and [string]::Equals($shortcut.TargetPath, $env:CHRONO_OWNER, [StringComparison]::OrdinalIgnoreCase)
           if ($env:CHRONO_ACTION -eq 'create') {
               if ($present -and !$owned) { throw 'Startup shortcut already belongs to another installation' }
               $shortcut.TargetPath = $env:CHRONO_OWNER
               $shortcut.WorkingDirectory = [IO.Path]::GetDirectoryName($env:CHRONO_OWNER)
               $shortcut.Description = 'Chrono'
               $shortcut.Save()
               'owned'
           } elseif ($owned) {
               if ($env:CHRONO_ACTION -eq 'remove') { Remove-Item -LiteralPath $env:CHRONO_LINK }
               'owned'
           }"#,
        &[
            ("CHRONO_LINK", path.as_os_str()),
            ("CHRONO_OWNER", owner.as_os_str()),
            ("CHRONO_ACTION", std::ffi::OsStr::new(action)),
        ],
    )?;
    Ok(result == "owned")
}

/// 旧版计划任务与另一份 Chrono 同名时，只操作启动当前 tracker 的任务。
fn owned_task_state(
    tracker: &std::path::Path,
    set_enabled: Option<bool>,
) -> Result<Option<bool>, String> {
    let action = match set_enabled {
        Some(true) => "enable",
        Some(false) => "disable",
        None => "check",
    };
    let output = run_ps(
        r#"$ErrorActionPreference = 'Stop'
           $service = New-Object -ComObject Schedule.Service
           $service.Connect()
           $folder = $service.GetFolder('\')
           try {
               $task = $folder.GetTask('ChronoTracker')
           } catch {
               if ($_.Exception.GetBaseException().HResult -eq -2147024894) { exit 0 }
               throw
           }
           $actions = $task.Definition.Actions
           if ($actions.Count -ne 1) { exit 0 }
           $action = $actions.Item(1)
           if ($action.Type -ne 0) { exit 0 }
           $command = [Environment]::ExpandEnvironmentVariables($action.Path.Trim().Trim([char]34))
           if (![string]::Equals($command, $env:CHRONO_OWNER, [StringComparison]::OrdinalIgnoreCase)) { exit 0 }
           if ($env:CHRONO_ACTION -ne 'check') { $task.Enabled = ($env:CHRONO_ACTION -eq 'enable') }
           if ($task.Enabled) { 'enabled' } else { 'disabled' }"#,
        &[
            ("CHRONO_OWNER", tracker.as_os_str()),
            ("CHRONO_ACTION", std::ffi::OsStr::new(action)),
        ],
    )?;
    match output.as_str() {
        "enabled" => Ok(Some(true)),
        "disabled" => Ok(Some(false)),
        "" => Ok(None),
        _ => Err("无法确认计划任务状态".to_string()),
    }
}

/// 跑一个隐藏窗口的子进程（schtasks / powershell 用）。
fn run_hidden(program: &str, args: &[&str]) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = std::process::Command::new(program)
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let dflt = format!("{} 执行失败", program);
            return Err(if err.is_empty() { dflt } else { err });
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (program, args);
        Err("仅支持 Windows".to_string())
    }
}

// 注意：这几个命令都会去启动子进程（PowerShell / schtasks / tracker）并等它，
// 必须带 (async) 让 Tauri 把它们丢到工作线程跑 —— 同步命令是在主线程执行的，
// 会卡住事件循环：实测会让"齿轮点开设置"从 0.3 秒变成 2.4 秒。
#[tauri::command(async)]
fn autostart_get() -> bool {
    if !matches!(database_source(), Ok(source) if !source.external) { return false; }
    let Ok(tracker) = tracker_exe_path() else {
        return false;
    };
    if let Ok(Some(enabled)) = owned_task_state(&tracker, None) {
        return enabled;
    }
    startup_lnk_path()
        .and_then(|path| manage_shortcut(&path, &tracker, "check"))
        .unwrap_or(false)
}

#[tauri::command(async)]
fn autostart_set(on: bool) -> Result<bool, String> {
    database_source()?.require_local()?;
    let tracker = tracker_exe_path()?;
    if let Some(enabled) = owned_task_state(&tracker, Some(on))? {
        if !on {
            if let Ok(lnk) = startup_lnk_path() {
                remove_owned_shortcut(&lnk, &tracker)?;
            }
        }
        return Ok(enabled);
    }

    let lnk = startup_lnk_path()?;
    if !on {
        remove_owned_shortcut(&lnk, &tracker)?;
        return Ok(false);
    }
    if !tracker.is_file() {
        return Err(format!("同目录下找不到 chrono-tracker.exe（{}）", tracker.display()));
    }
    manage_shortcut(&lnk, &tracker, "create")
}

#[tauri::command]
fn db_file() -> String {
    db_path().unwrap_or_else(|_| "(找不到数据库)".to_string())
}

// 兼容原有会话单实例锁。只有同时匹配数据库标记才报告本目录正在运行。
fn owner_mutex_name(path: &str) -> String {
    let path = path.strip_prefix(r"\\?\").unwrap_or(path);
    let hash = path.bytes().fold(0xcbf29ce484222325u64, |h, b| {
        (h ^ u64::from(b.to_ascii_lowercase())).wrapping_mul(0x100000001b3)
    });
    format!(r"Local\ChronoTracker-{hash:016x}")
}

#[cfg(windows)]
fn mutex_exists(name: &str) -> bool {
    extern "system" {
        fn OpenMutexW(access: u32, inherit: i32, name: *const u16) -> *mut std::ffi::c_void;
        fn CloseHandle(h: *mut std::ffi::c_void) -> i32;
    }
    let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
    unsafe {
        let h = OpenMutexW(0x0010_0000, 0, wide.as_ptr());
        if h.is_null() { return false; }
        CloseHandle(h);
        true
    }
}

#[cfg(not(windows))]
fn mutex_exists(_: &str) -> bool { false }

const OWNER_CONFLICT: &str = "其他目录或旧版后台正在运行。请先退出该后台，再开启本目录的记录。";

fn tracker_status_for(path: &str, exists: impl Fn(&str) -> bool) -> &'static str {
    if !exists(r"Local\ChronoTracker") { return "stopped"; }
    if exists(&owner_mutex_name(path)) { "local" } else { "conflict" }
}

#[tauri::command]
fn tracker_status() -> &'static str {
    match database_source() {
        Ok(source) if source.external => "external",
        Ok(source) => tracker_status_for(&source.path.to_string_lossy(), mutex_exists),
        Err(_) => "conflict",
    }
}

#[test]
fn different_databases_and_legacy_trackers_are_not_local() {
    let path = r"D:\测试\Chrono\chrono.db";
    let local = owner_mutex_name(path);
    assert_eq!(local, r"Local\ChronoTracker-8b40f9682bf089e3");
    let global = r"Local\ChronoTracker";
    let exists = |name: &str| name == global || name == local;
    assert_eq!(tracker_status_for(r"d:\测试\chrono\chrono.db", exists), "local");
    assert_eq!(tracker_status_for(r"E:\Chrono\chrono.db", exists), "conflict");
    assert_eq!(tracker_status_for(path, |n| n == global), "conflict");
    assert_eq!(tracker_status_for(path, |_| false), "stopped");
}

/// 把记录后台拉起来（没在跑才拉）。
/// 关掉「开机自启动」的人重启后不会有任何东西在跑 —— 这时打开一次查看器、
/// 或者把「后台记录」点成开，就用这个把它叫起来，不用让用户自己去找 exe。
#[tauri::command(async)]
fn tracker_start() -> Result<bool, String> {
    database_source()?.require_local()?;
    // 旧窗口发出的自启/建库请求可能在清库后才抵达。
    #[cfg(windows)]
    let _guard = config_mutex::Guard::acquire()?;
    if !recording_get() {
        return Ok(false);
    }
    match tracker_status() {
        "local" => return Ok(true),
        "conflict" => return Err(OWNER_CONFLICT.into()),
        _ => {}
    }
    let exe = tracker_exe_path()?;
    if !exe.exists() {
        return Err(format!(
            "同目录下找不到 chrono-tracker.exe（{}）",
            exe.display()
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new(&exe)
            .current_dir(exe.parent().unwrap_or(std::path::Path::new(".")))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    // 起没起来由界面回头再查（前端本来就有 1.5/3.5/7 秒的兜底轮询），
    // 别在这儿睡 1.2 秒 —— 那只会让调用方的 promise 白等。
    Ok(tracker_status() == "local")
}

#[tauri::command(async)]
fn recording_get() -> bool {
    if !matches!(database_source(), Ok(source) if !source.external) { return false; }
    let Ok(path) = config_path() else {
        return false;
    };
    recording_enabled(&path)
}

fn recording_enabled(path: &std::path::Path) -> bool {
    let Ok(config) = read_config_object(path) else {
        return false;
    };
    if config.get("hidden").is_some_and(|v| !v.is_array()) { return false; }
    config
        .get("recording")
        .map_or(true, |value| value.as_bool() == Some(true))
}

#[cfg(windows)]
mod config_mutex {
    use std::ffi::c_void;

    type Handle = *mut c_void;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(attributes: *const c_void, owner: i32, name: *const u16) -> Handle;
        fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
        fn ReleaseMutex(handle: Handle) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    pub struct Guard(Handle);

    impl Guard {
        pub fn acquire() -> Result<Self, String> {
            // 同 Python tracker 的配置事务共用这把锁。
            let name: Vec<u16> = "Local\\ChronoConfigWrite\0".encode_utf16().collect();
            let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
            if handle.is_null() {
                return Err(std::io::Error::last_os_error().to_string());
            }
            match unsafe { WaitForSingleObject(handle, 5000) } {
                0 | 0x80 => Ok(Self(handle)),
                result => {
                    let error = if result == 0x102 {
                        "等待配置写入锁超时".to_string()
                    } else {
                        std::io::Error::last_os_error().to_string()
                    };
                    unsafe { CloseHandle(handle) };
                    Err(error)
                }
            }
        }
    }

    impl Drop for Guard {
        fn drop(&mut self) {
            unsafe {
                ReleaseMutex(self.0);
                CloseHandle(self.0);
            }
        }
    }
}

type ConfigObject = serde_json::Map<String, serde_json::Value>;

fn read_config_object(path: &std::path::Path) -> Result<ConfigObject, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(ConfigObject::new()),
        Err(e) => Err(e.to_string()),
    }
}

fn edit_config(
    path: &std::path::Path,
    edit: impl FnOnce(&mut ConfigObject) -> Result<(), String>,
) -> Result<(), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[cfg(windows)]
    let _guard = config_mutex::Guard::acquire()?;
    let mut config = read_config_object(path)?;
    edit(&mut config)?;
    let text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;

    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    let sequence = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let tmp = path.with_file_name(format!(
        ".chrono-config-{}-{now}-{sequence}.tmp",
        std::process::id()
    ));
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    let written = file
        .write_all(text.as_bytes())
        .and_then(|()| file.write_all(b"\n"));
    drop(file);
    let result = written.and_then(|()| std::fs::rename(&tmp, path));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn recording_set(on: bool) -> Result<bool, String> {
    database_source()?.require_local()?;
    if on && tracker_status() == "conflict" {
        return Err(OWNER_CONFLICT.into());
    }
    set_recording(&config_path()?, on)
}

fn set_recording(path: &std::path::Path, on: bool) -> Result<bool, String> {
    edit_config(path, |config| {
        config.insert("recording".to_string(), on.into());
        Ok(())
    })?;
    Ok(on)
}

fn config_names(config: &ConfigObject, key: &str) -> Result<Vec<String>, String> {
    match config.get(key) {
        None => Ok(Vec::new()),
        Some(value) => serde_json::from_value(value.clone()).map_err(|e| format!("{key}: {e}"))
    }
}

fn set_game(name: String, enabled: bool) -> Result<(), String> {
    database_source()?.require_local()?;
    let name = name.trim().to_lowercase();
    if name.is_empty() {
        return Err("进程名为空".to_string());
    }
    edit_config(&config_path()?, |config| {
        let mut games = config_names(config, "games")?;
        let mut not_games = config_names(config, "not_games")?;
        let (add_to, remove_from) = if enabled {
            (&mut games, &mut not_games)
        } else {
            (&mut not_games, &mut games)
        };
        if !add_to.iter().any(|old| old.eq_ignore_ascii_case(&name)) {
            add_to.push(name.clone());
        }
        add_to.sort();
        remove_from.retain(|old| !old.eq_ignore_ascii_case(&name));
        config.insert("games".to_string(), serde_json::json!(games));
        config.insert("not_games".to_string(), serde_json::json!(not_games));
        Ok(())
    })
}

#[tauri::command(async)]
fn game_add(name: String) -> Result<(), String> {
    set_game(name, true)
}

#[tauri::command(async)]
fn game_remove(name: String) -> Result<(), String> {
    set_game(name, false)
}

#[cfg(test)]
mod config_tests {
    use super::edit_config;
    use std::fs;

    #[test]
    fn backup_names_require_real_dates_and_exact_preprune_times() {
        for name in ["chrono-20240229.db", "chrono-20000229.db",
                     "chrono-preprune-20261130-235959-999999.db"] {
            assert!(super::snapshot_name(name), "{name}");
        }
        for name in ["chrono-19000229.db", "chrono-20260229.db", "chrono-20260931.db",
                     "chrono-20260100.db", "chrono-00000101.db", "chrono-20261301.db",
                     "chrono-manual.db", "chrono-20261213.DB", "chrono-２０２６１２１３.db",
                     "chrono-preprune-20261214-246000-123456.db", "chrono-preprune-20261214-120060-123456.db",
                     "chrono-preprune-20261214-120000-12345.db", "chrono-20261201.db.bak"] {
            assert!(!super::snapshot_name(name), "{name}");
        }
    }

    #[test]
    fn purge_keeps_linked_files_user_files_and_subdirectories_and_reports_leftovers() {
        let dir = std::env::temp_dir().join(format!("chrono-purge-backup-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&dir).unwrap();
        let bak = dir.join("_backup_db_auto");
        fs::create_dir(&bak).unwrap();
        let folder = bak.join("chrono-20261120.db");
        fs::create_dir(&folder).unwrap();
        let private = folder.join("chrono-20261212.db");
        let manual = bak.join("chrono-manual.db");
        let invalid = bak.join("chrono-20260229.db");
        let linked = bak.join("chrono-20261121.db");
        let daily = bak.join("chrono-20261212.db");
        let before_prune = bak.join("chrono-preprune-20261212-123456-000123.db");
        let db = dir.join("chrono.db");
        for path in [&private, &manual, &invalid, &daily, &before_prune, &db] {
            fs::write(path, b"example").unwrap();
        }
        fs::hard_link(&manual, &linked).unwrap();
        let wal = dir.join("chrono.db-wal");
        fs::hard_link(&manual, &wal).unwrap();
        assert!(super::purge_records(&dir, || Ok(String::new())).is_err());
        assert!(db.exists() && wal.exists() && daily.exists());
        fs::remove_file(wal).unwrap();
        let message = super::purge_records(&dir, || Ok(String::new())).unwrap();
        assert!(message.contains("已删除记录文件 3 项") && message.contains("可能仍有记录"));
        assert!(!db.exists() && !daily.exists() && !before_prune.exists());
        for path in [&linked, &manual, &invalid, &private] {
            assert_eq!(fs::read(path).unwrap(), b"example");
            fs::remove_file(path).unwrap();
        }
        fs::remove_dir(folder).unwrap();
        let message = super::purge_records(&dir, || Ok(String::new())).unwrap();
        assert!(!message.contains("可能仍有记录") && !bak.exists());
        fs::remove_file(dir.join("chrono_config.json")).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn purge_pauses_before_stop_and_only_explicit_resume_reenables_recording() {
        let dir = std::env::temp_dir().join(format!("chrono-purge-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("chrono_config.json");
        let db = dir.join("chrono.db");
        assert!(super::recording_enabled(&path));
        let first_open = super::usage::open_usage_db_at(&db).unwrap_err();
        assert!(first_open.contains("unable to open"));
        fs::write(&db, b"test").unwrap();
        fs::write(&path, "{").unwrap();
        assert!(super::purge_records(&dir, || panic!("invalid config must abort")).is_err());
        assert!(db.exists());
        fs::write(&path, r#"{"recording":true,"other":42}"#).unwrap();
        assert!(super::purge_records(&dir, || {
            assert!(!super::recording_enabled(&path));
            Err("stop failed".into())
        }).is_err());
        assert!(db.exists());
        assert!(!super::recording_enabled(&path));
        super::set_recording(&path, true).unwrap();
        super::purge_records(&dir, || Ok(String::new())).unwrap();
        for _ in 0..3 {
            assert_eq!(super::usage::open_usage_db_at(&db).unwrap_err(), "PAUSED_NO_DATABASE");
            assert!(!db.exists());
        }
        assert!(!super::recording_enabled(&path));
        assert_eq!(super::read_config_object(&path).unwrap()["other"], 42);
        super::set_recording(&path, true).unwrap();
        assert!(super::recording_enabled(&path));
        assert_eq!(super::usage::open_usage_db_at(&db).unwrap_err(), first_open);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn edit_preserves_nested_fields_and_rejects_broken_json() {
        let path = std::env::temp_dir().join(format!("chrono-config-test-{}.json", std::process::id()));
        let valid = r#"{"friendly":{"recording":"录制","games":"游戏"},"unknown":{"b":1,"a":2}}"#;
        fs::write(&path, valid).unwrap();
        let pause = |config: &mut super::ConfigObject| {
            config.insert("recording".into(), false.into());
            Ok(())
        };
        let updated = edit_config(&path, pause)
            .and_then(|()| fs::read_to_string(&path).map_err(|e| e.to_string()));
        let broken = r#"{"recording":false,"#;
        fs::write(&path, broken).unwrap();
        let rejected = edit_config(&path, pause).is_err();
        let untouched = fs::read_to_string(&path).unwrap();
        fs::remove_file(&path).unwrap();

        let updated = updated.unwrap();
        let config: super::ConfigObject = serde_json::from_str(&updated).unwrap();
        assert_eq!(config["recording"], false);
        assert_eq!(config["friendly"]["recording"], "录制");
        assert_eq!(
            config["unknown"]
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            vec!["b", "a"]
        );
        assert!(rejected);
        assert_eq!(untouched, broken);
    }
}

/// 重新扫一遍本机游戏库（跑 chrono-tracker.exe --scan-games），返回新认出的个数。
///
/// 打包出来的 tracker 是 console=False（没有控制台），拿不到它的 stdout ——
/// 所以只认退出码，结果去重新读配置。
#[tauri::command(async)]
fn rescan_games() -> Result<usize, String> {
    database_source()?.require_local()?;
    let before = read_config().games.len();
    let exe = tracker_exe_path()?;
    if !exe.exists() {
        return Err(format!(
            "同目录下找不到 chrono-tracker.exe（{}）",
            exe.display()
        ));
    }
    run_hidden(&exe.to_string_lossy(), &["--scan-games"])?;
    Ok(read_config().games.len().saturating_sub(before))
}

// Tao sets ICON_SMALL. Supply the separate taskbar/Alt+Tab icon before show().
// LR_SHARED keeps the executable resource alive for the process lifetime.
#[cfg(windows)]
fn set_taskbar_icon(window: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, LoadImageW, SendMessageW, GWLP_HINSTANCE, ICON_BIG,
        IDI_APPLICATION, IMAGE_ICON, LR_SHARED, WM_SETICON,
    };
    let Ok(raw) = window.hwnd() else { return };
    let hwnd = HWND(raw.0);
    unsafe {
        let instance = GetWindowLongPtrW(hwnd, GWLP_HINSTANCE);
        if instance == 0 { return; }
        // Tauri's Windows resource group is 32512 (IDI_APPLICATION).
        if let Ok(icon) = LoadImageW(Some(HINSTANCE(instance as _)), IDI_APPLICATION,
                                    IMAGE_ICON, 256, 256, LR_SHARED) {
            SendMessageW(hwnd, WM_SETICON, Some(WPARAM(ICON_BIG as usize)),
                         Some(LPARAM(icon.0 as isize)));
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    if std::env::args_os().any(|arg| arg == "--verify-assets") {
        let assets = context.assets();
        let has_dashboard = assets.get(&"index.html".into()).is_some_and(|html| {
            let page = String::from_utf8_lossy(&html);
            page.contains(RELEASE_PAGE) && page.contains("release-link") && page.contains("id=\"app\"")
                    && page.contains(&format!("class=\"set-ver\">v{}", env!("CARGO_PKG_VERSION").replace('+', ".")))
        });
        let has_bundle = |suffix: &str| {
            assets.iter().any(|(path, _)| path.starts_with("/assets/index-") && path.ends_with(suffix))
        };
        std::process::exit(if has_dashboard && has_bundle(".js") && has_bundle(".css") { 0 } else { 1 });
    }
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            usage::load_usage,
            usage::load_process_usage,
            usage::load_usage_days,
            usage::load_usage_day_totals,
            usage::load_usage_meta,
            usage::load_usage_summaries,
            get_config,
            open_modal,
            close_modal,
            modal_open,
            open_release_page,
            uninstall_soft,
            uninstall_purge,
            autostart_get,
            autostart_set,
            recording_get,
            recording_set,
            game_add,
            game_remove,
            rescan_games,
            tracker_status,
            health::tracker_health,
            resources::viewer_resources,
            capture::glass_metrics,
            tracker_start,
            db_file,
            capture::backdrop_snapshot,
            capture::backdrop_clock,
            capture::backdrop_live_frame,
            capture::stop_backdrop_live
        ])
        .setup(|app| {
            // 主窗口是 visible(false) 建出来的（见 tauri.conf.json）：前端抓完玻璃背板
            // 那一帧才会 show()。万一前端没起来（dist 缺文件 / JS 报错卡住），窗口就永远
            // 不出现 —— 这里兜个底，3 秒后无论如何都显示出来：宁可没有玻璃底，
            // 也不能让用户双击了图标却什么都没有。
            use tauri::Manager;
            #[cfg(windows)]
            if let Some(main) = app.get_webview_window("main") {
                set_taskbar_icon(&main);
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(3000));
                if let Some(w) = handle.get_webview_window("main") {
                    // 只是兜底：前端已经 show 过就别再动它（show 会激活窗口、抢焦点）
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                    }
                }
            });
            Ok(())
        })
        .run(context)
        .expect("error while running tauri application");
}


