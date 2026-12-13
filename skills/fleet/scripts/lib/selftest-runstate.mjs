/**
 * selftest-runstate.mjs — run-level explicit state (RUN-STATE.json) plus the
 * `fleet wait|resume|done` commands, the status line and the gate heartbeat.
 *
 * The gap this closes: `fleet status` showed worker rows and slots, `gate`'s
 * clear only meant "quiet right now", and pi-web notifies on every turn — so a
 * finished run and a between-turns run looked identical to a watchdog. State is
 * written by commands only and never inferred from QUESTIONS.md prose.
 *
 * Covered here:
 *   - wait requires --on (missing / whitespace), refuses an unread report and a
 *     running job, warns (does not refuse) on unhandled and legacy slot lines;
 *   - wait --force needs --note and records forced:true;
 *   - resume goes back to active and clears on/questions; non-dispatcher refuses;
 *   - done refuses unread/in-flight, --force needs a note and records it;
 *   - an accepted send/dispatch flips done back to active;
 *   - status text: none / WAITING-USER / DONE / unreadable, plus
 *     --json runState, dispatcherState, lastTurnAt;
 *   - gate writes scheduler/turn.json; done suppresses SLEEP-OK and removes a
 *     stale one; waiting-user still sleeps when quiet;
 *   - notify success and failure (stub pi-web); a failed notify keeps the file;
 *   - a broken RUN-STATE.json never crashes status/gate/ready.
 *
 * Every fixture lives under os.tmpdir(); nothing in the repo or the real
 * `.fleet/` is written.
 *
 *   node public/skills/fleet/scripts/lib/selftest-runstate.mjs
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ageLabel,
  formatSlotLine,
  questionsIn,
  readRunState,
  writeRunState,
} from "./transport.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FLEET = path.join(HERE, "..", "fleet.mjs");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}
function eq(actual, expected, name) {
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-runstate-"));
const RUN = "rs";
const stateDir = path.join(root, ".fleet", RUN);
const jobsDir = path.join(root, "jobs");
const statePath = path.join(stateDir, "RUN-STATE.json");
const slotsPath = path.join(stateDir, "slots.log");
const sleepOk = path.join(stateDir, "SLEEP-OK");
const turnPath = path.join(stateDir, "scheduler", "turn.json");
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(jobsDir, { recursive: true });

// A real git repo, so `master` in RUN-STATE.json has something to name.
const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
git("init", "-q");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
const HEAD_SHA = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();

const DISPATCHER = "test-dispatcher-session";
const WORKER_SESSION = "test-worker-session";
const nowMs = Date.now();
const iso = (offsetSec) => new Date(nowMs + offsetSec * 1000).toISOString();

const sessionFile = path.join(root, "dispatcher-session.jsonl");
fs.writeFileSync(sessionFile, "{}\n", "utf8");
const turnMillis = nowMs - 12 * 60 * 1000;
fs.utimesSync(sessionFile, new Date(turnMillis), new Date(turnMillis));

// ---------------------------------------------------------------- stub pi-web

const requests = [];
let runningIds = [];
let awaitingIds = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/agent/running") {
      res.end(JSON.stringify({ runningSessionIds: runningIds, awaitingInputSessionIds: awaitingIds }));
      return;
    }
    if (req.url.startsWith("/api/agent/")) {
      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch { /* leave null */ }
      requests.push({ path: req.url, body: parsed });
      if (parsed?.type === "get_state") {
        res.end(JSON.stringify({ data: { isPromptRunning: false, pendingMessageCount: 0, messageCount: 4 } }));
        return;
      }
      res.end(JSON.stringify({ success: true, data: null }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const STUB_URL = `http://127.0.0.1:${server.address().port}`;

// A port that is known closed: bind one, read it, close it.
const dead = http.createServer((_, res) => res.end("{}"));
await new Promise((resolve) => dead.listen(0, "127.0.0.1", resolve));
const DEAD_URL = `http://127.0.0.1:${dead.address().port}`;
await new Promise((resolve) => dead.close(resolve));

// ---------------------------------------------------------------- fixture helpers

const defaultWorker = () => ({
  name: "w1",
  sessionId: WORKER_SESSION,
  sessionFile: path.join(root, "sessions", `${WORKER_SESSION}.jsonl`),
  cwd: root,
  lastSentAt: iso(-3600),
  taskId: "w1@A",
  ackedAt: iso(-3000),
  ackedTaskId: "w1@A",
});

function writeRegistry(workers = [defaultWorker()]) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "fleet.json"), `${JSON.stringify({
    workers,
    dispatcher: { id: "director", sessionId: DISPATCHER, sessionFile, at: iso(-7200) },
  }, null, 2)}\n`, "utf8");
}

