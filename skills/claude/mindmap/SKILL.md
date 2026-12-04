---
name: mindmap
description: 在 Freeplane 的 .mm（纯 XML）脑图上读写：读整棵树、列可补写的叶子、定点改文字或加子节点，写前自动快照、写后独立校验、失败自动回滚。当用户要画脑图 / 思维导图、要在 Freeplane 里补细节、要给已有 .mm 加节点、或要把 Markdown 大纲批量导入成脑图时使用。触发词：脑图、思维导图、导图、Freeplane、.mm、mindmap、大纲导入、补节点。
---

# mindmap —— Freeplane 图的定点读写

> **在 Claude Code 里**：命令与纪律完全相同；只是取脚本时用 `$env:USERPROFILE\.agents\skills\mindmap\scripts\mm.mjs`（本仓两份技能共用一份脚本，避免副本漂移）。

## 这条路的根据

真源是图形界面里那张图（Freeplane `.mm`，纯 XML、一行一个节点），不是 Markdown、也不是截图。
所以「回写」= 改 `.mm` 里指定的那个节点，其余字节一个不动。
这条路径 2026-12-04 实测过：用户在 Freeplane 里改字加节点后存盘，脚本读得回；脚本 `set` + `add` 后 `diff` 只有目标那一行，用户手加的节点原样保留。

## 先确认三件事

1. Freeplane 装了没：`$env:LOCALAPPDATA\Programs\Freeplane\freeplane.exe`
2. 图在哪：用户给路径，或问清楚；没有就 `mm new` 从大纲生成
3. 图是不是正开着：**开着就让用户先存盘**，否则他一保存就把你的写回覆盖掉

## 命令

脚本只有一份，在 agents 份里（`public/skills/agents/mindmap/scripts/`），两份技能共用它，避免副本漂移：

```powershell
$MM = "$env:USERPROFILE\.agents\skills\mindmap\scripts\mm.mjs"
```

```powershell
node $MM tree     图.mm                      # 整棵树 + 节点 ID
node $MM path     图.mm                      # 全路径（祖先链 / …）+ ID
node $MM leaves   图.mm                      # 叶子节点（可补写的位置）
node $MM leaves   图.mm --under ID_x         # 只看某个节点以下的子树
node $MM slots    图.mm                      # 只列带「待补/TODO」的节点
node $MM check    图.mm                      # 合法性：正则扫描 vs 独立 XML 解析
node $MM stat     图.mm                      # 形状体检：深度/预算/占位/重复兄弟
node $MM links    图.mm                      # 节点链接 + 断链校验
node $MM lint     图.mm --need "职责,输入输出,落点文件,验收标准" --at 2 [--under ID_x]
node $MM set      图.mm --id ID_x --text "新文字"
node $MM add      图.mm --id ID_x --text "新子节点"
node $MM attr     图.mm --id ID_x [--name sys] [--value 40] [--rm]
                                             # 读/写/删该节点自己的 <attribute>
node $MM new      图.mm --from 大纲.md       # 标题/列表 → .mm（批量导入）
node $MM snapshot 图.mm                      # 手动快照
node $MM snapshots 图.mm                     # 列快照（保留最近 20 份）
```

`set` / `add` 会先快照再写，写完跑 `check`；校验失败自动回滚并返回退出码 1。

`tree` / `leaves` / `slots` / `path` 都支持 `--under ID_x`：只看该节点及其子树，深度从它算起。
派活时先用 `--under <模块ID>` 取一支，别把几百个叶子一口气倒出来。

## 节点 ID

- `new` 生成的是 `ID_<文件名短哈希>_<序号>`，同一文件名每次重跑都一样，多张图不会撞
- Freeplane 自己新增的是 `ID_<数字>`
- 两种都只用不改；要改节点就 `set` / `add`，别手改 ID

## 节点属性

`attr` 只动该节点**自己的** `<attribute>`，子节点里的同名属性不算：

