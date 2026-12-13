---
name: fleet
description: 用一个调度会话加若干顶级 pi-web 会话跑大批并行任务：一个 run 一个目录、一个工人一棵 worktree（多单复用）、一份派工单，调度只负责派活、合并、跑闸。开工前先用计划判形状：任务块 ≥3、彼此只有单向依赖、改动路径互斥时就该拆（前一段是基座则留给自己）；运行中出现上下文撑不住、需要 2–5 个并行工人、需要断点续跑时也要拆。触发词：并行、多会话、派活、调度、工人、上下文撑爆、批量任务、fleet、开三个会话、断电续跑、计划分波、W2/W3/W4、先把基座做完再拆。
---

# fleet —— 调度会话 + 顶级工作会话

## 这条路的根据

三条实测事实决定了形状，不是偏好：

1. **子代理的工具链默认是残的。** pi-web 子代理 profile 默认 `loadSkills: false`、`loadExtensions: false`、`codemode: off`、`mcp: off`——没有 `bg_start`/`bg_wait`、没有 web 工具、没有 `subagent` 嵌套。这些可以逐项打开，但打开到"够用"就等于在配置一个普通会话。
2. **子代理有并发上限。** pi-web 每父会话默认 10（最大 32）；pi-code 并行 4、后台 8；`pi-subagents` 超限直接失败。**顶级会话没有这个上限。**
3. **子代理的工作目录继承父会话，没有 `cwd` 参数。** 想让一个工人独占一个 worktree、并行跑引擎、断点续跑，只有"它本身就是一个会话"这一条路。

所以：**要隔离上下文，就开新会话；不要用子代理去假装开新会话。**

上下文隔离的收益是真的：每个工人只看自己那一份 TASK 和它读的文件，压缩发生在它自己身上，不会污染调度。调度一天的压缩次数取决于它读了多少份报告，不取决于工人干了多少活。

> **在 Claude Code 里**：路由与脚本完全相同；只有「五分钟起步」第 4 步的 `bg_start`/`bg_wait` 换成 Claude Code 自己的后台 Bash 与其完成通知。
> `fleet submit` 的唤醒目标是 `fleet.json.dispatcher.sessionId`，只有调度本身是 pi-web 会话时才存在；Claude Code 调度请继续用它的后台 Bash 完成通知，工人侧的文字协议相同。

## 开工前先判形状，别等上下文撑爆

description 里的「上下文撑不住 / 需要并行 / 需要断点续跑」全是**运行中**才看得见的信号。等它们出现，任务往往已经做完一半——实测一次 UI 重构：基座波次 47 分钟就提交了，全程零压缩，`fleet` 一次没被提起。这时再拆只剩负收益。

真正的判断要在**开工前、用计划文档**做。三条判据，缺一条就不是这个形状：

| 判据 | 怎么算 | 反例 |
|---|---|---|
| 任务块 ≥3 | 计划里能数出 ≥3 个可独立交付的块（W / 阶段 / 模块） | 只有一个块，只是它很大 |
| 依赖只有单向 | A→B→C，无回环；后一块不重新定义前一块的接口 | A 定契约、B 改契约、C 再改回来 |
| 路径互斥 | 两块改的文件集合不相交；共享文件有唯一写入者 | 三块都要加 `i18n` 键、都要改同一份测试 |

**第一个块如果是所有块的基座**（定主题、定契约、定组件），它不拆——自己把它做完再拆。基线一变，三棵 worktree 都在旧契约上改，冲突只是时间问题。

两条硬提醒：

- **派工单不要替人做决定。** `OWNERSHIP.md` 写死「本波单工人（同一会话）」之后，后面几波没人会再问要不要拆。写成条件句：「本波单工人（判据：基座，后波都依赖它）；W2–W4 路径互斥，按 `fleet` 拆」。
- **共享热点先定写入权再派活。** 文案表（`i18n`）、测试目录外的公共 harness、公共场景文件是典型热点。定法：一份文件一个写入者，其余人写「待登记」进 `REPORT.md`，由调度合并后统一改（见 `references/dispatch.md` 的边界段）。

一次实际漏判（2026-12-06，一个 Godot 项目的 UI 重构）：PLAN 有 W1–W4，W1 是基座、W2–W4 路径互斥，**三条全中**；但派工单开头写了「本波单工人」，W1 做完后没人回头问。教训不是「拆得不够早」，是「判据只写在运行中、决策写死在模板里」。

## 三个角色

