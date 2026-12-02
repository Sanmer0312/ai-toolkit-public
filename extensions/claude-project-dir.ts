/**
 * claude-project-dir — supply the one environment variable pi-code does not.
 *
 * `.claude/settings.json` declares the status line as:
 *
 *   bash "$CLAUDE_PROJECT_DIR/.claude/statusline.sh"
 *
 * Hooks and command spans get `CLAUDE_PROJECT_DIR` injected by pi-code
 * (`extensions/hooks/runners.ts`, `extensions/commands.ts`), but the status-line
 * runner calls `runHookCommand()` without a project directory, so the variable is
 * missing there. The command then expands to `bash "/.claude/statusline.sh"` and
 * the custom segment is empty.
 *
 * The P3-1 shell wrapper (`pi() { ... command pi "$@" }`) papers over it only when
 * pi is launched from Git Bash. Setting the variable once per session covers every
 * host — PowerShell, the pi-web UI, and a bare `pi` — with no repo footprint.
 *
 * Value: the session's working directory, which is what Claude Code passes a hook
 * (a hook of a subdirectory session reads that subdirectory's project). The
 * scripts under `.claude/` resolve the project root themselves and tolerate a
 * subdirectory, so this is the same contract, not a guess.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function claudeProjectDir(pi: ExtensionAPI): void {
  const apply = (cwd: string | undefined): void => {
    if (!cwd) return;
    // Never overwrite a value the launching shell set on purpose: the wrapper's
    // answer for a nested pi run is the root the outer one already resolved.
    if (!process.env.CLAUDE_PROJECT_DIR) process.env.CLAUDE_PROJECT_DIR = cwd;
  };

  pi.on("session_start", async (_event, ctx) => {
    apply(ctx.cwd);
  });
}
