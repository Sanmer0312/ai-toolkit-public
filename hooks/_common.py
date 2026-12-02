"""Shared helpers for the honesty hooks.

Design rules (deliberate, see docs/pi-support/archive/2026-11-15-记忆库迁移缺口.md):

* FAIL OPEN. A hook that crashes or cannot read its input must never block a
  write or hold a turn. Every entry point wraps its body in try/except and
  exits 0 on anything unexpected.
* DO NOT JUDGE WHAT YOU CANNOT SEE. If the transcript yields no recognisable
  tool calls, the gate stays silent. That is what makes these hooks safe under
  BOTH pi and Claude Code: pi's session JSONL and Claude's transcripts have
  different record shapes, and an unreadable transcript must degrade to
  "no audit", never to "guilty".
* Exit 2 + stderr is the block channel (pi-code hooks/decisions.ts), with the
  JSON `{"decision":"block","reason":...}` form as the fallback.
"""

from __future__ import annotations

import datetime as _dt
import json
import os
import re
import sys
from typing import Any, Iterable

# The gates read UTF-8 JSON from the host and write UTF-8 reasons back.  Forcing
# the streams here makes the hooks correct even when they are invoked directly
# (not through hook.sh, which also exports PYTHONIOENCODING=utf-8).
for _stream in (sys.stdin, sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

DATE_RE = re.compile(r"\b(20\d{2})-(\d{2})-(\d{2})\b")
FENCE_RE = re.compile(r"```.*?```", re.S)
QUOTE_LINE_RE = re.compile(r"^\s*>\s", re.M)


def _force_utf8() -> None:
    """The block reason is fed back to the model as text. On a Chinese Windows the
    child's stdout/stderr default to cp936 while pi-code decodes UTF-8, which turns
    every refusal into mojibake (observed 2026-11-14 end-to-end)."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


_force_utf8()


def today_iso() -> str:
    return _dt.date.today().isoformat()


def read_payload() -> dict:
    # Read BYTES and decode UTF-8 explicitly.  sys.stdin.read() decodes with the
    # OS locale (cp936 on this machine), which turns every Chinese character into
    # mojibake and silently kills every Chinese pattern in all three gates
    # (observed 2026-11-15: 计划 -> 璁″垝, TEST_CLAIM/COMMIT_CLAIM/VERIFY_CLAIM/
    # WRITE_CLAIM/TODAY_CLAIM all stopped matching, so the honesty gate was a
    # no-op in a Chinese-language project).
    try:
        raw = sys.stdin.buffer.read().decode("utf-8", errors="replace")
    except Exception:
        raw = sys.stdin.read()
    if not raw.strip():
        return {}
    try:
        data = json.loads(raw)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def block(reason: str) -> None:
    """Refuse: pi-code treats exit 2 + stderr as the block reason fed back to the
    model (Claude's PreToolUse/Stop contract). The JSON form is printed as a
    fallback for hosts that look for it."""
    sys.stderr.write(reason.rstrip() + "\n")
    sys.stdout.write(json.dumps({"decision": "block", "reason": reason}, ensure_ascii=False) + "\n")
    raise SystemExit(2)


def strip_non_claims(text: str) -> str:
    """Drop the regions where a phrase is a QUOTE or an EXAMPLE rather than a
    claim: fenced code blocks and block quotes. Keeps inline code, because a
    claim usually names its path inline."""
    if not text:
        return ""
    out = FENCE_RE.sub(" ", text)
    out = QUOTE_LINE_RE.sub("", out)
    return out


def _strings(node: Any, out: list[str]) -> None:
    if isinstance(node, str):
        if node:
            out.append(node)
    elif isinstance(node, list):
        for item in node:
            _strings(item, out)
    elif isinstance(node, dict):
        for key in ("text", "content", "output", "stdout", "result"):
            if key in node:
                _strings(node[key], out)


def _walk(node: Any, evidence: dict) -> None:
    if isinstance(node, list):
        for item in node:
            _walk(item, evidence)
        return
    if not isinstance(node, dict):
        return

    kind = node.get("type") or node.get("role")
    name = node.get("name")
    args = node.get("arguments") or node.get("input")

    # pi: {type:"toolCall", name, arguments}; Claude: {type:"tool_use", name, input}
    if kind in ("toolCall", "tool_use", "tool_call") and isinstance(name, str):
        evidence["tool_calls"] += 1
        evidence["tools"].add(name.lower())
        flat = json.dumps(args, ensure_ascii=False) if isinstance(args, (dict, list)) else str(args or "")
        low = name.lower()
        if low in ("bash", "powershell", "shell", "run_command"):
            cmds = []
            if isinstance(args, dict):
                for key in ("command", "cmd", "script"):
                    value = args.get(key)
                    if isinstance(value, str):
                        cmds.append(value)
                    elif isinstance(value, list):
                        cmds.extend(str(v) for v in value)
            evidence["commands"].extend(cmds)
        if low in ("write", "edit", "multiedit", "notebookedit", "str_replace_editor"):
            if isinstance(args, dict):
                for key in ("path", "file_path"):
                    value = args.get(key)
                    if isinstance(value, str):
                        evidence["paths"].add(value.replace("\\", "/"))
                for key in ("edits",):
                    for entry in args.get(key) or []:
                        if isinstance(entry, dict):
                            text = entry.get("newText") or entry.get("new_string") or ""
                            evidence["written"].append(str(text))
                for key in ("content", "new_string", "newText"):
                    value = args.get(key)
                    if isinstance(value, str):
                        evidence["written"].append(value)
        evidence["tool_text"].append(flat)

    # tool results, in both shapes
    if node.get("role") == "toolResult" or kind in ("tool_result", "toolResult"):
        buf: list[str] = []
        _strings(node.get("content"), buf)
        _strings(node.get("output"), buf)
        for text in buf:
            evidence["results"].append(text)
        if node.get("isError") is True:
            evidence["errors"] += 1

    for value in node.values():
        if isinstance(value, (dict, list)):
            _walk(value, evidence)


def transcript_evidence(path: str | None) -> dict:
    evidence = {
        "readable": False,
        "tool_calls": 0,
        "commands": [],
        "results": [],
        "tool_text": [],
        "paths": set(),
        "tools": set(),
        "written": [],
        "errors": 0,
    }
    if not path or not os.path.isfile(path):
        return evidence
    try:
        with open(path, encoding="utf-8", errors="ignore") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    record = json.loads(line)
                except Exception:
                    continue
                _walk(record, evidence)
        evidence["readable"] = True
    except Exception:
        pass
    return evidence


def all_text(evidence: dict) -> str:
    """Everything the tools actually returned plus the tool arguments — the
    ground truth a claim has to match. Deliberately excludes assistant prose."""
    parts: list[str] = []
    parts.extend(evidence.get("results") or [])
    parts.extend(evidence.get("tool_text") or [])
    return "\n".join(parts)


def ran(evidence: dict, pattern: str) -> bool:
    rx = re.compile(pattern, re.I)
    return any(rx.search(cmd or "") for cmd in evidence.get("commands") or [])


def result_matches(evidence: dict, pattern: str) -> bool:
    rx = re.compile(pattern, re.I)
    return any(rx.search(text or "") for text in evidence.get("results") or [])


def any_tool(evidence: dict, names: Iterable[str]) -> bool:
    """Did the session actually use one of these tools (by name)?"""
    used = evidence.get("tools") or set()
    return any(n.lower() in used for n in names)


def dates_in(text: str) -> Iterable[str]:
    for match in DATE_RE.finditer(text or ""):
        yield match.group(0)


def is_future(iso: str) -> bool:
    try:
        return _dt.date.fromisoformat(iso) > _dt.date.today()
    except Exception:
        return False


def looks_like_planned(line: str) -> bool:
    return bool(re.search(r"计划|预计|截止|排期|目标日|plan|deadline|scheduled|target", line or "", re.I))


def payload_text(payload: dict) -> str:
    for key in ("last_assistant_message", "message", "text"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return ""
