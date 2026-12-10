// computeApplyGate 组合闸门回归测试（2026-12-09 dormant 收尾缺口 1+2）。
//
// ★ computeApplyGate = inOfficialInstallWindow（三信号）+ updatePhaseInfo（三态）
//   + mayWrite（写盘总闸）的组合。相比裸调用，它补齐了第三信号的
//   pendingVersion/hostVersion 注入和 applied 戳 host_version 的消费。
// ★ 全部注入 stamp/hostVersion/pendingVersion/tmpdir，不碰真实 ~/.dsh 与 %TEMP%。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeApplyGate } from "../lib/reapply.js";

const STAMP_MATCH = { version: "1.1.71", sha: "abc", host_version: "0.2.2-rc.3" };
const STAMP_STALE = { version: "1.1.71", sha: "abc", host_version: "0.2.1-rc.2" };

function emptyTmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "purge-gate-"));
}

// phase.js 的 tmpdir 注入点是「返回路径的函数」（默认 os.tmpdir），不是路径字符串。
const tmpFn = (dir) => () => dir;

test("pending 安装包版本 ≠ 宿主版本 → dormant（第三信号活化回归）", () => {
  const tmp = emptyTmpdir();
  try {
    const gate = computeApplyGate({
      stamp: STAMP_MATCH,
      hostVersion: "0.2.2-rc.3",
      pendingVersion: "0.2.3-alpha.4",
      tmpdir: tmpFn(tmp),
    });
    assert.equal(gate.phase, "dormant");
    assert.equal(gate.why, "pending-installer");
    assert.equal(gate.writable, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("applied 戳 host_version 与当前宿主不同 → needs-reapply，默认挡、显式放行", () => {
  const tmp = emptyTmpdir();
  try {
    const base = { stamp: STAMP_STALE, hostVersion: "0.2.2-rc.3", pendingVersion: "", tmpdir: tmpFn(tmp) };
    const blocked = computeApplyGate(base);
    assert.equal(blocked.phase, "needs-reapply");
    assert.equal(blocked.why, "host-version-changed");
    assert.equal(blocked.writable, false);
    const allowed = computeApplyGate({ ...base, allowNeedsReapply: true });
    assert.equal(allowed.phase, "needs-reapply");
    assert.equal(allowed.writable, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("版本一致且无空窗信号 → active 可写", () => {
  const tmp = emptyTmpdir();
  try {
    const gate = computeApplyGate({
      stamp: STAMP_MATCH,
      hostVersion: "0.2.2-rc.3",
      pendingVersion: "0.2.2-rc.3",
      tmpdir: tmpFn(tmp),
    });
    assert.equal(gate.phase, "active");
    assert.equal(gate.writable, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("tmpdir 里的重启旗标新鲜 → dormant（旗标信号经组合闸门仍然生效）", () => {
  const tmp = emptyTmpdir();
  try {
    fs.writeFileSync(path.join(tmp, "dsh-purge-official-restarting"), "x");
    const gate = computeApplyGate({
      stamp: STAMP_MATCH,
      hostVersion: "0.2.2-rc.3",
      pendingVersion: "0.2.2-rc.3",
      tmpdir: tmpFn(tmp),
    });
    assert.equal(gate.phase, "dormant");
    assert.equal(gate.why, "inflight-flag");
    assert.equal(gate.writable, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
