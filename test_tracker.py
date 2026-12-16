import sqlite3
import unittest
import os
import tempfile
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

import json
import time

import tracker
from mei_cleanup import MEI_MARKER, cleanup_stale_mei


def setUpModule():
    poll_interval = mock.patch.object(tracker, "POLL_INTERVAL", 30)
    poll_interval.start()
    unittest.addModuleCleanup(poll_interval.stop)


def make_conn():
    conn = sqlite3.connect(":memory:")
    conn.execute("""
        CREATE TABLE usage_log (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            process_name TEXT    NOT NULL,
            window_title TEXT,
            started_at   TEXT    NOT NULL,
            ended_at     TEXT    NOT NULL,
            duration_s   INTEGER NOT NULL
        )
    """)
    return conn


class TestTrackerHealth(unittest.TestCase):
    def test_mapping_isolated_by_database_and_interval(self):
        import mmap
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, "chrono.db")
            health = tracker.TrackerHealth(path)
            self.assertIsNotNone(health.mapping)
            self.addCleanup(health.mapping.close)
            with mmap.mmap(-1, 8, tagname=tracker.owner_mutex_name(path) + "-health-v1",
                           access=mmap.ACCESS_READ) as reader:
                self.assertEqual(reader[0], tracker.STARTING)
                with mock.patch.object(tracker, "POLL_INTERVAL", 300):
                    now = tracker._kernel32.GetTickCount64()
                    health.publish(tracker.HEALTHY)
                    self.assertEqual(reader[0], tracker.HEALTHY)
                    self.assertGreaterEqual(int.from_bytes(reader[:], "little") >> 8, now + 900000)
                health.publish(tracker.DATABASE_ERROR)
                self.assertEqual(reader[0], tracker.DATABASE_ERROR)

    def test_mapping_failure_does_not_stop_sampling(self):
        with mock.patch.object(tracker.mmap, "mmap", side_effect=PermissionError), self.assertLogs(level="ERROR"):
            health = tracker.TrackerHealth("test.db")
            health.publish(tracker.HEALTHY)
            self.assertIsNone(health.mapping)

    def test_failed_init_and_write_recover_after_successful_sample(self):
        conn = make_conn()
        health = mock.Mock()
        watch = mock.Mock(snapshot=lambda: (False, 0))
        ticks = iter([False, True, True, None])

        def tick(*_):
            recording = next(ticks)
            if recording is None:
                raise KeyboardInterrupt
            tracker.CONFIG["recording"] = recording

        with mock.patch.multiple(tracker, setup_logging=mock.Mock(), TrackerHealth=lambda _: health,
                ensure_single_instance=lambda: True, cleanup_stale_mei=lambda **_: 0,
                init_db=mock.Mock(side_effect=[sqlite3.OperationalError(), conn]),
                prune_old_rows=mock.Mock(), run_game_scan=lambda: None,
                SessionWatch=lambda: mock.Mock(start=lambda: watch), maybe_backup=lambda *args: (None, 0),
                reload_config_if_changed=lambda: False, sleep_watch=tick, get_idle_seconds=lambda: 0,
                sample_activity=mock.Mock(side_effect=[sqlite3.OperationalError(), False, True])), \
                mock.patch.dict(tracker.CONFIG, recording=True), mock.patch.object(time, "sleep"), \
                self.assertLogs(level="ERROR"):
            tracker.main()
        error = tracker.DATABASE_ERROR
        self.assertEqual([call.args[0] for call in health.publish.call_args_list],
                         [error, tracker.STARTING, error, error, error, tracker.HEALTHY])


class TestTrackerOwner(unittest.TestCase):
    def test_owner_marker_matches_viewer(self):
        path = r"D:\测试\Chrono\chrono.db"
        marker = tracker.owner_mutex_name(path)
        self.assertEqual(marker, r"Local\ChronoTracker-8b40f9682bf089e3")
        self.assertEqual(marker, tracker.owner_mutex_name(path.lower()))
        self.assertNotEqual(marker, tracker.owner_mutex_name(r"E:\Chrono\chrono.db"))


class TestCheckpoint(unittest.TestCase):
    def test_reader_does_not_block_checkpoint_and_retry_succeeds(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "wal.db")
            with mock.patch.object(tracker, "DB_PATH", path):
                writer = tracker.init_db()
            reader = sqlite3.connect(path)
            try:
                reader.execute("BEGIN")
                reader.execute("SELECT * FROM usage_log").fetchall()
                with writer:
                    writer.execute("INSERT INTO usage_log VALUES (1,'a',NULL,'t','t',0)")
                start = time.monotonic()
                self.assertFalse(tracker.checkpoint_wal(writer))
                self.assertLess(time.monotonic() - start, 1)
                reader.rollback()
                self.assertTrue(tracker.checkpoint_wal(writer))
            finally:
                reader.close()
                writer.close()


