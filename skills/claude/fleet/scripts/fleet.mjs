#!/usr/bin/env node
/**
 * fleet.mjs — drive top-level pi-web sessions as workers.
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
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const EXIT = { OK: 0, FAIL: 1, TIMEOUT: 2, NOSERVER: 3, USAGE: 64 };
const DEFAULT_URL = process.env.PI_WEB_URL || "http://127.0.0.1:30141";
const RESERVED = new Set(["fleet.json", "RUN", ".gitignore"]);

// ---------------------------------------------------------------- args

const COMMANDS = new Set([
  "init", "run", "new", "send", "steer", "follow-up", "abort", "dispatch",
  "status", "watch", "report", "list", "forget", "gc", "help",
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
    return { workers: Array.isArray(parsed.workers) ? parsed.workers : [] };
  } catch (error) {
    fail(`registry at ${config.registryPath} is unreadable: ${error.message}`);
  }
}

function writeRegistry(config, registry) {
  mkdirSync(config.stateDir, { recursive: true });
  writeFileSync(config.registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
  ensureGitignore(config);
}

/** Keep the machine-local bits out of git, leave the audit trail (TASK/REPORT) in.
 *  A project that wants `.fleet` fully local can put `*` in the top-level file. */
function ensureGitignore(config) {
  const top = join(config.root, ".fleet", ".gitignore");
  if (!existsSync(top)) {
    mkdirSync(dirname(top), { recursive: true });
    writeFileSync(top, "RUN\n*/fleet.json\n", "utf8");
  }
  const local = join(config.stateDir, ".gitignore");
  if (!existsSync(local)) writeFileSync(local, "fleet.json\n", "utf8");
}

function findWorker(registry, name) {
  const worker = registry.workers.find((entry) => entry.name === name);
  if (!worker) {
    fail(`unknown worker "${name}". Registered: ${registry.workers.map((w) => w.name).join(", ") || "(none)"}`);
  }
  return worker;
}

// ---------------------------------------------------------------- http

function authHeaders(config) {
  if (!config.password) return {};
  const token = Buffer.from(`pi:${config.password}`, "utf8").toString("base64");
  return { authorization: `Basic ${token}` };
}

async function api(config, method, path, body) {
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
    fail(
      `cannot reach pi-web at ${config.url} (${error.message}).\n` +
      '  Is the server running? Try "pi-web status"; start it with pi-web or npx @agegr/pi-web@latest.',
      EXIT.NOSERVER,
    );
  }
  const text = await response.text();
  let payload;
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { raw: text }; }
  if (response.status === 401) {
    fail(`401 from ${url}. Set PI_WEB_PASSWORD (or --password) to the server's password.`, EXIT.NOSERVER);
  }
  if (!response.ok) {
    fail(`${method} ${url} -> ${response.status}: ${payload.error || text.slice(0, 300)}`);
  }
  return payload;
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

/** Build the worker's protocol files. A worker that has no QUESTIONS.md cannot
 *  follow the protocol, and "the dispatcher forgot to create it" is the most
 *  common way a worker writes its report to the wrong place. */
function scaffoldWorker(config, name, taskFile) {
  const dir = join(config.workersDir, name);
  mkdirSync(dir, { recursive: true });
  for (const file of ["QUESTIONS.md", "ANSWERS.md"]) {
    const path = join(dir, file);
    if (!existsSync(path)) writeFileSync(path, "", "utf8");
  }
  if (typeof taskFile === "string" && existsSync(taskFile)) {
    const target = join(dir, "TASK.md");
    if (resolve(taskFile) !== resolve(target)) {
      if (existsSync(target)) {
        renameSync(target, join(dir, `TASK.prev-${localStamp()}.md`));
      }
      writeFileSync(target, readFileSync(taskFile, "utf8"), "utf8");
    }
  }
  return dir;
}

/** Last `STATUS:` line of a worker's REPORT.md, plus its mtime. A report older
 *  than the last dispatch belongs to the previous task — callers mark it stale. */
function reportInfo(config, name) {
  const path = join(config.workersDir, name, "REPORT.md");
  if (!existsSync(path)) return { path, status: null, mtimeMs: 0 };
  try {
    const text = readFileSync(path, "utf8");
    const status = text.split(/\r?\n/)
      .map((line) => line.trim())
      .findLast((line) => /^STATUS:\s*\S+/.test(line));
    return {
      path,
      status: status ? status.replace(/^STATUS:\s*/, "") : null,
      mtimeMs: statSync(path).mtimeMs,
    };
  } catch {
    return { path, status: null, mtimeMs: 0 };
  }
}

