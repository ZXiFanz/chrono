"""
chrono shared constants & config.
tracker.py 与 viewer（Rust 端）共用同一份配置：友好名 / 隐藏进程 / 游戏名单的
唯一来源是 chrono_config.json（与数据库同目录），这里的默认值仅在配置文件
缺失或损坏时兜底，避免后台进程因配置问题无法启动。
"""

import json
import os
import sys
import tempfile
from contextlib import contextmanager

CONFIG_FILENAME = "chrono_config.json"

FRIENDLY_NAMES = {
    "LockApp.exe": "锁屏",
    "ScreenSaver.scr": "屏幕保护",
    "logonui.exe": "登录界面",
    "WindowsTerminal.exe": "终端",
    "explorer.exe": "资源管理器",
    "TextInputHost.exe": "输入法",
    "WindowsShellExperienceHost.exe": "开始菜单",
    "SearchHost.exe": "搜索",
    "ShellExperienceHost.exe": "系统界面",
    "Code.exe": "VSCode",
    "chrome.exe": "Chrome",
    "msedge.exe": "Edge",
    "firefox.exe": "Firefox",
    "WeChat.exe": "微信",
    "WeChatAppEx.exe": "微信",
    "QQ.exe": "QQ",
    "PotPlayer.exe": "PotPlayer",
    "Everything.exe": "Everything",
    "DingTalk.exe": "钉钉",
    "obs64.exe": "OBS Studio",
    "cc-switch.exe": "CC 切换器",
    "Codex.exe": "代码助手",
    "Taskmgr.exe": "任务管理器",
    "mspaint.exe": "画图",
    "notepad.exe": "记事本",
    "calc.exe": "计算器",
    "Spotify.exe": "Spotify",
    "wmplayer.exe": "播放器",
    # 游戏
    "VALORANT-Win64-Shipping.exe": "VALORANT",
    "ProjectZomboid64.exe": "Project Zomboid",
    "eurotrucks2.exe": "Euro Truck Simulator 2",
    "Cities2.exe": "Cities: Skylines 2",
    "TruckersMP-Launcher.exe": "TruckersMP",
    "Plain Craft Launcher 2.exe": "Minecraft 启动器",
    "StarCitizen.exe": "Star Citizen",
    "dnplayer.exe": "雷电模拟器",
    "komoeumamusume.exe": "赛马娘",
    "komoemumamusume.exe": "赛马娘",
    "starcitizen_doctor.exe": "Star Citizen",
    "rsi launcher.exe": "Star Citizen 启动器",
    "gamepplite.exe": "GamePP",
    "i4tools.exe": "爱思助手",
    "java.exe": "Java",
    # 常用应用补充
    "Weixin.exe": "微信",
    "GameViewer.exe": "GameViewer",
    "steam.exe": "Steam",
    "steamwebhelper.exe": "Steam",
    "Content Manager.exe": "Content Manager",
    "KuGou.exe": "酷狗音乐",
    # acs.exe 是 Assetto Corsa 自己的主程序（D:\...\steamapps\common\assettocorsa\acs.exe），
    # 不是 Riot 反作弊 —— 原来标错了。VALORANT 的反作弊是 vgc.exe / vgtray.exe。
    "acs.exe": "Assetto Corsa",
    "Feishu.exe": "飞书",
    "uu.exe": "UU加速器",
    "clash-verge.exe": "Clash Verge",
    "PotPlayerMini64.exe": "PotPlayer",
    "Adobe Premiere Pro.exe": "Premiere",
    "AfterFX.exe": "After Effects",
    "WeFlow.exe": "WeFlow",
    "Clawd on Desk.exe": "Claude",
    "ollama app.exe": "Ollama",
    "EXCEL.EXE": "Excel",
    # 系统 / 工具
    "chrono-viewer.exe": "Chrono 查看器",
    "wscript.exe": "脚本宿主",
    "mmc.exe": "管理控制台",
    "applicationframehost.exe": "应用框架",
    "credentialuibroker.exe": "凭据管理器",
    "systempropertiesadvanced.exe": "系统属性",
    "msconfig.exe": "系统配置",
    "regedit.exe": "注册表编辑器",
    "mstsc.exe": "远程桌面",
    "snippingtool.exe": "截图工具",
    "openwith.exe": "打开方式",
    "shellhost.exe": "Shell Host",
    "powershell.exe": "PowerShell",
    "cmd.exe": "命令行",
    # 常用软件
    "fxsound.exe": "FxSound",
    "obsidian.exe": "Obsidian",
    "mineradio.exe": "Mineradio",
    "baidunetdiskimageviewer.exe": "百度网盘看图",
    "baidunetdiskunite.exe": "百度网盘",
    "baidunetdisk.exe": "百度网盘",
    "quark.exe": "夸克",
    "qqmusic.exe": "QQ音乐",
    "xunlei.exe": "迅雷",
    "thunder.exe": "迅雷",
    "oneDrive.exe": "OneDrive",
    "msedgewebview2.exe": "Edge WebView",
    "wechatdevtools.exe": "微信开发者工具",
    "wechatsetup.exe": "微信安装包",
    "wechatwin_4.1.12.exe": "微信安装包",
    "winword.exe": "Word",
    "powerpnt.exe": "PowerPoint",
    "outlook.exe": "Outlook",
    "photoshop.exe": "Photoshop",
    "illustrator.exe": "Illustrator",
    "winrar.exe": "WinRAR",
    "7zfm.exe": "7-Zip",
    "geek64.exe": "Geek Uninstaller",
    "cpuz_x64.exe": "CPU-Z",
    "aida64.exe": "AIDA64",
    "tm5.exe": "TM5 内存测试",
    "mintty.exe": "Mintty",
    "thaiphoon.exe": "Thaiphoon",
    "memotrace.exe": "MemoTrace",
    "clownfishvoicechanger.exe": "Clownfish 变声器",
    "lghub.exe": "罗技 G HUB",
    "lghub_system_tray.exe": "罗技 G HUB",
    "miwifi.exe": "小米路由器",
    "dnsoptimization.exe": "DNS 优化",
    "browser.exe": "浏览器",
    "updater.exe": "更新程序",
    "launcher.exe": "启动器",
    "unrar.exe": "UnRAR",
    "uninstall.exe": "卸载程序",
    "un.exe": "卸载程序",
    "un_a.exe": "卸载程序",
    "qqpctray.exe": "QQ电脑管家",
    "qqpcdownload_keyword_310036.exe": "QQ电脑管家下载",
    "qmsetting.exe": "QQ电脑管家设置",
    "nvcplui.exe": "NVIDIA 控制面板",
    "nvidia overlay.exe": "NVIDIA 覆盖层",
    "wallpaperui.exe": "Wallpaper Engine",
    "gamebar.exe": "Xbox Game Bar",
    "gamebarpresencewriter.exe": "Xbox Game Bar",
    # 游戏
    "wegame.exe": "WeGame",
    "wegamesetup.exe": "WeGame 安装包",
    "wegameminiloader.exe": "WeGame",
    "ace-helper.exe": "ACE 反作弊",
    "aimlab_tb.exe": "Aim Lab",
    "assettocorsaarxapplet.exe": "Assetto Corsa",
    "paradox launcher.exe": "Paradox 启动器",
    "eadesktop.exe": "EA Desktop",
    "epicgameslauncher.exe": "Epic Games",
    "discord.exe": "Discord",
    "telegram.exe": "Telegram",
    "marvis.exe": "Marvis",
    "falemon.exe": "Falemon VPN",
    "oopz.exe": "Oopz",
    "uu_ball.exe": "UU 悬浮球",
    "steamsetup (1).exe": "Steam 安装包",
    "potplayersetup64_26.7.1.0.exe": "PotPlayer 安装包",
    "mineradio-2.0.2-setup.exe": "Mineradio 安装包",
    "obsidian-1.13.4.exe": "Obsidian 安装包",
    "clash.verge_2.5.2_x64-setup.exe": "Clash Verge 安装包",
}

