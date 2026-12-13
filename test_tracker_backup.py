"""后台快照与采样并发回归。所有 SQLite 文件都在临时目录中。"""

from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
import os
import sqlite3
import tempfile
import threading
import unittest
from unittest import mock

import tracker
import tracker_backup


class TestBackupWorker(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "chrono.db"
        self.backups = self.db.parent / "备份"
        self.enterContext(mock.patch.multiple(
            tracker, DB_PATH=str(self.db), BACKUP_DIR=self.backups, POLL_INTERVAL=1))
        self.conn = tracker.init_db()
        self.addCleanup(self.conn.close)
        self.now = datetime(2026, 12, 13, 10)
        self.worker = tracker.BackupWorker(tracker.maybe_backup)
        self.addCleanup(self.worker.close)

    def test_remove_only_stale_snapshot_temps(self):
        self.backups.mkdir(exist_ok=True)
        stale, recent, other = [self.backups / name for name in
                                (".chrono-ax_32k9g.tmp", ".chrono-abcd1234.tmp", ".chrono-manual.tmp")]
        for path in (stale, recent, other):
            path.touch()
        for path in (stale, other):
            os.utime(path, (1000000000, 1000000000))
        tracker_backup.backup_database(self.db, self.backups)
        self.assertFalse(stale.exists())
        self.assertTrue(recent.exists())
        self.assertTrue(other.exists())

    def finish(self):
        self.worker._thread.join(5)
        self.assertFalse(self.worker._thread.is_alive())

    def test_slow_validation_allows_five_seconds_of_sampling_and_one_job_only(self):
        checking = threading.Event()
        resume = threading.Event()
        validate = tracker_backup._valid_snapshot

        def slow_validation(path, stop):
            if path.suffix == ".tmp":
                checking.set()
                if not resume.wait(5):
                    raise TimeoutError("采样没有继续")
            return validate(path, stop)

        watch = mock.Mock(snapshot=lambda: (False, 0))
        state = tracker.make_tracker_state(self.conn, detached=True)
        with mock.patch.object(tracker_backup, "_valid_snapshot", slow_validation), \
                mock.patch.object(tracker, "backup_database", wraps=tracker.backup_database) as backup, \
                mock.patch.object(tracker, "get_idle_seconds", return_value=0), \
                mock.patch.object(tracker, "get_foreground_info", return_value=("reader.exe", None)):
            previous = None
            try:
                for i in range(6):
                    now = self.now + timedelta(seconds=i)
                    self.assertTrue(tracker.sample_activity(self.conn, state, now, previous, watch, 0))
                    previous = now
                    self.worker.schedule(now)
                    if i == 0:
                        self.assertTrue(checking.wait(3))
                self.assertTrue(self.worker._thread.is_alive())
                self.assertEqual(backup.call_count, 1)
                self.assertEqual(self.conn.execute("SELECT SUM(duration_s) FROM usage_log").fetchone(), (5,))
            finally:
                resume.set()
                self.finish()
            self.worker.schedule(now)
            self.finish()
            self.assertEqual(backup.call_count, 1)
            self.worker.schedule(now + timedelta(days=1))
            self.finish()
            self.assertEqual(backup.call_count, 2)
        for stamp, seconds in (("20261213", 0), ("20261214", 5)):
            snapshot = self.backups / f"chrono-{stamp}.db"
            self.assertTrue(snapshot.exists())
            with closing(sqlite3.connect(snapshot)) as db:
                self.assertEqual(db.execute("PRAGMA quick_check").fetchone(), ("ok",))
                self.assertEqual(db.execute("SELECT SUM(duration_s) FROM usage_log").fetchone(), (seconds,))

    def test_close_cancels_pending_publication_and_never_requeues(self):
        ready = threading.Event()
        def wait_for_close(path, stop):
            if path.suffix == ".tmp":
                ready.set()
                return stop.wait(5)
            return False

        with mock.patch.object(tracker_backup, "_valid_snapshot", wait_for_close):
            self.worker.schedule(self.now)
            self.assertTrue(ready.wait(3))
            self.worker.close()
        self.assertFalse(self.worker._thread.is_alive())
        self.assertEqual(list(self.backups.iterdir()), [])
        self.backups.rmdir()
        self.worker.schedule(self.now + timedelta(days=1))
        self.assertFalse(self.backups.exists())

    def test_failed_validation_keeps_previous_snapshot_then_retries(self):
        self.backups.mkdir()
        old = self.backups / "chrono-20261213.db"
        old.write_bytes(b"incomplete")
        with mock.patch.object(tracker_backup.time, "monotonic", return_value=100) as clock:
            with mock.patch.object(tracker_backup, "_valid_snapshot", return_value=False), \
                    self.assertLogs(level="WARNING"):
                self.worker.schedule(self.now)
                self.finish()
            self.assertEqual(old.read_bytes(), b"incomplete")
            self.assertEqual(list(self.backups.iterdir()), [old])
            clock.return_value = 159
            self.worker.schedule(self.now)
            self.finish()
            self.assertEqual(old.read_bytes(), b"incomplete")
            clock.return_value = 160
            self.worker.schedule(self.now)
            self.finish()
        self.assertTrue(tracker_backup._valid_snapshot(old, None))

    def test_paused_tracker_still_makes_daily_snapshot(self):
        watch = mock.Mock(snapshot=lambda: (False, 0))
        def stop_after_backup(*_):
            self.finish()
            raise KeyboardInterrupt

        with mock.patch.multiple(tracker, setup_logging=mock.Mock(), TrackerHealth=mock.Mock(),
                ensure_single_instance=lambda: True, cleanup_stale_mei=lambda **_: 0,
                init_db=lambda: self.conn, prune_old_rows=mock.Mock(), run_game_scan=lambda: None,
                SessionWatch=lambda: mock.Mock(start=lambda: watch), BackupWorker=lambda _: self.worker,
                reload_config_if_changed=lambda: False, sleep_watch=stop_after_backup,
                get_idle_seconds=lambda: 0, sample_activity=mock.Mock()), \
                mock.patch.dict(tracker.CONFIG, recording=False, poll_interval=1):
            tracker.main()
            tracker.sample_activity.assert_not_called()
        self.assertEqual(len(list(self.backups.glob("chrono-*.db"))), 1)
        self.assertTrue(self.worker._stop.is_set())
