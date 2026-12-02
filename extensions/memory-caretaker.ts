/**
 * memory-caretaker — 记忆到点提醒整理（只提醒，不调模型、不改文件）
 *
 * 为什么需要它：pi-code 的 `memory` 扩展只做「存储 + 每轮注入 + save/read/delete/list」，
 * 没有上游 Claude Code 的 autoDream 那一层（三闸 → fork 子代理 → 合并/剪枝）。
 * 于是记忆只增不减：同题重复、瞬时状态被写成事实、依赖「当前版本」的字面值都会留下来，
 * 直到索引撞上 200 行 / 25 KB 的注入上限才被迫处理。
 *
 * 为什么只提醒不改写：ETH/SRI 对 AGENTS.md 的对照实验（arXiv 2602.11988）显示，
 * 模型写的 context file 不提高成功率、反而增加 20%+ 成本；删记忆是不可逆动作，
 * 交给一次有人在场的人工整理更合适。这也与 `pi-memory-care` 的克制设计一致。
 *
 * 触发（每条 store 独立判定，两个条件任一成立就提醒一次）：
 *   - 条目数 > MAX_ENTRIES（40）
 *   - 条目数 > MIN_ENTRIES_FOR_STALENESS（12）且索引 STALE_DAYS（60）天未变更
 * 索引的 mtime 只当作「最后一次写入」的证据，不宣称它等于「上次整理」。
 *
 * 调试：MEMORY_CARETAKER_DEBUG=1 时把扫描结果打到 stderr（只用于验证扩展真的跑了）。
 * 关掉：删掉这个文件，或给 env 加 MEMORY_CARETAKER=off。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";

const MAX_ENTRIES = 40;
const MIN_ENTRIES_FOR_STALENESS = 12;
const STALE_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

const DEBUG = process.env.MEMORY_CARETAKER_DEBUG === "1";

interface StoreState {
  store: string;
  entries: number;
  ageDays: number;
  reasons: string[];
}

/** 一条 store 的判定：条目数 + 索引最后写入距今的天数。纯函数，方便单测与调试。 */
function inspectStore(storeDir: string, now: number): StoreState | null {
  const index = path.join(storeDir, "MEMORY.md");
  let text: string;
  let mtimeMs: number;
  try {
    text = fs.readFileSync(index, "utf-8");
    mtimeMs = fs.statSync(index).mtimeMs;
  } catch {
    return null;
  }
  const entries = text.split(/\r?\n/).filter((line) => line.startsWith("- [")).length;
  const ageDays = Math.max(0, Math.floor((now - mtimeMs) / DAY_MS));
  const reasons: string[] = [];
  if (entries > MAX_ENTRIES) reasons.push(`${entries} 条（上限 ${MAX_ENTRIES}）`);
  if (entries > MIN_ENTRIES_FOR_STALENESS && ageDays > STALE_DAYS) {
    reasons.push(`索引 ${ageDays} 天未变更（阈值 ${STALE_DAYS}）`);
  }
  return { store: path.basename(storeDir), entries, ageDays, reasons };
}

/** 扫 `~/.pi/agent/memory/*`，返回需要整理的 store。 */
function dueStores(now: number): StoreState[] {
  const root = path.join(getAgentDir(), "memory");
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out: StoreState[] = [];
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const state = inspectStore(dir, now);
    if (state && state.reasons.length > 0) out.push(state);
  }
  return out;
}

export default function memoryCaretaker(pi: ExtensionAPI): void {
  // 子代理进程同样会加载扩展；提醒属于主会话。
  if (process.env.PI_CODE_SUBAGENT) return;

  pi.on("session_start", (_event, ctx) => {
    if (process.env.MEMORY_CARETAKER === "off") return;
    try {
      const due = dueStores(Date.now());
      if (DEBUG) {
        console.error(`[memory-caretaker] due=${due.length} ${JSON.stringify(due)}`);
      }
      if (due.length === 0) return;
      const lines = due.map((s) => `  ${s.store} — ${s.reasons.join("；")}`);
      ctx.ui.notify(
        [
          "记忆整理到期（只提醒，不改文件）：",
          ...lines,
          "做一次合并/删除，然后改这条 store 的 MEMORY.md；判据见 memory-caretaker.ts 顶部注释。",
        ].join("\n"),
        "info",
      );
    } catch {
      // 这个钩子跑在会话启动路径上：任何异常都不该挡住会话。
    }
  });
}
