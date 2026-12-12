#!/usr/bin/env node
// mm.mjs — 对 Freeplane 的 .mm（纯 XML）做定点读写：不重排、不丢节点、写前自动快照、写后独立校验
//
//   node mm.mjs new      a.mm --from outline.md   # 大纲 → .mm（批量导入）
//   node mm.mjs tree     a.mm                     # 打印整棵树（带节点 ID）
//   node mm.mjs path     a.mm                     # 全路径（祖先链 / …）+ ID
//   node mm.mjs links    a.mm                     # 节点链接清单 + 断链校验
//   node mm.mjs stat     a.mm                     # 形状体检：深度/节点数/占位/重复兄弟
//   node mm.mjs lint     a.mm --need "职责,输入输出" --at 2   # 契约校验：该层节点子类是否齐
//   node mm.mjs leaves   a.mm                     # 列出叶子节点（可补写的候选）
//   node mm.mjs slots    a.mm                     # 列出带「待补/TODO」标记的节点
//   node mm.mjs check    a.mm                     # 合法性校验（正则扫描 vs 独立 XML 解析）
//   node mm.mjs snapshot a.mm                     # 手动快照
//   node mm.mjs set      a.mm --id ID_x --text "…"   # 只替换该节点 TEXT
//   node mm.mjs add      a.mm --id ID_x --text "…"   # 给该节点加一个子节点
//   node mm.mjs attr     a.mm --id ID_x [--name sys] [--value 40] [--rm]
//                                                   # 读/写/删节点自己的 <attribute>（不动子节点）
//   node mm.mjs snapshots a.mm                    # 列出快照
//
// set / add 会自动快照；写后校验失败则自动回滚并退出码 1。
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, statSync, copyFileSync } from "node:fs";
import { dirname, join, basename, resolve, isAbsolute } from "node:path";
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
    const link = (tag.match(/\bLINK="([^"]*)"/) || [])[1];
    const node = {
      id,
      text: text === undefined ? "" : unesc(text),
      link: link === undefined ? null : unesc(link),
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

// ---------- 节点自有属性：只认直接子元素 <attribute>，嵌套节点里的不算 ----------
function ownSegments(n, nodes) {
  const i = nodes.indexOf(n);
  let first = null;
  let last = null;
  for (let k = i + 1; k < nodes.length; k++) {
    if (nodes[k].depth <= n.depth) break;
    if (first === null) first = nodes[k].start;
    last = nodes[k].end ?? nodes[k].tagEnd;
  }
  const close = n.end - 7;
  if (first === null) return [[n.tagEnd, close]];
  const segs = [[n.tagEnd, first]];
  if (last !== null && last < close) segs.push([last, close]);
  return segs;
}

function attrTags(seg, xml) {
  const out = [];
  let i = seg[0];
  const end = seg[1];
  while (i < end) {
    const s = xml.indexOf("<attribute", i);
    if (s < 0 || s >= end) break;
    if (xml[s + 10] && !/[\s/>]/.test(xml[s + 10])) {
      i = s + 10;
      continue;
    }
    let j = s + 10;
    let q = null;
    while (j < end) {
      const c = xml[j];
      if (q) {
        if (c === q) q = null;
      } else if (c === '"' || c === "'") q = c;
      else if (c === ">") break;
      j++;
    }
    if (j >= end) break;
    let e = j + 1;
    if (xml[j - 1] !== "/") {
      const close = xml.indexOf("</attribute>", j);
      if (close < 0 || close >= end) break;
      e = close + "</attribute>".length;
    }
    out.push({ start: s, end: e, tag: xml.slice(s, e) });
    i = e;
  }
  return out;
}

const attrNameOf = (t) => (t.match(/\bNAME="([^"]*)"/) || [])[1];
const attrValueOf = (t) => (t.match(/\bVALUE="([^"]*)"/) || [])[1];

// ---------- 命令 ----------
if (cmd === "new") {
  const src = arg("--from") ?? "outline.md";
  const force = process.argv.includes("--force");
  if (existsSync(file) && !force) {
    console.error(`${file} 已存在，拒绝覆盖。`);
    console.error(`重建会重新生成全部节点 ID，其它图指向本图的链接（file:…#ID_x）会全部失效。`);
    console.error(`确实要重建：先导出旧图或改名，或加 --force（覆盖前自动快照）。`);
    process.exit(1);
  }
  if (existsSync(file)) console.log(`覆盖前快照 → ${snapshot("new-force")}`);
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
} else if (cmd === "links") {
  const { nodes } = scan(load());
  const withLinks = nodes.filter((n) => n.link);
  if (!withLinks.length) {
    console.log("没有节点链接（LINK=…）");
  } else {
    let broken = 0;
    for (const n of withLinks) {
      const raw = n.link.trim();
      let status;
      if (/^(https?:|mailto:|ftp:)/i.test(raw)) {
        status = "外部链接（跳过校验）";
      } else {
        const hash = raw.lastIndexOf("#");
        const rawPath = hash > 0 ? raw.slice(0, hash) : raw;
        const targetId = hash > 0 ? raw.slice(hash + 1) : null;
        let p = decodeURIComponent(rawPath.replace(/^file:\/*/, ""));
        if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
        const abs = !p ? file : isAbsolute(p) ? p : resolve(dirname(file), p);
        if (!existsSync(abs)) {
          status = `断链：文件不存在 ${abs}`;
          broken++;
        } else if (targetId) {
          const target = scan(readFileSync(abs, "utf8")).nodes;
          if (target.some((x) => x.id === targetId)) status = `OK → ${basename(abs)}#${targetId}`;
          else {
            status = `断链：${basename(abs)} 里没有 ${targetId}`;
            broken++;
          }
        } else {
          status = `OK → ${basename(abs)}（无节点锚点）`;
        }
      }
      console.log(`${n.id}\t${n.text}\t${raw}\t${status}`);
    }
    if (broken) {
      console.log(`\n${broken} 条断链`);
      process.exitCode = 1;
    }
  }
} else if (cmd === "stat") {
  const { nodes } = scan(load());
  const { parent } = buildIndex(nodes);
  const maxDepth = Number(arg("--max-depth") ?? 5);
  const maxNodes = Number(arg("--max-nodes") ?? 120);
  const isParent = new Set(nodes.map((n) => parent.get(n)).filter(Boolean));
  const root = nodes[0];
  const branches = nodes.filter((n) => parent.get(n) === root).length;
  const leaves = nodes.filter((n) => !isParent.has(n));
  const maxD = Math.max(...nodes.map((n) => n.depth));
  const deep = nodes.filter((n) => n.depth > maxDepth);
  const empty = nodes.filter((n) => !n.text.trim());
  const dots = nodes.filter((n) => /^([.\u2026]{2,}|\u2026)$/.test(n.text.trim()));
  const todo = nodes.filter((n) => /^(\u5f85\u8865|TODO)/.test(n.text));
  const seen = new Map();
  for (const n of nodes) {
    const p = parent.get(n);
    if (!p) continue;
    const key = `${p.id}\u0000${n.text}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const dupSib = [...seen.entries()].filter(([, c]) => c > 1);
  console.log(`\u8282\u70b9 ${nodes.length}  \u53f6\u5b50 ${leaves.length}  \u4e00\u7ea7\u5206\u652f ${branches}  \u6df1\u5ea6 1..${maxD + 1}`);
  if (nodes.length > maxNodes) console.log(`! \u8282\u70b9\u8d85\u9884\u7b97\uff08>${maxNodes}\uff09`);
  if (deep.length) {
    console.log(`! \u8d85\u6df1 ${deep.length} \u4e2a\uff08>\u7b2c ${maxDepth} \u5c42\uff09\uff1a`);
    deep.slice(0, 5).forEach((n) => console.log(`    ${n.depth}\t${n.id}\t${n.text}`));
    if (deep.length > 5) console.log(`    …\u53e6 ${deep.length - 5} \u4e2a`);
  }
  if (empty.length) console.log(`! \u7a7a\u6587\u672c ${empty.length} \u4e2a`);
  if (dots.length) console.log(`· \u5360\u4f4d\u7b26(\u2026) ${dots.length} \u4e2a\uff1a${dots.slice(0, 5).map((n) => n.id).join(", ")}`);
  if (todo.length) console.log(`· \u5f85\u8865\u6807\u8bb0 ${todo.length} \u4e2a`);
  if (dupSib.length) console.log(`! \u91cd\u590d\u5144\u5f1f ${dupSib.length} \u7ec4`);
  if (deep.length || empty.length || dupSib.length || nodes.length > maxNodes) process.exitCode = 1;
} else if (cmd === "lint") {
  const need = (arg("--need") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!need.length) {
    console.error('\u9700\u8981 --need "\u804c\u8d23,\u8f93\u5165\u8f93\u51fa,\u843d\u70b9\u6587\u4ef6,\u9a8c\u6536\u6807\u51c6"');
    process.exit(2);
  }
  const at = (arg("--at") ?? "2").split(",").map((s) => Number(s.trim()));
  const { nodes } = scan(load());
  const { parent, byId } = buildIndex(nodes);
  const underId = arg("--under");
  let scope = null;
  if (underId) {
    scope = byId.get(underId);
    if (!scope) {
      console.error(`找不到 --under 的 ID=${underId}`);
      process.exit(2);
    }
  }
  const isParent = new Set(nodes.map((n) => parent.get(n)).filter(Boolean));
  const targets = nodes.filter(
    (n) => at.includes(n.depth) && isParent.has(n) && (!scope || within(n, scope, parent)),
  );
  const norm = (s) => s.replace(/^[-\u2022\s]+/, "").replace(/[:\uff1a]\s*/g, "").trim();
  const keys = need.map(norm);
  let bad = 0;
  for (const t of targets) {
    const kids = nodes.filter((n) => parent.get(n) === t).map((k) => norm(k.text));
    const missing = keys.filter((k) => !kids.some((c) => c === k || c.startsWith(k)));
    if (missing.length) {
      bad++;
      console.log(`${t.id}\t${t.text}\t\u7f3a\uff1a${missing.join("\u3001")}`);
    }
  }
  console.log(bad ? `\n${bad}/${targets.length} \u4e2a\u8282\u70b9\u4e0d\u9f50` : `\u5168\u90e8 ${targets.length} \u4e2a\u8282\u70b9\u9f50\u5168`);
  if (bad) process.exitCode = 1;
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
} else if (cmd === "attr") {
  const pre = check(true);
  if (!pre.ok) {
    console.log("拒绝写入：文件本来就有问题");
    for (const m of pre.msgs) console.log(`  ! ${m}`);
    process.exit(1);
  }
  const xml = pre.xml;
  const id = arg("--id");
  const name = arg("--name");
  const value = arg("--value");
  const rm = process.argv.includes("--rm");
  if (!id) {
    console.error("需要 --id（先 mm tree 看一眼）");
    process.exit(2);
  }
  const target = pre.nodes.find((n) => n.id === id);
  if (!target) {
    console.error(`找不到 ID=${id}（先 mm tree 看一眼）`);
    process.exit(2);
  }
  const found = (target.selfClose ? [] : ownSegments(target, pre.nodes)).flatMap((sg) => attrTags(sg, xml));
  const hit = name === undefined ? [] : found.filter((t) => attrNameOf(t.tag) === name);

  // 只读：attr --id ID_x            列全部属性
  //       attr --id ID_x --name sys  取值
  if (name === undefined) {
    if (!found.length) console.log("（无属性）");
    for (const t of found) console.log(`${attrNameOf(t.tag) ?? "?"}=${unesc(attrValueOf(t.tag) ?? "")}`);
    process.exit(0);
  }
  if (!rm && value === undefined) {
    if (!hit.length) {
      console.log(`（无 ${name}）`);
      process.exit(1);
    }
    for (const t of hit) console.log(unesc(attrValueOf(t.tag) ?? ""));
    process.exit(0);
  }
  if (hit.length > 1) {
    console.error(`同一节点上有 ${hit.length} 条 NAME="${name}"：先手工清到一条`);
    process.exit(1);
  }

  let out;
  if (rm) {
    if (!hit.length) {
      console.log(`（无 ${name}，未改动）`);
      process.exit(0);
    }
    let s = hit[0].start;
    let e = hit[0].end;
    const ls = xml.lastIndexOf("\n", s - 1) + 1;
    if (/^[ \t]*$/.test(xml.slice(ls, s))) {
      const le = xml.indexOf("\n", e);
      if (le > -1 && /^[ \t]*$/.test(xml.slice(e, le))) {
        s = ls;
        e = le + 1;
      }
    }
    out = xml.slice(0, s) + xml.slice(e);
  } else if (hit.length === 1) {
    const old = hit[0].tag;
    const tag = /\bVALUE="/.test(old)
      ? old.replace(/\bVALUE="[^"]*"/, `VALUE="${esc(value)}"`)
      : old.replace(/\s*\/?>$/, ` VALUE="${esc(value)}"/>`);
    out = xml.slice(0, hit[0].start) + tag + xml.slice(hit[0].end);
  } else {
    const lineStart = xml.lastIndexOf("\n", target.start) + 1;
    const indent = xml.slice(lineStart, target.start).match(/^[ \t]*/)[0];
    const line = `<attribute NAME="${esc(name)}" VALUE="${esc(value)}"/>`;
    if (target.selfClose) {
      const open = xml.slice(target.start, target.tagEnd).replace(/\s*\/>$/, ">");
      out =
        xml.slice(0, target.start) +
        open +
        "\n" +
        indent +
        line +
        "\n" +
        indent +
        "</node>" +
        xml.slice(target.tagEnd);
    } else {
      // Freeplane 自己的顺序是 edge/font → attribute → richcontent → 子节点；
      // 所以插在第一个 richcontent 或子节点之前，不把 edge/font 挤到下一行。
      const seg = ownSegments(target, pre.nodes)[0];
      let at = seg[1];
      const rich = xml.indexOf("<richcontent", seg[0]);
      if (rich > -1 && rich < seg[1]) at = rich;
      out = xml.slice(0, at) + indent + line + "\n" + xml.slice(at);
    }
  }

  if (out === xml) {
    console.log("没有变化，未写盘");
    process.exit(0);
  }
  const snap = snapshot(rm ? "attr-rm" : "attr-set");
  writeFileSync(file, out);
  const post = check();
  if (!post.ok) {
    copyFileSync(snap, file);
    console.log(`写后校验失败，已回滚到 ${snap}`);
    process.exit(1);
  }
  console.log(`${rm ? "删属性" : "写属性"} ${name}${rm ? "" : "=" + value} → ${id}  (快照 ${snap})`);
} else {
  console.log("用法: node mm.mjs {new|tree|path|leaves|slots|links|stat|lint|check|snapshot|snapshots|set|add|attr} file.mm [--under ID_x] [...]");
  process.exit(2);
}