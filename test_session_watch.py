import threading
import unittest
from unittest.mock import patch

import session_watch as sw


class TestSessionWatch(unittest.TestCase):
    def test_lock_pair_between_samples(self):
        watch = sw.SessionWatch()
        self.assertEqual(watch.snapshot(), (False, 0))
        watch._on_message(0, sw.WM_WTSSESSION_CHANGE, 7, 0)
        self.assertEqual(watch.snapshot(), (True, 1))
        watch._on_message(0, sw.WM_WTSSESSION_CHANGE, 8, 0)
        self.assertEqual(watch.snapshot(), (False, 2))

    def test_resume_does_not_unlock_and_unlock_does_not_resume(self):
        for resume in (6, 7, 18):
            watch = sw.SessionWatch()
            watch._on_message(0, sw.WM_POWERBROADCAST, 4, 0)
            watch._on_message(0, sw.WM_WTSSESSION_CHANGE, 8, 0)
            self.assertEqual(watch.snapshot(), (True, 2))
            watch._on_message(0, sw.WM_WTSSESSION_CHANGE, 7, 0)
            watch._on_message(0, sw.WM_POWERBROADCAST, resume, 0)
            self.assertEqual(watch.snapshot(), (True, 4))
            watch._on_message(0, sw.WM_WTSSESSION_CHANGE, 8, 0)
            self.assertEqual(watch.snapshot(), (False, 5))

    @patch.object(sw, "_initial_lock", return_value=True)
    @patch.object(sw, "win32ts")
    @patch.object(sw, "win32gui")
    def test_start_locked_and_close(self, gui, ts, initial):
        stopped = threading.Event()
        gui.PumpMessages.side_effect = lambda: stopped.wait(2)
        gui.PostMessage.side_effect = lambda *_: stopped.set()
        watch = sw.SessionWatch().start()
        try:
            self.assertEqual(watch.snapshot(), (True, 0))
        finally:
            watch.close()
        ts.WTSUnRegisterSessionNotification.assert_called_once_with(gui.CreateWindow.return_value)
        gui.DestroyWindow.assert_called_once()
        self.assertFalse(watch._thread.is_alive())

    @patch.object(sw, "win32gui")
    def test_start_failure_falls_back(self, gui):
        gui.RegisterClass.side_effect = OSError("simulated")
        with self.assertLogs(level="ERROR"):
            watch = sw.SessionWatch().start()
            watch.close()
        self.assertFalse(watch.snapshot()[0])
