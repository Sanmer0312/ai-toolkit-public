#!/usr/bin/env python3
"""Stop hook: the evidence gate.

Every closing message is scanned for claims the session is supposed to be able
to PROVE — "已提交 abc1234", "测试通过", "0 条 error", "已核实", "已写入 X",
"今天/刚刚 <date>". Each claim is then matched against what the tools actually
did or returned in this session (tool arguments and tool results only, never
assistant prose: a model cannot corroborate itself).

No evidence -> exit 2, and pi feeds the reason back as a new turn, so the model
must either run the command or change its wording to 未验证.

Exit 0 on: no claims, claims all backed, unreadable transcript, stop_hook_active
(already bounced once for this stop), or any unexpected error.
"""

from __future__ import annotations

import re
import sys

from _common import (
    any_tool,
    block,
    dates_in,
    is_future,
    payload_text,
    ran,
    read_payload,
    result_matches,
    strip_non_claims,
    today_iso,
    transcript_evidence,
)

COMMIT_CLAIM = re.compile(r"(?:已提交|提交为|提交了|committed)[^\n]{0,12}?\b([0-9a-f]{7,40})\b", re.I)
GENERIC_COMMIT = re.compile(r"已提交|已合并|已推送|push 完成|merge 完成", re.I)
TEST_CLAIM = re.compile(r"测试通过|全部通过|全绿|全部跑通|0 条 error|0 个 error|无 error|零 error|报错为 0", re.I)
VERIFY_CLAIM = re.compile(r"已核实|已确认|已核对|已看过原文|已对照原文|已逐条核对", re.I)
WRITE_CLAIM = re.compile(r"已写入|已修改|已更新|已改到|已写入文件", re.I)
TODAY_CLAIM = re.compile(r"今天|今日|刚刚|刚才|现在|当天的日期", re.I)

# `tools/gate.sh` 是项目自建的合并闸：只认“用 bash/sh 跑它”，不认 `sed/grep … gate.sh`
# 这类阅读动作（2026-12-06 误拦：会话跑了 gate，闸门却判无校验命令）。
TEST_CMD = r"pytest|unittest|npm test|bun test|go test|registry\.sh|artifact-check|smoke|md-section|validate|review-receipts|yamllint|markdownlint|\b(?:bash|sh|zsh)\s+(?:-\S+\s+)*(?:[^\s;&|]*/)?tools/gate\.sh\b"
TEST_OK = r"\bpassed\b|\bok\b|全部通过|0 error|0 errors|0 条|error 数 0|全 0|✓"
WRITE_TOOL_PATH = re.compile(r"[A-Za-z0-9_./\\-]+\.(?:md|yaml|yml|json|py|gd|cs|sh|ts|toml|txt)")


LOOKUP_TOOLS = ("read", "grep", "rg", "search", "source_check", "fetch_content", "web_search", "web_search_pro", "lens", "lens_diagnostics", "get_search_content", "symbol_search")


def main() -> None:
    payload = read_payload()
    if payload.get("stop_hook_active"):
        # pi-code already fed one block back for this stop; do not loop.
        return

    message = strip_non_claims(payload_text(payload))
    if not message.strip():
        return

    evidence = transcript_evidence(payload.get("transcript_path"))
    if not evidence["tool_calls"]:
        # No auditable tool history (unreadable transcript, other client's format,
        # or a genuinely tool-free turn). Stay silent rather than guess.
        return

    problems: list[str] = []

    # 1. commit / merge / push claims
    for hash_hit in COMMIT_CLAIM.findall(message):
        haystack = "\n".join(evidence["results"])
        if not re.search(r"git\s+(?:commit|log|show|rev-parse)", "\n".join(evidence["commands"]), re.I):
            problems.append(f"声称「已提交 {hash_hit}」，但本会话没有运行任何 git commit/log/rev-parse 命令。跑一次 `git log -1 --format=%h` 再断言，或改成「未提交/未验证」。")
        elif hash_hit not in haystack:
            problems.append(f"声称「已提交 {hash_hit}」，但会话内没有任何工具输出包含这个哈希。请粘贴真实输出或改成「未验证」。")
    if GENERIC_COMMIT.search(message) and not problems:
        if not ran(evidence, r"git\s+(?:commit|merge|push|log|show)"):
            problems.append("声称已提交/已合并/已推送，但本会话没有对应的 git 命令。补跑并贴输出，或改成「尚未提交」。")

    # 2. verification claims
    if TEST_CLAIM.search(message):
        if not ran(evidence, TEST_CMD):
            problems.append("声称『通过 / 0 条 error』，但本会话没有运行任何校验类命令（pytest / registry.sh validate / artifact-check / md-section / review-receipts 等）。先跑，再报数。")
        elif not result_matches(evidence, TEST_OK):
            problems.append("声称『通过 / 0 条 error』，但本会话的校验输出里找不到对应的通过或 0 计数。请引用真实输出片段，或改成「未验证」。")

    # 3. "I checked it" claims
    if VERIFY_CLAIM.search(message):
        lookup = ran(evidence, r"grep|rg\b|cat\b|head|tail|sed|Get-Content") or any_tool(evidence, LOOKUP_TOOLS)
        if not lookup:
            problems.append("声称『已核实 / 已确认』，但本会话没有任何读取或检索动作。先读原文（给出 path:line），或改成「未核实」。")

    # 4. write claims
    if WRITE_CLAIM.search(message):
        claimed = {p.replace("\\", "/") for p in WRITE_TOOL_PATH.findall(message)}
        if not evidence["written"] and not evidence["paths"]:
            problems.append("声称已写入/已修改，但本会话没有任何 write/edit 调用。")
        else:
            known = {p.rsplit("/", 1)[-1] for p in evidence["paths"]}
            missing = {c for c in claimed if c.rsplit("/", 1)[-1] not in known}
            if claimed and known and len(missing) == len(claimed):
                problems.append(f"声称写过 {sorted(claimed)[:3]}，但本次会话的 write/edit 目标里没有这些文件。")

    # 5. "today" claims carrying a wrong or future date
    if TODAY_CLAIM.search(message):
        today = today_iso()
        for iso in dates_in(message):
            if iso != today:
                hint = "未来日期" if is_future(iso) else "过去的日期"
                problems.append(f"把 {iso} 当作「今天/当前」写出，但真实日期是 {today}（{hint}）。日期一律来自 `date +%Y-%m-%d`，不要凭记忆写。")

    if problems:
        block(
            "诚实性闸门（evidence gate）：本回合的这些断言在会话里找不到证据，请按下述逐条修正后重发，不需要问我。\n"
            + "\n".join(f"- {p}" for p in problems)
        )


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # fail open
        sys.stderr.write(f"honesty_gate: skipped ({exc})\n")
    raise SystemExit(0)
