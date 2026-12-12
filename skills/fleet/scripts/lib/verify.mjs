/**
 * verify.mjs — run the frozen checker on a patch in a clean checkout.
 *
 * The checker is the only thing that may call a task PASS. It runs in a
 * temporary worktree at the task's base commit (never in the worker's
 * worktree, never in the merge target), with the same env contract as
 * `score/score.mjs`:
 *
 *   HARNESS_TASK_JSON  materialized plan task
 *   HARNESS_WORKDIR    clean checkout with the patch applied
 *   HARNESS_EVIDENCE   where the checker may write evidence
 *
 * Verdict: PASS iff every checker printed `RESULT: PASS` and exited 0;
 * FAIL if any printed FAIL and none was NOT ASSESSED; NOT_ASSESSED otherwise.
 * Exit code, RESULT line, and wall time are all recorded, because "the
 * checker crashed" must never look like "the code is wrong".
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDir, nowIso, runCommandTree, sha256File, toPosix } from "./core.mjs";
import {
  addDetachedWorktree, applyPatch, removeWorktree, scopeViolations, statusFiles,
} from "./git.mjs";

export const CHECKS_ROOT = path.resolve(
  process.env.FLEET_CHECKS || path.join(process.cwd(), ".fleet", "checks"),
);

const RESULT_LINE = /^RESULT:\s*(PASS|FAIL|NOT ASSESSED)\s*$/;

function checkerCommand(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".mjs" || ext === ".js" || ext === ".cjs") return { command: process.execPath, args: [file] };
  if (ext === ".sh") return { command: "bash", args: [file] };
  return { command: file, args: [] };
}

function slug(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "check";
}

/**
 * Verify one attempt.
 *
 * @param {object} options
 * @param {string} options.repo         plan repository
 * @param {string} options.base         commit the patch is relative to
 * @param {string|null} options.patch   patch file, or null to score the tree as-is
 * @param {object} options.task         plan task (paths, verify, budget)
 * @param {string} options.taskJson     materialized task.json for HARNESS_TASK_JSON
 * @param {string} options.evidenceDir  attempt evidence directory
 * @param {string} [options.checksRoot] default harness/checks
 * @param {number} [options.timeoutMs]  per-checker timeout
 * @param {boolean} [options.keep]      keep the clean checkout for inspection
 */
