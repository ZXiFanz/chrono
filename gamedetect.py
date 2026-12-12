"""
chrono 游戏识别 —— 从「这台电脑自己维护的事实」里判断哪些进程是游戏。

为什么不用写死的名单：旧做法是开发者把自己玩过的游戏名手填进 chrono_config.json，
换一台电脑就完全失效（别人的机器上「游戏」视图是空的）。判定必须来自那台电脑
自己就能查到的事实，这里用两档：

  1. Windows GameConfigStore（HKCU\\System\\GameConfigStore\\Children）
     Xbox Game Bar 判断「这是个游戏」的依据，微软云端游戏库在本机落地。
     每台 Windows 都有，不需要任何本地经验。给的是 exe 完整路径，最准。
  2. 游戏平台清单（Steam / Epic / GOG / Ubisoft / EA / 战网）—— 给游戏安装目录，
     目录里枚举出来的 exe 就是游戏 exe。
  3. 名字规律：虚幻引擎打包的 exe 一定带 -Win64-Shipping 后缀。

【为什么不解析开始菜单/桌面快捷方式】试过，砍掉了：快捷方式的目标可以是任何
软件（本机 237 个里有微信、飞书），它根本区分不了"是不是游戏"。本机实测它唯一
能捞到的是 RSI Launcher.exe 一个，却会往 game_hints 里灌进几百条噪声
（C:\\Program Files\\Tencent\\QQNT 这种目录下全是无关 exe）。非平台游戏的正确出路是
全屏运行时信号 + 用户在界面上一键标记，不是靠猜目录。

全程不联网（说明书里承诺过），注册表用标准库 winreg。
"""

import glob
import json
import os
import re

from common import HIDDEN_PROCESSES, NON_GAME_HINTS, SYSTEM_PROCESSES

# 来源标识（写进候选，便于排查"这条是哪儿来的"）
SRC_WINDOWS = "windows"      # GameConfigStore
SRC_PLATFORM = "platform"    # 游戏平台清单

# 来源优先级，数字越小越可信。**先到先得，不能被更差的来源覆盖** —— 本机踩过：
# Project Zomboid 自带一份 JRE，Steam 目录枚举出的 java.exe 会把它标成
# "Project Zomboid"，把 GameConfigStore 里正确的 Minecraft 覆盖掉。
_SOURCE_RANK = {SRC_WINDOWS: 0, SRC_PLATFORM: 1}

# 系统进程 / 明确要被隐藏的进程，一律不当游戏：
# 游戏目录里偶尔会夹带这类名字的 exe，认成游戏在界面上会很荒唐。
_NON_GAME_PROCESS_NAMES = {p.lower() for p in HIDDEN_PROCESSES} | \
                          {p.lower() for p in SYSTEM_PROCESSES}

# 可信度：auto 直接计入游戏；hint 只提示，等用户点一下
CONF_AUTO = "auto"
CONF_HINT = "hint"

# 枚举游戏目录里的 exe 时最多往下钻几层。
# 实测本机 64 个 Steam 游戏目录、深度 3，耗时 1.1 秒 —— 启动时跑一次可以接受。
MAX_EXE_DEPTH = 3

# 这些子目录装的是运行库/安装器，不是游戏本体
SKIP_DIR_NAMES = {
    "_commonredist", "commonredist", "redistributables", "redist", "directx",
    "dotnet", "vcredist", "vc_redist", "__installer", "_installer", "support",
    "installers", "crashreporting", "easyanticheat", "battleye", "anticheat",
}

# 明显不是游戏本体的 exe（卸载器/安装器/崩溃上报/转码工具）
EXE_SKIP_RE = re.compile(
    r"^(unins|uninst|setup|install|vc_?redist|dxsetup|dxwebsetup|dotnet|crashpad"
    r"|crashreport|bugreport|ffmpeg|ffprobe|ovrserver|easyanticheat|beservice)",
    re.IGNORECASE,
)

# 虚幻引擎打包的游戏，exe 一定带这个后缀。真实游戏用，非游戏基本不用 ——
# 精度很高，所以归到 auto。本机实测命中 WYDRO-Win64-Shipping.exe。
UNREAL_SUFFIXES = ("-win64-shipping.exe", "-shipping.exe")

# GameConfigStore 的 ExeParentDirectory 有时是这些泛化名字（真正的名字在别处）
_GENERIC_PARENTS = {
    "java", "bin", "bin64", "win64", "win32", "x64", "x86", "game", "games",
    "live", "public", "engine", "binaries", "system", "app", "application",
}


