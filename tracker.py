"""
chrono tracker — 后台窗口使用记录器
按配置采样前台进程，写入 SQLite。
"""

import mmap
import sqlite3
import time
import logging
import os
import sys
import ctypes
from datetime import datetime, timedelta
from logging.handlers import RotatingFileHandler
from pathlib import Path

import win32gui
import win32process
import psutil

from common import CONFIG, edit_config, reload_config_if_changed
import gamedetect
from session_watch import SessionWatch
from tracker_backup import BACKUP_RETRY_SECONDS, BackupWorker, backup_database, backup_due, backup_before_prune
from mei_cleanup import cleanup_stale_mei, mark_own_mei

if getattr(sys, 'frozen', False):
    BASE_DIR = os.path.dirname(sys.executable)
else:
    BASE_DIR = os.path.dirname(os.path.abspath(__file__))

DB_PATH = os.path.join(BASE_DIR, "chrono.db")
LOG_PATH = os.path.join(BASE_DIR, "tracker.log")
# 采样间隔（秒）：默认 30，可在 chrono_config.json 里用 "poll_interval" 改（限 1~300）。
# 调到 1 就是秒级精度，代价是每秒写一次库，WAL 写入更频繁。
POLL_INTERVAL = CONFIG["poll_interval"]
RETENTION_DAYS = 730  # 历史保留 2 年，启动时清理更早的记录，控制表体积
BACKUP_DIR = Path(BASE_DIR) / "_backup_db_auto"

# WAL checkpoint 的间隔按时间计算，避免随 poll_interval 漂移。
CHECKPOINT_EVERY_SECONDS = 600

# 与 viewer 共用同一份排除名单（chrono_config.json，含 wscript.exe / viewer / tracker）
EXCLUDED_PROCESSES = set(CONFIG["hidden"])
IDLE_LIMIT = 300

# 游戏库重扫间隔（天）。游戏装/卸得不频繁，没必要每次开机都全盘枚举一遍。
GAME_SCAN_MAX_AGE_DAYS = 7


class _LASTINPUTINFO(ctypes.Structure):
    _fields_ = [("cbSize", ctypes.c_uint), ("dwTime", ctypes.c_uint)]


# kernel32 单例：GetTickCount64 避免 49 天回绕；CreateMutexW 用于单实例
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_kernel32.GetTickCount64.restype = ctypes.c_ulonglong
_kernel32.CreateMutexW.restype = ctypes.c_void_p
_kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]

# 锁屏/系统界面：出现时结束当前行并跳过，避免记为"锁屏"或跨锁屏合并
LOCK_PROCESSES = {"lockapp.exe", "screensaver.scr", "logonui.exe"}

class TrackerState:
    def __init__(self, last_row=None, legacy_end=None):
        self.last_row = last_row
        self.legacy_end = legacy_end
        # 上次观察到的应用负责下一段时长，可能不同于最近写入的行。
        self.active_process = None
        self.detached = False
        self.clock_blocked = False
        self.idle_rows = {}
        self.last_input = None
        self.poll_delay = POLL_INTERVAL


def get_idle_seconds():
    """获取用户无操作秒数（用 GetTickCount64，避免回绕）"""
    lii = _LASTINPUTINFO()
    lii.cbSize = ctypes.sizeof(_LASTINPUTINFO)
    if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(lii)):
        raise OSError("无法读取最后输入时间")  # 读取失败不能当作已空闲 5 分钟
    # dwTime 是 32 位 tick，GetTickCount64 是 64 位：开机满 49.7 天后 dwTime 会回绕，
    # 直接相减会得到 ~43 亿毫秒的假"空闲"，tracker 会从此每轮都跳过、不再记录。
    # 取低 32 位差值即真实经过的毫秒数（空闲时长不可能超过 49.7 天）。
    millis = (_kernel32.GetTickCount64() - lii.dwTime) & 0xFFFFFFFF
    return millis / 1000


