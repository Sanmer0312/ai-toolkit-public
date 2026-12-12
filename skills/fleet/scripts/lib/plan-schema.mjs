/**
 * plan-schema.mjs — plan / roster / criteria / gate invariants.
 *
 * Ported from `harness/contracts/check-stage0.mjs` (2026-12-13). The CLI,
 * self-test, and `checkRun` wrapper were dropped; `evaluate` stays because the
 * scheduler's `tick` must call it instead of trusting `state.approval`.
 * Checks root and harness root are no longer hard-coded: `setChecksRoot` /
 * `setHarnessRoot` are called by the CLI (`fleet-plan.mjs`).
 *
 * This is NOT a general JSON Schema validator. It checks the invariants that
 * the plan/state/approvals schemas cannot express:
 *   - plan revision starts at 1; revisions match across plan/state/approvals
 *   - approval decisions live in a separate approvals.json (not in plan.json)
 *   - decisions are ordered, unique per (revision, scope), cover every revision
 *     1..N, and a revise/reject cannot be followed by an approve at that revision
 *   - roster.required computed from the DAG with per-level slot allocation;
 *     roster shortfall / headcount budget, including idle roles
 *   - plan.budget is required; plan_sha256 covers approval.required/current_revision
 *   - criteria_sha256 recomputed from the task verify list + checker entry
 *     hashes + the checker's relative import tree
 *   - preview.r<N>.md exists and its sha256 matches every current decision
 *   - approval provenance is reported as unverified: `by` is self-declared
 *   - plan/state run + task-set consistency
 *   - path escape / parallel write-scope conflicts
 *   - run_state=approved/running/paused requires an approved gate
 *
 * Usage:
 *   import { evaluate, computeCriteria, planSha256 } from "./plan-schema.mjs";
 *   setChecksRoot("<repo>/.fleet/checks");
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isSafeRelPath } from "./core.mjs";

export { isSafeRelPath };

/**
 * fleet 侧没有固定的 harness 目录：checks 根与运行根都由调用方设置。
 * 默认取 `$PWD/.fleet/checks` 与 `$PWD`，CLI 用 --checks / --repo 覆盖。
 */
let checksRoot = process.env.FLEET_CHECKS
  ? path.resolve(process.env.FLEET_CHECKS)
  : path.join(process.cwd(), ".fleet", "checks");
let harnessRoot = path.resolve(process.env.FLEET_HARNESS || process.cwd());

export function setChecksRoot(dir) {
  checksRoot = path.resolve(dir);
  return checksRoot;
}

export function getChecksRoot() {
  return checksRoot;
}

export function setHarnessRoot(dir) {
  harnessRoot = path.resolve(dir);
  return harnessRoot;
}

let godotRoot = process.env.FLEET_GODOT_ROOT
  ? path.resolve(process.env.FLEET_GODOT_ROOT)
  : null;

/** `res://` in a .gd checker resolves here; defaults to the repo root. */
export function setGodotRoot(dir) {
  godotRoot = path.resolve(dir);
  return godotRoot;
}

function effectiveGodotRoot() {
  return godotRoot ?? harnessRoot;
}

const HEX64 = /^[a-f0-9]{64}$/;
const HEX7_40 = /^[a-f0-9]{7,40}$/;
const ISO_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const RUN_STATES = new Set([
  "draft", "previewed", "approved", "revised",
  "running", "paused", "stopped", "done", "aborted",
]);
const TASK_STATES = new Set([
  "pending", "ready", "dispatched", "running", "reported",
  "verifying", "verified", "merging", "accepted",
  "rework", "blocked", "failed", "stalled", "stopped", "paused",
]);
const KINDS = new Set(["fix", "build", "new_capability", "maintenance", "internal"]);
const RUN_CLASSES = new Set(["solo", "swarm"]);

const isInt = (v) => Number.isInteger(v);
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const sha256File = (file) => sha256(fs.readFileSync(file));
const toPosix = (p) => p.replace(/\\/g, "/");

function staticPrefix(p) {
  const out = [];
  for (const seg of toPosix(p).split("/")) {
    if (/[*?[\]{}]/.test(seg)) break;
    out.push(seg);
  }
  return out;
}

function isPrefix(a, b) {
  return a.length <= b.length && a.every((seg, i) => seg === b[i]);
}

/**
 * Conservative write-scope overlap. Two globs conflict when their literal
 * prefixes are nested; `src/a/**` and `src/b/**` do not, `src/**` and
 * `src/b/**` do.
 */
export function pathsOverlap(a, b) {
  if (!isSafeRelPath(a) || !isSafeRelPath(b)) return false;
  const pa = staticPrefix(a);
  const pb = staticPrefix(b);
  return isPrefix(pa, pb) || isPrefix(pb, pa);
}