function readRegistry() {
  return JSON.parse(fs.readFileSync(path.join(stateDir, "fleet.json"), "utf8"));
}

const reportPath = path.join(stateDir, "w1", "REPORT.md");
function writeReport(offsetSec, status = "DONE") {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `FOR: w1@A\n\n## AC\n\nSTATUS: ${status}\n`, "utf8");
  const at = new Date(nowMs + offsetSec * 1000);
  fs.utimesSync(reportPath, at, at);
}

function clearReport() {
  try { fs.rmSync(reportPath); } catch { /* absent */ }
}

function clearJobs() {
  for (const file of fs.readdirSync(jobsDir)) fs.rmSync(path.join(jobsDir, file));
}

function addRunningJob() {
  fs.writeFileSync(path.join(jobsDir, "job-1.json"), `${JSON.stringify({
    id: "job-1",
    status: "running",
    command: "node gate.mjs",
    cwd: root,
    sessionFile: path.join(root, "sessions", `${WORKER_SESSION}.jsonl`),
  })}\n`, "utf8");
}

function writeSlots(lines) {
  fs.writeFileSync(slotsPath, lines.length ? `${lines.join("\n")}\n` : "", "utf8");
}

function clearRunState() {
  try { fs.rmSync(statePath); } catch { /* absent */ }
}

function readStateFile() {
  try { return JSON.parse(fs.readFileSync(statePath, "utf8")); } catch { return null; }
}

function fleet(args, extraEnv = {}) {
  const env = {
    ...process.env,
    PI_SESSION_ID: DISPATCHER,
    PI_SESSION_FILE: sessionFile,
    PI_LONGRUN_JOBS: jobsDir,
    PI_WEB_URL: STUB_URL,
    ...extraEnv,
  };
  delete env.FLEET_RUN;
  delete env.FLEET_ROOT;
  const res = spawnSync(process.execPath, [FLEET, ...args, "--run", RUN, "--root", root], {
    encoding: "utf8",
    env,
  });
  const out = `${res.stdout || ""}${res.stderr || ""}`;
  return { status: res.status, out, stdout: res.stdout || "" };
}

/** Commands that talk to pi-web MUST be async: the stub server runs in this
 *  process, and a spawnSync would block the event loop it needs to answer. */
function fleetAsync(args, extraEnv = {}) {
  const env = {
    ...process.env,
    PI_SESSION_ID: DISPATCHER,
    PI_SESSION_FILE: sessionFile,
    PI_LONGRUN_JOBS: jobsDir,
    PI_WEB_URL: STUB_URL,
    ...extraEnv,
  };
  delete env.FLEET_RUN;
  delete env.FLEET_ROOT;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [FLEET, ...args, "--run", RUN, "--root", root], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ status: code, out: `${stdout}${stderr}`, stdout }));
  });
}

const status = (args = [], extraEnv = {}) => fleetAsync(["status", ...args], extraEnv);
const gate = (args = []) => fleet(["gate", ...args]);

// ---------------------------------------------------------------- wait: refusals

let run = fleet(["wait"]);
check("wait without --on is refused", run.status !== 0 && /needs --on/.test(run.out), run.out.trim());
run = fleet(["wait", "--on", "   "]);
check("wait with a whitespace --on is refused", run.status !== 0 && /needs --on/.test(run.out), run.out.trim());
check("a refused wait writes no RUN-STATE.json", !fs.existsSync(statePath));

writeRegistry();
run = fleet(["wait", "--on", "Q1: pick a palette"], { PI_SESSION_ID: "intruder-session" });
check("wait from a non-dispatcher session is refused", run.status !== 0 && /belongs to the dispatcher/.test(run.out), run.out.trim());
check("the non-dispatcher refusal mentions --force", /--force/.test(run.out));

writeReport(-60);
run = fleet(["wait", "--on", "Q1: pick a palette"]);
check("wait refuses an unread report", run.status !== 0 && /REPORT\.md is newer/.test(run.out), run.out.trim());
check("...and points at fleet ack", /fleet ack w1/.test(run.out));
check("the unread-report refusal writes no RUN-STATE.json", !fs.existsSync(statePath));

