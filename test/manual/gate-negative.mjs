// 反向验证：一条会写出语法错误的补丁，必须被闸门拦下，且目标文件保持原样。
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

const files = core.targetFiles(HOST, HOME);
for (const value of Object.values(files)) {
  for (const fp of Array.isArray(value) ? value : [value]) {
    if (!fp || typeof fp !== "string" || !fp.startsWith(HOST) || !fs.existsSync(fp)) continue;
    const dst = path.join(SANDBOX, path.relative(HOST, fp));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(fp, dst);
  }
}

const target = core.targetFiles(SANDBOX, HOME)["agent-instructions"];
const fp = Array.isArray(target) ? target[0] : target;
if (!fp || !fs.existsSync(fp)) {
  console.log("skip: agent-instructions target not resolved in sandbox");
  process.exit(0);
}
const md5 = (p) => createHash("md5").update(fs.readFileSync(p)).digest("hex");
const before = md5(fp);

const broken = {
  id: 999,
  name: "GATE NEGATIVE TEST",
  file: "agent-instructions",
  replacements: [{ pattern: /^export /m, replace: "export }}} " }],
};
const report = await core.applyPatches(SANDBOX, [broken]);
const row = report[0];
const after = md5(fp);

const checks = [
  ["status is syntax_error", row.status === "syntax_error", row.status],
  ["detail carries reason", String(row.detail || "").startsWith("syntax_error:"), row.detail],
  ["target file untouched", before === after, `${before} -> ${after}`],
  ["not soft-ok", core.isPatchResultSoftOk(row, broken) === false, String(core.isPatchResultSoftOk(row, broken))],
  ["counts as failed", core.summarizeApplyReport(report, [broken]).failed.length === 1, String(core.summarizeApplyReport(report, [broken]).failed.length)],
];

let bad = 0;
for (const [name, ok, detail] of checks) {
  if (!ok) bad += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} (${detail})`);
}

fs.rmSync(HOME, { recursive: true, force: true });
console.log(bad ? "\nVERDICT: FAIL" : "\nVERDICT: PASS");
process.exit(bad ? 1 : 0);
