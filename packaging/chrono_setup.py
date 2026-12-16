"""Current-user installer for the Chrono release payload.

界面：Windows 11 Fluent 风的浅色安装向导（纯 Tk，无第三方依赖）。
逻辑与之前一致：新装/升级、保留记录、快捷方式、后台线程执行、可重试。
"""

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
VERSION = 'v0.1.5.1'


# ---------------------------------------------------------------- 配色与尺寸
BG = '#ffffff'
HEADER_BG = '#f7f7f9'
HEADER_LINE = '#e6e6ea'
FOOTER_BG = '#fafafa'
INK = '#1b1b1f'
INK_SOFT = '#414141'
MUTED = '#6b6b70'
FAINT = '#8a8a8e'
LINE = '#e6e6ea'
FIELD_LINE = '#c9c9cf'
CARD = '#f7f7f9'
ACCENT = '#0f6cbd'
ACCENT_HOVER = '#115ea3'
ACCENT_PRESS = '#0b4f86'
ACCENT_SOFT = '#eff6fc'
ACCENT_SOFT_LINE = '#cfe4f7'
DISABLED_BG = '#e8e8ec'
DISABLED_FG = '#9a9aa0'

UI = 'Microsoft YaHei UI'


def rounded(canvas, x1, y1, x2, y2, r, **kwargs):
    """在 Canvas 上画圆角矩形（用平滑多边形近似，Fluent 那种 4~8px 圆角）。"""
    r = min(r, (x2 - x1) / 2, (y2 - y1) / 2)
    points = [
        x1 + r, y1, x2 - r, y1, x2, y1, x2, y1 + r, x2, y2 - r, x2, y2,
        x2 - r, y2, x1 + r, y2, x1, y2, x1, y2 - r, x1, y1 + r, x1, y1,
    ]
    return canvas.create_polygon(points, smooth=True, **kwargs)


class RoundButton(tk.Canvas):
    """Fluent 风格按钮：主按钮实心强调色，次按钮白底细边框。"""

    def __init__(self, parent, text, command, *, primary=True, width=132, height=36, font_size=10):
        super().__init__(parent, width=width, height=height, highlightthickness=0,
                         bd=0, bg=parent['bg'], takefocus=False)
        self._text = text
        self._command = command
        self._primary = primary
        self._btn_w, self._btn_h = width, height
        self._font = tkfont.Font(family=UI, size=font_size, weight='bold' if primary else 'normal')
        self._enabled = True
        self._hover = False
        self._pressed = False
        self.bind('<Enter>', lambda e: self._set(hover=True))
        self.bind('<Leave>', lambda e: self._set(hover=False))
        self.bind('<ButtonPress-1>', self._on_press)
        self.bind('<ButtonRelease-1>', self._on_release)
        self.bind('<Return>', lambda e: self.invoke())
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
        elif self._primary:
            fill = ACCENT_PRESS if self._pressed else ACCENT_HOVER if self._hover else ACCENT
            border, fg = fill, '#ffffff'
        else:
            fill = '#f2f2f5' if (self._pressed or self._hover) else '#ffffff'
            border, fg = FIELD_LINE, INK_SOFT
        rounded(self, 0.5, 0.5, self._btn_w - 0.5, self._btn_h - 0.5, 6, fill=fill, outline=border, width=1)
        self.create_text(self._btn_w / 2, self._btn_h / 2 + 0.5, text=self._text, fill=fg, font=self._font)