# tracker 跳过记录的系统进程
SYSTEM_PROCESSES = {
    "ApplicationFrameHost.exe", "ShellExperienceHost.exe", "sihost.exe",
    "taskhostw.exe", "RuntimeBroker.exe", "backgroundTaskHost.exe",
    "dwm.exe", "conhost.exe", "svchost.exe", "SearchIndexer.exe",
    "SecurityHealthSystray.exe", "ctfmon.exe", "SettingSyncHost.exe",
    "StartMenuExperienceHost.exe", "SearchApp.exe",
}

# viewer 隐藏的系统进程（比 SYSTEM_PROCESSES 多 wscript.exe、viewer.exe 和 tracker.exe）
HIDDEN_PROCESSES = SYSTEM_PROCESSES | {"wscript.exe", "chrono-viewer.exe", "chrono-tracker.exe"}

# 游戏进程识别（"游戏" 筛选按钮使用）。
# 这只是【出厂种子】：新机器第一次启动、自动扫描还没跑出结果时的起点。
# 真正的判定来自 gamedetect.py 从本机扫出来的结果（Windows GameConfigStore +
# 各游戏平台清单），不再依赖这份手填名单 —— 否则换台电脑「游戏」视图就是空的。
GAME_PROCESSES = {
    "VALORANT-Win64-Shipping.exe",
    "ProjectZomboid64.exe",
    "eurotrucks2.exe",
    "Cities2.exe",
    "TruckersMP-Launcher.exe",
    "Plain Craft Launcher 2.exe",
    "StarCitizen.exe",
    "aimlab_tb.exe",
    "assettocorsaarxapplet.exe",
    "komoeumamusume.exe",
    "komoemumamusume.exe",
}

