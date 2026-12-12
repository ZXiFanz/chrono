"""清理已结束的 Chrono 进程留下的 PyInstaller 解包目录。"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from mei_cleanup import cleanup_stale_mei


if __name__ == "__main__":
    print(f"已清理 {cleanup_stale_mei()} 个 Chrono 解包目录。")
