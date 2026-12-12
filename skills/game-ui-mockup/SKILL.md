---
name: game-ui-mockup
description: 用 pi 的 image_generate（qwen-image-3.0-pro，走 Token Plan）出游戏 UI 原型图：整屏视觉方向、组件素材、四态按钮、9-slice 友好生成与切图。当用户要游戏界面原型、UI 概念图、按钮/面板/图标素材，或要把一张界面拆成透明组件时使用。触发词：游戏UI、界面原型、UI原型图、主界面、按钮素材、九宫格、9-slice、UI kit、组件切图、生图。
---

# game-ui-mockup —— 游戏 UI 原型图

> **在 Claude Code 里**：没有 `image_generate` 工具。提示词骨架、尺寸约束、硬规矩照旧，
> 调用改成本页末尾的 curl（Key 从 `~/.pi/agent/settings.json` 读）。

## 底座（2026-12-08 实测）

- 工具：`image_generate`（`@amaster.ai/pi-image-gen` 0.1.46）。模型由 settings 固定为 `qwen-image-3.0-pro`，**工具没有 model 参数**，要换模型改 settings 再 `/image-gen reload`。
- 端点：`https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1`，用 Token Plan 个人版的 `sk-sp-` Key，扣套餐 Credits，不额外付费。
- 实测耗时：`1152*2048` 一张 85 s，`2048*1152` 一张 48 s。单张扣多少 Credits 未核，去控制台用量统计看。
- 本机没有 GPU（`VMware SVGA 3D`，16 GB 内存，C 盘 21 GB）：**不要提议本地 ComfyUI / SD / Flux**。

## 尺寸是硬约束

总像素 512²–2048²（约 4.2 M），超了直接报错：

| 用途 | size 写法 |
|---|---|
| 横屏主界面 16:9 | `2048*1152` |
| 竖屏手游 9:16 | `1152*2048` |
| 方形图标 / 头像 | `1024*1024` |
| 上限（几乎不用） | `2048*2048` |

- 用**星号**不用 `x`：`2048*1152`。包会自动把 `x` 归一，但别依赖。
- 4K 出不来。要 4K 就别在生图里找，回引擎重排。

## 三步走，不要一步到位

**第 1 步：整屏当视觉方向。** 一次一张，看风格对不对。对照指标是「区域是否落位」，不是像素级好看。

**第 2 步：锁风格。** 第 1 步的图当参考图传进去（`image: ["ref.png"]`，qwen-image-3.0-pro 最多 3 张）。

这条有两个前提，踩过才知道：

- **参考图必须先压到 1 MB 以内**。3 MB 的原图传上去两次都没回来：一次报 `image input not readable`，
  一次报 `Request to Alibaba DashScope timed out`；压到 520 KB（768×432）后一次成功。
- **路径写裸的相对文件名**，不写绝对路径、不带引号。文件必须在当前工作目录下——包会做
  `realpath` 校验，cwd 之外的路径一律拒。

**第 3 步：拆组件。** 一次一个组件，全部沿用第 2 步的风格参考图。

## 提示词骨架

整屏：

```text
Use case: game-ui-mockup
游戏类型: <仙侠 / 卡牌 / 二次元 / 欧美卡通>
布局: 顶部资源栏（N 个胶囊格）；左侧竖排 M 个导航按钮；中央角色展示区；
      底部居中一排 K 个主按钮；右下活动卡片；四角<云纹/雕花>装饰边框
风格: <材质与色板，如 暗青与金色、玉石雕刻、金属镶边>
光照: 柔和轮廓光，边缘高光
Constraints: 画面中不要出现任何文字、字母、数字、logo
```

单个组件：

```text
Use case: game-ui-component
Asset: 一个<圆角矩形按钮 / 面板 / 圆形图标框>，单个，居中，四周留白至少 8%
Style: 与参考图完全一致的材质、色板、描边粗细
Geometry: 边框宽度恒定，四个角完全对称，中心区域均匀无渐变
Background: 纯白背景 #FFFFFF，按钮与背景之间不要投影
Constraints: NO text, no letters, no numbers, no logo, 不要场景背景, 不要投影溢出画布
```

**背景色坑（踩过）**：不要在提示词里用饱和色做背景（试过 `纯绿底 #00FF00`）——
模型会把按钮本体一起染色，风格参考完全失效，出来是一个平坦的绿矩形。要背景色抠图就用纯白，
或者把抠图放到后期做。

四态不要靠模型一次出四格——四格必然歪。**一个状态一次调用**，提示词只差状态词：

```text
状态: normal / hover（整体提亮 12%，外发光）/ pressed（内阴影，下沉 2 像素）/ disabled（去饱和 60%，降低对比）
```

## 硬规矩

1. **画面里不生成文字。** 中文标签一律回引擎排。理由是文字要跟语言、数值、玩家变化，画在图里就死。
2. **按可切图的方式生成。** 边框恒定、四角一致、中心均匀，否则 9-slice 拉不动。
3. **输出没有透明通道**（实测单张输出是 RGB PNG）。要透明就生成纯绿底再抠，抠完必须读图看边缘有没有绿边。
4. **生图结果是素材包，不是成品界面。** 可交付的是「面板框、按钮、格子、图标、装饰件」，布局和交互回引擎重建。

## 按真实比例出，不要都塞进方图

组件有自己的比例，就用那个比例出。一张 1024² 的方图里画 3:1 按钮，模型会拿剩下的空间加装饰件
（实测多出了菱形宝石和卷草纹），轮廓就不是干净可切的了。

| 组件 | size |
|---|---|
| 横版主按钮 3:1 | `1536*512` |
| 宽横幅 / 标题条 4:1 | `2048*512` |
| 方形图标 / 头像框 | `1024*1024` |
| 竖向长条 | `512*1536` |

## 失败与重试

下面这三条都不是参数错，别去改提示词：

| 报错 | 含义 | 处置 |
|---|---|---|
| `generated image download failed (unreachable)` | 图已经生成，下载那一步断了 | 原样重试一次 |
| `Request to Alibaba DashScope timed out` | 端点在等，参考图大时更容易撞 | 压小参考图再试 |
| `image input not readable` | 路径不是「cwd 内的普通文件」 | 改成裸相对文件名 |

## 自检（不读图不算交付）

生成后**必须**用读图工具看一眼，只报路径等于没验。检查四项：

- 区域是否按要求落位（第 1 步）；编号与数量对不对（第 3 步）
- 有没有偷画文字
- 组件四角是否对称、边框宽度是否一致（9-slice 前提）
- 改一处只改一处：迭代时提示词只动一个变量，其余原样重述

## 交付前

- 图落在 settings 的 `outputDir`（本机默认是 `~/Pictures/ai-gen`）。
- 最终图要进项目就拷进去，不要留个 home 路径给用户。
- 拆图与 9-slice 没有现成脚本，需要时再写；不要假装已经备好。

## 退路：直调端点（工具不可用时）

```bash
KEY=$(python -c "import json,os;print(json.load(open(os.path.expanduser('~/.pi/agent/settings.json')))['pi-image-gen']['providers']['dashscope']['apiKey'])")
curl -s -X POST "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"   -H "Authorization: Bearer $KEY" -H "Content-Type: application/json"   -d '{"model":"qwen-image-3.0-pro","input":{"messages":[{"role":"user","content":[{"text":"<提示词>"}]}]},"parameters":{"size":"2048*1152"}}'
```

返回的 `output.choices[0].message.content[0].image` 是**带签名的临时 URL**，要及时下载，过期作废。
2026-12-08 实测：2048*1152 一次调用 48 s、返回 200。
