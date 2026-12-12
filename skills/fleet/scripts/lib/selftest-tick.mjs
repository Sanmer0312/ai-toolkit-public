/**
 * selftest-tick.mjs — one scheduler step, against a real git repo.
 *
 * Covers: dispatched -> reported -> verified -> accepted (with merge),
 * checker FAIL -> failed, REPORT BLOCKED -> paused.
 *
 *   node selftest-tick.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { tickOnce } from "./tick.mjs";
import { setChecksRoot, setHarnessRoot } from "./plan-schema.mjs";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-tick-"));
const repo = path.join(root, "repo");
const checks = path.join(root, "checks");
fs.mkdirSync(repo);
fs.mkdirSync(checks);
fs.mkdirSync(path.join(repo, "src"));
fs.writeFileSync(path.join(repo, ".gitignore"), ".fleet/\n");
fs.writeFileSync(path.join(repo, "src", "seed.txt"), "seed\n");
git(repo, ["init", "-q"]);
git(repo, ["config", "user.email", "t@t"]);
git(repo, ["config", "user.name", "t"]);
git(repo, ["add", "-A"]);
git(repo, ["commit", "-qm", "seed"]);
const base = git(repo, ["rev-parse", "HEAD"]);
const mainBranch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);

fs.writeFileSync(path.join(checks, "pass.mjs"), `import fs from "node:fs";\nconst f = process.env.HARNESS_WORKDIR + "/src/a.txt";\nconst ok = fs.existsSync(f) && fs.readFileSync(f,"utf8").includes("A_OK");\nconsole.log("RESULT: " + (ok ? "PASS" : "FAIL"));\nprocess.exit(ok ? 0 : 1);\n`);
setChecksRoot(checks);
setHarnessRoot(repo);

function branchWorktree(name, files) {
  git(repo, ["checkout", "-q", "-b", name, base]);
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", name]);
  git(repo, ["checkout", "-q", mainBranch]);
  const wt = path.join(root, `wt-${name}`);
  git(repo, ["worktree", "add", "-q", wt, name]);
  return wt;
}

const wtOk = branchWorktree("w-ok", { "src/a.txt": "A_OK\n" });
const wtBad = branchWorktree("w-bad", { "src/a.txt": "NOPE\n" });
const wtBlocked = branchWorktree("w-blocked", { "src/a.txt": "A_OK\n" });
// A worker that reports DONE without committing anything: branch at base, no diff.
git(repo, ["branch", "w-empty", base]);
const wtEmpty = path.join(root, "wt-w-empty");
git(repo, ["worktree", "add", "-q", wtEmpty, "w-empty"]);

const plan = {
  run: "t", run_class: "solo", repo: ".", base, revision: 1, max_workers: 1,
  budget: { wall_min: 30 }, token_field: "input",
  roster: { headcount_max: 1, roles: { coder: { available: 1 } } },
  approval: { required: false, current_revision: 1 },
  merge: { target: mainBranch },
  tasks: [{ id: "T1", title: "a", kind: "fix", role: "coder", deps: [], paths: ["src/**"], verify: ["pass.mjs"], budget: { wall_min: 10 } }],
};

function makeRun(run, { worker, report }) {
  const dir = path.join(repo, ".fleet", run);
  const sched = path.join(dir, "scheduler");
  fs.mkdirSync(sched, { recursive: true });
  fs.writeFileSync(path.join(sched, "plan.json"), JSON.stringify({ ...plan, run }, null, 2));
  fs.writeFileSync(path.join(sched, "state.json"), JSON.stringify({
    run,
    updated_at: new Date().toISOString(),
    heartbeat: null,
    run_state: "running",
    run_reason_code: "none",
    revision: 1,
    approval: { current_revision: 1, plan_approved: true, expansion_required: false, expansion_approved: null, preview_sha256: null, criteria_sha256: null },
    tasks: { T1: { state: "dispatched", reason_code: "none", attempt: 0, worker_id: worker.name, dispatch_base: base, updated_at: new Date().toISOString() } },
  }, null, 2));
  fs.writeFileSync(path.join(dir, "fleet.json"), JSON.stringify({ workers: [{ name: worker.name, sessionId: "test", cwd: worker.cwd, branch: worker.branch, taskId: `${worker.name}@1` }] }, null, 2));
  fs.mkdirSync(path.join(dir, worker.name), { recursive: true });
  fs.writeFileSync(path.join(dir, worker.name, "REPORT.md"), report);
}

// 1. happy path: reported -> verified -> accepted (merge)
makeRun("happy", { worker: { name: "w-ok", cwd: wtOk, branch: "w-ok" }, report: "FOR: w-ok@1\nSTATUS: DONE\n" });
const step1 = await tickOnce({ fleetDir: path.join(repo, ".fleet"), repo, run: "happy", merge: false, checksRoot: checks });
check("reconcile + verify: dispatched -> verified", step1.ok && step1.tasks[0].state === "verified", JSON.stringify(step1.tasks));
const step2 = await tickOnce({ fleetDir: path.join(repo, ".fleet"), repo, run: "happy", merge: true, checksRoot: checks });
const mergedHead = git(repo, ["log", "-1", "--format=%s"]);
check("merge: verified -> accepted", step2.ok && step2.tasks[0].state === "accepted", `${JSON.stringify(step2.tasks)} head=${mergedHead}`);
check("merge: src/a.txt exists on main", fs.existsSync(path.join(repo, "src", "a.txt")));

// 2. checker FAIL on a one-attempt task -> failed
makeRun("bad", { worker: { name: "w-bad", cwd: wtBad, branch: "w-bad" }, report: "FOR: w-bad@1\nSTATUS: DONE\n" });
const bad = await tickOnce({ fleetDir: path.join(repo, ".fleet"), repo, run: "bad", merge: false, checksRoot: checks });
check("checker FAIL: task fails after max_attempts=1", bad.ok && bad.tasks[0].state === "failed", JSON.stringify(bad.tasks));

// 3. REPORT BLOCKED -> paused
makeRun("blocked", { worker: { name: "w-blocked", cwd: wtBlocked, branch: "w-blocked" }, report: "FOR: w-blocked@1\nSTATUS: BLOCKED\n" });
const blocked = await tickOnce({ fleetDir: path.join(repo, ".fleet"), repo, run: "blocked", merge: false, checksRoot: checks });
check("REPORT BLOCKED: task blocked and run paused", blocked.ok && blocked.tasks[0].state === "blocked" && blocked.runState === "paused", `${JSON.stringify(blocked.tasks)} ${blocked.runState}`);

// 4. REPORT DONE but no commit -> no_diff -> failed (max_attempts=1)
makeRun("nodiff", { worker: { name: "w-empty", cwd: wtEmpty, branch: "w-empty" }, report: "FOR: w-empty@1\nSTATUS: DONE\n" });
const nodiff = await tickOnce({ fleetDir: path.join(repo, ".fleet"), repo, run: "nodiff", merge: false, checksRoot: checks });
check("REPORT DONE with empty diff: no_diff -> failed", nodiff.ok && nodiff.tasks[0].state === "failed", JSON.stringify(nodiff.tasks));

const failed = results.filter((r) => !r.ok).length;
console.log(`\nSELFTEST: ${failed === 0 ? "PASS" : "FAIL"} (${results.length - failed}/${results.length})`);
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
process.exit(failed === 0 ? 0 : 1);