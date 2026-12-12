mod capture;
mod filtered_capture;
mod gpu_glass;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize)]
struct UsageRow {
    process_name: String,
    started_at: String,
    ended_at: String,
    duration_s: i64,
}

#[derive(Serialize)]
struct UsageMeta {
    row_count: i64,
    total_duration_s: i64,
    max_ended_at: String,
}

#[derive(Serialize)]
struct UsageSummaries {
    day: HashMap<String, f64>,
    week: HashMap<String, f64>,
    month: HashMap<String, f64>,
}

#[derive(Serialize, Deserialize, Default)]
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

fn db_path() -> Result<String, String> {
    if let Ok(path) = std::env::var("CHRONO_DB") {
        if std::path::Path::new(&path).exists() {
            return Ok(path);
        }
    }
    // 仅开发编译（debug）时优先用仓库里的开发库；release 一律回 exe 同目录，
    // 避免分发版误读这台机器上硬编码的开发库。
    #[cfg(debug_assertions)]
    {
        let dev_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("chrono.db");
        if dev_path.exists() {
            return Ok(dev_path.to_string_lossy().to_string());
        }
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .ok_or_else(|| "无法定位程序目录".to_string())?;
    Ok(exe_dir.join("chrono.db").to_string_lossy().to_string())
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
    serde_json::from_str(&text).unwrap_or(fallback)
}

#[tauri::command(async)]
fn get_config() -> Config {
    read_config()
}

#[tauri::command(async)]
fn load_usage(start: String, end: String) -> Result<Vec<UsageRow>, String> {
    let conn = open_usage_db()?;
    let matching = matching_usage_sql(&conn, &start, &end).map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(&format!(
            "{matching} SELECT process_name, started_at, ended_at, duration_s
             FROM matching_rows ORDER BY started_at"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([&start, &end], |row| {
            Ok(UsageRow {
                process_name: row.get(0)?,
                started_at: row.get(1)?,
                ended_at: row.get(2)?,
                duration_s: row.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

fn open_usage_db() -> Result<Connection, String> {
    open_usage_db_at(std::path::Path::new(&db_path()?))
}

fn open_usage_db_at(path: &std::path::Path) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| {
            // 只在打开失败时区分主动暂停和首次安装，不增加正常刷新的文件查询。
            if matches!(path.try_exists(), Ok(false))
                && !recording_enabled(&path.with_file_name("chrono_config.json"))
            {
                "PAUSED_NO_DATABASE".to_string()
            } else {
                e.to_string()
            }
        })?;
    conn.busy_timeout(std::time::Duration::from_millis(3000))
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

fn usage_index_hint(conn: &Connection, start: &str, end: &str) -> rusqlite::Result<&'static str> {
    let has_indexes: bool = conn.query_row(
        "SELECT COUNT(*) = 2 FROM sqlite_schema
         WHERE type = 'index' AND tbl_name = 'usage_log'
         AND name IN ('idx_usage_started', 'idx_usage_ended')",
        [],
        |row| row.get(0),
    )?;
    if !has_indexes {
        return Ok("");
    }
    // 两个不等式各只能约束一侧索引。选择靠近查询窗口的一端，避免为保持排序而遍历大半张表。
    let nearer_end: bool = conn.query_row(
        "SELECT COALESCE(julianday(?1) - julianday((SELECT MIN(started_at) FROM usage_log))
                         >= julianday((SELECT MAX(ended_at) FROM usage_log)) - julianday(?2), 0)",
        [start, end],
        |row| row.get(0),
    )?;
    Ok(if nearer_end {
        " INDEXED BY idx_usage_ended"
    } else {
        " INDEXED BY idx_usage_started"
    })
}

fn matching_usage_sql(conn: &Connection, start: &str, end: &str) -> rusqlite::Result<String> {
    let index = usage_index_hint(conn, start, end)?;
    // 旧版本可能写下零跨度但时长为正的行。补回有效末端，使恰好跨日期边界的行也能显示。
    Ok(format!(
        "WITH matching_rows AS (
            SELECT process_name, started_at, ended_at, duration_s FROM usage_log{index}
            WHERE ended_at > ?1 AND started_at < ?2 AND ended_at > started_at
            UNION ALL
            SELECT process_name, started_at,
                   strftime('%Y-%m-%dT%H:%M:%S', started_at, '+' || duration_s || ' seconds'), duration_s
            FROM usage_log
            WHERE ended_at <= started_at AND duration_s > 0 AND started_at < ?2
            AND strftime('%Y-%m-%dT%H:%M:%S', started_at, '+' || duration_s || ' seconds') > ?1
        )"
    ))
}

#[tauri::command(async)]
fn load_usage_meta(start: String, end: String) -> Result<UsageMeta, String> {
    let conn = open_usage_db()?;
    let matching = matching_usage_sql(&conn, &start, &end).map_err(|e| e.to_string())?;
    conn.query_row(
        &format!(
            "{matching} SELECT COUNT(*), COALESCE(SUM(duration_s), 0), COALESCE(MAX(ended_at), '')
             FROM matching_rows"
        ),
        [&start, &end],
        |row| {
            Ok(UsageMeta {
                row_count: row.get(0)?,
                total_duration_s: row.get(1)?,
                max_ended_at: row.get(2)?,
            })
        },
    )
    .map_err(|e| e.to_string())
}

fn usage_totals(
    conn: &Connection,
    day: (&str, &str),
    week: (&str, &str),
    month: (&str, &str),
) -> rusqlite::Result<UsageSummaries> {
    // 本周可能跨月。只查一次覆盖三个区间的范围，完整落在区间内的行无需转换日期。
    let start = day.0.min(week.0).min(month.0);
    let end = day.1.max(week.1).max(month.1);
    let matching = matching_usage_sql(conn, start, end)?;
    let total = |lo: &str, hi: &str| {
        format!(
            "SUM(CASE
                WHEN ended_at <= {lo} OR started_at >= {hi} THEN NULL
                WHEN started_at >= {lo} AND ended_at <= {hi} THEN duration_s
                ELSE duration_s * (MIN(julianday(ended_at), julianday({hi})) - MAX(julianday(started_at), julianday({lo})))
                     / (julianday(ended_at) - julianday(started_at))
            END)"
        )
    };
    let mut stmt = conn.prepare(&format!(
        "{matching}
         SELECT process_name, {}, {}, {}
         FROM matching_rows WHERE duration_s > 0 GROUP BY process_name",
        total("?3", "?4"),
        total("?5", "?6"),
        total("?7", "?8"),
    ))?;
    let mut rows = stmt.query([start, end, day.0, day.1, week.0, week.1, month.0, month.1])?;
    let mut sums = UsageSummaries {
        day: HashMap::new(),
        week: HashMap::new(),
        month: HashMap::new(),
    };
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        for (col, map) in [(1, &mut sums.day), (2, &mut sums.week), (3, &mut sums.month)] {
            if let Some(seconds) = row.get::<_, Option<f64>>(col)? {
                map.insert(name.clone(), seconds);
            }
        }
    }
    Ok(sums)
}

