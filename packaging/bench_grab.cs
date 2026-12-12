// 量"抓一帧桌面 → 缩到 1/4 → 转成 RGBA"这一段在 Rust 侧的开销。
// 和 capture.rs 的 grab() 同一套 Win32 调用（GetDC/CreateCompatibleDC/CreateDIBSection/
// SetStretchBltMode/StretchBlt + 逐像素 BGR→RGBA），所以在同一台机器上数值可比。
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public class GrabBench
{
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] static extern int SetStretchBltMode(IntPtr dc, int mode);
    [DllImport("gdi32.dll")] static extern bool StretchBlt(IntPtr dd, int dx, int dy, int dw, int dh,
        IntPtr sd, int sx, int sy, int sw, int sh, int rop);

    const int SRCCOPY = 0x00CC0020;
    const int HALFTONE = 4;
    const int BI_RGB = 0;

    [StructLayout(LayoutKind.Sequential)]
    struct BITMAPINFOHEADER
    {
        public int biSize, biWidth, biHeight;
        public short biPlanes, biBitCount;
        public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant;
    }

    [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFOHEADER bmi,
        int usage, out IntPtr bits, IntPtr section, int offset);

    public static string Run(int div, int iters)
    {
        int sw = GetSystemMetrics(0), sh = GetSystemMetrics(1);
        int nw = (sw + div - 1) / div, nh = (sh + div - 1) / div;
        var times = new double[iters];
        long bytes = 0;
        for (int k = 0; k < iters; k++)
        {
            var sw2 = Stopwatch.StartNew();
            IntPtr screen = GetDC(IntPtr.Zero);
            IntPtr mem = CreateCompatibleDC(screen);
            var bmi = new BITMAPINFOHEADER
            {
                biSize = Marshal.SizeOf(typeof(BITMAPINFOHEADER)),
                biWidth = nw, biHeight = -nh, biPlanes = 1, biBitCount = 32, biCompression = BI_RGB
            };
            IntPtr bits;
            IntPtr dib = CreateDIBSection(mem, ref bmi, 0, out bits, IntPtr.Zero, 0);
            IntPtr old = SelectObject(mem, dib);
            SetStretchBltMode(mem, HALFTONE);
            StretchBlt(mem, 0, 0, nw, nh, screen, 0, 0, sw, sh, SRCCOPY);
            // 逐像素 BGR→RGBA（和 capture.rs 里那段循环等价）
            int n = nw * nh;
            byte[] outBuf = new byte[n * 4];
            byte[] src = new byte[n * 4];
            Marshal.Copy(bits, src, 0, src.Length);
            for (int i = 0; i < n; i++)
            {
                int o = i * 4;
                outBuf[o] = src[o + 2];
                outBuf[o + 1] = src[o + 1];
                outBuf[o + 2] = src[o];
                outBuf[o + 3] = 255;
            }
            bytes = outBuf.Length;
            SelectObject(mem, old);
            DeleteObject(dib);
            DeleteDC(mem);
            ReleaseDC(IntPtr.Zero, screen);
            sw2.Stop();
            times[k] = sw2.Elapsed.TotalMilliseconds;
            GC.KeepAlive(outBuf);
        }
        double min = double.MaxValue, max = 0, sum = 0;
        foreach (var t in times) { min = Math.Min(min, t); max = Math.Max(max, t); sum += t; }
        return string.Format("分辨率 {0}x{1} → {2}x{3}（1/{4}），{5} 次：平均 {6:F1} ms，最快 {7:F1} ms，最慢 {8:F1} ms，像素 {9} KB",
            sw, sh, nw, nh, div, iters, sum / iters, min, max, bytes / 1024);
    }
}