def setup_logging():
    file_handler = RotatingFileHandler(
        LOG_PATH, maxBytes=1_000_000, backupCount=3, encoding="utf-8")
    file_handler.setFormatter(logging.Formatter(
        "%(asctime)s [%(levelname)s] %(message)s", datefmt="%Y-%m-%d %H:%M:%S"))
    console = logging.StreamHandler()
    console.setLevel(logging.INFO)
    console.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", datefmt="%H:%M:%S"))
    logging.basicConfig(level=logging.INFO, handlers=[file_handler, console])


def init_db():
    """初始化 SQLite 数据库和表"""
    conn = sqlite3.connect(DB_PATH)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA temp_store=MEMORY")
    conn.execute("PRAGMA wal_autocheckpoint=1000")
    conn.execute("""
        CREATE TABLE IF NOT EXISTS usage_log (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            process_name TEXT    NOT NULL,
            window_title TEXT,
            started_at   TEXT    NOT NULL,
            ended_at     TEXT    NOT NULL,
            duration_s   INTEGER NOT NULL
        )
    """)
    conn.execute("CREATE INDEX IF NOT EXISTS idx_usage_started ON usage_log(started_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_usage_ended ON usage_log(ended_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_usage_period ON usage_log(started_at, ended_at)")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_usage_legacy ON usage_log(started_at) "
        "WHERE ended_at <= started_at AND duration_s > 0"
    )
    conn.commit()
    return conn


def checkpoint_wal(conn):
    """采样线程不等待长读事务释放，未完成的页稍后再试。"""
    try:
        busy, pages, copied = conn.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()
        return not busy and pages == copied
    except sqlite3.Error as exc:
        logging.warning("wal_checkpoint 失败：%s", exc)
        return False


def latest_usage_row(conn, now_ts=None):
    # 零秒起点只用于续写最新一行。校时后忽略未来起点，经过它时也不能打断新行。
    # 有真实时长的记录始终参与防重，包括旧版的零跨度正时长行。
    return conn.execute(
        "SELECT id, process_name, NULL, started_at, ended_at, duration_s FROM usage_log "
        "WHERE duration_s != 0 OR ended_at != started_at "
        "OR (id = (SELECT MAX(id) FROM usage_log) AND (?1 IS NULL OR ended_at <= ?1)) "
        "ORDER BY ended_at DESC, id DESC LIMIT 1",
        (now_ts,),
    ).fetchone()


def make_tracker_state(conn, detached=False):
    # 旧版的正时长零跨度记录在查看器中有补出的结束时间，也算已覆盖区间。
    legacy_end = conn.execute(
        "SELECT MAX(strftime('%Y-%m-%dT%H:%M:%S', started_at, '+' || duration_s || ' seconds')) "
        "FROM usage_log WHERE ended_at <= started_at AND duration_s > 0"
    ).fetchone()[0]
    state = TrackerState(latest_usage_row(conn), legacy_end)
    state.detached = detached
    return state


def _duration_seconds(started_at, ended_at):
    return int((
        datetime.strptime(ended_at, "%Y-%m-%dT%H:%M:%S")
        - datetime.strptime(started_at, "%Y-%m-%dT%H:%M:%S")
    ).total_seconds())


def _row_id(row):
    return row[0]


def _row_process(row):
    return row[1]


def _row_started_at(row):
    return row[3]


def _row_ended_at(row):
    return row[4]


