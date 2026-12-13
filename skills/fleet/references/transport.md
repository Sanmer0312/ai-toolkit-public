# transport —— 一个工人 = 一个 pi-web 会话

脚本：`scripts/fleet.mjs`（Node 22+，无依赖）。默认连接 `http://127.0.0.1:30141`，可用 `--url` 或 `PI_WEB_URL` 覆盖；服务器设了密码时给 `--password` 或 `PI_WEB_PASSWORD`。

## 三条被依赖的路由

这些是 pi-web 的内部路由（`AGENTS.md` 路由表），不是公开 API。形状变了就先修这里。

| 路由 | 请求 | 应答 |
|---|---|---|
| `POST /api/agent/new` | `{ cwd, type: "ensure_session" }` | `{ success, sessionId, model, thinkingLevel }` |
| `POST /api/agent/[id]` | `{ type, message }`，`type` ∈ `prompt` / `steer` / `follow_up` / `abort` / `get_state` / `set_model` | `prompt`：`{ success: true, data: null }` |
| `GET /api/agent/running` | — | `{ runningSessionIds, awaitingInputSessionIds, subagentsActiveSessionIds, … }` |

`POST /api/agent/[id]` 对**没在跑**的会话会先从会话文件重开再发命令——这就是"断电后直接 `send` 就能续"的依据，不需要任何 resume 参数；会话文件不存在时返回 404。

`fleet submit` / `fleet wake` 也用这条路由，收件人从 `fleet.json` 的 `dispatcher.sessionId` 读，body 就是一条普通 `prompt`。它不是后台任务完成通知，不经过 mailbox 补丁；调度会话在不在等、有没有 armed watch 都不影响它拉起一轮。

`get_state` 返回里与本技能相关的字段：

```
isPromptRunning      true = 有一轮在跑
isStreaming          流式输出中
pendingMessageCount  排队中的消息数（= steering + followUp，别再加一遍队列长度）
queuedMessages       { steering: [...], followUp: [...] }
messageCount         会话消息数（冷启动后可能先是 0，别拿它当"没跑"）
contextUsage         { percent, contextWindow, tokens }
sessionFile          会话文件绝对路径
```

**没有 `disposition` 字段。** `prompt` 的应答是 `data: null`；"排队了吗"只能看 `get_state`。

`awaitingInputSessionIds` 对应 pi-web 的 UI 请求（权限/选择弹窗），**不是**"工人提问后停回合"。工人停回合就是 `idle`，判断它卡在哪要读 `REPORT.md` / `QUESTIONS.md`。

## 命令

位置参数里的 `[<name>]` 都是「工人地址」：填 `name` 或 `id` 都行，`id` 优先（见下面「身份」）。CLI 形状没变，旧命令照抄可用。

