"""Check the offline installer without launching or installing it."""
from pathlib import Path
from PyInstaller.archive.readers import CArchiveReader
import sys

folder = Path(sys.argv[1])
installers = list(folder.glob("Chrono-Setup-v*-RC*.exe"))
if (folder / "Chrono-Setup.exe").exists():
    installers.append(folder / "Chrono-Setup.exe")
if len(installers) != 1:
    raise SystemExit("Expected exactly one Chrono installer")
archive = CArchiveReader(str(installers[0]))
files = {key.replace('\\', '/')[8:]: archive.extract(key) for key in archive.toc
         if key.replace('\\', '/').startswith('payload/')}
expected = {name: (folder / 'portable' / name).read_bytes() for name in
            ('chrono-viewer.exe', 'chrono-tracker.exe', 'WebView2Loader.dll',
             'chrono_config.json', '说明书.txt', 'uninstall.bat')}
for name in ('uninstall.ps1', 'update.ps1'):
    expected[name] = Path('packaging', name).read_text(encoding='utf-8-sig').encode('utf-8-sig')
    files[name] = files[name].replace(b'\r\n', b'\n')
if files != expected or files['chrono_config.json'] != Path('chrono_config.json').read_bytes():
    raise SystemExit('Unexpected installer content')
print('PASS 8 payload files and clean config')
