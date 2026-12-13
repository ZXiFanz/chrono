"""采集器每日快照。所有文件检查和 SQLite 读写均在工作线程内完成。"""

from contextlib import closing
from datetime import datetime
import logging
import re
from pathlib import Path
import sqlite3
import tempfile
import threading
import time


BACKUP_KEEP = 7
BACKUP_RETRY_SECONDS = 60


def backup_due(now, last_date, retry_after):
    return now.date() != last_date and time.monotonic() >= retry_after


class BackupWorker:
    """由采样线程调度。最多一个任务，空闲时无常驻线程，也不排队。"""

    def __init__(self, job):
        self._job = job
        self._stop = threading.Event()
        self._thread = None
        self._last_date = None
        self._retry_after = 0.0

    def schedule(self, now):
        if self._stop.is_set() or (self._thread and self._thread.is_alive()):
            return
        # 仅在上一任务退出后读取其结果，不持锁等待备份。
        if not backup_due(now, self._last_date, self._retry_after):
            return
        thread = threading.Thread(target=self._run, args=(now,), name="chrono-backup", daemon=True)
        try:
            thread.start()
            self._thread = thread
        except RuntimeError:
            self._retry_after = time.monotonic() + BACKUP_RETRY_SECONDS
            logging.exception("无法启动自动备份，稍后重试")

    def _run(self, now):
        try:
            self._last_date, self._retry_after = self._job(
                now, self._last_date, self._retry_after, self._stop)
        except Exception:
            self._retry_after = time.monotonic() + BACKUP_RETRY_SECONDS
            logging.exception("自动备份异常，稍后重试")

    def close(self):
        self._stop.set()
        if self._thread:
            self._thread.join()


def _valid_snapshot(path, stop):
    if not path.exists():
        return False
    try:
        with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)) as conn:
            if stop is not None:
                conn.set_progress_handler(stop.is_set, 10000)
            schema = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_log'"
            ).fetchone()
            return bool(schema and conn.execute("PRAGMA quick_check(1)").fetchone() == ("ok",))
    except sqlite3.DatabaseError as exc:
        if getattr(exc, "sqlite_errorcode", 0) & 0xff not in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
            raise
        return False


def backup_database(db_path, backup_dir, keep=BACKUP_KEEP, stamp=None, stop=None):
    """先校验再原子发布，当天已有完整快照时只检查保留数量。"""
    def check_stop():
        if stop is not None and stop.is_set():
            raise InterruptedError("备份已取消")

    def progress(status, remaining, total):
        check_stop()
        # sqlite3.backup 默认会一直重试锁冲突，改由每日任务按退避时间重试。
        if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise sqlite3.OperationalError("数据库正在使用")

    check_stop()
    backup_dir = Path(backup_dir)
    backup_dir.mkdir(parents=True, exist_ok=True)
    # 只清理超过一天且文件名符合本模块格式的中断快照。
    cutoff = time.time() - 86400
    for path in backup_dir.glob(".chrono-*.tmp"):
        if not re.fullmatch(r"\.chrono-[a-z0-9_]{8}\.tmp", path.name):
            continue
        try:
            if not path.is_symlink() and path.is_file() and path.stat().st_mtime < cutoff:
                path.unlink()
        except OSError:
            logging.warning("无法清理过期备份临时文件 %s", path.name)
    stamp = stamp or datetime.now().strftime("%Y%m%d")
    dst_path = backup_dir / f"chrono-{stamp}.db"
    created = None
    if not _valid_snapshot(dst_path, stop):
        with tempfile.NamedTemporaryFile(dir=backup_dir, prefix=".chrono-", suffix=".tmp", delete=False) as f:
            temp_path = Path(f.name)
        try:
            source_uri = Path(db_path).absolute().as_uri() + "?mode=ro"
            with closing(sqlite3.connect(source_uri, uri=True, timeout=1)) as src:
                # 固定 WAL 读快照，避免采样写入导致分页复制不断从头开始。
                src.execute("BEGIN")
                src.execute("SELECT 1 FROM usage_log LIMIT 1").fetchone()
                with closing(sqlite3.connect(temp_path)) as dst:
                    src.backup(dst, pages=256, progress=progress)
                    dst.execute("PRAGMA journal_mode=DELETE").fetchone()
            if not _valid_snapshot(temp_path, stop):
                raise sqlite3.DatabaseError("新快照未通过完整性检查")
            check_stop()
            temp_path.replace(dst_path)
            created = str(dst_path)
        finally:
            temp_path.unlink(missing_ok=True)
    for old in sorted(backup_dir.glob("chrono-*.db"))[:-keep]:
        check_stop()
        old.unlink()
        logging.info("删除旧备份 %s", old.name)
    return created