| 命令 | 底层 | 读什么 |
|---|---|---|
| `fleet init <run>` | 建 `.fleet/<run>/`，写 `.fleet/RUN` | 之后本仓默认用这个 run |
| `fleet run` | 无请求 | 打印 `root` / `run`（含来源）/ `state` |
| `fleet new <name> --cwd <path>` | `POST /api/agent/new {type:"ensure_session"}` | 打印 session id；不产生模型调用 |
| `fleet new <name> --worktree <branch> [--base <ref>]` | 先 `git worktree add`，再 ensure_session | 工作树路径与分支 |
| `fleet new <name> … --force` | 同 worktree、新会话 | 上一轮的会话留在侧栏，登记表换到新 id；旧 sessionId 进 `previousSessions`（去重、最新在前、上限 5），旧会话的 bg 任务仍算这个工人的 |
| `fleet dispatch <name> … --file TASK.md` | 未登记：new + prompt；**已登记：直接 prompt** | `accepted (running=… pending=… ctx=…)`；`--file` 会被复制成 `<worker>/TASK.md`（带 TASK-ID / 回执 footer 的副本），**这个副本就是发给工人的 prompt**。带 `--task <plan-task-id>` 时还会更新该 run 的 `scheduler/state.json`；**这些全部按 run 解析结果落盘（`.fleet/RUN` 优先），漏带 `--run` 会三处一起落错** |
| `fleet send <name> --file\|--message` | `POST … {type:"prompt"}` | 同上；忙时 `pending` 会涨 |
| `fleet steer <name> --file\|--message` | `{type:"steer"}` | 当前工具跑完后、下次模型调用前送到 |
| `fleet follow-up <name>` | `{type:"follow_up"}` | 没有工具调用、没有 steer 时才送 |
| `fleet abort <name>` | `{type:"abort"}` | 停当前这一轮，会话还在 |
| `fleet status [--json] [--context]` | `GET /api/agent/running` + 登记表 + 各 `REPORT.md` + `~/.pi/agent/longrun/jobs` + `slots.log` + `HANDOFF.pending` | `running` / `awaiting` / `idle`，`bg=N` 在跑的后台任务（含 `previousSessions` 遗留的），最后一版 STATUS（`~` = 比派活旧），末尾两行：`watch armed` / `NO WATCH ARMED` 与未处理的槽位事件；顶部另有 `orphans: N` / `HANDOFF pending: <path>`（只在命中时出现）。`--json` 额外给 `dispatcher` / `orphans` / `handoffPending` |
| `fleet watch [--only a,b] [--settle 45] [--interval 15] [--max 3600]` | 同上，轮询 | 有槽位就退出并打印 `SLOT_FREE` / `SLOT_DIRTY` / `SLOT_IDLE_NO_REPORT` / `SLOT_AWAITING`；`SLOT_BUSY_BG` 不退出，继续等 |
| `fleet ready [<name>] [--base main] [--json]` | 纯磁盘：`~/.pi/agent/longrun/jobs/*.json` + `git status` + `git rev-list` + `REPORT.md` | 合并闸。全部通过才 `READY`；否则退出码 1 并逐条打印原因（当前会话的 bg 任务是 `background job … still running`，旧会话的是 `orphan: <jobId> from previous session <id>`）。不需要 pi-web 在线 |
| `fleet ack <name>` | 写 `ackedAt` | 读完/合完一份报告后的结束动作；没有它 `fleet gate` 会一直拦 |
| `fleet gate [--run <run>] [--json] [--verbose]` | 纯磁盘：registry + `REPORT.md` + longrun jobs | 退出码 1 = 有事等你（`fleet_gate` Stop hook 就靠这个拦回合）。两条判据：未读报告、in flight 但无 armed watch |
| `fleet report <name> …` | 读 `REPORT.md` | 默认头 25 行 + `FOR:` / `PENDING:` + STATUS；`FOR:` 与当前单不符会直接标出 |
| `fleet submit [<name>] --report <abs REPORT.md> [--from <draft>] [--no-wake]` | 读/写 `REPORT.md` + `POST /api/agent/<dispatcher>` | 校验 `FOR:` / `STATUS:`；同一 `taskId`+`FOR`+`STATUS`+内容只叫一次；`VERIFYING` 默认不叫（`--wake-any`）；退出 1 = 报告在盘上但没叫醒 |
| `fleet wake [<name>] [--report <abs REPORT.md>] [--force]` | 同上，不写报告 | 报告已写好、只差叫醒时用；`--force` 重发同一份 |
| `fleet report --path <file>` | 读任意文件 | 不需要登记，用来读旧台账或写在别处的报告 |
| `fleet list` / `fleet forget <name>` | 登记表 | `forget` 只删登记，不删会话、不删目录、不删 worktree |
| `fleet gc [--base main] [--keep a,b] [--apply] [--offline]` | `git worktree list` + `git merge-base` + `git status` + 各 run 的 `fleet.json`；`--offline` 跳过 running 查询 | 默认只读。`--apply` 删除 merged + clean + 非 running 的树并从登记表摘除；指向主仓的观察者标 `root`，不动 |
| `fleet status --disk` | 同上 + `du -sk` | 每个工人的树各占多少，末尾给合计 |

`report` 的输出选项：

| 选项 | 输出 |
|---|---|
| 无 | 头 25 行 + 省略提示 + STATUS |
| `--lines N` | 头 N 行 |
| `--tail N` | 末 N 行 |
| `--grep <re>` | 匹配行 + 行号 |
| `--status-only` | `名字 <TAB> 状态 <TAB> 行数 <TAB> 路径` |
| `--path <file>` | 换文件；没有 `STATUS:` 行会打印 `NO STATUS LINE — treat as NOT ASSESSED` |

退出码：`0` 正常 · `1` 失败 · `2` watch 超时 · `3` 连不上 pi-web · `64` 用法错误。

## 身份：id、previousSessions、orphans

