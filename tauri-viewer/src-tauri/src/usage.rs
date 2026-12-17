use super::{database_source, recording_enabled};
use rusqlite::Connection;
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet};

#[derive(Serialize)]
pub struct UsageRow {
    process_name: String,
    started_at: String,
    ended_at: String,
    duration_s: i64,
}

#[derive(Serialize)]
pub struct UsageMeta {
    row_count: i64,
    total_duration_s: i64,
    max_ended_at: String,
}

#[derive(Serialize)]
pub struct UsageSummaries {
    day: HashMap<String, f64>,
    week: HashMap<String, f64>,
    month: HashMap<String, f64>,
}

fn query_usage(
    conn: &Connection,
    start: &str,
    end: &str,
    name: Option<&str>,
) -> rusqlite::Result<Vec<UsageRow>> {
    let matching = matching_usage_sql(conn, start, end)?;
    // 对齐 dailyTrend 的精确名称比较。仅在需要时附加条件，参数始终绑定。
    let filter = if name.is_some() { " WHERE process_name COLLATE BINARY = ?3" } else { "" };
    let mut stmt = conn.prepare(&format!(
        "{matching} SELECT process_name, started_at, ended_at, duration_s
         FROM matching_rows{filter} ORDER BY started_at, sort_end NULLS LAST"
    ))?;
    let params = rusqlite::params_from_iter([start, end].into_iter().chain(name));
    let rows = stmt.query_map(params, |row| {
        Ok(UsageRow {
            process_name: row.get(0)?,
            started_at: row.get(1)?,
            ended_at: row.get(2)?,
            duration_s: row.get(3)?,
        })
    })?;
    rows.collect()
}

