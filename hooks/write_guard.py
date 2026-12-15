#!/usr/bin/env python3
"""PreToolUse hook for Write|Edit: write-time honesty.

Two refusals:

1. FUTURE DATE. A date later than today is refused unless the same line marks it
   as a plan ("计划 2026-11-15", "截止", "deadline"...). This is the exact shape
   of the 2026-11-15 incident: the model wrote tomorrow's date as "today" while
   annotating a decision that had just been taken.
2. APPROVED WITHOUT A MATCHING RECEIPT. Writing `Status: Approved` into a GDD
   whose content hash no longer matches its review receipt used to be refused.
   Since 2026-12-15 it is only reported (`stderr`), because the repository's own
   rule moved: `.claude/rules/design-change-discipline.md` §0 replaces
   "review, then mark Approved" with "get authorisation, edit, leave a trail".
   A refusal would contradict that rule and drive authors to leave a stale
   `In Review` rather than say what they mean — the contradiction that
   `.claude/docs/rules-reference.md` calls worse than either instruction alone.
   The observation is kept: "nobody reviewed this version" is still true.

One narrower refusal follows, for the always-loaded memory file:

3. NARRATIVE IN AGENTS.md. A line added there that carries both a date and a
   verdict word ("实测", "PASS", "验证通过"), with no pointer to where the detail
   lives, is refused. The file is read in every session, so such a line keeps
   asserting something about a build that has since moved on.

Everything else is allowed, and any failure inside the hook allows the write.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys

from _common import DATE_RE, block, is_future, looks_like_planned, read_payload, today_iso

APPROVED_RE = re.compile(r"Status\*{0,2}\s*[:：]\s*\*{0,2}\s*Approved", re.I)
GDD_PATH_RE = re.compile(r"(?:^|/)design/gdd/[^/]+\.md$", re.I)
DATE_WORDING = re.compile(r"不得|不要|禁止|未来的日期|将来日期", re.I)
# Documenting a DATE ERROR quotes the wrong date on purpose (a correction note, a
# changelog line, an audit record). Blocking that would make the honesty gate
# itself the reason a mistake stays undocumented — observed 2026-11-14, when it
# refused the correction note in review-log. An explicit "this was wrong" marker
# is the escape; a bare future date is still refused.
# A knowledge-base entry's `expires: 2026-12-15` and an INDEX.md line's
# `· expires 2026-12-10` both carry a FUTURE date by design (expires = fetched +
# 1 month) and are machine-parsed by scripts/kb-freshness.sh, so they cannot
# carry a "计划" marker without breaking that reader.  Skip the scheduling field
# itself; the rest of the file is still checked.
SCHED_LINE = re.compile(r"(?:^|[·|]\s*)expires[:\s]", re.I)

MARKS_A_MISTAKE = re.compile(r"更正|有误|写错|误记|误标|实为|原记|错写成|而不是|从未出现|不存在的日期", re.I)

# The always-loaded memory file is where a dated verdict turns into a fact that
# outlives its evidence. Narrow on purpose: a date AND a verdict word on the same
# line, no pointer to where the detail lives, no exemption marker.
AGENTS_MD_RE = re.compile(r"(?:^|[\\/])AGENTS\.md$", re.I)
NARRATIVE_DATE = re.compile(r"20\d{2}-\d{2}-\d{2}")
NARRATIVE_MARK = re.compile(r"实测|复验|验证通过|跑通|PASS", re.I)
NARRATIVE_POINTER = re.compile(r"README|archive|patches/|docs/", re.I)
NARRATIVE_EXEMPT = re.compile(r"计划|截止|排期|更正|有误|实为|原记|不得|禁止|示例|bak-", re.I)


def collect_texts(payload: dict) -> list[tuple[str, str]]:
    """(text, label) pairs to scan. pi's edit carries edits[] alongside the first
    pair, so the whole array has to be read — checking only new_string would miss
    every later hunk."""
    tool_input = payload.get("tool_input")
    if isinstance(payload.get("input"), dict):
        tool_input = tool_input or payload["input"]
    if not isinstance(tool_input, dict):
        return []
    texts: list[tuple[str, str]] = []
    for key, label in (("content", "content"), ("newText", "newText"), ("new_string", "new_string")):
        value = tool_input.get(key)
        if isinstance(value, str):
            texts.append((value, label))
    for index, entry in enumerate(tool_input.get("edits") or []):
        if isinstance(entry, dict):
            value = entry.get("newText") or entry.get("new_string")
            if isinstance(value, str):
                texts.append((value, f"edits[{index}]"))
    return texts


def check_future_dates(texts: list[tuple[str, str]], path: str) -> None:
    today = today_iso()
    hits: list[str] = []
    for text, label in texts:
        for lineno, line in enumerate(text.splitlines(), 1):
            if SCHED_LINE.search(line):
                continue
            for match in DATE_RE.finditer(line):
                iso = match.group(0)
                if not is_future(iso):
                    continue
                if looks_like_planned(line) or DATE_WORDING.search(line) or MARKS_A_MISTAKE.search(line):
                    continue
                hits.append(f"{label} 第 {lineno} 行：{iso}（真实日期 {today}）")
    # A new file whose NAME carries a future date (the archive/handoff naming trap).
    base = os.path.basename(path or "")
    for match in DATE_RE.finditer(base):
        if is_future(match.group(0)):
            hits.append(f"文件名：{base}（真实日期 {today}）")
    if hits:
        block(
            "诚实性闸门（write）：拒绝写入晚于今天的日期。真实日期是 "
            f"{today}（`date +%Y-%m-%d`）。\n"
            + "\n".join(f"- {hit}" for hit in hits)
            + "\n如果这确实是将来日期（计划、截止、排期），把该行改写成「计划 " 
            + today[:4] + "-…」再写；如果它本该是今天，改成 " + today + "。"
        )


def check_memory_narrative(texts: list[tuple[str, str]], path: str) -> None:
    """AGENTS.md loads in every session, so a dated verdict inside it keeps making
    a claim after the build it described is gone. Refuse only that shape: the
    line must carry a date AND a verdict word, must not point at where the detail
    lives, and must not be marked as a plan, a correction, an example, or a named
    backup file ("run.ts.bak-2026-11-30" is a filename, not a claim)."""
    if not path or not AGENTS_MD_RE.search(path.replace("\\", "/")):
        return
    hits: list[str] = []
    for text, label in texts:
        for lineno, line in enumerate(text.splitlines(), 1):
            if not (NARRATIVE_DATE.search(line) and NARRATIVE_MARK.search(line)):
                continue
            if NARRATIVE_POINTER.search(line) or NARRATIVE_EXEMPT.search(line):
                continue
            hits.append(f"{label} 第 {lineno} 行：{line.strip()[:100]}")
    if hits:
        block(
            "常驻记忆闸门：AGENTS.md 只收判据、可复制的命令、指针。下面这些行把带日期的验证叙事"
            "写进去了（日期 + 实测/PASS 一类结论词，且没有指向 README / archive）——"
            "这份文件每个会话都加载，升级之后它仍会被当成当前事实。\n"
            + "\n".join(f"- {hit}" for hit in hits)
            + "\n改法二选一：① 过程写进 patches/*/README.md 或 docs/pi-support/archive/，这里留一行指针；"
            "② 若这句本身就是判据，去掉日期和「实测/PASS」这类结论词，只留结论。"
        )


def receipt_for(path: str, cwd: str) -> str | None:
    """A GDD's receipt file: the review log that stamps its content hash
    (`design/gdd/meridian-cycle.md` -> `design/gdd/reviews/meridian-cycle-review-log.md`).
    `review-receipts.sh check` takes the RECEIPT as its first argument, not the file."""
    normalised = path.replace("\\", "/")
    match = re.search(r"(?:^|/)design/gdd/([^/]+)\.md$", normalised, re.I)
    if not match:
        return None
    name = match.group(1)
    if name.lower().endswith("-review-log"):
        return None
    candidate = os.path.join(cwd or "", "design", "gdd", "reviews", f"{name}-review-log.md")
    return candidate if os.path.isfile(candidate) else None


def check_approved(payload: dict, texts: list[tuple[str, str]], path: str, cwd: str) -> None:
    if not path or not GDD_PATH_RE.search(path.replace("\\", "/")):
        return
    if not any(APPROVED_RE.search(text) for text, _ in texts):
        return
    script = os.path.join(cwd or "", ".claude", "scripts", "review-receipts.sh")
    if not os.path.isfile(script):
        return
    receipt = receipt_for(path, cwd)
    if not receipt:
        return  # no receipt to compare against: stay silent rather than guess
    rel = os.path.relpath(path, cwd) if os.path.isabs(path) else path
    rel = rel.replace("\\", "/")
    try:
        done = subprocess.run(
            ["bash", script, "check", receipt, rel],
            cwd=cwd or None,
            capture_output=True,
            text=True,
            timeout=25,
        )
    except Exception:
        return  # fail open: a broken checker must not block a write
    output = f"{done.stdout or ''}\n{done.stderr or ''}"
    verdict = None
    for line in output.splitlines():
        match = re.match(r"^(UNCHANGED|CHANGED|NEW|GONE|UNRESOLVED):\s*(.+)$", line.strip())
        if match and match.group(2).strip().replace("\\", "/").endswith(rel.rsplit("/", 1)[-1]):
            verdict = match.group(1)
            break
    if verdict in ("UNCHANGED", None):
        return  # no verdict means the checker did not speak about this file
    # Advisory, not a refusal — see the module docstring, point 2. The question
    # ("did anyone look at this version?") is still worth seeing; it just no
    # longer decides whether the write happens.
    sys.stderr.write(
        f"write_guard: {verdict} — 这一版没有复审回执（{os.path.basename(receipt)}）。\n"
        "若本次改动已有用户授权，在 design/decisions.md 留一行即可标 Approved；"
        "否则保持 In Review。已允许写入。\n"
    )


def main() -> None:
    payload = read_payload()
    tool = str(payload.get("tool_name") or "").lower()
    if tool not in ("write", "edit", "multiedit"):
        return
    tool_input = payload.get("tool_input") or payload.get("input") or {}
    if not isinstance(tool_input, dict):
        return
    path = str(tool_input.get("file_path") or tool_input.get("path") or "")
    cwd = str(payload.get("cwd") or os.getcwd())
    texts = collect_texts(payload)
    if not texts:
        return
    check_future_dates(texts, path)
    check_memory_narrative(texts, path)
    check_approved(payload, texts, path, cwd)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # fail open
        sys.stderr.write(f"write_guard: skipped ({exc})\n")
    raise SystemExit(0)