| 角色 | 是谁 | 只做什么 | 绝不做什么 |
|---|---|---|---|
| 调度 | 你（当前会话） | 写 TASK、派活、读 REPORT、合并、反向 sync、跑合并后全量、维护台账 | 不写实现代码、不替工人改文件；**不在工人的 worktree 里 `git add`/`commit`/`merge`** |
| 工人 | `fleet` 起的顶级会话 | 按 TASK 改自己路径内的文件、跑自己的闸、写 REPORT | 不碰共享文件、不 push、不 merge、不改别人的 TASK |
| 观察 | 一个只读工人（`references/observe.md`） | 整局真跑，交带 `path:line` 的问题清单 | 不修任何 bug、不提交 |

第三个角色是这套东西里唯一原创、也最容易省掉的部分。**省掉它，前两个角色会高速产出"每块都对、拼起来不能用"的结果。**

## 目录：一个调度一个 run

```
.fleet/
├── RUN                        # 可选：本仓默认 run（fleet init 写）
└── w08-debug-scenes/          # 一个调度会话一个 run 目录
    ├── fleet.json             # 名字 → 会话 id；机器本地，不入库
    └── ds-sync/               # 一个工人一个目录
        ├── TASK.md            # 调度写，工人只读（最新一单；首行 TASK-ID: <name>@<stamp>）
        ├── TASK.prev-<stamp>.md
        ├── TASK.queued-<stamp>.md   # 工人还在跑时派的新单，不抢 TASK.md
        ├── REPORT.md          # 工人写；首行 FOR: <TASK-ID>，末行 STATUS: DONE | BLOCKED | VERIFYING
        ├── QUESTIONS.md       # 工人追加
        └── ANSWERS.md         # 调度追加
```

**为什么按 run 分目录**：全局一份登记表时，上一轮留下的工人会一直躺在里面，`watch` 把它当成"空槽位"立刻唤醒——实测踩过：新会话一开始 `watch` 就退出，指向一个 15 小时前登记、本轮从没派过活的工人。分 run 之后，旧登记物理上不在这个目录里，这类误唤醒从根上消失。

`run` 名的解析顺序：`--run` → `$FLEET_RUN` → `.fleet/RUN`（`fleet init` 写）→ `PI_SESSION_ID` 前 8 位 → `default`。**并行开第二个调度会话时用 `--run` 分开**，`init` 写的名字是全仓共用的。

`fleet.json` 丢了不致命：会话文件还在，`fleet list` 没了但侧栏还在。**台账（`REPORT.md` 与仓库里的状态文件）才是真相**，会话只记录"停在哪"。

`.fleet` 入不入库二选一，两种都合法：

- **审计要留**：忽略 `RUN` 与 `*/fleet.json`，`<run>/<worker>/` 下的 TASK/REPORT 入库。
- **纯本机**：`.fleet/.gitignore` 写 `*`。换机器就丢台账，交接前记得把报告抄进仓库。

`fleet` 只会在**不存在**时创建 `.gitignore`，项目自己覆盖的规则不会被改回去。

## 五分钟起步

在仓库根目录。下面是 bash 写法；**PowerShell 里把第一行换成** `$S = "$env:USERPROFILE\.agents\skills\fleet\scripts\fleet.mjs"`，其余不变：

```bash
S=~/.agents/skills/fleet/scripts/fleet.mjs

# 0. 给这次调度一个 run 名（不写就按会话 id 自动分），再确认 pi-web 能连上
node $S init w08-debug-scenes
node $S status

# 1. 建工人：新 worktree + 新会话（不跑 turn）
node $S new w01 --worktree q/w01 --base develop

# 2. 把派工单写到 .fleet/w08-debug-scenes/w01/TASK.md（模板见 references/dispatch.md），再派活
node $S dispatch w01 --file .fleet/w08-debug-scenes/w01/TASK.md
#    dispatch 对已登记的工人 = send。重复调用不会空跑，也不会新建会话。
#    忙时它排队，看 status 里的 pending 数

# 3. 看全景：state + 最后一版 STATUS + 是否过期
node $S status

# 4. 等一个槽位空出来（零 token）；只盯这次在跑的工人
bg_start node $S watch --only w01,w02,w03 --settle 45 --max 3600
bg_wait  note="谁空了就读它的 REPORT.md，合并，反向 sync，然后补派下一单"

# 5. 工人还在跑、要纠偏
node $S steer w01 --file .fleet/w08-debug-scenes/w01/ANSWERS.md

# 6. 读回执
node $S report w01                        # 头 25 行 + STATUS
node $S report w01 --grep 'PASS|FAIL'     # 只找 AC 表
node $S report w01 --status-only          # 一行：状态 + 行数 + 路径
```

命令全表与每条的真实语义：`references/transport.md`。

## 路径：一律写绝对路径

工人跑在自己的 worktree 里，而 `.fleet/` 在调度仓库里。worktree 里那份 `.fleet/` 是**建树那一刻的快照**（实测一个 worktree 里有 36 个上一轮的文件、23 个旧工人目录）。

所以派工单里必须写绝对路径：