function structuralPlan(plan, errors) {
  for (const k of ["run", "run_class", "repo", "base", "revision", "max_workers", "budget", "roster", "approval", "tasks"]) {
    if (!(k in plan)) errors.push(`plan.${k} is required`);
  }
  if (typeof plan.run !== "string" || !plan.run) errors.push("plan.run must be a non-empty string");
  if (!RUN_CLASSES.has(plan.run_class)) errors.push("plan.run_class must be solo or swarm");
  if (typeof plan.repo !== "string" || !plan.repo) errors.push("plan.repo must be a non-empty string");
  if (typeof plan.base !== "string" || !HEX7_40.test(plan.base)) errors.push("plan.base must be a 7-40 char commit hash, not a branch");
  if (!isInt(plan.revision) || plan.revision < 1) errors.push("plan.revision must be an integer >= 1");
  if (!isInt(plan.max_workers) || plan.max_workers < 1 || plan.max_workers > 5) errors.push("plan.max_workers must be 1..5");

  if (!plan.budget || typeof plan.budget !== "object" || Array.isArray(plan.budget)) {
    errors.push("plan.budget must be an object");
  } else {
    if (typeof plan.budget.wall_min !== "number" || plan.budget.wall_min < 1) errors.push("plan.budget.wall_min must be >= 1");
    if (plan.budget.tokens !== undefined && (!isInt(plan.budget.tokens) || plan.budget.tokens < 0)) errors.push("plan.budget.tokens must be an integer >= 0");
  }

  if (!plan.roster || typeof plan.roster !== "object") {
    errors.push("plan.roster must be an object");
  } else {
    if (!isInt(plan.roster.headcount_max) || plan.roster.headcount_max < 1) errors.push("plan.roster.headcount_max must be >= 1");
    if (!plan.roster.roles || typeof plan.roster.roles !== "object" || Array.isArray(plan.roster.roles)) {
      errors.push("plan.roster.roles must be an object");
    } else {
      for (const [role, r] of Object.entries(plan.roster.roles)) {
        if (!r || typeof r !== "object" || Array.isArray(r)) {
          errors.push(`roster.roles.${role} must be an object`);
          continue;
        }
        if (!isInt(r.available) || r.available < 0) errors.push(`roster.roles.${role}.available must be an integer >= 0`);
        if (r.required !== undefined && (!isInt(r.required) || r.required < 0)) errors.push(`roster.roles.${role}.required must be an integer >= 0`);
        if (r.approved_new !== undefined && (!isInt(r.approved_new) || r.approved_new < 0)) errors.push(`roster.roles.${role}.approved_new must be an integer >= 0`);
      }
    }
  }

  if (!plan.approval || typeof plan.approval !== "object" || Array.isArray(plan.approval)) {
    errors.push("plan.approval must be an object");
  } else {
    if (typeof plan.approval.required !== "boolean") errors.push("plan.approval.required must be a boolean");
    if (!isInt(plan.approval.current_revision) || plan.approval.current_revision < 1) errors.push("plan.approval.current_revision must be an integer >= 1");
    if ("history" in plan.approval) errors.push("plan.approval.history is not allowed; decisions live in approvals.json");
  }
  if (plan.approval && plan.approval.current_revision !== plan.revision) {
    errors.push(`plan.approval.current_revision=${plan.approval.current_revision} != plan.revision=${plan.revision}`);
  }

  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) {
    errors.push("plan.tasks must be a non-empty array");
  } else {
    const ids = new Set();
    for (const [i, t] of plan.tasks.entries()) {
      if (!t || typeof t !== "object" || Array.isArray(t)) {
        errors.push(`tasks[${i}] must be an object`);
        continue;
      }
      for (const k of ["id", "title", "kind", "role", "paths", "verify", "budget"]) {
        if (!(k in t)) errors.push(`tasks[${i}].${k} is required`);
      }
      if (typeof t.id !== "string" || !t.id) errors.push(`tasks[${i}].id must be a non-empty string`);
      if (ids.has(t.id)) errors.push(`duplicate task id: ${t.id}`);
      ids.add(t.id);
      if (typeof t.title !== "string" || !t.title) errors.push(`tasks[${i}].title must be a non-empty string`);
      if (typeof t.role !== "string" || !t.role) errors.push(`tasks[${i}].role must be a non-empty string`);
      if (!KINDS.has(t.kind)) errors.push(`tasks[${i}].kind is invalid: ${t.kind}`);
      if (!Array.isArray(t.deps)) errors.push(`tasks[${i}].deps must be an array`);
      if (!Array.isArray(t.paths) || t.paths.length === 0) {
        errors.push(`tasks[${i}].paths must be non-empty`);
      } else {
        for (const p of t.paths) {
          if (!isSafeRelPath(p)) errors.push(`path_escape: ${t.id}: ${p}`);
        }
      }
      if (!Array.isArray(t.verify) || t.verify.length === 0) {
        errors.push(`tasks[${i}].verify must be non-empty`);
      } else {
        for (const p of t.verify) {
          if (!isSafeRelPath(p)) errors.push(`verify_path_escape: ${t.id}: ${p}`);
        }
      }
      if (!t.budget || typeof t.budget.wall_min !== "number" || t.budget.wall_min < 1) errors.push(`tasks[${i}].budget.wall_min must be >= 1`);
      if (t.max_attempts !== undefined && (!isInt(t.max_attempts) || t.max_attempts < 1)) errors.push(`tasks[${i}].max_attempts must be >= 1`);
      if (["build", "new_capability"].includes(t.kind) && !t.prior_art && t.internal !== true) {
        errors.push(`tasks[${i}] is ${t.kind} but has no prior_art`);
      }
    }
    if (plan.approval?.required === false) {
      if (plan.run_class !== "solo") errors.push("approval_required_false_requires_solo");
      if (plan.max_workers !== 1 || plan.tasks.length !== 1) errors.push("approval_required_false_requires_single_task");
    }
  }
}

