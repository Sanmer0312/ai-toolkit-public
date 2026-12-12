/**
 * selftest-verify.mjs — 5 assertions for the ported clean-room verifier.
 *
 * Runs in a temp git repo; never touches the caller's tree.
 *   node selftest-verify.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { verifyTask } from "./verify.mjs";
import { mergeTask } from "./merge.mjs";
import { writePatch } from "./git.mjs";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-verify-"));
const repo = path.join(root, "repo");
const checks = path.join(root, "checks");
fs.mkdirSync(repo);
fs.mkdirSync(checks);
fs.mkdirSync(path.join(repo, "src"));
fs.writeFileSync(path.join(repo, "src", "seed.txt"), "seed\n");
git(repo, ["init", "-q"]);
git(repo, ["config", "user.email", "t@t"]);
git(repo, ["config", "user.name", "t"]);
git(repo, ["add", "-A"]);
git(repo, ["commit", "-qm", "seed"]);
const base = git(repo, ["rev-parse", "HEAD"]);
const mainBranch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);

const checkers = {
  "pass.mjs": `import fs from "node:fs";\nconst f = process.env.HARNESS_WORKDIR + "/src/a.txt";\nconst ok = fs.existsSync(f) && fs.readFileSync(f,"utf8").includes("A_OK");\nconsole.log("RESULT: " + (ok ? "PASS" : "FAIL"));\nprocess.exit(ok ? 0 : 1);\n`,
  "silent.mjs": `// prints no RESULT line on purpose\nprocess.exit(0);\n`,
  "fail.mjs": `console.log("RESULT: FAIL");\nprocess.exit(1);\n`,
};
for (const [name, body] of Object.entries(checkers)) fs.writeFileSync(path.join(checks, name), body);

function commitBranch(name, files) {
  git(repo, ["checkout", "-q", "-b", name, base]);
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", name]);
  // The branch must leave the main worktree before it can be added elsewhere.
  git(repo, ["checkout", "-q", mainBranch]);
  const wt = path.join(root, `wt-${name}`);
  git(repo, ["worktree", "add", "-q", wt, name]);
  const patch = path.join(root, `${name}.patch`);
  writePatch(wt, base, patch);
  return { branch: name, patch, wt };
}

function evidence(name) {
  const dir = path.join(root, "evidence", name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function taskFor(id, verify, paths) {
  return { id, title: id, kind: "fix", role: "coder", deps: [], paths, verify, budget: { wall_min: 10 } };
}

function taskJson(dir, task) {
  const file = path.join(dir, "task.json");
  fs.writeFileSync(file, JSON.stringify(task, null, 2));
  return file;
}

const good = commitBranch("w-good", { "src/a.txt": "A_OK\n" });
const bad = commitBranch("w-bad", { "src/a.txt": "NOPE\n" });
const silent = commitBranch("w-silent", { "src/a.txt": "A_OK\n" });
const scope = commitBranch("w-scope", { "src/a.txt": "A_OK\n", "docs/x.txt": "x\n" });

async function verify(branch, task) {
  const dir = evidence(task.id);
  return verifyTask({
    repo, base, patch: branch.patch, task, taskJson: taskJson(dir, task),
    evidenceDir: dir, checksRoot: checks,
  });
}

const pass = await verify(good, taskFor("w-good", ["pass.mjs"], ["src/**"]));
check("clean-room PASS", pass.status === "PASS", pass.reason);

const fail = await verify(bad, taskFor("w-bad", ["pass.mjs"], ["src/**"]));
check("checker FAIL", fail.status === "FAIL", fail.reason);

const na = await verify(silent, taskFor("w-silent", ["silent.mjs"], ["src/**"]));
check("NOT_ASSESSED on missing RESULT", na.status === "NOT_ASSESSED", na.reason);

const violation = await verify(scope, taskFor("w-scope", ["pass.mjs"], ["src/**"]));
check("path_violation", violation.status === "FAIL" && violation.reason === "path_violation", violation.reason);

// Merge gate: merge a branch, then let the post-merge checker fail. With
// rollback=true the target must return to its pre-merge commit.
const badCheck = commitBranch("w-badcheck", { "src/a.txt": "A_OK\n" });
git(repo, ["checkout", "-q", mainBranch]);
const pre = git(repo, ["rev-parse", "HEAD"]);
const mergeDir = evidence("merge");
const mergeTaskSpec = taskFor("w-badcheck", ["fail.mjs"], ["src/**"]);
const merged = await mergeTask({
  repo, target: mainBranch, run: "selftest", task: mergeTaskSpec, attempt: 1,
  branch: badCheck.branch, taskJson: taskJson(mergeDir, mergeTaskSpec),
  evidenceDir: mergeDir, rollback: true, checksRoot: checks,
});
const after = git(repo, ["rev-parse", "HEAD"]);
check(
  "post-merge gate rolls back",
  merged.ok === false && merged.reason === "post_merge_gate" && merged.rolled_back === true && after === pre,
  `${merged.reason} rolled_back=${merged.rolled_back} head_same=${after === pre}`,
);

const failed = results.filter((r) => !r.ok).length;
console.log(`\nSELFTEST: ${failed === 0 ? "PASS" : "FAIL"} (${results.length - failed}/${results.length})`);
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
process.exit(failed === 0 ? 0 : 1);