#[tauri::command(async)]
pub fn load_usage(start: String, end: String) -> Result<Vec<UsageRow>, String> {
    query_usage(&open_usage_db()?.conn, &start, &end, None).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn load_process_usage(start: String, end: String, name: String) -> Result<Vec<UsageRow>, String> {
    query_usage(&open_usage_db()?.conn, &start, &end, Some(&name)).map_err(|e| e.to_string())
}

/// 日历只查所选自然月。按左闭右开区间裁剪，正好零点结束的记录不点亮次日。
fn usage_days(conn: &Connection, start: &str, end: &str) -> rusqlite::Result<Vec<u8>> {
    let matching = matching_usage_sql(conn, start, end)?;
    // 相同的日号区间只展开一次，不再构建和排序整月的应用明细。
    let mut stmt = conn.prepare(&format!(
        "{matching}
         SELECT DISTINCT CAST(substr(MAX(started_at, ?1), 9, 2) AS INTEGER),
                         CAST(strftime('%d', substr(MIN(ended_at, ?2), 1, 19), '-1 second') AS INTEGER)
         FROM matching_rows WHERE duration_s > 0"
    ))?;
    let mut days = BTreeSet::new();
    let mut rows = stmt.query([start, end])?;
    while let Some(row) = rows.next()? {
        let first: u8 = row.get(0)?;
        let last: u8 = row.get(1)?;
        days.extend(first..=last);
    }
    Ok(days.into_iter().collect())
}

#[tauri::command(async)]
pub fn load_usage_days(start: String, end: String) -> Result<Vec<u8>, String> {
    usage_days(&open_usage_db()?.conn, &start, &end).map_err(|e| e.to_string())
}

// 与前端 dayBuckets 一致，按本机钟面拆分跨日行，先累加再四舍五入。
// 使用整秒偏移，避免浮点日期误差把正好零点结束的记录算到次日。
fn usage_day_totals(
    conn: &Connection,
    start: &str,
    end: &str,
    games: Option<Vec<String>>,
    hidden: Option<Vec<String>>,
) -> rusqlite::Result<Vec<i64>> {
    const DAY: i64 = 86_400;
    // None 表示全部应用；空游戏名单必须显示空日历，不能退回到全部应用。
    if games.as_ref().is_some_and(Vec::is_empty) {
        return Ok(vec![0; 31]);
    }
    let names = |list: Vec<String>| list.into_iter().map(|name| name.to_lowercase()).collect::<HashSet<_>>();
    let games = games.map(names);
    let hidden = names(hidden.unwrap_or_default());
    let matching = matching_usage_sql(conn, start, end)?;
    let mut stmt = conn.prepare(&format!(
        "{matching}
         SELECT unixepoch(substr(started_at, 1, 19)) - unixepoch(?1),
                unixepoch(substr(ended_at, 1, 19)) - unixepoch(?1),
                duration_s, unixepoch(?2) - unixepoch(?1), process_name
         FROM matching_rows WHERE duration_s > 0"
    ))?;
    let mut totals = [0.0_f64; 31];
    let mut rows = stmt.query([start, end])?;
    while let Some(row) = rows.next()? {
        if games.is_some() || !hidden.is_empty() {
            let name = row.get_ref(4)?.as_str()?.to_lowercase();
            if hidden.contains(&name) || games.as_ref().is_some_and(|set| !set.contains(&name)) {
                continue;
            }
        }
        let Some(from) = row.get::<_, Option<i64>>(0)? else { continue };
        let Some(to) = row.get::<_, Option<i64>>(1)? else { continue };
        let seconds: i64 = row.get(2)?;
        let mut pos = from.max(0);
        let stop = to.min(row.get::<_, i64>(3)?).min(31 * DAY);
        while pos < stop {
            let day = pos / DAY;
            let next = stop.min((day + 1) * DAY);
            totals[day as usize] += seconds as f64 * ((next - pos) as f64 / (to - from) as f64);
            pos = next;
        }
    }
    Ok(totals.into_iter().map(|s| s.round() as i64).collect())
}

#[tauri::command(async)]
pub fn load_usage_day_totals(
    start: String,
    end: String,
    games: Option<Vec<String>>,
    hidden: Option<Vec<String>>,
) -> Result<Vec<i64>, String> {
    usage_day_totals(&open_usage_db()?.conn, &start, &end, games, hidden).map_err(|e| e.to_string())
}

struct UsageDb {
    conn: Connection,
    // 先关闭 SQLite，再释放本次查询的文件保护。
    _guards: Vec<std::fs::File>,
}

fn open_usage_db() -> Result<UsageDb, String> {
    let source = database_source()?;
    if source.external {
        return open_external(&source.path).map_err(|e| format!("外部数据库只读查询失败：{e}"));
    }
    Ok(UsageDb { conn: open_usage_db_at(&source.path)?, _guards: Vec::new() })
}

fn open_external(path: &std::path::Path) -> Result<UsageDb, String> {
    use rusqlite::OpenFlags;
    use std::fs::OpenOptions;
    #[cfg(windows)]
    use std::os::windows::fs::OpenOptionsExt;

    let path = path.canonicalize().map_err(|e| e.to_string())?;
    let sidecar = |suffix: &str| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        std::path::PathBuf::from(name)
    };
    let wal = sidecar("-wal");
    let shm = sidecar("-shm");
    let empty = |file: &std::path::Path| match file.metadata() {
        Ok(m) => m.len() == 0,
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    };

    // 仅当 Windows 允许在本次查询内排除写入和替换，且无待回放日志时才跳过 WAL。
    #[cfg(windows)]
    let snapshot = OpenOptions::new().read(true).share_mode(1).open(&path).ok()
        .filter(|_| empty(&wal) && empty(&sidecar("-journal")));
    #[cfg(not(windows))]
    let snapshot: Option<std::fs::File> = None;

    let mut url = tauri::Url::from_file_path(&path).map_err(|_| "路径无效")?;
    let guards = if let Some(file) = snapshot {
        url.set_query(Some("mode=ro&immutable=1"));
        vec![file]
    } else {
        // 正在使用的 WAL 必须由 SQLite 读取并加锁，不能忽略最新提交。
        // 保持已有的两个边车文件可读且不可删除，禁止从空目录创建它们。
        let mut opts = OpenOptions::new();
        opts.read(true);
        #[cfg(windows)]
        opts.share_mode(3);
        let pin = |file| opts.open(file).map_err(|_| "数据库正在使用或日志不完整，请打开完整备份。");
        url.set_query(Some("mode=ro&readonly_shm=1"));
        vec![pin(wal)?, pin(shm)?]
    };
    let uri = if url.host_str().is_some() {
        url.as_str().replacen("file://", "file:////", 1)
    } else {
        url.to_string()
    };
    let conn = Connection::open_with_flags(uri, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI)
        .map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(3)).map_err(|e| e.to_string())?;
    Ok(UsageDb { conn, _guards: guards })
}