export async function verifyTask({
  repo, base, patch = null, task, taskJson, evidenceDir,
  checksRoot = CHECKS_ROOT, timeoutMs = null, keep = false, label = "verify",
}) {
  const started = Date.now();
  const result = {
    label,
    task_id: task?.id ?? null,
    status: "NOT_ASSESSED",
    reason: "",
    base,
    head: null,
    patch_sha256: patch && fs.existsSync(patch) ? sha256File(patch) : null,
    checks: [],
    not_assessed: [],
    wall_ms: 0,
    ts: nowIso(),
  };
  ensureDir(evidenceDir);

  const checks = (Array.isArray(task?.verify) ? task.verify : [])
    .map((entry) => ({ entry, file: path.resolve(checksRoot, entry) }));
  if (checks.length === 0) {
    result.reason = "no_checker";
    result.not_assessed.push({ name: "checker", reason: "task.verify is empty" });
    result.wall_ms = Date.now() - started;
    return finish(result, evidenceDir);
  }
  for (const check of checks) {
    if (!fs.existsSync(check.file)) {
      result.reason = "checker_missing";
      result.not_assessed.push({ name: check.entry, reason: "checker file does not exist" });
    }
  }
  if (result.not_assessed.length > 0) {
    result.wall_ms = Date.now() - started;
    return finish(result, evidenceDir);
  }
  result.checker_sha256 = Object.fromEntries(checks.map((c) => [toPosix(c.entry), sha256File(c.file)]));

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `swarm-${slug(task?.id ?? "task")}-`));
  const work = path.join(temp, "work");
  try {
    addDetachedWorktree({ repo, dir: work, base });

    if (patch) {
      const raw = fs.readFileSync(patch, "utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const normalized = path.join(temp, "worker.patch");
      fs.writeFileSync(normalized, raw, "utf8");
      const applied = applyPatch(work, normalized);
      if (!applied.ok) {
        result.reason = "patch_apply_failed";
        result.not_assessed.push({ name: "patch", reason: applied.error ?? "git apply failed" });
        result.wall_ms = Date.now() - started;
        return finish(result, evidenceDir);
      }
    }

    const files = statusFiles(work) ?? [];
    const outside = scopeViolations(files, Array.isArray(task?.paths) ? task.paths : []);
    if (outside.length > 0) {
      result.status = "FAIL";
      result.reason = "path_violation";
      result.not_assessed.push({ name: "paths", reason: `outside allow: ${outside.join(", ")}` });
      result.files = files;
      result.wall_ms = Date.now() - started;
      return finish(result, evidenceDir);
    }
    result.files = files;

    const perChecker = timeoutMs ?? Math.min(
      30 * 60_000,
      Math.max(60_000, (task?.budget?.wall_min ?? 10) * 60_000),
    );
    for (const check of checks) {
      const { command, args } = checkerCommand(check.file);
      const run = await runCommandTree(command, args, {
        cwd: work,
        timeoutMs: perChecker,
        env: {
          HARNESS_TASK_JSON: path.resolve(taskJson),
          HARNESS_WORKDIR: work,
          HARNESS_EVIDENCE: path.resolve(evidenceDir),
        },
      });
      const outFile = path.join(evidenceDir, `${slug(check.entry)}.out.txt`);
      fs.writeFileSync(outFile, [
        `# ${check.entry}`,
        `command: ${command} ${args.join(" ")}`,
        `cwd: ${work}`,
        `exit: ${run.status}`,
        `timedOut: ${run.timedOut}`,
        "",
        "## stdout",
        run.stdout,
        "",
        "## stderr",
        run.stderr,
      ].join("\n"), "utf8");

      const lastLine = run.stdout.trim().split(/\r?\n/).pop() ?? "";
      const match = lastLine.match(RESULT_LINE);
      let status = "NOT_ASSESSED";
      let reason = "";
      if (run.timedOut) reason = "timeout";
      else if (!match) reason = `no RESULT line; exit ${run.status}`;
      else {
        const text = match[1];
        status = text === "NOT ASSESSED" ? "NOT_ASSESSED" : text;
        const expected = status === "PASS" ? 0 : status === "FAIL" ? 1 : 2;
        if (run.status !== expected) {
          status = "NOT_ASSESSED";
          reason = `RESULT ${text} but exit ${run.status}`;
        }
      }
      result.checks.push({
        name: check.entry, status, reason, exit: run.status, timed_out: run.timedOut,
        wall_ms: run.wallMs, evidence: toPosix(path.relative(evidenceDir, outFile)),
      });
    }

    const statuses = result.checks.map((c) => c.status);
    if (statuses.includes("NOT_ASSESSED")) {
      result.status = "NOT_ASSESSED";
      result.reason = result.checks.find((c) => c.status === "NOT_ASSESSED")?.reason || "not_assessed";
    } else if (statuses.includes("FAIL")) {
      result.status = "FAIL";
      result.reason = "verify_failed";
    } else {
      result.status = "PASS";
      result.reason = "none";
    }
    result.wall_ms = Date.now() - started;
    return finish(result, evidenceDir);
  } catch (error) {
    result.status = "NOT_ASSESSED";
    result.reason = "verifier_crashed";
    result.error = String(error?.message ?? error);
    result.wall_ms = Date.now() - started;
    return finish(result, evidenceDir);
  } finally {
    try {
      removeWorktree({ repo, dir: work });
    } catch { /* a leftover temp worktree must not hide the verdict */ }
    if (!keep) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      result.kept_workdir = work;
    }
  }
}

function finish(result, evidenceDir) {
  try {
    ensureDir(evidenceDir);
    fs.writeFileSync(path.join(evidenceDir, "verify.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
  } catch { /* the caller still gets the in-memory verdict */ }
  return result;
}