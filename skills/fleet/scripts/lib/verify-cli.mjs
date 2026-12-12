/**
 * verify-cli.mjs — `fleet verify <run> <task-id> --worker <name>`
 *
 * The bridge between the two owners:
 *   - task spec (paths / verify) comes from `.fleet/<run>/scheduler/plan.json`
 *   - branch and worktree come from `.fleet/<run>/fleet.json`
 *   - the verdict is written under `.fleet/<run>/scheduler/tasks/<id>/verify/`
 *
 * The worker must have committed: a dirty worktree is refused, because the
 * patch is `base...HEAD` and uncommitted work would silently fall out of it.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { verifyTask } from "./verify.mjs";
import { statusFiles, writePatch } from "./git.mjs";
import { setChecksRoot, setGodotRoot, setHarnessRoot } from "./plan-schema.mjs";

const EXIT = { PASS: 0, FAIL: 1, NOT_ASSESSED: 2, USAGE: 3 };

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[key] = true;
      else { flags[key] = next; i += 1; }
    } else positional.push(arg);
  }
  return { flags, positional };
}

function repoRoot(flags) {
  const explicit = typeof flags.repo === "string" ? flags.repo : (typeof flags.root === "string" ? flags.root : null);
  if (explicit) return path.resolve(explicit);
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true });
  if (result.status === 0 && result.stdout.trim()) return path.resolve(result.stdout.trim());
  return process.cwd();
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export async function runVerify(argv) {
  const { flags, positional } = parseArgs(argv);
  const [run, taskId] = positional;
  if (!run || !taskId) {
    console.log("usage: fleet verify <run> <task-id> --worker <name> [--base <ref>] [--checks <dir>] [--repo <dir>]");
    return EXIT.USAGE;
  }

  const root = repoRoot(flags);
  const fleetDir = path.join(root, ".fleet");
  const schedDir = path.join(fleetDir, run, "scheduler");
  const planPath = path.join(schedDir, "plan.json");
  const registryPath = path.join(fleetDir, run, "fleet.json");
  if (!fs.existsSync(planPath)) { console.log(`no plan: ${path.relative(root, planPath)}`); return EXIT.USAGE; }
  if (!fs.existsSync(registryPath)) { console.log(`no registry: ${path.relative(root, registryPath)}`); return EXIT.USAGE; }

  const plan = readJson(planPath);
  const task = (Array.isArray(plan.tasks) ? plan.tasks : []).find((t) => t?.id === taskId);
  if (!task) { console.log(`task ${taskId} is not in ${path.relative(root, planPath)}`); return EXIT.USAGE; }

  const registry = readJson(registryPath);
  const workers = Array.isArray(registry.workers) ? registry.workers : [];
  const worker = typeof flags.worker === "string"
    ? workers.find((w) => w.name === flags.worker)
    : (workers.length === 1 ? workers[0] : null);
  if (!worker) {
    console.log(`worker not found${typeof flags.worker === "string" ? `: ${flags.worker}` : " (pass --worker)"}`);
    if (workers.length) console.log(`registered: ${workers.map((w) => w.name).join(", ")}`);
    return EXIT.USAGE;
  }
  if (!worker.cwd || !fs.existsSync(worker.cwd)) { console.log(`worker ${worker.name} has no worktree on disk: ${worker.cwd}`); return EXIT.FAIL; }

  const dirty = statusFiles(worker.cwd) ?? [];
  if (dirty.length) {
    console.log(`VERIFY: FAIL dirty_tree — ${dirty.length} uncommitted path(s) in ${worker.cwd}`);
    for (const file of dirty.slice(0, 8)) console.log(`  ${file}`);
    console.log("the worker must commit before verify (patch is base...HEAD)");
    return EXIT.FAIL;
  }

  const checksRoot = typeof flags.checks === "string" ? path.resolve(flags.checks) : path.join(fleetDir, "checks");
  setChecksRoot(checksRoot);
  setHarnessRoot(root);
  if (typeof flags["godot-root"] === "string") setGodotRoot(flags["godot-root"]);

  const baseRef = typeof flags.base === "string" ? flags.base : plan.base;
  const base = git(root, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  if (!base.ok) { console.log(`base is not a commit: ${baseRef} (${base.err})`); return EXIT.USAGE; }

  const evidenceDir = path.join(schedDir, "tasks", taskId, "verify");
  fs.mkdirSync(evidenceDir, { recursive: true });
  const taskJson = path.join(evidenceDir, "task.json");
  fs.writeFileSync(taskJson, `${JSON.stringify(task, null, 2)}\n`, "utf8");
  const patch = path.join(evidenceDir, "worker.patch");
  writePatch(worker.cwd, base.out, patch);

  const result = await verifyTask({
    repo: root,
    base: base.out,
    patch,
    task,
    taskJson,
    evidenceDir,
    checksRoot,
    label: `verify ${taskId}@${worker.name}`,
  });

  console.log(`VERIFY: ${result.status}${result.reason && result.reason !== "none" ? ` (${result.reason})` : ""}`);
  console.log(`task=${taskId} worker=${worker.name} base=${base.out.slice(0, 10)} branch=${worker.branch || "?"}`);
  for (const check of result.checks) console.log(`  ${check.status.padEnd(13)} ${check.name}${check.reason ? ` — ${check.reason}` : ""}`);
  for (const miss of result.not_assessed) console.log(`  NOT_ASSESSED  ${miss.name} — ${miss.reason}`);
  console.log(`evidence: ${path.relative(root, path.join(evidenceDir, "verify.json"))}`);

  if (result.status === "PASS") return EXIT.PASS;
  return result.status === "FAIL" ? EXIT.FAIL : EXIT.NOT_ASSESSED;
}