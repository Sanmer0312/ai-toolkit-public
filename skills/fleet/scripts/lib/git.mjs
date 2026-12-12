/**
 * git.mjs — git plumbing for clean-room verification and serial merge.
 *
 * The worker owns its commit (fleet's rule): verification never commits, it
 * reads `base..branch`, applies the diff to a detached worktree at `base`,
 * and runs the checker there. Merge is one branch at a time, with an optional
 * post-merge gate and an explicit rollback.
 */
import fs from "node:fs";
import path from "node:path";
import { runCommand, matchAny, toPosix } from "./core.mjs";

function git(cwd, args, opts = {}) {
  return runCommand("git", args, { cwd, timeoutMs: 120_000, ...opts });
}

function must(result, what) {
  if (result.status !== 0) {
    throw new Error(`${what} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

export function slug(value) {
  return String(value).trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "task";
}

/** Create a detached worktree at `base`; never on a named branch. */
export function addDetachedWorktree({ repo, dir, base }) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  if (fs.existsSync(dir)) removeWorktree({ repo, dir });
  must(git(repo, ["worktree", "add", "--detach", dir, base]), `git worktree add --detach ${base}`);
  return dir;
}

export function removeWorktree({ repo, dir }) {
  if (!fs.existsSync(dir)) return;
  git(repo, ["worktree", "remove", "--force", dir]);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  git(repo, ["worktree", "prune"]);
}

export function headOf(dir) {
  const result = git(dir, ["rev-parse", "HEAD"]);
  return result.status === 0 ? result.stdout.trim() : null;
}

/** Repo-relative paths changed in the working tree, untracked included. */
export function statusFiles(dir) {
  const result = git(dir, ["-c", "core.quotepath=false", "status", "--porcelain", "-uall"]);
  if (result.status !== 0) return null;
  const files = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    let p = line.slice(3).trim();
    if (p.includes(" -> ")) p = p.split(" -> ").pop();
    files.push(toPosix(p.replace(/^"|"$/g, "")));
  }
  return files;
}

/** Write a binary-safe patch of `base...HEAD`. Returns its byte size. */
export function writePatch(dir, base, file) {
  const result = git(dir, ["diff", "--binary", "--no-color", `${base}...HEAD`]);
  if (result.status !== 0) throw new Error(`git diff failed: ${result.stderr.trim()}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, result.stdout, "utf8");
  return Buffer.byteLength(result.stdout, "utf8");
}

/** Files outside the task's declared write scope. Empty array means clean. */
export function scopeViolations(files, scope) {
  return files.filter((file) => !matchAny(file, scope));
}

export function applyPatch(dir, patchFile) {
  const result = git(dir, ["apply", "--whitespace=nowarn", "--binary", patchFile]);
  return {
    ok: result.status === 0,
    error: result.status === 0 ? null : (result.stderr || result.stdout).trim(),
  };
}

/**
 * Merge `branch` into the checked-out target branch. Untracked files in the
 * target tree are not part of the merge and must not block it; tracked changes
 * do. A conflict aborts and restores the pre-merge commit.
 */
export function mergeBranch({ repo, target, branch, message }) {
  const head = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (head.status !== 0 || head.stdout.trim() !== target) {
    return { ok: false, reason: "wrong_branch", detail: `repo is on ${head.stdout.trim() || "?"}, expected ${target}` };
  }
  const dirty = git(repo, ["-c", "core.quotepath=false", "status", "--porcelain", "-uno"]);
  if (dirty.status !== 0 || dirty.stdout.trim()) {
    return { ok: false, reason: "dirty_tree", detail: dirty.stdout.trim().split(/\r?\n/).slice(0, 5).join("; ") };
  }
  const pre = headOf(repo);
  const merged = git(repo, [
    "-c", "user.name=fleet", "-c", "user.email=fleet@local",
    "merge", "--no-ff", "--no-gpg-sign", "-m", message, branch,
  ]);
  if (merged.status !== 0) {
    git(repo, ["merge", "--abort"]);
    if (headOf(repo) !== pre) git(repo, ["reset", "--hard", pre]);
    return { ok: false, reason: "merge_conflict", detail: (merged.stderr || merged.stdout).trim() };
  }
  return { ok: true, pre, head: headOf(repo) };
}

export function resetHard(repo, commit) {
  return git(repo, ["reset", "--hard", commit]);
}