#!/usr/bin/env node
/**
 * transport.mjs — drive top-level pi-web sessions as workers.
 *
 * A worker is a normal pi session with its own cwd (ideally its own git worktree),
 * so it keeps the full toolchain (extensions, skills, hooks, bg_start/bg_wait,
 * nested `subagent`) and has no per-parent subagent cap.
 *
 * Transport: pi-web's local HTTP routes. Node 22+, no dependencies.
 *
 *   POST /api/agent/new  { cwd, type: "ensure_session" }        -> { sessionId }
 *   POST /api/agent/[id] { type: "prompt"|"steer"|"follow_up", message } -> { data: { disposition } }
 *   GET  /api/agent/running                                     -> { runningSessionIds, awaitingInputSessionIds, ... }
 *
 * These routes are pi-web's internal contract, not a public API. `--dry-run`
 * prints the exact request so a shape change is visible before anything runs.
 *
 * State layout (one directory per dispatcher run, so two runs never share a registry):
 *
 *   .fleet/RUN                 optional pointer written by `fleet init <run>`
 *   .fleet/<run>/fleet.json    name -> sessionId (machine-local, gitignored)
 *   .fleet/<run>/<name>/       TASK.md / REPORT.md / QUESTIONS.md / ANSWERS.md
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statfsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const EXIT = { OK: 0, FAIL: 1, TIMEOUT: 2, NOSERVER: 3, USAGE: 64 };
const DEFAULT_URL = process.env.PI_WEB_URL || "http://127.0.0.1:30141";
const RESERVED = new Set(["fleet.json", "RUN", ".gitignore"]);

// ---------------------------------------------------------------- args

const COMMANDS = new Set([
  "init", "run", "new", "send", "steer", "follow-up", "abort", "dispatch",
  "status", "watch", "ready", "gate", "ack", "report", "submit", "wake", "list", "forget", "gc", "help",
  "wait", "resume", "done",
]);

function parseArgv(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--") { positional.push(...rest.slice(i + 1)); break; }
    if (!token.startsWith("--")) { positional.push(token); continue; }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) { flags[key] = true; continue; }
    flags[key] = next;
    i += 1;
  }
  return { command, flags, positional };
}

function intFlag(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function nonNegativeIntFlag(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function listFlag(value) {
  if (typeof value !== "string") return null;
  const names = value.split(",").map((part) => part.trim()).filter(Boolean);
  return names.length ? names : null;
}

function localStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

// ---------------------------------------------------------------- names

/** A run name or a worker name becomes a directory component. Allow CJK, forbid
 *  anything that can escape the run directory or confuse the protocol files. */
function assertName(value, what) {
  const name = String(value ?? "").trim();
  if (!name) fail(`missing ${what}`);
  if (/[\\/:*?"<>|]/.test(name) || name.includes("..") || name.startsWith(".")) {
    fail(`invalid ${what} "${name}": no path separators, "..", or leading dot`);
  }
  if (RESERVED.has(name)) fail(`invalid ${what} "${name}": reserved file name`);
  return name;
}

// ---------------------------------------------------------------- config

function readRunPointer(dotFleet) {
  const path = join(dotFleet, "RUN");
  if (!existsSync(path)) return null;
  try {
    const value = readFileSync(path, "utf8").trim();
    return value ? assertName(value, "run name in .fleet/RUN") : null;
  } catch (error) {
    fail(`cannot read ${path}: ${error.message}`);
  }
}

/** Resolve where this run's state lives. Order matters:
 *    --state-dir  >  --run  >  $FLEET_RUN  >  .fleet/RUN  >  PI_SESSION_ID  >  legacy flat > "default"
 *  The PI_SESSION_ID step is what keeps two dispatcher sessions from sharing one
 *  registry — a stale registration from yesterday's run can no longer look like
 *  a free slot today. */
function resolveStateDir(root, flags) {
  const dotFleet = join(root, ".fleet");
  const explicitDir = typeof flags["state-dir"] === "string" ? flags["state-dir"] : null;
  if (explicitDir) {
    const stateDir = resolve(root, explicitDir);
    return { stateDir, run: basename(stateDir), source: "--state-dir" };
  }
  const runFlag = typeof flags.run === "string" ? flags.run : null;
  const named = runFlag ?? process.env.FLEET_RUN ?? null;
  if (named) {
    const run = assertName(named, "run name");
    return { stateDir: join(dotFleet, run), run, source: runFlag ? "--run" : "FLEET_RUN" };
  }
  const pointed = readRunPointer(dotFleet);
  if (pointed) return { stateDir: join(dotFleet, pointed), run: pointed, source: ".fleet/RUN" };
  const sessionId = String(process.env.PI_SESSION_ID || "").replace(/[^A-Za-z0-9]/g, "");
  if (sessionId) {
    const run = sessionId.slice(0, 8);
    return { stateDir: join(dotFleet, run), run, source: "PI_SESSION_ID" };
  }
  return { stateDir: join(dotFleet, "default"), run: "default", source: "default" };
}

function loadConfig(flags) {
  const root = resolve(flags.root || process.env.FLEET_ROOT || process.cwd());
  const { stateDir, run, source } = resolveStateDir(root, flags);
  return {
    root,
    stateDir,
    run,
    runSource: source,
    registryPath: join(stateDir, "fleet.json"),
    workersDir: stateDir,
    url: String(flags.url || DEFAULT_URL).replace(/\/+$/, ""),
    password: flags.password || process.env.PI_WEB_PASSWORD || "",
    dryRun: Boolean(flags["dry-run"]),
  };
}

function readRegistry(config) {
  if (!existsSync(config.registryPath)) return { workers: [] };
  try {
    const parsed = JSON.parse(readFileSync(config.registryPath, "utf8"));
    // Keep dispatcher/other top-level fields: the wake target lives there, and
    // dropping it on read used to make the field write-only.
    return { ...parsed, workers: Array.isArray(parsed.workers) ? parsed.workers : [] };
  } catch (error) {
    fail(`registry at ${config.registryPath} is unreadable: ${error.message}`);
  }
}

function writeRegistry(config, registry) {
  mkdirSync(config.stateDir, { recursive: true });
  // tmp + rename: a reader (a hook, another session) must never see half a
  // registry, and the handoff path rewrites this file while turns are running.
  const tmp = `${config.registryPath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
  renameSync(tmp, config.registryPath);
  ensureGitignore(config);
}

/** Remember which session owns this run. The Stop hook uses it to decide whether
 *  THIS session is the dispatcher — a worker's worktree carries a stale `.fleet/`
 *  snapshot, and a worker must never be gated by its own run's mail.
 *
 *  A new dispatcher session inherits the old one's past addresses instead of
 *  overwriting them: a bg job started by the previous session is still running,
 *  and `status --json` has to be able to call it an orphan. */
function stampDispatcher(registry) {
  const sessionId = String(process.env.PI_SESSION_ID || "");
  if (!sessionId) return registry;
  const sessionFile = String(process.env.PI_SESSION_FILE || "");
  const previous = registry.dispatcher ?? {};
  const at = new Date().toISOString();
  const previousSessions = String(previous.sessionId || "") && String(previous.sessionId) !== sessionId
    ? rememberPreviousSession(previous, previous, { at, nextSessionId: sessionId })
    : previousSessionsOf(previous);
  return {
    ...registry,
    dispatcher: {
      ...previous,
      id: previous.id || "director",
      sessionId,
      sessionFile,
      at,
      previousSessions,
    },
  };
}

function readSleepMarker(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** SLEEP-DONE is written by the sleeping session after it re-pointed itself.
 *  While the registry still carries the old id, any send/wake to it would land
 *  in a session that is about to be replaced — refuse instead of losing work. */
function assertWorkerNotSlept(config, name, sessionId) {
  const done = readSleepMarker(join(config.workersDir, name, "SLEEP-DONE"));
  if (done?.oldSessionId && done.oldSessionId === sessionId) {
    fail(`${name} slept (session ${done.oldSessionId} -> ${done.newSessionId || "?"}); re-register the new session before sending.`);
  }
}

function assertDispatcherNotSlept(config, dispatcher) {
  const done = readSleepMarker(join(config.stateDir, "SLEEP-DONE"));
  if (done?.oldSessionId && done.oldSessionId === dispatcher) {
    fail(`dispatcher slept (session ${done.oldSessionId} -> ${done.newSessionId || "?"}); re-register it before waking.`);
  }
}

/** A fresh session must not inherit the previous session's sleep gate. */
function clearSleepMarkers(config, name) {
  for (const file of [join(config.workersDir, name, "SLEEP-OK"), join(config.workersDir, name, "SLEEP-DONE")]) {
    try { unlinkSync(file); } catch { /* absent */ }
  }
}

function writeSleepMarker(file, marker) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

/** Worker-side gate: written only after `submit --no-wake`, never by a plain
 *  submit. The extension sees it on the worker's next settled turn. */
function writeWorkerSleepOk(config, name, sessionId, report, text) {
  const file = join(config.workersDir, name, "SLEEP-OK");
  writeSleepMarker(file, {
    version: 1,
    role: "worker",
    name,
    sessionId,
    report: report.replace(/\\/g, "/"),
    reportSha256: createHash("sha256").update(text, "utf8").digest("hex"),
    submittedAt: new Date().toISOString(),
  });
  return file;
}

/** Director-side gate: `fleet gate` writes it (all workers idle) and removes it
 *  as soon as one worker is in flight or a report is waiting. */
function writeDirectorSleepOk(config, sessionId) {
  const file = join(config.stateDir, "SLEEP-OK");
  writeSleepMarker(file, {
    version: 1,
    role: "director",
    name: "director",
    sessionId,
    report: "",
    reportSha256: "",
    submittedAt: new Date().toISOString(),
  });
  return file;
}

function removeWorkerSleepOk(config, name) {
  try { unlinkSync(join(config.workersDir, name, "SLEEP-OK")); } catch { /* absent */ }
}

function isDispatcherSession(registry) {
  const sessionId = String(process.env.PI_SESSION_ID || "");
  return Boolean(sessionId) && registry.dispatcher?.sessionId === sessionId;
}

/** Keep the machine-local bits out of git, leave the audit trail (TASK/REPORT) in.
 *  A project that wants `.fleet` fully local can put `*` in the top-level file. */
function ensureGitignore(config) {
  const top = join(config.root, ".fleet", ".gitignore");
  if (!existsSync(top)) {
    mkdirSync(dirname(top), { recursive: true });
    writeFileSync(top, "RUN\n*/fleet.json\nSLEEP-OK\nSLEEP-DONE\n", "utf8");
  } else {
    // Existing runs predate the sleep markers; append only what is missing.
    const text = readFileSync(top, "utf8");
    const lines = new Set(text.split(/\r?\n/));
    const missing = ["SLEEP-OK", "SLEEP-DONE"].filter((name) => !lines.has(name));
    if (missing.length) appendFileSync(top, `${missing.join("\n")}\n`, "utf8");
  }
  const local = join(config.stateDir, ".gitignore");
  if (!existsSync(local)) writeFileSync(local, "fleet.json\n", "utf8");
}

// ---------------------------------------------------------------- identity

/** A worker's address is its `id`; `name` is what the directory and the CLI have
 *  always used. Registries written before ids existed must keep working, so the
 *  fallback is the whole compatibility story: id || name. */
export function workerId(entry) {
  return String(entry?.id || entry?.name || "");
}

export function dispatcherIdOf(dispatcher) {
  return String(dispatcher?.id || "director");
}

export const PREVIOUS_SESSIONS_MAX = 5;

/** Past addresses, newest first, deduped, capped. An entry without a sessionId
 *  is a half-written record, not an address. */
export function previousSessionsOf(entry) {
  const list = Array.isArray(entry?.previousSessions) ? entry.previousSessions : [];
  const out = [];
  for (const item of list) {
    const sessionId = String(item?.sessionId || "").trim();
    if (!sessionId || out.some((known) => known.sessionId === sessionId)) continue;
    out.push({
      sessionId,
      sessionFile: String(item?.sessionFile || ""),
      adoptedAt: String(item?.adoptedAt || ""),
    });
    if (out.length >= PREVIOUS_SESSIONS_MAX) break;
  }
  return out;
}

/** Push one past session address onto `entry`. Used by `fleet new --force`, the
 *  dispatcher stamp and fleet-adopt, so all three agree on order and cap. The
 *  session the entry is about to point at (`nextSessionId`) never stays in the
 *  list, and a repeated adopt cannot grow it. */
export function rememberPreviousSession(entry, past = {}, { at = new Date().toISOString(), nextSessionId = "" } = {}) {
  const sessionId = String(past?.sessionId || "").trim();
  const kept = previousSessionsOf(entry)
    .filter((known) => known.sessionId !== sessionId && known.sessionId !== nextSessionId);
  if (!sessionId) return kept;
  return [{
    sessionId,
    sessionFile: String(past.sessionFile || ""),
    adoptedAt: at,
  }, ...kept].slice(0, PREVIOUS_SESSIONS_MAX);
}

/** The one lookup every worker command uses: id first, then name. Returns null
 *  so the caller can decide the message; `findWorker` is the failing wrapper. */
export function resolveWorker(registry, key) {
  const wanted = String(key ?? "").trim();
  if (!wanted) return null;
  const workers = Array.isArray(registry?.workers) ? registry.workers : [];
  const byId = workers.find((entry) => entry.id !== undefined && entry.id !== null && String(entry.id) === wanted);
  if (byId) return byId;
  return workers.find((entry) => String(entry.name || "") === wanted) || null;
}

function findWorker(registry, key) {
  const worker = resolveWorker(registry, key);
  if (!worker) {
    fail(`unknown worker "${key}". Registered: ${registry.workers.map((w) => w.name).join(", ") || "(none)"}`);
  }
  return worker;
}

// ---------------------------------------------------------------- http

function authHeaders(config) {
  if (!config.password) return {};
  const token = Buffer.from(`pi:${config.password}`, "utf8").toString("base64");
  return { authorization: `Basic ${token}` };
}

/** API failures have to be catchable: `submit` writes the report before it wakes
 *  anyone, and a dead pi-web must not turn that write into a crash. `api` keeps
 *  the old fail-fast contract for every other command; `apiRequest` throws. */
class ApiError extends Error {
  constructor(message, code = EXIT.FAIL) {
    super(message);
    this.code = code;
  }
}

async function apiRequest(config, method, path, body) {
  const url = `${config.url}${path}`;
  if (config.dryRun) {
    console.log(`[dry-run] ${method} ${url}`);
    if (body !== undefined) console.log(`[dry-run] body: ${JSON.stringify(body)}`);
    return { dryRun: true };
  }
  let response;
  try {
    const request = {
      method,
      headers: { "content-type": "application/json", ...authHeaders(config) },
      signal: AbortSignal.timeout(60_000),
    };
    if (body !== undefined) request.body = JSON.stringify(body);
    response = await fetch(url, request);
  } catch (error) {
    throw new ApiError(
      `cannot reach pi-web at ${config.url} (${error.message}).\n` +
      '  Is the server running? Try "pi-web status"; start it with pi-web or npx @agegr/pi-web@latest.',
      EXIT.NOSERVER,
    );
  }
  const text = await response.text();
  let payload;
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { raw: text }; }
  if (response.status === 401) {
    throw new ApiError(`401 from ${url}. Set PI_WEB_PASSWORD (or --password) to the server's password.`, EXIT.NOSERVER);
  }
  if (!response.ok) {
    throw new ApiError(`${method} ${url} -> ${response.status}: ${payload.error || text.slice(0, 300)}`);
  }
  return payload;
}

