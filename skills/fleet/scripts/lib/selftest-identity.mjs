/**
 * selftest-identity.mjs — fleet identity: id / previousSessions / resolveWorker /
 * orphans / HANDOFF.pending.
 *
 * Covers INTERFACE.md §1–§4 and §6:
 *   - a registry written before `id` existed still resolves (id falls back to name,
 *     the dispatcher to "director");
 *   - `resolveWorker` prefers id over name and returns null when neither matches;
 *   - `runningJobsFor` matches the current session AND every previous address;
 *   - `status --json` lists orphans and reports HANDOFF.pending;
 *   - `ready` refuses a worker whose old session still has a running job;
 *   - fleet-adopt and `fleet new --force` keep the old address (deduped, newest
 *     first, capped at 5) instead of overwriting it.
 *
 * Every fixture lives under os.tmpdir(); nothing in the repo is written.
 *
 *   node public/skills/fleet/scripts/lib/selftest-identity.mjs
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  collectOrphans,
  dispatcherIdOf,
  orphanJobsOf,
  previousSessionsOf,
  rememberPreviousSession,
  resolveWorker,
  runningJobsFor,
  sessionIdsOf,
  workerId,
  PREVIOUS_SESSIONS_MAX,
} from "./transport.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLEET = path.join(HERE, "..", "fleet.mjs");
const REPO_ROOT = path.resolve(HERE, "..", "..", "..", "..", "..");
const ADOPT = path.join(REPO_ROOT, "experiments", "蜂群工作架构和harness自优化", "harness", "sleep", "fleet-adopt.mjs");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}
function eq(actual, expected, name) {
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ---------------------------------------------------------------- fixture

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-identity-"));
const stateDir = path.join(root, "state");
const jobsDir = path.join(root, "jobs");
const repo = path.join(root, "repo");
fs.mkdirSync(stateDir);
fs.mkdirSync(jobsDir);
fs.mkdirSync(repo);

function git(args) {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}
fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n", "utf8");
git(["init", "-q"]);
git(["config", "user.email", "t@t"]);
git(["config", "user.name", "t"]);
git(["add", "-A"]);
git(["commit", "-qm", "seed"]);
const base = git(["rev-parse", "HEAD"]);
fs.writeFileSync(path.join(repo, "second.txt"), "second\n", "utf8");
git(["add", "-A"]);
git(["commit", "-qm", "second"]);

const OLD = "11111111-1111-7111-8111-111111111111";
const OLD_FILE = path.join(root, "sessions", `2026-12-13T00-00-00-000Z_${OLD}.jsonl`);
const NEW = "22222222-2222-7222-8222-222222222222";

/** A registry exactly as the pre-identity code wrote it: no id, no previousSessions. */
function legacyRegistry() {
  return {
    workers: [
      { name: "w1", sessionId: OLD, cwd: repo, branch: "master" },
      { name: "w2", sessionId: "33333333-3333-7333-8333-333333333333", cwd: repo, branch: "master" },
    ],
    dispatcher: { sessionId: "44444444-4444-7444-8444-444444444444", sessionFile: "", at: "2026-12-13T00:00:00.000Z" },
  };
}

function adoptRegistry() {
  const registry = legacyRegistry();
  registry.workers[0].previousSessions = [{
    sessionId: OLD,
    sessionFile: OLD_FILE,
    adoptedAt: "2026-12-13T01:00:00.000Z",
  }];
  registry.workers[0].sessionId = NEW;
  return registry;
}

