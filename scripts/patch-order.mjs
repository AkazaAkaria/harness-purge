// 生成 docs/patch-order.md：补丁应用顺序快照。
// ALL_PATCHES 的拼接顺序就是应用顺序，改动顺序等于改动宿主行为，此文件用于 review 时对照。
import fs from "node:fs";
import path from "node:path";
import { PATCHES, CODE_PATCHES, ENGINE_PATCHES, NEW_TOOL_PATCHES } from "../lib/patches/index.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const MODULES = [
  ["prompt.js", PATCHES],
  ["code.js", CODE_PATCHES],
  ["engine.js", ENGINE_PATCHES],
  ["new-tools.js", NEW_TOOL_PATCHES],
];

const lines = [
  "# 补丁应用顺序快照",
  "",
  "> 由 `npm run patch-order` 生成。ALL_PATCHES 的拼接顺序即应用顺序，",
  "> 调整顺序会改变宿主行为；`test/patches-shape.test.mjs` 会钉住这份顺序。",
  "",
  "| # | id | name | layer | 模块 |",
  "|---:|---:|---|---|---|",
];

let total = 0;
for (const [file, arr] of MODULES) {
  for (const p of arr) {
    total += 1;
    lines.push(`| ${total} | ${p.id} | \`${p.name}\` | ${p.layer} | \`${file}\` |`);
  }
}

lines.push("", `合计 ${total} 条：${MODULES.map(([f, a]) => `${f.replace(".js", "")} ${a.length}`).join(" / ")}。`);

fs.writeFileSync(path.join(ROOT, "docs", "patch-order.md"), lines.join("\n") + "\n", "utf8");
console.log(`docs/patch-order.md 已生成，共 ${total} 条`);
