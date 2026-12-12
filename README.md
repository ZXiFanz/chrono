# Chrono · 屏幕时间

Windows 屏幕使用时间统计。后台静默记录前台窗口，数据存本机 SQLite，Tauri 界面查看。

**不联网**：没有账号、没有上传、没有遥测。只用来看自己一天 / 一周 / 一月把时间花在哪。

![界面截图](docs/screenshot.png)

## 直接使用（不用装 Python / Node）

1. 下载 `Chrono-portable.zip`（见本仓库的「发行版 / Releases」，或网盘链接）
2. 解压到**可写目录**，例如 `D:\Chrono` —— **不要放 `C:\Program Files`**（那里写不了数据）
3. 双击 `install.bat`，装好后双击桌面的「Chrono 屏幕时间」
4. 卸载：双击 `uninstall.bat`，再删掉整个文件夹。**`chrono.db`（你的使用记录）不会被删**

Win10 若界面打不开，装一下 [WebView2 Runtime](https://go.microsoft.com/fwlink/p/?LinkId=2124703)（Win11 自带）。这是唯一的硬依赖，**不需要 VC++ 运行库**。

## 更新

关闭查看器，解压新的更新包后双击 `update.bat`。需要手动指定安装目录时，把 Chrono 文件夹拖到 `update.bat` 文件图标上，或在提示中粘贴安装目录。

更新替换两个 exe，以及更新包自带的 WebView2 加载器。遇到替换失败时会尝试恢复旧程序。`chrono.db`、配置、日志和备份保留在安装目录。

## 数据与隐私

- 新记录只保存进程名、起止时间和时长，不读取窗口标题。运行日志不再逐条记录应用切换。旧数据库、日志和备份仍可能包含历史标题，请勿直接分享。
- 不联网、不上传。想验证可以断网跑，功能不受影响。
- 备份：整个文件夹拷走即可；tracker 每天还会自动备份到 `_backup_db_auto`（保留 7 份）。
- 不想统计某个程序：用记事本编辑 `chrono_config.json`，把程序名（**小写**）加进 `hidden`，保存后采集器自动重载。
- 加游戏 / 改友好名同样只改这个 JSON，不用重编译。

- 锁屏、睡眠或连续 5 分钟无输入后停止计时。恢复首拍只建立新的时间起点。若 Windows 会话监听不可用，保留前台及采样间隔检查。

## 刷新频率与精度

- **查看器刷新间隔**：标题栏的「刷新」下拉，可选 1 / 2 / 5 / 10 / 30 / 60 秒（记在这台机器上，不用改配置文件）。窗口最小化或切到别处时不刷，切回来立刻刷一次。
- **采样精度**：后台 tracker 每 `poll_interval` 秒看一次前台窗口，写在 `chrono_config.json` 里，**1~300 秒，安装包预设 1 秒，缺省 30 秒，保存后采集器自动重载**。

  ```json
  { "poll_interval": 1 }
  ```

  设成 `1` 就是秒级记录，代价是每秒写一次数据库；设成 `30` 更省磁盘。时长显示本来就带秒（`3h 25m 45s`），但只有采样间隔足够小时，秒位才是真实跳动，而不是每 30 秒跳一次。

## 已知问题

- exe **没有代码签名**：首次运行 Windows SmartScreen 会提示"未知发布者"，点「更多信息」→「仍要运行」。
- 部分杀软对 PyInstaller 单文件包误报，遇到请带截图提 issue。

## 从源码构建

需要：Python 3.12（pywin32 / psutil / PyInstaller）、Rust + Node 24 + VS Build Tools 2022（MSVC）、WebView2 Runtime。

```powershell
# 后端记录器
python -m PyInstaller --noconfirm chrono_tracker.spec

# 查看器（按需修改 build_chrono.bat 里的 vcvars64 路径）
tauri-viewer\build_chrono.bat

# 打便携包 / 更新包
pwsh -File package_release.ps1
pwsh -File package_update.ps1
```

- `tauri-viewer/src-tauri/.cargo/config.toml` 是**本机文件**（作者用它把 cargo 的 `target/` 放到仓库外），已 gitignore。嫌 `target/` 占地方可以自己建一个，写 `[build] target-dir = "..."`。
- 改图标：`python packaging/make_icons.py` 重新生成 4 个图标文件，之后**必须重编 exe**；重编前还要删掉 `release\build\chrono-viewer-*\out\resource.rc` 和 `resource.lib`，否则 `tauri-winres` 会一直用旧图标。
- 查看器调试时可用环境变量 `CHRONO_DB` 指定数据库；debug 编译会优先用仓库根目录的 `chrono.db`。

## 目录结构

| 路径 | 说明 |
|---|---|
| `tracker.py` / `common.py` | 后台采集：前台窗口轮询 → SQLite（WAL） |
| `tauri-viewer/` | 查看器：Vite + TypeScript 前端，Rust + rusqlite 后端 |
| `chrono_config.json` | 友好名 / 隐藏进程 / 游戏名单 / 采样间隔（`poll_interval`），运行时读取 |
| `test_tracker.py` / `test_common.py` | 后端单测 |
| `packaging/` | 安装 / 卸载 / 更新脚本、图标生成 |
| `package_release.ps1` / `package_update.ps1` | 打便携包 / 增量更新包 |

## 许可

MIT，见 [LICENSE](LICENSE)。
