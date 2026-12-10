/**
 * P0 第 5 步：CI 硬门禁的纯逻辑部分。
 *
 * 来源：本轮原创。门禁判据复用本仓既有的 doctor --strict / node --check
 * 与 patch-matrix 命中矩阵三件套，未引入外部项目代码。
 *
 * 三项门禁：
 *   1) doctor --strict      —— 由 scripts/ci-gates.mjs 调用 doctor.mjs
 *   2) 全目标 node --check  —— collectSourceFiles 给出清单，脚本逐个跑
 *   3) 命中矩阵 0 差异      —— matrixGate 比对当前矩阵与基线快照
 *
 * 这里只放无副作用、可注入的逻辑；子进程调度留在 scripts/ci-gates.mjs。
 */
import fs from "node:fs";
import path from "node:path";
import { buildPatchMatrix, matrixDiff, summarizeMatrix } from "./patch-matrix.js";

export const CI_SOURCE_DIRS = ["lib", "bin", "scripts"];
export const CI_SOURCE_EXTRA = ["client.js"];
export const CI_SOURCE_EXTS = new Set([".js", ".mjs", ".cjs"]);

/**
 * 收集需要 node --check 的源文件（稳定排序、相对路径统一用 /）。
 * 跳过 .backup / node_modules / 隐藏目录；这些不是发布源码。
 */
export function collectSourceFiles({ root, fsImpl = fs, dirs = CI_SOURCE_DIRS, extraFiles = CI_SOURCE_EXTRA } = {}) {
  if (!root) return [];
  const out = new Set();
  const skip = (rel) => /(^|[\\/])(\.backup|node_modules|[.][^\\/]+)([\\/]|$)/.test(rel);

  const walk = (dir) => {
    let entries;
    try { entries = fsImpl.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const rel = path.relative(root, abs).split(path.sep).join("/");
      if (skip(rel)) continue;
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && CI_SOURCE_EXTS.has(path.extname(ent.name))) out.add(rel);
    }
  };
  for (const d of dirs) walk(path.join(root, d));
  for (const f of extraFiles) {
    const abs = path.join(root, f);
    const rel = f.split(path.sep).join("/");
    try { if (fsImpl.existsSync(abs)) out.add(rel); } catch { /* 文件缺失不算错 */ }
  }
  return [...out].sort();
}

/**
 * 语法门禁：runner(file) -> { ok, error }；返回全部失败项。
 * runner 由脚本注入为 spawnSync(node, ["--check", file])。
 */
export function syntaxGate(files, runner) {
  const failures = [];
  for (const file of files ?? []) {
    let r;
    try { r = runner(file); } catch (e) { r = { ok: false, error: e.message }; }
    if (!r?.ok) failures.push({ file, error: r?.error ?? "unknown" });
  }
  return { ok: failures.length === 0, checked: (files ?? []).length, failures };
}

/**
 * 命中矩阵 0 差异：baseline 是 docs/patch-matrix.baseline.json 的行数组。
 * 补丁表锚点、覆盖文件 pattern、状态任一项变化都会让 diff 不 clean。
 */
export function matrixGate({ home = "", targets, baseline = [], patches, build = buildPatchMatrix, diff = matrixDiff } = {}) {
  if (!Array.isArray(baseline) || baseline.length === 0) {
    return { ok: false, clean: false, reason: "missing-baseline", counts: {}, summary: {} };
  }
  const current = build({ home, targets, patches });
  const d = diff(baseline, current);
  const counts = {
    added: d.added.length,
    removed: d.removed.length,
    changed: d.changed.length,
    total: current.length,
  };
  return {
    ok: d.clean,
    clean: d.clean,
    reason: d.clean ? "" : "matrix-drift",
    counts,
    diff: d.clean ? undefined : { added: d.added, removed: d.removed, changed: d.changed },
    summary: summarizeMatrix(current),
  };
}

/** 汇总三项门禁：全绿才 ok。 */
export function aggregate(results) {
  const gates = (results ?? []).map((r) => ({ name: r?.name ?? "unknown", ok: Boolean(r?.ok), detail: r?.detail ?? "" }));
  return { ok: gates.every((g) => g.ok), gates };
}
