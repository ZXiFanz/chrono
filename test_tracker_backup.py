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

    def test_daily_rotation_preserves_unowned_entries_and_current_after_clock_rollback(self):
        self.backups.mkdir()
        names = ("chrono-report.db", "chrono-20260229.db", "chrono-20260431.db",
                 "chrono-20261301.db", "chrono-00000101.db", "chrono-20000101.DB",
                 "chrono-20260101.db-wal", "chrono-preprune-20261201-020304-000005.db")
        for name in names:
            (self.backups / name).write_bytes(b"keep")
        folder = self.backups / "chrono-20250101.db"
        folder.mkdir()
        linked = self.backups / "chrono-20240101.db"
        os.link(self.backups / names[0], linked)
        for stamp in ("20261220", "20261221", "20261212"):
            current = tracker_backup.backup_database(self.db, self.backups, keep=2, stamp=stamp)
        self.assertTrue(Path(current).is_file())
        self.assertTrue((self.backups / "chrono-20261221.db").exists())
        self.assertFalse((self.backups / "chrono-20261220.db").exists())
        self.assertTrue(folder.is_dir())
        self.assertTrue(linked.samefile(self.backups / names[0]))
        for name in names:
            self.assertEqual((self.backups / name).read_bytes(), b"keep")
        with self.assertRaises(ValueError):
            tracker_backup.backup_database(self.db, self.backups, stamp="20260229")

    def test_daily_rejects_linked_destination_and_protects_stale_linked_temps(self):
        self.backups.mkdir()
        other = self.backups / "personal.db"
        other.write_bytes(b"keep")
        target = self.backups / "chrono-20261213.db"
        stale = self.backups / ".chrono-ax_32k9g.tmp"
        os.link(other, target)
        os.link(other, stale)
        os.utime(stale, (1000000000, 1000000000))
        with self.assertRaises(OSError):
            tracker_backup.backup_database(self.db, self.backups, stamp="20261213")
        self.assertTrue(stale.samefile(other))
        self.assertTrue(target.samefile(other))
        self.assertEqual(other.read_bytes(), b"keep")

    def test_no_write_through_linked_backup_directory(self):
        outside = self.db.parent / "outside"
        outside.mkdir()
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(outside), str(self.backups))
        else:
            self.backups.symlink_to(outside, target_is_directory=True)
        try:
            with self.assertRaises(OSError):
                tracker_backup.backup_database(self.db, self.backups)
            with self.assertRaises(OSError):
                tracker_backup.backup_before_prune(self.db, self.backups / "nested")
            self.assertEqual(list(outside.iterdir()), [])
        finally:
            if os.name == "nt":
                self.backups.rmdir()
            else:
                self.backups.unlink()

    def test_fresh_preprune_snapshot_under_writer_lock_and_independent_rotation(self):
        daily = Path(tracker_backup.backup_database(self.db, self.backups, stamp="20261213"))
        manual = self.backups / "chrono-preprune-20261213-250000-000000.db"
        manual.write_bytes(b"keep")
        snapshots = []
        with mock.patch.object(tracker_backup, "datetime", wraps=datetime) as clock:
            for index, point in enumerate((self.now, self.now + timedelta(seconds=1),
                                           self.now - timedelta(days=1)), start=1):
                clock.now.return_value = point
                self.conn.execute("INSERT INTO usage_log(process_name,started_at,ended_at,duration_s) "
                                  "VALUES('reader.exe', '2020-01-01T10:00:00', '2020-01-01T10:00:01', 1)")
                self.conn.commit()
                self.conn.execute("BEGIN IMMEDIATE")
                try:
                    path = Path(tracker_backup.backup_before_prune(self.db, self.backups))
                finally:
                    self.conn.rollback()
                with closing(sqlite3.connect(path)) as snapshot:
                    self.assertEqual(snapshot.execute("PRAGMA quick_check").fetchone(), ("ok",))
                    self.assertEqual(snapshot.execute("SELECT COUNT(*) FROM usage_log").fetchone(), (index,))
                snapshots.append(path)
            with self.assertRaises(FileExistsError):
                tracker_backup.backup_before_prune(self.db, self.backups)
        tracker_backup.backup_database(self.db, self.backups, keep=1, stamp="20261213")
        self.assertEqual([p.exists() for p in snapshots], [False, True, True])
        self.assertEqual(manual.read_bytes(), b"keep")
        with closing(sqlite3.connect(daily)) as snapshot:
            self.assertEqual(snapshot.execute("SELECT COUNT(*) FROM usage_log").fetchone(), (0,))

    def test_preprune_failure_never_rotates_good_snapshots(self):
        self.backups.mkdir()
        for date in ("20261210", "20261211"):
            (self.backups / f"chrono-preprune-{date}-100000-000001.db").write_bytes(b"keep")
        existing = set(self.backups.iterdir())
        with mock.patch.object(tracker_backup.tempfile, "NamedTemporaryFile",
                               side_effect=OSError(28, "disk full")), self.assertRaises(OSError):
            tracker_backup.backup_before_prune(self.db, self.backups)
        with mock.patch.object(tracker_backup, "_valid_snapshot", return_value=False), \
                self.assertRaises(sqlite3.DatabaseError):
            tracker_backup.backup_before_prune(self.db, self.backups)
        self.assertEqual(set(self.backups.iterdir()), existing)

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