async function api(config, method, path, body) {
  try {
    return await apiRequest(config, method, path, body);
  } catch (error) {
    fail(error.message, error.code ?? EXIT.FAIL);
  }
}

async function runningSet(config) {
  const payload = await api(config, "GET", "/api/agent/running");
  if (payload.dryRun) return { running: new Set(), awaiting: new Set() };
  return {
    running: new Set(payload.runningSessionIds || []),
    awaiting: new Set(payload.awaitingInputSessionIds || []),
  };
}

// ---------------------------------------------------------------- helpers

function fail(message, code = EXIT.FAIL) {
  console.error(`fleet: ${message}`);
  process.exit(code);
}

function readMessage(flags) {
  if (typeof flags.file === "string") {
    if (!existsSync(flags.file)) fail(`--file ${flags.file} does not exist`);
    return readFileSync(flags.file, "utf8");
  }
  if (typeof flags.message === "string") return flags.message;
  if (typeof flags.text === "string") return flags.text;
  fail("give the text with --file <path> or --message <text>");
}

/** pi-web answers a prompt with { success: true, data: null } — no disposition.
 *  Ask the session itself instead: get_state carries isPromptRunning, the pending
 *  count and both queues (steering, followUp). Never infer queueing from the POST.
 *
 *  `pendingMessageCount` already counts steering + followUp (pi's AgentSession
 *  getter), so adding the queue lengths again would double it. */
async function stateOf(config, sessionId) {
  const payload = await api(config, "POST", `/api/agent/${sessionId}`, { type: "get_state" });
  if (payload.dryRun) return null;
  const state = payload.data || {};
  return {
    running: Boolean(state.isPromptRunning),
    streaming: Boolean(state.isStreaming),
    pending: Number(state.pendingMessageCount || 0),
    messages: Number(state.messageCount || 0),
    contextPercent: Number(state.contextUsage?.percent ?? Number.NaN),
  };
}

function stateLabel(state) {
  if (!state) return "accepted";
  const context = Number.isFinite(state.contextPercent) ? ` ctx=${state.contextPercent}%` : "";
  return `running=${state.running} pending=${state.pending} messages=${state.messages}${context}`;
}

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    fail(`git ${args.join(" ")} failed in ${cwd}:\n${(result.stderr || "").trim() || result.error?.message}`);
  }
  return (result.stdout || "").trim();
}

/** Same as git(), but a non-zero exit is an answer instead of a crash
 *  (`merge-base --is-ancestor` uses 1 for "no", `rev-parse` uses 128 for "not a worktree"). */
function gitSafe(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: result.status === 0, out: result.stdout || "", err: result.stderr || "" };
}

const GB = 1024 ** 3;

/** Free bytes on the volume holding `p`. statfsSync needs an existing path, so
 *  walk up to the nearest ancestor. null when the platform cannot answer. */
function freeBytes(p) {
  let cur = p;
  while (!existsSync(cur) && dirname(cur) !== cur) cur = dirname(cur);
  try {
    const s = statfsSync(cur);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/** Directory size, or null where `du` is unavailable. Only gc/status --disk call it:
 *  it walks the whole tree, which is why `status` does not pay for it by default. */
function dirBytes(p) {
  const result = spawnSync("du", ["-sk", p], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const kb = Number((result.stdout || "").trim().split(/\s+/)[0]);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

function humanBytes(n) {
  if (!Number.isFinite(n)) return "?";
  if (n >= GB) return `${(n / GB).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} MB`;
  return `${(n / 1024).toFixed(0)} KB`;
}

// ---------------------------------------------------------------- work in flight

/** pi-longrun writes one JSON per background job here. `status: "running"` plus
 *  `sessionFile` is the only on-disk proof that a worker still has work in flight.
 *
 *  Why this matters: `bg_start` + `bg_wait` makes the worker END ITS TURN, so
 *  pi-web reports `idle` while a multi-minute suite is still running. Measured
 *  2026-12-05 in a Godot repo: worker idle at 15:54:42 with a 1814-case unit run
 *  in flight until 15:59:45; the dispatcher read `idle` + a fresh REPORT as
 *  "finished", ran `git add -A && git commit` inside that worker's worktree at
 *  15:56:12 and merged. The worker kept working for another 25 minutes; its last
 *  commit never reached main. A running job record would have blocked it. */
const LONGRUN_JOBS = join(homedir(), ".pi", "agent", "longrun", "jobs");

function longrunJobs(dir = process.env.PI_LONGRUN_JOBS || LONGRUN_JOBS) {
  if (!existsSync(dir)) return [];
  const jobs = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    try {
      const job = JSON.parse(readFileSync(join(dir, entry), "utf8"));
      if (job && job.status === "running") jobs.push(job);
    } catch {
      // A half-written or truncated job file is not a running job.
    }
  }
  return jobs;
}

/** Every session id a worker answers to: the current one, then the addresses it
 *  held before a sleep. Empty values are dropped; the current id stays first. */
export function sessionIdsOf(entry) {
  const ids = [];
  const push = (value) => {
    const id = String(value || "").trim();
    if (id && !ids.includes(id)) ids.push(id);
  };
  push(entry?.sessionId);
  for (const past of previousSessionsOf(entry)) push(past.sessionId);
  return ids;
}

function jobId(job) {
  return String(job?.id || job?.name || "?");
}

/** Running jobs that belong to a session this entry no longer runs on. A job
 *  whose sessionFile names the CURRENT session is never an orphan, even if an
 *  old id happens to be a substring of it. */
export function orphanJobsOf(entry, jobs) {
  const current = String(entry?.sessionId || "").trim();
  const past = sessionIdsOf(entry).filter((id) => id !== current);
  if (past.length === 0) return [];
  const out = [];
  for (const job of jobs) {
    const file = String(job?.sessionFile || "");
    if (!file) continue;
    if (current && file.includes(current)) continue;
    const sessionId = past.find((id) => file.includes(id));
    if (sessionId) out.push({ sessionId, job });
  }
  return out;
}

/** §4 of the interface: workers first, then the director's past addresses. */
export function collectOrphans(registry, jobs) {
  const orphans = [];
  if (registry.dispatcher) {
    for (const { sessionId, job } of orphanJobsOf(registry.dispatcher, jobs)) {
      orphans.push({ role: "director", name: "director", sessionId, jobId: jobId(job) });
    }
  }
  for (const worker of registry.workers) {
    for (const { sessionId, job } of orphanJobsOf(worker, jobs)) {
      orphans.push({ role: "worker", name: worker.name, sessionId, jobId: jobId(job) });
    }
  }
  return orphans;
}

/** Which running jobs belong to this worker. The session file is authoritative
 *  (pi-longrun records the owner). The worktree path is the fallback for records
 *  written before that field existed — but only when the record has no session,
 *  otherwise the dispatcher's own jobs in a shared root would be attributed.
 *  A worker adopted to a new session keeps owning the jobs its old session
 *  started: they are still running in the same worktree. */
export function runningJobsFor(worker, jobs) {
  const sessionIds = sessionIdsOf(worker);
  const cwd = worker.cwd ? resolve(worker.cwd).toLowerCase() : "";
  return jobs.filter((job) => {
    const file = String(job.sessionFile || "");
    if (file) return sessionIds.some((id) => file.includes(id));
    return Boolean(cwd) && job.cwd && resolve(job.cwd).toLowerCase() === cwd;
  });
}

/** Uncommitted work in the worker's own tree, minus stat phantoms.
 *  This machine runs `core.autocrlf=true` + `core.fscache=true`, so a linked
 *  worktree can report ` M path` for content that is byte-identical (measured:
 *  10 such files in one tree). A modified entry with an empty `diff --numstat`
 *  is that phantom; untracked/added/deleted paths always count. */
function worktreeChanges(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  const porcelain = gitSafe(["-c", "core.quotepath=false", "status", "--porcelain"], cwd);
  if (!porcelain.ok) return null;
  const rows = porcelain.out.split(/\r?\n/).filter((line) => line.trim());
  if (rows.length === 0) return { changed: [], phantom: 0 };
  const real = new Set();
  for (const args of [["diff", "--numstat"], ["diff", "--cached", "--numstat"]]) {
    const stat = gitSafe(["-c", "core.quotepath=false", ...args], cwd);
    for (const line of stat.out.split(/\r?\n/)) {
      const path = line.split("\t")[2];
      if (path) real.add(path.trim());
    }
  }
  const changed = [];
  let phantom = 0;
  for (const row of rows) {
    const code = row.slice(0, 2);
    const path = row.slice(3).trim().replace(/^"|"$/g, "");
    const modifiedOnly = code === " M" || code === "M " || code === "MM";
    if (modifiedOnly && !real.has(path)) { phantom += 1; continue; }
    changed.push(path);
  }
  return { changed, phantom };
}

// ---------------------------------------------------------------- slot ledger

/** Every terminal watch event is appended here, because a wake can be lost.
 *  `bg_start` without a matching `bg_wait` exits silently: the watch prints its
 *  slot into a log nobody is reading, and the dispatcher's turn is already over.
 *  Measured 2026-12-05: watch started 19:58:54, printed `SLOT_FREE ... BLOCKED`
 *  at 20:28:47 with nobody listening; both sides then waited 44 minutes.
 *  The ledger does not fix a lost wake — it makes the loss visible on the next
 *  `status`, which is all a sleeping process can offer. */
function slotLogPath(config) {
  return join(config.stateDir, "slots.log");
}

/** One ledger row. Columns 1–4 predate task ids ("2026-12-13T06:43:36.115Z\tSLOT_FREE\tw2\tREPORT: DONE");
 *  column 5 names the task the slot is about and is absent on those older lines.
 *  Both shapes must stay readable — the ledger is append-only, so a shape change
 *  without a parser that accepts both would silently drop history. */
export function formatSlotLine(at, event, worker, detail, taskId = null) {
  const clean = (value) => String(value ?? "").replace(/[\t\r\n]+/g, " ");
  const base = `${clean(at)}\t${clean(event)}\t${clean(worker)}\t${clean(detail)}`;
  return taskId ? `${base}\t${clean(taskId)}` : base;
}

export function parseSlotLine(line) {
  const [at, event, worker, detail = "", taskId = ""] = String(line).split("\t");
  return { at, event, worker, detail, taskId: taskId || null };
}

/** `taskId` is the dispatch this slot is about (the report's FOR: when there is
 *  one). It is what lets `ack` close a slot it never saw — see unhandledSlots. */
export function logSlot(config, event, worker, detail, taskId = null) {
  if (config.dryRun) return;
  try {
    mkdirSync(config.stateDir, { recursive: true });
    appendFileSync(slotLogPath(config), `${formatSlotLine(new Date().toISOString(), event, worker, detail, taskId)}\n`, "utf8");
  } catch {
    // A ledger that cannot be written must not stop the slot from being reported.
  }
}

export function recentSlots(config, limit = 20) {
  const path = slotLogPath(config);
  if (!existsSync(path)) return [];
  try {
    return readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).slice(-limit)
      .map((line) => parseSlotLine(line));
  } catch {
    return [];
  }
}

/** A watch is "armed" when a pi-longrun job owned by THIS session is still
 *  running `fleet.mjs watch`. Without one the turn can end and the next slot
 *  fires into the void. `PI_SESSION_ID` is set in the tool shell, so the check
 *  needs no extra argument. */
function armedWatch(jobs) {
  const sessionId = String(process.env.PI_SESSION_ID || "");
  if (!sessionId) return null;
  return jobs.find((job) => /fleet\.mjs\s+watch/.test(String(job.command || ""))
    && String(job.sessionFile || "").includes(sessionId)) || null;
}

/** Task ids this worker has already acked. `ackedTaskId` is the newest one and
 *  `ackedTaskIds` keeps a short history behind it: a slot line can name an older
 *  task (a watch that started before the next dispatch logs the previous
 *  report's FOR:), and a single scalar would lose that closure the moment a
 *  second task is acked. Both fields are optional — a registry written before
 *  they existed yields an empty set and falls back to `lastSentAt`. */
export function ackedTasks(worker) {
  const history = Array.isArray(worker?.ackedTaskIds) ? worker.ackedTaskIds : [];
  const latest = worker?.ackedTaskId ? [worker.ackedTaskId] : [];
  return new Set([...latest, ...history].filter(Boolean));
}

/** How far back the ack cursor remembers. A dispatcher acks at most one task per
 *  round per worker, and `recentSlots` only looks at the last 40 events, so ten
 *  is more than one window of history. */
export const ACKED_TASK_IDS_MAX = 10;

export function withAck(worker, at = new Date().toISOString()) {
  const taskId = String(worker?.taskId || "");
  if (!taskId) return { ...worker, ackedAt: at };
  const history = [...ackedTasks(worker)].filter((id) => id !== taskId);
  return {
    ...worker,
    ackedAt: at,
    ackedTaskId: taskId,
    ackedTaskIds: [taskId, ...history].slice(0, ACKED_TASK_IDS_MAX),
  };
}

/** Slot events that arrived after the last dispatch to that worker and that no
 *  ack has consumed: the wake fired and nothing acted on it.
 *
 *  A timestamp alone cannot decide this. `ack` is "I read that report", but
 *  until 2026-12-13 it only stamped `ackedAt`, so a slot produced before the ack
 *  stayed "newer than the last dispatch" forever and `fleet gate` could never
 *  publish SLEEP-OK — measured on run sleep-identity: slots 06:50:36 (w2) and
 *  06:54:13 (w1) were both acked (06:49:56 / 06:54:40) and still counted, so the
 *  director could not sleep while every worker was quiet.
 *
 *  The closure is the task id, not the clock: the slot names the dispatch it is
 *  about, the ack names the dispatch it closed, and a match means "handled" —
 *  whichever side of the ack the slot was appended on. Both orders are real:
 *  w1 slot 06:46:16 -> ack 06:47:06, and w2 submit 06:40:28 -> ack 06:42:01 ->
 *  slot 06:43:36. The ack keeps a short history (see ackedTasks) because a stale
 *  watch can log the previous task's report after the next dispatch. Lines
 *  without a task id (every line written before this) fall back to the old
 *  `lastSentAt` comparison, so an existing ledger keeps working. */
export function unhandledSlots(registry, slots) {
  return slots.filter((slot) => {
    const worker = (registry.workers || []).find((entry) => entry.name === slot.worker);
    if (!worker) return false;
    if (slot.taskId && ackedTasks(worker).has(slot.taskId)) return false;
    const sentAt = Date.parse(worker.lastSentAt || "");
    return !Number.isFinite(sentAt) || Date.parse(slot.at) > sentAt;
  });
}

// ---------------------------------------------------------------- run state

/** One file per run says whether the run is working, waiting on a human, or
 *  finished. Before this, the only end-of-run signal was the dispatcher's last
 *  chat message: `status` showed worker rows and slots, and `gate`'s clear only
 *  meant "quiet right now", so a finished run and a between-turns run looked
 *  identical to a watchdog or to the sleep handoff. Written by `fleet
 *  wait|resume|done` ONLY — a worker's QUESTIONS.md prose never flips it. */
function runStatePath(config) {
  return join(config.stateDir, "RUN-STATE.json");
}

const RUN_STATES = ["active", "waiting-user", "done"];

/** null = no file (an old run: treated as active, displayed as `none`).
 *  A malformed file is a value, not a crash: dispatch and merge must keep
 *  working when a hand-edited state file is broken, so the caller gets
 *  `{ state: "unreadable", error }` and renders it as a warning. */
export function readRunState(config) {
  const path = runStatePath(config);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const state = String(parsed?.state || "");
    if (!RUN_STATES.includes(state)) {
      return { state: "unreadable", at: null, error: `state ${JSON.stringify(parsed?.state)} is not ${RUN_STATES.join("|")}` };
    }
    return { ...parsed, state };
  } catch (error) {
    return { state: "unreadable", at: null, error: error.message };
  }
}

/** Same tmp + rename as the registry: a hook or a watchdog reads this file while
 *  a turn is running, and must never see half a record. */
export function writeRunState(config, record) {
  const path = runStatePath(config);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  return path;
}

function repoMaster(config) {
  const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: config.root, encoding: "utf8" });
  return result.status === 0 ? (result.stdout || "").trim() : "";
}