pub(super) fn open_usage_db_at(path: &std::path::Path) -> Result<Connection, String> {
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

// 正常采集按时间追加，直接按索引读。导入的乱序大库可能每取一行就要换页，
// 只在索引前 64 条的行号分散到超过 4096 行时，才先收集行号再顺序回表。
fn scattered_rows(conn: &Connection, start: &str) -> bool {
    conn.query_row(
        "SELECT MAX(r) - MIN(r) > 4096
            AND NOT EXISTS (SELECT 1 FROM pragma_table_xinfo('usage_log') WHERE name = 'rowid' COLLATE NOCASE)
         FROM (SELECT rowid AS r FROM usage_log INDEXED BY idx_usage_ended
               WHERE ended_at > ?1 ORDER BY ended_at LIMIT 64)",
        [start],
        |row| row.get(0),
    ).unwrap_or(false) // 空库或 WITHOUT ROWID 的兼容库沿用原路径。
}

fn matching_usage_sql(conn: &Connection, start: &str, end: &str) -> rusqlite::Result<String> {
    let index = usage_index_hint(conn, start, end)?;
    let (source, sort_end) = if index == " INDEXED BY idx_usage_ended" && scattered_rows(conn, start) {
        // 行号查询改变了回表顺序。同秒记录保留原结束时间索引顺序，旧行仍排最后。
        (
            " WHERE rowid IN (SELECT rowid FROM usage_log INDEXED BY idx_usage_ended WHERE ended_at > ?1)".to_owned(),
            "ended_at",
        )
    } else {
        (format!("{index} WHERE ended_at > ?1"), "NULL")
    };
    // 旧版本可能写下零跨度但时长为正的行。补回有效末端，使恰好跨日期边界的行也能显示。
    Ok(format!(
        "WITH matching_rows AS (
            SELECT process_name, started_at, ended_at, duration_s, {sort_end} AS sort_end
            FROM usage_log{source} AND started_at < ?2 AND ended_at > started_at
            UNION ALL
            SELECT process_name, started_at,
                   strftime('%Y-%m-%dT%H:%M:%S', started_at, '+' || duration_s || ' seconds'), duration_s, NULL
            FROM usage_log
            WHERE ended_at <= started_at AND duration_s > 0 AND started_at < ?2
            AND strftime('%Y-%m-%dT%H:%M:%S', started_at, '+' || duration_s || ' seconds') > ?1
        )"
    ))
}

