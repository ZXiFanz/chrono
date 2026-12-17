"""Current-user Chrono installer with a native map clock."""
from contextlib import contextmanager
import ctypes
import hashlib
import os
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import tkinter as tk
from tkinter import filedialog, font as tkfont, messagebox
import winreg


PAYLOAD = Path(getattr(sys, '_MEIPASS', Path(__file__).parent)) / 'payload'
TRACKER = 'chrono-tracker.exe'
VIEWER = 'chrono-viewer.exe'
CONFIG = 'chrono_config.json'
APP_KEY = r'Software\Chrono'
VERSION = 'v0.1.6'


BG = '#080a12'
INK = '#f7f8ff'
INK_SOFT = '#c8d2ec'
MUTED = '#b4bacb'
LINE = '#383c4c'
CARD = '#1b2336'
ACCENT = '#5673de'
ACCENT_HOVER = '#6583ed'
ACCENT_PRESS = '#4868d9'
DISABLED_BG = '#1d2842'
DISABLED_FG = '#b9ceff'
UI = 'Microsoft YaHei UI'


def dark_caption(root):
    # Keep the OS caption for native dragging, minimization and Alt+F4.
    try:
        hwnd = ctypes.c_void_p(int(root.wm_frame(), 0))
        # A fully transparent monochrome icon keeps the native caption intact.
        user = ctypes.windll.user32
        user.CreateIcon.restype = ctypes.c_void_p
        icon = user.CreateIcon(None, 16, 16, 1, 1, b'\xff' * 32, bytes(32))
        if icon:
            user.SendMessageW(hwnd, 0x0080, 0, ctypes.c_void_p(icon))  # WM_SETICON, ICON_SMALL
        for attr,value in ((20,1),(35,0x120a08)):
            param = ctypes.c_int(value)
            ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd,attr,ctypes.byref(param),4)
    except (AttributeError,OSError,TypeError,ValueError):
        pass


def rounded(canvas, x1, y1, x2, y2, r, **kwargs):
    """在 Canvas 上画圆角矩形（用平滑多边形近似，Fluent 那种 4~8px 圆角）。"""
    r = min(r, (x2 - x1) / 2, (y2 - y1) / 2)
    points = [
        x1 + r, y1, x2 - r, y1, x2, y1, x2, y1 + r, x2, y2 - r, x2, y2,
        x2 - r, y2, x1 + r, y2, x1, y2, x1, y2 - r, x1, y1 + r, x1, y1,
    ]
    return canvas.create_polygon(points, smooth=True, **kwargs)


class RoundButton(tk.Canvas):
    """键盘和鼠标都可操作的主按钮。"""

    def __init__(self, parent, text, command, *, width=132, height=36, font_size=10):
        super().__init__(parent, width=width, height=height, highlightthickness=0,
                         bd=0, bg=parent['bg'], takefocus=True)
        self._text = text
        self._command = command
        self._btn_w, self._btn_h = width, height
        self._font = tkfont.Font(family=UI, size=font_size, weight='bold')
        self._enabled = True
        self.configure(cursor='hand2')
        self._hover = False
        self._pressed = False
        self.bind('<Enter>', lambda e: self._set(hover=True))
        self.bind('<Leave>', lambda e: self._set(hover=False))
        self.bind('<ButtonPress-1>', self._on_press)
        self.bind('<ButtonRelease-1>', self._on_release)
        self.bind('<Return>', lambda e: self.invoke() or "break")
        self.bind('<space>', lambda e: self.invoke())
        self.bind('<FocusIn>', lambda e: self._draw())
        self.bind('<FocusOut>', lambda e: self._draw())
        self._draw()

    def _set(self, **kw):
        for key, value in kw.items():
            setattr(self, '_' + key, value)
        self._draw()

    def _on_press(self, _event):
        if not self._enabled:
            return
        self._pressed = True
        self.focus_set()
        self._draw()

    def _on_release(self, _event):
        if not self._enabled:
            return
        was = self._pressed
        self._pressed = False
        self._draw()
        if was and self._hover:
            self.invoke()

    @property
    def enabled(self):
        return self._enabled

    def set_command(self, command):
        self._command = command

    def invoke(self):
        if self._enabled and self._command:
            self._command()

    def configure_text(self, text):
        self._text = text
        self._draw()

    def set_enabled(self, enabled):
        self._enabled = enabled
        self.configure(cursor='hand2' if enabled else 'arrow')
        self._draw()

    def _draw(self):
        self.delete('all')
        if not self._enabled:
            fill, border, fg = DISABLED_BG, DISABLED_BG, DISABLED_FG
        else:
            fill = ACCENT_PRESS if self._pressed else ACCENT_HOVER if self._hover else ACCENT
            border, fg = fill, '#ffffff'
        if self._enabled and self.focus_get() is self:
            border = '#a3b7ff'
        rounded(self, 1, 1, self._btn_w - 2, self._btn_h - 2, 6, fill=fill, outline=border, width=1)
        self.create_text(self._btn_w / 2, self._btn_h / 2 + 0.5, text=self._text, fill=fg, font=self._font)