契约真源：`C:\Users\25082\Documents\ai-toolkit\experiments\蜂群工作架构和harness自优化\fleet-experiment-2026-12-13\INTERFACE.md` §1–§4。这里只写怎么用、输出长什么样。

`fleet.json` 里每个条目都有一个或一组地址：

```json
{
  "dispatcher": {
    "id": "director",
    "sessionId": "<current>",
    "sessionFile": "<abs or empty>",
    "previousSessions": [{ "sessionId": "<old>", "sessionFile": "<abs>", "adoptedAt": "<ISO>" }],
    "at": "<ISO>"
  },
  "workers": [
    { "id": "w1", "name": "w1", "sessionId": "<current>", "sessionFile": "<abs or empty>",
      "previousSessions": [], "cwd": "<abs>", "branch": "<name or empty>" }
  ]
}
```

- **回退**：读的时候 `id = entry.id || entry.name`，dispatcher 的 `id = dispatcher.id || "director"`。没有 `id` 的旧 registry 照常工作，不需要迁移。
- **`previousSessions`**：这个条目以前用过的会话。`fleet new --force`、`fleet-adopt`（worker 与 director 都写）、以及 dispatcher 被**另一个**会话重新 stamp 时写入；写入时去重、最新在前、最多 5 条，并且不会把当前 `sessionId` 记进去。
- **寻址**：`resolveWorker` 先比 `id` 再比 `name`，都不中返回 null。`send` / `dispatch` / `steer` / `submit` / `ready` / `abort` / `ack` 都走它（`report` / `forget` 同一把解析器），所以这些命令的位置参数可以填 id。输出里印的始终是 `name`——目录、REPORT、worktree 都按 name 组织。

```text
# entry 是 { id: "w1", name: "grid-1" }：用 id 调，输出是 name
$ node scripts/fleet.mjs report w1 --run dual --root <root> --status-only
grid-1	DONE	5 lines	<root>\.fleet\dual\grid-1\REPORT.md
$ node scripts/fleet.mjs ready w1 --run dual --root <root> --base <ref>
grid-1  READY      master              <repo>
```

（`<root>` 是 `.fleet/` 所在的目录；这篇里的例子都在一个 tmp fixture 上跑，所以给了 `--root`。实际使用时它就是仓库根，可以省。）

- **后台任务归属**：`runningJobsFor` 匹配 `[sessionId, ...previousSessions[].sessionId]`，所以 `fleet status` 的 `bg=` 也包含旧会话留下的 job。没有 `sessionFile` 的旧记录仍按 `cwd` 回退。
- **orphans**：`fleet status --json` 的顶层字段，含义是「旧会话名下有 running job」：

```json
"orphans": [{ "role": "worker", "name": "w1", "sessionId": "<旧 id>", "jobId": "lr-old" }]
```

dispatcher 的旧会话命中时 `role` / `name` 都是 `"director"`；没有孤儿时 `[]`。文本模式只在 N > 0 时在顶部打一行 `orphans: N`。它本身不拦任何东西，真正拦合并的是 `fleet ready`。

- **ready**：旧会话的 job 判 NOT READY，原因写成 `orphan: <jobId> from previous session <id>`；当前会话的 job 仍是原来的 `background job <id> still running`。

```text
$ node scripts/fleet.mjs status --run demo --root <root> --json      # 本机 tmp fixture；路径已缩写
…
  "workers": [ { "id": "w1", …, "backgroundRunning": 1, "backgroundJobs": ["lr-old"] } ],
  "orphans": [ { "role": "worker", "name": "w1", "sessionId": "11111111-…", "jobId": "lr-old" } ],
  "handoffPending": null,
…
```

```text
$ node scripts/fleet.mjs ready w1 --run demo --root <root> --base <ref>
fleet ready: base=<ref>  1 worker(s)
w1    NOT READY  master              <repo>
   [FAIL] orphan: lr-old from previous session 11111111-1111-7111-8111-111111111111
   [ok] working tree clean
   [ok] 1 commit(s) on master since <ref>
   [ok] STATUS: DONE
   [ok] FOR: w1@20261213-150000
fleet ready: 1/1 not ready — do not merge, and do not commit in the worker's worktree.
```

`fleet new <name> --force` 是「同一个工人、新会话」：worktree 和 `name` 不变，registry 换成新 `sessionId`，旧 id 进 `previousSessions`，所以旧会话的 bg 任务不会变成无人认领。`fleet-adopt` 单独重登记时同样写 `previousSessions`。

