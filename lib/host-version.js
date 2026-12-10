// SPDX-License-Identifier: Apache-2.0
// lib/host-version.js
// 宿主版本三态判定：多路径探测 + 忽略预发布后缀的系列比较。
//
// 为什么需要这一层：doctor.mjs 原先只读 aiBase/../../package.json 一个位置，
// 且用 hostVersion === target 二态比较。宿主 0.2.2-rc.5 / 0.2.2 与
// dshTarget=0.2.2-rc.3 属同一系列、补丁锚点通用，却被判 WARN；桌面版把版本
// 写在 dsh-runtimes/<id>/runtime.json，那条路径根本没探。
//
// 三态语义（fail-closed）：
//   exact   —— 数字段与 dshTarget 一致（rc 阶段差异视为同系列）→ PASS
//   minor   —— 数字段不同（补丁可能按旧版锚点）→ WARN
//   unknown —— 任何路径都读不到可解析版本，或插件未声明 target → WARN
//
// 实现独立重写：只借鉴「多路径探测 + 忽略预发布后缀」这个方法思路，
// 不复制任何第三方代码文本。与 lib/install-source.js 的 compareVersions
// 用途不同——那个是 semver 语义（rc 低于正式版，用于下载物验真），
// 本模块的系列比较用于判断补丁锚点是否通用。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/** 从单个 package.json 读 version；读不到或字段非字符串返回 null。 */
function versionFromPackageJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return typeof value.version === "string" && value.version.trim() ? value.version.trim() : null;
  } catch {
    return null;
  }
}

/** 与 desktop.js extraInstallsFromEnv 同源的安装位 env 变量名。 */
const DESKTOP_INSTALL_ENV = "DSH_DESKTOP_INSTALL";

/** 候选安装根：DSH_DESKTOP_INSTALL + 标准安装位（与 desktop.js commonDesktopInstallDirs 对齐）。 */
function desktopInstallCandidates(env) {
  const home = os.homedir();
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const pf = env.ProgramFiles || "";
  const pf86 = env["ProgramFiles(x86)"] || "";
  const fromEnv = String(env[DESKTOP_INSTALL_ENV] || "")
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean);
  return [
    ...fromEnv,
    path.join(local, "Programs", "DeepSeek Harness"),
    path.join(local, "Programs", "DSH Desktop"),
    path.join(local, "DeepSeek Harness"),
    ...(pf ? [path.join(pf, "DeepSeek Harness"), path.join(pf, "DSH Desktop")] : []),
    ...(pf86 ? [path.join(pf86, "DeepSeek Harness"), path.join(pf86, "DSH Desktop")] : []),
  ];
}

/**
 * 路径 1.5：从桌面安装面读宿主版本。
 * 只认「安装根旁真有桌面 exe」的候选（与 desktop.js trustedInstallDir 的
 * firstExistingExe 语义对齐），版本取 app\package.json，缺了退 app\dsh\package.json。
 */
function detectHostVersionFromInstallFace(env) {
  for (const install of desktopInstallCandidates(env)) {
    const exeNames = ["DeepSeek Harness.exe", "DSH Desktop.exe"];
    const hasExe = exeNames.some((name) => {
      try {
        return fs.statSync(path.join(install, name)).isFile();
      } catch {
        return false;
      }
    });
    if (!hasExe) continue;
    for (const pkg of [
      path.join(install, "resources", "app", "package.json"),
      path.join(install, "resources", "app", "dsh", "package.json"),
    ]) {
      const version = versionFromPackageJson(pkg);
      if (version) return { version, source: pkg };
    }
  }
  return null;
}

/**
 * 多路径探测宿主版本。
 * 优先级：显式 aiBase 的 dsh 根包 → 桌面安装面（app\package.json）→ 桌面版 dsh-runtimes（取 mtime 最新）→ profile 包。
 * @param {{aiBase?: string, dshHome?: string, env?: object}} options
 * @returns {{version: string|null, source: string|null}}
 */
