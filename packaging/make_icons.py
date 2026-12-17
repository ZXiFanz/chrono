"""Rebuild white halo icons with 8x supersampling.

Developer utility only. Requires Microsoft Edge and the playwright Python package.
The packaged app uses the checked-in assets without running this script.
"""
import base64
from pathlib import Path
import struct

from playwright.sync_api import sync_playwright

ICONS = Path(__file__).resolve().parents[1] / "tauri-viewer" / "src-tauri" / "icons"
# tauri-codegen 2.6.3 uses the first ICO entry for the Windows runtime icon.
SIZES = (256, 16, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 80, 96, 128, 144, 192)

# Small sizes keep four cardinal marks and a heavier stroke.
TRAY = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="15" fill="#050509" stroke="#44475a"/><circle cx="16" cy="16" r="13.6" fill="none" stroke="white" stroke-width="2.6"/><circle cx="16" cy="6.5" r="1.25" fill="white" transform="rotate(0 16 16)"/><circle cx="16" cy="6.5" r="1.25" fill="white" transform="rotate(90 16 16)"/><circle cx="16" cy="6.5" r="1.25" fill="white" transform="rotate(180 16 16)"/><circle cx="16" cy="6.5" r="1.25" fill="white" transform="rotate(270 16 16)"/><g stroke-width="3" stroke-linecap="round"><path d="M10 12.5L16 16" stroke="white"/><path d="M16 16L23 12" stroke="#697bff"/></g></svg>"""
TASKBAR = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="15" fill="#050509" stroke="#44475a"/><circle cx="16" cy="16" r="15" fill="none" stroke="white" stroke-width=".75"/><circle cx="16" cy="16" r="12.6" fill="none" stroke="white" stroke-width="1.9"/><circle cx="16" cy="6.5" r="1.25" fill="white" transform="rotate(0 16 16)"/><circle cx="16" cy="6.5" r="1.25" fill="white" transform="rotate(90 16 16)"/><circle cx="16" cy="6.5" r="1.25" fill="white" transform="rotate(180 16 16)"/><circle cx="16" cy="6.5" r="1.25" fill="white" transform="rotate(270 16 16)"/><g stroke-width="3" stroke-linecap="round"><path d="M10 12.5L16 16" stroke="white"/><path d="M16 16L23 12" stroke="#697bff"/></g></svg>"""
DESKTOP = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="-500 -500 1000 1000" width="1000" height="1000">
<title>Chrono · 白色光环</title>
<defs>
<radialGradient id="halo">
<stop offset=".70" stop-color="white" stop-opacity="0"/>
<stop offset=".77" stop-color="white" stop-opacity=".22"/>
<stop offset=".804" stop-color="white" stop-opacity="1"/>
<stop offset=".84" stop-color="white" stop-opacity=".48"/>
<stop offset=".90" stop-color="white" stop-opacity=".17"/>
<stop offset="1" stop-color="white" stop-opacity="0"/>
</radialGradient>
</defs>
<circle r="402" fill="#000"/>
<circle r="500" fill="url(#halo)"/>
<g fill="none" stroke="white">
<circle id="outer" r="402" stroke-width="18"/>
<circle id="inner" r="347" stroke-width="36"/>
</g>
<g id="ticks" fill="white">
<circle cy="-286" r="29" transform="rotate(0)"/>
<circle cy="-286" r="15" transform="rotate(30)"/>
<circle cy="-286" r="15" transform="rotate(60)"/>
<circle cy="-286" r="29" transform="rotate(90)"/>
<circle cy="-286" r="15" transform="rotate(120)"/>
<circle cy="-286" r="15" transform="rotate(150)"/>
<circle cy="-286" r="29" transform="rotate(180)"/>
<circle cy="-286" r="15" transform="rotate(210)"/>
<circle cy="-286" r="15" transform="rotate(240)"/>
<circle cy="-286" r="29" transform="rotate(270)"/>
<circle cy="-286" r="15" transform="rotate(300)"/>
<circle cy="-286" r="15" transform="rotate(330)"/>
</g>
<g stroke-linecap="round">
<path d="M0 0 V-165" transform="rotate(-60)" stroke="white" stroke-width="50"/>
<path d="M0 0 V-228" transform="rotate(60)" stroke="#6177ff" stroke-width="44"/>
</g>
<circle r="34" fill="#6177ff"/>
</svg>"""

RENDER = """async ([svg, n]) => {
    const w = n * 8;
    const img = new Image();
    svg = svg.replace(' width="1000" height="1000"', '');
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
        svg.replace('<svg ', '<svg width="' + w + '" height="' + w + '" '));
    await img.decode();
    const large = document.createElement('canvas');
    large.width = large.height = w;
    large.getContext('2d').drawImage(img, 0, 0, w, w);
    const output = document.createElement('canvas');
    output.width = output.height = n;
    const ctx = output.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(large, 0, 0, n, n);
    return output.toDataURL().split(',')[1];
}"""


def main():
    images = {}
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        page = browser.new_page()
        for n in SIZES:
            source = TRAY if n == 16 else TASKBAR if n < 48 else DESKTOP
            images[n] = base64.b64decode(page.evaluate(RENDER, [source, n]))
        browser.close()

    # A Windows ICO directory can reference individual lossless PNG payloads.
    header = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    for n, data in images.items():
        size = 0 if n == 256 else n
        header += struct.pack("<4BHHII", size, size, 0, 0, 1, 32, len(data), offset)
        offset += len(data)

    ICONS.mkdir(parents=True, exist_ok=True)
    (ICONS / "icon.ico").write_bytes(header + b"".join(images.values()))
    for n, name in [(32, "32x32.png"), (128, "128x128.png"), (256, "128x128@2x.png")]:
        (ICONS / name).write_bytes(images[n])


if __name__ == "__main__":
    main()