# ────────────────────────────── 注册表小工具 ──────────────────────────────

def _reg_value(hive, path, *names):
    """读注册表某个值；值不存在 / 没有权限都返回 None，绝不抛异常。"""
    try:
        import winreg
        with winreg.OpenKey(hive, path) as key:
            for name in names:
                try:
                    val, _ = winreg.QueryValueEx(key, name)
                    if val not in (None, ""):
                        return val
                except OSError:
                    continue
    except (ImportError, OSError):
        pass
    return None


def _reg_subkeys(hive, path):
    """列出某个键下的子键名；键不存在返回空列表。"""
    names = []
    try:
        import winreg
        with winreg.OpenKey(hive, path) as root:
            i = 0
            while True:
                try:
                    names.append(winreg.EnumKey(root, i))
                except OSError:
                    break
                i += 1
    except (ImportError, OSError):
        pass
    return names


# ────────────────────────── 来源 1：GameConfigStore ──────────────────────────

def from_gameconfigstore():
    """返回 [(exe名, 显示名, exe全路径)]。

    只认 Type==1（Win32 游戏）且带 MatchedExeFullPath 的条目 —— 没匹配到路径的
    条目拿不到可用的身份，跳过。本机 12 条，抓到 Star Citizen / Minecraft(java) 等。
    """
    import winreg
    out = []
    root_path = r"System\GameConfigStore\Children"
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, root_path) as root:
            i = 0
            while True:
                try:
                    sub = winreg.EnumKey(root, i)
                except OSError:
                    break
                i += 1
                try:
                    with winreg.OpenKey(root, sub) as key:
                        def get(name):
                            try:
                                v, _ = winreg.QueryValueEx(key, name)
                                return v
                            except OSError:
                                return None
                        if get("Type") != 1:
                            continue
                        full = get("MatchedExeFullPath")
                        if not full:
                            continue
                        parent = get("ExeParentDirectory")
                        args = get("Arguments")
                except OSError:
                    continue
                exe = os.path.basename(str(full))
                if not exe.lower().endswith(".exe"):
                    continue
                out.append((exe, _label_for(exe, str(full), parent, args), str(full)))
    except (ImportError, OSError):
        pass
    return out


def _label_for(exe, full_path, parent, args):
    """给一条记录挑个像样的显示名。

    优先 Steam 目录名（`...\\steamapps\\common\\War Thunder\\...` → War Thunder）——
    GameConfigStore 的 ExeParentDirectory 有时是错的（本机把战雷标成了 "Thunder"）。
    再退到 ExeParentDirectory，泛化名（java/bin/...）不用。
    java/javaw 这种通用宿主改用启动参数（本机是 Arguments=minecraft）。
    """
    low = full_path.lower().replace("/", "\\")
    marker = "\\steamapps\\common\\"
    if marker in low:
        tail = full_path.replace("/", "\\").split(marker, 1)[1]
        first = tail.split("\\", 1)[0]
        if first:
            return first
    if parent and str(parent).lower() not in _GENERIC_PARENTS:
        return str(parent)
    stem = exe[:-4] if exe.lower().endswith(".exe") else exe
    if stem.lower() in ("java", "javaw") and args and not str(args).startswith("-"):
        return str(args).strip().title()
    return stem


# ─────────────────────────── 来源 2：游戏平台清单 ───────────────────────────

def _vdf_values(text, key):
    """从 VDF 文本里抠出某个键的所有字符串值（Steam 的 libraryfolders.vdf 用）。

    只认 `"key"  "value"` 这一种形式，不写完整 VDF 解析器 —— 我们只要
    path / name / installdir 三个键，多余的结构用不上。
    """
    vals = []
    for m in re.finditer(r'"' + re.escape(key) + r'"\s+"([^"]*)"', text):
        vals.append(m.group(1).replace("\\\\", "\\"))
    return vals