#[tauri::command(async)]
fn load_usage_summaries(
    day_start: String,
    day_end: String,
    week_start: String,
    week_end: String,
    month_start: String,
    month_end: String,
) -> Result<UsageSummaries, String> {
    let conn = open_usage_db()?;
    usage_totals(
        &conn,
        (&day_start, &day_end),
        (&week_start, &week_end),
        (&month_start, &month_end),
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod usage_tests {
    use super::*;

    #[test]
    fn large_history_matches_day_week_month() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE usage_log(process_name TEXT, started_at TEXT, ended_at TEXT, duration_s INTEGER);
             WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i<199999)
             INSERT INTO usage_log SELECT printf('app%d', i%200),
             strftime('%Y-%m-%dT%H:%M:%S','2025-01-01',(i*60)||' seconds'),
             strftime('%Y-%m-%dT%H:%M:%S','2025-01-01',((i+1)*60)||' seconds'),60 FROM seq;
             CREATE INDEX idx_usage_started ON usage_log(started_at);
             CREATE INDEX idx_usage_ended ON usage_log(ended_at);
             CREATE INDEX idx_usage_legacy ON usage_log(started_at) WHERE ended_at<=started_at AND duration_s>0;"
        ).unwrap();
        let totals = usage_totals(&db,
            ("2025-04-25T00:00:00","2025-04-26T00:00:00"),
            ("2025-04-21T00:00:00","2025-04-28T00:00:00"),
            ("2025-04-01T00:00:00","2025-05-01T00:00:00")).unwrap();
        assert_eq!(totals.month.len(), 200);
        assert_eq!(totals.day.values().sum::<f64>(), 86400.0);
        assert_eq!(totals.week.values().sum::<f64>(), 7.0 * 86400.0);
        assert_eq!(totals.month.values().sum::<f64>(), 30.0 * 86400.0);
    }

    #[test]
    fn finds_legacy_and_long_rows_at_date_boundary() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE usage_log (process_name TEXT, started_at TEXT, ended_at TEXT, duration_s INTEGER);
             INSERT INTO usage_log VALUES
               ('long.exe', '2026-01-01T00:00:00', '2026-07-01T00:00:01', 15638401),
               ('legacy.exe', '2026-06-30T23:59:55', '2026-06-30T23:59:55', 10),
               ('ends-at-boundary.exe', '2026-06-30T23:59:00', '2026-07-01T00:00:00', 60);",
        ).unwrap();
        let start = "2026-07-01T00:00:00";
        let end = "2026-07-02T00:00:00";
        assert_eq!(usage_index_hint(&db, start, end).unwrap(), "");
        db.execute_batch(
            "CREATE INDEX idx_usage_started ON usage_log(started_at);
             CREATE INDEX idx_usage_ended ON usage_log(ended_at);
             CREATE INDEX idx_usage_legacy ON usage_log(started_at) WHERE ended_at <= started_at AND duration_s > 0;",
        ).unwrap();
        assert_eq!(usage_index_hint(&db, start, end).unwrap(), " INDEXED BY idx_usage_ended");
        let matching = matching_usage_sql(&db, start, end).unwrap();
        let result: String = db.query_row(
            &format!("{matching} SELECT group_concat(process_name, ',') FROM (SELECT process_name FROM matching_rows ORDER BY started_at)"),
            [start, end],
            |row| row.get(0),
        ).unwrap();
        assert_eq!(result, "long.exe,legacy.exe");
    }

    #[test]
    fn grouped_totals_clip_ranges_and_include_legacy_rows() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE usage_log (process_name TEXT, started_at TEXT, ended_at TEXT, duration_s INTEGER);
             INSERT INTO usage_log VALUES
               ('long.exe', '2026-01-01T00:00:00', '2026-07-01T00:00:01', 15638401),
               ('legacy.exe', '2026-06-30T23:59:55', '2026-06-30T23:59:55', 10),
               ('ends-at-boundary.exe', '2026-06-30T23:59:00', '2026-07-01T00:00:00', 60);",
        ).unwrap();
        let totals = usage_totals(
            &db,
            ("2026-07-01T00:00:00", "2026-07-02T00:00:00"),
            ("2026-06-29T00:00:00", "2026-07-06T00:00:00"),
            ("2026-07-01T00:00:00", "2026-08-01T00:00:00"),
        ).unwrap();
        assert!((totals.day["long.exe"] - 1.0).abs() < 0.001);
        assert!((totals.day["legacy.exe"] - 5.0).abs() < 0.001);
        assert!(!totals.day.contains_key("ends-at-boundary.exe"));
        assert_eq!(totals.month, totals.day);
        assert_eq!(totals.week["legacy.exe"], 10.0);
        assert_eq!(totals.week["ends-at-boundary.exe"], 60.0);
        assert!((totals.week["long.exe"] - 172801.0).abs() < 0.001);
    }

    #[test]
    fn totals_keep_week_tail_beyond_month_and_prorate_partial_usage() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE usage_log (process_name TEXT, started_at TEXT, ended_at TEXT, duration_s INTEGER);
             CREATE INDEX idx_usage_started ON usage_log(started_at);
             CREATE INDEX idx_usage_ended ON usage_log(ended_at);
             INSERT INTO usage_log VALUES
               ('app', '2026-07-31T23:59:00', '2026-08-01T00:01:00', 60),
               ('app', '2026-07-01T12:00:00', '2026-07-01T12:00:10', 10),
               ('next', '2026-08-01T12:00:00', '2026-08-01T12:00:20', 20),
               ('zero', '2026-07-31T00:00:00', '2026-07-31T00:01:00', 0);",
        ).unwrap();
        let totals = usage_totals(
            &db,
            ("2026-07-31T00:00:00", "2026-08-01T00:00:00"),
            ("2026-07-27T00:00:00", "2026-08-03T00:00:00"),
            ("2026-07-01T00:00:00", "2026-08-01T00:00:00"),
        ).unwrap();
        assert_eq!(totals.day.len(), 1);
        assert_eq!(totals.month.len(), 1);
        assert!((totals.day["app"] - 30.0).abs() < 0.001);
        assert!((totals.month["app"] - 40.0).abs() < 0.001);
        assert_eq!(totals.week["app"], 60.0);
        assert_eq!(totals.week["next"], 20.0);
    }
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
    tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App(url.into()))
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

