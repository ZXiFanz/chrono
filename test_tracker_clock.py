"""采集时钟跳变回归。仅操作合成时间与内存数据库。"""

from datetime import datetime, timedelta
import unittest
from unittest import mock

import tracker
from test_tracker import make_conn


class TestTrackerClock(unittest.TestCase):
    start = datetime(2026, 12, 16, 10)

    def setUp(self):
        self.db = make_conn()
        self.addCleanup(self.db.close)
        self.state = tracker.make_tracker_state(self.db, detached=True)
        self.previous = None
        self.watch = mock.Mock(snapshot=lambda: (False, 0))
        self.enterContext(mock.patch.multiple(
            tracker, POLL_INTERVAL=1, EXCLUDED_PROCESSES=set(),
            get_idle_seconds=lambda: 0, get_foreground_info=lambda: ("app", None)))

    def sample(self, seconds):
        now = self.start + timedelta(seconds=seconds)
        result = tracker.sample_activity(self.db, self.state, now, self.previous, self.watch, 0)
        self.previous = now
        return result

    def seed(self, start, end, duration):
        with self.db:
            self.db.execute(
                "INSERT INTO usage_log VALUES(NULL, 'old', NULL, ?, ?, ?)",
                ((self.start + timedelta(seconds=start)).isoformat(),
                 (self.start + timedelta(seconds=end)).isoformat(), duration))

    def rows(self):
        return self.db.execute(
            "SELECT process_name,started_at,ended_at,duration_s FROM usage_log ORDER BY id"
        ).fetchall()

    def test_forward_one_sample_then_correct_and_restart(self):
        for second in (0, 1, 2, 43202, 3, 4):
            self.assertTrue(self.sample(second))
        self.assertEqual([row[3] for row in self.rows() if row[3]], [2, 1])
        self.state = tracker.make_tracker_state(self.db, detached=True)
        self.previous = None
        self.assertTrue(self.sample(5))
        self.assertTrue(self.sample(6))
        self.assertEqual([row[3] for row in self.rows() if row[3]], [2, 1, 1])

    def test_existing_future_zero_does_not_steal_time_or_stop_finalization(self):
        self.seed(2, 2, 0)
        before = self.rows()
        self.state = tracker.make_tracker_state(self.db, detached=True)
        for second in (0, 0, 1, 2, 3):
            self.assertTrue(self.sample(second))
        end = self.start + timedelta(seconds=4)
        tracker.finalize_current_row(self.db, end.isoformat(), end, state=self.state)
        self.assertEqual(self.rows(), before + [("app", self.start.isoformat(), end.isoformat(), 4)])

    def test_legacy_positive_span_survives_future_zero(self):
        self.seed(0, 0, 3)
        self.seed(100, 100, 0)
        before = self.rows()
        self.state = tracker.make_tracker_state(self.db, detached=True)
        self.assertFalse(self.sample(1))
        self.assertFalse(self.sample(2))
        self.assertEqual(self.rows(), before)
        self.assertTrue(self.sample(4))
        self.assertTrue(self.sample(5))
        self.assertEqual(self.rows(), before + [("app", "2026-12-16T10:00:04", "2026-12-16T10:00:05", 1)])

    def test_positive_interval_blocks_and_health_recovers(self):
        self.seed(0, 3, 3)
        self.seed(100, 100, 0)
        before = self.rows()
        clock = mock.Mock(wraps=datetime)
        clock.now.side_effect = [self.start + timedelta(seconds=n) for n in (1, 2, 3, 4, 5)]
        health = mock.Mock()
        db = mock.MagicMock(wraps=self.db)
        db.__enter__ = lambda _: self.db.__enter__()
        db.__exit__ = lambda _, *args: self.db.__exit__(*args)
        db.close = mock.Mock()
        with mock.patch.multiple(
                tracker, datetime=clock, setup_logging=mock.Mock(), TrackerHealth=lambda _: health,
                ensure_single_instance=lambda: True, cleanup_stale_mei=lambda **_: 0,
                init_db=lambda: db, prune_old_rows=mock.Mock(), run_game_scan=lambda: None,
                SessionWatch=lambda: mock.Mock(start=lambda: self.watch), BackupWorker=mock.Mock(),
                reload_config_if_changed=lambda: False,
                sleep_watch=mock.Mock(side_effect=[None, None, None, None, KeyboardInterrupt])), \
                mock.patch.dict(tracker.CONFIG, recording=True, hidden=[], poll_interval=1):
            tracker.main()
        self.assertEqual([call.args[0] for call in health.publish.call_args_list],
                         [tracker.STARTING] + [tracker.SAMPLE_ERROR] * 3 + [tracker.HEALTHY] * 2)
        self.assertEqual(self.rows(), before + [("app", "2026-12-16T10:00:04", "2026-12-16T10:00:05", 1)])


if __name__ == "__main__":
    unittest.main()