```
读  D:\work\demo\.fleet\w08-debug-scenes\ds-sync\TASK.md
写  D:\work\demo\.fleet\w08-debug-scenes\ds-sync\REPORT.md
```

写成 `.fleet/w08/...` 相对路径，工人会读到旧快照或直接找不到。`report` 找不到文件时可以 `--path <任意报告>`，不必先有登记。

## 怎么让队列一直是满的

`watch` 的语义：**只要有一个工人交回执、或者停在等你答复，立刻退出**。满队列是一个循环，不是一次调用：

```
派 3 单 → watch → 唤醒（某工人停了）→ 读 REPORT → 合并 → 反向 sync → 补 1 单 → watch → …
```

三个槽位信号，处理方式不同：

| 信号 | 含义 | 动作 |
|---|---|---|
| `SLOT_FREE <name> — REPORT: DONE` | REPORT.md 比最后一次派活新、树是干净、没有在跑的后台任务 | 正常收活：读 AC 表 → 验 → 合并 |
| `SLOT_BUSY_BG <name>` | 回合结束了，但工人自己的后台任务还在跑 | 继续等。这是本流程最贵的误判：`bg_start` + `bg_wait` 的设计就是**结束回合**，pi-web 这时报 `idle` |
| `SLOT_DIRTY <name>` | 报告更新了，工作树里还有未提交改动 | 让它自己提交。**不要** `git add -A` 替它提 |
| `SLOT_FREE <name> — REPORT: BLOCKED` | 同上，但工人卡住了 | 读 QUESTIONS.md / 缺口段，写 ANSWERS.md 再 `send` |
| `SLOT_IDLE_NO_REPORT <name>` | 空闲超过 `--settle`，但 REPORT 没更新 | **先查副作用**：`git status`、会话日志；不要当成做完了 |
| `SLOT_AWAITING <name>` | pi-web 有弹窗在等人（权限/选择） | 去那个会话点一下，它不是"工人提问" |

- **`--only a,b` 只盯这次在跑的工人。** 不加的话，任何登记过的空闲工人都算槽位。
- **`--settle 45`** 是"空闲多久才算真停了"的窗口，防冷启动瞬间误判。
- 从没派过活的工人**永远不是槽位**（判据是登记表里的 `lastSentAt`）。
- `bg_start` + `bg_wait` **必须在同一回合**。先 `bg_start` 再结束回合，唤醒不会来——这是本机踩过三次的坑（w14 / w00 / w41）：进程还在，但没人接住它。
- `watch` 退出码：`0` 有槽位、`2` 超时全在跑、`3` 连不上 pi-web。三种都要看，别把 2 当成 0。
- 合并后跑一次全量，再补派。**不要让工人的绿灯代替合并后的绿灯**——同一棵树上的两个人各自绿，合起来红过很多次。

### 没人接的槽位 = 两边一起等

这是本流程唯一的**静默死锁**，而且 2026-12-05 又发生了一次（44 分钟）：

```
19:58:53  调度 bg_start watch --only w4-spawn
19:59:04  调度发完总结就结束回合 —— 没有 bg_wait
20:28:47  watch 打出 SLOT_FREE w4-spawn — REPORT: BLOCKED，退出 0，没人接
20:43     用户打字，调度才醒
```

两边都没错：工人写 `BLOCKED` 等在 `QUESTIONS.md` 里；调度以为自己在等工人。丢的不是信号，是**等待本身没挂上**。

四条对策，按可靠性排序：

1. **无事可做时用前台 `watch`**（不加 `bg_start`）。整个回合就耗在等上，`--max` 封顶，**结构上丢不了**。只有在等的同时还有别的活时才用 `bg_start`，并且`bg_wait` 必须在同一回合。
2. **`fleet status` 开头就告诉你有没有人在听**：`watch armed (id, 65s)` 或 `NO WATCH ARMED — end this turn now and a slot that frees will be lost`。结束回合前跑一次，比回忆可靠。
3. **槽位落盘**：每次 `watch` 退出都把事件追加到 `.fleet/<run>/slots.log`，`status` 把「比最后一次派活新」的条目报成 `N slot event(s) newer than the last dispatch`。唤醒丢了也会在下次 `status` 里露头——但**不要指望它叫醒你**，它只是减少「事后才知道」。
4. **回执自己叫醒调度**：让工人写完 `REPORT.md` 后跑 `fleet submit`（下节）。它直接 `POST` 调度会话一条 prompt，不依赖任何一侧的进程还在。

### 回执的最后一公里：`fleet submit`

`watch` 的唤醒挂在**调度自己的进程**上；进程一丢，槽位就没人接。工人写报告这件事本身可以顺手叫醒调度：

```bash
node ~/.agents/skills/fleet/scripts/fleet.mjs submit --report <绝对路径>/.fleet/<run>/<name>/REPORT.md
```