/** `Q2: ...` -> ["Q2"]. Deduped, upper-cased: the id is what a watchdog greps. */
export function questionsIn(text) {
  const found = String(text).match(/\bQ\d+\b/gi) || [];
  return [...new Set(found.map((id) => id.toUpperCase()))];
}

export function ageLabel(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`.replace(" 0m", "");
  return `${Math.floor(hours / 24)}d ${hours % 24}h`.replace(" 0h", "");
}

function clockLabel(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const d = new Date(date);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The one line `fleet status` prints under `run=`. Four shapes: missing file
 *  (`none`), explicit active, waiting-user (with its reason), done (with the
 *  master it was declared on), and unreadable (broken JSON is visible, not
 *  silently treated as active). */
function runStateLine(state, lastTurnAt) {
  if (!state) {
    const tail = lastTurnAt ? `; last dispatcher turn ${ageLabel(Date.now() - Date.parse(lastTurnAt))} ago` : "";
    return `fleet: run-state: (none — active or idle${tail})`;
  }
  if (state.state === "unreadable") return "fleet: run-state: (unreadable)";
  const since = state.at && Number.isFinite(Date.parse(state.at))
    ? ageLabel(Date.now() - Date.parse(state.at)) : "";
  const master = state.master ? ` (master ${state.master})` : "";
  if (state.state === "waiting-user") {
    return `fleet: run-state: WAITING-USER${since ? ` since ${since}` : ""} — ${state.on || "(no --on recorded)"}`;
  }
  if (state.state === "done") return `fleet: run-state: DONE at ${state.at ? clockLabel(state.at) : "?"}${master}`;
  return `fleet: run-state: ACTIVE${since ? ` since ${since}` : ""}${master}`;
}

function runStateRecord(config, stateName, { on = "", questions = [], note = "", forced = false, dispatcher } = {}) {
  const record = {
    version: 1,
    state: stateName,
    at: new Date().toISOString(),
    dispatcher: String(dispatcher ?? process.env.PI_SESSION_ID ?? ""),
    master: repoMaster(config),
  };
  if (stateName === "waiting-user") record.on = on;
  record.questions = questions;
  if (note) record.note = note;
  record.forced = Boolean(forced);
  return record;
}

/** The two things that make `wait`/`done` a lie: a report nobody read, and a
 *  background job the worker still owns. Read from disk only, same predicates
 *  as `gate`. Slots are NOT here on purpose — a slot is history, not work. */
function openWork(config, registry, jobs = longrunJobs()) {
  const reasons = [];
  for (const worker of registry.workers) {
    const report = reportInfo(config, worker.name);
    const acked = Date.parse(worker.ackedAt || "");
    const sent = Date.parse(worker.lastSentAt || "");
    const floor = Math.max(Number.isFinite(acked) ? acked : 0, Number.isFinite(sent) ? sent : 0);
    if (report.mtimeMs > floor) {
      reasons.push(`${worker.name}: REPORT.md is newer than the last ack/dispatch${report.status ? ` (STATUS: ${report.status})` : ""} — read it, then \`fleet ack ${worker.name}\``);
    }
    const live = runningJobsFor(worker, jobs);
    if (live.length) reasons.push(`${worker.name}: background job ${live.map(jobId).join(", ")} still running`);
  }
  return reasons;
}

/** Soft signs that `wait`/`done` prints but does not refuse on: a slot that
 *  nobody acted on is audit trail, and old-format lines are pre-task-id history.
 *  Blocking on them would make every inherited run impossible to close. */
function slotNotices(config, registry) {
  const slots = recentSlots(config, 40);
  const notices = [];
  const unhandled = unhandledSlots(registry, slots);
  if (unhandled.length) notices.push(`${unhandled.length} slot event(s) nobody acted on — history, not work`);
  const legacy = slots.filter((slot) => !slot.taskId).length;
  if (legacy) notices.push(`${legacy} legacy slot line(s) without a task id (pre-2026-12-13 format)`);
  return notices;
}

function printNotices(notices) {
  for (const notice of notices) console.log(`fleet: note — ${notice}`);
}

/** `wait`/`resume`/`done` are the dispatcher's own bookkeeping, so a worker
 *  session must not write them by accident. `--force` exists for the human / the
 *  experimenter: it is the only writer that is not the registered session. */
function requireDispatcher(config, registry, flags, action) {
  const sessionId = String(process.env.PI_SESSION_ID || "");
  const expected = String(registry.dispatcher?.sessionId || "");
  if (sessionId && expected && sessionId === expected) return;
  if (flags.force) {
    console.log(`fleet: ${action} forced outside the registry dispatcher (PI_SESSION_ID=${sessionId || "unset"}, dispatcher=${expected || "none"})`);
    return;
  }
  fail(`${action} writes the run state and belongs to the dispatcher session `
    + `(PI_SESSION_ID=${expected || "<none registered>"}, this shell has ${sessionId || "none"}). `
    + "Pass --force to do it from anywhere (the file records forced: true).");
}

/** `--force` on `wait`/`done` must carry a reason: a forced state change with no
 *  note is indistinguishable from an accident in the audit trail. */
function forcedNote(flags, action) {
  if (!flags.force) return "";
  const note = typeof flags.note === "string" ? flags.note.trim() : "";
  if (!note) fail(`${action} --force needs --note "<why>" — the forced marker is only useful with a reason`);
  return note;
}

/** A failed notification is printed and swallowed: the state file is the
 *  contract, the prompt is a courtesy. Rolling back would turn "nobody was
 *  told" into "the run is still active", which is the worse lie. */
async function notifyRunState(config, run, stateName, on, target) {
  if (!target) return;
  if (typeof target !== "string") fail("--notify needs a session id");
  const message = `[fleet] run ${run} is ${stateName}${on ? `: ${on}` : ""}`;
  try {
    const payload = await apiRequest(config, "POST", `/api/agent/${target}`, { type: "prompt", message });
    if (payload?.success === false) throw new Error(`rejected: ${JSON.stringify(payload).slice(0, 200)}`);
    console.log(`fleet: NOTIFY ${target}${payload?.dryRun ? " (dry-run)" : ""}`);
  } catch (error) {
    console.log(`fleet: NOTIFY FAILED -> ${target}: ${error.message} (state file kept)`);
  }
}

/** `gate` runs on every Stop, so this file is the run's heartbeat: it says the
 *  dispatcher had a turn at <at>, what it was blocked by, and which run state
 *  was in force. A watchdog can watch the mtime instead of the chat. */
function writeTurnHeartbeat(config, { registry, blockers, unhandled, runState }) {
  const dir = join(config.stateDir, "scheduler");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "turn.json");
  const tmp = `${path}.tmp-${process.pid}`;
  const payload = {
    at: new Date().toISOString(),
    run: config.run,
    dispatcher: String(registry.dispatcher?.sessionId || ""),
    blockers,
    unhandled,
    runState,
    master: repoMaster(config),
  };
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

/** New work invalidates "done": a run that receives a dispatch is working again.
 *  Called after the prompt was accepted, never before — a failed send must not
 *  flip a finished run back to active. */
function clearDoneState(config, why) {
  const current = readRunState(config);
  if (!current || current.state !== "done") return false;
  writeRunState(config, runStateRecord(config, "active", {
    dispatcher: current.dispatcher || process.env.PI_SESSION_ID || "",
    note: `done cleared: ${why}`,
  }));
  console.log(`fleet: run ${config.run} -> active (new work invalidates done)`);
  return true;
}

/** One worker's merge gate, read entirely from disk so it works with pi-web down.
 *  Blockers are the four ways a branch is not ready to enter the base: work still
 *  running, work not committed, no commit at all, or a report that does not say
 *  DONE. A report older than HEAD is only a warning — the documented order is
 *  "commit WIP -> gate -> write REPORT -> commit again", so the last commit
 *  legitimately lands after the report. */
function readyRow(config, worker, base, jobs) {
  const checks = [];
  const add = (level, text) => checks.push({ level, text });

  const inFlight = runningJobsFor(worker, jobs);
  // A job the previous session started is still this worker's job (it blocks a
  // merge), but its id in a wake/ready report has to say where it came from —
  // otherwise "job x still running" points at a session nobody can steer.
  const orphans = orphanJobsOf(worker, jobs);
  const orphanSet = new Set(orphans.map((entry) => entry.job));
  const live = inFlight.filter((job) => !orphanSet.has(job));
  if (live.length) add("FAIL", `background job ${live.map(jobId).join(", ")} still running`);
  else if (orphans.length === 0) add("OK", "no running background job");
  for (const { sessionId, job } of orphans) {
    add("FAIL", `orphan: ${jobId(job)} from previous session ${sessionId}`);
  }

  const changes = worktreeChanges(worker.cwd);
  if (changes === null) add("FAIL", `cannot read git status in ${worker.cwd}`);
  else if (changes.changed.length) {
    const sample = changes.changed.slice(0, 4).join(", ");
    const more = changes.changed.length > 4 ? ` … (+${changes.changed.length - 4})` : "";
    add("FAIL", `${changes.changed.length} uncommitted path(s): ${sample}${more}`);
  } else add("OK", `working tree clean${changes.phantom ? ` (${changes.phantom} stat phantom(s) ignored)` : ""}`);

  const branch = gitSafe(["rev-parse", "--abbrev-ref", "HEAD"], worker.cwd).out.trim();
  const count = gitSafe(["rev-list", "--count", `${base}..HEAD`], worker.cwd);
  const commits = Number((count.out || "").trim());
  if (!count.ok) add("FAIL", `base "${base}" is not a valid ref in ${worker.cwd} (pass --base)`);
  else if (!Number.isFinite(commits) || commits === 0) add("FAIL", `no commit on ${branch || "HEAD"} since ${base}`);
  else add("OK", `${commits} commit(s) on ${branch} since ${base}`);

  const report = reportInfo(config, worker.name);
  const status = report.status || "";
  if (!status) add("FAIL", "REPORT.md missing or has no STATUS line");
  else if (/^VERIFYING/i.test(status)) {
    add("FAIL", `STATUS: ${status} — the worker has not finished verifying${report.pending ? ` (PENDING: ${report.pending})` : ""}`);
  }
  else if (/^BLOCKED/i.test(status)) add("FAIL", `STATUS: ${status} — read QUESTIONS.md before merging`);
  else add("OK", `STATUS: ${status}`);

  // The report names the task it answers. That is exact where mtime was a guess.
  if (report.forTask && worker.taskId && report.forTask !== worker.taskId) {
    add("FAIL", `REPORT answers ${report.forTask}, the current dispatch is ${worker.taskId} — this is the previous task's report`);
  } else if (report.forTask) {
    add("OK", `FOR: ${report.forTask}`);
  } else if (worker.taskId) {
    add("WARN", "REPORT.md has no `FOR:` line (written before task ids) — freshness fell back to mtime");
  }

  if (/^VERIFYING/i.test(status) && inFlight.length === 0) {
    add("WARN", `claims VERIFYING but no background job is running${report.pending ? ` (PENDING: ${report.pending})` : ""} — ask before merging`);
  }
  if (/^BLOCKED/i.test(status) && questionsFiled(config, worker.name) === 0) {
    add("FAIL", "STATUS: BLOCKED with an empty QUESTIONS.md — treat as unfinished, not as agreement");
  }

  const headSeconds = Number(gitSafe(["log", "-1", "--format=%ct"], worker.cwd).out.trim());
  if (report.mtimeMs && Number.isFinite(headSeconds) && headSeconds > 0) {
    const headMs = headSeconds * 1000;
    if (report.mtimeMs < headMs) {
      add("WARN", `REPORT.md (${localStamp(new Date(report.mtimeMs))}) is older than HEAD (${localStamp(new Date(headMs))}) — it may describe an earlier tree`);
    }
  }

  return { branch, checks, blockers: checks.filter((check) => check.level === "FAIL").length };
}

