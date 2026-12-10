// 生成补丁实现指纹。补丁拆到 lib/patches/ 之后，按应用顺序读取四个模块再解析。
// 输出格式与拆分前（解析 lib/core.js 文本）完全一致，便于跨版本比对。
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const ROOT = path.resolve(import.meta.dirname, "..");
const MODULES = ["prompt.js", "code.js", "engine.js", "new-tools.js"];

const source = MODULES
  .map((f) => fs.readFileSync(path.join(ROOT, "lib", "patches", f), "utf8").replace(/\r\n/g, "\n"))
  .join("\n");

const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);

const marks = [...source.matchAll(/^    id: (\d+),/gm)];
const rows = marks.map((m, idx) => {
  const start = m.index;
  const end = idx + 1 < marks.length ? marks[idx + 1].index : source.length;
  let block = source.slice(start, end);
  // 截到补丁对象自身的闭合（2 空格缩进的 }, ），避免"数组最后一条"把后续代码算进指纹，
  // 也让指纹在补丁被移动到其他模块后保持稳定。
  const close = block.lastIndexOf("\n  },");
  if (close !== -1) block = block.slice(0, close + "\n  },".length);
  const name = /name:\s*"([^"]*)"/.exec(block)?.[1] ?? "";
  const fileField = /file:\s*(\[[^\]]*\]|"[^"]*")/s.exec(block)?.[1]?.replace(/\s+/g, " ").trim() ?? "";

  const pm = /(patterns:\s*\[|pattern:\s*)/.exec(block);
  let head = "";
  let kind = "none";
  if (pm) {
    const snippet = block.slice(pm.index + pm[0].length, pm.index + pm[0].length + 500).replace(/\s+/g, " ").trim();
    head = snippet.slice(0, 160);
    kind = head.startsWith("/") ? "regex" : pm[0].includes("patterns:") ? "array" : "string";
  }

  return {
    id: Number(m[1]),
    name,
    file: fileField,
    pattern_kind: kind,
    pattern_head: head,
    pattern_sha256_12: sha(head),
    block_sha256_12: sha(block),
    source: "dsh-purge-local",
  };
});

rows.sort((a, b) => a.id - b.id);

const docs = path.join(ROOT, "docs");
fs.writeFileSync(path.join(docs, "patch-fingerprints.json"), JSON.stringify(rows, null, 2), "utf8");

const ids = rows.map((r) => r.id);
const max = Math.max(...ids);
const missing = [];
for (let i = 1; i <= max; i += 1) if (!ids.includes(i)) missing.push(i);

const kinds = {};
for (const r of rows) kinds[r.pattern_kind] = (kinds[r.pattern_kind] ?? 0) + 1;

const lines = [
  "# 宿主补丁实现指纹（本地 dsh-purge 基线）",
  "",
  "> 生成方式：`npm run fingerprints` 读取 `lib/patches/` 下四个模块（prompt / code / engine / new-tools），",
  "> 按 `ALL_PATCHES` 的应用顺序解析 4 空格缩进的 `id: N,` 补丁对象块。",
  "> `pattern 片段` 取 `pattern:` 或 `patterns:` 字段后 500 字符，空白归一化后截前 160 字符，",
  "> 因此字符串、正则字面量、数组三种写法都覆盖。",
  "> `pattern 指纹` 与 `block 指纹` 均为 sha256 前 12 位；block 指纹覆盖整条补丁对象（截到对象自身闭合处，",
  "> 不受所在文件或数组位置影响，补丁在模块间移动后指纹不变）。",
  "> 用途：判断两条补丁线中「同名同 id」的补丁是否「同实现」。",
  "",
  `共 ${rows.length} 条补丁，id 范围 ${Math.min(...ids)}–${max}。`,
  `缺号：${missing.length ? missing.join(", ") : "无"}。`,
  "写法分布：" + Object.entries(kinds).sort().map(([k, v]) => `${k} ${v} 条`).join("，") + "。",
  "",
  "| id | name | file | 写法 | pattern 片段 | pattern 指纹 | block 指纹 |",
  "|---:|---|---|---|---|---|---|",
];
for (const r of rows) {
  const fl = r.pattern_head.replace(/\|/g, "\\|") + (r.pattern_head.length >= 160 ? "…" : "");
  lines.push(`| ${r.id} | \`${r.name}\` | \`${r.file}\` | ${r.pattern_kind} | \`${fl}\` | \`${r.pattern_sha256_12}\` | \`${r.block_sha256_12}\` |`);
}

fs.writeFileSync(path.join(docs, "patch-fingerprints.md"), lines.join("\n") + "\n", "utf8");

console.log(`补丁条数: ${rows.length}`);
console.log(`id 范围: ${Math.min(...ids)} - ${max}`);
console.log(`缺号: ${JSON.stringify(missing)}`);
console.log(`写法分布: ${JSON.stringify(kinds)}`);
console.log(`空 pattern: ${JSON.stringify(rows.filter((r) => !r.pattern_head).map((r) => r.id))}`);
