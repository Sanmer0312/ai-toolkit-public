---
name: design-sheet
description: 用 Python 标准库 + Chrome headless 生成 2560×1600 羊皮纸设计图纸（侧视地形剖面、洞体包络、站点表、图例、引线/尺寸标注）：spec.json 声明形状，scripts/sheet.py 出 HTML + PNG。当用户要「设计图纸 / 剖面图 / 侧视图 / 站点表 / 带标注的示意图」，而不是 UI 原型、脑图或插画时使用。触发词：设计图纸、剖面图、侧视图、站点表、设计图、图例、引线标注、dim 标注、design sheet、sheet.py。
---

# design-sheet —— 声明式设计图纸（spec.json → HTML + PNG）

> **在 Claude Code 里**：命令与纪律相同；`python` 换成本机 3.10+ 解释器，浏览器路径用 `$env:CHROME` 设。

真源：`$env:USERPROFILE\.agents\skills\design-sheet\`（`$env:USERPROFILE` 是 PowerShell 的绝对路径写法，即用户主目录，无 cwd 依赖）。
（仓库正本是 `$env:USERPROFILE\Documents\ai-toolkit\public\skills\design-sheet\`，`~\.agents\skills` 与 `~\.claude\skills` 两个 junction 都指向它。改内容改仓库，不要在 junction 下改。）

| 文件 | 作用 |
|---|---|
| `$env:USERPROFILE\.agents\skills\design-sheet\scripts\sheet.py` | 全部实现：Sheet 骨架、Catmull-Rom `smooth`、原语、spec 校验、Chrome 出图 |
| `$env:USERPROFILE\.agents\skills\design-sheet\examples\station.example.json` | 最小样张 spec：面板 + 山体 + 引线 + 尺寸 + 表格 + 图例 |
| `$env:USERPROFILE\.agents\skills\design-sheet\examples\out\station.example.png` | 样张产物（2560×1600，156,139 bytes，2026-12-15 实测） |

依赖只有两样：Python 3.10+ 标准库；Chrome 或 Edge 的 headless 模式。不引 Pillow、不读游戏项目仓库、不联网。

## 1. 何时用

**用**：要一张能读数的图——侧视地形剖面、竖井/洞体包络、带引线与尺寸的示意图、站点/关卡摘录表加图例，并且几何应当由数据决定、能重复生成（改一行 JSON 重跑即可）。

**不用**：

- 要像游戏截图的 **UI 原型 / 按钮素材** → 走 `game-ui-mockup`（生图路线，产出是位图素材）。
- 要 **思维导图 / 大纲** → 走 `mindmap`（Freeplane）。
- 要照片级插画、纹理、概念图 → 走 `image_generate`。

判据一条：图上每条线都应能追到 `elements` 里的一个条目。追不到（或需要「画得像照片」）就不该用这条技能。

## 2. 输入 JSON 契约

顶层两个键，没有第三个：

```json
{
  "sheet": {
    "title": "站点表 · 最小样张",        // 必填，缺了 check 报错
    "subtitle": "2560 × 1600 · 摘录",   // 标题下一行（16px）
    "tag": "图 1 / 4",                  // 右上角红字
    "source": "level-brief.md · Draft", // 右上角小字
    "footer": "读法：…",                // 左下
    "footer_right": "design-sheet",     // 右下（红字）
    "out": "station.example",           // 输出文件 stem，默认 "sheet"
    "size": [2560, 1600]                // 可选，默认就是 2560×1600
  },
  "elements": [ { "op": "panel", "x": 80, "y": 158, "w": 620, "h": 132, "title": "…" } ]
}
```

`elements` 是绘制顺序，后画的压先画的。每个元素按 `op` 分派：

| op | 必填字段 | 可选字段 | 落成 |
|---|---|---|---|
| `rect` | x y w h | fill stroke sw rx opacity dash | 矩形 |
| `line` | x1 y1 x2 y2 | stroke sw dash opacity marker | 直线 |
| `path` | d | fill stroke sw dash opacity marker | 任意 SVG 路径（逃生口） |
| `smooth` | points | tension baseline fill stroke sw dash opacity marker | Catmull-Rom 过点曲线；给 `baseline` 就闭合成面 |
| `text` | x y s | size fill anchor weight family rotate halo opacity | 文字 |
| `label` | x y s | 同 text（halo 恒开） | 带纸色描边的文字 |
| `leader` | x1 y1 x2 y2 text | anchor size fill dash | 虚引线 + 落在终点的标签 |
| `arrow` | x1 y1 x2 y2 | color sw | 带箭头的线 |
| `dim_h` | x1 x2 y text | size color above | 水平尺寸线（两端 tic，文字居中） |
| `dim_v` | x y1 y2 text | size color side | 竖直尺寸线（文字旋转 −90°） |
| `panel` | x y w h title | lines fill size | 面板 + 标题 + 逐行文字 |
| `table` | x y widths rows | row_h size header header_fill | 宽表 |
| `legend` | x y w h title items | cols row_h size | 图例面板 |
| `symbol` | name x y | scale | 符号包里的一个符号 |

**颜色**：`fill` / `stroke` / `color` 认 `PALETTE` 的键——`paper paper2 paper3 ink ink2 ink3 rule wash wash2 rock cave cave2 qi red jade gold nest dirt grid`；其它字符串原样透传（`#rrggbb`、`url(#hatchRock)` 都行）。
**尺寸**：所有坐标是 px，画布左上为原点，与 SVG 用户单位 1:1。
**未知 op / 缺必填字段**：`--check` 报 `[不齐]` 并以 exit 1 退出；不 check 直接出图时由 `apply_element` 抛 `ValueError`（CLI 捕获，exit 2）。
**拼错的可选项**：会被静默丢弃（只有 `PASSTHROUGH` 里的键转发），所以出图后要自己看一眼。