async function cmdReady(config, registry, name, flags) {
  const base = typeof flags.base === "string" ? flags.base : "main";
  const workers = name ? [findWorker(registry, name)] : registry.workers;
  if (workers.length === 0) fail("no workers registered");
  const jobs = longrunJobs();
  const rows = workers.map((worker) => ({ worker, ...readyRow(config, worker, base, jobs) }));

  if (flags.json) {
    console.log(JSON.stringify({
      base,
      workers: rows.map((row) => ({
        id: workerId(row.worker),
        name: row.worker.name,
        cwd: row.worker.cwd,
        branch: row.branch,
        ready: row.blockers === 0,
        checks: row.checks,
      })),
    }, null, 2));
    return rows.some((row) => row.blockers) ? EXIT.FAIL : EXIT.OK;
  }

  const width = Math.max(4, ...rows.map((row) => row.worker.name.length));
  const verbose = Boolean(name) || rows.length <= 3;
  console.log(`fleet ready: base=${base}  ${rows.length} worker(s)`);
  for (const row of rows) {
    const verdict = row.blockers === 0 ? "READY" : "NOT READY";
    console.log(`${row.worker.name.padEnd(width)}  ${verdict.padEnd(9)}  ${(row.branch || "-").padEnd(18)}  ${row.worker.cwd}`);
    for (const check of row.checks) {
      if (!verbose && check.level === "OK") continue;
      const tag = { OK: "ok", FAIL: "FAIL", WARN: "warn" }[check.level] || check.level;
      console.log(`   [${tag}] ${check.text}`);
    }
  }
  const blocked = rows.filter((row) => row.blockers);
  if (blocked.length) {
    console.log(`fleet ready: ${blocked.length}/${rows.length} not ready — do not merge, and do not commit in the worker's worktree.`);
    return EXIT.FAIL;
  }
  console.log(`fleet ready: ${rows.length}/${rows.length} ready — safe to merge.`);
  return EXIT.OK;
}

/** Create a worktree for a worker, or reuse one that already sits there. */
function ensureWorktree(config, name, flags) {
  const repoName = basename(config.root);
  const path = resolve(
    flags["worktree-path"] ||
    join(dirname(config.root), `${repoName}-worktrees`, name),
  );
  const draft = flags["worktree-path"] ||
    flags["worktree"] && join(dirname(config.root), `${repoName}-worktrees`, name);
  if (draft) {
    const minFreeGb = Number(flags["min-free-gb"] ?? 5);
    const free = freeBytes(dirname(resolve(draft)));
    if (free !== null && Number.isFinite(minFreeGb) && free < minFreeGb * GB) {
      fail(`only ${humanBytes(free)} free for a new worktree; need ${minFreeGb} GB. ` +
        "Run `fleet gc` first (it lists removable trees; --apply removes them), or pass --min-free-gb 0.");
    }
  }
  const branch = flags.worktree;
  if (existsSync(join(path, ".git"))) {
    console.log(`fleet: reusing worktree ${path}`);
    return { path, branch: git(["rev-parse", "--abbrev-ref", "HEAD"], path) };
  }
  const base = flags.base || "HEAD";
  const existingBranch = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: config.root, encoding: "utf8",
  }).status === 0;
  mkdirSync(dirname(path), { recursive: true });
  if (existingBranch) git(["worktree", "add", path, branch], config.root);
  else git(["worktree", "add", "-b", branch, path, base], config.root);
  console.log(`fleet: worktree ${path} on ${branch} (base ${existingBranch ? branch : base})`);
  return { path, branch };
}

/** Every TASK ends with the one command that turns a written report into a
 *  wake. The dispatcher may forget it; the worker may not have seen the skill.
 *  Appending it here makes the protocol independent of both. */
function receiptFooter(config, name) {
  const report = join(config.workersDir, name, "REPORT.md");
  return [
    "",
    "## 回执（fleet 自动追加）",
    "",
    "写完 REPORT.md 后，最后一条命令运行：",
    "",
    "```bash",
    `node ~/.agents/skills/fleet/scripts/fleet.mjs submit --report "${report}"`,
    "```",
    "",
    "它会把报告登记给调度并直接唤醒调度会话（走 pi-web 的 prompt 路由），不依赖后台任务的完成通知。",
  ].join("\n");
}

/** Build the worker's protocol files. A worker that has no QUESTIONS.md cannot
 *  follow the protocol, and "the dispatcher forgot to create it" is the most
 *  common way a worker writes its report to the wrong place. */
