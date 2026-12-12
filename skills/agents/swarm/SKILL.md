---
name: swarm
description: 用 harness/swarm 最小调度器开群或接管一次 run（init → plan preview → 用户 approve → tick/start → verify → merge）。当用户说“进蜂群模式、开群、蜂群跑一个任务、派活给工人、继续上次的 run、看 run 状态”时使用。只适用于带 harness/swarm/swarm.mjs 的仓库。
---

# 蜂群（swarm）入口

这是一个**调度器 CLI 的入口技能**，不是另一种 agent 模式。没有 `/swarm` 开关可切；进入蜂群 =
在一个有 `harness/swarm/swarm.mjs` 的仓库里，按下面的顺序开一个 run 或接管已有的 run。

## 0. 先定位

```powershell
git rev-parse --show-toplevel
Test-Path harness/swarm/swarm.mjs
```

- 有：cd 到仓库根，继续。
- 没有：蜂群实验在 ai-toolkit 的 `experiments/蜂群工作架构和harness自优化/`；仍找不到就问用户要路径。
  **不要自己写一个新的调度器。**

读同目录的 `harness/swarm/README.md`（“一条任务的完整路径”“命令”“边界”三节）。细节以那里为准；
本技能只放入口和纪律，避免两处漂移。

## 1. 硬规则（违反即停）

1. **approve 只能由用户发起。** 你可以跑 `plan --preview`，把 `preview.r<N>.md` 和三个 hash 交给用户；
   `approve` 必须用户自己敲，或用户明确说“以我的名义批”。`by` 是自报字段，别把它当成身份证明。
2. 不手改 `runs/<run>/state.json`、`plan.json`、`preview.r*.md`、`approvals/*.json`、`REPORT.md`。
   要改计划走 `plan --revise`（revision+1，旧 approve 自动失效）。
3. 不替 worker commit。调度器在 REPORT 之后自己 `git add -A && commit`。
4. **PASS 只来自 checker。** REPORT 里的 `STATUS: DONE` 只是“我干完了”，不是验收。
5. 任何计划/验收标准/写范围/人数变化 → `plan --revise` → 重新 preview → 重新 approve。
6. `--root` 只给测试用；正常 run 不要传。

## 2. 开一个新 run

```powershell
node harness/swarm/swarm.mjs init my-run --plan <plan.json> `
  --merge-target main `
  --worker-cmd "node harness/swarm/fake-worker.mjs"

node harness/swarm/swarm.mjs plan my-run --check
node harness/swarm/swarm.mjs plan my-run --preview
```

到这里停下，把 preview 文件和三个 hash 给用户：

- `runs/my-run/preview.r1.md`
- `preview_sha256`（`plan --preview` 打印）
- `criteria_sha256` / `plan_sha256`（`runs/my-run/criteria.r1.sha256` 里两行）

用户批准后（用户执行，或用户明确授权你执行）：

```powershell
node harness/swarm/swarm.mjs approve my-run --scope plan --by <用户> `
  --preview-sha256 <hash> --criteria-sha256 <hash> --plan-sha256 <hash>
```

需要扩编（roster 的 `expansion_not_approved`）时再批 `--scope expansion`。然后：

```powershell
node harness/swarm/swarm.mjs start my-run --interval-ms 2000
```

`start` 是前台循环，跑到 `done` / `paused` / `failed` 为止。会话里不要阻塞几十分钟：
用所在 harness 的后台机制跑它（pi：`bash run_in_background` 或 `bg_start`），然后用 `status` 轮询/收尾。
`Ctrl-C` 不杀 worker；下次 `start` 会从 `state.json` 接上。

换真 agent 工人（会花模型调用，先问用户）：

```powershell
node harness/swarm/swarm.mjs init my-run --plan <plan.json> --merge-target main `
  --worker-cmd "node harness/swarm/workers/pi-worker.mjs"
```

## 3. 接管已有 run

```powershell
node harness/swarm/swarm.mjs status my-run
node harness/swarm/swarm.mjs log my-run --tail 30
node harness/swarm/swarm.mjs start my-run
```

先看 `run_state` 和每个任务的 `state`：

- `running` + `dispatched`：worker 还在跑，继续 `start` 等；
- `paused` + `waiting_user`：有任务 `blocked`（REPORT BLOCKED 或 checker NOT_ASSESSED），需要人工看
  `runs/my-run/tasks/<id>/REPORT.md` 与证据，处理后 `start`；
- `paused` + `budget_exhausted`：wall 预算用完，不再派新活；
- `failed`：有任务用尽尝试且 checker FAIL，看 `runs/my-run/tasks/<id>/a<N>/verify.json`；
- `done`：全部 `accepted`。

## 4. 作为一个工人会话

只在被 fleet / `pi-worker.mjs` 派活时发生：

1. 读 `runs/<run>/tasks/<id>/TASK.md`；
2. 只在它给的 `WORKTREE` 里、只改它列的写范围；
3. 按格式把 `REPORT.md` 写到它给的绝对路径；
4. 不 commit、不改 `state.json`、不碰 checker。

## 5. 失败处置

| 看到的 | 下一步 |
|---|---|
| `exit 7` / `GATE: closed` | 未审批、hash 变了或 roster 不足；不要绕，重新 preview/approve 或改 roster |
| `exit 2` + `waiting_user` | 打开 blocked 任务的 REPORT 与 `verify.json`，人工决定；不要手改 state |
| `exit 4` | checker FAIL 且尝试用尽；看 `verify.json` 的 `checks`，改计划/代码后 `plan --revise` |
| `exit 5` | wall 预算用尽；调预算或缩任务，重新 revise |
| `path_violation` | worker 改了写范围外的文件；改 `paths`（revise）或换 worker |
| `no_diff` | worker 没产出；换 worker 或把任务写具体 |
| `merge_conflict` / `post_merge_gate` | 已自动回滚；调任务顺序/写范围后重试 |

## 6. 汇报格式

每次汇报至少给：

- `run_state` 与 `run_reason_code`；
- 每个任务：`state` / `attempt` / `verify_status` / `merge_commit`（若有）；
- gate 是 open 还是 closed，closed 的 `errors`；
- 下一步是“继续 start”“等用户 approve”还是“人工处理 blocked”。

不要写“应该没问题”；没跑就说没跑，没验证就说没验证。