- `--report` 的路径同时决定 run 目录、工人名和登记表。**不要**在 worktree 里写成相对路径或指向 worktree 里的 `.fleet` 快照；脚本发现登记表里没有 `dispatcher` 会拒绝并提示。
- `submit` 读报告 → 校验 `FOR:` / `STATUS:` → `POST /api/agent/<fleet.json.dispatcher.sessionId>` 发一条 prompt。**这就是 `fleet send` 用的同一条路由**，不经过 mailbox / 完成通知，也不依赖本机的跨会话通知补丁。
- 同一份报告（当前 `taskId` + `FOR` + `STATUS` + 内容 sha）只叫一次（`--force` 重发）；`STATUS: VERIFYING` 默认不叫醒（跑完再 submit），`--wake-any` 强制。
- 报告已写好、只差叫醒：`fleet wake --report <同一路径>`（叫过一次就加 `--force`）。报告还没落盘：`submit --report <路径> --from <草稿>` 原子写入再叫醒。
- 叫醒失败（pi-web 不可达）时报告仍在盘上，`submit` 退出 1 并打印 `WAKE FAILED`；重跑 `wake` 即可，不会回滚报告。
- `fleet dispatch` 会在每份 TASK 末尾自动追加这一行（幂等）。**工人写完报告就结束回合、不跑 `submit`，调度只能靠 `watch` 的进程唤醒——那正是丢信号的地方。**

每次结果追加到 `.fleet/<run>/wakes.log`（`sent` / `failed` / `deferred` / `self`）；`fleet status` 顶部的 `dispatcher=...` 告诉你叫醒会发到哪个会话。

### 它现在是闸，不是纪律

`fleet_gate`（`~/.pi/agent/hooks/fleet_gate.py`，注册在 `settings.json` 的 `Stop`，和 `honesty_gate` 并列）在本会话是某个 run 的调度者时，
于**结束回合前**跑一次 `fleet gate`；命中任一条就 exit 2，理由喂回模型，回合继续：

| 拦住的情况 | 判据（全部读磁盘） |
|---|---|
| 有人写给你、你没读 | `REPORT.md` 的 mtime 比 `lastSentAt` 与 `ackedAt` 都新，且该工人没有在跑的后台任务 |
| 活在路上、没人会叫醒你 | 有工人 in flight（后台任务在跑，或派活后还没有新报告），且本会话没有 armed watch |

所以「读完/合完一份报告」现在有一个结束动作：`fleet ack <name>`。没有它，闸分不清「已处理」和「没看见」——
这也是它拦得住的原因。

- 退路：`FLEET_GATE=advisory`（只提示不拦）、`FLEET_GATE=off`；`stop_hook_active` 保证一次 stop 只拦一次，不会死循环。
- 只在「本会话就是那个 run 的 dispatcher」时生效（`fleet.json` 的 `dispatcher.sessionId`）——
  worktree 里那份 `.fleet` 快照不会把自己的工人锁住。
- 失败开放：没 `.fleet`、没 node、读不到登记表，一律 exit 0。一个坏掉的闸不能让会话卡死。

本质上这是把「等」从**进程控制流**（`bg_wait` 注册在活着的会话里）换成**磁盘状态 + 游标**（`lastSentAt` / `ackedAt`）——
Temporal 的 signal、Inngest 的 `step.waitForEvent`、A2A 的 `input-required` 都是同一个形状：状态持久化，唤醒只是优化。
`fleet submit` 补上了「唤醒」这一半：它把回执当成显式 signal（`POST` 调度会话），所以即使两边都没在等，也能拉起一轮。

### 合并闸：`fleet ready`

`watch` 说槽位空了，只说明**回合结束了**，不说明这一单能合。合并前跑：

```bash
node $S ready <name>     # 一个工人
node $S ready            # 全部登记过的工人（合并队列）
```

四条全过才 `READY`，任一条不过退出码 1：

| 判据 | 为什么（全是踩过的） |
|---|---|
| 没有 running 的 longrun 后台任务 | `bg_start` + `bg_wait` 让工人结束回合，pi-web 显示 `idle`，而它自己的闸还在跑 |
| `git status` 干净（stat 幻影不算） | 脏树 = 工人还在写；在别人树上提交，会把它下一段工作劈成两半 |
| 分支相对 `--base main` 至少一个提交 | 报告写 DONE 而分支没提交，这套流程里出现过三次 |
| 末行 `STATUS: DONE` | `VERIFYING` / `BLOCKED` 都不是能合的状态 |

判定全部从磁盘读（`~/.pi/agent/longrun/jobs/*.json` + `git` + `REPORT.md`），pi-web 挂了也能跑。
`SLOT_BUSY_BG` 不会退出，会一直等到那个后台任务结束——所以「跑完闸再收工」的工人不会被当成空槽位。