function scaffoldWorker(config, name, taskFile, taskId, { busy = false } = {}) {
  const dir = join(config.workersDir, name);
  mkdirSync(dir, { recursive: true });
  for (const file of ["QUESTIONS.md", "ANSWERS.md"]) {
    const path = join(dir, file);
    if (!existsSync(path)) writeFileSync(path, "", "utf8");
  }
  let staged = null;
  if (typeof taskFile === "string" && existsSync(taskFile)) {
    const original = readFileSync(taskFile, "utf8");
    // Re-dispatching the same file must not stack ids or receipt footers: drop
    // both first, then add one of each. The footer is specific enough to strip.
    const body = original
      .replace(/^TASK-ID:.*\r?\n/m, "")
      .replace(/^\s*\r?\n/, "")
      .replace(/\n## 回执（fleet 自动追加）[\s\S]*$/, "");
    // The last mile is part of the protocol, not a tip: a worker that writes
    // REPORT.md and ends its turn has not woken anybody. Keep it idempotent.
    const withReceipt = /fleet(?:\.mjs)?\s+submit/.test(body)
      ? body
      : `${body.trimEnd()}\n${receiptFooter(config, name)}\n`;
    const stamped = `TASK-ID: ${taskId || newTaskId(name)}\n\n${withReceipt}`;
    // A worker that is still running must keep its own TASK.md: overwriting it
    // changes the task identity mid-flight, and it re-reads that file.
    const target = join(dir, busy ? `TASK.queued-${localStamp()}.md` : "TASK.md");
    // Always write the staged copy: when the source already is TASK.md, this is
    // what stamps the id and adds the receipt footer. The worker's prompt is
    // then this file, so it sees the footer even if it never opens TASK.md.
    if (!busy && existsSync(target) && resolve(taskFile) !== resolve(target)) {
      renameSync(target, join(dir, `TASK.prev-${localStamp()}.md`));
    }
    writeFileSync(target, stamped, "utf8");
    staged = target;
    if (busy) {
      console.log(`fleet: ${name} is mid-task — the new TASK sits in ${basename(target)}; TASK.md was left alone`);
    }
  }
  return { dir, staged };
}

/** What the worker's report says about itself: the STATUS line, the `FOR:` id it
 *  answers, and the `PENDING:` line it is waiting on. A report that names a
 *  different FOR than the current dispatch belongs to the previous task — that is
 *  an exact answer where mtime was only a guess. 56 reports existed before this
 *  line did, so `FOR:` is optional and falls back to mtime. */
function reportInfo(config, name) {
  const path = join(config.workersDir, name, "REPORT.md");
  if (!existsSync(path)) return { path, status: null, mtimeMs: 0, forTask: null, pending: null };
  try {
    const text = readFileSync(path, "utf8");
    return { path, ...reportFacts(text), mtimeMs: statSync(path).mtimeMs };
  } catch {
    return { path, status: null, mtimeMs: 0, forTask: null, pending: null };
  }
}

/** Task id stamped into TASK.md and echoed by the worker as `FOR: <id>`. */
function newTaskId(name) {
  return `${name}@${localStamp()}`;
}

/** A report answers the current dispatch when its FOR: line matches. Without a
 *  FOR: line (every report written before 2026-12-05) fall back to mtime — the
 *  old rule, kept so the change is additive rather than a flag day. */
function isFresh(worker, report) {
  if (report.forTask && worker.taskId) return report.forTask === worker.taskId;
  const sentAt = Date.parse(worker.lastSentAt || "");
  return Number.isFinite(sentAt) && report.mtimeMs > sentAt;
}

/** How many `## Q1` / `## Q2` headings the worker filed. Used to catch the
 *  documented hole: `STATUS: BLOCKED` with an empty QUESTIONS.md means "stopped",
 *  not "waiting for your approval". */
function questionsFiled(config, name) {
  const path = join(config.workersDir, name, "QUESTIONS.md");
  if (!existsSync(path)) return 0;
  try {
    return (readFileSync(path, "utf8").match(/^#{1,3}\s*Q\d+/gm) || []).length;
  } catch {
    return 0;
  }
}

function sessionState(running, awaiting, sessionId) {
  if (!running.has(sessionId)) return "idle";
  return awaiting.has(sessionId) ? "awaiting" : "running";
}

// ---------------------------------------------------------------- commands

function cmdInit(config, name) {
  const run = assertName(name, "run name");
  const stateDir = join(config.root, ".fleet", run);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(config.root, ".fleet", "RUN"), `${run}\n`, "utf8");
  ensureGitignore({ ...config, stateDir });
  // Record who the dispatcher is before any worker exists, so `fleet submit`
  // can wake this session even if the first dispatch is still being typed.
  const runConfig = {
    ...config,
    stateDir,
    workersDir: stateDir,
    registryPath: join(stateDir, "fleet.json"),
    run,
    runSource: "init",
  };
  if (!config.dryRun) writeRegistry(runConfig, stampDispatcher(readRegistry(runConfig)));
  console.log(`fleet: run "${run}" -> ${stateDir}`);
  console.log("fleet: .fleet/RUN 已写入 —— 本仓库后续的 fleet 命令默认都用这个 run。");
  console.log("fleet: 并行开第二个调度会话时用 --run <name> 分开，别共用这个名字。");
}

function cmdRun(config) {
  console.log(`fleet: root=${config.root}`);
  console.log(`fleet: run=${config.run} (from ${config.runSource})`);
  console.log(`fleet: state=${config.stateDir}`);
}

function resolveTarget(config, name, flags) {
  if (typeof flags.worktree !== "string") {
    const cwd = typeof flags.cwd === "string" ? resolve(flags.cwd) : undefined;
    if (!cwd) fail("give --cwd <path> or --worktree <branch>");
    if (!existsSync(cwd)) fail(`cwd does not exist: ${cwd}`);
    return { cwd };
  }
  const made = ensureWorktree(config, name, flags);
  return { cwd: made.path, branch: made.branch };
}

async function cmdNew(config, registry, workerName, flags, { thenPrompt } = {}) {
  if (!workerName) fail("usage: fleet new <name> --cwd <path> [--worktree <branch>] [--base <ref>]");
  const key = assertName(workerName, "worker name");
  const known = resolveWorker(registry, key);
  // An id may be a different string from the name; the name is what the
  // directory, the worktree and every protocol file are keyed by.
  const name = known ? known.name : key;
  if (known && !flags.force) {
    if (thenPrompt) {
      // `dispatch` on an already-registered worker means "send this to it".
      // Silently doing nothing here is how a quickstart ends with zero work in flight.
      console.log(`fleet: ${name} already registered (session ${known.sessionId}) — dispatching to it`);
      const taskId = newTaskId(name);
      let staged = null;
      if (!config.dryRun) {
        const state = await stateOf(config, known.sessionId);
        ({ staged } = scaffoldWorker(config, name, typeof flags.file === "string" ? flags.file : undefined, taskId, {
          busy: Boolean(state && state.running),
        }));
      }
      // Send the staged copy (TASK-ID + receipt footer), not the raw source.
      const noStamp = flags["no-stamp"] ? { "no-stamp": true } : {};
      const sendFlags = staged
        ? { ...thenPrompt, ...noStamp, file: staged, taskId }
        : { ...thenPrompt, ...noStamp, taskId };
      await cmdSend(config, registry, name, sendFlags, "prompt");
      return known;
    }
    console.log(`fleet: ${name} already registered (session ${known.sessionId}) — use --force for a fresh session`);
    console.log("fleet: --force reuses the worktree and starts a new session in it (context reset).");
    return known;
  }
  if (known && flags.force) {
    console.log(`fleet: ${name} had session ${known.sessionId} — replacing the registration, old session untouched`);
  }

  const { cwd, branch } = resolveTarget(config, name, flags);

  const payload = await api(config, "POST", "/api/agent/new", { cwd, type: "ensure_session" });
  const sessionId = payload.sessionId || (config.dryRun ? "<session-id>" : undefined);
  if (!sessionId) fail(`no sessionId in reply: ${JSON.stringify(payload).slice(0, 300)}`);

  const entry = {
    id: known?.id || name,
    name,
    sessionId,
    cwd,
    createdAt: new Date().toISOString(),
  };
  if (branch) entry.branch = branch;
  // --force is a context reset, not a new worker: the old sessions stay
  // addressable, or their background jobs become jobs nobody owns.
  if (known) {
    const previousSessions = rememberPreviousSession(
      known,
      { sessionId: known.sessionId, sessionFile: known.sessionFile },
      { at: entry.createdAt, nextSessionId: sessionId },
    );
    if (previousSessions.length) entry.previousSessions = previousSessions;
  }
  const workers = registry.workers.filter((w) => w.name !== name).concat(entry);
  if (config.dryRun) {
    console.log(`[dry-run] would register ${name} in ${config.registryPath}`);
    console.log(`[dry-run] would create ${join(config.workersDir, name)}`);
    return entry;
  }
  clearSleepMarkers(config, name);
  writeRegistry(config, flags["no-stamp"] ? { ...registry, workers } : stampDispatcher({ ...registry, workers }));
  const taskId = thenPrompt ? newTaskId(name) : null;
  const scaffold = scaffoldWorker(config, name, typeof flags.file === "string" ? flags.file : undefined, taskId);
  console.log(`fleet: ${name} -> session ${sessionId} in ${cwd}`);

  if (thenPrompt) {
    const noStamp = flags["no-stamp"] ? { "no-stamp": true } : {};
    const sendFlags = scaffold.staged
      ? { ...thenPrompt, ...noStamp, file: scaffold.staged, taskId }
      : { ...thenPrompt, ...noStamp, taskId };
    await cmdSend(config, { ...registry, workers }, name, sendFlags, "prompt");
  }
  return entry;
}

/** Resolve the dispatch base commit (default: the repo's current HEAD). */
function dispatchBase(config, explicit) {
  const ref = typeof explicit === "string" ? explicit : "HEAD";
  const result = spawnSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: config.root, encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** Tell the scheduler that this worker now owns a plan task. No-op when the
 *  run has no plan/state (transport-only usage). */
function recordSchedulerDispatch(config, workerName, planTaskId, { base }) {
  const dir = join(config.stateDir, "scheduler");
  const planPath = join(dir, "plan.json");
  const statePath = join(dir, "state.json");
  if (!existsSync(planPath) || !existsSync(statePath)) return;
  let plan;
  let state;
  try {
    plan = JSON.parse(readFileSync(planPath, "utf8"));
    state = JSON.parse(readFileSync(statePath, "utf8"));
  } catch { return; }
  if (!(plan.tasks ?? []).some((t) => t?.id === planTaskId)) {
    console.log(`fleet: --task ${planTaskId} is not in plan.json; scheduler state not updated`);
    return;
  }
  const prev = state.tasks?.[planTaskId];
  if (!prev) {
    console.log(`fleet: state.json has no task ${planTaskId}; scheduler state not updated`);
    return;
  }
  state.tasks[planTaskId] = {
    ...prev,
    state: "dispatched",
    reason_code: "none",
    worker_id: workerName,
    dispatch_base: base ?? prev.dispatch_base ?? null,
    updated_at: new Date().toISOString(),
  };
  if (["approved", "previewed", "draft", "revised"].includes(state.run_state)) state.run_state = "running";
  state.updated_at = new Date().toISOString();
  const tmp = `${statePath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}
`, "utf8");
  renameSync(tmp, statePath);
  console.log(`fleet: scheduler ${planTaskId} -> dispatched (worker=${workerName}, base=${String(base ?? "?").slice(0, 10)})`);
}

async function cmdSend(config, registry, key, flags, type = "prompt") {
  const worker = findWorker(registry, key);
  const name = worker.name;
  assertWorkerNotSlept(config, name, worker.sessionId);
  const message = readMessage(flags);
  // A prompt starts a new task and gets a new id; steer/follow-up keep the one
  // already in flight, because they answer the same task.
  let taskId = null;
  if (type === "prompt") taskId = typeof flags.taskId === "string" ? flags.taskId : newTaskId(name);
  const payload = await api(config, "POST", `/api/agent/${worker.sessionId}`, { type, message });
  if (payload.dryRun) return;
  if (payload.success === false) fail(`${name} rejected the ${type}: ${JSON.stringify(payload).slice(0, 300)}`);
  // New work invalidates "ready to sleep": the gate is per quiet period.
  removeWorkerSleepOk(config, name);
  // ...and it invalidates "done": a run that just received work is working again.
  clearDoneState(config, `${type} -> ${name}`);
  const state = await stateOf(config, worker.sessionId);
  console.log(`fleet: ${name} ${type} -> accepted (${stateLabel(state)})${taskId ? ` task=${taskId}` : ""}`);
  // A switch/auto command can re-point the registry while the prompt is in
  // flight. Re-read before writing so a stale send cannot clobber a newer
  // dispatcher or a worker that was adopted to a new session.
  const latest = readRegistry(config);
  const latestWorker = latest.workers.find((w) => w.name === name);
  const sentSessionId = worker.sessionId;
  const workers = latest.workers.map((w) => {
    if (w.name !== name || w.sessionId !== sentSessionId) return w;
    const updated = { ...w, lastSentAt: new Date().toISOString(), lastState: stateLabel(state) };
    if (taskId) updated.taskId = taskId;
    return updated;
  });
  const dispatcherChanged =
    (registry.dispatcher?.sessionId ?? "") !== (latest.dispatcher?.sessionId ?? "");
  const base = flags["no-stamp"] || dispatcherChanged ? latest : stampDispatcher(latest);
  writeRegistry(config, { ...base, workers });
  if (!latestWorker) {
    console.log(`fleet: ${name} is no longer registered; registry update kept the newer state`);
  }
  if (typeof flags.file === "string") {
    console.log(`fleet: sent ${relative(config.root, resolve(flags.file)) || flags.file}`);
  }
  if (type === "prompt" && typeof flags.task === "string") {
    recordSchedulerDispatch(config, name, flags.task, { base: dispatchBase(config, flags.base) });
  }
}

async function cmdAbort(config, registry, key) {
  const worker = findWorker(registry, key);
  await api(config, "POST", `/api/agent/${worker.sessionId}`, { type: "abort" });
  console.log(`fleet: ${worker.name} abort sent`);
}

/** "I read this report and acted on it." Without it the gate could never tell an
 *  unread report from one that was merged an hour ago, and would block forever. */
function cmdAck(config, registry, key) {
  const worker = findWorker(registry, key);
  // `ackedTaskId`/`ackedTaskIds` are the cursor the slot ledger is closed
  // against; see withAck. Optional on purpose: a registry written before these
  // fields existed has neither, and unhandledSlots falls back to lastSentAt.
  const workers = registry.workers.map((w) => (w.name === worker.name ? withAck(w) : w));
  writeRegistry(config, stampDispatcher({ ...registry, workers }));
  console.log(`fleet: ${worker.name} acked at ${localStamp()} — its current report no longer gates a stop`);
}

// ---------------------------------------------------------------- run state commands

/** "This run is waiting on a human." The hard refusals are the same two as the
 *  stop gate; slots are printed as history because a slot is not work. */
async function cmdWait(config, registry, flags) {
  const on = typeof flags.on === "string" ? flags.on.trim() : "";
  if (!on) fail('fleet wait needs --on "<one sentence: what the run is waiting for>"');
  requireDispatcher(config, registry, flags, "fleet wait");
  const note = forcedNote(flags, "fleet wait");
  if (flags.notify === true) fail("--notify needs a session id");
  const reasons = openWork(config, registry);
  if (reasons.length) {
    if (!flags.force) {
      fail(`cannot mark this run waiting-user while work is open:\n  - ${reasons.join("\n  - ")}\n`
        + '  read/ack the reports (or let the job finish), or rerun with --force --note "<why>"');
    }
    console.log(`fleet: --force overrides ${reasons.length} open item(s):\n  - ${reasons.join("\n  - ")}`);
  }
  printNotices(slotNotices(config, registry));
  const questions = questionsIn(on);
  writeRunState(config, runStateRecord(config, "waiting-user", { on, questions, note, forced: Boolean(flags.force) }));
  console.log(`fleet: run ${config.run} -> waiting-user${questions.length ? ` (${questions.join(", ")})` : ""}`);
  await notifyRunState(config, config.run, "waiting-user", on, flags.notify);
}

function cmdResume(config, registry, flags) {
  requireDispatcher(config, registry, flags, "fleet resume");
  const note = typeof flags.note === "string" ? flags.note.trim() : "";
  const previous = readRunState(config);
  // active carries no `on` and no `questions`: the reason for waiting is over,
  // and a stale reason is worse than none.
  writeRunState(config, runStateRecord(config, "active", { note, forced: Boolean(flags.force) }));
  const was = previous?.state && previous.state !== "unreadable" ? ` (was ${previous.state})` : "";
  console.log(`fleet: run ${config.run} -> active${was}`);
}

/** "This run is finished." Not permanent: the next accepted dispatch/send flips
 *  it back to active (see clearDoneState). */
async function cmdDone(config, registry, flags) {
  requireDispatcher(config, registry, flags, "fleet done");
  const note = forcedNote(flags, "fleet done");
  if (flags.notify === true) fail("--notify needs a session id");
  const reasons = openWork(config, registry);
  if (reasons.length) {
    if (!flags.force) {
      fail(`cannot mark this run done while work is open:\n  - ${reasons.join("\n  - ")}\n`
        + '  read/ack the reports (or let the job finish), or rerun with --force --note "<why>"');
    }
    console.log(`fleet: --force overrides ${reasons.length} open item(s):\n  - ${reasons.join("\n  - ")}`);
  }
  printNotices(slotNotices(config, registry));
  writeRunState(config, runStateRecord(config, "done", { note, forced: Boolean(flags.force) }));
  console.log(`fleet: run ${config.run} -> done${flags.force ? " (forced)" : ""}`);
  await notifyRunState(config, config.run, "done", "", flags.notify);
}

// ---------------------------------------------------------------- receipts (submit / wake)

/** Parse the lines that make a report machine-readable. `reportInfo` and
 *  `submit` share this parser so the merge gate and the wake cannot disagree.
 *  A BOM on a Windows-written file must not hide a first-line `FOR:`. */
function reportFacts(text) {
  const lines = String(text).replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim());
  const forLine = lines.find((line) => /^FOR:\s*\S+/.test(line));
  const statusLine = lines.findLast((line) => /^STATUS:\s*\S+/.test(line));
  const pendingLine = lines.findLast((line) => /^PENDING:\s*\S+/.test(line));
  return {
    forTask: forLine ? forLine.replace(/^FOR:\s*/, "") : null,
    status: statusLine ? statusLine.replace(/^STATUS:\s*/, "") : null,
    pending: pendingLine ? pendingLine.replace(/^PENDING:\s*/, "") : null,
  };
}

function reportDigest(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex").slice(0, 16);
}

function wakeLedgerPath(config) {
  return join(config.stateDir, "wakes.log");
}

/** Last wake attempt for a worker. Only `sent` with the same key suppresses a
 *  retry; a failed attempt must stay retryable. */
function lastWake(config, name) {
  const path = wakeLedgerPath(config);
  if (!existsSync(path)) return null;
  try {
    const lines = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const [at, worker, key, status, dispatcher, result] = lines[i].split("\t");
      if (worker === name) return { at, key, status, dispatcher, result };
    }
  } catch {
    // A ledger that cannot be read must not stop a wake.
  }
  return null;
}

function logWake(config, name, key, status, dispatcher, result) {
  if (config.dryRun) return;
  try {
    appendFileSync(
      wakeLedgerPath(config),
      `${new Date().toISOString()}\t${name}\t${key}\t${String(status ?? "-").replace(/[\t\r\n]+/g, " ")}\t${dispatcher || "-"}\t${result}\n`,
      "utf8",
    );
  } catch {
    // A ledger that cannot be written must not stop a wake.
  }
}

function reportKey(worker, facts, digest) {
  return [worker.taskId || "-", facts.forTask || "-", facts.status || "NO_STATUS", digest].join("|");
}

/** The prompt that lands in the dispatcher's session. It has to be actionable
 *  without this conversation: which report, where the run lives, and what to do
 *  before merging. The last line makes an accidental duplicate turn cheap. */
function wakeMessage(config, worker, facts) {
  const script = "~/.agents/skills/fleet/scripts/fleet.mjs";
  return [
    `[fleet wake] ${worker.name} published REPORT.md — STATUS: ${facts.status || "(missing)"}${facts.forTask ? ` (FOR: ${facts.forTask})` : ""}`,
    "",
    `run: ${config.run}`,
    `state: ${config.stateDir}`,
    `report: ${join(config.workersDir, worker.name, "REPORT.md")}`,
    "",
    "Read it before deciding anything:",
    `  node ${script} report "${worker.name}" --state-dir "${config.stateDir}"`,
    `  node ${script} ready "${worker.name}" --state-dir "${config.stateDir}"`,
    `After reading/merging: node ${script} ack "${worker.name}" --state-dir "${config.stateDir}"`,
    "",
    "If this report was already handled, reply \"already handled\" and stop.",
  ].join("\n");
}

/** Wake the dispatcher by sending its pi-web session a prompt. This is the same
 *  route `fleet send` uses, not the background-completion notification, so the
 *  local mailbox patch is not in the path. A dead pi-web leaves the report on
 *  disk and returns EXIT.FAIL instead of losing both. */
