/**
 * tick.mjs — one scheduler step. It advances work that is already dispatched;
 * it does not pick new tasks (that is `dispatch`, which owns session creation).
 *
 *   dispatched --(REPORT DONE, FOR matches)--> reported
 *   reported   --(clean-room checker)-------> verified | pending(retry) | blocked | failed
 *   verified   --(--merge)------------------> accepted | failed
 *
 * Gate is recomputed from disk on every step; `state.approval` is only a cache.
 */
import fs from "node:fs";
import path from "node:path";
import { evaluate, evaluatePlan, getChecksRoot } from "./plan-schema.mjs";
import {
  appendEvent, readJsonIfExists, runPaths, syncApprovalCache, withLock, writeJsonAtomic,
} from "./state.mjs";
import { statusFiles, writePatch } from "./git.mjs";
import { verifyTask } from "./verify.mjs";
import { mergeTask } from "./merge.mjs";

function parseReport(text) {
  const lines = text.split(/\r?\n/);
  const forLine = lines.find((line) => /^FOR:\s*\S+/.test(line));
  const statusLine = lines.findLast((line) => /^STATUS:\s*\S+/.test(line));
  return {
    forTask: forLine ? forLine.replace(/^FOR:\s*/, "").trim() : null,
    status: statusLine ? statusLine.replace(/^STATUS:\s*/, "").trim() : null,
  };
}

function readReport(fleetDir, run, workerName) {
  const file = path.join(fleetDir, run, workerName, "REPORT.md");
  if (!fs.existsSync(file)) return { file, text: null, ...parseReport("") };
  const text = fs.readFileSync(file, "utf8");
  return { file, text, ...parseReport(text) };
}

function maxAttempts(task) {
  return Number.isInteger(task?.max_attempts) ? task.max_attempts : 1;
}

/**
 * @param {object} options
 * @param {string} options.fleetDir  repo's `.fleet/` directory
 * @param {string} options.repo      git toplevel
 * @param {string} options.run
 * @param {boolean} [options.merge]  merge verified tasks
 * @param {boolean} [options.rollback] reset the target on a failed post-merge gate
 * @param {string} [options.checksRoot]
 */
