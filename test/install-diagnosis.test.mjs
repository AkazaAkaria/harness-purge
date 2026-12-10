// 安装身份诊断：按 package.json 判身份，不靠路径存在与否猜已装包。
//
// ★ 这些用例守的是「别替用户动别人的东西，也别把装错的当装对了」。
//   判据全是行为级：喂不同的 fixture，看解析出的 status 与生效入口对不对。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COMMUNITY_NAME,
  declaredDir,
  declaredSpec,
  diagnoseInstallTopology,
  inspectInstalledDir,
  inspectProfileInstall,
  isOwnPluginDir,
  isValidVersion,
  namesPlugin,
  packageDirName,
  pathHasPluginSegment,
  PLUGIN_NAME,
  resolveInstalledPackage,
  sameSourceSynced,
} from "../lib/install-diagnosis.js";

/** 建一个临时 profile 根，返回 { root, profile(name) }。 */
function tempHome(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `purge-install-${tag}-`));
  fs.mkdirSync(path.join(root, "profiles"), { recursive: true });
  const profile = (name) => {
    const dir = path.join(root, "profiles", name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { root, profile };
}

/** 写一份 profile 的 package.json。 */
function writeManifest(profileDir, manifest) {
  fs.writeFileSync(path.join(profileDir, "package.json"), JSON.stringify(manifest, null, 2), "utf8");
}

/** 在 profile 的 node_modules 下装一个包。 */
function installPackage(profileDir, name, manifest) {
  const dir = path.join(profileDir, "node_modules", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest, null, 2), "utf8");
  return dir;
}

test("isValidVersion：semver 形状，带预发布/构建元数据都收", () => {
  assert.equal(isValidVersion("1.1.81"), true);
  assert.equal(isValidVersion("1.1.81-beta.1"), true);
  assert.equal(isValidVersion("1.1.81+build.5"), true);
  assert.equal(isValidVersion("1.1"), false);
  assert.equal(isValidVersion("v1.1.81"), false);
  assert.equal(isValidVersion(""), false);
  assert.equal(isValidVersion(null), false);
});

test("packageDirName：拆掉 @版本 后缀", () => {
  assert.equal(packageDirName("dsh-purge@1.1.81"), "dsh-purge");
  assert.equal(packageDirName("dsh-purge"), "dsh-purge");
  assert.equal(packageDirName("@scope/pkg"), "@scope/pkg");
  assert.equal(packageDirName(""), "");
});

test("namesPlugin：bundle 列表里点名本体才算", () => {
  assert.equal(namesPlugin(["dsh-purge"]), true);
  assert.equal(namesPlugin(["dsh-purge@1.1.81"]), true);
  assert.equal(namesPlugin([{ id: "dsh-purge" }]), true);
  assert.equal(namesPlugin(["other"]), false);
  assert.equal(namesPlugin([{ id: "other" }]), false);
  assert.equal(namesPlugin("dsh-purge"), false, "非数组不算");
});

test("pathHasPluginSegment：按路径段判，不按子串", () => {
  assert.equal(pathHasPluginSegment("/x/node_modules/dsh-purge"), true);
  assert.equal(pathHasPluginSegment("/x/node_modules/dsh-purge/lib"), true);
  assert.equal(
    pathHasPluginSegment("/x/node_modules/dsh-purge-community"),
    false,
    "社区版目录名以本体名为前缀，子串比较会误命中 ⇒ 这里必须为 false",
  );
  assert.equal(pathHasPluginSegment("/x/node_modules/dsh-purge-redteam"), false);
  assert.equal(pathHasPluginSegment("C:\\x\\node_modules\\dsh-purge"), true);
});

test("inspectInstalledDir：按 package.json 判身份", () => {
  const { root } = tempHome("inspect");
  const ours = installPackage(root, PLUGIN_NAME, { name: PLUGIN_NAME, version: "1.1.81" });
  assert.equal(inspectInstalledDir(ours).kind, "ours");
  assert.equal(inspectInstalledDir(ours).version, "1.1.81");

  const community = installPackage(root, COMMUNITY_NAME, { name: COMMUNITY_NAME, version: "2.0.0" });
  assert.equal(inspectInstalledDir(community).kind, "other", "社区版不是本体");

  const invalid = installPackage(root, "bad-version", { name: PLUGIN_NAME, version: "abc" });
  assert.equal(inspectInstalledDir(invalid).kind, "invalid");

  const partial = path.join(root, "partial-dir");
  fs.mkdirSync(partial, { recursive: true });
  assert.equal(inspectInstalledDir(partial).kind, "partial");

  assert.equal(inspectInstalledDir(path.join(root, "nope")).kind, "missing");
  fs.rmSync(root, { recursive: true, force: true });
});

