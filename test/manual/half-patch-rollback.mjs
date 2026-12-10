// 验证：一条补丁改两个文件，第一个写成功、第二个被语法闸门拦下。
// 期望：第一个文件也被还原（不留下"半条补丁"），且只影响这一条，其它补丁照常。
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

const map = core.targetFiles(SANDBOX, HOME);
const pick = [];
for (const [key, value] of Object.entries(map)) {
  const fp = Array.isArray(value) ? value[0] : value;
  if (!fp || typeof fp !== "string" || !fs.existsSync(fp)) continue;
  if (!fp.endsWith(".js")) continue;
  pick.push([key, fp]);
  if (pick.length === 2) break;
}
if (pick.length < 2) {
  console.log("skip: need two resolvable .js targets");
  process.exit(0);
}

const md5 = (p) => createHash("md5").update(fs.readFileSync(p)).digest("hex");
const [[k1, f1], [k2, f2]] = pick;
const before1 = md5(f1);
const before2 = md5(f2);
console.log(`file1=${k1} ${path.basename(f1)}`);
console.log(`file2=${k2} ${path.basename(f2)}`);

// 一条补丁改两个文件：第一个文件正常改写，第二个文件的 replace 写出语法错误。
// 两个 anchor 各自只在对应文件里出现，所以第一个文件能真正写成功。
const marker1 = fs.readFileSync(f1, "utf8");
const marker2 = fs.readFileSync(f2, "utf8");
const line1 = marker1.split("\n").find((l) => l.trim().length > 20 && !l.includes("export"));
const line2 = marker2.split("\n").find((l) => l.trim().length > 20 && !l.includes("export") && !marker1.includes(l));
if (!line1 || !line2) {
  console.log("skip: cannot find distinct anchor lines");
  process.exit(0);
}

const patch = {
  id: 996,
  name: "HALF PATCH TEST",
  file: [k1, k2],
  replacements: [
    { pattern: line1, replace: `${line1}\n// dsh-purge half-patch probe` },
    { pattern: line2, replace: `${line2}\nexport }}} ` },
  ],
};

const original1 = fs.readFileSync(f1);
fs.writeFileSync(f1, original1);

// 前置校验：这个 replace 确实能改动 file1。
// 不做这一步的话，「file1 的 md5 前后一致」也可能只是因为它压根没被写，
// 那样这条用例就在自证一个不存在的回滚。
const solo = await core.applyPatches(SANDBOX, [{
  id: 995,
  name: "ANCHOR CHECK",
  file: k1,
  replacements: [{ pattern: line1, replace: `${line1}\n// dsh-purge half-patch probe` }],
}]);
const soloChanged = md5(f1) !== before1;
console.log(`anchor check: ${solo.map((r) => r.status).join(",")} changed=${soloChanged}`);
if (!soloChanged) {
  console.log("FAIL anchor replace never changes file1 — 用例无效");
  process.exit(1);
}
fs.writeFileSync(f1, original1);

const report = await core.applyPatches(SANDBOX, [patch]);
const row = report[0];
const after1 = md5(f1);
const after2 = md5(f2);

const checks = [
  ["status is syntax_error", row.status === "syntax_error", row.status],
  ["detail mentions rollback completeness", !String(row.detail || "").includes("partial_rollback_incomplete"), String(row.detail || "")],
  ["file1 restored (no half patch)", before1 === after1, `${before1} -> ${after1}`],
  ["file2 untouched", before2 === after2, `${before2} -> ${after2}`],
];
let bad = 0;
for (const [name, ok, detail] of checks) {
  if (!ok) bad += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} (${detail})`);
}
fs.rmSync(HOME, { recursive: true, force: true });
console.log(bad ? "\nVERDICT: FAIL" : "\nVERDICT: PASS");
process.exit(bad ? 1 : 0);