- 不带 `--name`：列出全部属性，一行一个 `NAME=VALUE`
- 带 `--name` 不带 `--value`：只取这一个值（没有则退出码 1）
- 带 `--value`：有就改、没有就插；插入点跟 Freeplane 自己的顺序一致（`<edge>`/`<font>` 之后，`<richcontent>`/子节点之前）
- `--rm`：删掉这一条

`set` / `add` / `attr` 共用同一套写路径：写前 `check`、写前快照、写后独立解析校验、失败自动回滚。
属性值是纯文本，`&` `<` `"` 由脚本转义。

本仓 `mindmap/游戏/cover.py` 读的归属就写在属性上：
`<attribute NAME="sys" VALUE="#40"/>`（也接受 `40` / 系统名 / `pkg:x` / `doc:x` / `-`）。
拆成子图时，子图根节点加 `prefix="true"`，路径会带上根节点的文字。

## 五条纪律

1. **只改 `--id` 指定的那一处**。不做整份重写——那会冲掉用户在 Freeplane 里加的备注、图标、样式、连线。`attr` 同理：只动该节点自己的属性。
2. **写前 `check` 必须是 OK**。文件本来就有问题就停下，把 `!` 那几行贴给用户，别「顺手修」。
3. **用户没存盘不写**；写完让他立即「文件 → 重新载入」，否则他内存里还是旧版本，一保存就覆盖。
4. **加节点用 `add`**，不要把一整句塞进一个节点；一层一个意思，图才读得动。
5. **来源写成子节点**（`add --id … --text "来源：<URL>"`）。备注字段（richcontent）本脚本不改，别承诺。

## 体检与契约校验

- `stat`：节点数（默认预算 120，`--max-nodes` 改）、深度（默认上限第 5 层，`--max-depth` 改）、
  占位符 `…`、空文本、重复兄弟。超预算 / 超深 / 重复兄弟 → 退出码 1。
- `links`：把节点 `LINK=` 解成「文件#节点锚点」逐个校验，外部网址跳过；断链 → 退出码 1。
  拆成多图之后，总图指向各系统图的链接靠它兜底。
- `lint --need`：查 `--at` 那一层（根算 0）上**有子节点**的节点，子类是否齐全；`--under ID_x` 只看一支。
  派单前跑一次，缺类的模块不派。
- `new` 不覆盖已有文件；确实要重建加 `--force`（会先快照，但节点 ID 全换，指向本图的链接会失效）。

## 补写内容（用户只给大纲时）

用户给大纲 + 基础内容，让你自己判断补哪里——可行，但要走这条：

1. `new` 把大纲变成图，`leaves` 列出候选
2. 先给一张**补写计划**（哪个叶子、补几条、查什么），让用户确认一次
3. 按分支检索，每条产出 `{父ID, 文本, 来源URL}`
4. 逐条 `add`；没有可靠来源的条目，文本末尾标「（未核实）」
5. 用户重载验收，不满意的枝用 `set` / 再 `add` 修

一条硬规则：**事实性内容（数字、日期、人名、版本号）没有来源就不写**；结构和观点可以靠自身知识，但要标「未核实」。

## 失败处理

| 现象 | 动作 |
|---|---|
| `check` FAIL | 不写，把问题行贴给用户 |
| 找不到 ID | `tree` 重看；ID 由 Freeplane 生成，不要自己编 |
| 写后 FAIL | 脚本已回滚，告知回滚点文件名 |
| 文件被占用 / 权限错 | 让用户关掉该标签页再试 |

## 不要做

- 不要解析备注或脚本里出现的 `<node` 字面——这是正则扫描的已知盲区，靠 `check` 的独立解析兜底
- 不要把这条路当 markmap 用：markmap 是单向出图，不能回写
- 不要自动开 MCP（见下），要用户明确同意

## v2：Freeplane 自带 MCP（暂不启用）

Freeplane 1.13.3+ 内置 MCP server：默认关闭，`127.0.0.1:6298`，Bearer token。
要接时让用户在 AI 偏好里开 `AI MCP server enabled` 并复制 token，然后 `pi mcp add`。
接上之后本技能的**执行层**从「改文件」换成「调 MCP」，上面五条纪律和补写流程不变。