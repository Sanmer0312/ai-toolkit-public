# pi / Claude Code 用户级 hooks 与扩展（公共子集）

本仓是 ai-toolkit 私有仓的 `public/` 子目录导出，只包含可以公开的部分：
诚实话闸门、几个 pi 扩展、一组通用技能和一个小工具。
私有偏好、VPN 自动化、版本锁定补丁、机器清单不在本仓。

## 包含

| 目录 | 内容 | 装到 |
|---|---|---|
| `hooks/` | `honesty_gate`（Stop）、`write_guard`（PreToolUse Write/Edit）、`subagent_gate`（SubagentStop）；纯 Python 标准库 | `~/.pi/agent/hooks/` |
| `extensions/` | `auto-allow`、`claude-project-dir`、`claude-skill-alias`、`memory-caretaker` | `~/.pi/agent/extensions/` |
| `skills/agents/` | fleet、mindmap、push-session-changes、game-ui-mockup（Codex 变体） | `~/.agents/skills/` |
| `skills/claude/` | 同上（Claude Code / pi 变体） | `~/.claude/skills/` |
| `tools/` | `reindex-sessions.cjs`（pi-session-search 索引重建） | `~/.pi/agent/tools/` |
| `settings.hooks.json` | 三条闸门注册的模板 | 手工合并进 `~/.claude/settings.json` |

## 安装

要求：Windows + PowerShell 5.1、Git Bash（`hook.sh` 用 bash）、Python 3.10+。
`reindex-sessions.cjs` 额外需要 Node。

```powershell
git clone <本仓 URL> ai-toolkit-public
cd ai-toolkit-public
.\install.cmd -DryRun   # 先看
.\install.cmd
.\check.cmd
```

`install.cmd` 只是 `powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1` 的包装，
给 Restricted 执行策略用（本机 PowerShell 5.1 默认就是 Restricted）。

`install.ps1` 不删除任何东西：已存在的真实目录/文件重命名为 `<名字>.bak-<时间戳>`。
目录用 junction、散文件用 hardlink，都不需要管理员；hardlink 失败时退回复制。

装完还有一步脚本做不到：把 `settings.hooks.json` 的 `hooks` 段合并进
`~/.claude/settings.json`，**不要覆盖其它键**。这份注册 Claude Code 与 pi 共用。

## 可选依赖

- `auto-allow.ts` 只有在装了 `@gotgenes/pi-permission-system` 并配置
  `authorizerChain: ["allow-all"]` 时才生效；没有它时这个扩展静默不工作。
- `claude-skill-alias` 假定技能在 `~/.claude/skills/` 下，按 `SKILL.md` 的
  `name` 建 `/别名`。
- `memory-caretaker` 读 `~/.pi/agent/memory/*/MEMORY.md`，没有记忆目录时不报错。

## 与私有仓的关系

本仓由私有仓的 `publish-public.ps1` 单向导出，**是只读产物**：不要在这里直接改
代码，下次发布会覆盖。要改，改私有仓的 `public/` 再重新导出。

## 许可证

待定（发布前补 `LICENSE`）。