## 3. Sheet 骨架

构造函数即画好三层底：纸色 + 网格 pattern + 双框（外框 26px 边距，内框 34px）。页眉：标题 34px 衬线粗体在 (80, 82)，副标题 16px 在 (80, 118)，一条分隔线在 y=134；`tag` 右对齐 (w−80, 78) 红字，`source` 右对齐 (w−80, 100)。页脚基线 `h−60`，左右各一条。

```python
from sheet import Sheet                 # scripts 目录进 sys.path 后
s = Sheet(title="…", subtitle="…", tag="…", source="…",
          footer="…", footer_right="…", out_dir=str(Path("out").resolve()))
s.panel(80, 158, 620, 132, "竖向公式", lines=["…", "…"])
s.rect(…); s.line(…); s.path(…); s.text(…); s.label(…)
s.leader(…); s.dim_h(…); s.dim_v(…); s.table(…); s.legend(…); s.symbol("cave", x, y)
s.save("stem")        # → stem.html（内联 SVG，浏览器可直接开）
s.render("stem")      # → stem.png（Chrome headless）
```

`Sheet.parts` 是字符串列表，`svg_text()` 拼成完整 `<svg>`；`save_svg()` 另存独立 .svg。

## 4. 布局

画布 2560×1600，**安全内容带** x ∈ [80, w−80]、y ∈ [158, h−90]（页眉线到页脚之间）。技能不做自动布局，坐标全手给；样张的分带可直接抄：

| 带 | y 范围 | 放什么 |
|---|---|---|
| 页眉 | 0–134 | 由 Sheet 构造器画，元素别进 |
| 上带面板 | 158–314 | 2–3 块 `panel`（公式、读法、约束） |
| 主图带 | 320–1070 | 山体/洞体 `smooth` + `symbol` + 引线 + 尺寸 |
| 下带表格 | 1116–1240 | `table`（左边 0–1520），图例可放右侧同带 |
| 右列 | x 1760–2480 | `legend`（1140 起，340 高够 7 条） |

`--check` 只拦三类硬错：表格右缘越过 w−80、面板/表格文字超宽或超高、图例条目放不下。**元素互相重叠不查**，靠出图后人眼/读图自检。

## 5. 引线标注

`leader(x1, y1, x2, y2, text)` 的语义固定：从 (x1,y1) 拉一条 0.9px 虚线到目标点 (x2,y2)，标签**落在 (x2,y2)**，`anchor` 控制往哪边展开——目标在左用 `end`，在右用 `start`，居中用 `middle`。这是图上唯一的标注方式：不要直接 `text` 压在图上，所有文字走 `label`（纸色 halo，压等高线也读得清）。

- 指向「一个点」用 `leader`；指向「一段流程」用 `arrow`；标「一段距离」用 `dim_h` / `dim_v`（两端自动加 tic）。
- 引线终点要落在被标注物上，标签放空白处：两点之间隔着图形时，宁可折一下分成两条 `leader`，也别让标签压在山体填充上。
- 同一张图的引线字号统一（样张用 15px、`ink2`），数量控制在 6 条以内。

## 6. 表格

`table(x, y, widths, rows, row_h=26, size=14)`：`rows[0]` 当表头（粗体、`paper3` 底），隔行 `paper2` 浅底，竖线只画到列宽累加处——**列宽由调用方给，不测量**。

- 每行格数必须等于 `widths` 长度，否则 `--check` 报错。
- 文字宽度按估算核：CJK 1.0 em、其它 0.55 em，加 14px 内边距；`need > widths[c]` 就报。意思很直接：**列宽不够就加宽列或缩短文字**。
- 表格是最容易「看着还行、其实溢出」的块，出图前先 `--dry-run` 过一遍。
- 单元格只放纯字符串；需要换行就拆成两行表行，不做自动折行。

## 7. 图例

`legend(x, y, w, h, title, items, cols=None, row_h=38)` = 一块 `panel` + 符号列 + 文字列。`items` 两种写法：`{"symbol": "cave", "label": "…"}` 或纯字符串（无符号）。条目放不下时按可用高自动分栏，也可以用 `cols` 强制。

符号包（9 个，中心约在 (cx, cy)，占 28×16 框）：

