// 临时工具：从任意补丁源（本地四模块 / 外部 core.js / 外部 patches 目录）按 id 提取补丁对象原文。
// 用法：node scripts/cmp-extract.mjs <source-dir-or-file> [outDir] [id,id,...]
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

function readSource(target) {
  const st = fs.statSync(target);
  if (st.isFile()) return fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n");
  const files = fs.readdirSync(target).filter((f) => f.endsWith(".js")).sort();
  return files.map((f) => fs.readFileSync(path.join(target, f), "utf8").replace(/\r\n/g, "\n")).join("\n");
}

export function extract(source) {
  const marks = [...source.matchAll(/^[ \t]*id: (\d+),/gm)];
  const out = new Map();
  for (let i = 0; i < marks.length; i += 1) {
    const start = marks[i].index;
    const end = i + 1 < marks.length ? marks[i + 1].index : source.length;
    let block = source.slice(start, end);
    const close = block.lastIndexOf("\n  },");
    if (close !== -1) block = block.slice(0, close + "\n  },".length);
    const id = Number(marks[i][1]);
    if (!out.has(id)) out.set(id, block);
  }
  return out;
}

const [, , srcArg, outArg, idsArg] = process.argv;
if (srcArg) {
  const src = readSource(path.resolve(ROOT, srcArg));
  const map = extract(src);
  const outDir = path.resolve(ROOT, outArg ?? "tmp/cmp");
  fs.mkdirSync(outDir, { recursive: true });
  const ids = idsArg ? idsArg.split(",").map(Number) : [...map.keys()].sort((a, b) => a - b);
  const manifest = [];
  for (const id of ids) {
    const block = map.get(id);
    if (!block) {
      manifest.push({ id, found: false });
      continue;
    }
    const name = /name:\s*"([^"]*)"/.exec(block)?.[1] ?? "";
    const file = path.join(outDir, `${id}.js`);
    fs.writeFileSync(file, block, "utf8");
    manifest.push({ id, name, found: true, bytes: Buffer.byteLength(block), lines: block.split("\n").length });
  }
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  for (const m of manifest) {
    console.log(m.found ? `${m.id}\t${m.bytes}B\t${m.lines}L\t${m.name}` : `${m.id}\tMISSING`);
  }
}
