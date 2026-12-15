#!/usr/bin/env python3
"""design-sheet —— 2560×1600 矢量化设计图纸：Sheet 骨架 + spec.json → HTML / PNG。

依赖：Python 3.10+ 标准库；Chrome 或 Edge 的 headless 模式（出 PNG 用）。

用法：
    python sheet.py spec.json --out out/            # HTML + PNG
    python sheet.py spec.json --out out/ --check    # 先校验 spec，出图后再核 PNG 头
    python sheet.py spec.json --dry-run             # 只校验，不出图
    python sheet.py spec.json --out out/ --svg      # 另存一份独立 .svg

几何走 Python（技能文档里的「逃生口」）：
    from sheet import Sheet, smooth, PALETTE
    s = Sheet(title="…", subtitle="…", tag="图 1 / 4", source="… · Draft")
    s.path(smooth(ridge, baseline=s.ground), fill="rock", stroke="ink", sw=2.2)
    s.save("my-sheet"); s.render("my-sheet")

约定（与项目数据无关的部分只在这里实现一次）：
画布/网格/双框、页眉页脚、原语 rect/line/path/text/label/leader/arrow/dim_h/dim_v、
组合块 panel/table/legend、可选符号包 cave/sinkhole/rift/nest/pad/walk/gas、Chrome 出图。
"""
from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import unicodedata
from io import TextIOWrapper
from pathlib import Path

# ---------------------------------------------------------------- 画布与纸
W, H = 2560, 1600          # 默认图纸尺寸（px == SVG 用户单位，1:1）
MARGIN = 26                # 外框到纸边
GUTTER = 34                # 双框内圈

# 羊皮纸色板：一眼认得出是同一套图，靠的就是这张表
PAPER = "#f3ead8"
PAPER2 = "#efe3cc"
PAPER3 = "#e5d6b8"
INK = "#2f2a24"
INK2 = "#5b5248"
INK3 = "#857868"
RULE = "#8a6a4a"
WASH = "#d9c7a4"
WASH2 = "#c9b48b"
ROCK = "#b9a887"
CAVE = "#cfe0e6"
CAVE2 = "#9fc3cf"
QI = "#4f8fa3"
RED = "#a33a2a"
JADE = "#4f6b4a"
GOLD = "#a67a2a"
NEST = "#5a3d2e"
DIRT = "#9a7a52"
GRID = "#d8c9a8"

PALETTE = {
    "paper": PAPER, "paper2": PAPER2, "paper3": PAPER3,
    "ink": INK, "ink2": INK2, "ink3": INK3,
    "rule": RULE, "wash": WASH, "wash2": WASH2,
    "rock": ROCK, "cave": CAVE, "cave2": CAVE2,
    "qi": QI, "red": RED, "jade": JADE, "gold": GOLD,
    "nest": NEST, "dirt": DIRT, "grid": GRID,
}

# 字体栈：首项跟原来一样（Windows 下出图观感不变），后面接 macOS / Linux 的等价字
FONT = ("Microsoft YaHei, PingFang SC, Noto Sans CJK SC, Hiragino Sans GB, "
        "SimHei, sans-serif")
SERIF = ("SimSun, Songti SC, Noto Serif CJK SC, Microsoft YaHei, serif")

CHROME_ENV = "CHROME"
CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
]
CHROME_WHICH = ["chrome", "google-chrome", "google-chrome-stable", "chromium",
                "chromium-browser", "msedge"]


def find_chrome() -> str:
    """CHROME 环境变量 → 常见安装路径 → PATH。找不到就报怎么设。"""
    env = os.environ.get(CHROME_ENV)
    if env:
        if Path(env).exists():
            return env
        raise RuntimeError(f"{CHROME_ENV} 指向的文件不存在：{env}")
    for p in CHROME_CANDIDATES:
        if Path(p).exists():
            return p
    for name in CHROME_WHICH:
        hit = shutil.which(name)
        if hit:
            return hit
    raise RuntimeError(
        "找不到 Chrome/Edge。设环境变量 CHROME 指向浏览器可执行文件，例如：\n"
        r'  set CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe')


