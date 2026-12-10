// 物理写宿主的跨进程闸门：接在主仓真实入口上验证。
//
// ★ 这组用例不 mock 任何东西：直接调主仓的 apply / revert 入口，
//   靠「别人已持锁」让它们在接触宿主之前就被拦下 ⇒ 不会碰本机宿主。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "../lib/core.js";

/** 造一个"别人正持锁"的锁域：PID 活着、且诞生于锁之前 ⇒ 是原持有者。 */
function seedLiveLock(base, owner) {
  const gate = path.join(base, "maintenance.guard");
  fs.mkdirSync(gate, { recursive: true });
  fs.writeFileSync(
    path.join(gate, `${"a".repeat(32)}.json`),
    JSON.stringify(owner),
    "utf8",
  );
  return gate;
}

function tempBase(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `purge-gate-${tag}-`));
}

test("applyPatchesAllHosts：他人持锁时本轮不写宿主", async () => {
  const base = tempBase("apply");
  seedLiveLock(base, { host: os.hostname(), pid: process.pid, createdAt: Date.now() });
  const result = await core.applyPatchesAllHosts(core.ALL_PATCHES, { lockBase: base });
  assert.equal(result.hosts.length, 0, "被拦下时不应列出任何宿主");
  assert.equal(result.report.length, 1);
  assert.equal(result.report[0].status, "maintenance_busy", "报告状态要如实说明是维护锁占用");
  assert.match(result.report[0].detail, /维护/, "要给出人话原因");
  fs.rmSync(base, { recursive: true, force: true });
});

test("applyPatchesAllHosts：锁是别人机器写的也不接管", async () => {
  const base = tempBase("remote");
  seedLiveLock(base, { host: "another-machine", pid: process.pid, createdAt: Date.now() });
  const result = await core.applyPatchesAllHosts(core.ALL_PATCHES, { lockBase: base });
  assert.equal(result.report[0].status, "maintenance_busy");
  fs.rmSync(base, { recursive: true, force: true });
});

test("revertAllHosts：他人持锁时本轮不回滚宿主", async () => {
  const base = tempBase("revert");
  seedLiveLock(base, { host: os.hostname(), pid: process.pid, createdAt: Date.now() });
  const result = await core.revertAllHosts({ lockBase: base });
  assert.deepEqual(result.reverted, [], "被拦下时不应回滚任何东西");
  assert.equal(result.errors.length, 1, "要如实报出被拦下的原因");
  assert.match(result.errors[0][1], /维护/, "错误详情要说明是维护锁占用");
  fs.rmSync(base, { recursive: true, force: true });
});

test("锁域目录不可用时：本轮不写宿主，而不是静默放行", async () => {
  // 把锁域指向一个**文件**而不是目录 ⇒ 建不出锁目录 ⇒ 拿不到锁。
  const filePath = path.join(tempBase("broken"), "not-a-dir");
  fs.writeFileSync(filePath, "x", "utf8");
  const result = await core.applyPatchesAllHosts(core.ALL_PATCHES, { lockBase: filePath });
  assert.equal(result.report[0].status, "maintenance_busy", "拿不到锁域也要如实报出，而不是假装有锁");
  assert.match(result.report[0].detail, /维护|锁/, "要说明是锁的问题");
  fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
});

test("uninstallPurge：他人持锁时本轮不卸载", async () => {
  const base = tempBase("uninstall");
  seedLiveLock(base, { host: os.hostname(), pid: process.pid, createdAt: Date.now() });
  const { uninstallPurge } = await import("../lib/uninstall.js");
  const report = await uninstallPurge({ lockBase: base });
  assert.equal(report.ok, false, "被拦下时不得报成功");
  assert.equal(report.cleanup.length, 0, "不得清理任何东西");
  assert.equal(report.errors.length, 1, "要如实报出被拦下的原因");
  assert.match(report.errors[0], /维护/, "错误详情要说明是维护锁占用");
  fs.rmSync(base, { recursive: true, force: true });
});
