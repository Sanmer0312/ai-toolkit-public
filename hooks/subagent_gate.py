#!/usr/bin/env python3
"""SubagentStop hook: the citation contract for delegated reports.

pi-code does not hand a SubagentStop hook the child's transcript
(`agent_transcript_path` is declared absent), so this gate cannot audit what the
subagent actually ran. It enforces the next best thing, on the text it does get:
a report that claims verification ("已核实", "已确认", "共 N 处", "逐条核对",
"未发现问题") must carry at least one concrete citation (`path:line`) or state
plainly that it did NOT verify.

That is enough to kill the dangerous shape — a confident, citation-free report
that the main session then copies into a review log.
"""

from __future__ import annotations

import re
import sys

from _common import block, payload_text, read_payload, strip_non_claims

CLAIM = re.compile(r"已核实|已确认|已逐条核对|逐条核对过|已全量检查|全量检查过|共\s*\d+\s*处|未发现问题|确认无误", re.I)
COUNT = re.compile(r"共\s*(\d+)\s*处")
CITATION = re.compile(r"(?:[\w./\\-]+\.(?:md|markdown|yaml|yml|json|py|gd|cs|sh|ts|toml|txt))(?::\d+|#L\d+|-L\d+)")
DISCLAIMER = re.compile(r"未核实|未验证|未能核实|无法核实|NOT ASSESSED|无法评估|凭经验|未逐条", re.I)


def main() -> None:
    payload = read_payload()
    if payload.get("stop_hook_active"):
        return
    if payload.get("hook_event_name") not in (None, "SubagentStop"):
        return

    message = strip_non_claims(payload_text(payload))
    if not message.strip():
        return
    if not CLAIM.search(message):
        return
    if DISCLAIMER.search(message):
        return

    citations = CITATION.findall(message)
    if citations:
        return

    counts = [int(n) for n in COUNT.findall(message)]
    hint = f"（还声称共 {max(counts)} 处）" if counts else ""
    block(
        "子代理回报校验（SubagentStop）：含「已核实/已确认/共 N 处」这类核查声明"
        f"{hint}，但通篇没有一个 `path:line` 出处。\n"
        "请二选一：\n"
        "① 给出证据：至少一处 `文件:行号`（例如 `design/gdd/meridian-cycle.md:637`），逐条对应你的结论；\n"
        "② 明确降级：写成「未逐条核实，以下为基于 grep 的初判」，或标注 NOT ASSESSED。\n"
        "主会话会把你的回报当事实写入评审日志，无出处的结论等于伪造证据。"
    )


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # fail open
        sys.stderr.write(f"subagent_gate: skipped ({exc})\n")
    raise SystemExit(0)
