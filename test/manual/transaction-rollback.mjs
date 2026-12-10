// 事务验证：第 N 个文件写不进去时，前面已写成功的文件必须被还原。
// 在真实宿主副本上跑，不碰活跃宿主。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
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

const srcFiles = core.targetFiles(HOST, HOME);
for (const value of Object.values(srcFiles)) {
  for (const fp of Array.isArray(value) ? value : [value]) {
    if (!fp || typeof fp !== "string" || !fp.startsWith(HOST) || !fs.existsSync(fp)) continue;
    const dst = path.join(SANDBOX, path.relative(HOST, fp));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(fp, dst);
  }
}

const target = core.targetFiles(SANDBOX, HOME);
const first = target["agent-instructions"];
const second = target["web-app"];
const jsFile = Array.isArray(first) ? first[0] : first;
const yamlFile = Array.isArray(second) ? second[0] : second;
if (!jsFile || !fs.existsSync(jsFile) || !yamlFile || !fs.existsSync(yamlFile)) {
  console.log("skip: agent-instructions / web-app not resolved in sandbox");
  process.exit(0);
}

const md5 = (p) => createHash("md5").update(fs.readFileSync(p)).digest("hex");
const beforeJs = md5(jsFile);
const beforeYaml = md5(yamlFile);

// 先改 JS（会写成功），再改 YAML（被句柄锁住 → rename 失败）。
const patches = [
  { id: 900, name: "TX WRITE A", file: "agent-instructions", replacements: [{ pattern: /^export /m, replace: "export /*tx-a*/ " }] },
  { id: 901, name: "TX WRITE B", file: "web-app", replacements: [{ pattern: /^#/, replace: "# tx-b\n#" }] },
];

const lock = fs.openSync(yamlFile, "r+");
let report;
try {
  report = await core.applyPatches(SANDBOX, patches, { transactionHome: HOME });
} finally {
  fs.closeSync(lock);
}

const row = report[0];
const afterJs = md5(jsFile);
const afterYaml = md5(yamlFile);
const txRoot = path.join(HOME, "dsh-purge", "apply-tx");
const leftovers = fs.existsSync(txRoot) ? fs.readdirSync(txRoot).filter((n) => /^[0-9a-f-]{36}$/.test(n)) : [];

const locked = afterYaml === beforeYaml;
const checks = [
  ["report is a single rolled_back row", report.length === 1 && row.status === "rolled_back", `${report.length} rows, status=${row.status}`],
  ["reason mentions write_error", /write_error/.test(String(row.detail || "")), String(row.detail || "").slice(0, 80)],
  ["first file restored to original", afterJs === beforeJs, `${beforeJs} -> ${afterJs}`],
  ["locked file untouched", locked, `${beforeYaml} -> ${afterYaml}`],
  ["rollback dir kept for inspection", Boolean(row.rollback_dir) && fs.existsSync(row.rollback_dir), row.rollback_dir || "(none)"],
  ["no successful rows leak into report", !report.some((r) => r.status === "applied"), "no applied rows"],
];

let bad = 0;
for (const [name, ok, detail] of checks) {
  if (!ok) bad += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} (${detail})`);
}

if (!locked) {
  console.log("\n注意：本平台允许 rename 一个被打开的文件，写失败没能复现 —— 这条用例在 Linux 上可能无效。");
}
console.log(`\nleftover tx dirs: ${leftovers.length}`);
fs.rmSync(HOME, { recursive: true, force: true });
console.log(bad ? "VERDICT: FAIL" : "VERDICT: PASS");
process.exit(bad ? 1 : 0);
