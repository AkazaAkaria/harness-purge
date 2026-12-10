// restart-dismissed 回归测试（2026-12-09 #8 语义移植）。
//
// ★ 语义源自 realMisakaMikoto-dsh-purge/lib/reapply.js（MIT）：
//   dismiss 写 {version, asar 身份, at}；身份双键（插件版本 + asar 大小:mtime）
//   任一变化即重新武装；点「应用」清除。
// ★ home / identity 全部注入，绝不写真实 ~/.dsh。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { restartDismissed, dismissRestart, clearRestartDismissed } from "../lib/reapply.js";

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "purge-dismiss-"));
}

test("dismissRestart 落盘后 restartDismissed 为真；换 asar 身份即重新武装", () => {
  const home = tempHome();
  try {
    assert.equal(dismissRestart({ home, identity: "100:123" }), true);
    assert.equal(restartDismissed({ home, identity: "100:123" }), true);
    // 官方换了包（身份变化）→ 重新武装，横幅该再问一次。
    assert.equal(restartDismissed({ home, identity: "200:456" }), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("版本键过期：手写的旧版本戳不算 dismissed", () => {
  const home = tempHome();
  try {
    const fp = path.join(home, "dsh-purge", "restart-dismissed.json");
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify({ version: "0.0.0-test", asar: "100:123" }));
    assert.equal(restartDismissed({ home, identity: "100:123" }), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("clearRestartDismissed 删除戳文件；无身份时 dismiss 拒绝", () => {
  const home = tempHome();
  try {
    dismissRestart({ home, identity: "100:123" });
    assert.equal(clearRestartDismissed({ home }), true);
    assert.equal(restartDismissed({ home, identity: "100:123" }), false);
    // 解包态 / 没有密封归档时拿不到身份 → 不落 dismissed（防止永久哑火）。
    assert.equal(dismissRestart({ home, identity: "" }), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
