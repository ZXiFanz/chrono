import os
import unittest
from pathlib import Path

dlls = Path(__file__).resolve().parents[2] / "chrono-work/python-deps/pywin32_system32"
if dlls.is_dir():
    dll_handle = os.add_dll_directory(str(dlls))
suite = unittest.defaultTestLoader.discover(".")
raise SystemExit(not unittest.TextTestRunner().run(suite).wasSuccessful())