export function detectHostVersion(options = {}) {
  const env = options.env ?? process.env;

  // 路径 1：doctor.mjs 既有路径 —— aiBase/../../package.json（dsh 根包）。
  if (options.aiBase) {
    const candidate = path.resolve(options.aiBase, "..", "..", "package.json");
    const version = versionFromPackageJson(candidate);
    if (version) return { version, source: candidate };
  }

  // 路径 1.5：官方桌面安装面（app\package.json / app\dsh\package.json）。
  // rc.5 真机实证：桌面升级不更新 dsh-runtimes runtime.json 的 desktopVersion
  // 快照（升级后仍写 rc.3），而安装面 package.json 永远跟随实际宿主——
  // 不先探安装面，闸门会把「已装 rc.5 + pending rc.5」误判成换包空窗
  // （phase=dormant / phase_why=pending-installer）。
  // 零依赖：不 import desktop.js（它反向依赖 core.js 会成环），自行读
  // 同一 env 变量 DSH_DESKTOP_INSTALL + 标准安装位，并要求安装根旁有桌面 exe。
  const installHit = detectHostVersionFromInstallFace(env);
  if (installHit) return installHit;

  const dshHome =
    options.dshHome ||
    (env.DSH_HOME && fs.existsSync(env.DSH_HOME) ? env.DSH_HOME : path.join(os.homedir(), ".dsh"));

  // 路径 2：桌面版 dsh-runtimes/<id>/runtime.json（desktopVersion 或 version），取 mtime 最新。
  const runtimes = path.join(dshHome, "dsh-runtimes");
  if (fs.existsSync(runtimes)) {
    let best = null;
    for (const name of fs.readdirSync(runtimes)) {
      const manifest = path.join(runtimes, name, "runtime.json");
      if (!fs.existsSync(manifest)) continue;
      let version = null;
      try {
        const value = JSON.parse(fs.readFileSync(manifest, "utf8").replace(/^\uFEFF/, ""));
        if (typeof value.desktopVersion === "string" && value.desktopVersion.trim()) version = value.desktopVersion.trim();
        else if (typeof value.version === "string" && value.version.trim()) version = value.version.trim();
      } catch {
        continue;
      }
      if (!version) continue;
      const mtime = fs.statSync(manifest).mtimeMs;
      if (best === null || mtime > best.mtime) best = { version, source: manifest, mtime };
    }
    if (best) return { version: best.version, source: best.source };
  }

  // 路径 3：npm 版 profile 的 @deepseek-ai/dsh 与 dsh-base 包。
  const profilesRoot = path.join(dshHome, "profiles");
  if (fs.existsSync(profilesRoot)) {
    for (const name of fs.readdirSync(profilesRoot)) {
      for (const pkg of ["dsh", "dsh-base"]) {
        const manifest = path.join(profilesRoot, name, "node_modules", "@deepseek-ai", pkg, "package.json");
        const version = versionFromPackageJson(manifest);
        if (version) return { version, source: manifest };
      }
    }
  }

  return { version: null, source: null };
}

/**
 * 系列比较：只比数字段，忽略 -rc/-beta/+build 等后缀。
 * a>b → 1，a<b → -1，数字段相等 → 0；无法解析返回 null。
 */
export function compareHostVersion(a, b) {
  const parse = (value) => {
    const base = String(value ?? "")
      .trim()
      .replace(/^v/i, "")
      .split(/[-+]/, 1)[0];
    if (!/^\d+(?:\.\d+)*$/.test(base)) return null;
    return base.split(".").map((n) => Number(n));
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * 宿主版本三态判定。
 * @param {{version: string|null, source?: string|null}} detected detectHostVersion 的结果
 * @param {string} target 插件声明的 dshTarget
 * @returns {{verdict: 'exact'|'minor'|'unknown', level: 'PASS'|'WARN', detail: string, version: string|null, target: string, source: string|null}}
 */
export function classifyHostVersion(detected, target) {
  const t = String(target ?? "").trim();
  const v = detected?.version ?? null;
  const src = detected?.source ?? null;

  if (!t) {
    return {
      verdict: "unknown",
      level: "WARN",
      detail: "插件未声明 dshTarget，无法判定宿主版本匹配",
      version: v,
      target: t,
      source: src,
    };
  }
  if (!v) {
    return {
      verdict: "unknown",
      level: "WARN",
      detail: "读不到宿主版本（已探 aiBase / dsh-runtimes / profile 包三条路径），无法判定",
      version: null,
      target: t,
      source: null,
    };
  }

  const cmp = compareHostVersion(v, t);
  if (cmp === null) {
    return {
      verdict: "unknown",
      level: "WARN",
      detail: `宿主版本 ${v} 或 dshTarget ${t} 无法解析为数字段`,
      version: v,
      target: t,
      source: src,
    };
  }
  if (cmp === 0) {
    return {
      verdict: "exact",
      level: "PASS",
      detail: `${v}（与 dshTarget ${t} 同系列，补丁锚点通用）`,
      version: v,
      target: t,
      source: src,
    };
  }
  return {
    verdict: "minor",
    level: "WARN",
    detail: `宿主 ${v}，声明 ${t}（数字段不同，补丁可能按旧版锚点）`,
    version: v,
    target: t,
    source: src,
  };
}
