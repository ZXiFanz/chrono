"""仅使用模拟输入与内存库验证连续空闲计时。"""
from datetime import datetime, timedelta
import sqlite3
import unittest
from unittest import mock

import tracker
from test_tracker import make_conn


class TestForegroundFailure(unittest.TestCase):
    def test_failed_foreground_lookup_is_not_idle(self):
        with mock.patch.object(tracker.win32gui, "GetForegroundWindow", side_effect=OSError("failed")):
            with self.assertRaises(OSError):
                tracker.get_foreground_info()


class TestIdleAccounting(unittest.TestCase):
    start = datetime(2026, 12, 16, 23, 59)

    def setUp(self):
        self.db = make_conn()
        self.addCleanup(self.db.close)
        self.watch = mock.Mock(snapshot=lambda: (False, 0))
        self.restart()
        self.enterContext(mock.patch.multiple(
            tracker, POLL_INTERVAL=30, EXCLUDED_PROCESSES={"hidden"},
            get_idle_seconds=lambda: self.idle, get_foreground_info=lambda: (self.name, None)))

    def restart(self):
        self.state = tracker.make_tracker_state(self.db, detached=True)
        self.previous = None

    def tick(self, t, idle, name="a"):
        self.idle, self.name = idle, name
        now = self.start + timedelta(seconds=t)
        result = tracker.sample_activity(self.db, self.state, now, self.previous, self.watch, 0)
        self.previous = now
        return result

    def rows(self):
        return self.db.execute(
            "SELECT process_name, duration_s FROM usage_log ORDER BY id").fetchall()

    def test_failed_finalize_reports_a_database_error(self):
        self.tick(0, 0)
        self.tick(30, 0)
        self.db.execute("PRAGMA query_only=ON")
        with self.assertRaises(sqlite3.OperationalError):
            self.tick(60, 0, "hidden")
        self.assertEqual(self.rows(), [("a", 30)])

    def test_299_kept_until_300_then_resume_without_gap(self):
        with mock.patch.object(tracker, "POLL_INTERVAL", 1):
            for t in range(305):
                self.tick(t, max(0, t - 5))
            self.assertEqual(self.rows(), [("a", 304)])
            self.assertFalse(self.tick(305, 300))
            self.assertEqual(self.rows(), [("a", 5)])
            writes = self.db.total_changes
            self.tick(1805, 1800)
            self.assertEqual(self.db.total_changes, writes)
            self.tick(1806, 0)
            self.tick(1807, 0)
            self.assertEqual(self.rows(), [("a", 5), ("a", 1)])

    def test_switches_across_midnight_and_partial_final_interval(self):
        self.tick(0, 0)
        self.tick(30, 0, "b")
        for t in range(60, 361, 30):
            self.tick(t, t - 44, "c" if t < 120 else "d")
        self.assertEqual(self.rows(), [("a", 30), ("b", 14), ("c", 0), ("d", 0)])
        self.assertEqual(self.db.execute(
            "SELECT ended_at FROM usage_log WHERE process_name='b'").fetchone()[0],
            "2026-12-16T23:59:44")
        self.assertFalse(self.db.execute(
            "SELECT 1 FROM usage_log WHERE julianday(ended_at)<julianday(started_at)"
            " OR duration_s!=unixepoch(ended_at)-unixepoch(started_at)").fetchone())

    def test_input_before_threshold_preserves_previous_activity(self):
        self.tick(0, 0)
        for t in range(30, 300, 30):
            self.tick(t, t)
        self.tick(300, 1)
        for t in range(330, 601, 30):
            self.tick(t, t - 299)
        self.assertEqual(self.rows(), [("a", 299)])

    def test_threshold_check_and_late_wake(self):
        self.tick(0, 298)
        self.tick(1, 299)
        self.assertLessEqual(self.state.poll_delay, 1)
        self.tick(31, 1, "b")
        self.tick(61, 0, "b")
        self.assertEqual(self.rows(), [("a", 0), ("b", 30)])

    def test_long_interval_checks_before_deadline(self):
        with mock.patch.object(tracker, "POLL_INTERVAL", 300):
            self.tick(0, 0)
            self.assertLess(self.state.poll_delay, 300)
            self.tick(299, 299)
            self.assertEqual(self.state.poll_delay, 1)
            self.tick(300, 300)
            self.assertEqual(self.rows(), [("a", 0)])

    def test_detach_restart_pause_and_rollback_preserve_prior_rows(self):
        self.tick(0, 0)
        self.tick(30, 30)
        self.restart()
        self.tick(60, 60)
        self.tick(90, 90)
        self.tick(120, 120, "hidden")
        self.tick(150, 150)
        self.tick(180, 180)
        self.tick(170, 170)
        self.tick(200, 200)
        self.tick(230, 230)
        self.tick(260, 260)
        self.tick(300, 300)
        self.assertEqual(self.rows(), [("a", 30), ("a", 30), ("a", 30), ("a", 0)])

    def test_old_input_tick_never_retracts_confirmed_activity(self):
        self.tick(0, 0)
        self.tick(30, 5)
        self.tick(60, 250)
        self.tick(90, 4294967)
        self.assertEqual(self.rows(), [("a", 25)])

    def test_foreign_write_does_not_get_trimmed(self):
        self.tick(0, 260)
        self.tick(30, 290)
        with self.db:
            self.db.execute("UPDATE usage_log SET process_name='other'")
        self.tick(40, 300)
        self.assertEqual(self.rows(), [("other", 30)])

    def test_trim_is_atomic_when_write_fails(self):
        self.tick(0, 240)
        self.tick(30, 270, "b")
        self.tick(50, 290)
        self.db.execute("CREATE TRIGGER reject BEFORE UPDATE ON usage_log WHEN OLD.id=2 "
                        "BEGIN SELECT RAISE(ABORT,'busy'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.tick(60, 300)
        self.assertEqual(self.rows(), [("a", 30), ("b", 20)])