function isFresh(worker, report) {
  const sentAt = Date.parse(worker.lastSentAt || "");
  return Number.isFinite(sentAt) && report.mtimeMs > sentAt;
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

async function cmdNew(config, registry, name, flags, { thenPrompt } = {}) {
  if (!name) fail("usage: fleet new <name> --cwd <path> [--worktree <branch>] [--base <ref>]");
  name = assertName(name, "worker name");
  const known = registry.workers.find((entry) => entry.name === name);
  if (known && !flags.force) {
    if (thenPrompt) {
      // `dispatch` on an already-registered worker means "send this to it".
      // Silently doing nothing here is how a quickstart ends with zero work in flight.
      console.log(`fleet: ${name} already registered (session ${known.sessionId}) — dispatching to it`);
      if (!config.dryRun) scaffoldWorker(config, name, typeof flags.file === "string" ? flags.file : undefined);
      await cmdSend(config, registry, name, thenPrompt, "prompt");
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
    name,
    sessionId,
    cwd,
    createdAt: new Date().toISOString(),
  };
  if (branch) entry.branch = branch;
  const workers = registry.workers.filter((w) => w.name !== name).concat(entry);
  if (config.dryRun) {
    console.log(`[dry-run] would register ${name} in ${config.registryPath}`);
    console.log(`[dry-run] would create ${join(config.workersDir, name)}`);
    return entry;
  }
  writeRegistry(config, { ...registry, workers });
  scaffoldWorker(config, name, typeof flags.file === "string" ? flags.file : undefined);
  console.log(`fleet: ${name} -> session ${sessionId} in ${cwd}`);

  if (thenPrompt) {
    await cmdSend(config, { ...registry, workers }, name, thenPrompt, "prompt");
  }
  return entry;
}

async function cmdSend(config, registry, name, flags, type = "prompt") {
  const worker = findWorker(registry, name);
  const message = readMessage(flags);
  const payload = await api(config, "POST", `/api/agent/${worker.sessionId}`, { type, message });
  if (payload.dryRun) return;
  if (payload.success === false) fail(`${name} rejected the ${type}: ${JSON.stringify(payload).slice(0, 300)}`);
  const state = await stateOf(config, worker.sessionId);
  console.log(`fleet: ${name} ${type} -> accepted (${stateLabel(state)})`);
  const workers = registry.workers.map((w) =>
    w.name === name ? { ...w, lastSentAt: new Date().toISOString(), lastState: stateLabel(state) } : w);
  writeRegistry(config, { ...registry, workers });
  if (typeof flags.file === "string") {
    console.log(`fleet: sent ${relative(config.root, resolve(flags.file)) || flags.file}`);
  }
}

async function cmdAbort(config, registry, name) {
  const worker = findWorker(registry, name);
  await api(config, "POST", `/api/agent/${worker.sessionId}`, { type: "abort" });
  console.log(`fleet: ${name} abort sent`);
}

async function cmdStatus(config, registry, flags) {
  const { running, awaiting } = await runningSet(config);
  const rows = [];
  for (const worker of registry.workers) {
    const report = reportInfo(config, worker.name);
    const row = {
      name: worker.name,
      sessionId: worker.sessionId,
      cwd: worker.cwd,
      branch: worker.branch || "",
      state: sessionState(running, awaiting, worker.sessionId),
      report: report.status,
      reportFresh: isFresh(worker, report),
      lastState: worker.lastState || "",
    };
    if (flags.context) {
      row.contextPercent = (await stateOf(config, worker.sessionId))?.contextPercent ?? null;
    }
    if (flags.disk) row.diskBytes = dirBytes(worker.cwd);
    rows.push(row);
  }

  if (flags.json) {
    console.log(JSON.stringify({ run: config.run, stateDir: config.stateDir, workers: rows, serverNow: Date.now() }, null, 2));
    return;
  }
  console.log(`fleet: run=${config.run} (${config.runSource})  ${config.stateDir}`);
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
    console.log(
      `${row.name.padEnd(width)}  ${row.state.padEnd(8)}  ${report.padEnd(10)}  ${(row.branch || "-").padEnd(18)}  ${row.cwd}${context}${disk}`,
    );
  }
  const busy = rows.filter((r) => r.state === "running").length;
  if (flags.disk) {
    const total = rows.reduce((sum, r) => sum + (Number.isFinite(r.diskBytes) ? r.diskBytes : 0), 0);
    console.log(`fleet: worktree disk ${humanBytes(total)} across ${rows.length} worker(s)`);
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
      return EXIT.OK;
    }

    const idle = states.filter((row) => row.state === "idle" && row.worker.lastSentAt);
    for (const row of states) {
      if (row.state !== "idle") idleSince.delete(row.worker.name);
    }
    for (const row of idle) {
      if (!idleSince.has(row.worker.name)) idleSince.set(row.worker.name, now);
    }

    // 1) A report newer than the dispatch is the unambiguous "this task is over"
    //    signal. It fires at once: the worker may have finished before watch started.
    const reported = idle.find((row) => row.fresh);
    if (reported) {
      const label = reported.report.status ? ` REPORT: ${reported.report.status}` : " (no STATUS line)";
      console.log(`[fleet] SLOT_FREE ${reported.worker.name} —${label}; read its REPORT.md, then dispatch the next task`);
      return EXIT.OK;
    }

    // 2) Idle with no fresh report: the worker either just cold-started or died.
    //    Neither is safe to react to instantly, so wait out the settle window.
    const stalled = idle.find((row) => now - (idleSince.get(row.worker.name) ?? now) >= settle * 1000);
    if (stalled) {
      console.log(`[fleet] SLOT_IDLE_NO_REPORT ${stalled.worker.name} (idle ${settle}s, REPORT.md is missing or older than the last dispatch)`);
      console.log("[fleet] check its git status and session log before assuming it finished");
      return EXIT.OK;
    }

    // Workers that were never dispatched are not slots — they are just registered.
    const line = states
      .map((row) => `${row.worker.name}=${row.state}${row.worker.lastSentAt ? "" : "(unassigned)"}`)
      .join(" ");
    if (line !== lastLine) {
      console.log(`[fleet] ${line}`);
      lastLine = line;
    }
    if (now >= deadline) {
      console.log(`[fleet] TIMEOUT after ${max}s — every worker is still running`);
      return EXIT.TIMEOUT;
    }
    await new Promise((done) => setTimeout(done, interval * 1000));
  }
}