class TestRecordUsage(unittest.TestCase):
    def test_same_second_wakeup_preserves_next_interval_unless_interrupted(self):
        for second_ms, paused, expected in [(400, False, 30), (400, True, 0), (50, False, 0)]:
            with self.subTest(second_ms=second_ms, paused=paused):
                conn = make_conn()
                self.addCleanup(conn.close)
                state = tracker.make_tracker_state(conn, detached=True)
                previous = None
                for i, ms in enumerate((100, second_ms, 30400)):
                    if i == 1 and paused:
                        state.detached = True
                    now = datetime(2026, 1, 1) + timedelta(milliseconds=ms)
                    interval = tracker.sample_interval(previous, now, state)
                    tracker.record_usage(conn, "a", None, now.isoformat(timespec="seconds"),
                                         now, interval, state)
                    previous = now
                self.assertEqual(conn.execute("SELECT SUM(duration_s) FROM usage_log").fetchone()[0], expected)

    def test_fractional_switch_and_interruptions(self):
        conn = make_conn()
        self.addCleanup(conn.close)
        state = tracker.make_tracker_state(conn, detached=True)
        start = datetime(2026, 8, 3, 9)
        previous = None
        for ms, name in [(900, "a"), (2050, "b"), (1000, "a"), (3100, "b"),
                         (93101, "a"), (94600, "b")]:
            now = start + timedelta(milliseconds=ms)
            interval = tracker.sample_interval(previous, now, state)
            tracker.record_usage(conn, name, None, now.isoformat(timespec="seconds"), now, interval, state)
            previous = now
        self.assertEqual(conn.execute(
            "SELECT process_name, duration_s FROM usage_log ORDER BY id"
        ).fetchall(), [("a", 0), ("b", 2), ("b", 0), ("a", 0), ("b", 1)])

    def test_four_hours_of_jittered_switches(self):
        conn = make_conn()
        self.addCleanup(conn.close)
        state = tracker.make_tracker_state(conn, detached=True)
        start = datetime(2026, 8, 3, 9)
        previous = None
        for i in range(481):
            now = start + timedelta(seconds=i * 30, milliseconds=900 if i % 2 == 0 else 50)
            interval = tracker.sample_interval(previous, now, state)
            tracker.record_usage(conn, "a" if i % 2 == 0 else "b", None,
                                 now.isoformat(timespec="seconds"), now, interval, state)
            previous = now
        self.assertEqual(conn.execute(
            "SELECT COUNT(*), MIN(duration_s), MAX(duration_s), SUM(duration_s) "
            "FROM usage_log WHERE duration_s > 0"
        ).fetchone(), (480, 30, 30, 14400))

    def test_titles_are_not_read_or_written(self):
        with mock.patch.object(tracker.win32gui, "GetForegroundWindow", return_value=123), \
             mock.patch.object(tracker.win32gui, "IsWindowVisible", return_value=True), \
             mock.patch.object(tracker.win32process, "GetWindowThreadProcessId", return_value=(1, 10)), \
             mock.patch.object(tracker.psutil, "Process") as proc, \
             mock.patch.object(tracker.win32gui, "GetWindowText") as title:
            proc.return_value.name.return_value = "reader.exe"
            self.assertEqual(tracker.get_foreground_info(), ("reader.exe", None))
            title.assert_not_called()
        conn = make_conn()
        self.addCleanup(conn.close)
        now = datetime(2026, 12, 12, 9)
        state = tracker.TrackerState()
        tracker.record_usage(conn, "reader.exe", "PRIVATE", now.isoformat(), now, state=state)
        self.assertIsNone(state.last_row[2])
        self.assertIsNone(conn.execute("SELECT window_title FROM usage_log").fetchone()[0])
        with conn:
            conn.execute("UPDATE usage_log SET window_title='legacy'")
        now += timedelta(seconds=1)
        tracker.record_usage(conn, "reader.exe", "NEW", now.isoformat(), now, state=state)
        self.assertEqual(conn.execute("SELECT window_title FROM usage_log").fetchall(), [("legacy",)])

    def test_same_process_title_change_merges(self):
        conn = make_conn()
        tracker.record_usage(conn, "chrome.exe", "tab A",
                             "2026-08-03T10:00:00", datetime(2026, 8, 3, 10, 0, 0))
        tracker.record_usage(conn, "chrome.exe", "tab B",
                             "2026-08-03T10:00:30", datetime(2026, 8, 3, 10, 0, 30))
        row = conn.execute(
            "SELECT COUNT(*), window_title, duration_s FROM usage_log").fetchone()
        self.assertEqual(row[0], 1)
        self.assertIsNone(row[1])
        # 新行起点回拨一个轮询间隔，所以两轮采样跨 09:59:30–10:00:30 = 60s
        self.assertEqual(row[2], 60)
        conn.close()

    def test_different_process_creates_new_row(self):
        conn = make_conn()
        tracker.record_usage(conn, "chrome.exe", "tab",
                             "2026-08-03T10:00:00", datetime(2026, 8, 3, 10, 0, 0))
        tracker.record_usage(conn, "Code.exe", "file",
                             "2026-08-03T10:00:30", datetime(2026, 8, 3, 10, 0, 30))
        count = conn.execute("SELECT COUNT(*) FROM usage_log").fetchone()[0]
        self.assertEqual(count, 2)
        conn.close()

    def test_short_gap_updates_same_row(self):
        conn = make_conn()
        tracker.record_usage(conn, "chrome.exe", "tab",
                             "2026-08-03T10:00:00", datetime(2026, 8, 3, 10, 0, 0))
        tracker.record_usage(conn, "chrome.exe", "tab",
                             "2026-08-03T10:03:00", datetime(2026, 8, 3, 10, 3, 0))
        row = conn.execute("SELECT COUNT(*), duration_s FROM usage_log").fetchone()
        self.assertEqual(row[0], 1)
        # 09:59:30 → 10:03:00 = 210s（起点回拨后，行跨度与时长一致）
        self.assertEqual(row[1], 210)
        conn.close()

    def test_long_gap_splits_row(self):
        conn = make_conn()
        tracker.record_usage(conn, "chrome.exe", "tab",
                             "2026-08-03T10:00:00", datetime(2026, 8, 3, 10, 0, 0))
        tracker.record_usage(conn, "chrome.exe", "tab",
                             "2026-08-03T10:06:00", datetime(2026, 8, 3, 10, 6, 0))
        rows = conn.execute(
            "SELECT duration_s FROM usage_log ORDER BY id").fetchall()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0][0], 30)
        self.assertEqual(rows[1][0], 30)
        conn.close()

    def test_short_app_visit_is_preserved(self):
        conn = make_conn()
        state = tracker.TrackerState()
        for name, clock in (
            ("code.exe", "10:00:00"),
            ("reader.exe", "10:00:30"),
            ("reader.exe", "10:01:00"),
            ("reader.exe", "10:01:30"),
            ("code.exe", "10:02:00"),
        ):
            sample = "2026-08-03T" + clock
            tracker.record_usage(conn, name, None, sample, datetime.fromisoformat(sample), state=state)
        self.assertEqual(
            conn.execute("SELECT process_name, duration_s FROM usage_log ORDER BY id").fetchall(),
            [("code.exe", 30), ("reader.exe", 90), ("code.exe", 30)],
        )
        conn.close()

    def test_resume_does_not_backfill_an_interruption(self):
        for first_after_break in ("code.exe", "reader.exe"):
            with self.subTest(first_after_break=first_after_break):
                conn = make_conn()
                state = tracker.TrackerState()

                def sample(name, clock):
                    value = "2026-08-03T" + clock
                    tracker.record_usage(conn, name, None, value, datetime.fromisoformat(value), state=state)

                sample("code.exe", "10:00:00")
                sample("reader.exe", "10:00:30")
                state.detached = True
                sample(first_after_break, "10:02:00")
                sample(first_after_break, "10:02:30")
                self.assertEqual(conn.execute(
                    "SELECT process_name, started_at, duration_s FROM usage_log ORDER BY id"
                ).fetchall(), [
                    ("code.exe", "2026-08-03T09:59:30", 30),
                    ("reader.exe", "2026-08-03T10:00:00", 30),
                    (first_after_break, "2026-08-03T10:02:00", 30),
                ])
                conn.close()

    def test_backwards_clock_does_not_write_until_recorded_time_is_passed(self):
        conn = make_conn()
        state = tracker.TrackerState()
        for name, clock in (("explorer.exe", "10:00:00"), ("reader.exe", "09:59:31"),
                            ("reader.exe", "09:59:59"), ("reader.exe", "10:00:01"),
                            ("reader.exe", "10:00:31")):
            ts = f"2026-08-03T{clock}"
            tracker.record_usage(conn, name, None, ts, datetime.fromisoformat(ts), state=state)
        self.assertEqual(conn.execute(
            "SELECT process_name, started_at, ended_at, duration_s FROM usage_log ORDER BY id"
        ).fetchall(), [
            ("explorer.exe", "2026-08-03T09:59:30", "2026-08-03T10:00:00", 30),
            ("reader.exe", "2026-08-03T10:00:01", "2026-08-03T10:00:31", 30),
        ])
        conn.close()

    def test_restart_respects_latest_time_and_legacy_span(self):
        conn = make_conn()
        with conn:
            conn.executemany(
                "INSERT INTO usage_log(process_name,started_at,ended_at,duration_s) VALUES (?,?,?,?)", [
                    ("explorer.exe", "2026-08-03T09:59:30", "2026-08-03T10:00:00", 30),
                    ("reader.exe", "2026-08-03T10:00:15", "2026-08-03T10:00:15", 30),
                    ("code.exe", "2026-08-03T09:00:00", "2026-08-03T09:00:30", 30),
                ])
        state = tracker.make_tracker_state(conn, detached=True)
        for clock in ("10:00:30", "10:00:45", "10:00:46", "10:01:16"):
            ts = f"2026-08-03T{clock}"
            tracker.record_usage(conn, "code.exe", None, ts, datetime.fromisoformat(ts), state=state)
        self.assertEqual(conn.execute(
            "SELECT started_at, ended_at, duration_s FROM usage_log WHERE id > 3"
        ).fetchall(), [("2026-08-03T10:00:46", "2026-08-03T10:01:16", 30)])
        conn.close()

    def test_another_connection_cannot_duplicate_or_extend_an_occupied_interval(self):
        with tempfile.TemporaryDirectory() as root:
            seed = make_conn()
            first = sqlite3.connect(Path(root) / "usage.db")
            second = sqlite3.connect(Path(root) / "usage.db")
            try:
                seed.backup(first)
                start = datetime(2026, 8, 3, 10)
                switch = start + timedelta(seconds=30)
                first_state = tracker.make_tracker_state(first)
                tracker.record_usage(first, "explorer.exe", None, start.isoformat(), start, state=first_state)
                second_state = tracker.make_tracker_state(second)
                tracker.record_usage(second, "reader.exe", None, switch.isoformat(), switch, state=second_state)
                tracker.record_usage(first, "explorer.exe", None, switch.isoformat(), switch, state=first_state)
                later = start + timedelta(seconds=60)
                tracker.finalize_current_row(first, later.isoformat(), later, state=first_state)
                self.assertEqual(first.execute(
                    "SELECT process_name, ended_at, duration_s FROM usage_log ORDER BY id"
                ).fetchall(), [("explorer.exe", start.isoformat(), 30), ("reader.exe", switch.isoformat(), 30)])
            finally:
                second.close()
                first.close()
                seed.close()

    def test_four_hours_of_frontmost_switches_never_double_count(self):
        conn = make_conn()
        state = tracker.TrackerState()
        start = datetime(2026, 8, 3, 9)
        for sample in range(481):
            now = start + timedelta(seconds=sample * 30)
            name = "explorer.exe" if sample % 2 else "reader.exe"
            tracker.record_usage(conn, name, None, now.isoformat(), now, 0 if sample == 0 else 30, state)
        rows = conn.execute("SELECT started_at,ended_at,duration_s FROM usage_log ORDER BY started_at").fetchall()
        self.assertEqual(sum(row[2] for row in rows), 4 * 3600)
        self.assertTrue(all(before[1] <= after[0] for before, after in zip(rows, rows[1:])))
        conn.close()

    def test_hidden_foreground_does_not_fall_back_to_another_window(self):
        with mock.patch.object(tracker.win32gui, "GetForegroundWindow", return_value=123), \
             mock.patch.object(tracker.win32gui, "IsWindowVisible", return_value=False), \
             mock.patch.object(tracker.win32process, "GetWindowThreadProcessId") as lookup:
            self.assertEqual(tracker.get_foreground_info(), (None, None))
            lookup.assert_not_called()

    def test_no_foreground_breaks_merge(self):
        # 锁屏/切换桌面时取不到前台窗口：收尾当前行，回来后同一进程不再跨过断档合并
        conn = make_conn()
        state = tracker.TrackerState()
        tracker.record_usage(conn, "chrome.exe", "t",
                             "2026-08-03T10:00:00", datetime(2026, 8, 3, 10, 0, 0), 30, state)
        tracker.handle_no_foreground(conn, "2026-08-03T10:01:00",
                                     datetime(2026, 8, 3, 10, 1, 0), 10, state)
        tracker.record_usage(conn, "chrome.exe", "t",
                             "2026-08-03T10:01:30", datetime(2026, 8, 3, 10, 1, 30), 30, state)
        rows = conn.execute(
            "SELECT ended_at, duration_s FROM usage_log ORDER BY id").fetchall()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0][0], "2026-08-03T10:00:50")  # 收尾到最后一次真实输入
        self.assertEqual(rows[1], ("2026-08-03T10:01:30", 0))
        conn.close()