class CheckRow(tk.Frame):
    """Fluent 风格勾选行：18px 圆角方块 + 文字，整行可点。"""

    BOX = 18

    def __init__(self, parent, text, variable, font_size=10):
        super().__init__(parent, bg=BG)
        self.variable = variable
        self._font = tkfont.Font(family=UI, size=font_size)
        self._label = tk.Label(self, text=text, bg=BG, fg=INK_SOFT, font=self._font, anchor='w')
        self._label.grid(row=0, column=1, sticky='w', padx=(10, 0))
        self._canvas = tk.Canvas(self, width=self.BOX, height=self.BOX, highlightthickness=0,
                                 bd=0, bg=BG, takefocus=True, cursor='hand2')
        self._canvas.grid(row=0, column=0)
        for widget in (self._canvas, self._label):
            widget.bind('<Button-1>', lambda e: self.toggle())
        self._canvas.bind('<Return>', lambda e: self.toggle())
        self._canvas.bind('<space>', lambda e: self.toggle())
        self._canvas.bind('<FocusIn>', lambda e: self._draw(focus=True))
        self._canvas.bind('<FocusOut>', lambda e: self._draw(focus=False))
        self._enabled = True
        self.variable.trace_add('write', lambda *_: self._draw())
        self._draw()

    def toggle(self):
        if self._enabled:
            self.variable.set(not self.variable.get())

    def set_enabled(self, enabled):
        self._enabled = enabled
        self._label.configure(fg=INK_SOFT if enabled else DISABLED_FG,
                              cursor='' if enabled else 'arrow')
        self._canvas.configure(cursor='hand2' if enabled else 'arrow')
        self._draw()

    def _draw(self, focus=False):
        self._canvas.delete('all')
        on = bool(self.variable.get())
        if not self._enabled:
            fill, border = ('#f0f0f3', '#d6d6da') if not on else ('#c9c9cf', '#c9c9cf')
        elif on:
            fill, border = ACCENT, ACCENT
        else:
            fill, border = '#ffffff', (ACCENT if focus else FAINT)
        rounded(self._canvas, 1, 1, self.BOX - 1, self.BOX - 1, 4, fill=fill, outline=border, width=1.4)
        if on:
            self._canvas.create_line(4.5, 9.5, 7.8, 13, 13.5, 5.5, fill='#ffffff', width=1.8,
                                     capstyle='round', joinstyle='round')
        if focus:
            self._canvas.create_rectangle(0, 0, self.BOX, self.BOX, outline=ACCENT, width=1)


class ProgressBar(tk.Canvas):
    """不确定进度：一条淡底槽里跑一段强调色，比 ttk 默认样式干净。"""

    def __init__(self, parent, width=560, height=4):
        super().__init__(parent, width=width, height=height, highlightthickness=0, bd=0, bg=BG)
        self._bar_h = height
        self._bar_w = width
        self._offset = 0.0
        self._job = None
        self._running = False
        self._draw(slot_only=True)

    def _draw(self, slot_only=False):
        self.delete('all')
        rounded(self, 0, 0, self._bar_w, self._bar_h, self._bar_h / 2, fill='#ececf1', outline='#ececf1')
        if slot_only or not self._running:
            return
        seg = self._bar_w * 0.28
        x = -seg + (self._bar_w + seg) * self._offset
        rounded(self, max(0, x), 0, min(self._bar_w, x + seg), self._bar_h, self._bar_h / 2,
                fill=ACCENT, outline=ACCENT)

    def _tick(self):
        if not self._running:
            return
        self._offset = (self._offset + 0.02) % 1.0
        self._draw()
        self._job = self.after(16, self._tick)

    def start(self):
        if self._running:
            return
        self._running = True
        self._tick()

    def stop(self):
        self._running = False
        if self._job:
            self.after_cancel(self._job)
            self._job = None
        self._draw(slot_only=True)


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


def create_link(link, exe):
    owner = link_target(link)
    if link.exists() and owner != exe:
        return False
    link.parent.mkdir(parents=True, exist_ok=True)
    script = ('$ErrorActionPreference = "Stop"; $ws = New-Object -ComObject WScript.Shell; '
              '$shortcut = $ws.CreateShortcut($env:CHRONO_LINK); '
              '$shortcut.TargetPath = $env:CHRONO_EXE; '
              '$shortcut.WorkingDirectory = [IO.Path]::GetDirectoryName($env:CHRONO_EXE); $shortcut.Save()')
    powershell('-Command', script, paths={'CHRONO_LINK': str(link), 'CHRONO_EXE': str(exe)})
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


