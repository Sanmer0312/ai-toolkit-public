---
name: push-session-changes
description: 把当前会话中涉及的改动提交（commit）并推送（push）到远端。仅在用户显式调用 /push-session-changes 或明确要求“提交并推送本次会话的改动”时使用。
disable-model-invocation: true
---

# 提交本次会话的改动到远端

把**本次会话中你（当前 harness）修改/新增/删除过的文件**提交并推送到远端。不要夹带与本次会话无关的改动。

## 步骤

1. **确认仓库与分支**
   - `git rev-parse --show-toplevel` 确认在 git 仓库内；不是仓库则告知用户并停止。
   - `git branch --show-current` 获取当前分支，以这条命令的实时输出为准，不要用会话开头的 git 状态快照判断。
     - 在非默认分支上：**直接提交到当前分支，不新建分支**，无论分支名是否与本次任务相符。
     - 只有在默认分支（main/master）上或处于 detached HEAD（输出为空）时，才新建分支（如 `<harness>/<简短主题>`，例如 `claude/xxx`、`codex/xxx`）再提交。
   - `git remote -v` 确认存在远端；没有则告知用户并停止。

2. **确定本次会话涉及的文件**
   - 回顾本次对话中你用 Edit/Write/NotebookEdit/Bash 等修改过的文件，列出清单。
   - 运行 `git status --short` 与 `git diff`，对照清单。
   - 工作区里存在但**不在清单中**的改动（用户自己的改动、其他会话的改动）：不要暂存，在最终回复中提示用户。
   - 如果无法判断某个文件是否属于本次会话，先询问用户。

3. **安全检查**
   - 不提交疑似密钥/凭据文件（`.env`、`*.pem`、`credentials*`、含 token 的配置等）；发现则排除并告知用户。
   - 不提交大型构建产物、依赖目录（`node_modules/`、`dist/` 等），除非项目本来就跟踪它们。
   - **是否排除只看 `git ls-files <path>`，不看 `.gitignore`**：已被跟踪的文件不是排除项，即使路径匹配 `.gitignore`。属于本次会话改动就照常提交。

4. **暂存并提交**
   - 仅按完整文件路径 `git add <file>...`，不要传目录，不要用 `git add -A` / `git add .`。
   - 参考 `git log -5 --oneline` 的风格撰写提交信息：简明描述“做了什么/为什么”，用户用中文则可用中文。
   - 提交信息末尾加上署名，**不要照抄固定的模型名**，按以下顺序取值：
     1. 会话中 system-reminder 给出的 attribution 行，有则原样使用；
     2. 否则用当前实际运行的模型名，格式为：
        ```text
        Co-Authored-By: <harness 名> <当前模型名> <noreply@anthropic.com>
        （Claude Code 写 `Claude`，pi / Codex 写 `Codex`；不要写死另一个）
        ```
   - **`git add` 报“路径被 .gitignore 忽略”时不要想当然**：多个路径一起传时，只要有一个路径被拒，整条命令都会失败退出，其余文件也不会被暂存、也不会有提交。此时必须先逐个核实，不得直接得出“该文件不该提交/没被提交”的结论：
     - `git ls-files <path>` 看文件是否**已被跟踪**。已跟踪的文件即使匹配 `.gitignore` 也照常显示修改（`git status` 里的 `M`），可以正常 `git add` 并提交，属于本次会话改动就应一并提交。
     - 未被跟踪且被忽略的文件（如纯临时文件）才排除，并在汇报中说明原因；不要用 `git add -f` 强加。
     - 重新 `git add` 后用 `git status --short` 确认暂存区内容再提交。
   - 使用 heredoc 传递多行信息。**不要**使用 `--no-verify`、`--no-gpg-sign`；pre-commit hook 失败时，修复问题后重新提交（新建提交，不要 amend）。

5. **推送**
   - 分支已有上游：`git push`。
   - 没有上游：`git push -u origin <当前分支>`。
   - **禁止** `--force` / `--force-with-lease`。若被拒绝（远端有新提交），先 `git pull --rebase` 后重试；有冲突则停下来向用户说明，不要擅自解决破坏性冲突。
   - **推不到 github.com 是常态，不是事故**：先按 `~/.pi/agent/docs/network-fallback.md` 的三类分诊定性——`Empty reply` / `Could not connect` / `timeout` 是传输层不通，`401` / `Permission denied (publickey)` 是认证问题，两者动作相反，别混为一谈。
   - 定性后**只重试一次**；不换协议（不转 SSH）、不改远端 URL、不探系统代理端口、不读 `~/.ssh`（会被 cc-safety-net 拦下）。仍不通：**本地提交就是本次的交付**，不为“让推送通过”回退、`--amend`、拆提交或重写历史，工作区保持干净；停下告知用户 commit hash 与信息、`git rev-list --left-right --count '@{upstream}...HEAD'` 结果（应形如 `0\t1`）、报错原文，以及开代理后的命令（`git push` 或 `git -c http.proxy=http://127.0.0.1:<port> push`）。汇报分「**提交：已完成** / **推送：待用户开代理后自行推送**」两段写，不要把这件事整体写成“失败”。

6. **汇报**
   - 汇报前用 `git show --stat HEAD` 核对**实际**进入提交的文件，以此为准；不要凭记忆或推测说“某文件没提交/已提交”。
   - 简要说明：提交了哪些文件、commit hash 与信息、推送到的分支/远端。
   - 如有未提交的无关改动或被排除的敏感文件，单独列出。
   - 若远端是 GitHub 且推送的是新分支，可附上 `gh pr create` 的提示，但不要自动创建 PR。

## 边界情况

- 本次会话没有产生任何改动：告知用户“没有需要提交的改动”，不要创建空提交。
- 当前目录不是仓库、或涉及多个仓库：逐个仓库分别处理，并分别汇报。
- 推送因网络不可达而失败：按步骤 5 的做法收尾——不重试第二轮、不换协议绕过，交付本地提交并把推送交给用户，汇报写明「待用户开代理后自行推送」。