## HANDOFF.pending

契约真源：`C:\Users\25082\Documents\ai-toolkit\experiments\蜂群工作架构和harness自优化\fleet-experiment-2026-12-13\INTERFACE.md` §6。文件是 `<stateDir>/HANDOFF.pending`，表示「上一次换会话没交接成功」。

```json
{ "version": 1, "newSessionId": "<id>", "handoffPath": "<abs>", "at": "<ISO>", "error": "<short>" }
```

fleet 这边只读：

```text
$ node scripts/fleet.mjs status --run demo --root <root>
fleet: run=demo (--run)  <root>\.fleet\demo
HANDOFF pending: <root>\.fleet\demo\HANDOFF.pending
orphans: 1
fleet: dispatcher=33333333… (submit wakes this session)
```

文本那行只在文件存在时出现，位置在 run 行之后、工人表之前。`--json` 里是顶层 `"handoffPending": "<abs>"`，文件不存在时为 `null`。

**谁写**：`extension.ts` 的 `switchViaPiWeb`（pi-web 逻辑切换）在 kickoff 失败时写这个文件、成功后删掉；写/删走 `harness/sleep/lib/handoff-pending.mjs`（同目录 tmp + rename 原子写，`version: 1` 五字段，`error` 截断 200 字符）。写失败或删失败只 `notify` 一条 warning，不改变切换本身的返回值（kickoff 失败仍是 `ok:false` + `reason: "kickoff failed: …"`）。TUI 分支（`performSwitch` 的 `ctx.newSession` 路径）按契约「可选」**未实现**，不写也不清这个文件。

## 状态放在哪

一个 run 一个目录：

```
.fleet/RUN                    # 可选，`fleet init` 写
.fleet/<run>/fleet.json       # dispatcher{id,sessionId,sessionFile,previousSessions} + 每个工人 {id,name,sessionId,sessionFile,previousSessions,cwd,branch,lastSentAt,lastState,taskId,ackedAt}
.fleet/<run>/<name>/          # TASK.md / REPORT.md / QUESTIONS.md / ANSWERS.md
.fleet/<run>/HANDOFF.pending  # 换会话没交接成功的标志；fleet status 读（写入方见「HANDOFF.pending」）
.fleet/<run>/slots.log        # 每次 watch 退出追加一行：时刻 / 事件 / 工人 / 摘要
.fleet/<run>/wakes.log        # 每次 submit/wake 追加一行：时刻 / 工人 / key / STATUS / dispatcher / sent|failed|deferred|self
```

`taskId` 是当前这一单的编号（`<name>@<YYYYMMDD-HHMMSS>`）：`dispatch`/`send --prompt` 换新，`steer`/`follow-up` 不动。
TASK.md 首行写 `TASK-ID: <id>`；REPORT.md 首行回声 `FOR: <id>`。工人还在跑时再派一单，新 TASK 落到 `TASK.queued-<stamp>.md`，TASK.md 不动。
REPORT 的 `PENDING:` 行（VERIFYING 时）说明它在等什么。

`run` 的解析顺序：`--run` → `$FLEET_RUN` → `.fleet/RUN` → `PI_SESSION_ID` 前 8 位 → `default`。`--state-dir` 直接指定整个目录，优先于以上全部。

`.fleet/.gitignore`（不存在时创建）忽略 `RUN` 与 `*/fleet.json`；`<run>/.gitignore` 忽略 `fleet.json`。项目想整目录不入库，把 `.fleet/.gitignore` 改成 `*` 即可，脚本不会覆盖已存在的文件。

早期版本的 `.fleet/w/<name>/` 是平铺布局，新脚本不读它；旧报告用 `fleet report --path <文件>` 看。

## 槽位判据

`watch` 不只看 `running` 集合，还要回答"这一单做完了吗"：

| 条件 | 结论 |
|---|---|
| 从没派过活（`lastSentAt` 为空） | 不是槽位 |
| 空闲，但有 `status: "running"` 的 longrun 任务属于这个工人（当前会话或 `previousSessions`） | `SLOT_BUSY_BG`，**不退出**。`bg_start` + `bg_wait` 会主动结束回合，`idle` 在这里不代表做完了 |
| `REPORT.md` 的 `FOR:` 等于当前 `taskId` | 槽位，立刻退出（`SLOT_FREE`，带 STATUS） |
| `FOR:` 缺失（旧报告）时回退到：mtime 晚于 `lastSentAt` | 同上 |
| `FOR:` 不等于当前 `taskId` | 不是槽位——那是上一单的报告，等新报告 |
| 同上，但工作树有未提交改动 | `SLOT_DIRTY`——它会退，但含义是"去让它提交"，不是"可以合了" |
| 空闲持续 ≥ `--settle` 秒且没有新报告 | 槽位，但标 `SLOT_IDLE_NO_REPORT`——可能是崩了，先查 `git status` |
| `awaitingInputSessionIds` 命中 | `SLOT_AWAITING`，有人在等 UI 弹窗 |