class TestSamplingTiming(unittest.TestCase):
    def test_configured_poll_intervals_merge_continuous_samples(self):
        for interval, timepart in ((1, "10:00:01.500"), (300, "10:05:00.500")):
            with self.subTest(interval=interval), mock.patch.object(tracker, "POLL_INTERVAL", interval):
                conn = make_conn()
                start = "2026-08-03T10:00:00"
                sample = "2026-08-03T" + timepart
                tracker.record_usage(conn, "code.exe", None, start, datetime.fromisoformat(start))
                tracker.record_usage(conn, "code.exe", None, sample[:19], datetime.fromisoformat(sample))
                self.assertEqual(conn.execute("SELECT duration_s FROM usage_log").fetchall(), [(interval * 2,)])
                conn.close()

    def test_sleep_watch_wakes_on_pause_and_resume(self):
        for recording in (True, False):
            with self.subTest(recording=recording), mock.patch.dict(tracker.CONFIG, recording=recording):
                def reload_config():
                    tracker.CONFIG["recording"] = not recording

                with mock.patch.object(tracker, "reload_config_if_changed", side_effect=reload_config):
                    with mock.patch.object(tracker.time, "monotonic", side_effect=[100, 100]):
                        with mock.patch.object(tracker.time, "sleep") as sleep:
                            tracker.sleep_watch(300)
                            sleep.assert_called_once_with(0.25)