# ---------------------------------------------------------------- 文本
_TAG_MAP = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}


def esc(s) -> str:
    """转义五个 XML 敏感字符（含引号，属性里也能用）。"""
    return "".join(_TAG_MAP.get(ch, ch) for ch in str(s))


def est_width(s: str, size: float) -> float:
    """字宽估算：东亚全宽字符 1.0 em，其余 0.55 em。不引 fontTools。"""
    w = 0.0
    for ch in str(s):
        w += 1.0 if unicodedata.east_asian_width(ch) in ("W", "F") else 0.55
    return w * size


# ---------------------------------------------------------------- 平滑
def smooth(points, tension: float = 1.0, baseline: float | None = None,
           close: bool = True) -> str:
    """Catmull-Rom 过点 → 三次 Bézier 路径。

    points   [[x, y], …]，≥2 点
    baseline 给了就把路径闭合成一块面（山体、洞体包络都用它）；close=False 只走线
    """
    pts = [(float(x), float(y)) for x, y in points]
    if len(pts) < 2:
        x, y = pts[0] if pts else (0.0, 0.0)
        return f"M {x:.1f} {y:.1f} "
    p = [pts[0]] + pts + [pts[-1]]
    d = f"M {pts[0][0]:.1f} {pts[0][1]:.1f} "
    for i in range(1, len(p) - 2):
        p0, p1, p2, p3 = p[i - 1], p[i], p[i + 1], p[i + 2]
        c1 = (p1[0] + (p2[0] - p0[0]) / 6 * tension,
              p1[1] + (p2[1] - p0[1]) / 6 * tension)
        c2 = (p2[0] - (p3[0] - p1[0]) / 6 * tension,
              p2[1] - (p3[1] - p1[1]) / 6 * tension)
        d += (f"C {c1[0]:.1f} {c1[1]:.1f} {c2[0]:.1f} {c2[1]:.1f} "
              f"{p2[0]:.1f} {p2[1]:.1f} ")
    if baseline is not None and close:
        d += (f"L {pts[-1][0]:.1f} {float(baseline):.1f} "
              f"L {pts[0][0]:.1f} {float(baseline):.1f} Z")
    return d


