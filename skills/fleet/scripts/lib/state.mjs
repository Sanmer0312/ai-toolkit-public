/**
 * state.mjs — run directory layout, atomic writes, and the scheduler lock.
 *
 * Design rules (调研/09 §6, §7):
 *   - state.json is a cache plus a task snapshot; the gate is always
 *     recomputed from plan/approvals/preview, never read from this file.
 *   - writes go to a temp file in the same directory and are renamed into
 *     place; a crash leaves either the old file or the new one, never half.
 *   - the scheduler lock is `wx` + PID + takeover after a stale timeout, so a
 *     killed scheduler does not wedge the run forever.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendJsonl, ensureDir, nowIso, readJson } from "./core.mjs";

export class LockHeld extends Error {
  constructor(message, holder = null) {
    super(message);
    this.name = "LockHeld";
    this.holder = holder;
  }
}

const RUN_NAME = /^[A-Za-z0-9._-]+$/;

/**
 * All paths a run owns. `fleetDir` is the repo's `.fleet/` directory:
 *
 *   .fleet/<run>/fleet.json          transport registry (fleet owns)
 *   .fleet/<run>/<worker>/TASK.md    transport worker dir (fleet owns)
 *   .fleet/<run>/scheduler/          everything the scheduler owns
 *
 * The scheduler never writes outside `scheduler/`; the transport never writes
 * inside it. That is what keeps two state machines from fighting over files.
 */
export function runPaths(fleetDir, run) {
  if (typeof run !== "string" || !RUN_NAME.test(run) || run === "." || run === "..") {
    throw new Error(`invalid run name: ${run}`);
  }
  const runDir = path.join(fleetDir, run);
  const schedDir = path.join(runDir, "scheduler");
  return {
    root: fleetDir,
    run,
    runDir,
    schedDir,
    planPath: path.join(schedDir, "plan.json"),
    statePath: path.join(schedDir, "state.json"),
    lockPath: path.join(schedDir, "state.lock"),
    eventsPath: path.join(schedDir, "events.jsonl"),
    tasksDir: path.join(schedDir, "tasks"),
    approvalsPath: path.join(schedDir, "approvals.json"),
    previewPath: (revision) => path.join(schedDir, `preview.r${revision}.md`),
    previewShaPath: (revision) => path.join(schedDir, `preview.r${revision}.sha256`),
    criteriaShaPath: (revision) => path.join(schedDir, `criteria.r${revision}.sha256`),
    taskDir: (taskId) => path.join(schedDir, "tasks", taskId),
  };
}

/** Read JSON, or null when the file does not exist. Other errors propagate. */
export function readJsonIfExists(file) {
  try {
    return readJson(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

let tmpCounter = 0;

/**
 * Write JSON through a same-directory temp file + rename. `beforeRename` runs
 * after the temp file is complete and before the swap; tests use it to prove
 * the original survives a failed write.
 */
export function writeJsonAtomic(file, value, { beforeRename = null } = {}) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${(tmpCounter += 1)}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    if (beforeRename) beforeRename(tmp);
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

export function writeTextAtomic(file, text, { beforeRename = null } = {}) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${(tmpCounter += 1)}`;
  try {
    fs.writeFileSync(tmp, text, "utf8");
    if (beforeRename) beforeRename(tmp);
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error.code === "EPERM";
  }
}

function readLock(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

function acquire(lockPath) {
  const token = crypto.randomBytes(12).toString("hex");
  const payload = {
    pid: process.pid,
    token,
    at: nowIso(),
    argv: process.argv.slice(0, 3),
  };
  const fd = fs.openSync(lockPath, "wx");
  try {
    fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return token;
}

/**
 * Run `fn` while holding `lockPath`. Throws LockHeld when another live
 * scheduler holds it. A lock is stale when its PID is gone or its mtime is
 * older than `staleMs`; the stale file is removed and the lock retried once.
 */
export function withLock(lockPath, fn, { staleMs = 15 * 60 * 1000, now = Date.now() } = {}) {
  ensureDir(path.dirname(lockPath));
  let token;
  try {
    token = acquire(lockPath);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const holder = readLock(lockPath);
    let age = Infinity;
    try {
      age = now - fs.statSync(lockPath).mtimeMs;
    } catch {
      age = Infinity;
    }
    const pidDead = holder?.pid ? !isPidAlive(holder.pid) : false;
    if (age <= staleMs && !pidDead) {
      throw new LockHeld(
        `lock held by pid ${holder?.pid ?? "unknown"} for ${Math.round(age / 1000)}s: ${lockPath}`,
        holder,
      );
    }
    fs.rmSync(lockPath, { force: true });
    token = acquire(lockPath);
  }
  const release = () => {
    const holder = readLock(lockPath);
    if (holder?.token === token) fs.rmSync(lockPath, { force: true });
  };
  try {
    const result = fn();
    // Hold the lock until an async body settles; releasing on the promise's
    // return value would let a second tick verify/merge concurrently.
    if (result && typeof result.then === "function") return result.finally(release);
    release();
    return result;
  } catch (error) {
    release();
    throw error;
  }
}

/** A fresh state for a plan that has never been previewed. */
export function initState(plan, { now = nowIso() } = {}) {
  const tasks = {};
  for (const task of plan.tasks) {
    const deps = Array.isArray(task.deps) ? task.deps : [];
    tasks[task.id] = {
      state: "pending",
      reason_code: deps.length ? "dependency" : "none",
      attempt: 0,
      worker_id: null,
      updated_at: now,
    };
  }
  return {
    run: plan.run,
    updated_at: now,
    heartbeat: null,
    run_state: "draft",
    run_reason_code: "awaiting_plan_approval",
    revision: plan.revision,
    approval: {
      current_revision: plan.revision,
      plan_approved: false,
      expansion_required: false,
      expansion_approved: null,
      preview_sha256: null,
      criteria_sha256: null,
    },
    tasks,
  };
}

/**
 * Copy the recomputed gate into `state.approval`. The gate never reads this
 * cache back as authority; it only refuses a state file whose cache disagrees
 * with the recomputation, which is what makes a stale snapshot visible.
 */
export function syncApprovalCache(state, gate, plan) {
  state.revision = plan.revision;
  state.approval = {
    current_revision: plan.revision,
    plan_approved: Boolean(gate.planApproved),
    expansion_required: Boolean(gate.expansionRequired),
    expansion_approved: gate.expansionApprovalRequired ? Boolean(gate.expansionApproved) : null,
    preview_sha256: gate.planApproved ? gate.previewSha256 ?? null : null,
    criteria_sha256: gate.planApproved ? gate.criteriaSha256 ?? null : null,
  };
}

/** Append one scheduler event. Run-level events carry `task_id: null`. */
export function appendEvent(paths, event, { now = nowIso() } = {}) {
  const row = { ts: now, run: paths.run, task_id: null, ...event };
  appendJsonl(paths.eventsPath, row);
  return row;
}

/** The plan task state machine's terminal set. */
export const TERMINAL_TASK_STATES = new Set(["accepted", "failed", "stopped"]);

/** States that hold a write scope / a worker slot. */
export const ACTIVE_TASK_STATES = new Set([
  "dispatched", "running", "reported", "verifying", "verified", "merging",
]);