/**
 * Canonical plan hash: everything the user is approving, with defaults filled
 * in and task/role/path order normalized. This catches a changed title, path,
 * roster, or budget that was not followed by a revision bump.
 */
export function planSha256(plan) {
  const tasks = (Array.isArray(plan.tasks) ? plan.tasks : [])
    .filter((t) => t && typeof t === "object")
    .map((t) => ({
      id: t.id,
      title: t.title,
      kind: t.kind,
      role: t.role,
      internal: t.internal ?? false,
      deps: [...(Array.isArray(t.deps) ? t.deps : [])].sort(),
      paths: [...(Array.isArray(t.paths) ? t.paths : [])].sort(),
      verify: [...(Array.isArray(t.verify) ? t.verify : [])].sort(),
      budget: { wall_min: t.budget?.wall_min ?? null, tokens: t.budget?.tokens ?? null },
      max_attempts: t.max_attempts ?? 2,
      prior_art: t.prior_art ?? null,
    }))
    .sort((a, b) => cmpStr(String(a.id), String(b.id)));

  const roles = {};
  for (const [role, r] of Object.entries(plan.roster?.roles ?? {}).sort(([a], [b]) => cmpStr(a, b))) {
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      roles[role] = r;
      continue;
    }
    roles[role] = {
      available: r.available ?? 0,
      required: r.required ?? null,
      approved_new: r.approved_new ?? 0,
    };
  }

  const canonical = {
    run: plan.run,
    run_class: plan.run_class,
    repo: plan.repo,
    base: plan.base,
    revision: plan.revision,
    max_workers: plan.max_workers,
    token_field: plan.token_field ?? "input",
    budget: plan.budget ? { wall_min: plan.budget.wall_min ?? null, tokens: plan.budget.tokens ?? null } : null,
    roster: {
      headcount_max: plan.roster?.headcount_max ?? null,
      new_workers_require_approval: plan.roster?.new_workers_require_approval ?? true,
      roles,
    },
    approval: plan.approval ? {
      required: plan.approval.required ?? true,
      current_revision: plan.approval.current_revision ?? plan.revision,
    } : null,
    merge: plan.merge ? {
      strategy: plan.merge.strategy ?? "serial",
      require_gate: plan.merge.require_gate ?? true,
      require_approval: plan.merge.require_approval ?? false,
    } : null,
    tasks,
  };
  return sha256(JSON.stringify(canonical));
}

/**
 * Relative ESM/CJS imports of a checker. Bare specifiers and node: builtins
 * are ignored: their version is not part of the repo. This is intentionally a
 * small static scan, not a bundler; it exists so `lib/core.mjs` cannot change
 * under a frozen checker without invalidating the approval.
 */
function jsSpecs(source) {
  const specs = new Set();
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /^\s*import\s*["']([^"']+)["']/gm,
  ];
  for (const re of patterns) {
    for (const match of source.matchAll(re)) specs.add(match[1]);
  }
  return [...specs];
}

/** `source x` / `. x`. A bare name may come from PATH; the caller decides. */
function shellSpecs(source) {
  const specs = new Set();
  const re = /^\s*(?:source|\.)\s+(?:"([^"]+)"|'([^']+)'|([^\s;#]+))/gm;
  for (const match of source.matchAll(re)) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (spec) specs.add(spec);
  }
  return [...specs];
}

/** `preload("res://…")`, `load("res://…")`, `extends "res://…"`. */
function gdSpecs(source) {
  const specs = new Set();
  const patterns = [
    /\b(?:pre)?load\s*\(\s*["']([^"']+)["']/g,
    /\bextends\s+["']([^"']+)["']/g,
  ];
  for (const re of patterns) {
    for (const match of source.matchAll(re)) {
      if (match[1].startsWith("res://")) specs.add(match[1]);
    }
  }
  return [...specs];
}

function importSpecs(source, file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".sh" || ext === ".bash") return shellSpecs(source);
  if (ext === ".gd") return gdSpecs(source);
  return jsSpecs(source);
}

