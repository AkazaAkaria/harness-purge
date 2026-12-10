#!/usr/bin/env node
// P0 第 5 步：CI 硬门禁入口。
//   node scripts/ci-gates.mjs [--json] [--base <aiBase>]
// 三项：doctor --strict、全目标 node --check、命中矩阵 0 差异。
// 任一 FAIL → exit 1；全绿 → exit 0。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const JSON_OUT = has("--json");

const { collectSourceFiles, syntaxGate, matrixGate, aggregate } = await imp("lib/ci-gates.js");
const { DEFAULT_TARGETS, buildPatchMatrix } = await imp("lib/patch-matrix.js");

const results = [];

// 1) doctor --strict：除非显式 --base，否则用本机已知宿主目录，避免 L2 定位失败假阳性。
{
  const args = [path.join(ROOT, "scripts", "doctor.mjs"), "--strict", "--json"];
  const base = argOf("--base");
  if (base) args.push("--base", base);
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  let report = null;
  try { report = JSON.parse((r.stdout || "").trim()); } catch { /* 解析失败按 FAIL */ }
  const failCheck = report?.checks?.filter((c) => c.level === "FAIL") ?? [];
  const ok = r.status === 0 && Boolean(report) && failCheck.length === 0;
  results.push({
    name: "doctor-strict",
    ok,
    detail: ok
      ? `exit ${r.status}，0 FAIL`
      : `exit ${r.status}，FAIL ${failCheck.length}：${failCheck.slice(0, 5).map((c) => `[${c.layer}] ${c.id}`).join(", ") || (r.stderr || "doctor 无有效输出").trim().slice(0, 300)}`,
    report,
  });
}

// 2) 全目标 node --check。
{
  const files = collectSourceFiles({ root: ROOT });
  const g = syntaxGate(files, (file) => {
    const r = spawnSync(process.execPath, ["--check", path.join(ROOT, file)], {
      cwd: ROOT, encoding: "utf8", windowsHide: true,
    });
    return { ok: r.status === 0, error: r.status === 0 ? "" : (r.stderr || "").trim().slice(0, 400) };
  });
  results.push({
    name: "syntax-check",
    ok: g.ok,
    detail: g.ok ? `${g.checked} 个源文件全部通过` : `${g.checked} 个中 ${g.failures.length} 个失败：${g.failures.slice(0, 5).map((f) => `${f.file}(${f.error})`).join(", ")}`,
  });
}

// 3) 命中矩阵 0 差异（固定默认 targets、空 home，不受本机覆盖影响）。
{
  const baselinePath = path.join(ROOT, "docs", "patch-matrix.baseline.json");
  let baseline = [];
  try { baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8")); } catch { /* 缺失按 FAIL */ }
  const g = matrixGate({ home: "", targets: DEFAULT_TARGETS, baseline });
  results.push({
    name: "patch-matrix-zero-diff",
    ok: g.ok,
    detail: g.ok
      ? `${g.counts.total} 行，clean`
      : `reason=${g.reason}，added=${g.counts.added ?? 0} removed=${g.counts.removed ?? 0} changed=${g.counts.changed ?? 0}`,
    counts: g.counts,
    summary: g.summary,
  });
}

const final = aggregate(results);
if (JSON_OUT) {
  process.stdout.write(`${JSON.stringify({ ok: final.ok, gates: results }, null, 2)}\n`);
} else {
  console.log("dsh-purge CI 硬门禁\n");
  for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.name} — ${r.detail}`);
  console.log(`\n结论：${final.ok ? "全部通过" : "存在 FAIL 门禁"}`);
}
process.exit(final.ok ? 0 : 1);
