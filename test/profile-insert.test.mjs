// SPDX-License-Identifier: Apache-2.0
// test/profile-insert.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PURGE_NAME,
  ensureProfileBodyInsert,
  removeProfileBodyInsert,
  profileHasPurgeBodyInsert,
  ensureProfileBundles,
  removeProfileBundles,
  ensurePnpmAllowBuild,
  removePnpmAllowBuild,
} from "../lib/profile-insert.js";

function tempProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dshpurge-profile-"));
  return dir;
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 平台差异 */ }
}

test("PURGE_NAME 锁定为 dsh-purge", () => {
  assert.equal(PURGE_NAME, "dsh-purge");
});

test("body insert：空目录创建标记块，且幂等", () => {
  const dir = tempProfile();
  try {
    const first = ensureProfileBodyInsert(dir);
    assert.equal(first.ok, true);
    assert.equal(first.wrote, true);
    const fp = path.join(dir, "cordis.patch.yml");
    const text = fs.readFileSync(fp, "utf8");
    assert.match(text, /^# >>> dsh-purge managed block/m);
    assert.match(text, /- id: dsh-purge/);
    assert.equal(profileHasPurgeBodyInsert(dir), true);

    const second = ensureProfileBodyInsert(dir);
    assert.equal(second.wrote, false);
    assert.equal(second.reason, "already");
    assert.equal(fs.readFileSync(fp, "utf8"), text, "幂等时一个字节都不改");
  } finally { cleanup(dir); }
});

test("body insert：保留块外宿主/用户内容，一个字节都不碰", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "cordis.patch.yml");
    const original = [
      "# 用户自定义配置",
      "- id: system-prompt",
      "  config:",
      "    includeHarnessIdentity: false",
      "",
    ].join("\n");
    fs.writeFileSync(fp, original, "utf8");
    const r = ensureProfileBodyInsert(dir);
    assert.equal(r.wrote, true);
    const text = fs.readFileSync(fp, "utf8");
    assert.ok(text.startsWith("# 用户自定义配置"), "头部原样保留");
    assert.match(text, /includeHarnessIdentity: false/, "用户 config 原样保留");
  } finally { cleanup(dir); }
});

test("body insert：已有裸 insert（市场写的）不重写", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "cordis.patch.yml");
    const original = "- id: dsh-purge\n  name: 'market-written'\n";
    fs.writeFileSync(fp, original, "utf8");
    const r = ensureProfileBodyInsert(dir);
    assert.equal(r.ok, true);
    assert.equal(r.wrote, false);
    assert.equal(r.reason, "existing-unmanaged");
    assert.equal(fs.readFileSync(fp, "utf8"), original, "裸 insert 一字不改");
    assert.equal(profileHasPurgeBodyInsert(dir), true);
  } finally { cleanup(dir); }
});

test("body insert：无法识别的 YAML fail-closed", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "cordis.patch.yml");
    const original = "this is: not a valid: yaml: at all";
    fs.writeFileSync(fp, original, "utf8");
    const r = ensureProfileBodyInsert(dir);
    assert.equal(r.ok, false);
    assert.equal(r.wrote, false);
    assert.equal(r.reason, "unrecognized");
    assert.equal(fs.readFileSync(fp, "utf8"), original);
  } finally { cleanup(dir); }
});

test("body insert：块内容被改坏时整体替换（先删后写）", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "cordis.patch.yml");
    fs.writeFileSync(fp, [
      "# >>> dsh-purge managed block (ensure-profile-bundle.mjs) - do not edit inside",
      "- id: dsh-purge",
      "  name: 'tampered'",
      "# <<< dsh-purge managed block",
      "",
    ].join("\n"), "utf8");
    const r = ensureProfileBodyInsert(dir);
    assert.equal(r.wrote, true);
    assert.equal(r.reason, "replaced");
    const text = fs.readFileSync(fp, "utf8");
    assert.match(text, /inject: \[systemPrompt, tools\]/);
    assert.doesNotMatch(text, /tampered/);
  } finally { cleanup(dir); }
});