clearReport();
addRunningJob();
run = fleet(["wait", "--on", "Q1: pick a palette"]);
check("wait refuses a running background job", run.status !== 0 && /still running/.test(run.out), run.out.trim());
clearJobs();

// ---------------------------------------------------------------- wait: soft slots

writeSlots([
  // Handled by the task cursor: the slot names the task that was acked.
  formatSlotLine(iso(-7200), "SLOT_FREE", "w1", "REPORT: DONE", "w1@A"),
  // A slot nobody acted on: history, not work -> warn, do not refuse.
  formatSlotLine(iso(-1800), "SLOT_FREE", "w1", "REPORT: DONE", "w1@B"),
  // A pre-task-id line: warn about the format, still do not refuse.
  formatSlotLine(iso(-7300), "SLOT_FREE", "w1", "REPORT: DONE"),
]);
run = fleet(["wait", "--on", "Q2: manual /sleep switch needs /reload or a new session"]);
eq(run.status, 0, "wait succeeds with unhandled and legacy slots");
check("wait warns about the unhandled slot", /1 slot event\(s\) nobody acted on/.test(run.out), run.out.trim());
check("wait warns about the legacy slot line", /1 legacy slot line\(s\)/.test(run.out));
let saved = readStateFile();
eq(saved?.state, "waiting-user", "wait writes state waiting-user");
eq(saved?.on, "Q2: manual /sleep switch needs /reload or a new session", "wait records --on verbatim");
eq((saved?.questions || []).join(","), "Q2", "wait extracts Q2 from --on");
eq(saved?.dispatcher, DISPATCHER, "wait records the dispatcher session");
eq(saved?.master, HEAD_SHA, "wait records the short master sha");
eq(saved?.forced, false, "a plain wait is not forced");
eq(saved?.version, 1, "RUN-STATE.json carries version 1");

// ---------------------------------------------------------------- notify

requests.length = 0;
run = await fleetAsync(["wait", "--on", "Q3: approve the merge", "--notify", "notify-target"]);
eq(run.status, 0, "wait with --notify exits 0");
const notified = requests.find((entry) => entry.path === "/api/agent/notify-target");
eq(notified?.body?.type, "prompt", "notify posts a prompt");
eq(notified?.body?.message, `[fleet] run ${RUN} is waiting-user: Q3: approve the merge`, "notify message names the run and the reason");
check("wait prints NOTIFY", /NOTIFY notify-target/.test(run.out), run.out.trim());

run = await fleetAsync(["wait", "--on", "Q4: approve later", "--notify", "nobody-home", "--url", DEAD_URL]);
eq(run.status, 0, "a failed notify does not fail the command");
check("a failed notify prints NOTIFY FAILED", /NOTIFY FAILED/.test(run.out), run.out.trim());
saved = readStateFile();
eq(saved?.state, "waiting-user", "a failed notify keeps the written state");
eq(saved?.on, "Q4: approve later", "a failed notify keeps the written reason");

// ---------------------------------------------------------------- wait --force

run = fleet(["wait", "--on", "Q5: forced", "--force"]);
check("wait --force without --note is refused", run.status !== 0 && /--force needs --note/.test(run.out), run.out.trim());
writeReport(-30);
run = fleet(["wait", "--on", "Q5: forced", "--force", "--note", "wave 4 rehearsal"]);
eq(run.status, 0, "wait --force --note overrides an unread report");
saved = readStateFile();
eq(saved?.forced, true, "forced wait records forced:true");
eq(saved?.note, "wave 4 rehearsal", "forced wait records the note");
clearReport();

// ---------------------------------------------------------------- resume

run = fleet(["resume"], { PI_SESSION_ID: "intruder-session" });
check("resume from a non-dispatcher is refused", run.status !== 0 && /belongs to the dispatcher/.test(run.out));
run = fleet(["resume"]);
eq(run.status, 0, "resume from the dispatcher exits 0");
saved = readStateFile();
eq(saved?.state, "active", "resume writes state active");
eq("on" in (saved || {}), false, "resume clears on");
eq((saved?.questions || []).length, 0, "resume clears questions");

// ---------------------------------------------------------------- done

writeReport(-60);
run = fleet(["done"]);
check("done refuses an unread report", run.status !== 0 && /REPORT\.md is newer/.test(run.out), run.out.trim());
clearReport();
addRunningJob();
run = fleet(["done"]);
check("done refuses a running job", run.status !== 0 && /still running/.test(run.out), run.out.trim());
clearJobs();
run = fleet(["done", "--force"]);
check("done --force without --note is refused", run.status !== 0 && /--force needs --note/.test(run.out), run.out.trim());
writeReport(-60);
run = fleet(["done", "--force", "--note", "experiment over"]);
eq(run.status, 0, "done --force --note overrides an unread report");
saved = readStateFile();
eq(saved?.state, "done", "done writes state done");
eq(saved?.forced, true, "forced done records forced:true");
eq(saved?.note, "experiment over", "forced done records the note");
clearReport();

