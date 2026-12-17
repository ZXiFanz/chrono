<div align="center">

# Chrono · 屏幕时间

Windows 屏幕使用时间统计。后台静默记录前台窗口，数据只存本机，不联网、无账号、无遥测。

[![版本](https://img.shields.io/github/v/release/ZXiFanz/chrono?style=flat-square&label=%E7%89%88%E6%9C%AC&color=0f6cbd)](https://github.com/ZXiFanz/chrono/releases/latest)
[![平台](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%2010%20%7C%2011%20x64-0f6cbd?style=flat-square)](https://github.com/ZXiFanz/chrono/releases/latest)
[![许可](https://img.shields.io/github/license/ZXiFanz/chrono?style=flat-square&color=0f6cbd)](LICENSE)

[![下载 Chrono-Setup.exe](https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Chrono--Setup.exe-0f6cbd?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/ZXiFanz/chrono/releases/latest)

[问题反馈](https://github.com/ZXiFanz/chrono/issues) · [更新记录](CHANGELOG.md) · [从源码构建](#从源码构建)

</div>

只用来看自己一天 / 一周 / 一月把时间花在哪：前台应用累计时长、应用排行、历史趋势，游戏单独归类。

![界面预览](docs/preview.png)


## 安装与更新

下载发行版内的 `Chrono-Setup.exe`，在 Windows x64 上打开安装向导。已有安装请确认目标目录正确，更新前备份个人数据。查看器依赖 WebView2 Runtime。

普通卸载会保留记录。删除安装目录前先备份数据库和配置，选择清空数据会删除本地记录。

## 数据与隐私

- 新记录只保存进程名、起止时间和时长，不读取窗口标题。运行日志不再逐条记录应用切换。旧数据库、日志和备份仍可能包含历史标题，请勿直接分享。
- 不联网、不上传。想验证可以断网跑，功能不受影响。
- **手工备份请放到安装目录之外。** 先停止采集器并退出查看器，再完整复制数据目录并验证能读取。普通卸载保留记录。不要为卸载直接删除安装目录。
- `_backup_db_auto` 为自动备份专用目录。每日快照 `chrono-YYYYMMDD.db` 保留 7 份。清理过期历史前另做即时快照 `chrono-preprune-YYYYMMDD-HHMMSS-ffffff.db`，独立保留 2 份。符合上述名称和日期规则的独立普通文件按自动快照管理，清空记录时也会删除。不要把手工副本按这两种格式放入该目录。
- 采集器启动时只清理完整早于 730 天保留界限的记录。最近一条正时长记录在未来、已超过 30 天或未能完成即时快照时，本次跳过清理并记录警告。系统时间调回后，未来的零秒起点不会阻止记录。若已有有效时长覆盖当前时段，采集器会提示采样异常，越过已记区间后自动恢复。
- 不想统计某个程序：用记事本编辑 `chrono_config.json`，把程序名（**小写**）加进 `hidden`，保存后采集器自动重载。
- 加游戏 / 改友好名同样只改这个 JSON，不用重编译。

- 锁屏、睡眠期间停止计时。连续无输入达到 5 分钟，会扣回当前连续采样中最后一次输入之后的暂计时间。短暂停顿仍计入。重启、暂停、锁屏或其他连接接手后不回改先前的行。恢复首拍只建立新的时间起点。若 Windows 会话监听不可用，保留前台及采样间隔检查。

## 刷新频率与精度

- **查看器刷新间隔**：在设置中可选 1 / 5 / 10 / 30 / 60 秒（记在这台机器上，不用改配置文件）。窗口最小化时暂停刷新。F5 可重新读取配置和明细，历史页每 5 分钟复核一次。
- **采样精度**：后台 tracker 每 `poll_interval` 秒看一次前台窗口，写在 `chrono_config.json` 里，**1~300 秒，安装包预设 1 秒，缺省 30 秒，保存后采集器自动重载**。

  ```json
  { "poll_interval": 1 }
  ```

  设成 `1` 就是秒级记录，代价是每秒写一次数据库；设成 `30` 更省磁盘。时长显示本来就带秒（`3h 25m 45s`），但只有采样间隔足够小时，秒位才是真实跳动，而不是每 30 秒跳一次。

## 日历热力图

点击日期查看整月。普通模式统计全部应用，游戏模式只统计已标记为游戏且未排除的应用。日历与统计卡片采用相同的进程过滤规则。搜索只影响应用列表。颜色按每日累计时长分为无记录、不到 1 小时、1 至不足 2、2 至不足 4、4 至不足 6、6 至不足 7、7 至不足 8、8 至不足 12 和至少 12 小时。满 8 小时显示柔红，满 12 小时显示深酒红。

悬停或用键盘聚焦可查看当天时长，点击日期进入日视图。第一张卡显示所选日期和当天用量，另外两张卡跟随所选日期所在的周、月。点击今天恢复当前周期。

## 外观与动效

在设置 → 外观里，可以实时调整玻璃透明度、动画速度、边框折射和背景抓取。默认值依次为 50%、标准、普通 2px、实时 60 FPS。透明度表示相对于原版的玻璃浓度调节，50% 保持原版。细腻折射和液态玻璃使用边缘光影模拟折射。设置 → 记录里的刷新间隔默认为 1 秒，与采集器采样间隔分开。

每项都有独立的「恢复默认」。这些操作不修改开机启动、后台记录或历史数据。打开设置时主界面会虚化。拖动设置窗口后主界面保持清晰，重新打开设置时再次虚化。

## 开发者模式

进入设置 → 开发者，打开开关后点击标题栏中的数字。可切换最近 30 或 60 秒的玻璃帧率、原生出队到画布的延迟和最长绘制间隔，支持悬停、冻结、重置和复制摘要。默认关闭，诊断样本只存内存，复制由用户触发。

- FPS 统计画布更新。静态画面会跳过重复帧，不能据此判断拖动卡顿。延迟 P95 表示当前统计窗口内 95% 的有效样本不超过此值。起点是原生线程取出帧并开始处理，终点是画布提交。该值不包含系统捕获前的等待或屏幕最终呈现，也不能直接和 0.1.5 的捕获时间戳口径比较。
- 主进程 CPU 与工作集内存仅包含查看器宿主。GPU 耗时包含回读。汇总耗时包含请求往返。无样本显示短横线。
- 用环境变量 `CHRONO_DB` 指向其他目录时，仅允许查看外部库。修改后台、配置或卸载请回到原安装目录并取消该变量。

## 已知问题

- exe **没有代码签名**：首次运行 Windows SmartScreen 会提示"未知发布者"，点「更多信息」→「仍要运行」。
- 部分杀软对 PyInstaller 单文件包误报，遇到请带截图提 issue。

## 从源码构建

使用 PowerShell 7.4+、Python 3.12、pywin32、psutil、PyInstaller、Node 24+、Rust stable-x86_64-pc-windows-gnu 和 MinGW64。首次构建在 tauri-viewer 运行 npm ci 并在 src-tauri 预取 Cargo.lock 依赖。构建脚本默认使用 C:\msys64\mingw64 和用户目录下的 Cargo。

在仓库根目录运行以下命令。回归测试使用独立的 Edge 测试配置和模拟数据。输出保存在仓库同级的 Chrono-releases 目录，发布时请使用尚未存在的版本名。

```powershell
pwsh -File ./check.ps1
pwsh -File ./release.ps1 -Name 0.1.6
```

发布脚本只在本地生成产物、校验清单和 Git 标签。对照测试可用 `check.ps1 -Bench`，需要 Chrono-releases/0.1.3-motion/dist 基线。回退时从对应标签或 source.zip 恢复源码，先备份个人数据，使用上一版安装包恢复程序。不要用默认配置覆盖个人配置。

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
