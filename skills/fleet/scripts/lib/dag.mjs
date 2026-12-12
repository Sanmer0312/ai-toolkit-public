/**
 * dag.mjs — topology, ready selection, and write-scope conflicts.
 *
 * Validation lives in one place: `computeRoster` in check-stage0.mjs already
 * reports cycles, unknown deps, roles missing from the roster, unsafe paths,
 * concurrent write-scope conflicts, headcount, and shortfall. This module adds
 * only what the scheduler needs on top of that: layers for status output, the
 * ready set, and the actual pick for one tick.
 */
import { computeRoster, pathsOverlap, structuralPlan } from "./plan-schema.mjs";
import { ACTIVE_TASK_STATES } from "./state.mjs";

/**
 * Topological layers (longest-path levels), for preview/status only.
 * A cycle returns the layers computed so far plus the ids it could not order.
 */
export function layers(plan) {
  const tasks = (Array.isArray(plan?.tasks) ? plan.tasks : []).filter((t) => t && typeof t === "object" && typeof t.id === "string");
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const indeg = new Map(tasks.map((t) => [t.id, 0]));
  const next = new Map(tasks.map((t) => [t.id, []]));
  for (const t of tasks) {
    for (const dep of Array.isArray(t.deps) ? t.deps : []) {
      if (!byId.has(dep)) continue;
      next.get(dep).push(t.id);
      indeg.set(t.id, indeg.get(t.id) + 1);
    }
  }
  const level = new Map(tasks.map((t) => [t.id, 0]));
  const queue = tasks.filter((t) => indeg.get(t.id) === 0).map((t) => t.id);
  const seen = new Set();
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const child of next.get(id)) {
      level.set(child, Math.max(level.get(child), level.get(id) + 1));
      indeg.set(child, indeg.get(child) - 1);
      if (indeg.get(child) === 0) queue.push(child);
    }
  }
  const out = [];
  for (const [id, l] of level) {
    if (!seen.has(id)) continue;
    while (out.length <= l) out.push([]);
    out[l].push(id);
  }
  for (const bucket of out) bucket.sort();
  return { layers: out, unresolved: tasks.filter((t) => !seen.has(t.id)).map((t) => t.id) };
}

/** Plan-side verdict: the same structural/roster/cycle/path errors the gate uses. */
export function analyze(plan) {
  const errors = [];
  structuralPlan(plan, errors);
  const roster = computeRoster(plan, errors);
  return { roster, errors, ...layers(plan) };
}

function depsOf(task) {
  return Array.isArray(task?.deps) ? task.deps : [];
}

/**
 * Pending tasks whose deps are all accepted. `blocked`, `failed`, `rework`,
 * and `stopped` are not in this set: a person or a retry has to move them.
 */
export function readyTaskIds(plan, state) {
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : [];
  const taskState = state?.tasks && typeof state.tasks === "object" ? state.tasks : {};
  const ready = [];
  for (const task of tasks) {
    if (!task || typeof task.id !== "string") continue;
    if (taskState[task.id]?.state !== "pending") continue;
    const deps = depsOf(task);
    if (deps.every((dep) => taskState[dep]?.state === "accepted")) ready.push(task.id);
  }
  return ready.sort();
}

/** Task ids that currently hold a worker slot / write scope. */
export function inFlightTaskIds(state) {
  const out = [];
  const taskState = state?.tasks && typeof state.tasks === "object" ? state.tasks : {};
  for (const [id, value] of Object.entries(taskState)) {
    if (value && ACTIVE_TASK_STATES.has(value.state)) out.push(id);
  }
  return out.sort();
}

function overlapsAny(task, others) {
  for (const other of others) {
    if (!other) continue;
    for (const a of Array.isArray(task.paths) ? task.paths : []) {
      for (const b of Array.isArray(other.paths) ? other.paths : []) {
        if (pathsOverlap(a, b)) return { id: other.id, a, b };
      }
    }
  }
  return null;
}

/**
 * The tasks one tick should dispatch, in id order.
 *
 * Concurrency rules:
 *   - only `pending` tasks whose deps are all `accepted` are candidates;
 *   - the number in flight can never exceed `plan.max_workers`;
 *   - a candidate may not overlap the write scope of an in-flight task or of
 *     another candidate picked in the same tick;
 *   - `max_workers == 1` is a serial plan, so scope overlap is not a conflict
 *     there (the gate's check uses the same rule).
 */
export function pickDispatch(plan, state, { limit = plan?.max_workers ?? 1 } = {}) {
  const tasks = (Array.isArray(plan?.tasks) ? plan.tasks : []).filter((t) => t && typeof t.id === "string");
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const active = inFlightTaskIds(state).map((id) => byId.get(id)).filter(Boolean);
  const cap = Math.max(0, Math.min(Number.isInteger(limit) ? limit : 1, plan?.max_workers ?? 1));
  const slots = Math.max(0, cap - active.length);
  const picks = [];
  const skipped = [];
  if (slots === 0) return { picks, skipped, active: active.map((t) => t.id) };
  const checkPaths = (plan?.max_workers ?? 1) > 1;
  for (const id of readyTaskIds(plan, state)) {
    if (picks.length >= slots) break;
    const task = byId.get(id);
    if (!task) continue;
    if (checkPaths) {
      const clash = overlapsAny(task, [...active, ...picks.map((p) => p.task)]);
      if (clash) {
        skipped.push({ id, blocked_by: clash.id, paths: [clash.a, clash.b] });
        continue;
      }
    }
    picks.push({ task, index: picks.length });
  }
  return { picks, skipped, active: active.map((t) => t.id) };
}

/** A stable fake-worker id for a dispatch slot: `<role>-<n>`. */
export function workerIdFor(role, index = 1) {
  const slug = String(role).trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "worker";
  return `${slug}-${index}`;
}