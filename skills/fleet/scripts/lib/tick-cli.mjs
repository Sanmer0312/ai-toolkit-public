/**
 * tick-cli.mjs — `fleet tick <run> [--merge] [--rollback]`.
 *
 * One step, then exit. It advances work that was already dispatched; it never
 * creates a session (dispatch stays an explicit command).
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { tickOnce } from "./tick.mjs";
import { setChecksRoot, setHarnessRoot } from "./plan-schema.mjs";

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
  const explicit = typeof flags.repo === "string" ? flags.repo : (typeof flags.root === "string" ? flags.root : null);
  if (explicit) return path.resolve(explicit);
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true });
  if (result.status === 0 && result.stdout.trim()) return path.resolve(result.stdout.trim());
  return process.cwd();
}

export async function runTick(argv) {
  const { flags, positional } = parseArgs(argv);
  const run = positional[0];
  if (!run) {
    console.log("usage: fleet tick <run> [--merge] [--rollback] [--repo <dir>] [--checks <dir>] [--json]");
    return 3;
  }
  const root = repoRoot(flags);
  const fleetDir = path.join(root, ".fleet");
  setHarnessRoot(root);
  setChecksRoot(typeof flags.checks === "string" ? flags.checks : path.join(fleetDir, "checks"));

  let result;
  try {
    result = await tickOnce({
      fleetDir, repo: root, run,
      merge: flags.merge === true,
      rollback: flags.rollback === true,
      checksRoot: typeof flags.checks === "string" ? flags.checks : path.join(fleetDir, "checks"),
    });
  } catch (error) {
    console.log(`TICK: FAIL ${error?.message || error}`);
    return 1;
  }

  if (flags.json === true) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (!result.ok) {
      console.log(`TICK: gate closed (${result.reason})`);
      for (const error of result.errors ?? []) console.log(`- ${error}`);
    } else {
      console.log(`TICK: ok run_state=${result.runState}`);
      for (const task of result.tasks) console.log(`  ${task.id}  ${task.state}  attempt=${task.attempt}  verify=${task.verify ?? "-"}`);
      for (const change of result.transitions) console.log(`  ${change.id}: ${change.from} -> ${change.to}${change.detail ? ` (${change.detail})` : ""}`);
    }
  }
  return result.ok ? 0 : 7;
}