def prune_old_rows(conn):
    """仅清理已完整过期的区间。时钟可疑或无法保留恢复点时继续采集。"""
    now = datetime.now()
    cutoff = (now - timedelta(days=RETENTION_DAYS)).isoformat(timespec="seconds")
    # 和查看器采用相同的旧记录补时规则，保留跨越清理边界的记录。
    expired = (
        "started_at < ?1 AND ended_at < ?1 AND duration_s >= 0 AND "
        "(ended_at > started_at OR duration_s = 0 OR "
        "strftime('%Y-%m-%dT%H:%M:%S', started_at, '+' || duration_s || ' seconds') < ?1)"
    )
    try:
        with conn:
            # 固定待清理的数据，备份完成之前不能被其他连接改写。
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute("SELECT 1 FROM usage_log WHERE " + expired + " LIMIT 1",
                                (cutoff,)).fetchone():
                return
            # 零秒起点不能用来证明系统日期可信。久未使用的电脑也先跳过本次清理。
            newest = conn.execute(
                "SELECT MAX(ended_at) FROM usage_log WHERE duration_s > 0"
            ).fetchone()[0]
            if not newest or not timedelta(0) <= now - datetime.fromisoformat(newest) <= timedelta(days=30):
                logging.warning("跳过历史清理：最近有效记录不在过去 30 天内，请核对系统日期")
                return
            database = conn.execute("PRAGMA database_list").fetchone()[2]
            if not database or not backup_before_prune(database, BACKUP_DIR):
                logging.warning("跳过历史清理：未获得新的恢复快照")
                return
            cur = conn.execute("DELETE FROM usage_log WHERE " + expired, (cutoff,))
        logging.info("清理超过 %d 天的历史记录 %d 行", RETENTION_DAYS, cur.rowcount)
    except (OSError, sqlite3.Error, ValueError, TypeError) as exc:
        logging.warning("跳过历史清理，原始记录已保留：%s", exc)


def maybe_backup(now, last_backup_date, retry_after, stop=None):
    if not backup_due(now, last_backup_date, retry_after):
        return last_backup_date, retry_after
    try:
        path = backup_database(DB_PATH, BACKUP_DIR, stamp=now.strftime("%Y%m%d"), stop=stop)
        if path:
            logging.info("已备份数据库到 %s", os.path.basename(path))
        return now.date(), 0.0
    except (OSError, sqlite3.Error) as exc:
        if stop is not None and stop.is_set():
            return last_backup_date, retry_after
        logging.warning("每日备份失败，%d 秒后重试: %s", BACKUP_RETRY_SECONDS, exc)
        return last_backup_date, time.monotonic() + BACKUP_RETRY_SECONDS


def get_foreground_info():
    """只获取前台进程名。保留旧返回格式，不读取窗口标题。"""
    # 让轮询主循环发布异常状态，避免错误被误认为正常空闲。
    hwnd = win32gui.GetForegroundWindow()
    if not hwnd or not win32gui.IsWindowVisible(hwnd):
        return None, None

    _, pid = win32process.GetWindowThreadProcessId(hwnd)
    if pid == 0:
        return None, None

    try:
        proc = psutil.Process(pid)
        process_name = proc.name()
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        process_name = f"PID:{pid}"

    return process_name, None


def finalize_current_row(conn, now_ts, now_dt, idle_secs=0, state=None):
    """把最近一行收尾到最后一次输入，超过三个采样间隔的旧行不再延长。"""
    # 让轮询主循环发布异常状态，避免错误被误认为正常空闲。
    if state is None:
        state = make_tracker_state(conn)
    row = state.last_row
    if not row or not _within_seconds(_row_ended_at(row), now_dt, POLL_INTERVAL * 3):
        return
    end_ts = (now_dt - timedelta(seconds=int(idle_secs))).strftime("%Y-%m-%dT%H:%M:%S")
    if end_ts <= _row_ended_at(row):
        return
    if state.active_process and state.active_process != _row_process(row):
        # 刚切换后便暂停或进入无前台状态，不能把新应用的尾段续到旧行。
        end = datetime.fromisoformat(end_ts)
        record_usage(conn, state.active_process, None, end_ts, end,
                     _duration_seconds(_row_ended_at(row), end_ts), state)
        return
    duration = _duration_seconds(_row_started_at(row), end_ts)
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        if row != latest_usage_row(conn, now_ts) or (state.legacy_end and _row_ended_at(row) < state.legacy_end):
            return
        conn.execute(
            "UPDATE usage_log SET ended_at = ?, duration_s = ? WHERE id = ?",
            (end_ts, duration, _row_id(row)),
        )
    state.last_row = (*row[:4], end_ts, duration)