async function wakeDispatcher(config, registry, worker, facts, digest, flags) {
  if (flags["no-wake"]) {
    console.log("fleet: wake skipped (--no-wake)");
    return EXIT.OK;
  }
  const dispatcher = registry.dispatcher?.sessionId;
  if (!dispatcher) {
    console.error(`fleet: WAKE FAILED — no dispatcher recorded in ${join(config.stateDir, "fleet.json")}`);
    console.error("  A report is not a wake by itself. Run `fleet init` / `dispatch` / `ack` from the dispatcher session first.");
    return EXIT.FAIL;
  }
  assertDispatcherNotSlept(config, dispatcher);
  if (String(process.env.PI_SESSION_ID || "") === dispatcher) {
    console.log("fleet: wake skipped — this session is the dispatcher (already awake)");
    logWake(config, worker.name, reportKey(worker, facts, digest), facts.status, dispatcher, "self");
    return EXIT.OK;
  }

  const key = reportKey(worker, facts, digest);
  const previous = lastWake(config, worker.name);
  if (!flags.force && previous && previous.key === key && previous.result === "sent" && previous.dispatcher === dispatcher) {
    console.log(`fleet: wake already sent for this report (${localStamp(new Date(previous.at))}) — pass --force to resend`);
    return EXIT.OK;
  }
  // VERIFYING is "not finished"; waking on it makes the dispatcher read a
  // half-written receipt. BLOCKED and DONE are the two terminal signals.
  if (/^VERIFYING/i.test(facts.status || "") && !flags["wake-any"]) {
    console.log("fleet: wake deferred — STATUS: VERIFYING (submit again at DONE/BLOCKED, or pass --wake-any)");
    logWake(config, worker.name, key, facts.status, dispatcher, "deferred");
    return EXIT.OK;
  }

  if (config.dryRun) {
    await apiRequest(config, "POST", `/api/agent/${dispatcher}`, { type: "prompt", message: wakeMessage(config, worker, facts) });
    return EXIT.OK;
  }

  try {
    const payload = await apiRequest(config, "POST", `/api/agent/${dispatcher}`, {
      type: "prompt",
      message: wakeMessage(config, worker, facts),
    });
    if (payload.success === false) {
      throw new ApiError(`dispatcher rejected the wake: ${JSON.stringify(payload).slice(0, 300)}`);
    }
    logWake(config, worker.name, key, facts.status, dispatcher, "sent");
    console.log(`fleet: wake -> dispatcher ${dispatcher} accepted (${facts.status || "NO STATUS"})`);
    return EXIT.OK;
  } catch (error) {
    logWake(config, worker.name, key, facts.status, dispatcher, "failed");
    console.error(`fleet: WAKE FAILED — ${String(error.message || error).split("\n")[0]}`);
    console.error("  the report is on disk; the dispatcher was NOT woken. Retry with `fleet wake --report <path>`.");
    return EXIT.FAIL;
  }
}

/** `--report` makes the path authoritative: run dir, worker name and fleet.json
 *  are derived from it. A worker in a worktree then cannot publish into the
 *  stale `.fleet/` snapshot by forgetting --state-dir. */
function resolveReceipt(config, name, flags) {
  if (typeof flags.report === "string") {
    const report = resolve(flags.report);
    if (basename(report) !== "REPORT.md") {
      fail(`--report must point at REPORT.md, not ${basename(report)}`);
    }
    const stateDir = dirname(dirname(report));
    const derived = basename(dirname(report));
    return {
      config: {
        ...config,
        stateDir,
        workersDir: stateDir,
        registryPath: join(stateDir, "fleet.json"),
        run: basename(stateDir),
        runSource: "--report",
      },
      // The path names the worker; a positional argument may name its id.
      requestedName: name || null,
      name: derived,
      report,
    };
  }
  if (!name) fail("usage: fleet submit <name> [--report <abs REPORT.md>]  (or --report alone)");
  const requestedName = assertName(name, "worker name");
  // `fleet submit w1` must find the report of the worker whose id is w1 even
  // when its directory is named something else.
  const worker = findWorker(readRegistry(config), requestedName);
  const clean = assertName(worker.name, "worker name");
  return { config, requestedName, name: clean, report: join(config.workersDir, clean, "REPORT.md") };
}

function receiptWorker(target, flags) {
  const registry = readRegistry(target.config);
  const key = target.requestedName || target.name;
  const worker = resolveWorker(registry, key);
  if (!worker) {
    fail(`${key} is not registered in ${target.config.registryPath}. ` +
      "This is usually a worktree's stale .fleet snapshot — use the absolute REPORT path from TASK.md.");
  }
  if (worker.name !== target.name) {
    fail(`${key} is ${worker.name}, but --report belongs to ${target.name} — pass the matching worker.`);
  }
  if (typeof flags.report === "string" && !registry.dispatcher?.sessionId && !flags["no-wake"]) {
    fail(`no dispatcher recorded in ${target.config.registryPath} — this is probably a worktree snapshot.\n` +
      "  Use the absolute path under the main repo's .fleet/<run>/<name>/REPORT.md.");
  }
  return { registry, worker };
}

/** Write (or validate) the receipt, then wake the dispatcher. The report is the
 *  source of truth: a failed wake does not roll it back. */
async function cmdSubmit(config, name, flags) {
  const target = resolveReceipt(config, name, flags);
  const { registry, worker } = receiptWorker(target, flags);
  assertWorkerNotSlept(target.config, worker.name, worker.sessionId);

  let text;
  if (typeof flags.from === "string") {
    const source = resolve(flags.from);
    if (!existsSync(source)) fail(`--from ${source} does not exist`);
    text = readFileSync(source, "utf8");
  } else {
    if (!existsSync(target.report)) fail(`no report at ${target.report} — write it first, or pass --from <draft>`);
    text = readFileSync(target.report, "utf8");
  }
  text = text.replace(/^\uFEFF/, "");
  const facts = reportFacts(text);

  if (!facts.status) console.log("fleet: warning — REPORT.md has no STATUS line; `fleet ready` will refuse");
  if (!facts.forTask) console.log("fleet: warning — REPORT.md has no FOR: line; the dispatcher must fall back to mtime");
  else if (worker.taskId && facts.forTask !== worker.taskId) {
    console.log(`fleet: warning — REPORT answers ${facts.forTask}, the current dispatch is ${worker.taskId}`);
  }

  if (typeof flags.from === "string") {
    const current = existsSync(target.report) ? readFileSync(target.report, "utf8").replace(/^\uFEFF/, "") : null;
    if (current === text) {
      console.log(`fleet: report unchanged -> ${target.report}`);
    } else if (target.config.dryRun) {
      console.log(`[dry-run] would write ${target.report} (${text.length} chars)`);
    } else {
      mkdirSync(dirname(target.report), { recursive: true });
      const tmp = `${target.report}.tmp-${process.pid}`;
      try {
        writeFileSync(tmp, text, "utf8");
        renameSync(tmp, target.report);
      } catch (error) {
        try { unlinkSync(tmp); } catch { /* nothing to clean */ }
        fail(`cannot write ${target.report}: ${error.message}`);
      }
      console.log(`fleet: report written -> ${target.report}`);
    }
  } else {
    console.log(`fleet: report -> ${target.report}`);
  }
  console.log(`fleet: FOR: ${facts.forTask || "(none)"}  STATUS: ${facts.status || "(missing)"}`);
  if (flags["no-wake"]) {
    if (/^VERIFYING/i.test(facts.status || "")) {
      console.log("fleet: SLEEP-OK not written — STATUS: VERIFYING; submit again at DONE/BLOCKED");
    } else if (target.config.dryRun) {
      console.log(`[dry-run] would write ${join(target.config.workersDir, target.name, "SLEEP-OK")}`);
    } else {
      const gate = writeWorkerSleepOk(target.config, target.name, worker.sessionId, target.report, text);
      console.log(`fleet: SLEEP-OK -> ${gate}`);
    }
  }
  return await wakeDispatcher(target.config, registry, worker, facts, reportDigest(text), flags);
}

async function cmdWake(config, name, flags) {
  const target = resolveReceipt(config, name, flags);
  const { registry, worker } = receiptWorker(target, flags);
  assertWorkerNotSlept(target.config, target.name, worker.sessionId);
  if (!existsSync(target.report)) fail(`no report at ${target.report} — nothing to wake about`);
  const text = readFileSync(target.report, "utf8").replace(/^\uFEFF/, "");
  const facts = reportFacts(text);
  console.log(`fleet: report -> ${target.report}`);
  console.log(`fleet: FOR: ${facts.forTask || "(none)"}  STATUS: ${facts.status || "(missing)"}`);
  return await wakeDispatcher(target.config, registry, worker, facts, reportDigest(text), flags);
}

/** The Stop gate, asked by the `fleet_gate` hook. Disk-only on purpose: a Stop
 *  hook has seconds, and the two failures it must catch are both visible without
 *  pi-web. It blocks a turn from ending when either:
 *
 *    - a report is newer than both the last dispatch and the last ack, i.e.
 *      somebody wrote to the dispatcher and nobody read it (BLOCKED, or a DONE
 *      that was never merged) — measured 2026-12-05 20:28:47, 15 min of mutual
 *      waiting on a `SLOT_FREE … REPORT: BLOCKED`;
 *    - work is in flight (a worker's bg job is running, or a dispatch has no
 *      report since) while no watch is armed — the wake would be lost, which is
 *      exactly what happened at 19:59:04 (44 min).
 *
 *  A worker that is running its own gate is NOT a blocker: it has a bg job, and
 *  an armed watch will catch it. Blocking there would make every long gate a
 *  fight with the hook. */
function cmdGate(config, registry, flags) {
  const blockers = [];
  const jobs = longrunJobs();
  const watch = armedWatch(jobs);
  const needWatch = [];
  for (const worker of registry.workers) {
    const report = reportInfo(config, worker.name);
    const inFlight = runningJobsFor(worker, jobs).length > 0;
    const acked = Date.parse(worker.ackedAt || "");
    const sent = Date.parse(worker.lastSentAt || "");
    const floor = Math.max(Number.isFinite(acked) ? acked : 0, Number.isFinite(sent) ? sent : 0);
    if (report.status && report.mtimeMs > floor && !inFlight) {
      blockers.push(`${worker.name}: REPORT: ${report.status} is waiting for you (${localStamp(new Date(report.mtimeMs))}) — read it, then \`fleet ack ${worker.name}\``);
    }
    if (inFlight || (Number.isFinite(sent) && sent > report.mtimeMs)) needWatch.push(worker.name);
  }
  if (needWatch.length && !watch) {
    blockers.push(`${needWatch.join(", ")} still in flight and NO watch is armed — ending this turn loses the next slot (start \`fleet watch\` and \`bg_wait\` in the same turn, or run it in the foreground)`);
  }
  // The director may sleep only while every worker is quiet. `fleet gate` is
  // the Stop hook, so this is the last reliable point to publish the gate; any
  // in-flight work, unread report or unhandled slot removes a stale one.
  const unhandled = unhandledSlots(registry, recentSlots(config, 40));
  const runState = readRunState(config);
  const stateName = runState?.state || "active";
  if (!config.dryRun && isDispatcherSession(registry)) {
    // Every dispatcher turn leaves a heartbeat on disk: a watchdog can tell
    // "the dispatcher is turning" from "it stopped" without reading the chat.
    // Telemetry must never fail a turn — same rule as the slot ledger.
    try {
      writeTurnHeartbeat(config, { registry, blockers, unhandled: unhandled.length, runState: stateName });
    } catch { /* a heartbeat that cannot be written is not a gate failure */ }
    const sleepOk = join(config.stateDir, "SLEEP-OK");
    if (stateName === "done") {
      // A finished run must not look sleepable: SLEEP-OK means "the dispatcher
      // may stop and a wake resumes it", which is false once the work is done.
      // Slots do not enter this decision — done never requires unhandled 0.
      try { unlinkSync(sleepOk); } catch { /* absent */ }
    } else if (blockers.length === 0 && needWatch.length === 0 && unhandled.length === 0) {
      writeDirectorSleepOk(config, registry.dispatcher.sessionId);
    } else {
      try { unlinkSync(sleepOk); } catch { /* absent */ }
    }
  }
  if (flags.json) {
    console.log(JSON.stringify({ run: config.run, root: config.root, watchArmed: watch ? watch.id : null, blockers }, null, 2));
    return blockers.length ? EXIT.FAIL : EXIT.OK;
  }
  if (blockers.length === 0) {
    if (flags.verbose) console.log(`fleet gate: clear (${registry.workers.length} worker(s), watch ${watch ? `armed: ${watch.id}` : "not needed"})`);
    return EXIT.OK;
  }
  console.error(`fleet gate: ${blockers.length} thing(s) need you before this turn can end`);
  for (const blocker of blockers) console.error(`  - ${blocker}`);
  console.error(`  context: node ~/.agents/skills/fleet/scripts/fleet.mjs status --run ${config.run}`);
  return EXIT.FAIL;
}

/** A switch adopts the new session before its JSONL exists (pi-web creates the
 *  file when the kickoff starts the turn), so the registry can hold `""`.
 *  Resolve it by id here; the post-kickoff adopt persists it when it can. */
function findSessionFileById(sessionId) {
  if (!sessionId) return "";
  const root = join(homedir(), ".pi", "agent", "sessions");
  if (!existsSync(root)) return "";
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith(`_${sessionId}.jsonl`)) return full;
    }
  }
  return "";
}