# ---------------------------------------------------------------- 图纸
class Sheet:
    """一张 2560×1600 图纸。构造即画好纸、网格、双框、页眉；页脚由 footer 参数画。"""

    def __init__(self, title, subtitle="", tag="", source="", footer="",
                 footer_right="", w=W, h=H, out_dir="."):
        self.parts: list[str] = []
        self.w, self.h = int(w), int(h)
        self.title = title
        self.subtitle = subtitle
        self.tag = tag
        self.source = source
        self.footer = footer
        self.footer_right = footer_right
        self.out_dir = Path(out_dir)
        self.defs()
        self.frame()
        self.header()
        if footer or footer_right:
            self.foot()

    # ------------------------------------------------------------ 取色
    @staticmethod
    def col(name, default="none") -> str:
        if name is None:
            return default
        return PALETTE.get(str(name).lower(), str(name))

    def add(self, s: str) -> None:
        self.parts.append(s)

    # ------------------------------------------------------------ 原语
    def rect(self, x, y, w, h, fill="none", stroke="none", sw=1.0, rx=0,
             opacity=1.0, dash=None):
        d = f' stroke-dasharray="{dash}"' if dash else ""
        self.add(
            f'<rect x="{float(x):.1f}" y="{float(y):.1f}" width="{float(w):.1f}" '
            f'height="{float(h):.1f}" rx="{rx}" fill="{self.col(fill)}" '
            f'fill-opacity="{opacity}" stroke="{self.col(stroke)}" '
            f'stroke-width="{sw}"{d}/>')

    def line(self, x1, y1, x2, y2, stroke=INK2, sw=1.4, dash=None, opacity=1.0,
             marker=None):
        d = f' stroke-dasharray="{dash}"' if dash else ""
        m = f' marker-end="url(#{marker})"' if marker else ""
        self.add(
            f'<line x1="{float(x1):.1f}" y1="{float(y1):.1f}" '
            f'x2="{float(x2):.1f}" y2="{float(y2):.1f}" '
            f'stroke="{self.col(stroke)}" stroke-width="{sw}" opacity="{opacity}"{d}{m}/>')

    def path(self, d, fill="none", stroke="none", sw=1.4, dash=None,
             opacity=1.0, marker=None):
        ds = f' stroke-dasharray="{dash}"' if dash else ""
        m = f' marker-end="url(#{marker})"' if marker else ""
        self.add(
            f'<path d="{d}" fill="{self.col(fill)}" stroke="{self.col(stroke)}" '
            f'stroke-width="{sw}" opacity="{opacity}" stroke-linejoin="round" '
            f'stroke-linecap="round"{ds}{m}/>')

    def text(self, x, y, s, size=16, fill=INK, anchor="start", weight="normal",
             family=FONT, opacity=1.0, rotate=None, halo=False):
        """halo=True 给文字加纸色描边（paint-order=stroke），压在等高线上也读得清。"""
        t = f' transform="rotate({rotate} {float(x):.1f} {float(y):.1f})"' if rotate is not None else ""
        h = (f' stroke="{PAPER}" stroke-width="5" paint-order="stroke" '
             f'stroke-linejoin="round"') if halo else ""
        self.add(
            f'<text x="{float(x):.1f}" y="{float(y):.1f}" font-family="{family}" '
            f'font-size="{size}" fill="{self.col(fill)}" fill-opacity="{opacity}" '
            f'text-anchor="{anchor}" font-weight="{weight}"{t}{h}>{esc(s)}</text>')

    def label(self, x, y, s, size=16, fill=INK, anchor="start", **kw):
        """带 halo 的 text —— 图上所有标注都用它，别直接 text。"""
        self.text(x, y, s, size=size, fill=fill, anchor=anchor, halo=True, **kw)

    # ------------------------------------------------------------ 标注
    def leader(self, x1, y1, x2, y2, s, anchor="start", size=15, fill=INK2,
               dash="2 3"):
        """引线：虚线拉到目标点，标签落在 (x2, y2)。"""
        self.line(x1, y1, x2, y2, INK3, 0.9, dash=dash)
        self.label(x2, y2, s, size=size, fill=fill, anchor=anchor)

    def arrow(self, x1, y1, x2, y2, color=RED, sw=1.4):
        self.line(x1, y1, x2, y2, color, sw, marker="arrow")

    def dim_h(self, x1, x2, y, s, size=13, color=INK2, above=True):
        """水平尺寸线：两端各一短竖 tic，文字居中。"""
        self.line(x1, y, x2, y, color, 1.0)
        for x in (x1, x2):
            self.line(x, y - 4, x, y + 4, color, 1.0)
        mx = (float(x1) + float(x2)) / 2
        self.label(mx, y - 8 if above else y + 16, s, size=size, fill=color,
                   anchor="middle")

    def dim_v(self, x, y1, y2, s, size=13, color=INK2, side="left"):
        """竖直尺寸线：文字旋转 -90°，贴在线的一侧。"""
        self.line(x, y1, x, y2, color, 1.0)
        for y in (y1, y2):
            self.line(x - 4, y, x + 4, y, color, 1.0)
        my = (float(y1) + float(y2)) / 2
        if side == "left":
            self.label(x - 7, my, s, size=size, fill=color, anchor="end",
                       rotate=-90)
        else:
            self.label(x + 7, my, s, size=size, fill=color, anchor="start",
                       rotate=-90)

    # ------------------------------------------------------------ 组合块
    def panel(self, x, y, w, h, title, lines=None, fill=PAPER2, size=14):
        """面板 + 标题 +（可选）逐行文字。行距 24，首行基线 y+48，左内边距 16。"""
        self.rect(x, y, w, h, fill=fill, stroke=RULE, sw=1.2, rx=4, opacity=0.55)
        self.label(x + 14, y + 26, title, size=18, fill=INK, weight="bold")
        for i, ln in enumerate(lines or []):
            self.text(x + 16, y + 48 + i * 24, ln, size=size, fill=INK2)

    def table(self, x, y, widths, rows, row_h=26, size=14, header=True,
              header_fill=PAPER3):
        """宽表：首行当表头，隔行浅底，竖线只画到列宽累加处。列宽由调用方定，不测量。"""
        total = sum(widths)
        if header:
            self.rect(x, y, total, row_h, fill=header_fill, stroke=RULE, sw=0.8,
                      opacity=0.7)
        for r, row in enumerate(rows):
            ry = y + row_h * r
            zebra = ((r - 1) % 2 == 1) if header else (r % 2 == 1)
            if zebra:
                self.rect(x, ry, total, row_h, fill=PAPER2, stroke="none",
                          opacity=0.5)
            cx = x
            for c, cell in enumerate(row):
                self.text(cx + 7, ry + row_h - 8, cell, size=size,
                          fill=INK if (header and r == 0) else INK2,
                          weight="bold" if (header and r == 0) else "normal")
                cx += widths[c]
        self.line(x, y, x + total, y, RULE, 0.8)
        for r in range(len(rows) + 1):
            self.line(x, y + row_h * r, x + total, y + row_h * r, RULE, 0.5,
                      opacity=0.5)
        cx = x
        for w in widths[:-1]:
            cx += w
            self.line(cx, y, cx, y + row_h * len(rows), RULE, 0.5, opacity=0.5)

    def legend(self, x, y, w, h, title, items, cols=None, row_h=38, size=13):
        """图例：标题条 + 符号列 + 文字。条目放不下时自动分栏（cols 可强制）。"""
        self.panel(x, y, w, h, title)
        avail = max(h - 58, row_h)
        n = len(items)
        if cols is None:
            cols = max(1, math.ceil(n * row_h / avail))
        per_col = max(1, math.ceil(n / cols))
        col_w = (w - 24) / cols
        for i, it in enumerate(items):
            c, r = divmod(i, per_col)
            cx = x + 30 + c * col_w
            cy = y + 46 + r * row_h
            if isinstance(it, dict):
                self.symbol(it.get("symbol"), cx, cy)
                self.label(cx + 26, cy + 4, it.get("label", ""), size=size,
                           fill=INK2)
            else:                              # 允许直接给文字
                self.label(cx, cy + 4, str(it), size=size, fill=INK2)

    # ------------------------------------------------------------ 可选符号包
    # 灵穴词汇的图形；不认识 project 术语的项目可以整段不用。
    SYMBOLS = ("cave", "sinkhole", "rift", "nesta", "nestd", "nest", "pad",
               "walk", "gas")

    def symbol(self, name, cx, cy, scale=1.0):
        """在图例/图上画一个符号，中心 ≈ (cx, cy)，占用 28×16 的框。"""
        if not name:
            return False
        n = str(name).lower()
        if n == "cave":
            self.rect(cx - 14, cy - 12, 28, 16, fill=CAVE, stroke=CAVE2, sw=1,
                      dash="4 3")
        elif n == "sinkhole":
            self.path(f"M {cx - 14:.1f} {cy - 12:.1f} L {cx - 7:.1f} {cy + 4:.1f} "
                      f"L {cx + 7:.1f} {cy + 4:.1f} L {cx + 14:.1f} {cy - 12:.1f} Z",
                      fill="#e8f1f2", stroke=INK2, sw=1)
        elif n == "rift":
            self.path(f"M {cx:.1f} {cy - 14:.1f} l -4 10 l 8 -2 l -4 8",
                      stroke=RED, sw=1.5)
        elif n in ("nesta", "nest"):
            self.nest(cx, cy + 2, active=True, scale=scale)
        elif n == "nestd":
            self.nest(cx, cy + 2, active=False, scale=scale)
        elif n == "pad":
            self.pad(cx, cy - 2, 10)
        elif n == "walk":
            self.line(cx - 14, cy - 2, cx + 14, cy - 2, JADE, 2, dash="6 4")
        elif n == "gas":
            self.gas(cx, cy - 16, cy + 4, 6)
        else:
            return False
        return True

    def nest(self, x, y, active=False, scale=1.0):
        """巢址：拱形；active 填实并加一个红点。"""
        w, h = 16 * scale, 10 * scale
        fill = NEST if active else "none"
        self.path(f"M {x - w / 2:.1f} {y:.1f} "
                  f"Q {x:.1f} {y - h * 1.7:.1f} {x + w / 2:.1f} {y:.1f} Z",
                  fill=fill, stroke=NEST, sw=1.2)
        if active:
            self.add(f'<circle cx="{x:.1f}" cy="{y - 3 * scale:.1f}" '
                     f'r="{2.2 * scale:.1f}" fill="{RED}"/>')

    def pad(self, x, y, s=10, label=None):
        self.rect(x - s / 2, y - s / 2, s, s, fill=GOLD, stroke=INK, sw=0.8,
                  opacity=0.85)
        if label:
            self.label(x + s / 2 + 4, y + 4, label, size=12, fill=GOLD)

    def gas(self, x, y_top, y_bottom, w=10):
        d = (f"M {x - w / 2:.1f} {y_bottom:.1f} "
             f"C {x - w:.1f} {(y_bottom + y_top) / 2:.1f} {x + w:.1f} "
             f"{(y_bottom + 2 * y_top) / 3:.1f} {x:.1f} {y_top:.1f}")
        self.path(d, stroke=QI, sw=2.0, opacity=0.55, dash="4 5")
        for i in range(4):
            yy = y_bottom - (y_bottom - y_top) * (i + 1) / 5
            self.add(f'<circle cx="{x + (12 if i % 2 else -8):.1f}" cy="{yy:.1f}" '
                     f'r="2.2" fill="{QI}" opacity="0.45"/>')

    # ------------------------------------------------------------ 纸、框、页眉
    def defs(self):
        self.add(f'''<defs>
  <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
    <path d="M0,0 L8,4 L0,8 Z" fill="{RED}"/>
  </marker>
  <pattern id="grid" width="100" height="100" patternUnits="userSpaceOnUse">
    <path d="M 100 0 L 0 0 0 100" fill="none" stroke="{GRID}" stroke-width="0.8" opacity="0.35"/>
  </pattern>
  <pattern id="hatchRock" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
    <line x1="0" y1="0" x2="0" y2="10" stroke="{RULE}" stroke-width="1.1" opacity="0.22"/>
  </pattern>
  <pattern id="hatchGround" width="14" height="14" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
    <line x1="0" y1="0" x2="0" y2="14" stroke="{INK3}" stroke-width="0.9" opacity="0.16"/>
  </pattern>
  <pattern id="talus" width="12" height="12" patternUnits="userSpaceOnUse">
    <circle cx="3" cy="4" r="1.4" fill="{INK3}" opacity="0.35"/>
    <circle cx="9" cy="9" r="1.1" fill="{INK3}" opacity="0.28"/>
  </pattern>
  <radialGradient id="qiGlow">
    <stop offset="0" stop-color="{QI}" stop-opacity="0.24"/>
    <stop offset="1" stop-color="{QI}" stop-opacity="0"/>
  </radialGradient>
</defs>''')

    def frame(self):
        self.rect(0, 0, self.w, self.h, fill=PAPER)
        self.rect(0, 0, self.w, self.h, fill="url(#grid)")
        self.rect(MARGIN, MARGIN, self.w - 2 * MARGIN, self.h - 2 * MARGIN,
                  fill="none", stroke=RULE, sw=2.2, opacity=0.55)
        self.rect(GUTTER, GUTTER, self.w - 2 * GUTTER, self.h - 2 * GUTTER,
                  fill="none", stroke=RULE, sw=0.8, opacity=0.35)

    def header(self):
        self.text(80, 82, self.title, size=34, fill=INK, family=SERIF,
                  weight="bold")
        if self.subtitle:
            self.text(80, 118, self.subtitle, size=16, fill=INK2, family=SERIF)
        self.line(80, 134, self.w - 80, 134, RULE, 1.4, opacity=0.6)
        if self.tag:
            self.text(self.w - 80, 78, self.tag, size=14, fill=RED, anchor="end")
        if self.source:
            self.text(self.w - 80, 100, self.source, size=12, fill=INK2,
                      anchor="end")

    def foot(self):
        if self.footer:
            self.text(80, self.h - 60, self.footer, size=14, fill=INK2)
        if self.footer_right:
            self.text(self.w - 80, self.h - 60, self.footer_right, size=14,
                      fill=RED, anchor="end")

    # ------------------------------------------------------------ 出图
    def svg_text(self) -> str:
        return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.w}" '
                f'height="{self.h}" viewBox="0 0 {self.w} {self.h}">'
                + "".join(self.parts) + "</svg>")

    def save(self, stem: str) -> Path:
        """写内联 SVG 的 HTML —— 可编辑源，浏览器直接打开。"""
        html = ('<!doctype html><html><head><meta charset="utf-8">'
                f'<title>{esc(stem)}</title><style>'
                'html,body{margin:0;padding:0;background:' + PAPER +
                ';overflow:hidden;}'
                f'svg{{display:block;width:{self.w}px;height:{self.h}px;}}'
                '</style></head><body>' + self.svg_text() + "</body></html>")
        self.out_dir.mkdir(parents=True, exist_ok=True)
        path = self.out_dir / f"{stem}.html"
        path.write_text(html, encoding="utf-8")
        return path

    def save_svg(self, stem: str) -> Path:
        self.out_dir.mkdir(parents=True, exist_ok=True)
        path = self.out_dir / f"{stem}.svg"
        path.write_text(self.svg_text(), encoding="utf-8")
        return path

    def render(self, stem: str, chrome: str | None = None,
               timeout: int = 120) -> Path:
        """HTML → Chrome headless 截图。尺寸靠 window-size + 固定 svg 宽高，不靠自适应。"""
        html = self.save(stem)
        png = (self.out_dir / f"{stem}.png").resolve()
        exe = chrome or find_chrome()
        cmd = [exe, "--headless=new", "--disable-gpu", "--hide-scrollbars",
               "--force-device-scale-factor=1", f"--window-size={self.w},{self.h}",
               f"--screenshot={png}", html.resolve().as_uri()]
        try:
            subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL,
                           stderr=subprocess.PIPE, timeout=timeout)
        except subprocess.CalledProcessError as e:
            tail = (e.stderr or b"").decode("utf-8", "replace").strip()[-600:]
            raise RuntimeError(f"Chrome 出图失败（exit {e.returncode}）：\n{tail}") from e
        if not png.exists() or png.stat().st_size == 0:
            raise RuntimeError(f"Chrome 没有写出 {png}")
        return png