### 回执的信封：`TASK-ID` → `FOR:`

一单一号。`dispatch` 在 TASK.md 第一行写 `TASK-ID: <name>@<stamp>`，同时记进 `fleet.json`；工人在 REPORT 首行回声 `FOR: <id>`。
调度则用它是**确切的**判断（报告属于哪一单），不再靠「报告比派活新」这个推断——报告可以被重写，重写后 mtime 就骗人了。

- 对不上 → `status` 标 `~`、`ready` 直接判 FAIL（“这是上一单的报告”）。
- 没有 `FOR:`（2026-12-05 之前写的 56 份报告）→ 回退到看 mtime，不打破存量。
- 工人还在跑时又派一单 → 新 TASK 落到 `TASK.queued-<stamp>.md`，**不抢**它手上的 TASK.md（抢了就是任务身份中途换掉）。
- 跑闸时报告写 `STATUS: VERIFYING` + `PENDING: <在等什么>`；`ready` 会检查「声称在验证、但实际没有任何后台任务在跑」这种对不上的情况。

**一次实测（2026-12-05，Godot 仓）**：工人 15:54:42 在 `bg_wait` 上结束回合（自己的 1814 例单元全量跑到 15:59:45），
调度 15:56:12 读到 `idle` + 新报告，进它的树 `git add -A && git commit` 并合并；
工人随后又干了 25 分钟，最后一个提交始终没进 main。两条新判据（后台任务、脏树）都能挡住这一幕。

### 合并之后：把 main 反向合回还没收工的 worktree

工人 B 还挂着活的时候，你合了工人 A。B 的分支现在落后于 main；下一单它会在旧 base 上改共享文件，冲突只是时间问题。每次合并后、补派前：

```bash
git -C ../<repo>-worktrees/w02 status --porcelain   # 先确认它没有未提交的改动
git -C ../<repo>-worktrees/w02 merge main --no-edit
```

派工单里也写一句「先 `git merge main`，再动文件」。

## 工人在等答复时不要杀它

旧做法（`pi -p` + `--session-id` 续跑）里，工人提问必须**退出进程**，答完再重启——一次问答一次上下文重建。

这里有会话，工人把问题写进 `QUESTIONS.md`、末行 `STATUS: BLOCKED`、结束回合即可。**它只是空闲，不是死了。** 调度读 `QUESTIONS.md`，把答案写进 `ANSWERS.md`，然后：

```bash
node $S send w01 --message "按 ANSWERS.md 继续，从断点接着做，不要重做已完成的部分"
```

工人带着完整上下文继续。这是这套东西相对旧方案最大的单点收益。

**判据是文件，不是状态。** 工人停回合后 `status` 显示 `idle`，pi-web 的 `awaiting` 指的是"有 UI 弹窗在等人"，不要等它。

## 工人复用与上下文预算

一个 worktree 可以连着做好几单（实测：4 个工人跑了 8 个 slice + 一轮观察者修复）。复用省掉建树、装依赖、重新读架构的时间，代价是上下文累积（实测一个工人做到第 4 单时会话 29 MB、压缩 1 次）。

**什么时候换、什么时候睡、谁来做：**

| 时机 | 信号 | 动作 | 执行者 |
|---|---|---|---|
| 派下一单前 | 任务数 ≥ 3 或 `status --context` ctx > 60% | `fleet new <name>b --cwd <tree> --force`，不派旧会话 | 调度（人工） |
| 任务交回执后 | 2 次 compaction + `SLEEP-OK` | 扩展自动 `/sleep auto` → 换会话 | 扩展（自动，仅加载了扩展的会话） |
| 两者相遇 | `fleet send` 会删掉 worker 的 `SLEEP-OK` | 派活优先，自动睡眠 defer | 代码已保证 |

三个容易混的点：

1. **两个信号量的是不同东西。** `compactions` 是累计历史压力（这个会话被压过几次），`contextPercent` 是当前容量（现在装了多少）。不能互相替代，也不要把「3 单 / 60%」和「2 次 compaction」合并成一个条件——前者是调度看的手工判据，后者是扩展读的自动触发。
2. **不管触发信号是哪个，换会话走同一个交接流程。** 手动 `/sleep switch` 与自动 `/sleep auto` 都调 `performSwitch`：HANDOFF + `fleet-adopt` + `SLEEP-DONE` 退役旧会话，不是两套流程；`fleet new --force` 是唯一不走交接的手工换上下文路径。契约见 `C:\Users\25082\Documents\ai-toolkit\experiments\蜂群工作架构和harness自优化\fleet-experiment-2026-12-13\INTERFACE.md` §5–§7。
3. **工人侧扩展未生效（待部署）。** 工人在 `ai-toolkit-worktrees/<name>`，那里没有 `.pi/settings.json`——该文件未入库，`fleet new` 的 worktree 是 git checkout，不会带未跟踪文件——所以工人会话没有加载 sleep 扩展。**2 次 compaction 的自动睡眠目前只在 director 生效**；工人侧要用 `/sleep auto`，先在该 worktree 的 `.pi/settings.json` 里手工加扩展。这条能力标「未生效 / 待部署」，不要当成已验证。