async function cmdStatus(config, registry, flags) {
  const { running, awaiting } = await runningSet(config);
  const jobs = longrunJobs();
  const rows = [];
  for (const worker of registry.workers) {
    const report = reportInfo(config, worker.name);
    const inFlight = runningJobsFor(worker, jobs);
    const row = {
      id: workerId(worker),
      name: worker.name,
      sessionId: worker.sessionId,
      cwd: worker.cwd,
      branch: worker.branch || "",
      state: sessionState(running, awaiting, worker.sessionId),
      report: report.status,
      reportFresh: isFresh(worker, report),
      lastState: worker.lastState || "",
      backgroundRunning: inFlight.length,
      backgroundJobs: inFlight.map((job) => job.id),
    };
    if (flags.context) {
      row.contextPercent = (await stateOf(config, worker.sessionId))?.contextPercent ?? null;
    }
    if (flags.disk) row.diskBytes = dirBytes(worker.cwd);
    rows.push(row);
  }

  const slots = recentSlots(config, 40);
  const unhandled = unhandledSlots(registry, slots);
  const watch = armedWatch(jobs);
  const orphans = collectOrphans(registry, jobs);
  const handoff = handoffPendingPath(config);
  const runState = readRunState(config);
  const dispatcherSessionId = registry.dispatcher?.sessionId || "";
  const dispatcherState = dispatcherSessionId ? sessionState(running, awaiting, dispatcherSessionId) : null;
  const storedSessionFile = String(registry.dispatcher?.sessionFile || "");
  const dispatcherSessionFile = storedSessionFile && existsSync(storedSessionFile)
    ? storedSessionFile
    : findSessionFileById(dispatcherSessionId) || storedSessionFile;
  const lastTurnAt = (() => {
    if (!dispatcherSessionFile || !existsSync(dispatcherSessionFile)) return null;
    try { return new Date(statSync(dispatcherSessionFile).mtimeMs).toISOString(); } catch { return null; }
  })();

  if (flags.json) {
    console.log(JSON.stringify({
      run: config.run,
      stateDir: config.stateDir,
      dispatcher: {
        id: dispatcherIdOf(registry.dispatcher),
        sessionId: registry.dispatcher?.sessionId || "",
        sessionFile: dispatcherSessionFile,
        previousSessions: previousSessionsOf(registry.dispatcher),
      },
      dispatcherState,
      lastTurnAt,
      runState,
      workers: rows,
      orphans,
      handoffPending: handoff,
      watchArmed: watch ? { id: watch.id, startedAt: watch.startedAt } : null,
      unhandledSlots: unhandled,
      serverNow: Date.now(),
    }, null, 2));
    return;
  }
  console.log(`fleet: run=${config.run} (${config.runSource})  ${config.stateDir}`);
  console.log(runStateLine(runState, lastTurnAt));
  // Both lines sit at the top on purpose: a pending handoff means the registry
  // may point at a session that never took over, and an orphan means a job is
  // running under an address nobody will ever steer again.
  if (handoff) console.log(`HANDOFF pending: ${handoff}`);
  if (orphans.length) console.log(`orphans: ${orphans.length}`);
  const dispatcherId = registry.dispatcher?.sessionId;
  const turn = lastTurnAt ? `, last turn ${ageLabel(Date.now() - Date.parse(lastTurnAt))} ago` : "";
  console.log(`fleet: dispatcher=${dispatcherId ? `${dispatcherId.slice(0, 8)}… (submit wakes this session) — ${dispatcherState}${turn}` : "(none — run fleet init/dispatch/ack from the dispatcher session)"}`);
  if (rows.length === 0) {
    console.log(`fleet: no workers registered; pi-web running sessions: ${running.size}`);
    return;
  }
  const width = Math.max(...rows.map((r) => r.name.length), 4);
  for (const row of rows) {
    const staleMark = row.report && !row.reportFresh ? "~" : "";
    const report = row.report ? `${staleMark}${row.report}` : "-";
    const context = Number.isFinite(row.contextPercent) ? ` ctx=${row.contextPercent}%` : "";
    const disk = flags.disk ? ` disk=${humanBytes(row.diskBytes)}` : "";
    const bg = row.backgroundRunning ? `bg=${row.backgroundRunning}` : "";
    console.log(
      `${row.name.padEnd(width)}  ${row.state.padEnd(8)}  ${bg.padEnd(5)}  ${report.padEnd(10)}  ${(row.branch || "-").padEnd(18)}  ${row.cwd}${context}${disk}`,
    );
  }
  const busy = rows.filter((r) => r.state === "running").length;
  const inFlight = rows.filter((r) => r.backgroundRunning > 0).length;
  if (inFlight) {
    console.log(`fleet: ${inFlight} worker(s) have a background job running — idle in pi-web, not finished. ` +
      "`fleet ready <name>` refuses to call them mergeable.");
  }
  if (flags.disk) {
    const total = rows.reduce((sum, r) => sum + (Number.isFinite(r.diskBytes) ? r.diskBytes : 0), 0);
    console.log(`fleet: worktree disk ${humanBytes(total)} across ${rows.length} worker(s)`);
  }

  // The two lines that answer "is anyone waiting on me": a slot that fires with
  // no armed watch is lost forever, and a lost slot is invisible without this.
  if (watch) {
    const age = Math.round((Date.now() - Number(watch.startedAt || 0)) / 1000);
    console.log(`fleet: watch armed (${watch.id}, ${age}s) — a free slot will wake this session`);
  } else if (rows.some((row) => row.state !== "idle" || row.backgroundRunning > 0)) {
    console.log("fleet: NO WATCH ARMED — end this turn now and a slot that frees will be lost. " +
      "Start `fleet watch …` and `bg_wait` on it in the same turn, or run it in the foreground.");
  }
  if (unhandled.length) {
    console.log(`fleet: ${unhandled.length} slot event(s) newer than the last dispatch — nobody acted on these:`);
    for (const slot of unhandled.slice(-3)) {
      console.log(`  ${slot.at.slice(11, 19)}  ${slot.event} ${slot.worker}  ${slot.detail}`);
    }
  }
  console.log(`fleet: ${busy}/${rows.length} running   (~STATUS = report predates the last dispatch)`);
}

async function cmdWatch(config, registry, flags) {
  const interval = intFlag(flags.interval, 15);
  const max = intFlag(flags.max, 3600);
  const settle = nonNegativeIntFlag(flags.settle, 45);
  const only = listFlag(flags.only);
  if (registry.workers.length === 0) fail("nothing to watch: no workers registered");

  let workers = registry.workers;
  if (only) {
    const unknown = only.filter((name) => !workers.some((w) => w.name === name));
    if (unknown.length) console.log(`fleet: --only ignores unknown worker(s): ${unknown.join(", ")}`);
    workers = workers.filter((w) => only.includes(w.name));
    if (workers.length === 0) fail(`--only matched no registered worker (have: ${registry.workers.map((w) => w.name).join(", ")})`);
  }

  console.log(`fleet: run=${config.run} watching ${workers.map((w) => w.name).join(", ")}`);
  const idleSince = new Map();
  const busyReported = new Set();
  const deadline = Date.now() + max * 1000;
  let lastLine = "";

  for (;;) {
    const { running, awaiting } = await runningSet(config);
    const now = Date.now();
    const states = workers.map((worker) => {
      const state = sessionState(running, awaiting, worker.sessionId);
      const report = reportInfo(config, worker.name);
      return { worker, state, report, fresh: isFresh(worker, report) };
    });

    // A worker blocked on a pi-web dialog needs a human now, not a report.
    const awaitingWorker = states.find((row) => row.state === "awaiting");
    if (awaitingWorker) {
      console.log(`[fleet] SLOT_AWAITING ${awaitingWorker.worker.name} (a pi-web dialog is waiting on you)`);
      logSlot(config, "SLOT_AWAITING", awaitingWorker.worker.name, "pi-web dialog");
      return EXIT.OK;
    }

    const idle = states.filter((row) => row.state === "idle" && row.worker.lastSentAt);
    for (const row of states) {
      if (row.state !== "idle") idleSince.delete(row.worker.name);
    }
    for (const row of idle) {
      if (!idleSince.has(row.worker.name)) idleSince.set(row.worker.name, now);
    }

    // 0) An idle worker with a running background job is NOT a free slot.
    //    `bg_start` + `bg_wait` ends the turn on purpose, so pi-web says idle while
    //    the worker's own gate is still running. Treating that as "finished" is how
    //    a dispatcher commits into a live worktree (measured; see longrunJobs above).
    const jobs = longrunJobs();
    const jobsByWorker = new Map(states.map((row) => [row.worker.name, runningJobsFor(row.worker, jobs)]));
    const withWork = idle
      .map((row) => ({ row, jobs: jobsByWorker.get(row.worker.name) || [] }))
      .filter((entry) => entry.jobs.length > 0);
    for (const entry of withWork) {
      if (busyReported.has(entry.row.worker.name)) continue;
      console.log(`[fleet] SLOT_BUSY_BG ${entry.row.worker.name} — bg ${entry.jobs.map((job) => job.id).join(", ")} still running ` +
        "(the turn ended, the work did not); waiting, do not merge");
      busyReported.add(entry.row.worker.name);
    }
    for (const name of [...busyReported]) {
      if (!withWork.some((entry) => entry.row.worker.name === name)) busyReported.delete(name);
    }
    const free = idle.filter((row) => !withWork.some((entry) => entry.row === row));

    // 1) A report newer than the dispatch is the unambiguous "this task is over"
    //    signal. It fires at once: the worker may have finished before watch started.
    //    It still gets split: a fresh report over uncommitted work is not a merge
    //    candidate — it is "the worker stopped writing and left the tree dirty".
    const reported = free.find((row) => row.fresh);
    if (reported) {
      const label = reported.report.status ? ` REPORT: ${reported.report.status}` : " (no STATUS line)";
      const changes = worktreeChanges(reported.worker.cwd);
      if (changes && changes.changed.length > 0) {
        const sample = changes.changed.slice(0, 3).join(", ");
        const more = changes.changed.length > 3 ? ` … (+${changes.changed.length - 3})` : "";
        console.log(`[fleet] SLOT_DIRTY ${reported.worker.name} —${label}; ${changes.changed.length} uncommitted path(s): ${sample}${more}`);
        console.log("[fleet] it stopped writing but did not commit; make it commit — never `git add -A` in its worktree. `fleet ready` will refuse.");
        // The report's FOR: is what this slot is about; the registry's taskId is
        // only the latest dispatch (a report can legitimately answer an older one).
        logSlot(config, "SLOT_DIRTY", reported.worker.name, `${changes.changed.length} uncommitted${label}`,
          reported.report.forTask || reported.worker.taskId || null);
        return EXIT.OK;
      }
      console.log(`[fleet] SLOT_FREE ${reported.worker.name} —${label}; read its REPORT.md, then dispatch the next task`);
      logSlot(config, "SLOT_FREE", reported.worker.name, label.trim(),
        reported.report.forTask || reported.worker.taskId || null);
      return EXIT.OK;
    }

    // 2) Idle with no fresh report: the worker either just cold-started or died.
    //    Neither is safe to react to instantly, so wait out the settle window.
    const stalled = free.find((row) => now - (idleSince.get(row.worker.name) ?? now) >= settle * 1000);
    if (stalled) {
      console.log(`[fleet] SLOT_IDLE_NO_REPORT ${stalled.worker.name} (idle ${settle}s, REPORT.md is missing or older than the last dispatch)`);
      console.log("[fleet] check its git status and session log before assuming it finished");
      logSlot(config, "SLOT_IDLE_NO_REPORT", stalled.worker.name, `idle ${settle}s, no fresh report`);
      return EXIT.OK;
    }

    // Workers that were never dispatched are not slots — they are just registered.
    const line = states
      .map((row) => {
        const bg = (jobsByWorker.get(row.worker.name) || []).length ? "(bg)" : "";
        return `${row.worker.name}=${row.state}${bg}${row.worker.lastSentAt ? "" : "(unassigned)"}`;
      })
      .join(" ");
    if (line !== lastLine) {
      console.log(`[fleet] ${line}`);
      lastLine = line;
    }
    if (now >= deadline) {
      console.log(`[fleet] TIMEOUT after ${max}s — every worker is still running`);
      logSlot(config, "TIMEOUT", "-", `${max}s, nobody freed`);
      return EXIT.TIMEOUT;
    }
    await new Promise((done) => setTimeout(done, interval * 1000));
  }
}

function cmdReport(config, registry, key, flags) {
  const worker = key ? findWorker(registry, key) : null;
  const name = worker ? worker.name : key;
  const path = typeof flags.path === "string" ? resolve(config.root, flags.path)
    : join(config.workersDir, name, "REPORT.md");
  if (!existsSync(path)) {
    fail(`no report at ${path}. A worker that did not write one has not finished — STATUS must be its last line.\n` +
      "  If the report lives elsewhere, pass --path <file>.");
  }
  const lines = readFileSync(path, "utf8").replace(/\r?\n$/, "").split(/\r?\n/);
  const status = lines.map((line) => line.trim()).findLast((line) => /^STATUS:\s*\S+/.test(line));
  const statusText = status ? status.replace(/^STATUS:\s*/, "") : "NO STATUS LINE — treat as NOT ASSESSED";
  const report = worker ? reportInfo(config, name) : null;
  const fresh = report ? isFresh(worker, report) : false;

  if (flags["status-only"]) {
    console.log(`${worker ? worker.name : "(path)"}\t${worker && !fresh ? "~" : ""}${statusText}\t${lines.length} lines\t${path}`);
    return;
  }

  let body;
  if (typeof flags.grep === "string") {
    let pattern;
    try { pattern = new RegExp(flags.grep, "i"); }
    catch (error) { fail(`--grep is not a valid regular expression: ${error.message}`); }
    body = lines.map((line, index) => ({ line, index: index + 1 }))
      .filter(({ line }) => pattern.test(line))
      .map(({ line, index }) => `${String(index).padStart(4)}: ${line}`);
    if (body.length === 0) body = [`(no line matches /${flags.grep}/i)`];
    console.log(`--- ${path} (grep /${flags.grep}/i, ${body.length} hit(s)) ---`);
    console.log(body.join("\n"));
  } else {
    const tail = intFlag(flags.tail, 0);
    const head = intFlag(flags.lines, 0);
    if (tail) {
      body = lines.slice(-tail);
      console.log(`--- ${path} (${lines.length} lines, last ${body.length}) ---`);
    } else if (head) {
      body = lines.slice(0, head);
      console.log(`--- ${path} (${lines.length} lines, first ${body.length}) ---`);
    } else {
      const limit = 25;
      body = lines.length > limit ? [...lines.slice(0, limit), `… ${lines.length - limit} lines omitted; use --tail N / --grep <re> / --status-only`] : lines;
      console.log(`--- ${path} (${lines.length} lines, head ${Math.min(limit, lines.length)}) ---`);
    }
    console.log(body.join("\n"));
  }
  if (report && report.forTask) {
    const expected = worker ? worker.taskId : null;
    const mark = expected && report.forTask !== expected
      ? ` (does not match the current dispatch ${expected} — this is an earlier task's report)` : "";
    console.log(`--- FOR: ${report.forTask}${mark}`);
  } else if (worker && worker.taskId) {
    console.log(`--- FOR: (none — written before task ids; current dispatch is ${worker.taskId})`);
  }
  if (report && report.pending) console.log(`--- PENDING: ${report.pending}`);
  console.log(`--- ${worker && !fresh ? "~stale: report predates the last dispatch — " : ""}STATUS: ${statusText}`);
}

