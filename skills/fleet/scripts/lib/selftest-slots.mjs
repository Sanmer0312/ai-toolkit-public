/**
 * selftest-slots.mjs — the slot ledger's task-id cursor (Q1: `fleet gate` must
 * be able to publish SLEEP-OK once every report has been acked).
 *
 * Before this change `unhandledSlots` only compared `slot.at` with
 * `worker.lastSentAt`, so a slot written before the ack stayed "unhandled"
 * forever and the director could never sleep while every worker was quiet
 * (measured on run sleep-identity: slots 06:50:36 / 06:54:13, both acked).
 *
 * Covered here:
 *   - the ledger line keeps its 4-column shape when there is no task id, and a
 *     5th column when there is one — old lines stay readable;
 *   - a slot that carries the acked task is handled on BOTH orderings the real
 *     run produced (slot -> ack, and dispatch -> ack -> slot);
 *   - a slot for a task nobody acked stays unhandled (a new dispatch is not
 *     swallowed by the previous ack);
 *   - legacy slot lines (no task id) keep the old `lastSentAt` behaviour;
 *   - an unknown worker / a registry without `ackedTaskId` does not crash;
 *   - the Q1 acceptance itself: `fleet gate --run <tmp>` against a fixture with
 *     a fake dispatcher session writes `.fleet/<run>/SLEEP-OK`, and a new
 *     unacked slot removes it.
 *
 * Every fixture lives under os.tmpdir(); nothing in the repo or the real
 * `.fleet/` is written.
 *
 *   node public/skills/fleet/scripts/lib/selftest-slots.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ACKED_TASK_IDS_MAX,
  ackedTasks,
  formatSlotLine,
  logSlot,
  parseSlotLine,
  recentSlots,
  unhandledSlots,
  withAck,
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-slots-"));

// ---------------------------------------------------------------- ledger shape

const stamp = (hhmmss) => `2026-12-13T${hhmmss}.000Z`;
const T1 = stamp("06:30:00"); // dispatch to w1
const T2 = stamp("06:29:00"); // before that dispatch (legacy comparison case)
const T3 = stamp("06:46:16"); // w1 slot   (real line: 06:46:16.640Z)
const T4 = stamp("06:47:06"); // w1 ack    (real line: 06:47:06.xxx)
const T5 = stamp("06:55:00"); // later slot

const legacyLine = "2026-12-13T06:43:36.115Z\tSLOT_FREE\tw2\tREPORT: DONE";
const modernLine = "2026-12-13T06:46:16.640Z\tSLOT_FREE\tw1\tREPORT: DONE\tw1@20261213-145308";

const legacyParsed = parseSlotLine(legacyLine);
eq(legacyParsed.taskId, null, "4-column line parses with no task id");
eq(legacyParsed.detail, "REPORT: DONE", "4-column line keeps its detail");
eq(legacyParsed.worker, "w2", "4-column line keeps its worker");
const modernParsed = parseSlotLine(modernLine);
eq(modernParsed.taskId, "w1@20261213-145308", "5-column line parses the task id");
eq(modernParsed.at, "2026-12-13T06:46:16.640Z", "5-column line keeps its timestamp");

eq(formatSlotLine(T3, "TIMEOUT", "-", "60s, nobody freed").split("\t").length, 4,
  "events without a task id still write 4 columns");
eq(formatSlotLine(T3, "SLOT_FREE", "w1", "REPORT: DONE", "w1@A").split("\t").length, 5,
  "a report slot writes the task id as column 5");
eq(formatSlotLine(T3, "SLOT_DIRTY", "w1", "2 uncommitted", "w1@A").split("\t")[4], "w1@A",
  "task id lands in the last column");
eq(formatSlotLine(T3, "SLOT_DIRTY", "w1", "1\ttabbed", null), `${T3}\tSLOT_DIRTY\tw1\t1 tabbed`,
  "tabs in the detail cannot shift the columns");

// Round-trip through the real append path.
const ledger = { stateDir: path.join(root, "ledger"), root, dryRun: false };
logSlot(ledger, "SLOT_FREE", "w1", "REPORT: DONE", "w1@20261213-063000");
logSlot(ledger, "TIMEOUT", "-", "60s, nobody freed");
const rows = recentSlots(ledger, 10);
eq(rows.length, 2, "recentSlots reads both rows back");
eq(rows[0]?.taskId, "w1@20261213-063000", "logged slot keeps its task id");
eq(rows[1]?.taskId, null, "logged non-report event has no task id");
const rawLines = fs.readFileSync(path.join(ledger.stateDir, "slots.log"), "utf8").trim().split(/\r?\n/);
eq(rawLines.map((line) => line.split("\t").length).join(","), "5,4", "on-disk rows are 5 and 4 columns");
logSlot({ ...ledger, dryRun: true }, "SLOT_FREE", "w1", "REPORT: DONE", "w1@dry");
eq(recentSlots({ ...ledger, dryRun: true }, 10).length, 2, "--dry-run writes no ledger row");

// ---------------------------------------------------------------- cursor matrix

const worker = {
  name: "w1",
  lastSentAt: T1,
  taskId: "w1@A",
  ackedAt: T4,
  ackedTaskId: "w1@A",
};
const reg = (workers) => ({ workers });
const slot = (at, taskId, name = "w1") => ({ at, event: "SLOT_FREE", worker: name, detail: "REPORT: DONE", taskId });

eq(unhandledSlots(reg([worker]), [slot(T3, "w1@A")]).length, 0,
  "slot written BEFORE the ack, same task -> handled");
check("same slot would be unhandled under the old clock rule", Date.parse(T3) > Date.parse(T1),
  "slot.at is later than lastSentAt, i.e. the old rule flagged it");
eq(unhandledSlots(reg([worker]), [slot(T5, "w1@A")]).length, 0,
  "ack written BEFORE the slot, same task -> handled");
eq(unhandledSlots(reg([worker]), [slot(T5, "w1@B")]).length, 1,
  "slot for a different task after a new dispatch -> still unhandled");

// Legacy lines: no task id, old comparison only.
eq(unhandledSlots(reg([worker]), [slot(T2, null)]).length, 0,
  "legacy slot older than lastSentAt -> handled");
eq(unhandledSlots(reg([worker]), [slot(T3, null)]).length, 1,
  "legacy slot newer than lastSentAt -> unhandled");

// A registry written before ackedTaskId existed must keep working.
const { ackedTaskId: _dropped, ...noCursor } = worker;
eq(unhandledSlots(reg([noCursor]), [slot(T3, "w1@A")]).length, 1,
  "registry without ackedTaskId falls back to lastSentAt (newer slot unhandled)");
eq(unhandledSlots(reg([noCursor]), [slot(T2, "w1@A")]).length, 0,
  "registry without ackedTaskId: slot older than lastSentAt is handled");

// The ack cursor keeps a short history: a stale watch logs the PREVIOUS task's
// report after the next dispatch, so one scalar would lose that closure.
const twoAcks = withAck(withAck({ ...worker, lastSentAt: T1, taskId: "w1@A" }, T4), T4);
const advanced = { ...twoAcks, lastSentAt: T5, taskId: "w1@B" };
eq(ackedTasks(twoAcks).has("w1@A"), true, "ack records the task it closed");
eq([...ackedTasks(twoAcks)].join(","), "w1@A", "a repeated ack does not grow the history");
const ackedB = withAck(advanced, T5);
eq([...ackedTasks(ackedB)].join(","), "w1@B,w1@A", "a second ack keeps the first one behind it");
eq(unhandledSlots(reg([ackedB]), [slot(stamp("07:00:30"), "w1@A")]).length, 0,
  "stale slot for the older acked task is handled by the history");
const longHistory = Array.from({ length: ACKED_TASK_IDS_MAX + 3 }, (_, i) => `w1@x${i}`);
eq(withAck({ ...worker, taskId: "w1@new", ackedTaskIds: longHistory }, T4).ackedTaskIds.length,
  ACKED_TASK_IDS_MAX, "history is capped");
eq(ackedTasks(withAck({ ...worker, taskId: "" }, T4)).size, 1,
  "ack on a worker with no taskId keeps the previous cursor");

eq(unhandledSlots(reg([worker]), [slot(T3, "w1@A", "ghost")]).length, 0,
  "unknown worker name is ignored, not a crash");
eq(unhandledSlots(reg([]), [slot(T3, "w1@A")]).length, 0, "empty registry does not crash");
eq(unhandledSlots({}, [slot(T3, "w1@A")]).length, 0, "registry without a workers array does not crash");
eq(unhandledSlots(reg([{ name: "w1" }]), [slot(T3, "w1@A")]).length, 1,
  "never-dispatched worker: any slot is unhandled");

// ---------------------------------------------------------------- Q1: gate publishes SLEEP-OK

const DISPATCHER = "fake-q1-dispatcher";
const RUN = "q1";
const runRoot = path.join(root, "run");
const stateDir = path.join(runRoot, ".fleet", RUN);
const jobsDir = path.join(root, "jobs");
const slotsFile = path.join(stateDir, "slots.log");
const registryPath = path.join(stateDir, "fleet.json");
const sleepOk = path.join(stateDir, "SLEEP-OK");
fs.mkdirSync(jobsDir, { recursive: true });

// Relative to the real clock: `fleet ack` stamps "now", and the report it closes
// has to be older than that. Small negative offsets keep every ordering explicit.
const nowMs = Date.now();
const at = (offsetSec) => new Date(nowMs + offsetSec * 1000).toISOString();

const TASK_A = "w1@A-20261213";
const TASK_B = "w1@B-20261213";

const workerA = {
  name: "w1",
  sessionId: "fake-worker-w1",
  cwd: path.join(root, "tree"),
  lastSentAt: at(-300),
  taskId: TASK_A,
};

function writeReport(name, forTask, mtimeIso) {
  const dir = path.join(stateDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "REPORT.md");
  fs.writeFileSync(file, `FOR: ${forTask}\n\n## AC\n\n STATUS: DONE\n`.replace(" STATUS", "STATUS"), "utf8");
  fs.utimesSync(file, new Date(mtimeIso), new Date(mtimeIso));
}

function writeRegistryFile(workers) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(registryPath, `${JSON.stringify({
    workers,
    dispatcher: { id: "director", sessionId: DISPATCHER, at: at(-400) },
  }, null, 2)}\n`, "utf8");
}

function readRegistryFile() {
  return JSON.parse(fs.readFileSync(registryPath, "utf8"));
}

function writeSlots(lines) {
  fs.writeFileSync(slotsFile, `${lines.join("\n")}\n`, "utf8");
}

function appendSlot(line) {
  fs.appendFileSync(slotsFile, `${line}\n`, "utf8");
}

function fleet(args) {
  const env = { ...process.env, PI_SESSION_ID: DISPATCHER, PI_LONGRUN_JOBS: jobsDir };
  delete env.FLEET_RUN;
  delete env.FLEET_ROOT;
  const res = spawnSync(process.execPath, [FLEET, ...args, "--run", RUN, "--root", runRoot], {
    encoding: "utf8",
    env,
  });
  return { status: res.status, out: `${res.stdout || ""}${res.stderr || ""}` };
}

const gate = () => fleet(["gate", "--verbose"]);

// State 1 — dispatch -> report -> slot -> ack, the exact shape that used to
// leave SLEEP-OK unpublished (slot 06:46:16, ack 06:47:06).
writeRegistryFile([workerA]);
writeReport("w1", TASK_A, at(-240));
writeSlots([formatSlotLine(at(-200), "SLOT_FREE", "w1", "REPORT: DONE", TASK_A)]);
const ackedA = fleet(["ack", "w1"]);
eq(ackedA.status, 0, "fleet ack exits 0 against the fixture");
const afterAckA = readRegistryFile().workers[0];
eq(afterAckA.ackedTaskId, TASK_A, "fleet ack records ackedTaskId");
eq(afterAckA.ackedTaskIds?.[0], TASK_A, "fleet ack records the ackedTaskIds history");

let run = gate();
eq(run.status, 0, "gate 1 exits 0 with every report acked");
check("gate 1 prints clear", run.out.includes("fleet gate: clear"), run.out.trim().split(/\r?\n/).pop());
check("gate 1 writes .fleet/q1/SLEEP-OK", fs.existsSync(sleepOk), sleepOk);
if (fs.existsSync(sleepOk)) {
  const marker = JSON.parse(fs.readFileSync(sleepOk, "utf8"));
  eq(marker.role, "director", "SLEEP-OK keeps role=director");
  eq(marker.sessionId, DISPATCHER, "SLEEP-OK keeps the dispatcher session id");
}

// State 2 — the same acked slot appears again: audit rows do not re-open it.
appendSlot(formatSlotLine(at(-190), "SLOT_FREE", "w1", "REPORT: DONE", TASK_A));
run = gate();
check("gate 2: a repeated slot for the acked task keeps SLEEP-OK", fs.existsSync(sleepOk),
  run.out.trim().split(/\r?\n/).pop());

// State 3 — a new dispatch produced a FINISHED report nobody acked. Blockers
// and needWatch are both empty here, so only the unhandled slot can remove
// SLEEP-OK: this is the state `fleet gate` mis-diagnosed as `clear`.
writeRegistryFile([{ ...afterAckA, lastSentAt: at(-120), taskId: TASK_B }]);
writeReport("w1", TASK_B, at(-60));
appendSlot(formatSlotLine(at(-30), "SLOT_FREE", "w1", "REPORT: DONE", TASK_B));
run = gate();
eq(run.status, 0, "gate 3 still exits 0 (a slot is not a blocker)");
check("gate 3 has no blocker line of its own", !run.out.includes("need you before this turn can end"),
  run.out.trim().split(/\r?\n/).filter(Boolean).pop());
check("gate 3 removes SLEEP-OK for the unacked slot", !fs.existsSync(sleepOk), sleepOk);

// State 4 — ack that report: the new slot is closed by its task id.
const ackRunB = fleet(["ack", "w1"]);
eq(ackRunB.status, 0, "fleet ack on the second task exits 0");
eq(readRegistryFile().workers[0].ackedTaskId, TASK_B, "ackedTaskId advances to the new task");
eq(readRegistryFile().workers[0].ackedTaskIds?.includes(TASK_A), true,
  "the previous ack stays in the history");
run = gate();
check("gate 4: acking the new task lets the director sleep again", fs.existsSync(sleepOk),
  run.out.trim().split(/\r?\n/).pop());

// State 5 — a stale watch logs the FIRST task's report after the second
// dispatch (slot.at > lastSentAt). The history, not the clock, has to close it.
appendSlot(formatSlotLine(at(-10), "SLOT_FREE", "w1", "REPORT: DONE", TASK_A));
run = gate();
check("gate 5: a stale slot for an older acked task keeps SLEEP-OK", fs.existsSync(sleepOk),
  run.out.trim().split(/\r?\n/).pop());

// ---------------------------------------------------------------- result

const failed = results.filter((row) => !row.ok).length;
console.log(`\nSELFTEST: ${failed === 0 ? "PASS" : "FAIL"} (${results.length - failed}/${results.length})`);
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
process.exit(failed === 0 ? 0 : 1);