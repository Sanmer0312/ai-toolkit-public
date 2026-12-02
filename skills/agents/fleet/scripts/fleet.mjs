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
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const EXIT = { OK: 0, FAIL: 1, TIMEOUT: 2, NOSERVER: 3, USAGE: 64 };
const DEFAULT_URL = process.env.PI_WEB_URL || "http://127.0.0.1:30141";

// ---------------------------------------------------------------- args

const COMMANDS = new Set([
  "new", "send", "steer", "follow-up", "abort", "dispatch",
  "status", "watch", "report", "list", "forget", "help",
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

// ---------------------------------------------------------------- config

function loadConfig(flags) {
  const root = resolve(flags.root || process.env.FLEET_ROOT || process.cwd());
  const stateDir = join(root, flags["state-dir"] || ".fleet");
  return {
    root,
    stateDir,
    registryPath: join(stateDir, "fleet.json"),
    workersDir: join(stateDir, "w"),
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
  const gitignore = join(config.stateDir, ".gitignore");
  if (!existsSync(gitignore)) writeFileSync(gitignore, "fleet.json\n", "utf8");
  writeFileSync(config.registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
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
    response = await fetch(url, {
      method,
      headers: { "content-type": "application/json", ...authHeaders(config) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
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
 *  count and both queues (steering, followUp). Never infer queueing from the POST. */
async function stateOf(config, sessionId) {
  const payload = await api(config, "POST", `/api/agent/${sessionId}`, { type: "get_state" });
  if (payload.dryRun) return null;
  const state = payload.data || {};
  const queued = state.queuedMessages || {};
  return {
    running: Boolean(state.isPromptRunning),
    streaming: Boolean(state.isStreaming),
    pending: Number(state.pendingMessageCount || 0)
      + (Array.isArray(queued.steering) ? queued.steering.length : 0)
      + (Array.isArray(queued.followUp) ? queued.followUp.length : 0),
    messages: Number(state.messageCount || 0),
  };
}

function stateLabel(state) {
  if (!state) return "accepted";
  return `running=${state.running} pending=${state.pending} messages=${state.messages}`;
}

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    fail(`git ${args.join(" ")} failed in ${cwd}:\n${(result.stderr || "").trim() || result.error?.message}`);
  }
  return (result.stdout || "").trim();
}

/** Create a worktree for a worker, or reuse one that already sits there. */
function ensureWorktree(config, name, flags) {
  const repoName = basename(config.root);
  const path = resolve(
    flags["worktree-path"] ||
    join(dirname(config.root), `${repoName}-worktrees`, name),
  );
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

// ---------------------------------------------------------------- commands

async function cmdNew(config, registry, name, flags, { thenPrompt } = {}) {
  if (!name) fail("usage: fleet new <name> --cwd <path> [--worktree <branch>] [--base <ref>]");
  const known = registry.workers.find((entry) => entry.name === name);
  if (known && !flags.force) {
    console.log(`fleet: ${name} already registered (session ${known.sessionId}) — use --force to add another`);
    return known;
  }

  let cwd = typeof flags.cwd === "string" ? resolve(flags.cwd) : undefined;
  let branch;
  if (typeof flags.worktree === "string") {
    const made = ensureWorktree(config, name, flags);
    cwd = made.path;
    branch = made.branch;
  }
  if (!cwd) fail("give --cwd <path> or --worktree <branch>");
  if (!existsSync(cwd)) fail(`cwd does not exist: ${cwd}`);

  const payload = await api(config, "POST", "/api/agent/new", { cwd, type: "ensure_session" });
  const sessionId = payload.sessionId || (config.dryRun ? "<session-id>" : undefined);
  if (!sessionId) fail(`no sessionId in reply: ${JSON.stringify(payload).slice(0, 300)}`);

  const entry = {
    name,
    sessionId,
    cwd,
    ...(branch ? { branch } : {}),
    createdAt: new Date().toISOString(),
  };
  const workers = registry.workers.filter((w) => w.name !== name).concat(entry);
  if (config.dryRun) {
    console.log(`[dry-run] would register ${name} in ${config.registryPath}`);
    console.log(`[dry-run] would create ${join(config.workersDir, name)}`);
    return entry;
  }
  writeRegistry(config, { ...registry, workers });
  mkdirSync(join(config.workersDir, name), { recursive: true });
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
}

async function cmdAbort(config, registry, name) {
  const worker = findWorker(registry, name);
  await api(config, "POST", `/api/agent/${worker.sessionId}`, { type: "abort" });
  console.log(`fleet: ${name} abort sent`);
}

async function cmdStatus(config, registry, flags) {
  const { running, awaiting } = await runningSet(config);
  const rows = registry.workers.map((worker) => ({
    name: worker.name,
    sessionId: worker.sessionId,
    cwd: worker.cwd,
    branch: worker.branch || "",
    state: running.has(worker.sessionId)
      ? (awaiting.has(worker.sessionId) ? "awaiting" : "running")
      : "idle",
    lastState: worker.lastState || "",
  }));

  if (flags.json) {
    console.log(JSON.stringify({ workers: rows, serverNow: Date.now() }, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log(`fleet: no workers registered under ${config.stateDir}`);
    console.log(`fleet: pi-web running sessions: ${running.size}`);
    return;
  }
  const width = Math.max(...rows.map((r) => r.name.length), 4);
  for (const row of rows) {
    console.log(
      `${row.name.padEnd(width)}  ${row.state.padEnd(8)}  ${row.branch || "-"}  ${row.cwd}`,
    );
  }
  const busy = rows.filter((r) => r.state === "running").length;
  console.log(`fleet: ${busy}/${rows.length} running`);
}

async function cmdWatch(config, registry, flags) {
  const interval = intFlag(flags.interval, 15);
  const max = intFlag(flags.max, 3600);
  if (registry.workers.length === 0) fail("nothing to watch: no workers registered");

  const deadline = Date.now() + max * 1000;
  let lastLine = "";
  for (;;) {
    const { running, awaiting } = await runningSet(config);
    const states = registry.workers.map((worker) => ({
      name: worker.name,
      state: running.has(worker.sessionId)
        ? (awaiting.has(worker.sessionId) ? "awaiting" : "running")
        : "idle",
    }));

    // A worker that is waiting for a decision, or one that has gone idle, is a
    // slot the dispatcher can act on now — exit and let the caller read its report.
    const awaitingWorker = states.find((row) => row.state === "awaiting");
    if (awaitingWorker) {
      console.log(`[fleet] SLOT_AWAITING ${awaitingWorker.name} (needs a steer or an answer)`);
      return EXIT.OK;
    }
    const idleWorker = states.find((row) => row.state === "idle");
    if (idleWorker) {
      console.log(`[fleet] SLOT_FREE ${idleWorker.name} (read its REPORT.md, then dispatch the next task)`);
      return EXIT.OK;
    }

    const line = states.map((row) => `${row.name}=${row.state}`).join(" ");
    if (line !== lastLine) {
      console.log(`[fleet] ${line}`);
      lastLine = line;
    }
    if (Date.now() >= deadline) {
      console.log(`[fleet] TIMEOUT after ${max}s — every worker is still running`);
      return EXIT.TIMEOUT;
    }
    await new Promise((done) => setTimeout(done, interval * 1000));
  }
}

function cmdReport(config, registry, name, flags) {
  const worker = findWorker(registry, name);
  const path = flags.path || join(config.workersDir, name, "REPORT.md");
  if (!existsSync(path)) {
    fail(`no report at ${path}. A worker that did not write one has not finished — STATUS must be its last line.`);
  }
  const lines = intFlag(flags.lines, 60);
  const text = readFileSync(path, "utf8").split(/\r?\n/);
  console.log(`--- ${path} (${text.length} lines, showing ${Math.min(lines, text.length)}) ---`);
  console.log(text.slice(0, lines).join("\n"));
  const status = [...text].reverse().find((line) => /^STATUS:\s*\S+/.test(line.trim()));
  console.log(`--- ${status ? status.trim() : "NO STATUS LINE — treat as NOT ASSESSED"}`);
}

function cmdList(config, registry) {
  if (registry.workers.length === 0) { console.log("fleet: no workers"); return; }
  for (const worker of registry.workers) {
    console.log(`${worker.name}\t${worker.sessionId}\t${worker.cwd}`);
  }
}

function cmdForget(config, registry, name) {
  findWorker(registry, name);
  writeRegistry(config, { ...registry, workers: registry.workers.filter((w) => w.name !== name) });
  console.log(`fleet: ${name} removed from the registry (its pi session is untouched)`);
}

function usage() {
  console.log(`fleet — drive top-level pi-web sessions as workers

  fleet new <name> --cwd <path>                  create the session (no turn yet)
  fleet new <name> --worktree <branch> [--base <ref>]
                                                 create a git worktree + the session in it
  fleet dispatch <name> [--worktree ...] [--file TASK.md | --message ...]
                                                 new + first prompt, one call
  fleet send <name> --file <path> | --message <text>
                                                 prompt; a busy worker queues it
  fleet steer <name> --file <path> | --message <text>
                                                 inject mid-run, after the current tool call
  fleet follow-up <name> --file <path> | --message <text>
                                                 run after the worker goes idle
  fleet abort <name>                             stop the current turn
  fleet status [--json]                          every worker: running / awaiting / idle
  fleet watch [--interval 15] [--max 3600]       exit when a slot frees or a worker asks
  fleet report <name> [--lines 60]               print REPORT.md + its STATUS line
  fleet list | forget <name>

  --root <dir>        where .fleet/ lives (default: cwd)
  --url <url>         pi-web base URL (default ${DEFAULT_URL})
  --password <pw>     or PI_WEB_PASSWORD
  --dry-run           print the request instead of sending it

  exit: 0 ok · 1 failed · 2 watch timeout · 3 pi-web unreachable · 64 usage`);
}

// ---------------------------------------------------------------- main

async function main() {
  const { command, flags, positional } = parseArgv(process.argv.slice(2));
  if (!command || command === "help" || flags.help) { usage(); return EXIT.OK; }
  if (!COMMANDS.has(command)) { usage(); return EXIT.USAGE; }

  const config = loadConfig(flags);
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
    default: usage(); return EXIT.USAGE;
  }
  return EXIT.OK;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error(`fleet: ${error?.stack || error}`);
  process.exit(EXIT.FAIL);
});
