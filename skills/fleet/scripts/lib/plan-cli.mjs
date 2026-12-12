#!/usr/bin/env node
/**
 * plan-cli.mjs — `fleet plan` 的实现（init / check / preview / approve / revise）。
 *
 * 这一步只做「计划与审批」，不派活、不合并。所有路径都以仓库根的
 * `.fleet/<run>/scheduler/` 为家；transport 的 fleet.json 与工人目录不在这里。
 *
 * 用法：
 *   fleet plan init <run> --plan <file> [--force]
 *   fleet plan check <run> [--contract-only]
 *   fleet plan preview <run>
 *   fleet plan approve <run> --scope plan|expansion --by <who> [--preview-sha256 h] [--criteria-sha256 h] [--plan-sha256 h]
 *   fleet plan reject <run> --scope plan --by <who> --reason <text>
 *   fleet plan revise <run> --reason <text> [--by <who>]
 *   fleet plan status <run>
 *
 * 公共参数：--repo <dir>（默认当前仓库根）、--checks <dir>（默认 <repo>/.fleet/checks）
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runPaths } from "./state.mjs";
import { checkPlan, initRun, recordDecision, revisePlan, writePreview } from "./plan.mjs";
import { setChecksRoot, setGodotRoot, setHarnessRoot } from "./plan-schema.mjs";

const HEX64 = /^[a-f0-9]{64}$/;

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[key] = true;
      else { flags[key] = next; i += 1; }
    } else positional.push(arg);
  }
  return { flags, positional };
}

function repoRoot(flags) {
  if (typeof flags.repo === "string") return path.resolve(flags.repo);
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true });
  if (result.status === 0 && result.stdout.trim()) return path.resolve(result.stdout.trim());
  return process.cwd();
}

function usage() {
  console.log(`usage:
  fleet plan init <run> --plan <file> [--force] [--repo <dir>] [--checks <dir>]
  fleet plan check <run> [--contract-only]
  fleet plan preview <run>
  fleet plan approve <run> --scope plan|expansion --by <who> [--preview-sha256 h] [--criteria-sha256 h] [--plan-sha256 h]
  fleet plan reject <run> --scope plan --by <who> --reason <text>
  fleet plan revise <run> --reason <text> [--by <who>]
  fleet plan status <run>`);
}

function reportErrors(errors) {
  for (const error of errors) console.log(`- ${error}`);
}

export function runPlan(argv) {
  const { flags, positional } = parseArgs(argv);
  if (flags.help || positional.length === 0) { usage(); return positional.length === 0 ? 3 : 0; }

  const command = positional[0];
  const run = positional[1];

  const root = repoRoot(flags);
  const fleetDir = path.join(root, ".fleet");
  setHarnessRoot(root);
  setChecksRoot(typeof flags.checks === "string" ? flags.checks : path.join(fleetDir, "checks"));
  if (typeof flags["godot-root"] === "string") setGodotRoot(flags["godot-root"]);

  if (!run) { usage(); return 3; }
  const paths = runPaths(fleetDir, run);

  if (command === "init") {
    if (typeof flags.plan !== "string") { console.log("init needs --plan <file>"); return 3; }
    const result = initRun({ root: fleetDir, run, planFile: path.resolve(flags.plan), force: flags.force === true });
    if (!result.ok) { console.log("INIT: FAIL"); reportErrors(result.errors); return 2; }
    console.log(`INIT: ok ${path.relative(root, result.planPath)}`);
    if (result.gateErrors?.length) { console.log("gate (expected closed before approval):"); reportErrors(result.gateErrors); }
    return 0;
  }

  if (command === "check") {
    let result;
    try {
      result = checkPlan({ root: fleetDir, run, contractOnly: flags["contract-only"] === true });
    } catch (error) {
      console.log(`CHECK: FAIL ${error.message}`);
      return 2;
    }
    if (result.errors.length === 0) {
      console.log(`CHECK: PASS plan_sha256=${result.planSha256.slice(0, 16)} criteria_sha256=${result.criteria.sha256.slice(0, 16)}`);
    } else {
      console.log("CHECK: FAIL");
      reportErrors(result.errors);
    }
    // 审批闸与计划检查分开报：未审批时 plan --check 仍然是 PASS，但 gate 必须是 closed。
    const gateLabel = result.gate ? (result.gateErrors.length ? "closed" : "open") : "no-approvals";
    console.log(`GATE: ${gateLabel}`);
    if (result.gateErrors.length) reportErrors(result.gateErrors);
    return result.errors.length === 0 ? 0 : 2;
  }

  if (command === "preview") {
    const result = writePreview({ root: fleetDir, run });
    if (!result.ok) { console.log("PREVIEW: FAIL"); reportErrors(result.errors); return 2; }
    console.log(`PREVIEW: ${path.relative(root, result.previewPath)}`);
    console.log(`preview_sha256  ${result.previewSha256}`);
    console.log(`criteria_sha256 ${result.criteriaSha256}`);
    console.log(`plan_sha256     ${result.planSha256}`);
    return 0;
  }

  if (command === "approve" || command === "reject") {
    const scope = typeof flags.scope === "string" ? flags.scope : "plan";
    const by = typeof flags.by === "string" ? flags.by : "";
    const expect = {};
    for (const key of ["preview-sha256", "criteria-sha256", "plan-sha256"]) {
      const value = flags[key];
      if (value === undefined) continue;
      if (value === true || !HEX64.test(value)) { console.log(`--${key} 必须是 64 位小写 hex`); return 3; }
      expect[key.replace(/-/g, "_")] = value;
    }
    const result = recordDecision({
      root: fleetDir, run, scope,
      decision: command === "approve" ? "approve" : "reject",
      by, expect,
      reason: typeof flags.reason === "string" ? flags.reason : null,
    });
    if (!result.ok) { console.log(`${command.toUpperCase()}: FAIL`); reportErrors(result.errors); return 2; }
    console.log(`${command.toUpperCase()}: ok revision=${result.decision.revision} scope=${scope} by=${result.decision.by}`);
    return 0;
  }

  if (command === "revise") {
    if (typeof flags.reason !== "string") { console.log("revise needs --reason <text>"); return 3; }
    const result = revisePlan({ root: fleetDir, run, reason: flags.reason, by: typeof flags.by === "string" ? flags.by : null });
    if (!result.ok) { console.log("REVISE: FAIL"); reportErrors(result.errors); return 2; }
    console.log(`REVISE: r${result.from} -> r${result.to}`);
    return 0;
  }

  if (command === "status") {
    if (!fs.existsSync(paths.planPath)) { console.log(`no plan at ${path.relative(root, paths.planPath)}`); return 2; }
    const plan = JSON.parse(fs.readFileSync(paths.planPath, "utf8"));
    const state = fs.existsSync(paths.statePath) ? JSON.parse(fs.readFileSync(paths.statePath, "utf8")) : null;
    const approvals = fs.existsSync(paths.approvalsPath) ? JSON.parse(fs.readFileSync(paths.approvalsPath, "utf8")) : null;
    console.log(`run=${run} revision=${plan.revision} tasks=${plan.tasks?.length ?? 0} max_workers=${plan.max_workers}`);
    console.log(`run_state=${state?.run_state ?? "(no state)"} reason=${state?.run_reason_code ?? "-"}`);
    const decisions = Array.isArray(approvals?.decisions) ? approvals.decisions : [];
    const latest = decisions.filter((d) => d?.revision === plan.revision);
    console.log(`approvals: ${latest.length ? latest.map((d) => `${d.scope}=${d.decision}@r${d.revision}`).join(", ") : "(none for this revision)"}`);
    return 0;
  }

  usage();
  return 3;
}