def powershell(*args, paths=None):
    system = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    return subprocess.run(
        [str(system), '-NoProfile', '-NonInteractive', *args],
        env={**os.environ, **(paths or {})}, capture_output=True,
        creationflags=subprocess.CREATE_NO_WINDOW, check=True,
    ).stdout


def link_target(link):
    if not link.is_file():
        return None
    script = ('[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
              '$ws = New-Object -ComObject WScript.Shell; '
              '$ws.CreateShortcut($env:CHRONO_LINK).TargetPath')
    raw = powershell('-Command', script, paths={'CHRONO_LINK': str(link)}).decode('utf-8-sig').strip()
    return Path(raw) if raw else None


def stale_viewer_link(link, owner, exe):
    # Only reclaim a missing viewer on a mounted local fixed volume.
    if (link.name != 'Chrono 屏幕时间.lnk' or exe.name != VIEWER or not owner
            or owner.name.lower() != VIEWER or not owner.is_absolute()
            or len(owner.drive) != 2 or '..' in owner.parts
            or ctypes.windll.kernel32.GetDriveTypeW(owner.anchor) != 3):
        return False
    owner.parents[-1].stat()  # An inaccessible root is not a missing executable.
    for path in [*reversed(owner.parents[:-1]), owner]:
        try:
            if path.lstat().st_file_attributes & 0x400:  # FILE_ATTRIBUTE_REPARSE_POINT
                return False
        except FileNotFoundError as error:
            return error.winerror in (2, 3)
    return False


ICON_SOURCE = (Path(sys._MEIPASS) / 'icon.ico' if hasattr(sys, '_MEIPASS') else
               Path(__file__).resolve().parents[1] / 'tauri-viewer/src-tauri/icons/icon.ico')


def shortcut_icon(exe):
    """Publish an immutable per-artwork icon beside the installed viewer."""
    if exe.name != VIEWER:
        return exe
    try:
        data = ICON_SOURCE.read_bytes()
        if not data.startswith(bytes((0, 0, 1, 0))):
            return exe
        icon = exe.with_name('chrono-' + hashlib.sha256(data).hexdigest()[:16] + '.ico')
        try:
            info = icon.lstat()
        except FileNotFoundError:
            # Windows rename never replaces an existing destination.
            with tempfile.TemporaryDirectory(dir=exe.parent, prefix='.chrono-icon-') as work:
                staged = Path(work) / 'icon.ico'
                staged.write_bytes(data)
                staged.rename(icon)
            return icon
        if (not info.st_file_attributes & 0x400 and info.st_size == len(data)
                and icon.is_file() and icon.read_bytes() == data):
            return icon
    except OSError:
        pass
    return exe


