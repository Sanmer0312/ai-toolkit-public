#!/usr/bin/env python3
"""Stop hook: the fleet gate.

The one failure a dispatcher repeatedly re-learns is ending its turn while a
worker is waiting on it. Measured 2026-12-05 in one run:

  19:58:53  dispatcher started `fleet watch` as a background job
  19:59:04  it ended the turn without `bg_wait` — nothing was listening any more
  20:28:47  the watch printed `SLOT_FREE … REPORT: BLOCKED` and exited
  20:43     the user typed; 44 minutes went by, both sides "waiting"

A skill cannot fix that: the model has already stopped. The Stop hook can, because
pi-code turns exit 2 into a refusal with a reason, and the turn continues.

It asks `fleet gate` (disk-only: longrun job records, REPORT.md, the registry).
That command exits non-zero when a report is waiting to be read or when work is
in flight with no armed watch — the two conditions behind every instance so far.

Fails OPEN on anything unexpected (no .fleet, no node, unreadable payload, an
interpreter that cannot run): a broken gate must never hold a session hostage.
`FLEET_GATE=off` disables it; `FLEET_GATE=advisory` prints the reason but lets
the turn end.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys

from _common import block, read_payload

FLEET_SCRIPT = os.path.expanduser("~/.agents/skills/fleet/scripts/fleet.mjs")


def project_root(payload: dict) -> str | None:
    """Walk up from the session's cwd looking for `.fleet/`."""
    start = (
        payload.get("cwd")
        or os.environ.get("PI_PROJECT_DIR")
        or os.environ.get("CLAUDE_PROJECT_DIR")
        or os.getcwd()
    )
    cur = os.path.abspath(start)
    while True:
        if os.path.isdir(os.path.join(cur, ".fleet")):
            return cur
        parent = os.path.dirname(cur)
        if parent == cur:
            return None
        cur = parent


def owned_runs(root: str, session_id: str) -> list[str]:
    """Runs whose recorded dispatcher IS this session.

    A worker's worktree carries a stale `.fleet/` snapshot, so `fleet.json`
    existing is not enough: only the session that dispatched may be gated.
    """
    runs = []
    fleet_dir = os.path.join(root, ".fleet")
    try:
        entries = os.listdir(fleet_dir)
    except OSError:
        return runs
    for name in entries:
        registry = os.path.join(fleet_dir, name, "fleet.json")
        if not os.path.isfile(registry):
            continue
        try:
            with open(registry, encoding="utf-8") as handle:
                data = json.load(handle)
        except Exception:
            continue
        if (data.get("dispatcher") or {}).get("sessionId") == session_id:
            runs.append(name)
    return runs


def main() -> None:
    payload = read_payload()
    if payload.get("stop_hook_active"):
        # pi-code already fed one block back for this stop; never loop.
        return
    mode = os.environ.get("FLEET_GATE", "").strip().lower()
    if mode in ("off", "0", "false"):
        return
    # pi-code's hook runner exports CLAUDE_CODE_SESSION_ID (hooks/runners.ts:133);
    # PI_SESSION_ID exists only in bash-tool children (pi core dist/core/tools/bash.js),
    # never in a hook process. Claude Code puts it in the payload instead. Without
    # this fallback the gate returned before doing any work: measured 2026-12-06,
    # zero blocks in every session of the project it was written for.
    session_id = (
        str(payload.get("session_id") or "")
        or os.environ.get("CLAUDE_CODE_SESSION_ID", "")
        or os.environ.get("PI_SESSION_ID", "")
    )
    if not session_id:
        return
    root = project_root(payload)
    if not root:
        return
    runs = owned_runs(root, session_id)
    if not runs:
        return
    node = shutil.which("node")
    script = os.environ.get("FLEET_SCRIPT") or FLEET_SCRIPT
    if not node or not os.path.isfile(script):
        return

    reasons = []
    for run in runs:
        try:
            # `fleet gate` decides "watch armed" from PI_SESSION_ID (fleet.mjs
            # armedWatch), which the hook child does not inherit; hand it the id
            # the hook itself just resolved.
            env = {**os.environ, "PI_SESSION_ID": session_id}
            proc = subprocess.run(
                [node, script, "gate", "--root", root, "--run", run],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=8,
                env=env,
            )
        except Exception:
            continue
        if proc.returncode == 0:
            continue
        detail = (proc.stderr or proc.stdout or "").strip()
        if detail:
            reasons.append(detail)
    if not reasons:
        return

    reason = "\n".join(reasons)
    if mode == "advisory":
        sys.stderr.write(reason + "\n")
        return
    block(reason)


if __name__ == "__main__":
    main()