# ---------------------------------------------------------------- PNG 头
def png_size(path) -> tuple[int, int]:
    """只读 IHDR（不依赖 Pillow）：返回 (宽, 高)。"""
    with open(path, "rb") as f:
        head = f.read(24)
    if len(head) < 24 or head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
        raise ValueError(f"不是 PNG：{path}")
    return struct.unpack(">II", head[16:24])


# ---------------------------------------------------------------- spec.json
REQUIRED = {
    "rect":    ["x", "y", "w", "h"],
    "line":    ["x1", "y1", "x2", "y2"],
    "path":    ["d"],
    "smooth":  ["points"],
    "text":    ["x", "y", "s"],
    "label":   ["x", "y", "s"],
    "leader":  ["x1", "y1", "x2", "y2", "text"],
    "arrow":   ["x1", "y1", "x2", "y2"],
    "dim_h":   ["x1", "x2", "y", "text"],
    "dim_v":   ["x", "y1", "y2", "text"],
    "panel":   ["x", "y", "w", "h", "title"],
    "table":   ["x", "y", "widths", "rows"],
    "legend":  ["x", "y", "w", "h", "title", "items"],
    "symbol":  ["name", "x", "y"],
}

# 只有这些键会被当成绘图参数转发；位置参数（text/name/points…）单独取。
PASSTHROUGH = ("stroke", "sw", "fill", "dash", "opacity", "rx", "size",
               "weight", "family", "anchor", "rotate", "halo", "color",
               "above", "side", "marker")