def _within_seconds(ts_str, now_dt, max_secs):
    """判断 ISO 时间戳距今是否在 [0, max_secs] 秒内。"""
    try:
        ts = datetime.fromisoformat(ts_str)
        return 0 <= (now_dt - ts).total_seconds() <= max_secs
    except (ValueError, TypeError):
        return False


def handle_no_foreground(conn, now_ts, now_dt, idle_secs, state):
    """本轮没有可采集的前台活动：最多收尾一次，并断开合并。"""
    if not state.detached:
        finalize_current_row(conn, now_ts, now_dt, idle_secs, state)
        state.detached = True


def sample_interval(last_poll_dt, now_dt, state):
    if last_poll_dt is None:
        return POLL_INTERVAL
    elapsed = (now_dt - last_poll_dt).total_seconds()
    if elapsed < 0 or elapsed > POLL_INTERVAL * 3:
        state.detached = True
        return 0
    # 数据库存整秒时间戳，分别截断两个端点再相减，避免切换进程时漏掉跨过的秒。
    return int((now_dt.replace(microsecond=0) - last_poll_dt.replace(microsecond=0)).total_seconds())


def record_usage(conn, process_name, window_title, now_ts, now_dt, initial_duration=None, state=None):
    """仅合并同一进程的连续采样，保留所有实际观察到的应用切换。"""
    if state is None:
        state = make_tracker_state(conn)
    duration = POLL_INTERVAL if initial_duration is None else initial_duration
    with conn:
        # 读取时间边界和写入都在同一个写事务内，避免另一连接在两步之间写入。
        conn.execute("BEGIN IMMEDIATE")
        last = latest_usage_row(conn, now_ts)
        last_end = _row_ended_at(last) if last else ""
        covered_until = max(last_end, state.legacy_end or "")
        continuous = not state.detached and last == state.last_row
        if now_ts <= covered_until:
            # 正时长回拨期间保留报警，直到越过已有边界并成功建立新起点。
            if now_ts < covered_until:
                state.clock_blocked = True
            # 同秒提前唤醒不产生新时长，也不应切断下一拍。保留回拨及外部写入断点。
            if not (continuous and now_ts == last_end == covered_until):
                state.detached = True
            return False

        if (
            continuous
            and last
            and last_end == covered_until
            and _row_process(last) == process_name
            and _within_seconds(last_end, now_dt, max(300, POLL_INTERVAL + 2))
        ):
            start_ts = _row_started_at(last)
            duration = _duration_seconds(start_ts, now_ts)
            conn.execute(
                "UPDATE usage_log SET ended_at = ?, duration_s = ? WHERE id = ?",
                (now_ts, duration, _row_id(last)),
            )
            row_id = _row_id(last)
            is_new = False
        else:
            # 恢复后的第一拍只确定当前观察时刻，不回填中断或另一连接的时长。
            if not continuous:
                duration = 0
            start_ts = (now_dt - timedelta(seconds=duration)).strftime("%Y-%m-%dT%H:%M:%S")
            start_ts = max(start_ts, covered_until)
            duration = _duration_seconds(start_ts, now_ts)
            cur = conn.execute(
                "INSERT INTO usage_log (process_name, started_at, ended_at, duration_s) "
                "VALUES (?, ?, ?, ?)",
                (process_name, start_ts, now_ts, duration),
            )
            row_id = cur.lastrowid
            is_new = True
    state.last_row = (row_id, process_name, None, start_ts, now_ts, duration)
    state.detached = False
    state.clock_blocked = False
    return is_new


