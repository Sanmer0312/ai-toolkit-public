/**
 * claude-skill-alias — Claude Code short command names for pi.
 *
 * Typing `/next-step` (the name the workflow's own text uses) produces the same
 * skill block `/skill:next-step` would: this extension expands SKILL.md itself —
 * `${CLAUDE_SKILL_DIR}`, `${CLAUDE_PROJECT_DIR}`, `$ARGUMENTS` / `$1..$9`,
 * `` !`cmd` `` spans, and allowed-tools scoping.
 *
 * Why an `input` transform and our own expansion, not a rewrite to `/skill:name`?
 * pi loads package extensions (pi-code) before user extensions, so by the time a
 * rewrite lands pi-code's input handler has already run and its span expansion
 * would be skipped. Expanding here is independent of load order. A registered
 * command was tried first, but calling `pi.sendUserMessage` from a command handler
 * replaced the session context mid-turn.
 *
 * Divergences from pi-code's `/skill:` path: no `@file` inlining, no
 * `context: fork`, and no autocomplete for the short name. Those stay on
 * `/skill:name`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** pi's own command names; a skill with one of these names must not shadow it. */
const PI_COMMANDS = new Set([
  "settings", "model", "thinking", "scoped-models", "login", "logout", "llama",
  "new", "resume", "name", "session", "tree", "fork", "clone", "compact",
  "import", "copy", "export", "share", "bug", "trust", "mcp", "reload",
  "hotkeys", "changelog", "quit",
]);

const TOOL_MAP: Record<string, string | null> = {
  read: "read", write: "write", edit: "edit", bash: "bash", powershell: "powershell",
  grep: "grep", glob: "find", ls: "ls", webfetch: "web_fetch", websearch: "web_search",
  agent: "subagent", task: "subagent", askuserquestion: "question",
  exitplanmode: "plan_mode_complete", skill: "slash_command", slashcommand: "slash_command",
  todowrite: "todo", todoread: "todo", taskcreate: "todo", taskget: "todo",
  tasklist: "todo", taskupdate: "todo", notebookedit: null,
};

interface Skill {
  name: string;
  file: string;
  dir: string;
}

/** Nearest ancestor holding `.claude/skills` (or `project.yaml`), else cwd. */
function findProjectRoot(start: string): string {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".claude", "skills")) || fs.existsSync(path.join(dir, "project.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start);
    dir = parent;
  }
}

function frontmatter(content: string): { fm: Record<string, string>; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { fm: {}, body: content };
  const fm: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (m) fm[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return { fm, body: content.slice(match[0].length) };
}

function discoverSkills(root: string): Map<string, Skill> {
  const base = path.join(root, ".claude", "skills");
  const skills = new Map<string, Skill>();
  if (!fs.existsSync(base)) return skills;
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(base, entry.name, "SKILL.md");
    if (!fs.existsSync(file)) continue;
    const { fm } = frontmatter(fs.readFileSync(file, "utf-8"));
    const name = (fm.name || entry.name).trim();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || PI_COMMANDS.has(name)) continue;
    skills.set(name, { name, file, dir: path.dirname(file) });
  }
  return skills;
}

/** Split a comma-separated list without breaking on commas inside `Bash(...)`. */
function splitTopLevel(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function mapTools(value: string, available: Set<string>): string[] {
  const mapped = new Set<string>();
  for (const entry of splitTopLevel(value)) {
    if (!entry) continue;
    const base = entry.replace(/\(.*$/, "").trim().toLowerCase();
    const tool = TOOL_MAP[base];
    if (tool && available.has(tool)) mapped.add(tool);
  }
  return [...mapped];
}

function splitArgs(args: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(args))) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

function substitute(text: string, skillDir: string, root: string, args: string): string {
  const argv = splitArgs(args);
  return text
    .replace(/\$\{CLAUDE_SKILL_DIR\}/g, skillDir)
    .replace(/\$\{CLAUDE_PROJECT_DIR\}/g, root)
    .replace(/\$\{CLAUDE_SESSION_ID\}/g, "")
    .replace(/\$\{@:-([^}]*)\}/g, (_m, d) => (args.trim() ? args : d))
    .replace(/\$\{(\d+):-([^}]*)\}/g, (_m, i, d) => argv[Number(i) - 1] ?? d)
    .replace(/\$@|\$ARGUMENTS/g, args)
    .replace(/\$\{(\d+)\}/g, (_m, i) => argv[Number(i) - 1] ?? "")
    .replace(/\$(\d)\b/g, (_m, i) => argv[Number(i) - 1] ?? "");
}

export default function skillAlias(pi: ExtensionAPI) {
  const root = findProjectRoot(process.cwd());
  const skills = discoverSkills(root);

  let previousTools: string[] | undefined;
  pi.on("agent_settled", () => {
    if (!previousTools) return;
    pi.setActiveTools(previousTools);
    previousTools = undefined;
  });

  pi.on("input", async (event, ctx: ExtensionContext) => {
    if (event.source === "extension") return;
    const text = event.text.trimStart();
    if (!text.startsWith("/") || text.startsWith("/skill:")) return;
    const match = text.match(/^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/);
    if (!match) return;
    const skill = skills.get(match[1]);
    if (!skill) return;
    // The spans run shell, so never expand a repository the user has not trusted.
    if (ctx.isProjectTrusted?.() !== true) {
      ctx.ui.notify(`/${skill.name}: this project is not trusted; approve it with /trust first.`, "warning");
      return;
    }

    const args = match[2] ?? "";
    const { fm, body } = frontmatter(fs.readFileSync(skill.file, "utf-8"));
    const lines = substitute(body, skill.dir, root, args).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const span = lines[i].trim().match(/^!`([\s\S]*)`$/);
      if (!span) continue;
      try {
        const result = await pi.exec("bash", ["-c", span[1]], { cwd: root, timeout: 15_000, signal: ctx.signal });
        lines[i] = result.stdout.trim();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`/${skill.name}: injected command failed: ${message}`, "error");
        return { action: "handled" as const };
      }
    }

    const available = new Set(pi.getAllTools().map((tool) => tool.name));
    const allowed = fm["allowed-tools"] ? mapTools(fm["allowed-tools"], available) : [];
    const denied = fm["disallowed-tools"] ? mapTools(fm["disallowed-tools"], available) : [];
    if (allowed.length > 0 || denied.length > 0) {
      const current = pi.getActiveTools();
      const scoped = allowed.length > 0 ? allowed.filter((tool) => current.includes(tool)) : current;
      const next = (scoped.length > 0 ? scoped : current).filter((tool) => !denied.includes(tool));
      if (next.length > 0 && next.length !== current.length) {
        previousTools = current;
        pi.setActiveTools([...new Set(next)]);
      }
    }

    return {
      action: "transform" as const,
      text: `<skill name="${skill.name}" location="${skill.file}">\nReferences are relative to ${skill.dir}.\n\n${lines.join("\n")}\n</skill>`,
    };
  });
}