其余复用判断：下一单不相关（不同模块、不同技术栈）时不要复用，直接新建工人。换会话不等于换树：用 `--cwd <原 worktree>`，不要 `--worktree` 新建一棵。

## 睡眠交接：`SLEEP-OK` / `SLEEP-DONE`

装了 `harness/sleep/` 扩展时，上下文到预算可以把记忆整理和换会话一起做。fleet 只负责两个文件，模型仍然只提议、不自动 apply。

**worker**：写完 `REPORT.md`，先 `submit --no-wake`（不叫醒调度），成功后 fleet 会自动写 `<state-dir>/<name>/SLEEP-OK`：

```bash
node $S submit --report <主仓>/.fleet/<run>/<name>/REPORT.md --no-wake
```

然后在 pi 会话里 `/sleep auto`（扩展读到 `SLEEP-OK` 才换会话；没有就 defer；扩展需已在该会话加载——工人侧当前未生效，见「工人复用与上下文预算」的决策表）。手工等价路径是 `/sleep switch run=<run> state-dir=<abs> role=worker name=<name> goal="..." manual=1`。

`STATUS: VERIFYING` 不写 `SLEEP-OK`：还没验完，别睡。普通 `submit` 不写。

**director**：`fleet gate` 在所有 worker 没有待读报告、没有 in-flight 工作、没有未处理 slot 时写 `<state-dir>/SLEEP-OK`；任一条件不成立就删掉旧 gate。它同时是 Stop hook，所以每回合结束前都会刷新：

```bash
node $S gate
```

然后在 pi 会话里 `/sleep auto`。

**旧会话拦截**：`/sleep switch` 会写 `SLEEP-DONE`（旧 sessionId → 新 sessionId），然后 `fleet send`/`dispatch`/`submit`/`wake` 对旧 id 直接拒绝，直到 `fleet-adopt` 把 registry 指向新会话并清掉 marker。`fleet new <name> --force` 会清 worker 的 `SLEEP-OK`/`SLEEP-DONE`；`fleet new <name> --force --no-stamp` 是绕过 `stampDispatcher` 的备用重登记路径。换会话在 pi-web 走 `/api/agent/new` + `fleet-adopt` + kickoff，在交互 TUI 才用 `ctx.newSession`。

**判据**：没有 `SLEEP-OK` 只 defer，不切会话；自动每天最多 1 次（手动 `--prepare` 也算当天一次）；`apply` 仍然要人写审批文件。配置、marker 命令和 19 条离线断言 + 12 条 pi-web helper 断言的说明在 `harness/sleep/README.md`。

## run 收尾：`fleet wait` / `fleet done`

派活和 `gate` 只回答「现在有没有活」。整轮实验/项目**结束**时，这个事实要显式写下来：否则外部（人、看门狗、sleep 交接）看到的只是「调度不再说话」，而这和「调度正在两个回合之间」一模一样。三个命令写 `<state-dir>/RUN-STATE.json`：

| 情况 | 命令 | 文件里 |
|---|---|---|
| 还有要用户拍板的决定 | `fleet wait --on "Q2: ..."` | `state: waiting-user`，`on` 一句话，`questions: ["Q2"]` |
| 全部做完、报告都收了 | `fleet done` | `state: done` |
| 两个都不做 | — | 文件缺失 = `active`；`status` 显 `(none)` |

**两者都不做 = idle-unmarked**：可观察的异常，不是正常状态。收工前要么 `wait`，要么 `done`。

- 硬拒绝：还有未读报告（`REPORT.md` 比 `ackedAt` 与 `lastSentAt` 都新）、还有 in-flight 后台任务。slot 是历史不是工作，只警告。
- `--force` 给人 / 实验人员用；`wait` / `done` 的 `--force` 必须带 `--note`，文件里 `forced: true`。
- `done` 会被下一次成功的 `dispatch` / `send` 自动改回 `active`；「做完」不是锁。
- **不要从 `QUESTIONS.md` 的散文推断状态。** 状态只由命令写；读 `QUESTIONS.md` 只是读内容。
- 看一眼：`fleet status` 的第二行就是 `run-state: ...`。

**给看门狗（脚本/人）的判据——读文件，不读聊天：**