class TestSamplingBoundaries(unittest.TestCase):
    def test_foreground_event_wakes_poll_and_coalesces(self):
        watch = tracker.SessionWatch()
        watch.foreground_changed.set()
        watch.foreground_changed.set()
        with mock.patch.dict(tracker.CONFIG, recording=True), \
                mock.patch.object(tracker, "reload_config_if_changed") as reload_config:
            tracker.sleep_watch(30, watch, 0)
            reload_config.assert_not_called()
        self.assertFalse(watch.foreground_changed.is_set())
        self.assertEqual(watch.snapshot(), (False, 0))

    def test_switch_closes_previous_app_even_on_same_second(self):
        conn = make_conn()
        self.addCleanup(conn.close)
        state = tracker.make_tracker_state(conn, detached=True)
        start = datetime(2026, 12, 12, 9)
        previous = None
        watch = tracker.SessionWatch()
        with mock.patch.object(tracker, "get_idle_seconds", return_value=0), \
                mock.patch.object(tracker, "get_foreground_info") as foreground:
            for ms, name in [(0, "editor"), (29000, "popup"), (29700, "chat"),
                             (30000, "chat"), (32000, "game"), (34000, None),
                             (60000, "browser"), (90000, "browser")]:
                now = start + timedelta(milliseconds=ms)
                foreground.return_value = (name, None)
                tracker.sample_activity(conn, state, now, previous, watch, 0)
                previous = now
        self.assertEqual(conn.execute(
            "SELECT process_name, duration_s FROM usage_log ORDER BY id"
        ).fetchall(), [("editor", 29), ("chat", 3), ("game", 2), ("browser", 30)])

    def test_same_second_exclusion_keeps_next_interval(self):
        conn = make_conn()
        self.addCleanup(conn.close)
        state = tracker.make_tracker_state(conn, detached=True)
        start = datetime(2026, 12, 12, 9)
        watch = tracker.SessionWatch()
        previous = None
        with mock.patch.object(tracker, "EXCLUDED_PROCESSES", {"hidden"}), \
                mock.patch.object(tracker, "get_idle_seconds", return_value=0), \
                mock.patch.object(tracker, "get_foreground_info") as foreground:
            for ms, name in [(0, "editor"), (10200, "hidden"), (10500, "chat"), (40500, "chat")]:
                now = start + timedelta(milliseconds=ms)
                foreground.return_value = (name, None)
                tracker.sample_activity(conn, state, now, previous, watch, 0)
                previous = now
        self.assertEqual(conn.execute(
            "SELECT process_name, duration_s FROM usage_log ORDER BY id"
        ).fetchall(), [("editor", 10), ("chat", 30)])

    def test_switch_does_not_charge_lock_or_reversed_clock(self):
        conn = make_conn()
        self.addCleanup(conn.close)
        state = tracker.make_tracker_state(conn, detached=True)
        start = datetime(2026, 12, 12, 9)
        watch = tracker.SessionWatch()
        previous = None
        with mock.patch.object(tracker, "get_idle_seconds", return_value=0), \
                mock.patch.object(tracker, "get_foreground_info") as foreground:
            for second, name in [(0, "editor"), (20, "chat"), (21, "lockapp.exe"),
                                 (600, "browser"), (610, "game"), (605, "editor"),
                                 (620, "chat"), (630, "other")]:
                now = start + timedelta(seconds=second)
                foreground.return_value = (name, None)
                tracker.sample_activity(conn, state, now, previous, watch, 0)
                previous = now
        self.assertEqual(conn.execute(
            "SELECT process_name, duration_s FROM usage_log ORDER BY id"
        ).fetchall(), [("editor", 20), ("browser", 10), ("chat", 10)])

    def test_session_events_in_main_loop(self):
        import session_watch as sw
        watch = sw.SessionWatch()
        db = make_conn()
        self.addCleanup(db.close)
        conn = mock.Mock(wraps=db)
        conn.close = mock.Mock()
        conn.__enter__ = lambda _: db.__enter__()
        conn.__exit__ = lambda _, *args: db.__exit__(*args)
        start = datetime(2026, 12, 12, 9)
        # 首拍、30 秒正常、锁定 10 分钟、解锁、跨拍短休眠、跨拍锁屏。
        times = [0, 30, 60, 630, 660, 690, 750, 780, 810, 840]
        clock = mock.Mock(wraps=datetime)
        clock.now.side_effect = [start + timedelta(seconds=t) for t in times]
        events = iter([[], [(0x2b1, 7)], [], [(0x2b1, 8)], [],
                       [(0x218, 4), (0x218, 18)], [], [(0x2b1, 7), (0x2b1, 8)], [], None])

        def tick(*_):
            actions = next(events)
            if actions is None:
                raise KeyboardInterrupt
            for message, event in actions:
                watch._on_message(0, message, event, 0)

        with mock.patch.multiple(tracker, datetime=clock, setup_logging=mock.Mock(),
                TrackerHealth=mock.Mock(), ensure_single_instance=lambda: True, cleanup_stale_mei=mock.Mock(return_value=0),
                init_db=lambda: conn, prune_old_rows=mock.Mock(), run_game_scan=lambda: None,
                SessionWatch=lambda: mock.Mock(start=lambda: watch), maybe_backup=lambda *args: (None, 0),
                reload_config_if_changed=lambda: False, sleep_watch=tick, get_idle_seconds=lambda: 0,
                EXCLUDED_PROCESSES=set(), get_foreground_info=mock.Mock(return_value=("reader.exe", None))), \
                mock.patch.dict(tracker.CONFIG, hidden=[], recording=True, poll_interval=30):
            tracker.main()
            self.assertEqual(tracker.get_foreground_info.call_count, 8)
        rows = db.execute("SELECT started_at,duration_s FROM usage_log ORDER BY id").fetchall()
        self.assertEqual(rows, [((start + timedelta(seconds=t)).isoformat(), 30) for t in (0,660,750,810)])

    def test_idle_cutoff_and_resume(self):
        conn = make_conn()
        self.addCleanup(conn.close)
        state = tracker.make_tracker_state(conn, detached=True)
        start = datetime(2026, 12, 12, 9)
        watch = tracker.SessionWatch()
        with mock.patch.object(tracker, "get_idle_seconds", side_effect=[298,299,300,301,0,1]), \
                mock.patch.object(tracker, "get_foreground_info", return_value=("reader.exe", None)) as fg:
            for n in range(6):
                now = start + timedelta(seconds=n)
                tracker.sample_activity(conn, state, now, now-timedelta(seconds=1), watch, 0)
            self.assertEqual(fg.call_count, 4)
        self.assertEqual(conn.execute("SELECT duration_s FROM usage_log ORDER BY id").fetchall(), [(0,), (1,)])

    def test_idle_input_failure_and_tick_wrap(self):
        def read(ptr):
            ptr._obj.dwTime = 0xfffffc18
            return 1
        with mock.patch.object(tracker.ctypes.windll.user32, "GetLastInputInfo", return_value=0):
            with self.assertRaises(OSError):
                tracker.get_idle_seconds()
        with mock.patch.object(tracker.ctypes.windll.user32, "GetLastInputInfo", side_effect=read), \
                mock.patch.object(tracker._kernel32, "GetTickCount64", return_value=2**32 + 1000):
            self.assertEqual(tracker.get_idle_seconds(), 2)

    def test_wake_and_reload_interval_and_exclusions(self):
        state = tracker.TrackerState()
        def change():
            tracker.CONFIG.update(poll_interval=1, hidden=["reader.exe"])
            return True
        with mock.patch.multiple(tracker, POLL_INTERVAL=30, EXCLUDED_PROCESSES=set()), \
                mock.patch.dict(tracker.CONFIG, poll_interval=30, hidden=[]), \
                mock.patch.object(tracker, "reload_config_if_changed", side_effect=change), \
                mock.patch.object(tracker.time, "sleep") as sleep:
            tracker.sleep_watch(30)
            sleep.assert_called_once()
            tracker.apply_sampling_config(state)
            self.assertTrue(state.detached)
            self.assertEqual(tracker.POLL_INTERVAL, 1)
            self.assertIn("reader.exe", tracker.EXCLUDED_PROCESSES)
            state.detached = False
            tracker.CONFIG["hidden"] = []
            tracker.apply_sampling_config(state)
            self.assertTrue(state.detached)
            self.assertNotIn("reader.exe", tracker.EXCLUDED_PROCESSES)


