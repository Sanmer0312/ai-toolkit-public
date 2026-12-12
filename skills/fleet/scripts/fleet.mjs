#!/usr/bin/env node
/**
 * fleet.mjs — 唯一入口。
 *
 *   fleet <transport 命令> ...     new / dispatch / send / status / ready / gate / ...
 *   fleet plan <调度命令> ...      init / check / preview / approve / reject / revise / status
 *   fleet verify <run> <task> ...  clean-room checker（base...branch）
 *
 * transport 拥有工人登记表与 pi-web 会话（`.fleet/<run>/fleet.json` 与工人目录）；
 * 调度拥有 `.fleet/<run>/scheduler/`。两边不写对方的文件。
 */
import { runFleet } from "./lib/transport.mjs";
import { runPlan } from "./lib/plan-cli.mjs";
import { runVerify } from "./lib/verify-cli.mjs";
import { runTick } from "./lib/tick-cli.mjs";

const argv = process.argv.slice(2);

if (argv[0] === "plan") {
  process.exit(runPlan(argv.slice(1)));
}

if (argv[0] === "tick") {
  runTick(argv.slice(1)).then((code) => process.exit(code)).catch((error) => {
    console.error(`fleet tick: ${error?.stack || error}`);
    process.exit(1);
  });
} else if (argv[0] === "verify") {
  runVerify(argv.slice(1)).then((code) => process.exit(code)).catch((error) => {
    console.error(`fleet verify: ${error?.stack || error}`);
    process.exit(1);
  });
} else {
  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
    console.log("  fleet plan init|check|preview|approve|reject|revise|status ...");
    console.log("                                                 plan + approval; never touches pi-web");
    console.log("  fleet verify <run> <task-id> --worker <name>     clean-room checker on base...branch");
    console.log("");
  }
  runFleet(argv).then((code) => process.exit(code)).catch((error) => {
    console.error(`fleet: ${error?.stack || error}`);
    process.exit(1);
  });
}