_MUTEX_HANDLE = None
_OWNER_HANDLE = None


def owner_mutex_name(path):
    # 与查看器共享 FNV-1a，避免长路径超过 Windows 命名对象长度限制。
    key = 0xcbf29ce484222325
    for byte in os.path.abspath(path).removeprefix("\\\\?\\").encode("utf-8").lower():
        key = ((key ^ byte) * 0x100000001b3) & 0xffffffffffffffff
    return f"Local\\ChronoTracker-{key:016x}"


# 与 health.rs 共享一个对齐的 64 位字。低 8 位为状态，其余为开机毫秒截止时间。
STARTING, HEALTHY, DATABASE_ERROR, SAMPLE_ERROR = 1, 2, 3, 4


class TrackerHealth:
    def __init__(self, path):
        self.mapping = None
        try:
            self.mapping = mmap.mmap(-1, 8, tagname=owner_mutex_name(path) + "-health-v1")
            self.publish(STARTING)
        except (OSError, ValueError):
            logging.exception("无法创建后台状态通道，继续采集")

    def publish(self, status):
        if self.mapping is None:
            return
        timeout = max(15, POLL_INTERVAL * 3) if status == HEALTHY else max(120, POLL_INTERVAL * 3)
        deadline = _kernel32.GetTickCount64() + timeout * 1000
        ctypes.c_uint64.from_buffer(self.mapping).value = (deadline << 8) | status


def ensure_single_instance():
    """防止两个 tracker 同时写入同一份数据库。"""
    global _MUTEX_HANDLE, _OWNER_HANDLE
    ctypes.set_last_error(0)
    _MUTEX_HANDLE = _kernel32.CreateMutexW(None, False, "Local\\ChronoTracker")
    if not _MUTEX_HANDLE:
        raise ctypes.WinError(ctypes.get_last_error())
    if ctypes.get_last_error() == 183:
        return False
    _OWNER_HANDLE = _kernel32.CreateMutexW(None, False, owner_mutex_name(DB_PATH))
    if not _OWNER_HANDLE:
        raise ctypes.WinError(ctypes.get_last_error())
    return True


def apply_sampling_config(state):
    # 配置可能已被 sleep_watch 读入，不能只看本轮是否刚刚重载。
    global POLL_INTERVAL, EXCLUDED_PROCESSES
    interval = CONFIG["poll_interval"]
    excluded = set(CONFIG["hidden"])
    if interval != POLL_INTERVAL or excluded != EXCLUDED_PROCESSES:
        POLL_INTERVAL = interval
        EXCLUDED_PROCESSES = excluded
        state.detached = True


def sleep_watch(seconds, watch=None, generation=None):
    """设置或会话变化时提前唤醒，等待时间不受系统时钟调整影响。"""
    recording = CONFIG.get("recording", True)
    deadline = time.monotonic() + seconds
    while True:
        remain = deadline - time.monotonic()
        if remain <= 0:
            return
        timeout = min(0.25, remain)
        if watch is not None and recording:
            if watch.foreground_changed.wait(timeout):
                watch.foreground_changed.clear()
                return
        else:
            time.sleep(timeout)
        changed = reload_config_if_changed()
        if changed or CONFIG.get("recording", True) != recording:
            return
        if watch is not None and watch.snapshot()[1] != generation:
            return


def _safe_print(text):
    """控制台输出，出错就算了。

    打包出来的 exe 是 console=False，sys.stdout 是 None，直接 print 会抛
    RuntimeError("lost sys.stdout")。这个函数只在开发时（python tracker.py）有用。
    """
    try:
        print(text)
    except Exception:
        pass