def create_link(link, exe):
    owner = link_target(link)
    try:
        info = link.lstat()
    except FileNotFoundError:
        pass
    else:
        if info.st_file_attributes & 0x400 or not link.is_file():
            return False
        if owner != exe and not stale_viewer_link(link, owner, exe):
            return False
    link.parent.mkdir(parents=True, exist_ok=True)
    icon = shortcut_icon(exe)
    script = ('$ErrorActionPreference = "Stop"; $ws = New-Object -ComObject WScript.Shell; '
              '$shortcut = $ws.CreateShortcut($env:CHRONO_LINK); '
              '$shortcut.TargetPath = $env:CHRONO_EXE; '
              '$shortcut.IconLocation = $env:CHRONO_ICON + ",0"; '
              '$shortcut.WorkingDirectory = [IO.Path]::GetDirectoryName($env:CHRONO_EXE); $shortcut.Save()')
    powershell('-Command', script, paths={'CHRONO_LINK': str(link), 'CHRONO_EXE': str(exe), 'CHRONO_ICON': str(icon)})
    for path in (icon, link):
        ctypes.windll.shell32.SHChangeNotify(0x2000, 0x3005, str(path), None)  # UPDATEITEM, PATHW | FLUSHNOWAIT
    return True


def is_installation(target):
    return (target / TRACKER).is_file() and (target / VIEWER).is_file()


@contextmanager
def setup_lock(target):
    """Hold the named handle for the entire wizard job, including shortcuts and launch."""
    path = os.path.normcase(str(target.resolve()))
    name = 'Global\\ChronoSetup-' + hashlib.sha256(path.encode('utf-8')).hexdigest()
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateMutexW
    create.argtypes = (ctypes.c_void_p, ctypes.c_int, ctypes.c_wchar_p)
    create.restype = ctypes.c_void_p
    # The handle's lifetime is the lock. Never wait or take ownership.
    ctypes.set_last_error(0)
    handle = create(None, False, name)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
            raise ValueError('该目录已有安装任务，请等待完成后重试。')
        yield
    finally:
        kernel.CloseHandle(ctypes.c_void_p(handle))


def install(target, payload=PAYLOAD, progress=None):
    """Install or upgrade binaries. Return whether this was a new installation."""
    if not target.is_absolute() or target == Path(target.anchor):
        raise ValueError('请选择磁盘下的文件夹。')
    required = (TRACKER, VIEWER, CONFIG, 'WebView2Loader.dll', 'update.ps1', 'uninstall.ps1', 'uninstall.bat')
    if not all((payload / name).is_file() for name in required):
        raise ValueError('安装文件不完整，请重新获取安装包。')
    if progress:
        progress(10, '已检查安装文件')
    if target.is_dir() and is_installation(target):
        if progress:
            progress(20, '正在校验并升级')
        powershell('-ExecutionPolicy', 'Bypass', '-File', str(payload / 'update.ps1'),
                   '-ChronoPath', str(target))
        return False
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        raise ValueError('请选择空文件夹，或包含 Chrono 两个程序的原安装目录。')
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.chrono-setup-', dir=target.parent) as temporary:
        stage = Path(temporary) / 'Chrono'
        stage.mkdir()
        files = [file for file in payload.iterdir() if file.name != 'update.ps1']
        total = sum(file.stat().st_size for file in files)
        copied = 0
        for file in files:
            dest = stage / file.name
            shutil.copy2(file, dest)
            if hashlib.sha256(dest.read_bytes()).digest() != hashlib.sha256(file.read_bytes()).digest():
                raise ValueError(f'文件复制校验失败：{file.name}')
            copied += file.stat().st_size
            if progress:
                progress(10 + 50*copied//max(1,total), '正在校验文件')
        if target.exists():
            target.rmdir()  # Only remove an empty user-selected directory.
        stage.rename(target)
    return True


def default_dir(startup):
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, APP_KEY) as key:
            previous = Path(winreg.QueryValueEx(key, 'InstallDir')[0])
        if previous.is_absolute() and is_installation(previous):
            return previous
    except (OSError, ValueError, TypeError):
        pass
    for link, expected in (
        (startup, TRACKER),
        (startup.parent.parent / 'Chrono 屏幕时间.lnk', VIEWER),
    ):
        try:
            executable = link_target(link)
            if executable and executable.name.lower() == expected and is_installation(executable.parent):
                return executable.parent
        except (OSError, subprocess.SubprocessError):
            pass
    return Path(os.environ['LOCALAPPDATA']) / 'Programs/Chrono'


