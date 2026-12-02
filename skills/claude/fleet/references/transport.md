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

`get_state` 返回里与本技能相关的字段：

```
isPromptRunning      true = 有一轮在跑
isStreaming          流式输出中
pendingMessageCount  排队中的消息数
queuedMessages       { steering: [...], followUp: [...] }
messageCount         会话消息数（冷启动后可能先是 0，别拿它当"没跑"）
contextUsage         { percent, contextWindow, tokens }
sessionFile          会话文件绝对路径
```

**没有 `disposition` 字段。** `prompt` 的应答是 `data: null`；"排队了吗"只能看 `get_state`。

## 命令

| 命令 | 底层 | 读什么 |
|---|---|---|
| `fleet new <name> --cwd <path>` | `POST /api/agent/new {type:"ensure_session"}` | 打印 session id；不产生模型调用 |
| `fleet new <name> --worktree <branch> [--base <ref>]` | 先 `git worktree add`，再 ensure_session | 工作树路径与分支 |
| `fleet dispatch <name> … --file TASK.md` | new + prompt，一次调用 | `accepted (running=… pending=…)` |
| `fleet send <name> --file\|--message` | `POST … {type:"prompt"}` | 同上；忙时 `pending` 会涨 |
| `fleet steer <name> --file\|--message` | `{type:"steer"}` | 当前工具跑完后、下次模型调用前送到 |
| `fleet follow-up <name>` | `{type:"follow_up"}` | 没有工具调用、没有 steer 时才送 |
| `fleet abort <name>` | `{type:"abort"}` | 停当前这一轮，会话还在 |
| `fleet status [--json]` | `GET /api/agent/running` + 登记表 | `running` / `awaiting` / `idle` |
| `fleet watch [--interval 15] [--max 3600]` | 同上，轮询 | 有槽位就退出并打印 `SLOT_FREE` / `SLOT_AWAITING` |
| `fleet report <name> [--lines 60]` | 读 `REPORT.md` | 没有 `STATUS:` 行会打印 `NO STATUS LINE — treat as NOT ASSESSED` |
| `fleet list` / `fleet forget <name>` | 登记表 | `forget` 只删登记，不删会话 |

退出码：`0` 正常 · `1` 失败 · `2` watch 超时 · `3` 连不上 pi-web · `64` 用法错误。

## 状态放在哪

`--root <dir>`（默认当前目录）下的 `.fleet/`：

```
.fleet/fleet.json        名字 → sessionId、cwd、branch、最近一次 send 的状态
.fleet/w/<name>/         TASK.md / REPORT.md / QUESTIONS.md / ANSWERS.md
```

`.fleet/.gitignore` 只忽略 `fleet.json`（机器本地）。`w/` 下的 TASK 与 REPORT 是审计线索，按项目习惯决定入不入库。

## 三个已知边界

1. **空闲回收。** 会话空闲超过 `PI_WEB_IDLE_TIMEOUT_MS`（默认 10 分钟）会被释放；下一次 `send` 冷启动。派活不受影响，但"后台任务 + `bg_wait`"的唤醒依赖进程活着——**未实测**，见 SKILL.md 的落地必测项。
2. **并发。** 这里没有"每父会话子代理上限"，限制变成了机器：3 个 Godot 实例、磁盘、内存。工人数按"同时能跑几个重命令"定，不按模型能力定。
3. **工作树卫生。** 一个工人一个 worktree；`git worktree list` 定期看，`fleet forget` 之后记得 `git worktree remove`（`forget` 不动文件系统）。

## 没有 pi-web 时的回退

同一套文件协议可以跑在 `pi -p` 上，代价是丢可见性、丢 `steer`、丢"空闲不退出"：

```bash
pi -p --session-id w01 --no-context-files "<TASK 内容>"
# 续跑：同一个 --session-id
```

判定用哪条：**要并发跑引擎、要看进度、要中途纠偏 → pi-web；一次性、无人值守、机器要腾出来 → pi -p。** 两条不要混着用同一个 `.fleet/fleet.json`。

## 变更检测

pi-web 升级后先跑这三条，形状对不上就是它变了：

```bash
node $S new probe --cwd . --dry-run        # 看 new 的 body
node $S send probe --message hi --dry-run  # 看 prompt 的 body
node $S status                             # 看 running 的字段
```
