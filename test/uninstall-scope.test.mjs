// 卸载范围：只删「装在 node_modules 里的本体」，不删别人的包，也不删用户的源码 checkout。
//
// ★ 这些用例守的是「别替用户动别人的东西」。
//   判据全是行为级：喂不同的目录，看该不该删。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { shouldDeletePluginTree } from "../lib/uninstall.js";
import { isOwnPluginDir, pathHasPluginSegment } from "../lib/install-diagnosis.js";

function tempRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `purge-uninst-${tag}-`));
}

test("shouldDeletePluginTree：node_modules 里的本体 ⇒ 该删", () => {
  const root = tempRoot("own");
  const dir = path.join(root, "profiles", "desktop", "node_modules", "dsh-purge");
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(shouldDeletePluginTree(dir, root), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test("shouldDeletePluginTree：本地源码 checkout ⇒ 不删", () => {
  const root = tempRoot("checkout");
  // 旧判据是 includes("/node_modules/dsh-purge")，源码仓不含它 ⇒ 不删。
  // 若按「路径里有没有 dsh-purge 这一段」判就会误删用户的源码 ⇒ 这里钉住。
  const dir = path.join(root, "Source", "Open-Skills", "dsh-purge");
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(shouldDeletePluginTree(dir, root), false, "源码 checkout 不是安装物，不该被卸载删掉");
  fs.rmSync(root, { recursive: true, force: true });
});

test("shouldDeletePluginTree：profile 目录内的路径 ⇒ 按 profile 归属判", () => {
  const root = tempRoot("profile");
  const dir = path.join(root, "profiles", "desktop", "something-else");
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(shouldDeletePluginTree(dir, root), true, "在 profile 目录内 ⇒ 属于本次卸载范围");
  fs.rmSync(root, { recursive: true, force: true });
});

test("pathHasPluginSegment：只认 node_modules/dsh-purge 这一对相邻段", () => {
  assert.equal(pathHasPluginSegment("/x/node_modules/dsh-purge"), true);
  assert.equal(pathHasPluginSegment("/x/node_modules/dsh-purge/lib"), true);
  assert.equal(pathHasPluginSegment("/x/node_modules/dsh-purge-community"), false, "前缀同名不算");
  assert.equal(pathHasPluginSegment("/x/node_modules/@scope/dsh-purge"), false, "scoped 包不算");
  assert.equal(pathHasPluginSegment("/x/src/dsh-purge"), false, "源码 checkout 不是安装物");
});

test("isOwnPluginDir：目录名像但装的是别人的包 ⇒ 不算本体", () => {
  const root = tempRoot("identity");
  const dir = path.join(root, "node_modules", "dsh-purge");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "dsh-purge-community", version: "2.0.0" }),
    "utf8",
  );
  assert.equal(isOwnPluginDir(dir), false, "目录名叫 dsh-purge 不等于装的是本体");
  fs.rmSync(root, { recursive: true, force: true });
});

test("isOwnPluginDir：读不出 manifest 的本体目录 ⇒ 仍算本体（半安装要能清）", () => {
  const root = tempRoot("partial");
  const dir = path.join(root, "node_modules", "dsh-purge");
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(isOwnPluginDir(dir), true);
  fs.rmSync(root, { recursive: true, force: true });
});
