// 下载物验真：外部拉来的归档，在覆盖安装目录**之前**必须先证明自己是「本体且是对的那份」。
//
// ★ 这些用例守的是「fail-closed」：校验不过就不许落盘。
//   判据是行为级：喂不同的归档产物，看闸门放不放行、理由说得对不对。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  admitArchive,
  compareVersions,
  expectedVersionOf,
  installedVersionOf,
  verifyArchiveIdentity,
} from "../lib/install-source.js";
import { PLUGIN_NAME } from "../lib/install-diagnosis.js";

/** 建一个临时目录，返回 { root, pack(name, manifest) }。 */
function tempRoot(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `purge-src-${tag}-`));
  const pack = (name, manifest) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    if (manifest) {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest, null, 2), "utf8");
    }
    return dir;
  };
  return { root, pack };
}

test("expectedVersionOf：只从版本型 ref 推期望版本，分支/sha 推不出", () => {
  assert.equal(expectedVersionOf("v1.2.3"), "1.2.3");
  assert.equal(expectedVersionOf("1.2.3"), "1.2.3");
  assert.equal(expectedVersionOf("v1.2.3-beta.1"), "1.2.3-beta.1");
  assert.equal(expectedVersionOf("master"), "", "分支推不出期望版本");
  assert.equal(expectedVersionOf("beta"), "");
  assert.equal(expectedVersionOf("a1b2c3d"), "", "sha 推不出期望版本");
  assert.equal(expectedVersionOf(""), "");
  assert.equal(expectedVersionOf(null), "");
});

test("compareVersions：semver 比较，预发布版低于同号正式版", () => {
  assert.equal(compareVersions("1.1.82", "1.1.81"), 1);
  assert.equal(compareVersions("1.1.81", "1.1.82"), -1);
  assert.equal(compareVersions("1.1.81", "1.1.81"), 0);
  assert.equal(compareVersions("1.1.81-beta.1", "1.1.81"), -1, "预发布版低于正式版");
  assert.equal(compareVersions("1.1.81", "1.1.81-beta.1"), 1);
  assert.equal(compareVersions("1.1.81-beta.1", "1.1.81-beta.2"), -1);
  assert.equal(compareVersions("2.0.0", "1.99.99"), 1, "主版本优先");
  assert.equal(compareVersions("1.2.0", "1.1.99"), 1);
  assert.equal(compareVersions("not-a-version", "1.0.0"), null, "不可比较返回 null");
  assert.equal(compareVersions("1.0.0", "abc"), null);
});

test("verifyArchiveIdentity：name 不符 ⇒ 拒绝，并说清差在哪", () => {
  const { root, pack } = tempRoot("name");
  const wrong = pack("wrong", { name: "dsh-purge-community", version: "1.1.81" });
  const result = verifyArchiveIdentity(wrong);
  assert.equal(result.ok, false);
  assert.match(result.reason, /包标识不符/);
  assert.match(result.reason, /dsh-purge-community/);

  const ours = pack("ours", { name: PLUGIN_NAME, version: "1.1.81" });
  assert.equal(verifyArchiveIdentity(ours).ok, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test("verifyArchiveIdentity：读不到 package.json ⇒ 拒绝", () => {
  const { root, pack } = tempRoot("nomanifest");
  const bare = pack("bare", null);
  const result = verifyArchiveIdentity(bare);
  assert.equal(result.ok, false);
  assert.match(result.reason, /读不到 package\.json/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("verifyArchiveIdentity：版本号不合法 ⇒ 拒绝", () => {
  const { root, pack } = tempRoot("badver");
  const bad = pack("bad", { name: PLUGIN_NAME, version: "not-a-semver" });
  const result = verifyArchiveIdentity(bad);
  assert.equal(result.ok, false);
  assert.match(result.reason, /版本号不合法/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("verifyArchiveIdentity：期望版本与实际不符 ⇒ 拒绝", () => {
  const { root, pack } = tempRoot("mismatch");
  const stale = pack("stale", { name: PLUGIN_NAME, version: "1.1.80" });
  const result = verifyArchiveIdentity(stale, { expectedVersion: "1.1.81" });
  assert.equal(result.ok, false);
  assert.match(result.reason, /版本与请求不符/);
  assert.match(result.reason, /1\.1\.81/);
  assert.match(result.reason, /1\.1\.80/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("admitArchive：版本型 ref 必须严格相符；分支型 ref 只验身份", () => {
  const { root, pack } = tempRoot("admit");
  const v = pack("v", { name: PLUGIN_NAME, version: "1.1.81" });
  assert.equal(admitArchive(v, { ref: "v1.1.81" }).ok, true, "版本相符 ⇒ 放行");
  assert.equal(admitArchive(v, { ref: "v1.1.80" }).ok, false, "版本不符 ⇒ 拒绝");
  assert.equal(
    admitArchive(v, { ref: "master" }).ok,
    true,
    "分支推不出期望版本 ⇒ 只验身份与版本合法性",
  );

  const community = pack("community", { name: "dsh-purge-community", version: "2.0.0" });
  assert.equal(admitArchive(community, { ref: "master" }).ok, false, "身份不对一律拒绝");
  fs.rmSync(root, { recursive: true, force: true });
});

test("installedVersionOf：读已装目录的版本，读不到返回空串", () => {
  const { root, pack } = tempRoot("installed");
  const dir = pack("inst", { name: PLUGIN_NAME, version: "1.1.81" });
  assert.equal(installedVersionOf(dir), "1.1.81");

  const broken = pack("broken", null);
  assert.equal(installedVersionOf(broken), "");

  const invalid = pack("invalid", { name: PLUGIN_NAME, version: "abc" });
  assert.equal(installedVersionOf(invalid), "", "非法版本当作读不到");
  fs.rmSync(root, { recursive: true, force: true });
});