def create_clock(parent, scale):
    from setup_art import MapClock
    enabled = ctypes.c_int(1)
    ctypes.windll.user32.SystemParametersInfoW(0x1042, 0, ctypes.byref(enabled), 0)
    return MapClock(parent, scale, bool(enabled.value))


def display_scale(root):
    try:
        dpi = ctypes.windll.user32.GetDpiForSystem()
    except AttributeError:
        dpi = 96
    return min(dpi/96, (root.winfo_screenwidth()-24)/700,
               (root.winfo_screenheight()-90)/408)


def main():
    programs = Path(os.environ['APPDATA']) / 'Microsoft/Windows/Start Menu/Programs'
    startup = programs / 'Startup/ChronoTracker.lnk'
    root = tk.Tk()
    root.withdraw()
    root.title(f'CHRONO     /     SETUP {VERSION}')
    root.configure(bg=BG)
    root.resizable(False, False)
    scale = display_scale(root)

    def px(n):
        return round(n*scale)

    def font(n, bold=False, family=UI):
        return (family, -px(n), 'bold' if bold else 'normal')

    root.geometry(f'{px(700)}x{px(408)}')
    directory = tk.StringVar(value=str(default_dir(startup)))
    autostart = tk.BooleanVar(value=True)
    desktop = tk.BooleanVar(value=True)
    launch = tk.BooleanVar(value=True)
    done = busy = False
    home = tk.Frame(root,bg=BG)
    home.place(relwidth=1,relheight=1)
    clock = create_clock(home,scale)
    clock.place(x=0,y=px(4))
    tk.Frame(home,bg=LINE).place(x=px(28), y=px(246),width=px(644),height=1)
    tk.Label(home,text='CHRONO',fg=INK,bg=BG,font=font(38,True,'Segoe UI')).place(
        x=px(26),y=px(260))
    slogan = tk.Label(home,text='世界很大，时间是你的。',fg=INK,bg=BG,font=font(16,True))
    slogan.place(x=px(26),y=px(323))
    info = tk.Label(home,fg=MUTED,bg=BG,font=font(14),anchor='w')
    info.place(x=px(26),y=px(353),width=px(443))
    settings = tk.Frame(root,bg=BG)
    heading = tk.Label(settings,text='安装选项',bg=BG,fg=INK,font=font(23,True))
    heading.place(x=px(26),y=px(21))
    tk.Label(settings,text='安装目录',bg=BG,fg=MUTED,font=font(14)).place(x=px(26),y=px(81))
    path_entry = tk.Entry(settings,textvariable=directory,font=font(14),bg=CARD,fg=INK,
                          insertbackground=INK,relief='flat',highlightthickness=1,
                          highlightbackground=LINE,highlightcolor=ACCENT)
    path_entry.place(x=px(28),y=px(111),width=px(537),height=px(41))

    def secondary(parent,text,command):
        return tk.Button(parent,text=text,command=command,font=font(15),fg=INK_SOFT,bg=BG,
                         activebackground=CARD,activeforeground=INK,relief='flat',bd=0,
                         cursor='hand2',highlightthickness=0)

    def browse():
        picked = filedialog.askdirectory(parent=root,initialdir=directory.get())
        if picked:
            directory.set(picked)

    secondary(settings,'浏览…',browse).place(x=px(580),y=px(111),width=px(92),height=px(41))
    controls = []
    for row,(text,var) in enumerate([('登录 Windows 时自动开始记录',autostart),
                                     ('创建桌面快捷方式',desktop),('完成后打开 Chrono',launch)]):
        cb = tk.Checkbutton(settings,text=text,variable=var,bg=BG,fg=INK,
                            selectcolor=CARD,activebackground=BG,activeforeground=INK,
                            disabledforeground=MUTED,anchor='w',cursor='hand2',font=font(15))
        cb.place(x=px(25),y=px(175+row*40))
        controls.append(cb)
    hint = tk.Label(settings,fg=MUTED,bg=BG,font=font(13),wraplength=px(430),justify='left')
    hint.place(x=px(26),y=px(330))
    saved = None

    def edit():
        nonlocal saved
        if busy or done:
            return
        saved = (directory.get(),autostart.get(),desktop.get(),launch.get())
        home.place_forget()
        settings.place(relwidth=1,relheight=1)
        path_entry.focus_set()
        path_entry.xview_moveto(1)

    def back(save):
        if not settings.winfo_ismapped():
            return
        if save:
            if not selected_path():
                return
        else:
            for v,value in zip((directory,autostart,desktop,launch),saved):
                v.set(value)
        settings.place_forget()
        home.place(relwidth=1,relheight=1)
        button.focus_set()

    secondary(settings,'取消',lambda: back(False)).place(x=px(476),y=px(330),width=px(84),height=px(43))
    save_button = secondary(settings,'确定',lambda: back(True))
    save_button.configure(bg=ACCENT,fg=INK)
    save_button.place(x=px(575),y=px(330),width=px(97),height=px(43))
    more = secondary(home,'安装选项   ›',edit)
    button = RoundButton(home,'立即安装',lambda: apply(),width=px(182),height=px(47),font_size=-px(16))
    button.place(x=px(490),y=px(289))

    def selected_path():
        value = directory.get().strip().strip('"')
        try:
            path = Path(value)
            if not value or not path.is_absolute() or path == Path(path.anchor):
                raise ValueError('请输入完整的文件夹路径。')
            return path.resolve()
        except (OSError,ValueError,RuntimeError) as exc:
            messagebox.showerror('安装目录无效',str(exc),parent=root)
            return None

    def refresh_mode(*_):
        if busy or done:
            return
        path = Path(directory.get().strip().strip('"'))
        try:
            upgrade = path.is_absolute() and is_installation(path)
        except (OSError,ValueError):
            upgrade = False
        controls[0].configure(state='disabled' if upgrade else 'normal',
                              text='保留已有的开机启动设置' if upgrade else '登录 Windows 时自动开始记录')
        hint.configure(text='升级会保留原有使用记录和配置。' if upgrade else '请选择空目录或已有的 Chrono 目录。')
        info.configure(text='已找到 Chrono，升级将保留使用记录和设置。' if upgrade
                       else '记录电脑上的应用使用时长，数据只存本机。')
        more.place(x=px(490),y=px(345),width=px(182),height=px(36))
        button.configure_text('立即升级    →' if upgrade else '立即安装    →')

    def set_busy(running):
        nonlocal busy
        busy = running
        button.set_enabled(not running)
        if running:
            more.place_forget()
            button.configure_text('准备安装文件')
            info.configure(text='正在检查目标目录…')
            root.protocol('WM_DELETE_WINDOW',lambda: None)
            clock.begin()
        else:
            root.protocol('WM_DELETE_WINDOW',root.destroy)
            clock.abort()
            refresh_mode()

    def work(target, options, results):
        """Every slow step. Runs off the Tk thread and never touches a widget."""
        try:
            fresh = install(target, progress=lambda n,text: results.put(('progress',n,text)))
        except subprocess.CalledProcessError as exc:
            detail = (exc.stderr or exc.stdout or b'').decode('utf-8', errors='replace').strip()
            results.put(('update', detail))
            return
        except (OSError, ValueError) as exc:
            results.put(('install', str(exc)))
            return
        notes = []
        results.put(('progress', 64, '正在设置快捷方式'))
        links = [(programs / 'Chrono 屏幕时间.lnk', target / VIEWER)]
        if options['desktop']:
            try:
                raw = powershell('-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetFolderPath("DesktopDirectory")')
                folder = Path(raw.decode('utf-8-sig').strip())
                if not folder.is_absolute():
                    raise ValueError('桌面路径为空')
                links.append((folder / 'Chrono 屏幕时间.lnk', target / VIEWER))
            except (OSError, ValueError, subprocess.SubprocessError):
                notes.append('无法定位桌面，已跳过桌面快捷方式。')
        if fresh and options['autostart']:
            links.append((startup, target / TRACKER))
        for index,(link, exe) in enumerate(links,1):
            label = '开机启动' if link == startup else f'{link.parent.name} 快捷方式'
            try:
                if not create_link(link, exe):
                    notes.append(f'{label}已被另一份安装使用，原设置已保留。')
            except (OSError, ValueError, subprocess.SubprocessError):
                notes.append(f'{label}设置失败。')
            results.put(('progress',64+30*index//len(links),'正在设置快捷方式'))
        try:
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, APP_KEY) as key:
                winreg.SetValueEx(key, 'InstallDir', 0, winreg.REG_SZ, str(target))
        except OSError:
            notes.append('未能保存安装位置，下次升级请手动选择目录。')
        # Do not let a launched viewer cover the final clock transition.
        finished = threading.Event()
        results.put(('committed',finished,not fresh))
        finished.wait(timeout=15)
        if options['launch']:
            try:
                subprocess.Popen([str(target / VIEWER)], cwd=target)
            except OSError:
                notes.append('打开失败，请手动运行目录中的 chrono-viewer.exe。')
        results.put(('done', target, notes, fresh))

    def await_result(results):
        nonlocal done
        while True:
            try:
                outcome = results.get_nowait()
            except queue.Empty:
                root.after(35,lambda: await_result(results))
                return
            kind = outcome[0]
            if kind == 'progress':
                clock.advance(outcome[1])
                button.configure_text(outcome[2])
                info.configure(text='正在处理文件，请勿关闭安装程序。')
                continue
            if kind == 'committed':
                button.configure_text('升级完成' if outcome[2] else '安装完成')
                info.configure(text='安装文件已就绪。')
                clock.finish(outcome[1].set)
                continue
            if kind in ('update','install'):
                set_busy(False)
                messagebox.showerror('升级未完成' if kind=='update' else '安装未完成',
                                     outcome[1] or '请关闭此目录的 Chrono 查看器，再重试。',parent=root)
                return
            done = True
            set_busy(False)
            slogan.configure(text='安装完成' if outcome[3] else '升级完成')
            info.configure(text='Chrono 已准备好。')
            button.configure_text('完成')
            button.set_command(root.destroy)
            button.focus_set()
            if outcome[2]:
                messagebox.showwarning('安装提示','\n'.join(outcome[2]),parent=root)
            return

    def apply():
        if busy or done or not button.enabled:
            return
        target = selected_path()
        if not target:
            return
        options = {'desktop': desktop.get(), 'autostart': autostart.get(), 'launch': launch.get()}
        results = queue.Queue()

        def run():
            try:
                with setup_lock(target):
                    work(target, options, results)
            except Exception as exc:
                results.put(('install',str(exc)))

        set_busy(True)
        try:
            threading.Thread(target=run,daemon=True).start()
        except RuntimeError as exc:
            results.put(('install',str(exc)))
        await_result(results)

    def enter(event):
        if event is None or event.widget is root:
            button.invoke()
        elif event.widget is path_entry:
            back(True)
        elif isinstance(event.widget,tk.Button):
            event.widget.invoke()
        return 'break'

    directory.trace_add('write',refresh_mode)
    refresh_mode()
    root.bind('<Escape>',lambda event: back(False))
    root.bind('<Return>',enter)
    root.update_idletasks()
    root.deiconify()
    dark_caption(root)
    root.after(0,button.focus_set)
    root.mainloop()


if __name__ == '__main__':
    ctypes.windll.user32.SetProcessDPIAware()
    main()