def sheet_size(spec) -> tuple[int, int]:
    size = spec.get("sheet", {}).get("size") or [W, H]
    return int(size[0]), int(size[1])


def check_spec(spec) -> list[str]:
    """五条里的前四条，纯标准库，不测字体。返回问题清单（空 = 通过）。"""
    errs: list[str] = []
    sw, sh = sheet_size(spec)
    sh_ = spec.get("sheet")
    if not isinstance(sh_, dict) or not sh_.get("title"):
        errs.append("sheet.title 缺失")
    els = spec.get("elements")
    if not isinstance(els, list) or not els:
        errs.append("elements 为空")
        return errs

    for i, el in enumerate(els):
        op = el.get("op") if isinstance(el, dict) else None
        where = f"elements[{i}]" + (f" ({op})" if op else "")
        if op not in REQUIRED:
            errs.append(f"{where}: 未定义的 op")
            continue
        for k in REQUIRED[op]:
            if k not in el:
                errs.append(f"{where}: 缺字段 {k}")

        if op == "table":
            widths, rows = el.get("widths") or [], el.get("rows") or []
            x, size = float(el.get("x", 0)), float(el.get("size", 14))
            total = sum(widths)
            if x + total > sw - 80:
                errs.append(f"{where}: 表宽 {x:.0f}+{total} 越过右边距 {sw - 80}")
            if rows and len(rows[0]) != len(widths):
                errs.append(f"{where}: 首行 {len(rows[0])} 格 vs {len(widths)} 列")
            for r, row in enumerate(rows):
                if len(row) != len(widths):
                    errs.append(f"{where}: 第 {r} 行 {len(row)} 格 vs {len(widths)} 列")
                    continue
                for c, cell in enumerate(row):
                    need = est_width(cell, size) + 14
                    if need > widths[c]:
                        errs.append(f"{where}: 第 {r} 行第 {c} 列文字 "
                                    f"{need:.0f}px > 列宽 {widths[c]}px：{cell!r}")
        elif op == "panel":
            w, h = float(el.get("w", 0)), float(el.get("h", 0))
            size = float(el.get("size", 14))
            lines = el.get("lines") or []
            if lines and 48 + (len(lines) - 1) * 24 + 6 > h:
                errs.append(f"{where}: {len(lines)} 行放不进 h={h:.0f}（行距 24，首行 48）")
            for ln in lines:
                if est_width(ln, size) + 32 > w:
                    errs.append(f"{where}: 行宽 {est_width(ln, size):.0f}px > "
                                f"面板内宽 {w - 32:.0f}px：{ln[:24]!r}…")
        elif op == "legend":
            items = el.get("items") or []
            w, h = float(el.get("w", 0)), float(el.get("h", 0))
            avail = max(h - 58, 38)
            for it in items:
                if isinstance(it, dict):
                    name = it.get("symbol")
                    if name and str(name).lower() not in Sheet.SYMBOLS:
                        errs.append(f"{where}: 未知符号 {name!r}（可选："
                                    f"{', '.join(Sheet.SYMBOLS[:8])}）")
                    if est_width(it.get("label", ""), 13) + 26 + 60 > w:
                        errs.append(f"{where}: 条目文字过长：{it.get('label')!r}")
            cols = el.get("cols") or max(1, math.ceil(len(items) * 38 / avail))
            per_col = max(1, math.ceil(len(items) / cols))
            if per_col * 38 > avail + 1:
                errs.append(f"{where}: {len(items)} 条要 {per_col} 行 × 38px，"
                            f"超过可用高 {avail:.0f}px")
    return errs