| name | 画什么 |
|---|---|
| `cave` | 虚线空腔（洞体/房间包络） |
| `sinkhole` | 倒梯形天坑 |
| `rift` | 红色折线裂口 |
| `nest` / `nestA` | 巢址·活跃（填实 + 红点） |
| `nestD` | 巢址·休眠（只描边） |
| `pad` | 金色方块（平台/传送点） |
| `walk` | 绿色虚线（可走带） |
| `gas` | 蓝色气柱 + 气泡点 |

名字大小写不敏感（`nestA` → `nesta`）。不在表里的名字：`--check` 报错，直接出图抛 `ValueError`。

## 8. Chrome 出图

`render()` 把内联 SVG 的 HTML 存盘，再调浏览器：

```text
chrome.exe --headless=new --disable-gpu --hide-scrollbars
           --force-device-scale-factor=1 --window-size=W,H
           --screenshot=<绝对路径>.png  file:///…/<stem>.html
```

- 浏览器按序找：`CHROME` 环境变量 → 常见安装路径（Chrome/Edge，Windows 与 macOS）→ PATH 里的 `chrome` / `google-chrome` / `chromium` / `msedge`。找不到会报「设 CHROME 指向可执行文件」。
- 出图后用纯标准库读 PNG 的 IHDR 核尺寸（不依赖 Pillow），`--check` 时再核「PNG 尺寸 == sheet.size」。
- `--screenshot` 与 HTML 都用**绝对路径**（Chrome 会改工作目录，相对路径写不出来）；这是实测踩过的坑，不要改回相对路径。
- HTML 与 PNG 同名同目录；`--out` 目录不存在会自动建。

CLI：

| 参数 | 含义 |
|---|---|
| `spec`（位置参数） | 输入 JSON 路径 |
| `--out DIR` | 输出目录，默认 `out` |
| `--check` | 出图前后各校验一次（spec 字段/越界/文字溢出/PNG 尺寸） |
| `--dry-run` | 只校验 spec，不出图 |
| `--svg` | 另存一份独立 `.svg` |
| `--chrome PATH` | 指定浏览器，覆盖自动探测 |

退出码：0 成功；1 spec 校验不过；2 出图失败（Chrome 报错或未知 op/符号）。

## 9. 示例

```powershell
python $env:USERPROFILE\.agents\skills\design-sheet\scripts\sheet.py `
  $env:USERPROFILE\.agents\skills\design-sheet\examples\station.example.json `
  --out $env:USERPROFILE\.agents\skills\design-sheet\examples\out --check
```

输出三行（实测，2026-12-15）：

```text
html  …\examples\out\station.example.html
png   …\examples\out\station.example.png  2560×1600  156139 bytes
校验通过
```

把样张当模板用：复制 `station.example.json`，先改 `sheet.title/subtitle`，再逐块替换 `elements`——面板 → 地形 `smooth` → 符号 → 引线/尺寸 → 表格 → 图例。每次改完 `--dry-run` 过校验，最后 `--check` 出图。

几何太复杂、JSON 表达不了时走逃生口（技能文档里的「Python 几何图层」）：

```python
import sys
from pathlib import Path
sys.path.insert(0, str(Path.home() / ".agents/skills/design-sheet/scripts"))
from sheet import Sheet, smooth, PALETTE
s = Sheet(title="…", out_dir=str(Path("out").resolve()))
s.path(smooth(ridge_points, baseline=s.ground), fill="rock", stroke="ink", sw=2.2)
s.save("my-sheet"); s.render("my-sheet")
```

## 10. 边界

- **没有自动布局**：坐标全手给，重叠不查。`--check` 只保证「不越界、文字不溢出、字段齐全」，不保证好看。
- **文字宽度是估算**：CJK 1 em / 其它 0.55 em，不加载字体度量。中文混排接近实测，但极端字体会偏；报溢出而视觉上没溢出时，以 `--check` 为准（调宽或缩短）。
- **字体靠系统**：Microsoft YaHei / SimSun（有 mac/linux 回退栈）。换机器字形与宽度会变，同一份 spec 出的图不会逐字节相同。
- **1× 像素**：固定 `--force-device-scale-factor=1`，不出 2× 高清图；要放大的话改 `sheet.size` 并按比例乘所有坐标——不自动缩放。
- **只出 HTML/SVG/PNG**：没有 PDF、没有交互、没有动画。SVG 是内联在 HTML 里的，独立 `.svg` 要 `--svg` 才写。
- **不读项目数据**：spec 里的一切都是声明；从关卡表/Excel 导数据是上游的事，本技能不做映射，也不依赖任何游戏项目仓库的文件。
- **标准库 + Chrome 两条依赖**：没装 Chrome/Edge 就只剩 HTML（可手工截图）；Python < 3.10 不保证能跑（用了 `X | None` 类型注解）。
- **图例/面板容量是算出来的**：面板行距 24、首行基线 y+48；图例行高 38、标题占 58px。超了 `--check` 报「放不进」，别硬塞。