class TestFinalizeCurrentRow(unittest.TestCase):
    def test_closes_open_row_at_last_input(self):
        # 行还开着（30s 前刚更新）→ 收尾到"最后一次真实输入"时刻，而非轮询时刻
        conn = make_conn()
        tracker.record_usage(conn, "chrome.exe", "tab",
                             "2026-08-03T10:00:00", datetime(2026, 8, 3, 10, 0, 0))
        tracker.finalize_current_row(conn, "2026-08-03T10:01:00",
                                     datetime(2026, 8, 3, 10, 1, 0), idle_secs=10)
        row = conn.execute("SELECT ended_at, duration_s FROM usage_log").fetchone()
        self.assertEqual(row[0], "2026-08-03T10:00:50")
        # 行跨度 09:59:30 → 10:00:50 = 80s（起点回拨后与 duration_s 一致）
        self.assertEqual(row[1], 80)
        conn.close()

    def test_stale_row_not_extended(self):
        # 回归：隔夜锁屏后回来，最后一行 11 小时前就已关闭，
        # 不应被 finalize 延长到现在（幽灵行：虚增一整夜时长）
        conn = make_conn()
        tracker.record_usage(conn, "chrome.exe", "tab",
                             "2026-08-03T23:00:00", datetime(2026, 8, 3, 23, 0, 0))
        tracker.finalize_current_row(conn, "2026-08-04T10:58:00",
                                     datetime(2026, 8, 4, 10, 58, 0), idle_secs=5)
        row = conn.execute("SELECT ended_at, duration_s FROM usage_log").fetchone()
        self.assertEqual(row[0], "2026-08-03T23:00:00")
        self.assertEqual(row[1], 30)
        conn.close()

    def test_repeated_finalize_is_noop(self):
        # 锁屏期间每 30s 都会触发 finalize：收尾时刻只前进不后退，重复调用不变长
        conn = make_conn()
        tracker.record_usage(conn, "chrome.exe", "tab",
                             "2026-08-03T10:00:00", datetime(2026, 8, 3, 10, 0, 0))
        tracker.finalize_current_row(conn, "2026-08-03T10:01:00",
                                     datetime(2026, 8, 3, 10, 1, 0), idle_secs=10)
        tracker.finalize_current_row(conn, "2026-08-03T10:01:30",
                                     datetime(2026, 8, 3, 10, 1, 30), idle_secs=40)
        row = conn.execute("SELECT ended_at, duration_s FROM usage_log").fetchone()
        self.assertEqual(row[0], "2026-08-03T10:00:50")
        self.assertEqual(row[1], 80)
        conn.close()