function cmdList(config, registry) {
  console.log(`fleet: run=${config.run} (${config.runSource})  ${config.stateDir}`);
  if (registry.workers.length === 0) { console.log("fleet: no workers"); return; }
  for (const worker of registry.workers) {
    console.log(`${worker.name}\t${worker.sessionId}\t${worker.cwd}`);
  }
}

/** §6: `<stateDir>/HANDOFF.pending` is written by the sleep extension when a
 *  session switch fails to hand off. Its contents are not needed here — its
 *  existence already means the registry may lie about who is driving. */
function handoffPendingPath(config) {
  const file = join(config.stateDir, "HANDOFF.pending");
  return existsSync(file) ? file : null;
}

function cmdForget(config, registry, key) {
  const worker = findWorker(registry, key);
  writeRegistry(config, { ...registry, workers: registry.workers.filter((w) => w.name !== worker.name) });
  console.log(`fleet: ${worker.name} removed from the registry (its pi session is untouched)`);
  console.log(`fleet: its directory is still at ${join(config.workersDir, worker.name)}; the worktree is untouched too`);
  console.log("fleet: to reclaim disk, run `fleet gc` (dry run) then `fleet gc --apply`.");
}

/** Every registry under .fleet/, unless the caller pinned one run with --run/--state-dir.
 *  Dead trees outlive the run that made them, so gc looks at all of them by default. */
function registriesForGc(config, flags) {
  if (typeof flags.run === "string" || typeof flags["state-dir"] === "string") {
    return [{ run: config.run, stateDir: config.stateDir, registry: readRegistry(config) }];
  }
  const base = join(config.root, ".fleet");
  if (!existsSync(base)) return [];
  const runs = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const stateDir = join(base, entry.name);
    const registryPath = join(stateDir, "fleet.json");
    if (!existsSync(registryPath)) continue;
    runs.push({ run: entry.name, stateDir, registry: readRegistry({ registryPath }) });
  }
  return runs;
}

/** List worktrees whose branch is already in the base ref and whose checkout is clean.
 *  Three answers must all agree before a tree is deletable: git says merged, git says
 *  clean, and pi-web does not list the session as running/awaiting. The third one is
 *  what keeps a worker that just finished merging from losing the tree under it. */
async function cmdGc(config, flags) {
  const base = typeof flags.base === "string" ? flags.base : "main";
  const keep = new Set(listFlag(flags.keep) || []);
  const apply = Boolean(flags.apply);

  let running = new Set();
  let awaiting = new Set();
  if (!flags.offline) {
    const sets = await runningSet(config).catch(() => null);
    if (!sets) {
      fail("pi-web unreachable, so gc cannot tell a live worker from a stopped one. " +
        "Start it, or pass --offline if you are sure nothing is running.");
    }
    ({ running, awaiting } = sets);
  }

  const runs = registriesForGc(config, flags);
  if (runs.length === 0) { console.log("fleet: no run registries under .fleet/"); return; }

  const rows = [];
  const seen = new Set();
  for (const { run, registry } of runs) {
    const kept = [];
    for (const worker of registry.workers) {
      const key = resolve(worker.cwd).toLowerCase();
      const row = { run, name: worker.name, path: worker.cwd, branch: worker.branch || "", verdict: "", bytes: 0, detail: "" };
      if (seen.has(key)) { kept.push(worker); continue; }
      seen.add(key);
      if (!existsSync(worker.cwd)) row.verdict = "missing";
      else if (resolve(worker.cwd).toLowerCase() === resolve(config.root).toLowerCase()) row.verdict = "root";
      else if (keep.has(worker.name) || keep.has(key)) row.verdict = "kept";
      else if (running.has(worker.sessionId) || awaiting.has(worker.sessionId)) row.verdict = "live";
      else {
        const branch = row.branch || gitSafe(["rev-parse", "--abbrev-ref", "HEAD"], worker.cwd).out.trim();
        row.branch = branch;
        if (!branch || branch === "HEAD") row.verdict = "detached";
        else if (!gitSafe(["merge-base", "--is-ancestor", branch, base], config.root).ok) row.verdict = "unmerged";
        else if (gitSafe(["status", "--porcelain"], worker.cwd).out.trim()) row.verdict = "dirty";
        else {
          row.bytes = dirBytes(worker.cwd) ?? 0;
          if (apply) {
            const removed = spawnSync("git", ["worktree", "remove", worker.cwd], { cwd: config.root, encoding: "utf8" });
            if (removed.status === 0) row.verdict = "removed";
            else {
              row.verdict = "remove-failed";
              row.detail = (removed.stderr || "").trim().split(/\r?\n/)[0];
            }
          } else {
            row.verdict = "removable";
          }
        }
      }
      if (row.verdict !== "removed" && row.verdict !== "missing") kept.push(worker);
      rows.push(row);
    }
    registry.workers = kept;
  }

  const width = Math.max(6, ...rows.map((r) => `${r.run}/${r.name}`.length));
  console.log(`fleet gc: base=${base}  mode=${apply ? "apply" : "dry-run (add --apply to remove)"}`);
  for (const row of rows) {
    console.log(`${`${row.run}/${row.name}`.padEnd(width)}  ${row.verdict.padEnd(13)}  ${humanBytes(row.bytes).padStart(8)}  ${(row.branch || "-").padEnd(18)}  ${row.path}${row.detail ? `  (${row.detail})` : ""}`);
  }

  if (apply) {
    for (const { stateDir, registry } of runs) {
      const registryPath = join(stateDir, "fleet.json");
      if (!existsSync(registryPath)) continue;
      writeRegistry({ ...config, stateDir, registryPath }, registry);
    }
    gitSafe(["worktree", "prune"], config.root);
  }

  const count = (v) => rows.filter((r) => r.verdict === v).length;
  const reclaim = rows.filter((r) => ["removable", "removed"].includes(r.verdict)).reduce((s, r) => s + r.bytes, 0);
  console.log(`fleet gc: ${count("removable") + count("removed")} ${apply ? "removed" : "removable"} (${humanBytes(reclaim)}), ` +
    `${count("live")} live, ${count("dirty")} dirty, ${count("unmerged")} unmerged, ` +
    `${count("detached")} detached, ${count("missing")} missing, ${count("root")} root, ${count("kept")} kept, ${count("remove-failed")} failed`);
  if (!apply && count("removable")) console.log("fleet gc: dry run only — re-run with --apply to delete the removable trees.");
}

function usage() {
  console.log(`fleet — drive top-level pi-web sessions as workers

  fleet init <run>                               pin this repo's run name (.fleet/RUN)
  fleet run                                      print the resolved run dir

  fleet new <name> --cwd <path>                  create the session (no turn yet)
  fleet new <name> --worktree <branch> [--base <ref>]
                                                 create a git worktree + the session in it
  fleet new <name> ... --force                   same worktree, NEW session (context reset)
  fleet dispatch <name> --file TASK.md [--task <plan-task-id>] | --message ...
                                                 new + first prompt; on a registered
                                                 worker it just sends
  fleet send <name> --file <path> | --message <text>
                                                 prompt; a busy worker queues it
  fleet steer <name> --file <path> | --message <text>
                                                 inject mid-run, after the current tool call
  fleet follow-up <name> --file <path> | --message <text>
                                                 run after the worker goes idle
  fleet abort <name>                             stop the current turn
  fleet status [--json] [--context]              state + running bg jobs + last STATUS
                                                 + staleness + "watch armed" and any
                                                 slot event nobody acted on
  fleet watch [--only a,b] [--settle 45] [--interval 15] [--max 3600]
                                                 exit when a slot frees or a worker asks;
                                                 SLOT_BUSY_BG keeps waiting while the
                                                 worker's own bg job is still running
  fleet ready [<name>] [--base main] [--json]     merge gate, read from disk only:
                                                 no running bg job, clean tree, commits
                                                 since base, STATUS: DONE. Exit 1 if not.
  fleet gate [--run <run>] [--json]              stop gate: is anything waiting on you?
                                                 Exit 1 = yes (the fleet_gate Stop hook
                                                 blocks the turn on that). No pi-web.
  fleet ack <name>                               mark its current report handled
  fleet wait --on "<what you are waiting for>" [--note] [--notify <id>] [--force]
                                                 mark this run waiting-user; an unread
                                                 report or a running job refuses unless
                                                 --force, and --force needs --note
  fleet resume [--note]                          mark this run active again (clears on)
  fleet done [--note] [--notify <id>] [--force]  mark this run done; a later dispatch/send
                                                 flips it back to active
  fleet report [<name>] [--lines N | --tail N | --grep <re> | --status-only] [--path <file>]
                                                 no name + --path = read any report file
  fleet submit [<name>] --report <abs REPORT.md> [--from <draft>] [--no-wake]
                                                 publish the receipt and wake the
                                                 dispatcher's pi-web session (deduped)
  fleet wake [<name>] [--report <abs REPORT.md>]   re-send that wake (--force to resend)
  fleet list | forget <name>
  fleet gc [--base main] [--keep a,b] [--apply] [--offline]
                                                 list merged+clean trees across every run;
                                                 --apply removes them (dry run otherwise)

  --run <name>        state dir .fleet/<run> (default: .fleet/RUN, else PI_SESSION_ID, else default)
  --root <dir>        where .fleet/ lives (default: cwd)
  --state-dir <dir>   override the run dir (fleet init keeps runs under .fleet/<run>)
  --url <url>         pi-web base URL (default ${DEFAULT_URL})
  --password <pw>     or PI_WEB_PASSWORD
  --min-free-gb <n>   refuse to create a worktree below this free space (default 5)
  --dry-run           print the request instead of sending it
  --force             resend a wake that was already sent (submit/wake)
  --wake-any          wake even when STATUS is VERIFYING
  --no-wake           write/validate the report but do not wake
  --no-stamp          do not re-stamp fleet.json's dispatcher (worker-side sleep handoff)

  exit: 0 ok · 1 failed · 2 watch timeout · 3 pi-web unreachable · 64 usage`);
}

// ---------------------------------------------------------------- main

async function main(argv) {
  const { command, flags, positional } = parseArgv(argv);
  if (!command || command === "help" || flags.help) { usage(); return EXIT.OK; }
  if (!COMMANDS.has(command)) { usage(); return EXIT.USAGE; }

  const config = loadConfig(flags);

  switch (command) {
    case "init": {
      if (!positional[0]) fail("usage: fleet init <run>");
      cmdInit(config, positional[0]);
      break;
    }
    case "run": cmdRun(config); break;
    default: {
      const registry = readRegistry(config);
      switch (command) {
        case "new": await cmdNew(config, registry, positional[0], flags); break;
        case "dispatch": {
          const name = positional[0];
          const messageFlags = typeof flags.file === "string" || typeof flags.message === "string"
            ? flags : undefined;
          if (!messageFlags) fail("dispatch needs --file <TASK.md> or --message <text>");
          await cmdNew(config, registry, name, flags, { thenPrompt: messageFlags });
          break;
        }
        case "send": await cmdSend(config, registry, positional[0], flags, "prompt"); break;
        case "steer": await cmdSend(config, registry, positional[0], flags, "steer"); break;
        case "follow-up": await cmdSend(config, registry, positional[0], flags, "follow_up"); break;
        case "abort": await cmdAbort(config, registry, positional[0]); break;
        case "status": await cmdStatus(config, registry, flags); break;
        case "watch": return await cmdWatch(config, registry, flags);
        case "ready": return await cmdReady(config, registry, positional[0], flags);
        case "gate": return cmdGate(config, registry, flags);
        case "ack": cmdAck(config, registry, positional[0]); break;
        case "wait": await cmdWait(config, registry, flags); break;
        case "resume": cmdResume(config, registry, flags); break;
        case "done": await cmdDone(config, registry, flags); break;
        case "report": cmdReport(config, registry, positional[0], flags); break;
        case "submit": return await cmdSubmit(config, positional[0], flags);
        case "wake": return await cmdWake(config, positional[0], flags);
        case "list": cmdList(config, registry); break;
        case "forget": cmdForget(config, registry, positional[0]); break;
        case "gc": await cmdGc(config, flags); break;
        default: usage(); return EXIT.USAGE;
      }
    }
  }
  return EXIT.OK;
}

/** CLI entry used by `scripts/fleet.mjs` (and by tests). */
export async function runFleet(argv = process.argv.slice(2)) {
  try {
    return await main(argv);
  } catch (error) {
    console.error(`fleet: ${error?.stack || error}`);
    return EXIT.FAIL;
  }
}

export { EXIT };