| 文件 | 看什么 | 结论 |
|---|---|---|
| `<state-dir>/RUN-STATE.json` | `state` / `on` / `at` | `waiting-user` 且 `at` 长时间不变 = 在等人；`done` = 收尾；文件缺失 = idle-unmarked |
| `<state-dir>/scheduler/turn.json` | `at`（mtime 也行）/ `blockers` / `unhandled` | `at` 不再更新 = dispatcher 停了；`blockers` 非空 = 它上一回合被这些事拦住 |
| 两者合起来 | 文件缺失，且 `turn.json` 的 `at` 也停了超过阈值 | 调度中途停了且没留话——要人介入的那种异常 |

`RUN-STATE.json` 坏掉时 `status` 显 `(unreadable)`，不阻塞任何命令；sleep 的 HANDOFF 快照会把它写成 `{"state":"unreadable"}`。字段、`--notify` 与 `scheduler/turn.json` 的细节在 `references/transport.md` 的「run 级状态」。

## 计划与验收（调度侧）

`.fleet/<run>/scheduler/` 归调度所有；transport 只读写 `fleet.json` 与工人目录，两边不写对方的文件。

```bash
node $S plan init <run> --plan plan.json
node $S plan check <run>            # 环 / 未知依赖 / 写冲突 / checker 缺失
node $S plan preview <run>          # preview.rN.md + 三个 hash
node $S plan approve <run> --scope plan --by <who> \
  --preview-sha256 <h> --criteria-sha256 <h> --plan-sha256 <h>
node $S plan revise <run> --reason "…"
node $S verify <run> <task-id> --worker <name>
node $S tick <run> [--merge] [--rollback]
```

- **`tick` 只推进已派出的任务**：`dispatched → reported → verified → accepted`（`--merge` 才合并），
  它不建会话。派活时带 `--task <plan-task-id>`，transport 顺手把 `state.json` 标成 `dispatched`
  并记下 `dispatch_base`；不带 `--task` 就只发消息，调度侧不知道这单已经派出。
- **run 默认取 `.fleet/RUN`（没有则 `PI_SESSION_ID`）**。漏带 `--run` 时，TASK/REPORT 会落到默认
  run，`--task` 也会更新那个 run 的 `state.json`；症状是「任务明明做完了，调度侧还是 pending」。
  派活前看一眼 `status` 顶行的 `run=`，或每次都显式带 `--run`。
- **`STATUS: DONE` 但没有提交**（`base...HEAD` 空 diff）判 `no_diff`，按一次失败重试，
  用尽后 `failed`。不要把空 patch 当成 `patch_apply_failed`——那是两种情况。

- checker 跑在 `base...branch` 的 patch 上（临时 detached worktree），**不在工人树里跑**；
  判据是 `RESULT: PASS|FAIL|NOT ASSESSED` 加 exit 0/1/2。
- `criteria_sha256` 覆盖每个 task 的 verify 清单 + checker 入口 + 依赖树：`.mjs/.js/.cjs/.ts` 的相对 import、
  `.sh` 的 `source`/`.`、`.gd` 的 `res://` preload/load/extends（`res://` 默认解析到仓库根，
  `FLEET_GODOT_ROOT` 或 `--godot-root` 覆盖）。依赖改动 → 审批作废，必须 `plan --revise` 重冻。
- 工人**必须先 commit**：脏树直接判 `dirty_tree` 并拒绝验收（patch 是 `base...HEAD`）。
- 写范围越界判 `path_violation`；证据落 `.fleet/<run>/scheduler/tasks/<id>/verify/`
  （`verify.json`、`worker.patch`、每个 checker 的 `.out.txt`）。
- 2026-12-13 真 pi-web 单任务 smoke：`w1` 派 `w1@20261213-040502` → 回 `STATUS: DONE`（commit `0feae3c`）
  → `fleet ready` READY → `fleet verify live T1` PASS（patch 只含 `src/a.txt`）。
  本地夹具还覆盖了 FAIL / NOT_ASSESSED / path_violation / 合并后回滚；**并发、重试、多任务尚未跑**。

## 磁盘：一棵树多大，什么时候回收

**每棵 worktree 是完整 checkout，不是指针。** 实测（一个 Godot 游戏仓，2026-12-03）：git 跟踪 384 MB，其中 348 MB 是 `production/qa/evidence` 的测试证据；再加各树自己生成的 `build/maps` 120–240 MB、导出 exe 105 MB，一棵没清的树能到 650 MB。42 棵 = 12 GB。

三条命令：

```bash
node $S gc                      # 只读：可删 / live / dirty / unmerged，带大小
node $S gc --apply              # 删掉 merged + clean + 非 running 的树，并清登记
node $S status --disk           # 当前工人的树各占多少
```

可删要三条同时成立，缺一不可：

