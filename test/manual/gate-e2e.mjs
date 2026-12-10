// 语法闸门端到端验证：在真实宿主的沙箱副本上跑完 95 条补丁。
// 目的不是证明"补丁都对"，而是证明闸门不会误报 —— 误报会让正常 apply 大面积失败。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as core from "../../lib/core.js";

const HOST = process.env.PURGE_HOST ? path.resolve(process.env.PURGE_HOST) : "";
if (!HOST || !fs.existsSync(HOST)) {
  console.log("skip: PURGE_HOST unset or missing");
  process.exit(0);
}

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "purge-home-"));
process.env.DSH_HOME = HOME;
const SANDBOX = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "purge-host-")), "@deepseek-ai");
fs.mkdirSync(SANDBOX, { recursive: true });

const files = core.targetFiles(HOST, HOME);
let copied = 0;
for (const value of Object.values(files)) {
  for (const fp of Array.isArray(value) ? value : [value]) {
    if (!fp || typeof fp !== "string" || !fp.startsWith(HOST) || !fs.existsSync(fp)) continue;
    const dst = path.join(SANDBOX, path.relative(HOST, fp));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(fp, dst);
    copied += 1;
  }
}
console.log(`sandbox: ${SANDBOX} (${copied} files)`);

const t0 = Date.now();
const report = await core.applyPatches(SANDBOX, core.ALL_PATCHES);
const elapsed = Date.now() - t0;

const tally = {};
for (const row of report) tally[row.status] = (tally[row.status] ?? 0) + 1;
console.log("report tally:", JSON.stringify(tally));
console.log(`apply wall time: ${elapsed} ms`);

const syntaxRows = report.filter((r) => r.status === "syntax_error");
if (syntaxRows.length) {
  console.log("\n!! syntax_error rows:");
  for (const r of syntaxRows) console.log(`  #${r.patch_id} ${r.name}: ${r.detail ?? ""}`);
}

// 独立复核：沙箱里每个被改过的 JS 都必须能解析（不依赖闸门自己的结论）。
const changed = [];
for (const key of Object.keys(files)) {
  for (const fp of Array.isArray(files[key]) ? files[key] : [files[key]]) {
    if (!fp || !fp.startsWith(HOST)) continue;
    const copy = path.join(SANDBOX, path.relative(HOST, fp));
    if (!fs.existsSync(copy)) continue;
    if (fs.readFileSync(copy, "utf8") !== fs.readFileSync(fp, "utf8")) changed.push(copy);
  }
}
let parseFail = 0;
for (const fp of changed) {
  if (!/\.(js|mjs|cjs)$/.test(fp)) continue;
  const tmp = path.join(os.tmpdir(), `recheck-${process.pid}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.copyFileSync(fp, tmp);
  try {
    execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe" });
  } catch {
    parseFail += 1;
    console.log(`\n!! parse fail: ${path.relative(SANDBOX, fp)}`);
  } finally {
    fs.unlinkSync(tmp);
  }
}
console.log(`changed files: ${changed.length}, parse failures: ${parseFail}`);

fs.rmSync(HOME, { recursive: true, force: true });
const verdict = syntaxRows.length === 0 && parseFail === 0;
console.log(verdict ? "\nVERDICT: PASS" : "\nVERDICT: FAIL");
process.exit(verdict ? 0 : 1);