后台任务的归属靠 `sessionFile` 对 `sessionId` **或 `previousSessions` 里的任一 id**（pi-longrun 自己记的）；只有旧记录没有这个字段时才回退到 worktree 路径。
`git status` 里的 "stat 幻影"（`core.autocrlf` + `fscache`，内容一样但报 ` M`）不计入脏。

`--only a,b` 限定本次关注的工人（只按 `name`，不认 id）；`--max` 到期退出码 2。

**叫醒是另一条路：** 工人写完 REPORT 跑 `fleet submit --report <绝对路径>`，它把回执落盘后直接 `POST` 调度会话一条 prompt（与 `send` 同一条路由）。`--report` 的路径同时决定 run 目录与工人名，所以 worker 不需要 `--state-dir`，也不会误写进 worktree 的 `.fleet` 快照。同一份报告只叫一次（key = `taskId`+`FOR`+`STATUS`+内容 sha）；`VERIFYING` 默认延后到 DONE/BLOCKED，`--wake-any` 强制。叫醒失败时报告仍在盘上，退出 1，重跑 `fleet wake --report <路径>` 即可。

**槽位会丢。** `bg_start` 与 `bg_wait` 不在同一回合时，`watch` 照样会在槽位到达时退出并打印，但没人接住——进程已结束，唤醒无处可去。
所以每次 `watch` 退出都会往 `slots.log` 追一行；`fleet status` 把「时刻晚于该工人最后一次派活」的条目列为未处理：

```
fleet: watch armed (w4-spawn-watch4-5133, 65s) — a free slot will wake this session
fleet: 2 slot event(s) newer than the last dispatch — nobody acted on these:
  20:28:47  SLOT_FREE w4-spawn  REPORT: BLOCKED
```

`watch armed` 的判据：`~/.pi/agent/longrun/jobs` 里有一个 `status: "running"`、`command` 含 `fleet.mjs watch`、`sessionFile` 含本会话 `PI_SESSION_ID` 的任务。
没有它时，结束回合就等于把下一个槽位丢掉；无事可做时直接跑前台 `watch`，结构上丢不了。

## 三个已知边界

1. **空闲回收。** 会话空闲超过 `PI_WEB_IDLE_TIMEOUT_MS`（默认 10 分钟）会被释放；下一次 `send` 冷启动。派活不受影响，但"后台任务 + `bg_wait`"的唤醒依赖进程活着——**未实测**，见 SKILL.md 的落地必测项。
2. **并发。** 这里没有"每父会话子代理上限"，限制变成了机器：3 个引擎实例、磁盘、内存。工人数按"同时能跑几个重命令"定，不按模型能力定。
3. **工作树卫生。** 一个工人一个 worktree；`fleet gc`（只读）看哪些可删，`fleet gc --apply` 删 merged + clean 的树。`forget` 不动文件系统，删树仍然靠 `gc`。

## 没有 pi-web 时的回退

同一套文件协议可以跑在 `pi -p` 上，代价是丢可见性、丢 `steer`、丢"空闲不退出"：

```bash
pi -p --session-id w01 --no-context-files "<TASK 内容>"
# 续跑：同一个 --session-id
```

判定用哪条：**要并发跑引擎、要看进度、要中途纠偏 → pi-web；一次性、无人值守、机器要腾出来 → pi -p。** 两条不要混着用同一个 run 目录。

`submit` / `wake` 需要 pi-web：服务器不可达时报告仍然落盘/保留，命令退出 1；等服务器回来重跑 `fleet wake --report <路径>` 即可。

## 变更检测

pi-web 升级后先跑这三条，形状对不上就是它变了：

```bash
node $S new probe --cwd . --dry-run        # 看 new 的 body
node $S send probe --message hi --dry-run  # 看 prompt 的 body
node $S status                             # 看 running 的字段
```
