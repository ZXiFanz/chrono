"""Windows installer concurrency tests. Only inert, temporary payloads are used."""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parent
if os.name == 'nt':
    spec = importlib.util.spec_from_file_location('chrono_setup', ROOT / 'packaging/chrono_setup.py')
    setup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(setup)


@unittest.skipUnless(os.name == 'nt', 'Windows installer')
class SetupSafetyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(dir=ROOT)
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name)
        self.target = self.base / '试用 Chrono'

    def test_submit_once_and_recover_after_thread_error(self):
        # Drive the real Tk callbacks without opening windows or running a worker.
        with (mock.patch.object(setup, 'tk') as tk,
              mock.patch.object(setup.tkfont, 'Font'),
              mock.patch.object(setup, 'default_dir', return_value=self.target),
              mock.patch.object(setup, 'CheckRow'),
              mock.patch.object(setup, 'ProgressBar'),
              mock.patch.object(setup, 'RoundButton') as button_type,
              mock.patch.object(setup.messagebox, 'showerror') as error,
              mock.patch.object(setup.threading, 'Thread') as thread):
            tk.StringVar.return_value.get.return_value = str(self.target)
            tk.Canvas.return_value.bbox.return_value = (0, 0, 100, 10)
            thread.return_value.start.side_effect = [RuntimeError('failed to start'), None]
            setup.main()
            button = button_type.return_value
            click = button_type.call_args.args[2]
            button.invoke.side_effect = click
            enter = tk.Tk.return_value.bind.call_args.args[1]
            click()
            error.assert_called_once()
            button.set_enabled.assert_called_with(True)
            click()
            button.set_enabled.assert_called_with(False)
            for _ in range(5):
                click()
                enter(None)
            self.assertEqual(thread.call_count, 2)  # failed attempt + one retry

    def test_wizard_lock_is_per_directory_and_cross_process(self):
        self.target.mkdir()
        with setup.setup_lock(self.target):
            with setup.setup_lock(self.base / 'another'):
                pass
            result = subprocess.run([sys.executable, '-B', '-c', """
from test_setup_safety import setup, Path
import sys
try:
    with setup.setup_lock(Path(sys.argv[1])):
        raise SystemExit('duplicate job was allowed')
except ValueError:
    pass
""", str(self.base / '试用 CHRONO')], cwd=ROOT, capture_output=True, timeout=15)
            self.assertEqual(result.returncode, 0, result.stderr)
        with setup.setup_lock(self.target):
            pass

    def make_payload(self):
        self.target.mkdir()
        payload = self.base / 'payload'
        payload.mkdir()
        for name in (setup.TRACKER, setup.VIEWER, setup.CONFIG, 'WebView2Loader.dll',
                     'uninstall.ps1', 'uninstall.bat'):
            (payload / name).write_bytes(b'inert')
            (self.target / name).write_bytes(b'inert')
        (self.target / setup.CONFIG).write_bytes(b'keep')
        script = (ROOT / 'packaging/update.ps1').read_text(encoding='utf-8-sig')
        (payload / 'update.ps1').write_text(script, encoding='utf-8-sig')
        return payload

    def test_updater_lock_conflict_then_retry_inside_wizard(self):
        # Equal payloads return before process lookup or any shell changes.
        payload = self.make_payload()
        lock = self.target / '.chrono-update.lock'
        with setup.setup_lock(self.target):
            with lock.open('xb'):
                with self.assertRaises(subprocess.CalledProcessError) as exc:
                    setup.install(self.target, payload)
                self.assertIn('已有更新任务'.encode(), exc.exception.stderr)
            lock.unlink()
            self.assertFalse(setup.install(self.target, payload))
        self.assertFalse(lock.exists())
        self.assertEqual((self.target / setup.CONFIG).read_bytes(), b'keep')

    def test_standalone_update_releases_lock_after_failure(self):
        payload = self.make_payload()
        (payload / setup.VIEWER).write_bytes(b'changed')
        # Stub both process commands. A simulated running viewer vetoes replacement.
        script = """
function Get-Process { [pscustomobject]@{ Path = $env:FAKE_VIEWER } }
function Start-Process { throw 'unexpected launch' }
& $env:SCRIPT_PATH -ChronoPath $env:TARGET_PATH
"""
        with self.assertRaises(subprocess.CalledProcessError) as exc:
            setup.powershell('-ExecutionPolicy', 'Bypass', '-Command', script, paths={
                'SCRIPT_PATH': str(payload / 'update.ps1'),
                'TARGET_PATH': str(self.target),
                'FAKE_VIEWER': str(self.target / setup.VIEWER),
            })
        self.assertIn('请关闭本安装'.encode(), exc.exception.stderr)
        self.assertFalse((self.target / '.chrono-update.lock').exists())
        self.assertEqual((self.target / setup.VIEWER).read_bytes(), b'inert')
