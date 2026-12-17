"""Deterministic animation and copy-safety checks for the Windows wizard."""
import importlib.util
from pathlib import Path
import unittest
from unittest import mock

import os
from test_setup_safety import ROOT

spec = importlib.util.spec_from_file_location("setup_art", ROOT / "packaging/setup_art.py")
art = importlib.util.module_from_spec(spec)
spec.loader.exec_module(art)


class ClockTests(unittest.TestCase):
    def test_clock_reassembles_and_stays_inside_canvas(self):
        for stamp in ("11:11:11", "08:26:59", "23:59:59", "00:00:00"):
            for dot in art.shape(stamp):
                self.assertEqual(art.fly(dot, 0), dot[:3])
                x,y,w = art.fly(dot, 1.1)
                self.assertAlmostEqual(x,1848+(dot[0]-1050)*.18)
                self.assertAlmostEqual(y,65+(dot[1]-357)*.18)
                for n in range(68):
                    x,y,w = art.fly(dot,n/60)
                    self.assertTrue(w/2 <= x <= 2100-w/2 and w/2 <= y <= 714-w/2)

    def test_map_and_percent(self):
        self.assertEqual(sum(row.bit_count() for row in art.LAND),2557)
        for p in range(101):
            pts = art.shape(f"{p}%")
            self.assertTrue(all(0<x<2100 and 0<y<714 for x,y,*_ in pts))

    def test_progress_never_regresses_or_finishes_early(self):
        clock = mock.Mock(target=0)
        for value, expected in ((20,20),(10,20),(85,85),(100,99)):
            art.MapClock.advance(clock,value)
            self.assertEqual(clock.target,expected)
        art.MapClock.finish(clock,clock.callback)
        self.assertEqual(clock.target,100)

    @unittest.skipUnless(os.name == "nt", "Windows wizard")
    def test_corrupted_copy_stops_before_commit(self):
        from test_setup_safety import setup
        import tempfile
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            payload = Path(tmp)/"payload"
            payload.mkdir()
            for name in (setup.TRACKER, setup.VIEWER,setup.CONFIG,"WebView2Loader.dll",
                         "uninstall.ps1","uninstall.bat","update.ps1"):
                (payload/name).write_bytes(b"stub")
            target = Path(tmp)/"install"
            with mock.patch.object(setup.shutil,"copy2",
                                   side_effect=lambda src,dst: dst.write_bytes(b"bad")):
                with self.assertRaisesRegex(ValueError,"校验失败"):
                    setup.install(target,payload)
            self.assertFalse(target.exists())
            self.assertFalse(list(Path(tmp).glob(".chrono-setup-*")))

