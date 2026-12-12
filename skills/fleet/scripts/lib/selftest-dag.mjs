/**
 * selftest-dag.mjs — ready set, concurrency cap, and write-scope conflicts.
 *
 *   node selftest-dag.mjs
 */
import { inFlightTaskIds, layers, pickDispatch, readyTaskIds } from "./dag.mjs";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const task = (id, deps = [], paths = [`src/${id}/**`]) => ({ id, deps, paths });

const chain = { max_workers: 1, tasks: [task("A"), task("B", ["A"]), task("C", ["B"])] };
const chainLayers = layers(chain);
check("layers: A→B→C is three levels", JSON.stringify(chainLayers.layers) === JSON.stringify([["A"], ["B"], ["C"]]), JSON.stringify(chainLayers.layers));

const cycle = { max_workers: 1, tasks: [task("X", ["Y"]), task("Y", ["X"])] };
const cycleLayers = layers(cycle);
check("layers: cycle leaves both unresolved", JSON.stringify(cycleLayers.unresolved) === JSON.stringify(["X", "Y"]), JSON.stringify(cycleLayers.unresolved));

const state = {
  tasks: {
    A: { state: "accepted" },
    B: { state: "pending" },
    C: { state: "pending" },
  },
};
check("ready: only the task whose deps are accepted", JSON.stringify(readyTaskIds(chain, state)) === JSON.stringify(["B"]), JSON.stringify(readyTaskIds(chain, state)));

const parallel = {
  max_workers: 2,
  tasks: [task("A", [], ["src/a/**"]), task("B", [], ["src/b/**"])],
};
const picks2 = pickDispatch(parallel, { tasks: { A: { state: "pending" }, B: { state: "pending" } } });
check("pick: two disjoint tasks fill two slots", picks2.picks.length === 2, `${picks2.picks.length} picked`);

const overlap = {
  max_workers: 2,
  tasks: [task("A", [], ["src/**"]), task("B", [], ["src/b/**"])],
};
const picksOverlap = pickDispatch(overlap, { tasks: { A: { state: "pending" }, B: { state: "pending" } } });
check(
  "pick: overlapping scopes do not run together",
  picksOverlap.picks.length === 1 && picksOverlap.skipped.length === 1,
  `picked=${picksOverlap.picks.length} skipped=${picksOverlap.skipped.length}`,
);

const serial = { ...overlap, max_workers: 1 };
const picksSerial = pickDispatch(serial, { tasks: { A: { state: "pending" }, B: { state: "pending" } } });
check("pick: serial plan ignores scope overlap", picksSerial.picks.length === 1 && picksSerial.skipped.length === 0, `picked=${picksSerial.picks.length}`);

check(
  "in-flight: dispatched/verified count, accepted does not",
  JSON.stringify(inFlightTaskIds({ tasks: { A: { state: "dispatched" }, B: { state: "verified" }, C: { state: "accepted" } } })) === JSON.stringify(["A", "B"]),
  JSON.stringify(inFlightTaskIds({ tasks: { A: { state: "dispatched" }, B: { state: "verified" }, C: { state: "accepted" } } })),
);

const failed = results.filter((r) => !r.ok).length;
console.log(`\nSELFTEST: ${failed === 0 ? "PASS" : "FAIL"} (${results.length - failed}/${results.length})`);
process.exit(failed === 0 ? 0 : 1);