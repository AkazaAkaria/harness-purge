// SPDX-License-Identifier: Apache-2.0
// 宿主版本三态判定回归：多路径探测 + 系列比较 + doctor.mjs 二态缺陷封闭。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectHostVersion, compareHostVersion, classifyHostVersion } from "../lib/host-version.js";

test("compareHostVersion：忽略预发布后缀，只比数字段", () => {
  assert.equal(compareHostVersion("0.2.2-rc.5", "0.2.2-rc.3"), 0, "同系列不同 rc → 相等");
  assert.equal(compareHostVersion("0.2.2", "0.2.2-rc.3"), 0, "正式版与同号 rc → 相等");
  assert.equal(compareHostVersion("v0.2.2-rc.5", "0.2.2"), 0, "带 v 前缀也能解析");
  assert.equal(compareHostVersion("0.2.3", "0.2.2-rc.3"), 1, "小版本更高 → 大于");
  assert.equal(compareHostVersion("0.1.9", "0.2.2-rc.3"), -1, "小版本更低 → 小于");
  assert.equal(compareHostVersion("0.3.0-0", "0.2.2"), 1, "主版本更高 → 大于");
  assert.equal(compareHostVersion("not-a-version", "0.2.2"), null, "不可解析 → null");
  assert.equal(compareHostVersion("0.2.2", "abc"), null);
});

test("classifyHostVersion：exact / minor / unknown 三态与 level 对齐", () => {
  const exact = classifyHostVersion({ version: "0.2.2-rc.5", source: "fake" }, "0.2.2-rc.3");
  assert.equal(exact.verdict, "exact");
  assert.equal(exact.level, "PASS");
  assert.match(exact.detail, /同系列/);

  const minor = classifyHostVersion({ version: "0.2.3" }, "0.2.2-rc.3");
  assert.equal(minor.verdict, "minor");
  assert.equal(minor.level, "WARN");
  assert.match(minor.detail, /数字段不同/);

  const noTarget = classifyHostVersion({ version: "0.2.2" }, "");
  assert.equal(noTarget.verdict, "unknown");
  assert.equal(noTarget.level, "WARN");

  const noVersion = classifyHostVersion({ version: null }, "0.2.2");
  assert.equal(noVersion.verdict, "unknown");
  assert.equal(noVersion.level, "WARN");

  const garbage = classifyHostVersion({ version: "garbage" }, "0.2.2");
  assert.equal(garbage.verdict, "unknown");
  assert.equal(garbage.level, "WARN");
});

/** 造一个临时 dshHome，返回 {home, aiBase, root, putRuntime, putProfile}。 */
function tempHome(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `purge-hostver-${tag}-`));
  const home = path.join(root, "homedir");
  const aiBase = path.join(root, "app", "resources", "app", "dsh");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(aiBase, "dsh-agent-instructions", "lib"), { recursive: true });
  const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
    return file;
  };
  return {
    root,
    home,
    aiBase,
    writeJson,
    putAppVersion: (version) => writeJson(path.join(root, "app", "resources", "package.json"), { name: "deepseek-harness", version }),
    putRuntime: (id, version) => writeJson(path.join(home, "dsh-runtimes", id, "runtime.json"), { desktopVersion: version }),
    putProfile: (name, version) =>
      writeJson(path.join(home, "profiles", name, "node_modules", "@deepseek-ai", "dsh", "package.json"), { name: "@deepseek-ai/dsh", version }),
  };
}

test("detectHostVersion：aiBase 根包优先于 dshHome 的其他路径", () => {
  const t = tempHome("priority");
  t.putAppVersion("0.2.2-rc.3");
  t.putRuntime("d1", "9.9.9");
  t.putProfile("web", "8.8.8");
  const got = detectHostVersion({ aiBase: t.aiBase, dshHome: t.home, env: {} });
  assert.equal(got.version, "0.2.2-rc.3");
  assert.match(got.source, /app[\\/]resources[\\/]package\.json$/);
});

test("detectHostVersion：无 aiBase 时探桌面版 dsh-runtimes，取 mtime 最新", () => {
  const t = tempHome("runtime");
  t.putRuntime("old", "0.2.1");
  t.putRuntime("new", "0.2.2-rc.5");
  t.putProfile("web", "0.1.9");
  const got = detectHostVersion({ dshHome: t.home, env: {} });
  assert.equal(got.version, "0.2.2-rc.5");
  assert.match(got.source, /dsh-runtimes[\\/]new[\\/]runtime\.json$/);
});

test("detectHostVersion：无 runtimes 时回退 profile 包", () => {
  const t = tempHome("profile");
  t.putProfile("web", "0.2.2-rc.4");
  const got = detectHostVersion({ dshHome: t.home, env: {} });
  assert.equal(got.version, "0.2.2-rc.4");
  assert.match(got.source, /profiles[\\/]web[\\/].*package\.json$/);
});

test("detectHostVersion：三条路径都读不到返回 null，不猜测", () => {
  const t = tempHome("none");
  const got = detectHostVersion({ dshHome: t.home, env: {} });
  assert.deepEqual(got, { version: null, source: null });
});

test("封闭 doctor.mjs 原缺陷：rc 后缀差异不再判 WARN", () => {
  // 原实现 hostVersion === target：0.2.2-rc.5 !== 0.2.2-rc.3 → WARN。
  const verdict = classifyHostVersion({ version: "0.2.2-rc.5" }, "0.2.2-rc.3");
  assert.equal(verdict.level, "PASS", "同系列 rc 必须 PASS，不能被二态判定误伤");
});