1. 分支已并入 `--base`（默认 `main`）；
2. `git status --porcelain` 为空（untracked 也算脏）；
3. 该 session 不在 pi-web 的 running/awaiting 里。

第 3 条不能省：刚 merge 完、还在收尾的工人，git 看着是 merged+clean，删了就把它的树抽走了。`--keep a,b` 额外保住某些名字；`--offline` 只在你确信没有工人在跑时用。指向主仓的只读观察者（`--cwd` 是仓库根）标 `root`，永不删除。

`fleet new` 建树前先看目标盘剩余空间，低于 `--min-free-gb`（默认 5）直接拒绝并提示 `gc`，不会先建树再失败。

**减少单棵体积比事后清理更划算：**

- **换会话不等于换树。** 上下文到 60% 要新会话时用 `fleet new w02b --cwd <原树> --force`，不要用 `--worktree` 新建一棵。
- **证据不要入库。** 单是一个 Godot 仓库的 evidence 就占 checkout 的 90%（348/384 MB）。产物写 `%TEMP%` 或 gitignored 目录，仓库里只留摘要。
- **导出物各树各一份。** `build/` 被 gitignore 不代表它不存在：一棵树的 `build/maps` 能到 240 MB，合并时不会被带走，只有删树才回收。开单前把它指到临时目录。

## 恢复

| 症状 | 判据 | 动作 |
|---|---|---|
| 工人空闲 | `status` 显示 `idle` | 正常。`send` 下一条，它会冷启动并从会话文件恢复 |
| 报告是上一单的 | `status` 里 STATUS 前面带 `~` | 正常：它比最后一次派活旧。等新报告，别拿旧 STATUS 验收 |
| 报告写好了但调度没醒 | `slots.log` 有该工人的 `SLOT_FREE`，且 `REPORT.md` 比 `ackedAt` 新 | 跑 `fleet wake --report <路径> --force`；下一单让工人用 `submit` |
| 机器重启 / pi-web 重启 | 侧栏里会话还在，`status` 显示 idle | 直接 `send`；不需要任何 resume 技巧，`POST /api/agent/[id]` 会从会话文件重开会话 |
| 工人卡住 | `pending` 不降、`isPromptRunning` 一直 true 且日志无新行 | `fleet abort <name>`，再 `send` 一句"停下手上的事，说明你卡在哪" |
| 工人问了一半就消失 | `REPORT.md` 有 `STATUS: BLOCKED` 但 `QUESTIONS.md` 为空 | 按"未完成"处理，不要按"他默认我会同意"处理 |
| 换了 run 名后看不到工人 | `status` 第一行的 `run=` 不是你预期的 | 用 `--run <name>` 或 `fleet run` 查它从哪来的 |

**未确认副作用的写操作不许重放**：工人被打断时如果正在改文件或跑命令，先查副作用（`git status`、目标文件、构建产物），再决定重做还是跳过。

## 已知风险（落地第一天要验的）

1. **空闲回收**：pi-web 默认 `PI_WEB_IDLE_TIMEOUT_MS=600000`（10 分钟）。会话空闲会被释放，下一次 `send` 冷启动。对派活无影响，但**对"工人挂一个 20 分钟的后台任务再 bg_wait"有影响**——唤醒依赖进程活着。未实测。测法：让一个工人 `bg_start` 一个 20 分钟的任务 + `bg_wait`，10 分钟后看它有没有被回收；会的话把该环境变量调大，或让工人前台等。
2. **路由是内部契约**：`/api/agent/new`、`/api/agent/[id]`、`/api/agent/running` 来自 pi-web 的 `AGENTS.md` 路由表，不是公开 API。升级 pi-web 前先 `--dry-run` 一条，形状变了立刻能看见。
3. **`prompt` 的应答里没有队列信息**：实测返回 `{"success":true,"data":null}`。排队状态只能从 `get_state` 的 `isPromptRunning` / `pendingMessageCount` / `queuedMessages` 读。**不要从 POST 应答推断"它开始跑了"。**
4. **Windows 路径**：`--worktree` 默认把工作树放在仓库同级的 `<repo>-worktrees/<name>`；`--worktree-path` 可以改。别把工作树放进仓库内。
5. **旧布局不自动迁移**：早期版本把工人放在 `.fleet/w/<name>/`。新脚本不读它；旧报告用 `fleet report --path <文件>` 看，或把目录整体移进某个 run 下。
6. **磁盘**：一棵 worktree 是完整 checkout 加上它自己的 `build/` 产物，和仓库大小同量级；不做 `fleet gc` 时死树只增不减。判据与减重手段见「磁盘」一节。

## 不做的事

- 不 push（用户没说推就不推）
- 不在工人的 worktree 里 `add` / `commit` / `merge`：脏树是「它还在写」，不是「它忘了提」；它没提交就让它提交，或下一单催它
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
