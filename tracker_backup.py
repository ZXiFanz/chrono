"""采集器每日快照。所有文件检查和 SQLite 读写均在工作线程内完成。"""

from contextlib import closing
from datetime import datetime
import logging
import os
import re
import stat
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


def _is_link(info):
    return (stat.S_ISLNK(info.st_mode) or
            bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT))


def _regular_file(info):
    return stat.S_ISREG(info.st_mode) and not _is_link(info) and info.st_nlink == 1


def _prepare_directory(directory):
    # 在创建子目录前先检查已有的父目录，不能通过目录联接写到别处。
    for parent in reversed((directory, *directory.parents)):
        try:
            info = parent.lstat()
        except FileNotFoundError:
            parent.mkdir()
            info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or _is_link(info):
            raise OSError(f"备份目录不是普通目录：{parent}")


def _snapshot_name(name, before_prune):
    if before_prune:
        match = re.fullmatch(r"chrono-preprune-([0-9]{8}-[0-9]{6}-[0-9]{6})\.db", name)
        fmt = "%Y%m%d-%H%M%S-%f"
    else:
        match = re.fullmatch(r"chrono-([0-9]{8})\.db", name)
        fmt = "%Y%m%d"
    if not match:
        return False
    try:
        datetime.strptime(match[1], fmt)
    except ValueError:
        return False
    return True


def _has_sidecars(path):
    # 快照应是独立的 DELETE 模式数据库。保留带日志的库及其恢复文件。
    for suffix in ("-wal", "-shm", "-journal"):
        try:
            path.with_name(path.name + suffix).lstat()
        except FileNotFoundError:
            continue
        return True
    return False


def _rotate(current, keep, before_prune, stop):
    # 当前快照始终占一个名额，时钟回拨时也不能把刚完成的快照删掉。
    others = []
    for path in current.parent.iterdir():
        if (path != current and _snapshot_name(path.name, before_prune)
                and _regular_file(path.lstat()) and not _has_sidecars(path)):
            others.append(path)
    for old in sorted(others, reverse=True)[keep - 1:]:
        if stop is not None and stop.is_set():
            raise InterruptedError("备份已取消")
        if _regular_file(old.lstat()) and not _has_sidecars(old):
            old.unlink()
            logging.info("删除旧备份 %s", old.name)


def backup_database(db_path, backup_dir, keep=BACKUP_KEEP, stamp=None, stop=None):
    """当天已有完整快照时只检查保留数量。"""
    if stamp is None:
        stamp = datetime.now().strftime("%Y%m%d")
    name = f"chrono-{stamp}.db"
    if not _snapshot_name(name, False) or keep < 1:
        raise ValueError("快照日期或保留数量无效")
    return _backup(db_path, Path(backup_dir) / name, keep, stop, before_prune=False)


def backup_before_prune(db_path, backup_dir):
    """清理前必须重新复制并校验，独立保留两份，失败时由调用方跳过清理。"""
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    path = Path(backup_dir) / f"chrono-preprune-{stamp}.db"
    return _backup(db_path, path, 2, None, before_prune=True)


def _backup(db_path, dst_path, keep, stop, before_prune):
    def check_stop():
        if stop is not None and stop.is_set():
            raise InterruptedError("备份已取消")

    def progress(status, remaining, total):
        check_stop()
        # sqlite3.backup 默认会一直重试锁冲突，改由每日任务按退避时间重试。
        if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise sqlite3.OperationalError("数据库正在使用")

    check_stop()
    backup_dir = dst_path.parent
    _prepare_directory(backup_dir)
    # 只清理超过一天且文件名符合本模块格式的中断快照。
    cutoff = time.time() - 86400
    for path in backup_dir.iterdir():
        if path == dst_path:
            if path.name != dst_path.name or not _regular_file(path.lstat()):
                raise OSError("备份目标不是 Chrono 的普通快照文件")
            if before_prune:
                raise FileExistsError("清理前快照已存在，拒绝覆盖")
        if not re.fullmatch(r"\.chrono-[a-z0-9_]{8}\.tmp", path.name):
            continue
        try:
            info = path.lstat()
            if _regular_file(info) and info.st_mtime < cutoff:
                path.unlink()
        except OSError:
            logging.warning("无法清理过期备份临时文件 %s", path.name)
    if _has_sidecars(dst_path):
        raise OSError('备份目标存在 SQLite 日志，跳过本次快照')
    created = None
    if before_prune or not _valid_snapshot(dst_path, stop):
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
            if _has_sidecars(dst_path):
                raise OSError('备份目标存在 SQLite 日志，跳过本次快照')
            if not before_prune:
                temp_path.replace(dst_path)
            elif os.name == "nt":
                # Windows 的 rename 在目标已存在时失败，绝不复用历史清理快照。
                temp_path.rename(dst_path)
            else:
                os.link(temp_path, dst_path)
            created = str(dst_path)
        finally:
            temp_path.unlink(missing_ok=True)
    _rotate(dst_path, keep, before_prune, stop)
    return created
