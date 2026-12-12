# -*- coding: utf-8 -*-
"""生成 Chrono 的图标集(圆角方形深色底 + 白色刻度表盘)。

设计稿在 1024 逻辑画布上以 4 倍超采样绘制,再降采样,保证小尺寸边缘干净。
输出到 tauri-viewer/src-tauri/icons/:32x32.png / 128x128.png / 128x128@2x.png / icon.ico

改配色或粗细:调下面的常量,然后重跑本脚本 + 重编 exe。
"""
import math
import os
from PIL import Image, ImageDraw, ImageFilter, ImageOps

HERE = os.path.dirname(os.path.abspath(__file__))
ICONS = os.path.join(HERE, "..", "tauri-viewer", "src-tauri", "icons")

L = 1024            # 逻辑画布
SS = 4              # 超采样倍数
P = L * SS


def u(v):
    return int(round(v * SS))


# --- 配色(与界面 styles.css 的 --accent 一致)---
ACCENT    = (94, 106, 210)      # #5e6ad2
ACCENT_LT = (122, 133, 224)     # #7a85e0
BG_TOP    = (40, 45, 63)
BG_BOT    = (13, 15, 21)
WHITE     = (255, 255, 255)

MARGIN = 0.035 * L              # 圆角方块四周留白
RADIUS = 0.20 * L               # 圆角半径


def rounded_mask():
    m = Image.new("L", (P, P), 0)
    ImageDraw.Draw(m).rounded_rectangle(
        [u(MARGIN), u(MARGIN), P - u(MARGIN), P - u(MARGIN)], radius=u(RADIUS), fill=255)
    return m


def background():
    """上下渐变 + 中心一点靛蓝辉光"""
    g = Image.linear_gradient("L").resize((P, P), Image.BILINEAR)
    top = Image.new("RGBA", (P, P), BG_TOP + (255,))
    bot = Image.new("RGBA", (P, P), BG_BOT + (255,))
    base = Image.composite(top, bot, ImageOps.invert(g))

    glow = Image.new("L", (P, P), 0)
    d = ImageDraw.Draw(glow)
    r = u(360)
    d.ellipse([u(512) - r, u(470) - r, u(512) + r, u(470) + r], fill=78)
    glow = glow.filter(ImageFilter.GaussianBlur(u(170)))
    return Image.composite(Image.new("RGBA", (P, P), ACCENT + (255,)), base, glow)


def dial(cx, cy, ang, length):
    """ang:从 12 点方向顺时针多少度"""
    t = math.radians(ang - 90)
    return (cx + length * math.cos(t), cy + length * math.sin(t))


def capsule(d, p1, p2, w, fill):
    """带圆头的线段"""
    d.line([p1, p2], fill=fill, width=int(w))
    r = w / 2
    for x, y in (p1, p2):
        d.ellipse([x - r, y - r, x + r, y + r], fill=fill)


def draw():
    img = background()
    d = ImageDraw.Draw(img)
    c = u(512)

    # 细环
    r = u(312)
    d.ellipse([c - r, c - r, c + r, c + r], outline=WHITE + (110,), width=u(34))

    # 12 点刻度(3/6/9/12 点更大更亮)
    for i in range(12):
        major = i % 3 == 0
        x, y = dial(c, c, i * 30, u(246))
        rr = u(24) if major else u(14)
        d.ellipse([x - rr, y - rr, x + rr, y + rr],
                  fill=WHITE + ((235 if major else 120),))

    # 指针 10:10,分针用亮靛蓝
    capsule(d, (c, c), dial(c, c, -60, u(138)), u(46), WHITE + (255,))
    capsule(d, (c, c), dial(c, c, 60, u(198)), u(34), ACCENT_LT + (255,))

    dot = u(26)
    d.ellipse([c - dot, c - dot, c + dot, c + dot], fill=ACCENT_LT + (255,))

    big = img.resize((L, L), Image.LANCZOS)
    out = Image.new("RGBA", (L, L), (0, 0, 0, 0))
    out.paste(big, (0, 0), rounded_mask().resize((L, L), Image.LANCZOS))
    return out


def main():
    master = draw()
    outdir = os.path.abspath(ICONS)
    os.makedirs(outdir, exist_ok=True)

    for name, px in (("32x32.png", 32), ("128x128.png", 128), ("128x128@2x.png", 256)):
        master.resize((px, px), Image.LANCZOS).save(os.path.join(outdir, name))

    sizes = [(16, 16), (20, 20), (24, 24), (32, 32), (40, 40),
             (48, 48), (64, 64), (96, 96), (128, 128), (256, 256)]
    master.save(os.path.join(outdir, "icon.ico"), format="ICO", sizes=sizes)

    master.resize((512, 512), Image.LANCZOS).save(os.path.join(HERE, "icon_preview.png"))

    for f in sorted(os.listdir(outdir)):
        p = os.path.join(outdir, f)
        print(f"{f:18} {os.path.getsize(p):>8} bytes")
    print("icon.ico 内含尺寸:", Image.open(os.path.join(outdir, "icon.ico")).ico.sizes())


if __name__ == "__main__":
    main()