def from_steam():
    """返回 [(安装目录, 游戏名)]。注册表找 Steam 根 → 所有库 → appmanifest。"""
    import winreg
    out = []
    root = _reg_value(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam", "SteamPath")
    if not root:
        root = _reg_value(winreg.HKEY_LOCAL_MACHINE,
                          r"SOFTWARE\WOW6432Node\Valve\Steam", "InstallPath")
    if not root:
        return out
    root = os.path.normpath(str(root))
    libs = [root]
    vdf = os.path.join(root, "steamapps", "libraryfolders.vdf")
    try:
        with open(vdf, "r", encoding="utf-8", errors="ignore") as f:
            libs += [os.path.normpath(p) for p in _vdf_values(f.read(), "path")]
    except OSError:
        pass
    seen = set()
    for lib in libs:
        key = os.path.normcase(lib)
        if key in seen:
            continue
        seen.add(key)
        sa = os.path.join(lib, "steamapps")
        for acf in glob.glob(os.path.join(sa, "appmanifest_*.acf")):
            try:
                with open(acf, "r", encoding="utf-8", errors="ignore") as f:
                    text = f.read()
            except OSError:
                continue
            name = (_vdf_values(text, "name") or [""])[0]
            installdir = (_vdf_values(text, "installdir") or [""])[0]
            if installdir:
                out.append((os.path.join(sa, "common", installdir), name or installdir))
    return out


def from_epic():
    """返回 [(安装目录, 游戏名)]。Epic 的清单是 JSON，直接读。"""
    out = []
    base = os.environ.get("ProgramData") or r"C:\ProgramData"
    for item in glob.glob(os.path.join(base, "Epic", "EpicGamesLauncher",
                                      "Data", "Manifests", "*.item")):
        try:
            with open(item, "r", encoding="utf-8-sig", errors="ignore") as f:
                data = json.load(f)
        except (OSError, ValueError):
            continue
        loc = data.get("InstallLocation")
        if loc and os.path.isdir(loc):
            out.append((loc, data.get("DisplayName") or os.path.basename(loc)))
    return out


def from_other_launchers():
    """GOG / Ubisoft / EA / 战网 —— 都能从注册表拿到安装目录。

    注意：这四个平台本机一个都没装，路径与值名是按各平台公开的写法写的，
    并且对多个候选值名做容错；拿不到就安静跳过（不会影响其它来源）。
    """
    import winreg
    out = []
    specs = [
        # (根路径, 值名候选列表)
        (r"SOFTWARE\WOW6432Node\GOG.com\Games", ("path", "PATH")),
        (r"SOFTWARE\GOG.com\Games", ("path", "PATH")),
        (r"SOFTWARE\WOW6432Node\Ubisoft\Launcher\Installs", ("InstallDir",)),
        (r"SOFTWARE\WOW6432Node\Electronic Arts\EA Games", ("Install Dir", "InstallDir")),
        (r"SOFTWARE\Electronic Arts\EA Games", ("Install Dir", "InstallDir")),
        (r"SOFTWARE\WOW6432Node\Blizzard Entertainment", ("InstallPath",)),
    ]
    for root_path, value_names in specs:
        for sub in _reg_subkeys(winreg.HKEY_LOCAL_MACHINE, root_path):
            full = os.path.join(root_path, sub)
            loc = _reg_value(winreg.HKEY_LOCAL_MACHINE, full, *value_names)
            if not loc:
                continue
            loc = os.path.normpath(str(loc))
            if not os.path.isdir(loc):
                continue
            name = _reg_value(winreg.HKEY_LOCAL_MACHINE, full, "gameName", "DisplayName")
            out.append((loc, str(name or sub)))
    return out


def platform_games():
    """合并所有平台的 (目录, 名字)。"""
    out = []
    for fn in (from_steam, from_epic, from_other_launchers):
        try:
            out += fn()
        except Exception:
            # 某个平台解析炸了不能拖垮整次扫描
            continue
    return out


# ───────────────────────────── 目录里枚举 exe ─────────────────────────────

def iter_exes(root, max_depth=MAX_EXE_DEPTH):
    """枚举目录下的 exe，边遍历边剪枝（不进入运行库目录、不超深度）。"""
    root = os.path.abspath(root)
    base_depth = root.rstrip("\\").count("\\")
    for dirpath, dirnames, filenames in os.walk(root):
        if dirpath.rstrip("\\").count("\\") - base_depth >= max_depth:
            dirnames[:] = []
        else:
            dirnames[:] = [d for d in dirnames if d.lower() not in SKIP_DIR_NAMES]
        for fn in filenames:
            if fn.lower().endswith(".exe") and not EXE_SKIP_RE.match(fn):
                yield os.path.join(dirpath, fn)


def _norm_name(name):
    """归一化名字再比对：空格/下划线/点/连字符一律等价。

    踩过：NON_GAME_HINTS 里写的是 "wallpaper engine"，而 Steam 的安装目录叫
    `wallpaper_engine`，不归一化就漏排了。
    """
    return re.sub(r"[\s._\-]+", " ", (name or "").lower()).strip()


_NON_GAME_HINTS_NORM = tuple(_norm_name(h) for h in NON_GAME_HINTS)


def _is_non_game(name):
    """平台上的软件（OBS / Wallpaper Engine …）不算游戏。只做减噪，宁可少排不可误排。"""
    low = _norm_name(name)
    return any(hint in low for hint in _NON_GAME_HINTS_NORM)


# ─────────────────────────────── 扫描主入口 ───────────────────────────────

def scan():
    """扫一遍本机，返回 {exe名小写: {label, source, confidence, path}}。

    这只是【候选表】，不等于游戏名单 —— 哪些算数由 merge_into_config() 按
    "库里真的跑过哪些进程" 来定。
    """
    found = {}

    def add(exe, label, source, confidence, path=None):
        if not exe:
            return
        key = exe.lower()
        if _is_non_game(label) or _is_non_game(os.path.basename(path or "")):
            return
        if key in _NON_GAME_PROCESS_NAMES:
            return
        cur = found.get(key)
        if cur is not None and _SOURCE_RANK.get(cur["source"], 9) <= _SOURCE_RANK.get(source, 9):
            return  # 已有同等或更可靠的来源，先到先得
        found[key] = {"label": label or exe[:-4], "source": source,
                      "confidence": confidence, "path": path}

    # 来源 1：exe 完整路径，最准
    for exe, label, path in from_gameconfigstore():
        add(exe, label, SRC_WINDOWS, CONF_AUTO, path)

    # 来源 2：游戏安装目录 → 目录里的 exe
    for game_dir, label in platform_games():
        if not os.path.isdir(game_dir):
            continue
        for exe_path in iter_exes(game_dir):
            add(os.path.basename(exe_path), label, SRC_PLATFORM, CONF_AUTO, exe_path)

    return found


def classify(process_name, found, not_games=()):
    """判定一个进程：'game' | 'hint' | 'no'。

    优先级（先命中先定）：
      1. not_games —— 用户否决过，任何规则都不能翻案
      2. 扫描结果里是 auto 来源 → game
      3. 扫描结果里是 hint 来源 → hint
      4. 虚幻引擎后缀 → game（精度高，本机实测只命中真游戏）
      5. 其余 → no
    """
    low = (process_name or "").lower()
    if not low:
        return "no"
    if low in {str(x).lower() for x in not_games}:
        return "no"
    hit = found.get(low)
    if hit:
        return "game" if hit["confidence"] == CONF_AUTO else "hint"
    if low.endswith(UNREAL_SUFFIXES):
        return "game"
    return "no"


def merge_into_config(cfg, found, observed=(), now=None):
    """按【库里实际出现过的进程】判定并并进配置。只追加，绝不删改用户已有的条目。

    为什么必须限定在 observed 上：候选是目录枚举出来的，本机光 Steam 目录就有 83 个
    exe，其中绝大多数从没运行过（含各游戏自带的辅助 exe）。把它们全塞进 games，
    名单会膨胀、游戏时长口径也会失真。判定只对"这台机器真的跑过的进程"做。

    返回 (cfg, added, hinted)：
      added  —— 本次自动加进 games 的进程名（小写）
      hinted —— 疑似、只写进 game_hints 等用户确认的进程名（小写）
    """
    import time as _time
    games = {str(x).lower() for x in (cfg.get("games") or [])}
    not_games = {str(x).lower() for x in (cfg.get("not_games") or [])}
    hints = {str(x).lower() for x in (cfg.get("game_hints") or [])}
    friendly = dict(cfg.get("friendly") or {})
    friendly_keys = {key.lower() for key in friendly}

    added, hinted = [], []
    for name in sorted({str(x).lower() for x in observed if x}):
        verdict = classify(name, found, not_games)
        if verdict == "game":
            if name not in games:
                games.add(name)
                hints.discard(name)  # 升成正式游戏，撤掉疑似标记
                added.append(name)
                info = found.get(name)
                if name not in friendly_keys and info and info.get("label"):
                    friendly[name] = info["label"]
        elif verdict == "hint":
            if name not in games and name not in hints:
                hints.add(name)
                hinted.append(name)

    cfg["games"] = sorted(games)
    if added:
        cfg["friendly"] = friendly
    cfg["game_hints"] = sorted(hints)
    cfg["games_scan_at"] = int(now if now is not None else _time.time())
    return cfg, added, hinted