function cmdReport(config, registry, name, flags) {
  const worker = name ? findWorker(registry, name) : null;
  const path = typeof flags.path === "string" ? resolve(config.root, flags.path)
    : join(config.workersDir, name, "REPORT.md");
  if (!existsSync(path)) {
    fail(`no report at ${path}. A worker that did not write one has not finished — STATUS must be its last line.\n` +
      "  If the report lives elsewhere, pass --path <file>.");
  }
  const lines = readFileSync(path, "utf8").replace(/\r?\n$/, "").split(/\r?\n/);
  const status = lines.map((line) => line.trim()).findLast((line) => /^STATUS:\s*\S+/.test(line));
  const statusText = status ? status.replace(/^STATUS:\s*/, "") : "NO STATUS LINE — treat as NOT ASSESSED";
  const fresh = worker ? isFresh(worker, reportInfo(config, name)) : false;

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
  console.log(`--- ${worker && !fresh ? "~stale: report predates the last dispatch — " : ""}STATUS: ${statusText}`);
}

function cmdList(config, registry) {
  console.log(`fleet: run=${config.run} (${config.runSource})  ${config.stateDir}`);
  if (registry.workers.length === 0) { console.log("fleet: no workers"); return; }
  for (const worker of registry.workers) {
    console.log(`${worker.name}\t${worker.sessionId}\t${worker.cwd}`);
  }
}

function cmdForget(config, registry, name) {
  findWorker(registry, name);
  writeRegistry(config, { ...registry, workers: registry.workers.filter((w) => w.name !== name) });
  console.log(`fleet: ${name} removed from the registry (its pi session is untouched)`);
  console.log(`fleet: its directory is still at ${join(config.workersDir, name)}; the worktree is untouched too`);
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
          if (!apply) row.verdict = "removable";
          else {
            const removed = spawnSync("git", ["worktree", "remove", worker.cwd], { cwd: config.root, encoding: "utf8" });
            if (removed.status === 0) row.verdict = "removed";
            else {
              row.verdict = "remove-failed";
              row.detail = (removed.stderr || "").trim().split(/\r?\n/)[0];
            }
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
    for (const { run, stateDir, registry } of runs) {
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
  fleet dispatch <name> --file TASK.md | --message ...
                                                 new + first prompt; on a registered
                                                 worker it just sends
  fleet send <name> --file <path> | --message <text>
                                                 prompt; a busy worker queues it
  fleet steer <name> --file <path> | --message <text>
                                                 inject mid-run, after the current tool call
  fleet follow-up <name> --file <path> | --message <text>
                                                 run after the worker goes idle
  fleet abort <name>                             stop the current turn
  fleet status [--json] [--context]              state + last STATUS + staleness
  fleet watch [--only a,b] [--settle 45] [--interval 15] [--max 3600]
                                                 exit when a slot frees or a worker asks
  fleet report [<name>] [--lines N | --tail N | --grep <re> | --status-only] [--path <file>]
                                                 no name + --path = read any report file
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

  exit: 0 ok · 1 failed · 2 watch timeout · 3 pi-web unreachable · 64 usage`);
}

// ---------------------------------------------------------------- main

async function main() {
  const { command, flags, positional } = parseArgv(process.argv.slice(2));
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
        case "report": cmdReport(config, registry, positional[0], flags); break;
        case "list": cmdList(config, registry); break;
        case "forget": cmdForget(config, registry, positional[0]); break;
        case "gc": await cmdGc(config, flags); break;
        default: usage(); return EXIT.USAGE;
      }
    }
  }
  return EXIT.OK;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error(`fleet: ${error?.stack || error}`);
  process.exit(EXIT.FAIL);
});