// done does not require unhandled 0.
run = fleet(["done"]);
eq(run.status, 0, "done succeeds with unhandled slot lines");
check("done still exits 0 (slots are history)", run.status === 0, run.out.trim());

// ---------------------------------------------------------------- done auto-clears

writeRegistry();
run = await fleetAsync(["send", "w1", "--message", "next round"]);
eq(run.status, 0, "send against the stub pi-web exits 0");
eq(readStateFile()?.state, "active", "an accepted send flips done back to active");
check("...and says so", /new work invalidates done/.test(run.out), run.out.trim());

writeRunState({ stateDir, root, run: RUN }, {
  version: 1, state: "done", at: iso(-60), dispatcher: DISPATCHER, master: HEAD_SHA, questions: [], forced: false,
});
run = await fleetAsync(["dispatch", "w1", "--message", "one more"]);
eq(run.status, 0, "dispatch against the stub pi-web exits 0");
eq(readStateFile()?.state, "active", "an accepted dispatch flips done back to active");

// ---------------------------------------------------------------- status text

clearRunState();
clearReport();
clearJobs();
writeSlots([]);
runningIds = [DISPATCHER];
awaitingIds = [];

run = await status();
eq(run.status, 0, "status exits 0 against the stub");
check("status shows (none) when RUN-STATE.json is absent",
  /run-state: \(none — active or idle; last dispatcher turn 12m ago\)/.test(run.out),
  run.stdout.split(/\r?\n/).find((line) => line.includes("run-state")) || "");
check("status shows the dispatcher state and last turn",
  /dispatcher=\S+… \(submit wakes this session\) — running, last turn 12m ago/.test(run.out),
  run.stdout.split(/\r?\n/).find((line) => line.includes("dispatcher=")) || "");

run = await status(["--json"]);
let parsed = JSON.parse(run.stdout);
eq(parsed.runState, null, "status --json: runState is null without a file");
eq(parsed.dispatcherState, "running", "status --json: dispatcherState");
eq(parsed.lastTurnAt, new Date(turnMillis).toISOString(), "status --json: lastTurnAt is the session file mtime");

writeRunState({ stateDir, root, run: RUN }, {
  version: 1, state: "waiting-user", at: iso(-360), dispatcher: DISPATCHER, master: HEAD_SHA,
  on: "Q2: manual /sleep switch needs /reload", questions: ["Q2"], forced: false,
});
run = await status();
check("status shows WAITING-USER with its age and reason",
  /run-state: WAITING-USER since 6m — Q2: manual \/sleep switch needs \/reload/.test(run.out),
  run.stdout.split(/\r?\n/).find((line) => line.includes("run-state")) || "");

runningIds = [DISPATCHER];
awaitingIds = [DISPATCHER];
run = await status(["--json"]);
parsed = JSON.parse(run.stdout);
eq(parsed.dispatcherState, "awaiting", "status --json: awaiting dispatcher");
eq(parsed.runState?.state, "waiting-user", "status --json: runState object");

writeRunState({ stateDir, root, run: RUN }, {
  version: 1, state: "done", at: iso(-300), dispatcher: DISPATCHER, master: HEAD_SHA, questions: [], forced: false,
});
run = await status();
const doneLine = run.stdout.split(/\r?\n/).find((line) => line.includes("run-state")) || "";
check("status shows DONE with the clock time and master",
  /run-state: DONE at \d\d:\d\d \(master [0-9a-f]+\)/.test(run.out), doneLine);

// ---------------------------------------------------------------- gate heartbeat

/** Quiet means gate has nothing to ask: the report is older than the ack floor
 *  and the dispatch is older than the report, so `needWatch` stays empty too. */
function writeQuietRegistry() {
  writeSlots([]);
  writeReport(-30);
  writeRegistry([{
    ...defaultWorker(),
    lastSentAt: iso(-9000),
    taskId: "w1@A",
    ackedAt: iso(-20),
    ackedTaskId: "w1@A",
  }]);
}

