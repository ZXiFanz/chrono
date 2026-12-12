"""Manage marked Chrono PyInstaller extraction directories."""

import json
import logging
import os
from pathlib import Path
import shutil
import tempfile
import time

import psutil


MEI_MARKER = "_chrono_mei"
MEI_MAX_AGE_HOURS = 12


def mark_own_mei(directory):
    try:
        owner = psutil.Process()
        (Path(directory) / MEI_MARKER).write_text(
            json.dumps({"pid": owner.pid, "created_at": owner.create_time()}),
            encoding="utf-8",
        )
    except (OSError, psutil.Error) as exc:
        logging.debug("无法标记 Chrono 解包目录: %s", exc)


def cleanup_stale_mei(temp_dir=None, current_dir=None, max_age_hours=MEI_MAX_AGE_HOURS):
    """Remove only stale Chrono directories whose recorded owner has exited."""
    base = Path(temp_dir or tempfile.gettempdir())
    cutoff = time.time() - max_age_hours * 3600
    current = os.path.normcase(os.path.abspath(current_dir)) if current_dir else None
    removed = 0
    try:
        candidates = list(base.glob("_MEI*"))
    except OSError:
        return 0
    for path in candidates:
        try:
            if (
                os.path.normcase(os.path.abspath(path)) == current
                or path.is_symlink()
                or path.is_junction()
                or not path.is_dir()
            ):
                continue
            marker = path / MEI_MARKER
            if marker.is_symlink() or not marker.is_file() or marker.stat().st_mtime > cutoff:
                continue
            data = json.loads(marker.read_text(encoding="utf-8"))
            pid, created_at = data["pid"], data["created_at"]
            if (
                type(pid) is not int or pid < 1
                or type(created_at) not in (int, float)
                or not 0 < created_at <= cutoff
            ):
                continue
            try:
                if psutil.Process(pid).create_time() == created_at:
                    continue
            except psutil.NoSuchProcess:
                pass
            shutil.rmtree(path)
            removed += 1
        except (OSError, psutil.Error, ValueError, KeyError, TypeError):
            # 旧的空标记、未知归属、进程无法检查时均保留。
            continue
    return removed
