---
name: fleet
description: 用一个调度会话加若干顶级 pi-web 会话跑大批并行任务：一个任务一条会话、一个 worktree、一份派工单，调度只负责派活、合并、跑闸。当任务量大到单会话上下文撑不住、需要 2–5 个并行工人、需要断点续跑、或者要判断「这件事该自己做还是该派出去」时使用。触发词：并行、多会话、派活、调度、工人、上下文撑爆、批量任务、fleet、开三个会话、断电续跑。
---

# fleet —— 调度会话 + 顶级工作会话

## 这条路的根据

三条实测事实决定了形状，不是偏好：

1. **子代理的工具链默认是残的。** pi-web 子代理 profile 默认 `loadSkills: false`、`loadExtensions: false`、`codemode: off`、`mcp: off`——没有 `bg_start`/`bg_wait`、没有 web 工具、没有 `subagent` 嵌套。这些可以逐项打开，但打开到"够用"就等于在配置一个普通会话。
2. **子代理有并发上限。** pi-web 每父会话默认 10（最大 32）；pi-code 并行 4、后台 8；`pi-subagents` 超限直接失败。**顶级会话没有这个上限。**
3. **子代理的工作目录继承父会话，没有 `cwd` 参数。** 想让一个工人独占一个 worktree、并行跑引擎、断点续跑，只有"它本身就是一个会话"这一条路。

所以：**要隔离上下文，就开新会话；不要用子代理去假装开新会话。**

上下文隔离的收益是真的：每个工人只看自己那一份 TASK 和它读的文件，压缩发生在它自己身上，不会污染调度。调度一天的压缩次数取决于它读了多少份报告，不取决于工人干了多少活。

> **在 Claude Code 里**：路由与脚本完全相同；只有第 4 步的 `bg_start`/`bg_wait` 换成 Claude Code 自己的后台 Bash 与其完成通知。

## 三个角色

| 角色 | 是谁 | 只做什么 | 绝不做什么 |
|---|---|---|---|
| 调度 | 你（当前会话） | 写 TASK、派活、读 REPORT、合并、跑合并后全量、维护台账 | 不写实现代码、不替工人改文件 |
| 工人 | `fleet` 起的顶级会话 | 按 TASK 改自己路径内的文件、跑自己的闸、写 REPORT | 不碰共享文件、不 push、不 merge、不改别人的 TASK |
| 观察 | 一个只读工人（`references/observe.md`） | 整局真跑，交带 `path:line` 的问题清单 | 不修任何 bug、不提交 |

第三个角色是这套东西里唯一原创、也最容易省掉的部分。**省掉它，前两个角色会高速产出"每块都对、拼起来不能用"的结果。**

## 五分钟起步

在仓库根目录（状态放在 `./.fleet/`）。下面是 bash 写法；**PowerShell 里把第一行换成** `$S = "$env:USERPROFILE\.agents\skills\fleet\scripts\fleet.mjs"`，其余不变：

```bash
S=~/.agents/skills/fleet/scripts/fleet.mjs

# 0. 确认 pi-web 在跑，且看得见它
node $S status

# 1. 建一个工人：新 worktree + 新会话（不跑 turn）
node $S new w01 --worktree q/w01 --base develop

# 2. 写派工单（模板见 references/dispatch.md），然后派活
node $S dispatch w01 --worktree q/w01 --file .fleet/w/w01/TASK.md
#    已有会话时直接 send；忙时它排队，看 get_state 的 pending 数

# 3. 看全景
node $S status

# 4. 等一个槽位空出来（零 token）
bg_start node $S watch --interval 15 --max 3600
bg_wait  note="谁空了就读它的 REPORT.md，合并，然后补派下一单"

# 5. 需要中途纠偏
node $S steer w01 --file .fleet/w/w01/ANSWERS.md

# 6. 读回执（没有 STATUS 行会被标成 NOT ASSESSED）
node $S report w01
```

命令全表与每条的真实语义：`references/transport.md`。

## 文件协议

```
.fleet/
├── .gitignore          # 只忽略 fleet.json
├── fleet.json          # 名字 → 会话 id；机器本地，不入库
└── w/<name>/
    ├── TASK.md         # 调度写，工人只读
    ├── REPORT.md       # 工人写，末行 STATUS: DONE | BLOCKED
    ├── QUESTIONS.md    # 工人追加（用它代替"停下来问"）
    └── ANSWERS.md      # 调度追加
```

`fleet.json` 丢了不致命：会话文件还在，`fleet list` 没了但侧栏还在。**台账（`REPORT.md` 与仓库里的状态文件）才是真相**，会话只记录"停在哪"。