writeQuietRegistry();
writeRunState({ stateDir, root, run: RUN }, {
  version: 1, state: "active", at: iso(-60), dispatcher: DISPATCHER, master: HEAD_SHA, questions: [], forced: false,
});
run = gate(["--verbose"]);
eq(run.status, 0, "gate exits 0 on a quiet active run");
check("gate writes scheduler/turn.json", fs.existsSync(turnPath), turnPath);
const turn = JSON.parse(fs.readFileSync(turnPath, "utf8"));
eq(turn.run, RUN, "turn.json names the run");
eq(turn.dispatcher, DISPATCHER, "turn.json names the dispatcher");
eq(turn.runState, "active", "turn.json records runState");
eq(turn.master, HEAD_SHA, "turn.json records the master sha");
eq(Array.isArray(turn.blockers) && turn.blockers.length, 0, "turn.json records no blockers");
eq(turn.unhandled, 0, "turn.json records the unhandled slot count");
check("turn.json has an ISO at", Number.isFinite(Date.parse(turn.at)), turn.at);
check("gate publishes SLEEP-OK on a quiet active run", fs.existsSync(sleepOk), sleepOk);

writeRunState({ stateDir, root, run: RUN }, {
  version: 1, state: "done", at: iso(-30), dispatcher: DISPATCHER, master: HEAD_SHA, questions: [], forced: false,
});
run = gate();
eq(run.status, 0, "gate exits 0 on a done run");
check("gate removes SLEEP-OK when the run is done", !fs.existsSync(sleepOk), sleepOk);
eq(JSON.parse(fs.readFileSync(turnPath, "utf8")).runState, "done", "turn.json follows the done state");

writeRunState({ stateDir, root, run: RUN }, {
  version: 1, state: "waiting-user", at: iso(-30), dispatcher: DISPATCHER, master: HEAD_SHA,
  on: "Q2: manual switch", questions: ["Q2"], forced: false,
});
run = gate();
eq(run.status, 0, "gate exits 0 on a quiet waiting-user run");
check("waiting-user still publishes SLEEP-OK when quiet", fs.existsSync(sleepOk), sleepOk);

// done ignores slots: an unhandled line cannot turn a finished run into a failure.
writeRunState({ stateDir, root, run: RUN }, {
  version: 1, state: "done", at: iso(-30), dispatcher: DISPATCHER, master: HEAD_SHA, questions: [], forced: false,
});
writeSlots([formatSlotLine(iso(-10), "SLOT_FREE", "w1", "REPORT: DONE", "w1@B")]);
run = gate();
eq(run.status, 0, "gate exits 0 on done even with an unhandled slot");
check("done still suppresses SLEEP-OK with an unhandled slot", !fs.existsSync(sleepOk));

// ---------------------------------------------------------------- broken RUN-STATE.json

writeSlots([]);
fs.writeFileSync(statePath, "{ this is not json\n", "utf8");
eq(readRunState({ stateDir })?.state, "unreadable", "readRunState reports unreadable");
run = await status();
eq(run.status, 0, "status does not crash on broken RUN-STATE.json");
check("status shows (unreadable)", /run-state: \(unreadable\)/.test(run.out), run.out.trim());
run = gate();
eq(run.status, 0, "gate does not crash on broken RUN-STATE.json");
check("gate does not print a stack trace", !/\n\s+at .+:\d+:\d+/.test(run.out), run.out.slice(0, 200));
run = fleet(["ready", "w1"]);
check("ready does not crash on broken RUN-STATE.json", run.status !== null && !/TypeError|ReferenceError/.test(run.out), run.out.trim().split(/\r?\n/)[0]);

// ---------------------------------------------------------------- pure helpers

eq(questionsIn("Q2: x and Q10: y, q2 again").join(","), "Q2,Q10", "questionsIn dedupes and upper-cases");
eq(questionsIn("no question id here").length, 0, "questionsIn returns [] without Q ids");
eq(ageLabel(6 * 60 * 1000), "6m", "ageLabel minutes");
eq(ageLabel(2 * 3600 * 1000 + 5 * 60 * 1000), "2h 5m", "ageLabel hours");
eq(ageLabel(30 * 1000).endsWith("m"), true, "ageLabel sub-minute stays short");

// ---------------------------------------------------------------- result

await new Promise((resolve) => server.close(resolve));
const failed = results.filter((row) => !row.ok).length;
console.log(`\nSELFTEST: ${failed === 0 ? "PASS" : "FAIL"} (${results.length - failed}/${results.length})`);
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
process.exit(failed === 0 ? 0 : 1);