#[tauri::command(async)]
pub fn load_usage_meta(start: String, end: String) -> Result<UsageMeta, String> {
    let db = open_usage_db()?;
    let conn = &db.conn;
    let matching = matching_usage_sql(conn, &start, &end).map_err(|e| e.to_string())?;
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
pub fn load_usage_summaries(
    day_start: String,
    day_end: String,
    week_start: String,
    week_end: String,
    month_start: String,
    month_end: String,
) -> Result<UsageSummaries, String> {
    let db = open_usage_db()?;
    let conn = &db.conn;
    usage_totals(
        conn,
        (&day_start, &day_end),
        (&week_start, &week_end),
        (&month_start, &month_end),
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod usage_tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn external_wal_reads_live_commits_then_closed_snapshot_without_sidecars() {
        let dir = std::env::temp_dir().join(format!("chrono-wal-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("测试 # %3F.db");
        let writer = Connection::open(&path).unwrap();
        writer.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES(1);").unwrap();
        let read = || {
            let db = open_external(&path).unwrap();
            assert!(db.conn.execute("DELETE FROM t", []).is_err());
            db.conn.query_row("SELECT SUM(x) FROM t", [], |r| r.get::<_, i64>(0)).unwrap()
        };
        assert_eq!(read(), 1);
        writer.execute("INSERT INTO t VALUES(2)", []).unwrap();
        assert_eq!(read(), 3);
        drop(writer);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(read(), 3);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let wal = dir.join("测试 # %3F.db-wal");
        std::fs::write(&wal, b"incomplete").unwrap();
        assert!(open_external(&path).is_err());
        std::fs::remove_file(wal).unwrap();
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires CHRONO_TEST_WAL_PATH pointing to a synthetic read-only fixture"]
    fn external_readonly_directory_probe() {
        let path = std::path::PathBuf::from(std::env::var_os("CHRONO_TEST_WAL_PATH").unwrap());
        let db = open_external(&path).unwrap();
        assert!(db.conn.is_readonly(rusqlite::DatabaseName::Main).unwrap());
        let total: i64 = db.conn.query_row("SELECT SUM(x) FROM t", [], |r| r.get(0)).unwrap();
        assert_eq!(total, 3);
    }

    #[test]
    fn scattered_history_preserves_ties_and_legacy_overlap() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE usage_log(process_name TEXT, started_at TEXT, ended_at TEXT, duration_s INTEGER);
             CREATE INDEX idx_usage_started ON usage_log(started_at);
             CREATE INDEX idx_usage_ended ON usage_log(ended_at);
             INSERT INTO usage_log(rowid,process_name,started_at,ended_at,duration_s) VALUES
               (1, 'old', '2024-01-01T00:00:00', '2024-01-01T00:00:01', 1),
               (2, 'long', '2026-07-01T00:00:00', '2026-07-01T00:00:30', 30),
               (3, 'legacy', '2026-07-01T00:00:00', '2026-07-01T00:00:00', 9);",
        ).unwrap();
        let (start, end) = ("2026-07-01T00:00:00", "2026-07-02T00:00:00");
        assert!(!scattered_rows(&db, start));
        db.execute_batch(
            "INSERT INTO usage_log(rowid,process_name,started_at,ended_at,duration_s) VALUES
               (9000, 'short', '2026-07-01T00:00:00', '2026-07-01T00:00:20', 20),
               (9001, 'cross', '2026-06-30T23:59:55', '2026-07-01T00:00:01', 6),
               (9002, 'after', '2026-07-02T00:00:00', '2026-07-02T00:00:05', 5);",
        ).unwrap();
        assert!(scattered_rows(&db, start));
        let rows = query_usage(&db, start, end, None).unwrap();
        let names: Vec<_> = rows.iter().map(|r| r.process_name.as_str()).collect();
        assert_eq!(names, ["cross", "short", "long", "legacy"]);
        assert_eq!(query_usage(&db, start, end, Some("short")).unwrap().len(), 1);
        assert_eq!(usage_days(&db, start, end).unwrap(), [1]);
    }

    #[test]
    fn trend_only_returns_exact_name_in_time_order() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE usage_log(process_name TEXT COLLATE NOCASE, started_at TEXT, ended_at TEXT, duration_s INTEGER);
             INSERT INTO usage_log VALUES
               ('a.exe', '2026-06-30T23:59:59', '2026-07-01T00:00:00', 1),
               ('a.exe', '2026-07-01T02:00:00', '2026-07-01T02:01:00', 60),
               ('A.exe', '2026-07-01T11:00:00', '2026-07-01T11:00:30', 30),
               ('a.exe', '2026-06-30T23:59:55', '2026-06-30T23:59:55', 10);",
        ).unwrap();
        let (start, end) = ("2026-07-01T00:00:00", "2026-07-02T00:00:00");
        let rows = query_usage(&db, start, end, Some("a.exe")).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| row.process_name == "a.exe"));
        assert_eq!(rows[0].ended_at, "2026-07-01T00:00:05");
        assert_eq!(rows[1].duration_s, 60);
        assert_eq!(query_usage(&db, start, end, None).unwrap().len(), 3);
        assert!(query_usage(&db, start, end, Some("a' OR 1=1")).unwrap().is_empty());
    }

    #[test]
    fn calendar_includes_every_positive_overlap_excluding_midnight_end() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE usage_log(process_name TEXT, started_at TEXT, ended_at TEXT, duration_s INTEGER);
             INSERT INTO usage_log VALUES
               ('a', '2024-01-31T23:59:59', '2024-01-31T23:59:59', 2),
               ('b', '2024-02-04T21:00:00', '2024-02-07T00:00:00', 360),
               ('c', '2024-02-05T08:00:00', '2024-02-05T08:01:00', 60),
               ('d', '2024-02-08T08:00:00', '2024-02-08T08:01:00', 0),
               ('e', '2024-02-28T23:59:59', '2024-03-01T00:00:05', 86406);",
        ).unwrap();
        let days = usage_days(&db, "2024-02-01T00:00:00", "2024-03-01T00:00:00").unwrap();
        assert_eq!(days, vec![1, 4, 5, 6, 28, 29]);
        assert!(usage_days(&db, "2024-04-01T00:00:00", "2024-05-01T00:00:00").unwrap().is_empty());
    }


    #[test]
    fn heatmap_respects_game_filter_exclusions_and_empty_game_list() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE usage_log(process_name TEXT, started_at TEXT, ended_at TEXT, duration_s INTEGER);
             INSERT INTO usage_log VALUES
               ('Game.EXE', '2024-02-01T23:59:00', '2024-02-02T00:01:00', 120),
               ('other.exe', '2024-02-02T01:00:00', '2024-02-02T01:03:00', 180),
               ('HIDDEN.exe', '2024-02-02T02:00:00', '2024-02-02T02:01:00', 60);",
        ).unwrap();
        let query = |games, hidden| usage_day_totals(
            &db, "2024-02-01T00:00:00", "2024-03-01T00:00:00", games, hidden,
        ).unwrap();
        let hidden = Some(vec!["hidden.exe".to_owned()]);
        assert_eq!(&query(None, None)[..2], &[60, 300]);
        assert_eq!(&query(None, hidden.clone())[..2], &[60, 240]);
        let games = Some(vec!["game.exe".to_owned(), "Hidden.exe".to_owned()]);
        assert_eq!(&query(games, hidden)[..2], &[60, 60]);
        assert_eq!(query(Some(vec![]), None), vec![0; 31]);
    }

    #[test]
    fn heatmap_clips_leap_month_and_rounds_only_after_summing() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE usage_log(process_name TEXT, started_at TEXT, ended_at TEXT, duration_s INTEGER);
             INSERT INTO usage_log VALUES
               ('legacy', '2024-01-31T23:59:59', '2024-01-31T23:59:59', 2),
               ('a', '2024-02-04T23:59:59', '2024-02-05T00:00:01', 1),
               ('b', '2024-02-04T23:59:59', '2024-02-05T00:00:01', 1),
               ('c', '2024-02-05T12:00:00', '2024-02-07T00:00:00', 360),
               ('ignored', '2024-02-08T08:00:00', '2024-02-08T08:01:00', -60),
               ('d', '2024-02-28T23:59:59', '2024-03-01T00:00:05', 86406);",
        ).unwrap();
        let mut expected = vec![0; 31];
        expected[0] = 1;
        expected[3..6].copy_from_slice(&[1, 121, 240]);
        expected[27..29].copy_from_slice(&[1, 86400]);
        assert_eq!(usage_day_totals(&db, "2024-02-01T00:00:00", "2024-03-01T00:00:00", None, None).unwrap(), expected);
        assert_eq!(usage_day_totals(&db, "2024-04-01T00:00:00", "2024-05-01T00:00:00", None, None).unwrap(), vec![0; 31]);
    }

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
        let (start, end) = ("2025-04-01T00:00:00", "2025-05-01T00:00:00");
        assert_eq!(usage_days(&db, start, end).unwrap(), (1..=30).collect::<Vec<_>>());
        assert_eq!(query_usage(&db, start, end, Some("app42")).unwrap().len(), 216);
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