def install(target, payload=PAYLOAD):
    """Install or upgrade binaries. Return whether this was a new installation."""
    if not target.is_absolute() or target == Path(target.anchor):
        raise ValueError('请选择磁盘下的文件夹。')
    required = (TRACKER, VIEWER, CONFIG, 'WebView2Loader.dll', 'update.ps1', 'uninstall.ps1', 'uninstall.bat')
    if not all((payload / name).is_file() for name in required):
        raise ValueError('安装文件不完整，请重新获取安装包。')
    if target.is_dir() and is_installation(target):
        powershell('-ExecutionPolicy', 'Bypass', '-File', str(payload / 'update.ps1'),
                   '-ChronoPath', str(target))
        return False
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        raise ValueError('请选择空文件夹，或包含 Chrono 两个程序的原安装目录。')
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.chrono-setup-', dir=target.parent) as temporary:
        stage = Path(temporary) / 'Chrono'
        stage.mkdir()
        for file in payload.iterdir():
            if file.name != 'update.ps1':
                shutil.copy2(file, stage / file.name)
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


def main():
    programs = Path(os.environ['APPDATA']) / 'Microsoft/Windows/Start Menu/Programs'
    startup = programs / 'Startup/ChronoTracker.lnk'

    root = tk.Tk()
    root.title('Chrono 安装')
    root.configure(background=BG)
    root.resizable(True, False)
    width = 620
    root.minsize(width, 0)
    root.columnconfigure(0, weight=1)

    directory = tk.StringVar(value=str(default_dir(startup)))
    autostart = tk.BooleanVar(value=True)
    desktop = tk.BooleanVar(value=True)
    launch = tk.BooleanVar(value=True)
    status = tk.StringVar(value='')
    mode = tk.StringVar(value='')
    hint = tk.StringVar(value='')
    done = False
    busy = False

    title_font = tkfont.Font(family=UI, size=17, weight='bold')
    sub_font = tkfont.Font(family=UI, size=10)
    body_font = tkfont.Font(family=UI, size=10)
    label_font = tkfont.Font(family=UI, size=9, weight='bold')
    small_font = tkfont.Font(family=UI, size=9)

    # ---------- 顶部品牌区 ----------
    header = tk.Frame(root, bg=HEADER_BG)
    header.grid(row=0, column=0, sticky='ew')
    header.columnconfigure(0, weight=1)

    tk.Label(header, text='Chrono 安装程序', bg=HEADER_BG, fg=INK, font=title_font, anchor='w').grid(
        row=0, column=0, sticky='sw', padx=(24, 0), pady=(20, 0))
    tk.Label(header, text='屏幕时间记录与统计', bg=HEADER_BG, fg=MUTED, font=sub_font, anchor='w').grid(
        row=1, column=0, sticky='nw', padx=(24, 0), pady=(2, 18))
    tk.Frame(root, bg=HEADER_LINE, height=1).grid(row=1, column=0, sticky='ew')

    # ---------- 主体 ----------
    body = tk.Frame(root, bg=BG)
    body.grid(row=2, column=0, sticky='nsew', padx=24, pady=(16, 0))
    body.columnconfigure(0, weight=1)
    root.rowconfigure(2, weight=1)

    pill = tk.Canvas(body, height=26, highlightthickness=0, bd=0, bg=BG)
    pill.grid(row=0, column=0, sticky='w')
    pill_text = pill.create_text(12, 13, text='', anchor='w', font=(UI, 9, 'bold'), fill=ACCENT)
    rounded(pill, 0.5, 0.5, 120, 25.5, 13, fill=ACCENT_SOFT, outline=ACCENT_SOFT_LINE, width=1, tags='pill')
    pill.tag_lower('pill')

    tk.Label(body, textvariable=hint, bg=BG, fg=MUTED, font=small_font, anchor='w',
             justify='left', wraplength=556).grid(row=1, column=0, sticky='w', pady=(8, 14))

    tk.Label(body, text='安装目录', bg=BG, fg=INK, font=label_font, anchor='w').grid(row=2, column=0, sticky='w')

    path_row = tk.Frame(body, bg=BG)
    path_row.grid(row=3, column=0, sticky='ew', pady=(6, 0))
    path_row.columnconfigure(0, weight=1)
    path_entry = tk.Entry(path_row, textvariable=directory, font=body_font, bd=0, relief='flat',
                          bg='#ffffff', fg=INK, insertbackground=INK, highlightthickness=1,
                          highlightbackground=FIELD_LINE, highlightcolor=ACCENT)
    path_entry.grid(row=0, column=0, sticky='ew', ipady=7, ipadx=8)
    browse_button = tk.Button(path_row, text='浏览…', command=lambda: browse(), font=body_font,
                             bg='#f5f5f7', activebackground='#ebebf0', fg=INK_SOFT,
                             activeforeground=INK, bd=0, relief='flat', highlightthickness=0,
                             padx=18, cursor='hand2')
    browse_button.grid(row=0, column=1, padx=(8, 0), ipady=6)

    tk.Frame(body, bg=LINE, height=1).grid(row=4, column=0, sticky='ew', pady=(14, 14))

    startup_option = CheckRow(body, '登录 Windows 后开始记录', autostart)
    desktop_option = CheckRow(body, '创建桌面快捷方式', desktop)
    launch_option = CheckRow(body, '完成后打开 Chrono', launch)
    startup_option.grid(row=5, column=0, sticky='w', pady=(0, 8))
    desktop_option.grid(row=6, column=0, sticky='w', pady=(0, 8))
    launch_option.grid(row=7, column=0, sticky='w')

    progress = ProgressBar(body, width=556, height=4)
    progress.grid(row=8, column=0, sticky='ew', pady=(14, 0))
    progress.grid_remove()

    # ---------- 底部 ----------
    tk.Frame(root, bg=LINE, height=1).grid(row=3, column=0, sticky='ew', pady=(16, 0))
    footer = tk.Frame(root, bg=FOOTER_BG)
    footer.grid(row=4, column=0, sticky='ew')
    footer.columnconfigure(0, weight=1)
    tk.Label(footer, text=f'{VERSION} · 使用记录保存在安装目录，卸载不会删除',
             bg=FOOTER_BG, fg=FAINT, font=small_font, anchor='w').grid(
        row=0, column=0, sticky='w', padx=(24, 0), pady=(10, 12))
    tk.Label(footer, textvariable=status, bg=FOOTER_BG, fg=MUTED, font=small_font, anchor='e',
             justify='right', wraplength=320).grid(row=0, column=1, sticky='e', padx=(12, 12), pady=(10, 12))
    button = RoundButton(footer, '安装 Chrono', lambda: apply(), primary=True, width=148, height=36)
    button.grid(row=0, column=2, sticky='e', padx=(0, 24), pady=(10, 12))

    def browse():
        picked = filedialog.askdirectory(parent=root, initialdir=directory.get())
        if picked:
            directory.set(picked)

    def set_busy(running):
        """Freeze the form while the worker runs; also swallow the close request."""
        nonlocal busy
        busy = running
        button.set_enabled(not running)
        browse_button.configure(state="normal" if not running else "disabled",
                                bg="#f5f5f7" if not running else "#f0f0f3",
                                fg=INK_SOFT if not running else DISABLED_FG)
        path_entry.configure(state="normal" if not running else "disabled",
                             disabledbackground="#f4f4f7", disabledforeground=DISABLED_FG)
        for widget in controls:
            widget.set_enabled(not running)
        if running:
            button.configure_text('处理中…')
            progress.grid()
            progress.start()
            root.configure(cursor='watch')
            root.protocol('WM_DELETE_WINDOW', lambda: None)
        else:
            progress.stop()
            progress.grid_remove()
            root.configure(cursor='')
            root.protocol('WM_DELETE_WINDOW', root.destroy)
            refresh_mode()

    def work(target, options, results):
        """Every slow step. Runs off the Tk thread and never touches a widget."""
        try:
            fresh = install(target)
        except subprocess.CalledProcessError as exc:
            detail = (exc.stderr or exc.stdout or b'').decode('utf-8', errors='replace').strip()
            results.put(('update', detail))
            return
        except (OSError, ValueError) as exc:
            results.put(('install', str(exc)))
            return
        notes = []
        results.put(('progress', '正在设置快捷方式…'))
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
        for link, exe in links:
            label = '开机启动' if link == startup else f'{link.parent.name} 快捷方式'
            try:
                if not create_link(link, exe):
                    notes.append(f'{label}已被另一份安装使用，原设置已保留。')
            except (OSError, ValueError, subprocess.SubprocessError):
                notes.append(f'{label}设置失败。')
        try:
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, APP_KEY) as key:
                winreg.SetValueEx(key, 'InstallDir', 0, winreg.REG_SZ, str(target))
        except OSError:
            notes.append('未能保存安装位置，下次升级请手动选择目录。')
        if options['launch']:
            results.put(('progress', '正在打开 Chrono…'))
            try:
                subprocess.Popen([str(target / VIEWER)], cwd=target)
            except OSError:
                notes.append('打开失败，请手动运行目录中的 chrono-viewer.exe。')
        results.put(('done', target, notes, fresh))

    def await_result(results):
        """Main thread only: poll the worker, then report and restore the form."""
        nonlocal done
        try:
            outcome = results.get_nowait()
        except queue.Empty:
            root.after(60, lambda: await_result(results))
            return
        if outcome[0] == 'progress':
            status.set(outcome[1])
            root.after(60, lambda: await_result(results))
            return
        set_busy(False)
        if outcome[0] == 'update':
            status.set('升级未完成，可以重试。')
            messagebox.showerror('升级未完成', outcome[1] or '请关闭此目录的 Chrono 查看器，再重试。', parent=root)
        elif outcome[0] == 'install':
            status.set('安装未完成，可以重试。')
            messagebox.showerror('安装未完成', outcome[1], parent=root)
        else:
            done = True
            set_pill('安装完成' if outcome[3] else '升级完成')
            hint.set(str(outcome[1]))
            status.set('\n'.join(outcome[2]) or 'Chrono 已准备好。')
            for widget in controls:
                widget.set_enabled(False)
            button.set_enabled(True)
            button.configure_text('完成')
            button.set_command(root.destroy)
            button.focus_set()

    def apply():
        if busy or done or not button.enabled:
            return
        selected = directory.get().strip().strip('"')
        if not selected or not Path(selected).is_absolute():
            messagebox.showerror('请选择安装目录', '请输入完整的文件夹路径。', parent=root)
            return
        try:
            target = Path(selected).resolve()
        except (OSError, ValueError) as exc:
            messagebox.showerror('安装目录无效', str(exc), parent=root)
            return
        upgrading = is_installation(target)
        options = {'desktop': desktop.get(), 'autostart': autostart.get(), 'launch': launch.get()}
        results = queue.Queue()

        def run():
            try:
                with setup_lock(target):
                    work(target, options, results)
            except Exception as exc:  # never leave the form frozen on a surprise
                results.put(('install', str(exc)))

        set_busy(True)
        status.set('正在升级 Chrono…' if upgrading else '正在安装 Chrono…')
        try:
            threading.Thread(target=run, daemon=True).start()
        except RuntimeError as exc:
            results.put(('install', str(exc)))
        await_result(results)

    def set_pill(text):
        pill.itemconfigure(pill_text, text=text)
        bounds = pill.bbox(pill_text)
        right = (bounds[2] + 13) if bounds else 120
        pill.configure(width=int(right) + 2)
        pill.delete("pill")
        rounded(pill, 0.5, 0.5, right, 25.5, 13, fill=ACCENT_SOFT, outline=ACCENT_SOFT_LINE, width=1, tags="pill")
        pill.tag_lower("pill")

    def refresh_mode(*_):
        if done or not button._enabled:
            return
        path = Path(directory.get().strip().strip('"'))
        upgrading = path.is_absolute() and is_installation(path)
        set_pill(f'检测到现有安装 · {VERSION}' if upgrading else f'新安装 · {VERSION}')
        hint.set('升级会保留使用记录、设置和开机启动选项。' if upgrading
                 else '选择安装目录，并设置快捷方式和开机启动。')
        if upgrading:
            startup_option.grid_remove()
        else:
            startup_option.grid()
        button.configure_text('升级并保留记录' if upgrading else '安装 Chrono')

    controls = (startup_option, desktop_option, launch_option)
    directory.trace_add('write', refresh_mode)
    refresh_mode()
    root.bind('<Return>', lambda event: button.invoke())
    root.after(0, root.focus_set)
    root.mainloop()


if __name__ == '__main__':
    main()
