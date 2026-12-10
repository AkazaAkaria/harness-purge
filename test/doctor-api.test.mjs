// doctor 入口适配层回归：确认脚本定位、JSON 解析与退出码透传。
// 钉面：本机沙箱基座 node 不带桌面特征，doctor 的 L2 找不到宿主（同 cli-args.test.mjs:94 先例）。
process.env.DSH_SURFACE = "desktop";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { doctorScriptPath, runDoctorJson } from "../lib/doctor-api.js";

test("doctor 脚本路径可定位", () => {
  assert.equal(existsSync(doctorScriptPath()), true);
});

test("runDoctorJson 返回五层摘要与检查明细", async () => {
  const report = await runDoctorJson({ smoke: false });
  assert.equal(typeof report.dshTarget, "string");
  assert.deepEqual(Object.keys(report.summary).sort(), ["L0", "L1", "L2", "L3", "L4"]);
  assert.ok(Array.isArray(report.checks));
  assert.ok(report.checks.length > 0);
  assert.equal(typeof report.exitCode, "number");
});
