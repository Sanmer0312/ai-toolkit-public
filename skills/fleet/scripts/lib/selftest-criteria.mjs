/**
 * selftest-criteria.mjs — dependency tracking for .sh / .gd / .mjs checkers.
 *
 *   node selftest-criteria.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeCriteria, setChecksRoot, setHarnessRoot } from "./plan-schema.mjs";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-criteria-"));
const checks = path.join(root, "checks");
fs.mkdirSync(path.join(checks, "lib"), { recursive: true });
fs.mkdirSync(path.join(root, "scripts"), { recursive: true });

fs.writeFileSync(path.join(checks, "g.sh"), "#!/usr/bin/env bash\nsource ./lib/dep.sh\necho 'RESULT: PASS'\n");
fs.writeFileSync(path.join(checks, "lib", "dep.sh"), "echo dep-v1\n");
fs.writeFileSync(path.join(checks, "g.gd"), "extends \"res://scripts/x.gd\"\nconst Y = preload(\"res://scripts/y.gd\")\n");
fs.writeFileSync(path.join(root, "scripts", "x.gd"), "extends Node\n# v1\n");
fs.writeFileSync(path.join(root, "scripts", "y.gd"), "class_name Y\n");
fs.writeFileSync(path.join(checks, "check.mjs"), "import './helper.mjs';\nconsole.log('RESULT: PASS');\n");
fs.writeFileSync(path.join(checks, "helper.mjs"), "export const v = 1;\n");

setChecksRoot(checks);
setHarnessRoot(root);

const plan = { tasks: [{ id: "T1", verify: ["g.sh", "g.gd", "check.mjs"] }] };
const sha = () => computeCriteria(plan);

const base = sha();
check("criteria baseline has no errors", base.errors.length === 0, base.errors.join("; "));
const shTree = base.entries[0]?.checker_tree_sha256?.["g.sh"];
const gdTree = base.entries[0]?.checker_tree_sha256?.["g.gd"];
check(".sh tree includes the sourced file", Boolean(shTree), String(shTree));
check(".gd tree includes the preloaded file", Boolean(gdTree), String(gdTree));

fs.appendFileSync(path.join(checks, "lib", "dep.sh"), "# changed\n");
const shChanged = sha();
check(".sh dependency change changes criteria", shChanged.sha256 !== base.sha256, shChanged.sha256.slice(0, 12));
fs.writeFileSync(path.join(checks, "lib", "dep.sh"), "echo dep-v1\n");

fs.appendFileSync(path.join(root, "scripts", "x.gd"), "# changed\n");
const gdChanged = sha();
check(".gd dependency change changes criteria", gdChanged.sha256 !== base.sha256, gdChanged.sha256.slice(0, 12));
fs.writeFileSync(path.join(root, "scripts", "x.gd"), "extends Node\n# v1\n");

fs.appendFileSync(path.join(checks, "helper.mjs"), "export const w = 2;\n");
const jsChanged = sha();
check(".mjs import change still changes criteria", jsChanged.sha256 !== base.sha256, jsChanged.sha256.slice(0, 12));
fs.writeFileSync(path.join(checks, "helper.mjs"), "export const v = 1;\n");

fs.rmSync(path.join(checks, "lib", "dep.sh"));
const missing = sha();
check(
  "missing .sh dependency is reported",
  missing.errors.some((e) => e.includes("checker_dependency_missing") && e.includes("dep.sh")),
  missing.errors.join("; "),
);

const failed = results.filter((r) => !r.ok).length;
console.log(`\nSELFTEST: ${failed === 0 ? "PASS" : "FAIL"} (${results.length - failed}/${results.length})`);
try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
process.exit(failed === 0 ? 0 : 1);