class TestBackupDatabase(unittest.TestCase):
    def _make_db(self, path):
        conn = sqlite3.connect(path)
        conn.execute("CREATE TABLE usage_log (id INTEGER PRIMARY KEY, process_name TEXT)")
        conn.execute("INSERT INTO usage_log (process_name) VALUES ('chrome.exe')")
        conn.commit()
        conn.close()

    def test_creates_snapshot_and_prunes_old(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = os.path.join(tmp, "chrono.db")
            self._make_db(db)
            bdir = os.path.join(tmp, "backup")
            os.makedirs(bdir)
            for i in range(1, 10):  # 9 份旧快照
                open(os.path.join(bdir, f"chrono-2026090{i}.db"), "wb").close()
            created = tracker.backup_database(db, bdir, keep=7, stamp="20260910")
            self.assertIsNotNone(created)
            files = sorted(os.listdir(bdir))
            self.assertEqual(len(files), 7)
            self.assertEqual(files[-1], "chrono-20260910.db")
            c = sqlite3.connect(created)  # 快照可读且内容完整
            self.assertEqual(c.execute("SELECT COUNT(*) FROM usage_log").fetchone()[0], 1)
            c.close()

    def test_same_day_is_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = os.path.join(tmp, "chrono.db")
            self._make_db(db)
            bdir = os.path.join(tmp, "backup")
            first = tracker.backup_database(db, bdir, stamp="20260910")
            second = tracker.backup_database(db, bdir, stamp="20260910")
            self.assertIsNotNone(first)
            self.assertIsNone(second)
            self.assertEqual(len(os.listdir(bdir)), 1)


    def test_replaces_incomplete_daily_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "chrono.db"
            self._make_db(source)
            snapshots = root / "backup"
            snapshots.mkdir()
            incomplete = snapshots / "chrono-20260910.db"
            incomplete.write_bytes(b"incomplete")
            with mock.patch("tracker.Path.replace", side_effect=PermissionError("simulated")):
                with self.assertRaises(PermissionError):
                    tracker.backup_database(source, snapshots, stamp="20260910")
            self.assertEqual(incomplete.read_bytes(), b"incomplete")
            self.assertEqual(list(snapshots.iterdir()), [incomplete])
            self.assertEqual(tracker.backup_database(source, snapshots, stamp="20260910"), str(incomplete))
            with sqlite3.connect(incomplete) as snapshot:
                self.assertEqual(snapshot.execute("SELECT COUNT(*) FROM usage_log").fetchone()[0], 1)
            snapshot.close()

    def test_daily_failure_is_retried(self):
        now = datetime(2026, 9, 10, 10)
        before = datetime(2026, 9, 9).date()
        with mock.patch.object(tracker, "backup_database", side_effect=[OSError("busy"), None]) as backup:
            with mock.patch.object(tracker.time, "monotonic", return_value=100):
                with self.assertLogs(level="WARNING"):
                    date, retry = tracker.maybe_backup(now, before, 0)
                self.assertEqual(date, before)
                self.assertEqual(tracker.maybe_backup(now, date, retry), (date, retry))
                self.assertEqual(backup.call_count, 1)
            with mock.patch.object(tracker.time, "monotonic", return_value=retry):
                self.assertEqual(tracker.maybe_backup(now, date, retry), (now.date(), 0))
                self.assertEqual(backup.call_count, 2)


class TestMeiCleanup(unittest.TestCase):
    def test_preserves_unowned_and_live_directories(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            old = time.time() - 45 * 24 * 3600
            candidates = {
                "_MEIunowned": None,
                "_MEIlegacy": "",
                "_MEIlive": json.dumps({"pid": 1, "created_at": old}),
                "_MEIdead": json.dumps({"pid": 2, "created_at": old}),
                "_MEIcurrent": json.dumps({"pid": 2, "created_at": old}),
            }
            for name, marker in candidates.items():
                folder = base / name
                folder.mkdir()
                if marker is not None:
                    path = folder / MEI_MARKER
                    path.write_text(marker, encoding="utf-8")
                    os.utime(path, (old, old))
                os.utime(folder, (old, old))
            live = mock.Mock()
            live.create_time.return_value = old

            def process(pid):
                if pid == 1:
                    return live
                raise tracker.psutil.NoSuchProcess(pid)

            with mock.patch("mei_cleanup.psutil.Process", side_effect=process):
                self.assertEqual(cleanup_stale_mei(base, base / "_MEIcurrent"), 1)
            self.assertEqual({p.name for p in base.iterdir()}, set(candidates) - {"_MEIdead"})


if __name__ == "__main__":
    unittest.main()
