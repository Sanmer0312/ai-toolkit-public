// One-off: rebuild the pi-session-search FTS index through its own worker,
// using the same IndexOptions the extension passes (index.ts:306-315).
const { Worker } = require("node:worker_threads");
const path = require("node:path");

const HOME = process.env.USERPROFILE;
const workerFile = path.join(
  HOME, ".pi", "agent", "npm", "node_modules", "pi-session-search", "dist", "index-worker.js",
);

const options = {
  indexDir: path.join(HOME, ".pi", "session-search", "index"),
  extraSessionDirs: [],
  extraArchiveDirs: [],
  sessionDir: path.join(HOME, ".pi", "agent", "sessions"),
  archiveDir: path.join(HOME, ".pi", "agent", "sessions-archive"),
};

console.log("workerFile =", workerFile);
console.log("indexDir   =", options.indexDir);
console.log("sessionDir =", options.sessionDir);
console.log("archiveDir =", options.archiveDir);

const w = new Worker(workerFile, { workerData: options, stdout: true, stderr: true });
w.stdout.resume();
w.stderr.on("data", (d) => process.stderr.write(d));

let nextId = 1;
const pending = new Map();

w.on("message", (m) => {
  const p = pending.get(m.id);
  if (!p) return;
  if (m.type === "progress") {
    if (Date.now() - p.last > 5000) {
      p.last = Date.now();
      console.log("progress:", m.msg);
    }
  } else if (m.type === "notice") {
    console.log("notice:", m.msg);
  } else {
    pending.delete(m.id);
    if (m.type === "result") p.resolve(m.value);
    else p.reject(new Error(m.message));
  }
});
w.on("error", (e) => {
  console.error("worker error:", e.message);
  process.exit(1);
});

const call = (op, args = []) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, last: 0 });
    w.postMessage({ id, op, args });
  });

(async () => {
  const op = process.argv[2] === "sync" ? "sync" : "rebuild";
  const t0 = Date.now();
  console.log("load ->", await call("load"));
  const r = await call(op);
  const size = await call("size");
  console.log(op, "->", JSON.stringify(r), "size =", size, "secs =", ((Date.now() - t0) / 1000).toFixed(2));
  await w.terminate();
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