test("isOwnPluginDir：只认本体目录，社区版不算", () => {
  const { root } = tempHome("own");
  const ours = installPackage(root, PLUGIN_NAME, { name: PLUGIN_NAME, version: "1.1.81" });
  assert.equal(isOwnPluginDir(ours), true);

  const community = installPackage(root, COMMUNITY_NAME, { name: COMMUNITY_NAME, version: "2.0.0" });
  assert.equal(isOwnPluginDir(community), false, "社区版目录不是本体目录");

  const partial = path.join(root, "node_modules", PLUGIN_NAME, "half");
  fs.mkdirSync(partial, { recursive: true });
  assert.equal(isOwnPluginDir(partial), true, "读不出 manifest 的本体目录仍算本体（半安装要能清）");

  assert.equal(isOwnPluginDir(path.join(root, "plain")), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("declaredSpec / declaredDir：读 profile 声明的来源", () => {
  const { root, profile } = tempHome("declared");
  const dir = profile("desktop");
  writeManifest(dir, { dependencies: { "dsh-purge": "file:F:/somewhere/dsh-purge" } });
  assert.equal(declaredSpec(dir), "file:F:/somewhere/dsh-purge");
  assert.equal(declaredDir(dir), path.resolve("F:/somewhere/dsh-purge"));

  writeManifest(dir, { devDependencies: { "dsh-purge": "^1.1.0" } });
  assert.equal(declaredSpec(dir), "^1.1.0");
  assert.equal(declaredDir(dir), "", "registry 版本没有本地目录");

  writeManifest(dir, {});
  assert.equal(declaredSpec(dir), "");
  fs.rmSync(root, { recursive: true, force: true });
});

test("inspectProfileInstall：正常安装 ⇒ ok，版本取自 package.json", () => {
  const { root, profile } = tempHome("ok");
  const dir = profile("desktop");
  writeManifest(dir, { dependencies: { "dsh-purge": "^1.1.81" } });
  installPackage(dir, PLUGIN_NAME, { name: PLUGIN_NAME, version: "1.1.81" });
  const result = inspectProfileInstall(dir);
  assert.equal(result.status, "ok");
  assert.equal(result.version, "1.1.81");
  assert.equal(result.installedKind, "ours");
  fs.rmSync(root, { recursive: true, force: true });
});

test("inspectProfileInstall：装的是社区版 ⇒ not-ours，不当成本体", () => {
  const { root, profile } = tempHome("community");
  const dir = profile("desktop");
  writeManifest(dir, { dependencies: { "dsh-purge": "^1.1.81" } });
  installPackage(dir, PLUGIN_NAME, { name: COMMUNITY_NAME, version: "2.0.0" });
  const result = inspectProfileInstall(dir);
  assert.equal(result.status, "not-ours");
  assert.equal(result.installedKind, "other");
  assert.match(result.detail, /社区版/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("inspectProfileInstall：半安装 ⇒ partial，不是 not-installed", () => {
  const { root, profile } = tempHome("partial");
  const dir = profile("desktop");
  writeManifest(dir, { dependencies: { "dsh-purge": "^1.1.81" } });
  fs.mkdirSync(path.join(dir, "node_modules", PLUGIN_NAME), { recursive: true });
  const result = inspectProfileInstall(dir);
  assert.equal(result.status, "partial");
  fs.rmSync(root, { recursive: true, force: true });
});

test("inspectProfileInstall：没装 ⇒ not-installed", () => {
  const { root, profile } = tempHome("missing");
  const dir = profile("desktop");
  writeManifest(dir, {});
  assert.equal(inspectProfileInstall(dir).status, "not-installed");
  fs.rmSync(root, { recursive: true, force: true });
});

test("inspectProfileInstall：声明来源与实装不是同一处 ⇒ shadowed（不是装坏了）", () => {
  const { root, profile } = tempHome("shadow");
  const dir = profile("desktop");
  const elsewhere = path.join(root, "workspace");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(
    path.join(elsewhere, "package.json"),
    JSON.stringify({ name: PLUGIN_NAME, version: "1.1.81" }),
    "utf8",
  );
  writeManifest(dir, { dependencies: { "dsh-purge": `file:${elsewhere}` } });
  installPackage(dir, PLUGIN_NAME, { name: PLUGIN_NAME, version: "1.1.74" });
  const result = inspectProfileInstall(dir);
  assert.equal(result.status, "shadowed");
  assert.equal(result.installedKind, "ours", "实装那份仍是本体");
  assert.equal(result.version, "1.1.74", "版本取实装那份");
  assert.equal(result.shadow.version, "1.1.81", "声明来源的版本另记");
  fs.rmSync(root, { recursive: true, force: true });
});

test("inspectProfileInstall：声明与实装是同一处 ⇒ ok", () => {
  const { root, profile } = tempHome("same");
  const dir = profile("desktop");
  // 声明来源直接指到 node_modules 下那份 ⇒ 两者 realpath 相同 ⇒ 没有脱节。
  writeManifest(dir, { dependencies: { "dsh-purge": "file:./node_modules/dsh-purge" } });
  installPackage(dir, PLUGIN_NAME, { name: PLUGIN_NAME, version: "1.1.81" });
  const result = inspectProfileInstall(dir);
  assert.equal(result.status, "ok");
  assert.equal(result.installedKind, "ours");
  assert.equal(result.version, "1.1.81");
  fs.rmSync(root, { recursive: true, force: true });
});

test("inspectProfileInstall：声明处装的是本体但 node_modules 缺失 ⇒ shadowed", () => {
  const { root, profile } = tempHome("declared-only");
  const dir = profile("desktop");
  const elsewhere = path.join(root, "workspace");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(
    path.join(elsewhere, "package.json"),
    JSON.stringify({ name: PLUGIN_NAME, version: "1.1.81" }),
    "utf8",
  );
  writeManifest(dir, { dependencies: { "dsh-purge": `file:${elsewhere}` } });
  const result = inspectProfileInstall(dir);
  assert.equal(result.status, "shadowed");
  assert.equal(result.installedKind, "missing", "node_modules 下没有 ⇒ 实装缺失");
  assert.match(result.detail, /node_modules 下没有/);
  assert.equal(result.shadow.version, "1.1.81", "声明处的版本另记");
  fs.rmSync(root, { recursive: true, force: true });
});

test("resolveInstalledPackage：只有 ok 才返回，其余抛错并带 status", () => {
  const { root, profile } = tempHome("resolve");
  const dir = profile("desktop");
  writeManifest(dir, { dependencies: { "dsh-purge": "^1.1.81" } });
  installPackage(dir, PLUGIN_NAME, { name: PLUGIN_NAME, version: "1.1.81" });
  const ok = resolveInstalledPackage(dir);
  assert.equal(ok.version, "1.1.81");

  installPackage(dir, PLUGIN_NAME, { name: COMMUNITY_NAME, version: "2.0.0" });
  assert.throws(
    () => resolveInstalledPackage(dir),
    (error) => error.code === "INSTALL_AMBIGUOUS" && error.status === "not-ours",
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("diagnoseInstallTopology：多 profile 分别报身份", () => {
  const { root, profile } = tempHome("topology");
  const good = profile("desktop");
  writeManifest(good, { dependencies: { "dsh-purge": "^1.1.81" } });
  installPackage(good, PLUGIN_NAME, { name: PLUGIN_NAME, version: "1.1.81" });

  const bad = profile("web");
  writeManifest(bad, { dependencies: { "dsh-purge": "^1.1.81" } });
  installPackage(bad, PLUGIN_NAME, { name: COMMUNITY_NAME, version: "2.0.0" });

  const empty = profile("headless");
  writeManifest(empty, {});

  const topology = diagnoseInstallTopology({ dshHome: root });
  assert.equal(topology.profiles.length, 3);
  assert.equal(topology.summary.ok, 1);
  assert.equal(topology.summary.problem, 1);
  assert.equal(topology.ok, false, "有装错的 profile ⇒ 整体不 ok");
  assert.equal(topology.profiles.find((p) => p.name === "desktop").status, "ok");
  assert.equal(topology.profiles.find((p) => p.name === "web").status, "not-ours");
  assert.equal(topology.profiles.find((p) => p.name === "headless").status, "not-installed");
  // ★ name 必须是 profile 名，packageName 才是包名 —— 两个语义共用一个键时
  //   展开顺序一变就会互相盖掉（曾经的真 bug，doctor 也跟着显示错名字）。
  assert.equal(topology.profiles.find((p) => p.name === "desktop").packageName, PLUGIN_NAME);
  assert.equal(topology.profiles.find((p) => p.name === "web").packageName, COMMUNITY_NAME);
  assert.equal(topology.summary.installs, 1, "本体实装处数按 realpath 去重");
  fs.rmSync(root, { recursive: true, force: true });
});

test("diagnoseInstallTopology：定位不到 DSH_HOME ⇒ 不抛，标 not ok", () => {
  const topology = diagnoseInstallTopology({ dshHome: "" });
  assert.equal(topology.ok, false);
  assert.equal(topology.profiles.length, 0);
  assert.match(topology.detail, /DSH_HOME/);
});

/** 造一个带 files 白名单的最小包目录，供 sameSourceSynced 用。 */
function makePkgDir(root, tag, files) {
  const dir = path.join(root, tag);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: PLUGIN_NAME, version: "1.1.81", files: ["lib", "package.json"] }), "utf8");
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const fp = path.join(dir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content, "utf8");
  }
  return dir;
}

test("sameSourceSynced：白名单文件逐字节一致 ⇒ synced", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-synced-ok-"));
  const src = makePkgDir(root, "src", { "lib/index.js": "module.exports=1;\n", "lib/core.js": "const a=1;\n" });
  const dst = makePkgDir(root, "dst", { "lib/index.js": "module.exports=1;\n", "lib/core.js": "const a=1;\n" });
  const result = sameSourceSynced(src, dst);
  assert.equal(result.synced, true);
  assert.equal(result.compared, 3, "两个 lib 文件 + package.json");
  assert.deepEqual(result.mismatches, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test("sameSourceSynced：有文件字节不同 ⇒ 不同步", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-synced-diff-"));
  const src = makePkgDir(root, "src", { "lib/index.js": "v1\n", "lib/core.js": "same\n" });
  const dst = makePkgDir(root, "dst", { "lib/index.js": "v2\n", "lib/core.js": "same\n" });
  const result = sameSourceSynced(src, dst);
  assert.equal(result.synced, false);
  assert.deepEqual(result.mismatches, ["lib/index.js"]);
  assert.match(result.reason, /字节不一致/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("sameSourceSynced：目标缺文件 ⇒ 不同步", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "purge-synced-miss-"));
  const src = makePkgDir(root, "src", { "lib/index.js": "v1\n", "lib/core.js": "same\n" });
  const dst = makePkgDir(root, "dst", { "lib/index.js": "v1\n" });
  const result = sameSourceSynced(src, dst);
  assert.equal(result.synced, false);
  assert.deepEqual(result.missingInTarget, ["lib/core.js"]);
  assert.match(result.reason, /目标缺/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("inspectProfileInstall：声明与实装不同处但字节同源 ⇒ synced，不是 shadowed", () => {
  const { root, profile } = tempHome("synced");
  const dir = profile("desktop");
  // 声明来源：完整的工作区（package.json + lib）
  const source = path.join(root, "workspace");
  fs.mkdirSync(path.join(source, "lib"), { recursive: true });
  fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ name: PLUGIN_NAME, version: "1.1.81", files: ["lib", "package.json"] }), "utf8");
  fs.writeFileSync(path.join(source, "lib", "index.js"), "module.exports=1;\n", "utf8");
  writeManifest(dir, { dependencies: { "dsh-purge": `file:${source}` } });
  // 实装：字节完全一致的同步副本
  const installed = installPackage(dir, PLUGIN_NAME, { name: PLUGIN_NAME, version: "1.1.81" });
  fs.mkdirSync(path.join(installed, "lib"), { recursive: true });
  fs.writeFileSync(path.join(installed, "package.json"), JSON.stringify({ name: PLUGIN_NAME, version: "1.1.81", files: ["lib", "package.json"] }), "utf8");
  fs.writeFileSync(path.join(installed, "lib", "index.js"), "module.exports=1;\n", "utf8");
  const result = inspectProfileInstall(dir);
  assert.equal(result.status, "synced");
  assert.equal(result.installedKind, "ours");
  assert.match(result.detail, /同源同步/);
  assert.equal(result.synced.compared, 2);
  fs.rmSync(root, { recursive: true, force: true });
});