def run_game_scan(force=False):
    """扫一遍本机的游戏库，把认出来的游戏并进 chrono_config.json。

    返回 (added, hinted)；本轮跳过时返回 None（没到重扫时间、库还空着、或出错）。
    判定逻辑全在 gamedetect 里，这里只负责"什么时候扫"和"跟数据库对上"。

    全程不许抛异常：扫描失败最多是「游戏」视图少认几个，绝不能把主循环带崩 ——
    任务计划是 RestartOnFailure/PT5M，崩了会变成每 5 分钟一次的崩溃循环（踩过）。
    """
    try:
        if not force:
            scan_at = int(CONFIG.get("games_scan_at") or 0)
            if scan_at and (time.time() - scan_at) < GAME_SCAN_MAX_AGE_DAYS * 86400:
                return None

        # 只对"这台机器真的跑过的进程"做判定：扫描枚举出来的候选可能有几十上百个
        # （各游戏自带的辅助 exe 也在里面），全塞进 games 只会让名单膨胀、口径失真。
        if not os.path.exists(DB_PATH):
            return None  # 还没建库（新装的机器）：不能 connect，那会凭空建出一个空库
        try:
            conn = sqlite3.connect(DB_PATH)
            observed = [row[0] for row in conn.execute("SELECT DISTINCT process_name FROM usage_log")]
            conn.close()
        except sqlite3.Error as e:
            logging.warning(f"游戏扫描读库失败，本次跳过: {e}")
            return None
        if not observed:
            # 库还空着（新装的机器）：不写扫描时间，下次启动再来
            return None

        found = gamedetect.scan()
        _, added, hinted = edit_config(lambda latest: gamedetect.merge_into_config(latest, found, observed))
        if added:
            logging.info("游戏识别：自动加入 %d 个", len(added))
        if hinted:
            logging.info("游戏识别：疑似待确认 %d 个", len(hinted))
        return added, hinted
    except Exception as e:
        logging.warning(f"游戏扫描失败（不影响记录）: {e}")
        return None


def trim_idle_tail(conn, state, cutoff, now_ts):
    """只修正本段连续采样亲自写入的尾部。接手、并发改写时保留原数据。"""
    if not state.idle_rows:
        return
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        if latest_usage_row(conn, now_ts) != state.last_row:
            return
        for row in state.idle_rows.values():
            if conn.execute(
                "SELECT id, process_name, window_title, started_at, ended_at, duration_s "
                "FROM usage_log WHERE id=?", (_row_id(row),)
            ).fetchone() != row:
                return
        for row in state.idle_rows.values():
            start = _row_started_at(row)
            end = max(start, cutoff)
            if end < _row_ended_at(row):
                conn.execute(
                    "UPDATE usage_log SET ended_at=?, duration_s=? WHERE id=?",
                    (end, _duration_seconds(start, end), _row_id(row)),
                )
        last = latest_usage_row(conn, now_ts)
    state.last_row = last


