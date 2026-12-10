// pending-installer 版本读取回归测试（2026-12-09 dormant 收尾缺口 1）。
//
// ★ 语义源自 555bbbAAA-dsh-purge/lib/core.js pendingInstallerVersion()（MIT）：
//   官方更新器 pending 目录里有「不是当前版本」的安装包 = 用户点了官方更新，
//   安装窗口大概率开着（dormant 第三信号的版本来源）。
// ★ 全部用临时目录 + 注入 env/fs，绝不碰真实 %LOCALAPPDATA%。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pendingInstallerVersion } from "../lib/pending-installer.js";

function fakeUpdaterRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-pending-"));
  const pending = path.join(root, "@deepseek-aidsh-desktop-updater", "pending");
  fs.mkdirSync(pending, { recursive: true });
  return { root, pending, env: { LOCALAPPDATA: root } };
}

test("update-info.json（带 BOM）里的 fileName 解析出版本", () => {
  const s = fakeUpdaterRoot();
  try {
    fs.writeFileSync(
      path.join(s.pending, "update-info.json"),
      "\uFEFF" + JSON.stringify({ fileName: "dsh-desktop-0.2.3-alpha.4.exe" }),
      "utf8",
    );
    assert.equal(pendingInstallerVersion({ env: s.env }), "0.2.3-alpha.4");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("没有 update-info.json 时退回扫 *.exe 文件名", () => {
  const s = fakeUpdaterRoot();
  try {
    fs.writeFileSync(path.join(s.pending, "dsh-desktop-0.2.2-rc.5.exe"), "MZ", "utf8");
    assert.equal(pendingInstallerVersion({ env: s.env }), "0.2.2-rc.5");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test("pending 目录为空 / 不存在 / 无 LOCALAPPDATA → 空串（信号跳过）", () => {
  const s = fakeUpdaterRoot();
  try {
    assert.equal(pendingInstallerVersion({ env: s.env }), "");
    assert.equal(pendingInstallerVersion({ env: { LOCALAPPDATA: path.join(s.root, "nope") } }), "");
    assert.equal(pendingInstallerVersion({ env: {} }), "");
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});