test("body insert：卸载对称还原，只删标记块", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "cordis.patch.yml");
    fs.writeFileSync(fp, "# 我的配置\n- id: other\n", "utf8");
    ensureProfileBodyInsert(dir);
    const r = removeProfileBodyInsert(dir);
    assert.equal(r.wrote, true);
    const text = fs.readFileSync(fp, "utf8");
    assert.equal(text, "# 我的配置\n- id: other\n", "块外内容原样，连空行都不多留");
    assert.equal(profileHasPurgeBodyInsert(dir), false);

    const second = removeProfileBodyInsert(dir);
    assert.equal(second.wrote, false);
    assert.equal(second.reason, "no-managed-block");
  } finally { cleanup(dir); }
});

test("body insert：卸载不碰用户自己的裸 insert", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "cordis.patch.yml");
    const original = "- id: dsh-purge\n  name: 'market-written'\n";
    fs.writeFileSync(fp, original, "utf8");
    const r = removeProfileBodyInsert(dir);
    assert.equal(r.wrote, false);
    assert.equal(fs.readFileSync(fp, "utf8"), original);
  } finally { cleanup(dir); }
});

test("bundles：追加、幂等、移除", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "package.json");
    fs.writeFileSync(fp, JSON.stringify({
      name: "dsh-profile-web",
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base"] } },
    }), "utf8");
    const first = ensureProfileBundles(dir);
    assert.equal(first.wrote, true);
    let pkg = JSON.parse(fs.readFileSync(fp, "utf8"));
    assert.deepEqual(pkg.dsh.profile.bundles, ["@deepseek-ai/dsh-base", "dsh-purge"]);
    assert.equal(ensureProfileBundles(dir).wrote, false);
    assert.equal(removeProfileBundles(dir).wrote, true);
    pkg = JSON.parse(fs.readFileSync(fp, "utf8"));
    assert.deepEqual(pkg.dsh.profile.bundles, ["@deepseek-ai/dsh-base"]);
  } finally { cleanup(dir); }
});

test("bundles：bundles 不是数组时 fail-closed", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "package.json");
    const original = { name: "dsh-profile-web", dsh: { profile: { bundles: "oops" } } };
    fs.writeFileSync(fp, JSON.stringify(original), "utf8");
    const r = ensureProfileBundles(dir);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "bundles-not-array");
    assert.deepEqual(JSON.parse(fs.readFileSync(fp, "utf8")), original);
  } finally { cleanup(dir); }
});

test("pnpm allowBuild：追加、幂等、移除，不碰其他字段", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "package.json");
    const original = {
      name: "dsh-profile-web",
      dependencies: { "dsh-purge": "file:../../plugins/dsh-purge" },
      pnpm: { onlyBuiltDependencies: ["esbuild"] },
    };
    fs.writeFileSync(fp, JSON.stringify(original), "utf8");
    const first = ensurePnpmAllowBuild(dir);
    assert.equal(first.wrote, true);
    let pkg = JSON.parse(fs.readFileSync(fp, "utf8"));
    assert.deepEqual(pkg.pnpm.onlyBuiltDependencies, ["esbuild", "dsh-purge"]);
    assert.equal(pkg.dependencies["dsh-purge"], "file:../../plugins/dsh-purge", "其他依赖不动");
    assert.equal(ensurePnpmAllowBuild(dir).wrote, false);
    assert.equal(removePnpmAllowBuild(dir).wrote, true);
    pkg = JSON.parse(fs.readFileSync(fp, "utf8"));
    assert.deepEqual(pkg.pnpm.onlyBuiltDependencies, ["esbuild"]);
  } finally { cleanup(dir); }
});

test("CRLF 文件：写入后仍保持 CRLF", () => {
  const dir = tempProfile();
  try {
    const fp = path.join(dir, "cordis.patch.yml");
    fs.writeFileSync(fp, "# 用户\r\n- id: other\r\n", "utf8");
    ensureProfileBodyInsert(dir);
    const text = fs.readFileSync(fp, "utf8");
    assert.ok(text.includes("\r\n"), "CRLF 保留");
    assert.ok(!/(?<!\r)\n/.test(text), "没有孤立的 LF");
  } finally { cleanup(dir); }
});