function isInside(root, abs) {
  const rel = path.relative(root, abs);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveImport(spec, fromFile) {
  if (spec.startsWith("res://")) {
    const root = effectiveGodotRoot();
    const abs = path.resolve(root, spec.slice("res://".length));
    if (!isInside(root, abs)) return null;
    return fs.existsSync(abs) ? abs : { missing: abs };
  }
  // A shell variable cannot be resolved statically; do not guess.
  if (spec.startsWith("$") || spec.includes("${")) return null;
  if (spec.includes("://")) return null;
  // Bare names (`source lib.sh`) may be PATH lookups: only follow them when
  // the file actually sits next to the checker.
  if (!spec.startsWith(".") && !spec.includes("/") && path.extname(spec) === "") return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.sh`, `${base}.bash`, `${base}.gd`,
    `${base}.mjs`, `${base}.js`, `${base}.cjs`, `${base}.ts`, `${base}.tsx`, `${base}.json`,
    path.join(base, "index.mjs"), path.join(base, "index.js"),
    path.join(base, "index.cjs"), path.join(base, "index.ts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  if (!spec.includes("/")) return null; // bare name and not beside the checker: PATH
  return { missing: base };
}

/**
 * Hash a checker plus its relative import tree. `root` only affects the keys
 * recorded in the canonical list, so the same tree hashes the same under the
 * harness root or a temp fixture root.
 */
export function checkerTree(file, root = checksRoot) {
  const files = [];
  const errors = [];
  const visited = new Set();
  const stack = [path.resolve(file)];
  while (stack.length) {
    const abs = stack.pop();
    if (visited.has(abs)) continue;
    visited.add(abs);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      errors.push(`missing ${toPosix(path.relative(root, abs))}`);
      continue;
    }
    const buf = fs.readFileSync(abs);
    files.push([toPosix(path.relative(root, abs)), sha256(buf)]);
    if (!/\.(mjs|cjs|js|ts|tsx|sh|bash|gd)$/i.test(abs)) continue;
    for (const spec of importSpecs(buf.toString("utf8"), abs)) {
      const resolved = resolveImport(spec, abs);
      if (!resolved) continue;
      if (resolved.missing) {
        errors.push(`missing ${toPosix(path.relative(root, resolved.missing))} (imported by ${toPosix(path.relative(root, abs))})`);
        continue;
      }
      stack.push(resolved);
    }
  }
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { sha256: sha256(JSON.stringify(files)), files, errors };
}

/**
 * Canonical criteria hash: task id + verify list + checker entry hash + the
 * relative checker import tree. The tree is what makes `harness/lib` part of
 * the approval instead of a mutable dependency of every checker.
 */
export function computeCriteria(plan) {
  const errors = [];
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : [];
  const entries = [];
  for (const t of tasks) {
    if (!t || typeof t !== "object") continue;
    const verify = Array.isArray(t.verify) ? [...t.verify].sort() : [];
    if (typeof t.id !== "string" || !t.id || verify.length === 0) continue;
    const hashes = {};
    const trees = {};
    for (const v of verify) {
      if (!isSafeRelPath(v)) {
        errors.push(`checker path is not a safe relative path: ${t.id}: ${v}`);
        hashes[v] = null;
        trees[v] = null;
        continue;
      }
      const abs = path.resolve(checksRoot, v);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        errors.push(`checker_missing: ${t.id}: ${v}`);
        hashes[v] = null;
        trees[v] = null;
      } else {
        hashes[v] = sha256File(abs);
        const tree = checkerTree(abs, checksRoot);
        trees[v] = tree.sha256;
        for (const err of tree.errors) {
          errors.push(`checker_dependency_missing: ${t.id}: ${v}: ${err}`);
        }
      }
    }
    entries.push({ id: t.id, verify, checker_sha256: hashes, checker_tree_sha256: trees });
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { sha256: sha256(JSON.stringify(entries)), entries, errors };
}

function allocateLevelSlots(counts, cap) {
  const names = Object.keys(counts).sort(cmpStr);
  const slots = {};
  for (const role of names) slots[role] = 1;

  // One worker per role is the floor. Spare concurrency slots go to the
  // busiest roles, but never above that role's task count in this level. If
  // there are more roles than slots, the floor wins: headcount and concurrency
  // are separate axes, and one worker per role can still take turns.
  let remaining = Math.max(0, (isInt(cap) ? cap : 1) - names.length);
  const order = [...names].sort((a, b) => (counts[b] - counts[a]) || cmpStr(a, b));
  while (remaining > 0) {
    let assigned = false;
    for (const role of order) {
      if (remaining <= 0) break;
      if (slots[role] < counts[role]) {
        slots[role] += 1;
        remaining -= 1;
        assigned = true;
      }
    }
    if (!assigned) break;
  }
  return slots;
}

function computeRoster(plan, errors) {
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : [];
  const roles = plan.roster?.roles && typeof plan.roster.roles === "object" ? plan.roster.roles : {};

  // headcount is the full population budget: every declared role counts,
  // including roles that have no task in this run.
  let headcount = 0;
  for (const r of Object.values(roles)) {
    if (!r || typeof r !== "object") continue;
    headcount += (isInt(r.available) ? r.available : 0) + (isInt(r.approved_new) ? r.approved_new : 0);
  }
  const headcountMax = plan.roster?.headcount_max || 0;
  if (headcount > headcountMax) errors.push(`headcount ${headcount} exceeds headcount_max ${headcountMax}`);

  const byId = new Map(tasks.filter((t) => t && typeof t === "object").map((t) => [t.id, t]));
  const indeg = new Map(tasks.filter((t) => t && typeof t === "object").map((t) => [t.id, 0]));
  const adj = new Map(tasks.filter((t) => t && typeof t === "object").map((t) => [t.id, []]));

  for (const t of tasks) {
    if (!t || typeof t !== "object") continue;
    const deps = Array.isArray(t.deps) ? t.deps : [];
    for (const d of deps) {
      if (!byId.has(d)) {
        errors.push(`task ${t.id} has unknown dep ${d}`);
        continue;
      }
      adj.get(d).push(t.id);
      indeg.set(t.id, indeg.get(t.id) + 1);
    }
  }

  const level = new Map(tasks.filter((t) => t && typeof t === "object").map((t) => [t.id, 0]));
  const queue = [...byId.keys()].filter((id) => indeg.get(id) === 0);
  const seen = new Set();
  while (queue.length) {
    const id = queue.shift();
    seen.add(id);
    for (const next of adj.get(id)) {
      level.set(next, Math.max(level.get(next), level.get(id) + 1));
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }
  if (seen.size !== byId.size) {
    errors.push("dependency_cycle");
    return { required: {}, needed: {}, shortfall: [], expansionRequired: false, headcount, headcountMax, cycle: true };
  }

  for (const t of tasks) {
    if (!t || typeof t !== "object") continue;
    if (!roles[t.role]) errors.push(`task ${t.id} role ${t.role} is not in roster.roles`);
  }

  // Parallel write-scope conflicts: any pair not ordered by deps may run
  // concurrently, so their paths must not overlap.
  const ordered = (a, b) => {
    const stack = Array.isArray(byId.get(b)?.deps) ? [...byId.get(b).deps] : [];
    const visited = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (id === a) return true;
      if (visited.has(id)) continue;
      visited.add(id);
      const deps = byId.get(id)?.deps;
      if (Array.isArray(deps)) stack.push(...deps);
    }
    return false;
  };
  for (let i = 0; (plan.max_workers || 1) > 1 && i < tasks.length; i++) {
    const a = tasks[i];
    if (!a || typeof a !== "object" || !Array.isArray(a.paths)) continue;
    for (let j = i + 1; j < tasks.length; j++) {
      const b = tasks[j];
      if (!b || typeof b !== "object" || !Array.isArray(b.paths)) continue;
      if (ordered(a.id, b.id) || ordered(b.id, a.id)) continue;
      for (const pa of a.paths) {
        for (const pb of b.paths) {
          if (pathsOverlap(pa, pb)) errors.push(`path_conflict: ${a.id}(${pa}) vs ${b.id}(${pb})`);
        }
      }
    }
  }

  const raw = {};
  const byLevel = new Map();
  for (const t of tasks) {
    if (!t || typeof t !== "object") continue;
    const l = level.get(t.id) || 0;
    if (!byLevel.has(l)) byLevel.set(l, []);
    byLevel.get(l).push(t);
  }
  for (const levelTasks of byLevel.values()) {
    const counts = {};
    for (const t of levelTasks) counts[t.role] = (counts[t.role] || 0) + 1;
    for (const [role, n] of Object.entries(allocateLevelSlots(counts, plan.max_workers))) {
      raw[role] = Math.max(raw[role] || 0, n);
    }
  }

  // Validate every declared role, including idle ones. A stale `required: 99`
  // on a role with no tasks must not survive just because it is not in `raw`.
  for (const [role, r] of Object.entries(roles)) {
    if (!r || typeof r !== "object") continue;
    const n = raw[role] ?? 0;
    if (r.required !== undefined && r.required !== n) {
      errors.push(`roster.roles.${role}.required=${r.required} but DAG needs ${n}`);
    }
  }

  const needed = {};
  const shortfall = [];
  for (const [role, n] of Object.entries(raw)) {
    const r = roles[role] || {};
    const available = r.available || 0;
    const approvedNew = r.approved_new || 0;
    const need = Math.max(0, n - available);
    needed[role] = need;
    if (approvedNew < need) shortfall.push({ role, required: n, available, approved_new: approvedNew });
  }

  return {
    required: raw,
    needed,
    shortfall,
    expansionRequired: Object.values(needed).some((n) => n > 0),
    headcount,
    headcountMax,
    cycle: false,
  };
}

function latestDecision(decisions, scope, revision) {
  const matches = (Array.isArray(decisions) ? decisions : []).filter((e) => e.scope === scope && e.revision === revision);
  return matches.length ? matches[matches.length - 1] : null;
}

function validateApprovals(approvals, plan, criteriaSha256, planSha, errors) {
  if (!approvals || typeof approvals !== "object" || Array.isArray(approvals)) {
    errors.push("approvals must be an object");
    return;
  }
  if (approvals.run !== plan.run) errors.push(`approvals.run=${approvals.run} != plan.run=${plan.run}`);
  if (!isInt(approvals.revision) || approvals.revision !== plan.revision) {
    errors.push(`approvals.revision=${approvals.revision} != plan.revision=${plan.revision}`);
  }
  if (!Array.isArray(approvals.decisions)) {
    errors.push("approvals.decisions must be an array");
    return;
  }

  let lastRevision = 0;
  const seen = new Set();
  const blocked = new Map();
  for (const [i, d] of approvals.decisions.entries()) {
    if (!d || typeof d !== "object" || Array.isArray(d)) {
      errors.push(`approvals.decisions[${i}] must be an object`);
      continue;
    }
    if (!isInt(d.revision) || d.revision < 1) errors.push(`approvals.decisions[${i}].revision is invalid`);
    if (!["plan", "expansion"].includes(d.scope)) errors.push(`approvals.decisions[${i}].scope is invalid`);
    if (!["approve", "revise", "reject"].includes(d.decision)) errors.push(`approvals.decisions[${i}].decision is invalid`);
    if (typeof d.preview_sha256 !== "string" || !HEX64.test(d.preview_sha256)) errors.push(`approvals.decisions[${i}].preview_sha256 is invalid`);
    if (typeof d.criteria_sha256 !== "string" || !HEX64.test(d.criteria_sha256)) errors.push(`approvals.decisions[${i}].criteria_sha256 is invalid`);
    if (typeof d.plan_sha256 !== "string" || !HEX64.test(d.plan_sha256)) errors.push(`approvals.decisions[${i}].plan_sha256 is invalid`);
    if (typeof d.by !== "string" || !d.by.trim()) errors.push(`approvals.decisions[${i}].by is required`);
    if (d.session_id !== undefined && typeof d.session_id !== "string") errors.push(`approvals.decisions[${i}].session_id must be a string`);
    if (typeof d.at !== "string" || !ISO_AT.test(d.at)) errors.push(`approvals.decisions[${i}].at must be ISO-8601 (UTC or numeric offset)`);

    if (isInt(d.revision)) {
      if (d.revision < lastRevision) errors.push("approvals.decisions must be ordered by revision (non-decreasing)");
      lastRevision = Math.max(lastRevision, d.revision);
      if (d.revision > plan.revision) errors.push(`approvals.decisions[${i}].revision is newer than plan.revision`);
    }

    const key = `${d.revision}:${d.scope}`;
    if (seen.has(key)) errors.push(`duplicate decision for revision/scope: ${key}`);
    seen.add(key);

    if (d.decision !== "approve" && isInt(d.revision)) blocked.set(d.scope, d.revision);
    if (d.decision === "approve" && blocked.has(d.scope) && d.revision <= blocked.get(d.scope)) {
      errors.push(`approval_after_revise: ${d.scope} revision ${d.revision}`);
    }

    if (d.revision === plan.revision && d.criteria_sha256 !== criteriaSha256) {
      errors.push(`criteria_sha256 mismatch: ${d.scope} revision ${d.revision}`);
    }
    if (d.revision === plan.revision && d.plan_sha256 !== planSha) {
      errors.push(`plan_sha256 mismatch: ${d.scope} revision ${d.revision}`);
    }
  }

  const current = approvals.decisions.filter((d) => d.revision === plan.revision);
  const previews = new Set(current.map((d) => d.preview_sha256));
  if (previews.size > 1) errors.push("preview_sha256 mismatch across current-revision decisions");

  // Append-only is checked structurally: the recorded history must start at 1
  // and have no gaps up to its own last revision, and the order must be
  // non-decreasing. A revision that was just bumped (revise) and has not been
  // decided yet is not a gap — only a skipped revision below the last recorded
  // one is. A rewritten file can still fabricate a complete history; this only
  // catches accidental truncation, not a malicious rewrite.
  if (isInt(plan.revision) && plan.revision >= 1) {
    const revisions = new Set(
      approvals.decisions
        .filter((d) => d && typeof d === "object" && isInt(d.revision))
        .map((d) => d.revision),
    );
    const recordedMax = revisions.size ? Math.max(...revisions) : 0;
    for (let r = 1; r <= recordedMax; r += 1) {
      if (!revisions.has(r)) errors.push(`approvals history missing revision ${r}`);
    }
  }
}

/**
 * The preview the user is approving. `plan.run` is restricted to a single path
 * segment so it cannot walk out of `harness/runs`; an explicit --preview path
 * is still accepted for fixtures and for user-owned storage.
 */
export function previewPathFor(plan) {
  if (typeof plan?.run !== "string" || !/^[A-Za-z0-9._-]+$/.test(plan.run)) return null;
  return path.join(harnessRoot, "runs", plan.run, `preview.r${plan.revision}.md`);
}

function checkPreview(plan, approvals, approvalRequired, planApproved, errors, explicitPath = null) {
  if (!approvalRequired || !planApproved) return null;
  const file = explicitPath ? path.resolve(explicitPath) : previewPathFor(plan);
  if (!file) {
    errors.push(`preview_path_invalid: plan.run=${plan.run}`);
    return null;
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    const rel = toPosix(path.relative(harnessRoot, file));
    errors.push(`preview_missing: ${rel.startsWith("..") ? toPosix(file) : rel}`);
    return null;
  }
  const sha = sha256File(file);
  const current = (Array.isArray(approvals?.decisions) ? approvals.decisions : [])
    .filter((d) => d.revision === plan.revision);
  for (const d of current) {
    if (d.preview_sha256 !== sha) {
      errors.push(`preview_sha256 mismatch: ${d.scope} revision ${d.revision}`);
    }
  }
  return sha;
}

/**
 * Plan-side gate: everything that can be decided without a run state file.
 * `evaluate` builds on this; `swarm plan --check` calls it directly so the
 * preflight and the runtime gate cannot drift apart. With `requireApprovals:
 * false` (the default for a draft check) a missing approvals file is not an
 * error — the plan simply is not approved yet.
 */
function evaluatePlan(plan, approvals, options = {}) {
  const errors = [];
  structuralPlan(plan, errors);

  const criteria = computeCriteria(plan);
  errors.push(...criteria.errors);

  const roster = computeRoster(plan, errors);
  const approvalRequired = plan.approval?.required !== false;

  const planSha = planSha256(plan);
  const requireApprovals = options.requireApprovals !== false;
  if (approvalRequired && requireApprovals && !approvals) errors.push("approvals_file_required");
  if (approvals) validateApprovals(approvals, plan, criteria.sha256, planSha, errors);

  const decisions = Array.isArray(approvals?.decisions) ? approvals.decisions : [];
  const planDecision = latestDecision(decisions, "plan", plan.revision);
  const planApproved = approvalRequired ? planDecision?.decision === "approve" : true;
  if (approvalRequired && !planApproved) errors.push("plan_not_approved");
  const previewSha = checkPreview(plan, approvals, approvalRequired, planApproved, errors, options.previewPath);

  const expansionApprovalRequired = roster.expansionRequired && plan.roster?.new_workers_require_approval !== false;
  const expansionDecision = latestDecision(decisions, "expansion", plan.revision);
  const expansionApproved = expansionApprovalRequired ? expansionDecision?.decision === "approve" : true;
  if (expansionApprovalRequired && !expansionApproved) errors.push("expansion_not_approved");

  if (roster.expansionRequired && plan.roster?.new_workers_require_approval === false) {
    errors.push("expansion_approval_disabled: runs that need new workers require expansion approval");
  }
  if (roster.shortfall.length) {
    const detail = roster.shortfall.map((s) => `${s.role}: need ${s.required}, have ${s.available + s.approved_new}`).join("; ");
    errors.push(`roster_shortfall: ${detail}`);
  }

  return {
    errors, roster, planApproved, approvalRequired, planDecision, criteria,
    expansionApprovalRequired, expansionApproved,
    criteriaSha256: criteria.sha256, planSha256: planSha, previewSha256: previewSha,
  };
}

function evaluate(plan, state, approvals, options = {}) {
  const base = evaluatePlan(plan, approvals, options);
  const {
    errors, roster, planApproved, approvalRequired, planDecision, criteria,
    expansionApprovalRequired, expansionApproved,
    criteriaSha256, planSha256: planSha, previewSha256: previewSha,
  } = base;

  if (!state || typeof state !== "object" || Array.isArray(state)) {
    errors.push("state is required");
    return {
      ...base, gateOk: false,
      expansionRequired: roster.expansionRequired,
      provenance: approvalRequired ? "unverified" : "n/a",
      stateGateOk: false, approvalGateOk: false, dispatchable: false, runStateDispatchable: false,
    };
  }

  if (!RUN_STATES.has(state.run_state)) errors.push(`state.run_state is invalid: ${state.run_state}`);
  if (!isInt(state.revision) || state.revision < 1) errors.push("state.revision must be an integer >= 1");
  if (state.revision !== plan.revision) errors.push(`state.revision=${state.revision} != plan.revision=${plan.revision}`);
  if (state.run !== plan.run) errors.push(`state.run=${state.run} != plan.run=${plan.run}`);
  if (!state.approval || !isInt(state.approval.current_revision) || state.approval.current_revision < 1) errors.push("state.approval.current_revision must be an integer >= 1");
  if (state.approval && state.approval.current_revision !== plan.revision) {
    errors.push(`state.approval.current_revision=${state.approval.current_revision} != plan.revision=${plan.revision}`);
  }

  const stateTasks = state.tasks && typeof state.tasks === "object" && !Array.isArray(state.tasks) ? state.tasks : null;
  if (!stateTasks) {
    errors.push("state.tasks must be an object");
  } else {
    for (const [id, t] of Object.entries(stateTasks)) {
      if (!t || typeof t !== "object" || !TASK_STATES.has(t.state)) {
        errors.push(`state.tasks.${id}.state is invalid: ${t?.state}`);
      }
    }
    const planTaskIds = new Set((Array.isArray(plan.tasks) ? plan.tasks : []).filter((t) => t && typeof t === "object").map((t) => t.id));
    for (const id of planTaskIds) {
      if (!(id in stateTasks)) errors.push(`state.tasks is missing plan task ${id}`);
    }
    for (const id of Object.keys(stateTasks)) {
      if (!planTaskIds.has(id)) errors.push(`state.tasks has unknown task ${id}`);
    }
  }

  // Approval-only gate: no error, both approvals present, no roster shortfall.
  const approvalGateOk = errors.length === 0 && planApproved && expansionApproved && roster.shortfall.length === 0;
  const statePlanApproved = state.approval?.plan_approved === true;
  const stateExpansionOk = roster.expansionRequired
    ? (plan.roster?.new_workers_require_approval !== false ? state.approval?.expansion_approved === true : true)
    : true;
  const stateGateOk = statePlanApproved && stateExpansionOk;
  const runStateDispatchable = ["approved", "running"].includes(state.run_state);

  if (["approved", "running", "paused"].includes(state.run_state) && !(approvalGateOk && stateGateOk)) {
    errors.push(`run_state=${state.run_state} requires an approved gate`);
  }

  if (state.approval) {
    if (state.approval.plan_approved !== planApproved) {
      errors.push(`state.approval.plan_approved=${state.approval.plan_approved} != computed ${planApproved}`);
    }
    if (state.approval.expansion_required !== roster.expansionRequired) {
      errors.push(`state.approval.expansion_required=${state.approval.expansion_required} != computed ${roster.expansionRequired}`);
    }
    const expectedExpansion = expansionApprovalRequired ? expansionApproved : null;
    if (state.approval.expansion_approved !== expectedExpansion) {
      errors.push(`state.approval.expansion_approved=${state.approval.expansion_approved} != expected ${expectedExpansion}`);
    }
    if (approvalRequired && planApproved) {
      if (!planDecision?.preview_sha256 || !planDecision?.criteria_sha256) {
        errors.push("approved gate is missing preview/criteria hashes");
      } else {
        if (state.approval.preview_sha256 !== planDecision.preview_sha256) {
          errors.push("state preview_sha256 does not match the current plan approval");
        }
        if (state.approval.criteria_sha256 !== criteria.sha256) {
          errors.push("state criteria_sha256 does not match the recomputed criteria");
        }
        if (previewSha && state.approval.preview_sha256 !== previewSha) {
          errors.push("state preview_sha256 does not match the preview file");
        }
      }
    }
  }

  // Recompute after the state snapshot checks: a stale state hash must close
  // the gate even if the plan side looked approved.
  const finalApprovalGateOk = approvalGateOk && errors.length === 0;
  const gateOk = finalApprovalGateOk && stateGateOk && runStateDispatchable;

  return {
    ...base,
    errors, roster, planApproved, approvalRequired,
    expansionRequired: roster.expansionRequired, expansionApprovalRequired,
    expansionApproved, gateOk, criteriaSha256, planSha256: planSha,
    previewSha256: previewSha, provenance: approvalRequired ? "unverified" : "n/a",
    stateGateOk, approvalGateOk: finalApprovalGateOk, dispatchable: gateOk, runStateDispatchable,
  };
}

export { evaluate, evaluatePlan, structuralPlan, computeRoster, validateApprovals };
