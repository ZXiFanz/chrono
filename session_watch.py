"""在隐藏顶层窗口接收本会话的锁屏和电源事件。"""
import ctypes
import logging
import threading
from contextlib import suppress

import win32gui
import win32ts

WM_WTSSESSION_CHANGE = 0x02B1
WTS_SESSION_LOCK, WTS_SESSION_UNLOCK = 7, 8
WM_POWERBROADCAST = 0x0218
PBT_APMSUSPEND = 4
RESUME_EVENTS = (6, 7, 18)  # critical, suspend, automatic
WM_CLOSE = 0x0010
EVENT_SYSTEM_FOREGROUND = 3
_WinEventProc = ctypes.WINFUNCTYPE(
    None, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_long,
    ctypes.c_long, ctypes.c_ulong, ctypes.c_ulong,
)


def _watch_foreground(signal):
    # WINEVENT_OUTOFCONTEXT 在本线程的消息循环回调，不向其他进程注入代码。
    user32 = ctypes.windll.user32
    user32.SetWinEventHook.restype = ctypes.c_void_p
    callback = _WinEventProc(lambda *_: signal.set())
    hook = user32.SetWinEventHook(
        EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, callback, 0, 0, 0)
    if not hook:
        raise ctypes.WinError()
    return hook, callback


def _initial_lock():
    # Windows 10/11 WTSINFOEXW.Data 按 LARGE_INTEGER 的 8 字节边界对齐。
    api = ctypes.windll.wtsapi32
    data = ctypes.c_void_p()
    size = ctypes.c_ulong()
    if not api.WTSQuerySessionInformationW(None, -1, 25, ctypes.byref(data), ctypes.byref(size)):
        return False
    try:
        if size.value < 20:
            return False
        level, _, _, _, flags = (ctypes.c_ulong * 5).from_address(data.value)
        return level == 1 and flags == 0
    finally:
        api.WTSFreeMemory(data)


class SessionWatch:
    def __init__(self):
        self._mutex = threading.Lock()
        self._locked = self._suspended = False
        self._generation = 0
        self._ready = threading.Event()
        # 连续切换合并成一次唤醒，回调不读窗口信息，也不操作 SQLite。
        self.foreground_changed = threading.Event()
        self._closed = threading.Event()
        self._hwnd = None
        self._thread = threading.Thread(target=self._run, name="ChronoSession", daemon=True)

    def start(self):
        try:
            self._thread.start()
            self._ready.wait(2)
        except Exception:
            logging.exception("会话监听未启动，继续轮询")
        return self

    def snapshot(self):
        with self._mutex:
            return self._locked or self._suspended, self._generation

    def _on_message(self, hwnd, msg, event, param):
        if msg == WM_CLOSE:
            win32gui.PostQuitMessage(0)
            return 0
        if msg == WM_WTSSESSION_CHANGE and event in (WTS_SESSION_LOCK, WTS_SESSION_UNLOCK):
            with self._mutex:
                self._locked = event == WTS_SESSION_LOCK
                self._generation += 1
            return 0
        if msg == WM_POWERBROADCAST and (event == PBT_APMSUSPEND or event in RESUME_EVENTS):
            with self._mutex:
                self._suspended = event == PBT_APMSUSPEND
                self._generation += 1
            return 1
        return win32gui.DefWindowProc(hwnd, msg, event, param)

    def _run(self):
        registered = False
        hook = None
        atom = None
        try:
            wc = win32gui.WNDCLASS()
            wc.hInstance = win32gui.GetModuleHandle(None)
            wc.lpszClassName = f"ChronoSession{id(self)}"
            wc.lpfnWndProc = self._on_message
            atom = win32gui.RegisterClass(wc)
            # 消息专用窗口收不到广播。此顶层窗口不设置 WS_VISIBLE。
            self._hwnd = win32gui.CreateWindow(atom, "", 0, 0, 0, 0, 0, 0, 0, wc.hInstance, None)
            try:
                win32ts.WTSRegisterSessionNotification(self._hwnd, 0)
                registered = True
                locked = _initial_lock()
                with self._mutex:
                    self._locked = locked
            except Exception:
                logging.exception("会话状态初始化失败，继续监听电源事件")
            try:
                # 直到结束消息循环才允许释放 callback。
                hook, callback = _watch_foreground(self.foreground_changed)
            except Exception:
                logging.exception("前台切换监听不可用，继续定时采样")
            self._ready.set()
            if not self._closed.is_set():
                win32gui.PumpMessages()
        except Exception:
            logging.exception("会话监听中断，继续轮询")
        finally:
            self._ready.set()
            if hook:
                ctypes.windll.user32.UnhookWinEvent(ctypes.c_void_p(hook))
            hwnd, self._hwnd = self._hwnd, None
            with self._mutex:
                self._locked = self._suspended = False
                self._generation += 1
            with suppress(Exception):
                if registered:
                    win32ts.WTSUnRegisterSessionNotification(hwnd)
            with suppress(Exception):
                if hwnd:
                    win32gui.DestroyWindow(hwnd)
            with suppress(Exception):
                if atom:
                    win32gui.UnregisterClass(wc.lpszClassName, wc.hInstance)

    def close(self):
        self._closed.set()
        try:
            hwnd = self._hwnd
            if hwnd:
                win32gui.PostMessage(hwnd, WM_CLOSE, 0, 0)
            if self._thread.is_alive():
                self._thread.join(2)
        except Exception:
            logging.exception("会话监听退出异常")