export async function tickOnce({ fleetDir, repo, run, merge = false, rollback = false, checksRoot = getChecksRoot() }) {
  const paths = runPaths(fleetDir, run);
  const plan = JSON.parse(fs.readFileSync(paths.planPath, "utf8"));
  const state = JSON.parse(fs.readFileSync(paths.statePath, "utf8"));
  const approvals = readJsonIfExists(paths.approvalsPath);
  const registry = readJsonIfExists(path.join(paths.runDir, "fleet.json"));

  // The state file's approval block is a cache. Refresh it from the plan-side
  // gate first, or a stale cache (written at init, before approve) would make
  // `evaluate` disagree with the approvals on disk and close the gate.
  const previewPath = paths.previewPath(plan.revision);
  const planGate = evaluatePlan(plan, approvals, { previewPath });
  syncApprovalCache(state, planGate, plan);
  // An approved plan is dispatchable: `previewed`/`draft` are pre-approval
  // states, and `evaluate` only treats approved/running as dispatchable.
  if (planGate.errors.length === 0 && ["draft", "previewed", "revised"].includes(state.run_state)) {
    state.run_state = "approved";
    state.run_reason_code = "none";
  }
  const gate = evaluate(plan, state, approvals, { previewPath });
  if (!gate.gateOk) {
    return { ok: false, reason: "gate_closed", errors: gate.errors, transitions: [] };
  }

  const transitions = [];
  const mark = (id, from, to, detail = "") => transitions.push({ id, from, to, detail });
  const workerByName = new Map((registry?.workers ?? []).map((w) => [w.name, w]));
  const taskById = new Map((plan.tasks ?? []).map((t) => [t.id, t]));
  const targets = [];

  // 1. reconcile dispatched -> reported/blocked
  for (const [id, ts] of Object.entries(state.tasks ?? {})) {
    if (ts.state !== "dispatched") continue;
    const worker = workerByName.get(ts.worker_id);
    if (!worker) continue;
    const report = readReport(fleetDir, run, worker.name);
    if (!report.text) continue;
    if (report.forTask && worker.taskId && report.forTask !== worker.taskId) continue;
    const forMatches = !worker.taskId || report.forTask === worker.taskId;
    if (!forMatches) continue;
    if (/^BLOCKED/i.test(report.status || "")) {
      ts.state = "blocked";
      ts.reason_code = "worker_blocked";
      mark(id, "dispatched", "blocked", report.file);
      targets.push({ id, state: "blocked" });
      continue;
    }
    if (/^DONE$/i.test(report.status || "")) {
      ts.state = "reported";
      ts.reason_code = "none";
      mark(id, "dispatched", "reported", report.file);
      targets.push({ id, state: "reported" });
    }
  }

  // 2. verify reported
  for (const [id, ts] of Object.entries(state.tasks ?? {})) {
    if (ts.state !== "reported") continue;
    const task = taskById.get(id);
    const worker = workerByName.get(ts.worker_id);
    if (!task || !worker) continue;
    // dispatch records the base commit; a hand-dispatched task may not have one
    const base = ts.dispatch_base || plan.base;
    if (!base) { ts.state = "blocked"; ts.reason_code = "dispatch_base_missing"; mark(id, "reported", "blocked"); continue; }
    ts.dispatch_base = base;
    const dirty = statusFiles(worker.cwd) ?? [];
    if (dirty.length) continue; // still writing; next tick
    const evidenceDir = path.join(paths.schedDir, "tasks", id, `a${ts.attempt ?? 0}`);
    fs.mkdirSync(evidenceDir, { recursive: true });
    const taskJson = path.join(evidenceDir, "task.json");
    fs.writeFileSync(taskJson, `${JSON.stringify(task, null, 2)}\n`, "utf8");
    const patch = path.join(evidenceDir, "worker.patch");
    try {
      writePatch(worker.cwd, base, patch);
    } catch (error) {
      ts.state = "blocked";
      ts.reason_code = "patch_failed";
      mark(id, "reported", "blocked", String(error.message));
      continue;
    }
    // A worker that reports DONE without a commit produces an empty diff.
    // That is "nothing to verify", not "the patch is broken": retry it under
    // the same attempt budget as a checker FAIL.
    if (fs.statSync(patch).size === 0) {
      ts.attempt = (ts.attempt ?? 0) + 1;
      ts.last_verify = { status: "FAIL", reason: "no_diff", at: new Date().toISOString() };
      if (ts.attempt >= maxAttempts(task)) {
        ts.state = "failed";
        ts.reason_code = "no_diff";
        mark(id, "reported", "failed", "no_diff");
      } else {
        ts.state = "pending";
        ts.reason_code = "no_diff";
        mark(id, "reported", "pending", "no_diff");
      }
      continue;
    }
    const result = await verifyTask({
      repo, base, patch, task, taskJson, evidenceDir,
      checksRoot, label: `tick ${id} a${ts.attempt ?? 0}`,
    });
    ts.last_verify = { status: result.status, reason: result.reason, at: new Date().toISOString() };
    if (result.status === "PASS") {
      ts.state = "verified";
      ts.reason_code = "none";
      mark(id, "reported", "verified", evidenceDir);
      targets.push({ id, state: "verified", evidenceDir });
    } else if (result.status === "NOT_ASSESSED") {
      ts.state = "blocked";
      ts.reason_code = result.reason || "not_assessed";
      mark(id, "reported", "blocked", result.reason);
    } else {
      ts.attempt = (ts.attempt ?? 0) + 1;
      if (ts.attempt >= maxAttempts(task)) {
        ts.state = "failed";
        ts.reason_code = result.reason || "verify_failed";
        mark(id, "reported", "failed", result.reason);
      } else {
        ts.state = "pending";
        ts.reason_code = "verify_failed";
        mark(id, "reported", "pending", `attempt ${ts.attempt}`);
      }
    }
  }

  // 3. merge verified (only when asked)
  if (merge) {
    const target = plan.merge?.target || null;
    for (const [id, ts] of Object.entries(state.tasks ?? {})) {
      if (ts.state !== "verified") continue;
      const task = taskById.get(id);
      const worker = workerByName.get(ts.worker_id);
      if (!task || !worker) continue;
      const evidenceDir = path.join(paths.schedDir, "tasks", id, `a${ts.attempt ?? 0}`);
      const taskJson = path.join(evidenceDir, "task.json");
      if (!fs.existsSync(taskJson)) continue;
      if (!target) { ts.state = "blocked"; ts.reason_code = "merge_target_missing"; mark(id, "verified", "blocked"); continue; }
      const merged = await mergeTask({
        repo, target, run, task, attempt: ts.attempt ?? 0, branch: worker.branch,
        taskJson, evidenceDir, checksRoot, rollback,
      });
      if (merged.ok) {
        ts.state = "accepted";
        ts.reason_code = "none";
        ts.merge_commit = merged.merge_commit;
        mark(id, "verified", "accepted", merged.merge_commit || "");
        targets.push({ id, state: "accepted" });
      } else {
        ts.state = "failed";
        ts.reason_code = merged.reason || "merge_failed";
        mark(id, "verified", "failed", merged.reason);
      }
    }
  }

  // run-level state
  const values = Object.values(state.tasks ?? {});
  if (values.some((t) => t.state === "blocked")) {
    state.run_state = "paused";
    state.run_reason_code = "waiting_user";
  } else if (values.every((t) => t.state === "accepted")) {
    state.run_state = "done";
    state.run_reason_code = "none";
  } else if (values.some((t) => t.state === "failed")) {
    state.run_state = "failed";
    state.run_reason_code = "task_failed";
  } else {
    state.run_state = "running";
    state.run_reason_code = "none";
  }
  state.updated_at = new Date().toISOString();

  withLock(paths.lockPath, () => {
    syncApprovalCache(state, gate, plan);
    writeJsonAtomic(paths.statePath, state);
    for (const change of transitions) {
      appendEvent(paths, { type: "task_state", task_id: change.id, data: { from: change.from, to: change.to, detail: change.detail } });
    }
  });

  return {
    ok: true,
    runState: state.run_state,
    tasks: Object.entries(state.tasks ?? {}).map(([id, ts]) => ({
      id, state: ts.state, attempt: ts.attempt ?? 0, verify: ts.last_verify?.status ?? null,
    })),
    transitions,
  };
}