# 游戏平台上但【不是游戏】的已知项（按 app 名 / 安装目录名做小写子串匹配）。
# 存在的意义只是减噪：漏掉了最多多认一个软件，不会导致游戏认不出来。
# 对应地，用户还能在界面上把任意一项否决进 not_games。
NON_GAME_HINTS = {
    "obs studio",
    "wallpaper engine",
    "steamworks common redistributables",
    "steamworks shared",
    "noflash",
    "3dmark",
    "cinebench",
    "blender",
    "aseprite",
    "rpg maker",
    "game maker studio",
    "unity hub",
    "unreal engine",
    "substance painter",
    "substance designer",
    "movavi",
    "davinci resolve",
    "fl studio",
    "ableton",
}


def config_path():
    """chrono_config.json 与数据库同目录（exe 旁）。"""
    if getattr(sys, "frozen", False):
        base = os.path.dirname(sys.executable)
    else:
        base = os.path.dirname(os.path.abspath(__file__))
    return os.path.join(base, CONFIG_FILENAME)


# 采样间隔（秒）：tracker 每隔这么久看一次前台窗口。
# 默认 30；配置文件里写 "poll_interval": 1 就是秒级精度，代价是每秒写一次库。
DEFAULT_POLL_INTERVAL = 30
MIN_POLL_INTERVAL = 1
MAX_POLL_INTERVAL = 300


def clamp_poll_interval(value):
    """把配置里的采样间隔夹到 [1, 300] 秒；非法值一律回默认 30。"""
    try:
        seconds = int(value)
    except (TypeError, ValueError):
        return DEFAULT_POLL_INTERVAL
    return max(MIN_POLL_INTERVAL, min(MAX_POLL_INTERVAL, seconds))