fn desktop_dir() -> Option<std::path::PathBuf> {
    let up = std::env::var("USERPROFILE").ok()?;
    let d = std::path::Path::new(&up).join("Desktop");
    if d.is_dir() {
        Some(d)
    } else {
        None
    }
}

/// 一键卸载（**保留记录**）：关掉开机自启、清理快捷方式并停止后台。
/// 记录（chrono.db）和整个文件夹都留着 —— 想彻底删就自己删文件夹（exe 自己删不掉自己）。
#[tauri::command(async)]
fn uninstall_soft() -> Result<String, String> {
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
    if let Some(d) = desktop_dir() {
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

/// 卸载并**连记录一起删除**：上面那些 + 删掉 chrono.db（含 -wal/-shm）和自动备份目录。
#[tauri::command(async)]
fn uninstall_purge() -> Result<String, String> {
    let tracker = tracker_exe_path()?;
    let dir = tracker.parent().ok_or("无法定位安装目录")?;
    let db = db_path()?;
    if std::path::Path::new(&db) != dir.join("chrono.db") {
        return Err("查看器连接到了外部或开发数据库，无法从这里删除记录。".into());
    }
    purge_records(dir, uninstall_soft)
}

fn purge_records(dir: &std::path::Path, stop: impl FnOnce() -> Result<String, String>) -> Result<String, String> {
    // 与启动请求串行化。先持久暂停，清理中断时也不能自动恢复采集。
    #[cfg(windows)]
    let _guard = config_mutex::Guard::acquire()?;
    set_recording(&dir.join("chrono_config.json"), false)?;
    let mut msg = stop()?;

    let mut n = 0;
    for name in ["chrono.db", "chrono.db-wal", "chrono.db-shm"] {
        let f = dir.join(name);
        if f.exists() {
            if std::fs::remove_file(&f).is_ok() {
                n += 1;
            } else {
                return Err(format!("{name} 删除失败（可能还被占用），已停止清理。"));
            }
        }
    }
    let bak = dir.join("_backup_db_auto");
    if bak.is_dir() {
        // 删成功才算一项，别把失败也报成"已删除"
        match std::fs::remove_dir_all(&bak) {
            Ok(_) => n += 1,
            Err(e) => msg.push_str(&format!("；备份目录删不掉（{}）", e)),
        }
    }
    msg.push_str(&format!("；已删除记录文件 {n} 项"));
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
    match db_path() {
        Ok(path) => tracker_status_for(&path, mutex_exists),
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
    fn purge_pauses_before_stop_and_only_explicit_resume_reenables_recording() {
        let dir = std::env::temp_dir().join(format!("chrono-purge-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("chrono_config.json");
        let db = dir.join("chrono.db");
        assert!(super::recording_enabled(&path));
        let first_open = super::open_usage_db_at(&db).unwrap_err();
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
            assert_eq!(super::open_usage_db_at(&db).unwrap_err(), "PAUSED_NO_DATABASE");
            assert!(!db.exists());
        }
        assert!(!super::recording_enabled(&path));
        assert_eq!(super::read_config_object(&path).unwrap()["other"], 42);
        super::set_recording(&path, true).unwrap();
        assert!(super::recording_enabled(&path));
        assert_eq!(super::open_usage_db_at(&db).unwrap_err(), first_open);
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    if std::env::args_os().any(|arg| arg == "--verify-assets") {
        let assets = context.assets();
        let has_dashboard = assets.get(&"index.html".into()).is_some_and(|html| {
            String::from_utf8_lossy(&html).contains("id=\"app\"")
        });
        let has_bundle = |suffix: &str| {
            assets.iter().any(|(path, _)| path.starts_with("/assets/index-") && path.ends_with(suffix))
        };
        std::process::exit(if has_dashboard && has_bundle(".js") && has_bundle(".css") { 0 } else { 1 });
    }
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            load_usage,
            load_usage_meta,
            load_usage_summaries,
            get_config,
            open_modal,
            close_modal,
            modal_open,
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


