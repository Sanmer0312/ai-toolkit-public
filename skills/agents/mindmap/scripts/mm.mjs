#!/usr/bin/env node
// mm.mjs — 对 Freeplane 的 .mm（纯 XML）做定点读写：不重排、不丢节点、写前自动快照、写后独立校验
//
//   node mm.mjs new      a.mm --from outline.md   # 大纲 → .mm（批量导入）
//   node mm.mjs tree     a.mm                     # 打印整棵树（带节点 ID）
//   node mm.mjs leaves   a.mm                     # 列出叶子节点（可补写的候选）
//   node mm.mjs slots    a.mm                     # 列出带「待补/TODO」标记的节点
//   node mm.mjs check    a.mm                     # 合法性校验（正则扫描 vs 独立 XML 解析）
//   node mm.mjs snapshot a.mm                     # 手动快照
//   node mm.mjs set      a.mm --id ID_x --text "…"   # 只替换该节点 TEXT
//   node mm.mjs add      a.mm --id ID_x --text "…"   # 给该节点加一个子节点
//   node mm.mjs snapshots a.mm                    # 列出快照
//
// set / add 会自动快照；写后校验失败则自动回滚并退出码 1。
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, statSync, copyFileSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { execFileSync } from "node:child_process";

const KEEP_SNAPSHOTS = 20;

const [cmd, file] = process.argv.slice(2);
const arg = (k) => {
  const i = process.argv.indexOf(k);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const esc = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const unesc = (s) =>
  s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// ---------- 只认 <node …> / </node>，属性扫描考虑引号 ----------
function scan(xml) {
  const nodes = [];
  const stack = [];
  const problems = [];
  const re = /<node\b|<\/node>/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[0] === "</node>") {
      const n = stack.pop();
      if (!n) problems.push(`多余的 </node> @${m.index}`);
      else n.end = m.index + 7;
      continue;
    }
    let i = m.index + 5,
      q = null;
    while (i < xml.length) {
      const c = xml[i];
      if (q) {
        if (c === q) q = null;
      } else if (c === '"' || c === "'") q = c;
      else if (c === ">") break;
      i++;
    }
    if (i >= xml.length) {
      problems.push(`未闭合的 <node 标签 @${m.index}`);
      break;
    }
    const tag = xml.slice(m.index, i + 1);
    const id = (tag.match(/\bID="([^"]*)"/) || [])[1];
    const text = (tag.match(/\bTEXT="([^"]*)"/) || [])[1];
    const node = {
      id,
      text: text === undefined ? "" : unesc(text),
      start: m.index,
      tagEnd: i + 1,
      selfClose: /\/>$/.test(tag),
      end: null,
      depth: stack.length,
    };
    if (node.selfClose) node.end = i + 1;
    else stack.push(node);
    nodes.push(node);
  }
  for (const n of stack) problems.push(`未闭合的节点 ${n.id ?? "(无 ID)"}`);
  const ids = nodes.map((n) => n.id).filter(Boolean);
  const dup = ids.filter((v, i) => ids.indexOf(v) !== i);
  if (dup.length) problems.push(`重复 ID: ${[...new Set(dup)].join(", ")}`);
  const missing = nodes.filter((n) => !n.id).length;
  if (missing) problems.push(`${missing} 个节点缺 ID="…"`);
  return { nodes, problems };
}

const load = () => {
  if (!file) {
    console.error("缺文件参数。用法: node mm.mjs <命令> <文件.mm> [...]");
    process.exit(2);
  }
  if (!existsSync(file)) {
    console.error(`没有这个文件：${file}`);
    process.exit(2);
  }
  return readFileSync(file, "utf8");
};

// ---------- 快照 ----------
const snapDir = () => join(dirname(file), ".snapshots");
function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function snapshot(label = "auto") {
  const dir = snapDir();
  mkdirSync(dir, { recursive: true });
  const dst = join(dir, `${basename(file, ".mm")}-${stamp()}-${label}.mm`);
  copyFileSync(file, dst);
  const all = readdirSync(dir)
    .filter((f) => f.endsWith(".mm"))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const old of all.slice(KEEP_SNAPSHOTS)) unlinkSync(join(dir, old.f));
  return dst;
}

