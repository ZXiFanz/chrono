import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

import tracker


class RetentionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.db = self.root / "chrono.db"
        self.backups = self.root / "_backup_db_auto"
        patch = mock.patch.multiple(tracker, DB_PATH=str(self.db), BACKUP_DIR=self.backups)
        patch.start()
        self.addCleanup(patch.stop)
        self.conn = tracker.init_db()
        self.addCleanup(self.conn.close)
        self.now = datetime(2026, 12, 16, 12)
        self.cutoff = self.now - timedelta(days=tracker.RETENTION_DAYS)

    def seed(self, name, start, duration=60, legacy=False):
        end = start if legacy else start + timedelta(seconds=duration)
        with self.conn:
            self.conn.execute(
                "INSERT INTO usage_log (process_name, started_at, ended_at, duration_s) VALUES (?,?,?,?)",
                (name, start.isoformat(), end.isoformat(), duration))

    def rows(self):
        return self.conn.execute(
            "SELECT process_name, started_at, ended_at, duration_s FROM usage_log ORDER BY id").fetchall()

    def prune(self, now=None):
        with mock.patch.object(tracker, 'datetime', wraps=datetime) as clock:
            clock.now.return_value = now or self.now
            tracker.prune_old_rows(self.conn)

    def test_clock_731_days_ahead_never_empties_history(self):
        self.seed("today", self.now - timedelta(hours=1))
        original = self.rows()
        self.prune(self.now + timedelta(days=731))
        self.assertEqual(self.rows(), original)
        self.assertFalse(self.backups.exists())

    def test_stale_or_future_clock_does_not_prune(self):
        self.seed("old", self.cutoff - timedelta(days=1))
        self.seed("recent", self.now - timedelta(hours=2))
        original = self.rows()
        self.prune(self.now + timedelta(days=364))
        self.assertEqual(self.rows(), original)
        self.seed("future", self.now + timedelta(hours=1))
        original = self.rows()
        self.prune()
        self.assertEqual(self.rows(), original)

    def test_valid_snapshot_includes_changes_after_daily_backup(self):
        self.seed("today", self.now - timedelta(hours=1))
        daily = Path(tracker.backup_database(self.db, self.backups, stamp="20261216"))
        unchanged = daily.read_bytes()
        self.seed("old", self.cutoff - timedelta(days=1))
        self.seed("spanning", self.cutoff - timedelta(seconds=5))
        self.seed("legacy", self.cutoff - timedelta(seconds=3), legacy=True)
        self.seed("legacy-old", self.cutoff - timedelta(hours=1), legacy=True)
        before = self.rows()
        self.prune()
        self.assertEqual([r[0] for r in self.rows()], ["today", "spanning", "legacy"])
        self.assertEqual(daily.read_bytes(), unchanged)
        snapshots = list(self.backups.glob("chrono-preprune-*.db"))
        self.assertEqual(len(snapshots), 1)
        restored = sqlite3.connect(snapshots[0].as_uri() + "?mode=ro", uri=True)
        try:
            self.assertEqual(restored.execute("PRAGMA integrity_check").fetchone(), ("ok",))
            self.assertEqual(restored.execute(
                "SELECT process_name, started_at, ended_at, duration_s FROM usage_log ORDER BY id"
            ).fetchall(), before)
        finally:
            restored.close()
        self.prune()
        self.assertEqual(list(self.backups.glob("chrono-preprune-*.db")), snapshots)

    def test_failed_backup_keeps_rows_and_allows_next_write(self):
        self.seed("expired", self.cutoff - timedelta(days=2))
        self.seed("today", self.now - timedelta(hours=1))
        before = self.rows()
        self.backups.write_text("occupied", encoding="utf-8")
        with self.assertLogs(level="WARNING"):
            self.prune()
        self.assertEqual(self.rows(), before)
        self.assertFalse(self.conn.in_transaction)
        self.seed("still-writing", self.now)
        self.assertEqual(self.rows()[-1][0], "still-writing")


    def test_unverified_snapshot_cannot_authorize_deletion(self):
        self.seed("old", self.cutoff - timedelta(days=2))
        self.seed("today", self.now - timedelta(hours=2))
        original = self.rows()
        with mock.patch.object(tracker, "backup_before_prune", return_value=None), \
                self.assertLogs(level="WARNING"):
            self.prune()
        self.assertEqual(self.rows(), original)
        self.assertFalse(self.conn.in_transaction)

    def test_delete_failure_rolls_back_and_keeps_recovery_point(self):
        self.seed("old-a", self.cutoff - timedelta(days=2))
        self.seed("old-b", self.cutoff - timedelta(days=1))
        self.seed("today", self.now - timedelta(hours=1))
        original = self.rows()
        self.conn.execute(
            "CREATE TRIGGER stop_cleanup BEFORE DELETE ON usage_log "
            "WHEN OLD.process_name='old-b' BEGIN SELECT RAISE(FAIL,'interrupted'); END"
        )
        with self.assertLogs(level="WARNING"):
            self.prune()
        self.assertEqual(self.rows(), original)
        self.assertFalse(self.conn.in_transaction)
        self.assertEqual(len(list(self.backups.glob("chrono-preprune-*.db"))), 1)