def sample_activity(conn, state, now_dt, last_poll_dt, watch, generation):
    interval = sample_interval(last_poll_dt, now_dt, state)
    idle_secs = get_idle_seconds()
    now_ts = now_dt.isoformat(timespec="seconds")
    if state.detached:
        state.idle_rows.clear()
        state.last_input = None
    # 在阈值前和到达时复查，避免低频轮询错过休息结束。若调度延迟导致
    # 恢复输入后才醒来，仍按前一拍观察到的最后输入结算。
    last_input = now_dt - timedelta(seconds=idle_secs)
    if state.last_input is not None:
        # 系统输入时间偶尔回退，不能缩短上次已确认的活动。
        last_input = max(last_input, state.last_input)
    crossed = (state.last_input is not None
               and (last_input - state.last_input).total_seconds() >= IDLE_LIMIT)
    if idle_secs >= IDLE_LIMIT or crossed:
        if watch.snapshot() == (False, generation):
            cutoff = state.last_input if crossed else last_input
            trim_idle_tail(conn, state, cutoff.isoformat(timespec="seconds"), now_ts)
        state.idle_rows.clear()
        state.detached = True
        if idle_secs >= IDLE_LIMIT:
            return False
    remaining = IDLE_LIMIT - idle_secs
    state.poll_delay = min(POLL_INTERVAL, remaining - 1 if remaining > 2 else remaining)
    state.last_input = last_input
    if last_poll_dt is None or last_input >= last_poll_dt:
        state.idle_rows.clear()
    process_name, _ = get_foreground_info()
    low = (process_name or "").lower()
    # 查询前台期间也可能收到锁屏或电源事件。
    if watch.snapshot() != (False, generation) or low in LOCK_PROCESSES:
        state.detached = True
        return False
    if not process_name or low in EXCLUDED_PROCESSES:
        handle_no_foreground(conn, now_ts, now_dt, idle_secs, state)
        return False
    # 切换触发时先结清上一拍的应用。即使同秒没有新增时长，也要更新下段归属。
    owner = process_name if state.detached else state.active_process or process_name
    # 同秒切入排除窗口再回来，已结清到本秒，不必再丢掉恢复后的整个轮询周期。
    if (state.detached and state.last_row and last_poll_dt and now_dt >= last_poll_dt
            and now_ts == last_poll_dt.isoformat(timespec="seconds") == _row_ended_at(state.last_row)):
        state.detached = False
    previous = state.last_row
    record_usage(conn, owner, None, now_ts, now_dt, interval, state)
    if idle_secs > 0 and state.last_row != previous and state.last_row[5] > 0:
        state.idle_rows[_row_id(state.last_row)] = state.last_row
    state.active_process = process_name
    return not state.clock_blocked