function writeRegistry(value) {
  fs.writeFileSync(path.join(stateDir, "fleet.json"), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeReport(text) {
  fs.mkdirSync(path.join(stateDir, "w1"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "w1", "REPORT.md"), text, "utf8");
}

function fakeRunningJob(jobId, sessionFile) {
  const job = {
    id: jobId,
    name: jobId,
    command: "bash idle.sh",
    cwd: repo,
    status: "running",
    startedAt: Date.now(),
    sessionFile,
  };
  fs.writeFileSync(path.join(jobsDir, `${jobId}.json`), JSON.stringify(job, null, 2), "utf8");
  return job;
}

const CHILD_ENV = () => ({ ...process.env, PI_LONGRUN_JOBS: jobsDir, PI_SESSION_ID: "", FLEET_RUN: "" });

/** `--dry-run` prints its request line before the JSON, so the payload is the
 *  text from the first brace on. */
function parseJsonOut(text) {
  const start = String(text).indexOf("{");
  if (start < 0) return null;
  try { return JSON.parse(String(text).slice(start)); } catch { return null; }
}

function fleet(args, { json = false } = {}) {
  const r = spawnSync(process.execPath, [FLEET, ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    env: CHILD_ENV(),
    timeout: 60_000,
  });
  return { ...r, payload: json ? parseJsonOut(r.stdout) : null };
}

/** The stub pi-web below lives in THIS process, so the client cannot be spawned
 *  with spawnSync: blocking the event loop would block the stub's reply. */
function fleetAsync(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [FLEET, ...args], {
      cwd: root,
      windowsHide: true,
      env: CHILD_ENV(),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function adopt(args) {
  return spawnSync(process.execPath, [ADOPT, "--state-dir", stateDir, ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PI_SESSION_ID: "" },
    timeout: 60_000,
  });
}

function registryNow() {
  return JSON.parse(fs.readFileSync(path.join(stateDir, "fleet.json"), "utf8"));
}

// ---------------------------------------------------------------- §1 legacy read

const legacy = legacyRegistry();
eq(workerId(legacy.workers[0]), "w1", "legacy registry: id falls back to name");
eq(dispatcherIdOf(legacy.dispatcher), "director", "legacy registry: dispatcher id falls back to director");
eq(previousSessionsOf(legacy.workers[0]).length, 0, "legacy registry: previousSessions reads as empty");
check("legacy registry: resolveWorker still finds the worker", resolveWorker(legacy, "w1") === legacy.workers[0]);

// ---------------------------------------------------------------- §2 resolveWorker

const dual = {
  workers: [
    { id: "alpha", name: "w1", sessionId: "s-1" },
    { id: "beta", name: "alpha", sessionId: "s-2" },
  ],
};
eq(resolveWorker(dual, "alpha")?.name, "w1", "resolveWorker: id match wins over another entry's name");
eq(resolveWorker(dual, "w1")?.name, "w1", "resolveWorker: name still resolves");
eq(resolveWorker(dual, "beta")?.name, "alpha", "resolveWorker: second entry by id");
check("resolveWorker: unknown key returns null", resolveWorker(dual, "nope") === null);
check("resolveWorker: missing registry returns null", resolveWorker(undefined, "w1") === null);

// ---------------------------------------------------------------- §3 runningJobsFor

const worker = {
  name: "w1",
  cwd: repo,
  sessionId: "cur-session",
  previousSessions: [
    { sessionId: "old-a", sessionFile: "x_old-a.jsonl" },
    { sessionId: "cur-session", sessionFile: "x_cur-session.jsonl" },
    { sessionId: "old-a", sessionFile: "x_old-a.jsonl" },
    { sessionId: "", sessionFile: "" },
  ],
};
eq(sessionIdsOf(worker).join(","), "cur-session,old-a", "sessionIdsOf: current first, deduped, empties dropped");

const jobs = [
  { id: "j-cur", sessionFile: "C:\\sessions\\2026-12-13_cur-session.jsonl" },
  { id: "j-old", sessionFile: "C:\\sessions\\2026-12-12_old-a.jsonl" },
  { id: "j-other", sessionFile: "C:\\sessions\\2026-12-12_someone-else.jsonl" },
  { id: "j-path-only", cwd: repo },
  { id: "j-path-other", cwd: path.join(root, "elsewhere") },
];
const matched = runningJobsFor(worker, jobs).map((job) => job.id);
check("runningJobsFor: current + previous session match", matched.includes("j-cur") && matched.includes("j-old"), matched.join(","));
check("runningJobsFor: another session is not attributed", !matched.includes("j-other"), matched.join(","));
check("runningJobsFor: no-sessionFile job falls back to cwd", matched.includes("j-path-only"), matched.join(","));
check("runningJobsFor: cwd fallback does not over-match", !matched.includes("j-path-other"), matched.join(","));

const orphansOfWorker = orphanJobsOf(worker, jobs);
eq(orphansOfWorker.length, 1, "orphanJobsOf: only the previous session's job");
eq(orphansOfWorker[0]?.sessionId, "old-a", "orphanJobsOf: reports which old session owns it");
eq(orphansOfWorker[0]?.job.id, "j-old", "orphanJobsOf: reports the job id");

const registryWithDirector = {
  workers: [worker],
  dispatcher: { sessionId: "cur-session", previousSessions: [{ sessionId: "old-d", sessionFile: "x_old-d.jsonl" }] },
};
const collected = collectOrphans(registryWithDirector, [
  ...jobs,
  { id: "j-dir", sessionFile: "C:\\sessions\\2026-12-12_old-d.jsonl" },
]);
const dirOrphan = collected.find((row) => row.role === "director");
eq(dirOrphan?.name, "director", "collectOrphans: dispatcher previous session is a director orphan");
eq(dirOrphan?.jobId, "j-dir", "collectOrphans: director orphan carries the job id");
eq(collected.filter((row) => row.role === "worker").length, 1, "collectOrphans: worker orphan counted once");

// ---------------------------------------------------------------- §1 write: dedupe / cap

let grown = { name: "w", sessionId: "s0", previousSessions: [] };
for (let i = 1; i <= 7; i += 1) {
  grown = { ...grown, sessionId: `s${i}`, previousSessions: rememberPreviousSession(grown, { sessionId: `s${i - 1}` }, { at: `2026-12-13T0${i}:00:00.000Z`, nextSessionId: `s${i}` }) };
}
eq(grown.previousSessions.length, PREVIOUS_SESSIONS_MAX, "rememberPreviousSession: keeps at most 5");
eq(grown.previousSessions[0].sessionId, "s6", "rememberPreviousSession: newest first");
eq(grown.previousSessions.at(-1).sessionId, "s2", "rememberPreviousSession: oldest kept is s2");
check("rememberPreviousSession: current session never appears", !grown.previousSessions.some((p) => p.sessionId === grown.sessionId));

// ---------------------------------------------------------------- §4 status --json on a legacy registry

writeRegistry(legacyRegistry());
writeReport("FOR: w1@1\nSTATUS: DONE\n");
const legacyStatus = fleet(["status", "--state-dir", stateDir, "--json", "--dry-run"], { json: true });
eq(legacyStatus.status, 0, "status --json: legacy registry exits 0");
eq(legacyStatus.payload?.workers?.find((row) => row.name === "w1")?.id, "w1", "status --json: worker id falls back to name");
eq(legacyStatus.payload?.dispatcher?.id, "director", "status --json: dispatcher id falls back to director");
eq(legacyStatus.payload?.dispatcher?.sessionId, legacyRegistry().dispatcher.sessionId, "status --json: dispatcher sessionId preserved");
eq((legacyStatus.payload?.orphans || []).length, 0, "status --json: no orphans without previousSessions");
eq(legacyStatus.payload?.handoffPending, null, "status --json: handoffPending is null without the file");

// ---------------------------------------------------------------- §3/§4 status sees the old session's job

writeRegistry(adoptRegistry());
fakeRunningJob("lr-old", `C:\\sessions\\2026-12-12_${OLD}.jsonl`);
const orphanStatus = fleet(["status", "--state-dir", stateDir, "--json", "--dry-run"], { json: true });
eq(orphanStatus.status, 0, "status --json: registry with previousSessions exits 0");
eq(orphanStatus.payload?.workers?.find((row) => row.name === "w1")?.backgroundRunning, 1, "status --json: previous session's job counts as running");
const orphanRow = (orphanStatus.payload?.orphans || [])[0];
eq(orphanRow?.role, "worker", "status --json: orphan role is worker");
eq(orphanRow?.name, "w1", "status --json: orphan names the worker");
eq(orphanRow?.sessionId, OLD, "status --json: orphan carries the old session id");
eq(orphanRow?.jobId, "lr-old", "status --json: orphan carries the job id");

// ---------------------------------------------------------------- §6 HANDOFF.pending

const handoffFile = path.join(stateDir, "HANDOFF.pending");
fs.writeFileSync(handoffFile, JSON.stringify({ version: 1, newSessionId: NEW, handoffPath: "", at: new Date().toISOString(), error: "kickoff failed" }, null, 2), "utf8");
const handoffStatus = fleet(["status", "--state-dir", stateDir, "--json", "--dry-run"], { json: true });
eq(handoffStatus.payload?.handoffPending, handoffFile, "status --json: handoffPending is the file path");
const handoffText = fleet(["status", "--state-dir", stateDir, "--dry-run"]);
check("status text: prints HANDOFF pending", handoffText.stdout.includes(`HANDOFF pending: ${handoffFile}`), handoffText.stdout.split(/\r?\n/).slice(0, 3).join(" | "));
check("status text: prints orphans count", handoffText.stdout.includes("orphans: 1"), handoffText.stdout.split(/\r?\n/).slice(0, 3).join(" | "));

// ---------------------------------------------------------------- §4 ready refuses an orphan

const ready = fleet(["ready", "w1", "--state-dir", stateDir, "--base", base, "--json"], { json: true });
const readyRow = ready.payload?.workers?.[0];
eq(ready.status, 1, "ready: orphan makes the worker NOT READY (exit 1)");
eq(readyRow?.ready, false, "ready --json: ready is false");
const orphanCheck = (readyRow?.checks || []).find((entry) => /^orphan:/.test(entry.text));
eq(orphanCheck?.text, `orphan: lr-old from previous session ${OLD}`, "ready: reason is `orphan: <jobId> from previous session <id>`");
eq((readyRow?.checks || []).filter((entry) => entry.level === "FAIL").length, 1, "ready: the orphan is the only blocker in this fixture");
eq(readyRow?.id, "w1", "ready --json: worker id present");

// ---------------------------------------------------------------- §1 fleet-adopt keeps the old address

// Start from a registry the pre-identity code could have written: no id, no
// previousSessions, worker still on the old session.
writeRegistry(legacyRegistry());
adopt(["--role", "worker", "--name", "w1", "--session", NEW, "--json"]);
let after = registryNow();
eq(after.workers[0].sessionId, NEW, "adopt: worker points at the new session");
eq(after.workers[0].id, "w1", "adopt: writes the id");
eq(after.workers[0].previousSessions?.length, 1, "adopt: one previous address recorded");
eq(after.workers[0].previousSessions?.[0]?.sessionId, OLD, "adopt: previous address is the old session");

// Adopting the same id twice must not grow the list (the script is idempotent).
adopt(["--role", "worker", "--name", "w1", "--session", NEW, "--json"]);
after = registryNow();
eq(after.workers[0].previousSessions?.length, 1, "adopt twice: still one previous address");
eq(after.workers[0].previousSessions?.[0]?.sessionId, OLD, "adopt twice: the old address survives");

const NEW2 = "55555555-5555-7555-8555-555555555555";
adopt(["--role", "worker", "--name", "w1", "--session", NEW2, "--json"]);
after = registryNow();
eq(after.workers[0].previousSessions?.map((p) => p.sessionId).join(","), `${NEW},${OLD}`, "adopt again: newest address first");

// Going back to an address that is already in the list must not duplicate it
// and must not leave the current session in previousSessions.
adopt(["--role", "worker", "--name", "w1", "--session", OLD, "--json"]);
after = registryNow();
eq(after.workers[0].sessionId, OLD, "adopt back: current session is the old address");
eq(after.workers[0].previousSessions?.map((p) => p.sessionId).join(","), `${NEW2},${NEW}`, "adopt back: deduped, current not in previousSessions");

// ---------------------------------------------------------------- §1 fleet-adopt: director too

writeRegistry(legacyRegistry());
adopt(["--role", "director", "--session", NEW, "--json"]);
after = registryNow();
eq(after.dispatcher.sessionId, NEW, "adopt director: points at the new session");
eq(after.dispatcher.id, "director", "adopt director: writes the id");
eq(after.dispatcher.previousSessions?.[0]?.sessionId, "44444444-4444-7444-8444-444444444444", "adopt director: keeps the old address");

// ---------------------------------------------------------------- §1 fleet new --force keeps the old address

writeRegistry(adoptRegistry());
const server = http.createServer((req, res) => {
  req.resume();
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ sessionId: "session-forced", success: true }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
try {
  const forced = await fleetAsync(["new", "w1", "--force", "--cwd", repo, "--url", `http://127.0.0.1:${port}`, "--state-dir", stateDir]);
  eq(forced.status, 0, "new --force: exits 0 against a stub pi-web");
  after = registryNow();
  // A forced re-registration appends the entry, so look it up by name.
  const forcedWorker = after.workers.find((entry) => entry.name === "w1");
  eq(after.workers.filter((entry) => entry.name === "w1").length, 1, "new --force: exactly one entry for the worker");
  eq(forcedWorker?.sessionId, "session-forced", "new --force: new session registered");
  eq(forcedWorker?.id, "w1", "new --force: id written");
  eq(forcedWorker?.previousSessions?.map((p) => p.sessionId).join(","), `${NEW},${OLD}`, "new --force: old address kept, current session excluded");
} finally {
  await new Promise((resolve) => server.close(resolve));
}

// ---------------------------------------------------------------- result

const failed = results.filter((row) => !row.ok).length;
console.log(`\nSELFTEST: ${failed === 0 ? "PASS" : "FAIL"} (${results.length - failed}/${results.length})`);
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
process.exit(failed === 0 ? 0 : 1);