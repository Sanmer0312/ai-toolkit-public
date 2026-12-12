import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

export function nowIso() {
  return new Date().toISOString();
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function writeText(file, text) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, text, "utf8");
}

export function appendJsonl(file, value) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, "utf8");
}

export function sha256Text(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function toPosix(p) {
  return p.replace(/\\/g, "/");
}

/**
 * A repo-relative write/checker path. Reject absolute paths, drive letters,
 * and any literal ".." segment so a task cannot escape its write scope.
 */
export function isSafeRelPath(p) {
  if (typeof p !== "string" || !p.trim()) return false;
  const raw = toPosix(p.trim());
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw)) return false;
  if (raw.split("/").includes("..")) return false;
  if (/^[A-Za-z]:/.test(raw)) return false;
  const norm = path.posix.normalize(raw);
  if (!norm || norm === "." || norm === ".." || norm.startsWith("../")) return false;
  if (path.posix.isAbsolute(norm)) return false;
  return true;
}

export function relPosix(from, to) {
  return toPosix(path.relative(from, to));
}

export function walkFiles(root, { skipDirs = [".git", "node_modules", ".godot", "reports"] } = {}) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.includes(entry.name)) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out.sort((a, b) => toPosix(a).localeCompare(toPosix(b)));
}

export function snapshotTree(root, { exclude = [] } = {}) {
  if (!fs.existsSync(root)) return [];
  const excluded = exclude.map((p) => path.resolve(p));
  return walkFiles(root)
    .filter((file) => {
      const abs = path.resolve(file);
      return !excluded.some((e) => abs === e || abs.startsWith(e + path.sep));
    })
    .map((file) => {
    const stat = fs.statSync(file);
    return {
      relPath: relPosix(root, file),
      size: stat.size,
      mtimeMs: Math.floor(stat.mtimeMs),
      sha256: sha256File(file),
    };
  });
}

export function snapshotRoots(roots, baseDir = process.cwd(), options = {}) {
  const result = {};
  for (const root of roots) {
    const full = path.isAbsolute(root) ? root : path.join(baseDir, root);
    result[toPosix(root)] = snapshotTree(full, options);
  }
  return result;
}

export function diffSnapshots(before, after) {
  const changed = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const a = JSON.stringify(before[key] ?? null);
    const b = JSON.stringify(after[key] ?? null);
    if (a !== b) changed.push(key);
  }
  return changed;
}

export function globToRegExp(glob) {
  let g = toPosix(glob).trim();
  if (g.endsWith("/")) g += "**";
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        re += ".*";
        i++;
        if (g[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$+?.()|{}[]".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchAny(file, globs) {
  const f = toPosix(file);
  return globs.some((glob) => globToRegExp(glob).test(f));
}

export function runCommand(command, args = [], { cwd, timeoutMs = 600000, env } = {}) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    command,
    args,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: Boolean(result.error && result.error.code === "ETIMEDOUT"),
    error: result.error ? String(result.error.message ?? result.error) : null,
    wallMs: Date.now() - started,
  };
}

/** Kill a child *and its descendants* by PID. Never by image name. */
function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    // /T = tree, no /F first so console apps get a chance to shut down cleanly.
    spawnSync("taskkill", ["/T", "/PID", String(pid)], { windowsHide: true });
    setTimeout(() => {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true });
    }, 1500);
    return;
  }
  try { process.kill(-pid, "SIGTERM"); } catch { /* already gone */ }
  setTimeout(() => {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }, 1500);
}

/**
 * Async variant of runCommand that owns a process group and reaps the whole tree
 * on timeout. Use it for checkers and their test phases: `spawnSync` timeout
 * only kills the direct child (bash), leaving Godot alive.
 */
export function runCommandTree(command, args = [], { cwd, timeoutMs = 600000, env } = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError = null;
    let settled = false;
    let forceTimer = null;
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const settle = (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve({
        command, args, status, signal, stdout, stderr, timedOut,
        error: spawnError,
        wallMs: Date.now() - started,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
      // Safety net: never hang the scorer on a tree that refuses to die.
      forceTimer = setTimeout(() => settle(child.exitCode, "SIGKILL"), 8000);
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      spawnError = String(error.message ?? error);
      settle(null, null);
    });
    child.on("close", (code, signal) => settle(code, signal));
  });
}

export function copyDir(src, dest, { skip = [] } = {}) {
  fs.cpSync(src, dest, {
    recursive: true,
    force: true,
    filter: (source) => {
      const rel = relPosix(src, source);
      if (!rel || rel === ".") return true;
      return !skip.some((pattern) => rel === pattern || rel.startsWith(`${pattern}/`) || globToRegExp(pattern).test(rel));
    },
  });
}

export function git(cwd, args, opts = {}) {
  return runCommand("git", args, { cwd, timeoutMs: 120000, ...opts });
}

export function gitHead(cwd) {
  const r = git(cwd, ["rev-parse", "HEAD"]);
  return r.status === 0 ? r.stdout.trim() : "unknown";
}

export function gitTopLevel(cwd) {
  const r = git(cwd, ["rev-parse", "--show-toplevel"]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Content hash of a checkout, independent of which git repo (if any) contains it. */
export function treeSha256(root) {
  const hash = crypto.createHash("sha256");
  for (const file of snapshotTree(root)) {
    hash.update(`${file.relPath}\0${file.sha256}\n`);
  }
  return hash.digest("hex");
}