// ---------- 独立校验：用系统里的 Python XML 解析器数节点 ----------
function pythonNodeCount() {
  const py = ["python", "python3", "py"].find((exe) => {
    try {
      execFileSync(exe, ["-c", "import xml.dom.minidom"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
  if (!py) return { ok: null, why: "找不到 python，跳过独立校验" };
  try {
    const out = execFileSync(
      py,
      ["-c", "import sys,xml.dom.minidom as m;print(len(m.parse(sys.argv[1]).getElementsByTagName('node')))", file],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { ok: Number(out.trim()), why: `${py} xml.dom.minidom` };
  } catch (e) {
    const first = String(e.stderr || e.message).split("\n").filter(Boolean).pop() ?? String(e.message);
    return { ok: -1, why: `独立解析失败：${first.trim()}` };
  }
}

function check(silent = false) {
  const xml = load();
  const { nodes, problems } = scan(xml);
  const py = pythonNodeCount();
  const msgs = [...problems];
  if (py.ok === -1) msgs.push(py.why);
  else if (py.ok !== null && py.ok !== nodes.length)
    msgs.push(`节点数不一致：正则扫到 ${nodes.length}，${py.why} 解析到 ${py.ok}`);
  const ok = msgs.length === 0;
  if (!silent) {
    console.log(
      `${ok ? "OK" : "FAIL"}  nodes=${nodes.length} python=${py.ok === null ? "n/a" : py.ok}  ${py.ok === null ? py.why : ""}`.trim(),
    );
    for (const m of msgs) console.log(`  ! ${m}`);
  }
  return { ok, nodes, msgs, xml };
}

// ---------- 父子关系：用于 path 与 --under ----------
function buildIndex(nodes) {
  const parent = new Map();
  const byId = new Map();
  const stack = [];
  for (const n of nodes) {
    while (stack.length && stack[stack.length - 1].depth >= n.depth) stack.pop();
    parent.set(n, stack.length ? stack[stack.length - 1] : null);
    stack.push(n);
    if (n.id) byId.set(n.id, n);
  }
  return { parent, byId };
}
function pathOf(n, parent) {
  const out = [];
  for (let c = n; c; c = parent.get(c)) out.unshift(c.text);
  return out.join(" / ");
}
function within(n, root, parent) {
  for (let c = n; c; c = parent.get(c)) if (c === root) return true;
  return false;
}

// ---------- 命令 ----------
if (cmd === "new") {
  const src = arg("--from") ?? "outline.md";
  const lines = readFileSync(src, "utf8").split(/\r?\n/);
  // 短哈希前缀：中文文件名被 \W 剥光会让多张图都生成 ID__1，这里改用稳定短哈希
  const slug = [...basename(file, ".mm")]
    .reduce((h, ch) => (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0, 7)
    .toString(36)
    .slice(0, 6);
  let h = 0,
    id = 0;
  const st = [];
  const body = [];
  for (const raw of lines) {
    if (!raw.trim() || /^```/.test(raw)) continue;
    const hm = raw.match(/^(#{1,6})\s+(.*)$/);
    const bm = raw.match(/^(\s*)[-*+]\s+(.*)$/);
    let level, text, slot = false;
    if (hm) {
      h = hm[1].length;
      level = h;
      text = hm[2];
    } else if (bm) {
      level = h + 1 + Math.floor(bm[1].replace(/\t/g, "  ").length / 2);
      text = bm[2];
      if (/^\[ \]/.test(text)) {
        slot = true;
        text = text.replace(/^\[ \]\s*/, "");
      } else text = text.replace(/^\[[xX]\]\s*/, "");
    } else continue;
    text = text.replace(/`/g, "").trim();
    if (slot) text = `待补：${text.replace(/^待补[:：]\s*/, "")}`;
    while (st.length && st[st.length - 1].level >= level) {
      body.push("  ".repeat(st.length) + "</node>");
      st.pop();
    }
    body.push(
      "  ".repeat(st.length) + `<node TEXT="${esc(text)}" ID="ID_${slug}_${++id}">`,
    );
    st.push({ level });
  }
  while (st.length) {
    body.push("  ".repeat(st.length) + "</node>");
    st.pop();
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<map version="freeplane 1.13.5">\n${body.join("\n")}\n</map>\n`;
  writeFileSync(file, xml);
  console.log(`写出 ${file}：${(xml.match(/<node\b/g) || []).length} 个节点`);
} else if (cmd === "tree" || cmd === "leaves" || cmd === "slots" || cmd === "path") {
  const { nodes } = scan(load());
  const { parent, byId } = buildIndex(nodes);
  const underId = arg("--under");
  let root = null;
  if (underId) {
    root = byId.get(underId);
    if (!root) {
      console.error(`找不到 --under 的 ID=${underId}（先 mm tree 看一眼）`);
      process.exit(2);
    }
  }
  const scoped = root ? nodes.filter((n) => within(n, root, parent)) : nodes;
  const isParent = new Set(scoped.map((n) => parent.get(n)).filter(Boolean));
  const offset = root ? root.depth : 0;

  if (cmd === "tree") {
    for (const n of scoped) {
      const badge = /^(待补|TODO)/.test(n.text) ? " ⬜" : "";
      console.log(`${"  ".repeat(n.depth - offset)}- ${n.text}${badge}  [${n.id}]`);
    }
  } else if (cmd === "leaves") {
    const leaves = scoped.filter((n) => !isParent.has(n));
    console.log(
      leaves.length
        ? leaves.map((n) => `${n.depth - offset}\t${n.id}\t${n.text}`).join("\n")
        : "没有叶子节点",
    );
  } else if (cmd === "slots") {
    const s = scoped.filter((n) => /^(待补|TODO)/.test(n.text));
    console.log(s.length ? s.map((n) => `${n.id}\t${n.text}`).join("\n") : "没有待填节点");
  } else {
    console.log(scoped.map((n) => `${pathOf(n, parent)}\t${n.id}`).join("\n"));
  }
} else if (cmd === "check") {
  process.exit(check().ok ? 0 : 1);
} else if (cmd === "snapshot") {
  console.log("快照 → " + snapshot("manual"));
} else if (cmd === "snapshots") {
  const dir = snapDir();
  if (!existsSync(dir)) console.log("还没有快照");
  else
    console.log(
      readdirSync(dir)
        .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
        .map((o) => `${new Date(o.t).toLocaleString("zh-CN", { hour12: false })}  ${o.f}`)
        .join("\n"),
    );
} else if (cmd === "set" || cmd === "add") {
  const pre = check(true);
  if (!pre.ok) {
    console.log("拒绝写入：文件本来就有问题");
    for (const m of pre.msgs) console.log(`  ! ${m}`);
    process.exit(1);
  }
  const xml = pre.xml;
  const id = arg("--id");
  const text = arg("--text");
  if (!id || text === undefined) {
    console.error("需要 --id 与 --text");
    process.exit(2);
  }
  const target = pre.nodes.find((n) => n.id === id);
  if (!target) {
    console.error(`找不到 ID=${id}（先 mm tree 看一眼）`);
    process.exit(2);
  }
  const snap = snapshot(cmd);
  let out;
  if (cmd === "set") {
    const tag = xml.slice(target.start, target.tagEnd);
    const newTag = /\bTEXT="/.test(tag)
      ? tag.replace(/\bTEXT="[^"]*"/, `TEXT="${esc(text)}"`)
      : tag.replace(/<node\b/, `<node TEXT="${esc(text)}"`);
    out = xml.slice(0, target.start) + newTag + xml.slice(target.tagEnd);
  } else {
    const lineStart = xml.lastIndexOf("\n", target.start) + 1;
    const indent = xml.slice(lineStart, target.start).match(/^[ \t]*/)[0];
    const childIndent = indent + "  ";
    const child = `<node TEXT="${esc(text)}" ID="ID_${Date.now().toString(36)}"/>`;
    const openTag = xml.slice(target.start, target.tagEnd);
    if (target.selfClose) {
      const region = openTag.replace(/\s*\/>$/, ">") + "\n" + childIndent + child + "\n" + indent + "</node>";
      out = xml.slice(0, target.start) + region + xml.slice(target.tagEnd);
    } else {
      const close = target.end - 7;
      const inner = xml.slice(target.tagEnd, close).replace(/\s+$/, "");
      const region =
        xml.slice(target.start, target.tagEnd) +
        (inner ? inner + "\n" : "\n") +
        childIndent +
        child +
        "\n" +
        indent +
        "</node>";
      out = xml.slice(0, target.start) + region + xml.slice(target.end);
    }
  }
  writeFileSync(file, out);
  const post = check();
  if (!post.ok) {
    copyFileSync(snap, file);
    console.log(`写后校验失败，已回滚到 ${snap}`);
    process.exit(1);
  }
  console.log(`${cmd === "set" ? "改文字" : "加子节点"} → ${id} : ${text}  (快照 ${snap})`);
} else {
  console.log("用法: node mm.mjs {new|tree|leaves|slots|path|check|snapshot|snapshots|set|add} file.mm [--under ID_x] [...]");
  process.exit(2);
}