def main():
    setup_logging()
    if not ensure_single_instance():
        logging.info("已有 tracker 实例在运行，本次启动退出")
        return
    health = TrackerHealth(DB_PATH)
    logging.info("=== Chrono Tracker 启动 ===")
    logging.info("轮询间隔: %ds", POLL_INTERVAL)
    own_mei = getattr(sys, '_MEIPASS', None)
    if own_mei:
        mark_own_mei(own_mei)
    stale = cleanup_stale_mei(current_dir=own_mei)
    if stale:
        logging.info(f"清理了以前漏下的解包目录 {stale} 个（约 {stale * 20} MB）")

    conn = None
    # 启动期同样要容错：数据库/磁盘临时不可用时重试，而不是让进程退出
    # （退出会被任务计划每 5 分钟重启一次，期间一条数据都记不到）。
    while True:
        try:
            conn = init_db()
            prune_old_rows(conn)
            state = make_tracker_state(conn, detached=True)
            break
        except Exception as e:
            health.publish(DATABASE_ERROR)
            logging.error(f"数据库初始化失败，60 秒后重试: {e}")
            try:
                conn.close()
            except Exception:
                pass
            conn = None
            time.sleep(60)
    poll_count = 0
    last_poll_dt = None
    pause_done = False  # 「后台记录」关掉后的收尾只做一次，避免反复延长当前行
    backups = BackupWorker(maybe_backup)
    next_checkpoint = time.monotonic() + CHECKPOINT_EVERY_SECONDS
    err_streak = 0  # 连续轮询异常次数：连续 5 次就重开数据库连接 + 退避
    backoff_until = 0.0
    # 启动时扫一次本机游戏库（7 天内扫过就跳过）。放在建库之后：扫描要读 usage_log
    # 才能知道"哪些进程真的跑过"，空库扫了也没意义。
    health.publish(STARTING)
    scan_result = run_game_scan()
    if scan_result:
        logging.info(f"游戏识别完成：新增 {len(scan_result[0])} 个，疑似 {len(scan_result[1])} 个")

    status = STARTING
    watch = SessionWatch().start()
    generation = watch.snapshot()[1]
    try:
        while True:
            try:
                reload_config_if_changed()
                apply_sampling_config(state)
                now_dt = datetime.now()
                state.poll_delay = POLL_INTERVAL
                blocked, current = watch.snapshot()
                # 即使一次锁屏和解锁都落在两次采样之间，也不能跨过事件补时。
                if blocked or current != generation:
                    state.detached = True
                generation = current
                if not CONFIG.get("recording", True):
                    if not pause_done:
                        handle_no_foreground(conn, now_dt.isoformat(timespec="seconds"), now_dt,
                                             get_idle_seconds(), state)
                        logging.info("「后台记录」已关闭：停止统计（界面仍可看历史）")
                        pause_done = True
                    state.detached = True
                elif not blocked:
                    if pause_done:
                        logging.info("「后台记录」已重新打开：恢复统计")
                        pause_done = False
                    if sample_activity(conn, state, now_dt, last_poll_dt, watch, generation):
                        poll_count += 1
                        status = HEALTHY
                    elif state.clock_blocked:
                        status = SAMPLE_ERROR
                # 空闲和锁屏仍刷新心跳，但写入失败后须等成功采样才解除报警。
                if status in (STARTING, HEALTHY):
                    status = HEALTHY if CONFIG.get("recording", True) else STARTING
                health.publish(status)
                last_poll_dt = now_dt

                # 暂停时也可备份。这里只调度任务，不在采样线程访问快照文件。
                backups.schedule(now_dt)
                if time.monotonic() >= next_checkpoint:
                    delay = CHECKPOINT_EVERY_SECONDS if checkpoint_wal(conn) else 60
                    next_checkpoint = time.monotonic() + delay
                sleep_watch(state.poll_delay, watch, generation)
            except Exception as e:
                status = DATABASE_ERROR if isinstance(e, sqlite3.Error) else SAMPLE_ERROR
                health.publish(status)
                # 异常处理本身也不能成为新的崩溃点：日志/配置重载失败都要兜住
                try:
                    logging.error(f"轮询异常: {e}", exc_info=True)
                except Exception:
                    pass
                state.detached = True
                err_streak += 1
                # 同类错误连着来（比如库被锁成只读/磁盘满）：重开连接 + 退避，
                # 别让循环以 busy_timeout 的 5 秒为单位空转、静默丢样本。
                if err_streak >= 5:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    try:
                        conn = init_db()
                        state = make_tracker_state(conn, detached=True)
                        pause_done = False
                        err_streak = 0
                        backoff_until = 0.0
                        logging.warning("连续出错，已重建数据库连接")
                    except Exception as e2:
                        backoff_until = time.time() + min(60, 2 ** min(err_streak, 5))
                        logging.error(f"重建连接失败，退避到 {backoff_until:.0f}：{e2}")
                sleep_watch(max(POLL_INTERVAL, backoff_until - time.time()) if backoff_until > time.time() else POLL_INTERVAL)
            else:
                err_streak = 0

    except KeyboardInterrupt:
        logging.info("=== Tracker 已手动停止 ===")
    except Exception as e:
        logging.critical(f"=== Tracker 异常崩溃: {e} ===")
        raise
    finally:
        backups.close()
        watch.close()
        conn.close()
        logging.info(f"共轮询 {poll_count} 次，数据库已关闭")


if __name__ == "__main__":
    # --scan-games：供 viewer 的「重新扫描游戏」按钮调用，只扫描 + 写回配置就退出。
    # 不走单实例检查（它是个短命助手，不该被正在跑的 tracker 挡掉）；配置是原子写的，
    # 正在跑的 tracker 下一轮 reload_config_if_changed() 就会读到新名单。
    if "--scan-games" in sys.argv:
        setup_logging()
        result = run_game_scan(force=True)
        if result is None:
            logging.error("游戏扫描未完成（见上面的警告）")
            sys.exit(1)
        added, hinted = result
        logging.info(f"游戏扫描完成：新增 {len(added)} 个，疑似 {len(hinted)} 个")
        _safe_print(f"added={len(added)} hinted={len(hinted)}")
        sys.exit(0)
    main()
