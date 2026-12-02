#!/usr/bin/env bash
# Dispatcher for the honesty hooks. Keeps every settings entry identical and
# absorbs the platform difference in which interpreter actually exists.
#
# A candidate must PROVE it is Python 3, not just exist: on Windows
# `python3` often resolves to the Microsoft Store stub in WindowsApps, which
# exits 49 and silently breaks every hook. So each candidate is probed.
# Everything else fails OPEN (exit 0): a missing interpreter must never block a
# write or hold a turn.
set -u

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
name="${1:-}"

if [ -z "$name" ] || [ ! -f "$here/$name.py" ]; then
  echo "hook.sh: unknown hook '$name'" >&2
  exit 0
fi

is_py3() {
  case "$1" in
    *WindowsApps*) return 1 ;;   # Store stub, not a real interpreter
  esac
  "$1" -c 'import sys; raise SystemExit(0 if sys.version_info[0] == 3 else 1)' >/dev/null 2>&1
}

py=""
for candidate in python python3 py; do
  if command -v "$candidate" >/dev/null 2>&1 && is_py3 "$candidate"; then
    py="$candidate"
    break
  fi
done
if [ -z "$py" ]; then
  exit 0
fi

# pi sends UTF-8 JSON; without this Python decodes stdin with the OS
# locale (cp936 on this machine) and every Chinese pattern silently
# stops matching.  Observed 2026-11-15: 计划 -> 璁″垝, all five honesty
# patterns and every Chinese escape word became unreachable.
export PYTHONIOENCODING=utf-8
exec "$py" "$here/$name.py"