def load_config(strict=False):
    """首次启动时提供默认配置，热重载时交由调用者保留有效配置。"""
    default = {
        "friendly": {k.lower(): v for k, v in FRIENDLY_NAMES.items()},
        "hidden": sorted(HIDDEN_PROCESSES),
        "games": sorted(GAME_PROCESSES),
        "poll_interval": DEFAULT_POLL_INTERVAL,
        "recording": True,
        # gamedetect 用的三个字段：用户否决名单 / 上次扫描时间 / 疑似游戏待确认
        "not_games": [],
        "games_scan_at": 0,
        "game_hints": [],
    }
    try:
        with open(config_path(), "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data.get("recording", True), bool):
            raise ValueError("recording must be a boolean")
        friendly = {str(k).lower(): str(v) for k, v in (data.get("friendly", default["friendly"]) or {}).items()}
        if "hidden" in data and not isinstance(data["hidden"], list):
            raise ValueError("hidden must be a list")
        hidden = [str(p).lower() for p in data.get("hidden", default["hidden"])]
        games = [str(p).lower() for p in (data.get("games", default["games"]) or [])]
        return {
            "friendly": friendly,
            "hidden": hidden,
            "games": games,
            "poll_interval": clamp_poll_interval(data.get("poll_interval")),
            # 「后台记录」开关：viewer 的设置面板写这个字段；缺省=开
            "recording": data.get("recording", True),
            # 用户否决过"这不是游戏"的进程；gamedetect 的规则永远不能翻案
            "not_games": [str(p).lower() for p in (data.get("not_games") or [])],
            # 上次自动扫描的时间戳；0 表示还没扫过，tracker 启动时会扫一次
            "games_scan_at": _safe_int(data.get("games_scan_at")),
            # 疑似游戏：扫出来但没把握，等用户在界面上点一下确认
            "game_hints": [str(p).lower() for p in (data.get("game_hints") or [])],
        }
    except FileNotFoundError:
        if strict:
            raise
        return default
    except (OSError, ValueError, TypeError, AttributeError, KeyError, OverflowError):
        if strict:
            raise
        default["recording"] = False
        return default


def _safe_int(value, fallback=0):
    """配置里的数字字段宽容解析：坏值一律回退，不让它顺着异常处理把进程带崩。"""
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


@contextmanager
def _config_write_lock():
    if os.name != "nt":
        yield  # Chrono's cooperating writer processes are Windows-only.
        return
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
    kernel.CreateMutexW.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.ReleaseMutex.argtypes = (wintypes.HANDLE,)
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    # Also acquired by the Rust viewer, on the same thread that performs the write.
    handle = kernel.CreateMutexW(None, False, r"Local\ChronoConfigWrite")
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        wait = kernel.WaitForSingleObject(handle, 5000)
        if wait == 0x102:
            raise TimeoutError("等待配置写入锁超时")
        if wait not in (0, 0x80):  # WAIT_OBJECT_0, WAIT_ABANDONED
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            yield
        finally:
            kernel.ReleaseMutex(handle)
    finally:
        kernel.CloseHandle(handle)


def edit_config(edit, path=None):
    """在配置锁内重读、修改并原子发布；解析失败时保留原文件。"""
    path = os.path.abspath(path or config_path())
    with _config_write_lock():
        try:
            with open(path, "r", encoding="utf-8") as f:
                target = json.load(f)
        except FileNotFoundError:
            target = {}
        if not isinstance(target, dict):
            raise ValueError("Chrono config must be a JSON object")
        result = edit(target)
        temp = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=os.path.dirname(path),
                                             prefix=".chrono-config-", suffix=".tmp", delete=False) as f:
                temp = f.name
                json.dump(target, f, ensure_ascii=False, indent=2, allow_nan=False)
                f.write("\n")
            os.replace(temp, path)
            temp = None
        finally:
            if temp is not None:
                os.unlink(temp)
        return result


def save_config(cfg, path=None):
    return edit_config(lambda target: target.update(cfg), path)



def config_mtime():
    """配置文件的修改时间；读不到就返回 None。"""
    try:
        return os.stat(config_path()).st_mtime_ns
    except OSError:
        return None


_CONFIG_MTIME = config_mtime()
CONFIG = load_config()
_FRIENDLY_LOOKUP = CONFIG["friendly"].copy()


def reload_config_if_changed():
    """配置文件动过就重读一次，返回 True 表示这次重读了。

    tracker 每轮询调一次，用来让 viewer 的设置面板（"后台记录"开关）秒级生效。
    注意：必须原地更新 CONFIG / _FRIENDLY_LOOKUP 这两个 dict —— tracker.py 是
    `from common import CONFIG, friendly_name`，把模块变量重新赋值成新 dict 那边是看不到的。
    """
    global _CONFIG_MTIME
    m = config_mtime()
    if m is None or m == _CONFIG_MTIME:
        return False
    try:
        fresh = load_config(strict=True)
    except (OSError, ValueError, TypeError, AttributeError, KeyError, OverflowError):
        # 编辑中的无效配置不能让已暂停的界面继续采集。保留其他字段并重试。
        CONFIG["recording"] = False
        return False
    _CONFIG_MTIME = m
    CONFIG.clear()
    CONFIG.update(fresh)
    _FRIENDLY_LOOKUP.clear()
    _FRIENDLY_LOOKUP.update(fresh["friendly"])
    return True

# 常见引擎/版本后缀，去掉后更易读（如 WYDRO-Win64-Shipping -> WYDRO）
_NAME_SUFFIXES = ("-win64-shipping", "-shipping", "-win64", "_x64", "-x64")


def _strip_name_suffix(name):
    low = name.lower()
    for suf in _NAME_SUFFIXES:
        if low.endswith(suf):
            return name[: -len(suf)]
    return name


def friendly_name(process_name):
    label = _FRIENDLY_LOOKUP.get((process_name or "").lower())
    if label:
        return label
    base = process_name[:-4] if (process_name or "").lower().endswith(".exe") else process_name
    base = _strip_name_suffix(base)
    return base.replace("_", " ").replace("-", " ").strip() or process_name