def build(spec, out_dir=".", chrome=None, want_svg=False):
    """spec → Sheet → HTML（+可选 SVG）+ PNG。返回 (html, png|None, svg|None)。"""
    meta = dict(spec.get("sheet") or {})
    sw, sh = sheet_size(spec)
    stem = meta.pop("out", None) or "sheet"
    s = Sheet(w=sw, h=sh, out_dir=out_dir,
              title=meta.get("title", ""), subtitle=meta.get("subtitle", ""),
              tag=meta.get("tag", ""), source=meta.get("source", ""),
              footer=meta.get("footer", ""),
              footer_right=meta.get("footer_right", ""))
    for el in spec.get("elements") or []:
        apply_element(s, el)
    html = s.save(stem)
    svg = s.save_svg(stem) if want_svg else None
    png = s.render(stem, chrome=chrome)
    return html, png, svg


def apply_element(s: Sheet, el) -> None:
    """把一个 element 落到图上。"""
    op = el.get("op")
    kw = {k: v for k, v in el.items() if k in PASSTHROUGH}

    if op in ("rect", "line", "path", "text", "label", "leader", "arrow",
              "dim_h", "dim_v", "panel", "table", "legend"):
        if op == "leader":
            s.leader(el["x1"], el["y1"], el["x2"], el["y2"], el["text"], **kw)
        elif op == "dim_h":
            s.dim_h(el["x1"], el["x2"], el["y"], el["text"], **kw)
        elif op == "dim_v":
            s.dim_v(el["x"], el["y1"], el["y2"], el["text"], **kw)
        elif op in ("text", "label"):
            fn = s.text if op == "text" else s.label
            fn(el["x"], el["y"], el["s"], **kw)
        else:
            getattr(s, op)(**{k: v for k, v in el.items() if k != "op"})
    elif op == "smooth":
        d = smooth(el["points"], tension=el.get("tension", 1.0),
                   baseline=el.get("baseline"))
        s.path(d, fill=el.get("fill", "none"), stroke=el.get("stroke", "none"),
               sw=el.get("sw", 1.4), dash=el.get("dash"),
               opacity=el.get("opacity", 1.0), marker=el.get("marker"))
    elif op == "symbol":
        if not s.symbol(el["name"], el["x"], el["y"], el.get("scale", 1.0)):
            raise ValueError(f"未知符号：{el['name']!r}")
    else:
        raise ValueError(f"未定义的 op：{op!r}")