## 怎么让队列一直是满的

`watch` 的语义是：**只要有一个工人空闲或在等答复，立刻退出**。所以满队列是一个循环，不是一次调用：

```
派 3 单 → watch → 唤醒（某工人空了）→ 读 REPORT → 合并 → 补 1 单 → watch → …
```

三条操作细节：

- `bg_start` + `bg_wait` **必须在同一回合**。先 `bg_start` 再结束回合，唤醒不会来——这是本机踩过三次的坑（w14 / w00 / w41）：进程还在，但没人接住它。
- `watch` 退出码：`0` 有槽位、`2` 超时全在跑、`3` 连不上 pi-web。三种都要看，别把 2 当成 0。
- 合并后跑一次全量，再补派。**不要让工人的绿灯代替合并后的绿灯**——同一棵树上的两个人各自绿，合起来红过很多次。

## 工人在等答复时不要杀它

旧做法（`pi -p` + `--session-id` 续跑）里，工人提问必须**退出进程**，答完再重启——一次问答一次上下文重建。

这里有会话，工人把问题写进 `QUESTIONS.md`、末行 `STATUS: BLOCKED`、结束回合即可。**它只是空闲，不是死了。** 调度读 `QUESTIONS.md`，把答案写进 `ANSWERS.md`，然后：

```bash
node $S send w01 --message "按 ANSWERS.md 继续，从断点接着做，不要重做已完成的部分"
```

工人带着完整上下文继续。这是这套东西相对旧方案最大的单点收益。

## 恢复

| 症状 | 判据 | 动作 |
|---|---|---|
| 工人空闲 | `status` 显示 `idle` | 正常。`send` 下一条，它会冷启动并从会话文件恢复 |
| 机器重启 / pi-web 重启 | 侧栏里会话还在，`status` 显示 idle | 直接 `send`；不需要任何 resume 技巧，`POST /api/agent/[id]` 会从会话文件重开会话 |
| 工人卡住 | `pending` 不降、`isPromptRunning` 一直 true 且日志无新行 | `fleet abort <name>`，再 `send` 一句"停下手上的事，说明你卡在哪" |
| 工人问了一半就消失 | `REPORT.md` 有 `STATUS: BLOCKED` 但 `QUESTIONS.md` 为空 | 按"未完成"处理，不要按"他默认我会同意"处理 |

**未确认副作用的写操作不许重放**：工人被打断时如果正在改文件或跑命令，先查副作用（`git status`、目标文件、构建产物），再决定重做还是跳过。

## 已知风险（落地第一天要验的）

1. **空闲回收**：pi-web 默认 `PI_WEB_IDLE_TIMEOUT_MS=600000`（10 分钟）。会话空闲会被释放，下一次 `send` 冷启动。对派活无影响，但**对"工人挂一个 20 分钟的后台任务再 bg_wait"有影响**——唤醒依赖进程活着。未实测。测法：让一个工人 `bg_start` 一个 20 分钟的任务 + `bg_wait`，10 分钟后看它有没有被回收；会的话把该环境变量调大，或让工人前台等。
2. **路由是内部契约**：`/api/agent/new`、`/api/agent/[id]`、`/api/agent/running` 来自 pi-web 的 `AGENTS.md` 路由表，不是公开 API。升级 pi-web 前先 `--dry-run` 一条，形状变了立刻能看见。
3. **`prompt` 的应答里没有队列信息**：实测返回 `{"success":true,"data":null}`。排队状态只能从 `get_state` 的 `isPromptRunning` / `pendingMessageCount` / `queuedMessages` 读。**不要从 POST 应答推断"它开始跑了"。**
4. **Windows 路径**：`--worktree` 默认把工作树放在仓库同级的 `<repo>-worktrees/<name>`；`--worktree-path` 可以改。别把工作树放进仓库内。

## 不做的事

- 不 push（用户没说推就不推）
- 不 merge 别人的分支
- 不删已提交的文件
- 不把可调数值写进代码（进数据文件）
- 不替用户定数值意向、不替他选范围
- 不用"工人报绿"代替"合并后跑绿"

## 相关文件

| 文件 | 什么时候读 |
|---|---|
| `references/transport.md` | 第一次用、换机器、pi-web 升级后、命令行为不确定时 |
| `references/dispatch.md` | 写每一份 TASK 之前 |
| `references/gates.md` | 合并前、以及每次想"这条应该没问题吧"的时候 |
| `references/observe.md` | 第一版能跑通、要判断"它像不像一个成品"时 |