# ---------------------------------------------------------------- CLI
def main(argv=None) -> int:
    # 管道里 Python 会按 locale（cp936）编码，中文到终端就成了花码；统一成 UTF-8。
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, TextIOWrapper):
            with contextlib.suppress(OSError, ValueError):
                stream.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(
        prog="sheet.py", description="spec.json → 2560×1600 设计图纸（HTML + PNG）")
    ap.add_argument("spec", help="输入 JSON 路径")
    ap.add_argument("--out", default="out", help="输出目录（默认 out）")
    ap.add_argument("--check", action="store_true",
                    help="出图前后各校验一次（spec 字段/越界/文字溢出/PNG 尺寸）")
    ap.add_argument("--dry-run", action="store_true", help="只校验 spec，不出图")
    ap.add_argument("--svg", action="store_true", help="另存一份独立 .svg")
    ap.add_argument("--chrome", default=None, help="浏览器可执行文件路径")
    a = ap.parse_args(argv)

    spec = json.loads(Path(a.spec).read_text(encoding="utf-8"))
    errs = check_spec(spec) if (a.check or a.dry_run) else []
    if errs:
        for e in errs:
            print(f"  [不齐] {e}", file=sys.stderr)
        print(f"校验未通过：{len(errs)} 处", file=sys.stderr)
        return 1
    if a.dry_run:
        print("校验通过（未出图）")
        return 0

    try:
        html, png, svg = build(spec, out_dir=a.out, chrome=a.chrome,
                               want_svg=a.svg)
    except (RuntimeError, ValueError) as e:
        print(e, file=sys.stderr)
        return 2

    w, h = png_size(png)
    print(f"html  {html}")
    if svg:
        print(f"svg   {svg}")
    print(f"png   {png}  {w}×{h}  {png.stat().st_size} bytes")
    if a.check:
        sw, sh = sheet_size(spec)
        if (w, h) != (sw, sh):
            print(f"  [不齐] PNG 尺寸 {w}×{h} ≠ 图纸 {sw}×{sh}", file=sys.stderr)
            return 1
        print("校验通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
