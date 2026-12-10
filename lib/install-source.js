// 下载物验真：外部拉来的代码在覆盖安装目录**之前**，必须先证明它确实是「本体且是对的那份」。
//
// ★ 判据来源
//   上游 kingcharleslzy-ai-dsh-purge/lib/install-registry.js 的**方法层**（MIT）。
//   上游那套是 pnpm 场景：镜像缺版本时，先去官方 registry 核验 version/time/sha512/
//   tarball 来源，核验不过就 fail-closed，绝不放松校验、绝不换个来路不明的源硬下。
//   主仓没有 pnpm 安装链（更新走 git / codeload 归档覆盖），上游那层包装**用不上**；
//   但同一句判据原样成立：**外部下载物必须先验明身份才允许落盘**。
//
// ★ 主仓的真实缺口（不是假想）
//   更新通道 overlayFromZip 把归档解开后直接覆盖 lib/ bin/ docs/ … 到安装目录，
//   全程没有确认过两件事：
//     (1) 解出来的 package.json 的 name 是不是 dsh-purge —— 拉错了仓库也照抄；
//     (2) 它声明的 version 是不是我们请求的那个 ref —— CDN 缓存错乱、tag 被挪，
//         主仓会照抄并把版本号一起覆盖回本地。
//   覆盖 lib/ 是本仓最重的物理写入口之一（宿主真正加载的就是这份代码），
//   落盘前不验真 ⇒ 一个错包就能换掉整份插件。
//
// ★ 为什么只有一道闸门
//   上游 O1 的判据内核是「验明产物身份与来源再放行」，**不含版本单调性**。
//   版本单调性（拒绝降级）在主仓是错的：主仓有「beta → 正式」这种合法回退通道，
//   用户主动从 beta 切回正式版就是降级，按单调性拦它属于功能倒退而非安全。
//   所以这里只保留身份闸门；版本比较留给诊断层做只读报告，不做写入闸门。
//
// ★ fail-closed 的含义
//   校验不过一律拒绝：抛错并说明差在哪，不降级放行、不静默跳过、不换源重试。
//   拒绝时**一个字节都不写**——闸门在解压目录上判定，不在目标目录上。
//
// 本模块是纯函数：只读传入的目录，不联网、不写盘。

import fs from "node:fs";
import path from "node:path";

import { isValidVersion, PLUGIN_NAME } from "./install-diagnosis.js";

/** 请求的 ref 形如 v1.2.3 / 1.2.3 时，能推出它期望的 version；分支与 sha 推不出。 */
export function expectedVersionOf(ref) {
  const text = String(ref ?? "").trim();
  if (!/^v?\d+\.\d+\.\d+/.test(text)) return "";
  const match = text.match(/^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/);
  return match ? match[1] : "";
}

function parseVersion(value) {
  const text = String(value ?? "");
  if (!isValidVersion(text)) return null;
  const [base, pre] = text.split("+")[0].split("-", 2);
  const core = base.split(".").map((part) => Number(part));
  if (core.length !== 3 || core.some((n) => !Number.isFinite(n))) return null;
  return { core, pre: pre || "" };
}

/** 比较两个 semver：a>b 返回 1，a<b 返回 -1，相等 0。无法比较返回 null。 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i] ? 1 : -1;
  }
  // 预发布版低于同号正式版（semver 规则）。
  if (left.pre && !right.pre) return -1;
  if (!left.pre && right.pre) return 1;
  if (left.pre && right.pre) {
    const lp = left.pre.split(".");
    const rp = right.pre.split(".");
    for (let i = 0; i < Math.max(lp.length, rp.length); i += 1) {
      const x = lp[i];
      const y = rp[i];
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      const nx = /^\d+$/.test(x) ? Number(x) : null;
      const ny = /^\d+$/.test(y) ? Number(y) : null;
      if (nx !== null && ny !== null) {
        if (nx !== ny) return nx > ny ? 1 : -1;
      } else if (x !== y) {
        return x > y ? 1 : -1;
      }
    }
  }
  return 0;
}

/**
 * 验明一个解压产物的身份。
 *
 * dir：解压出来的目录（含 package.json）。
 * 返回 { ok, name, version, reason }。ok 为 false 时 reason 说明差在哪。
 */
export function verifyArchiveIdentity(dir, { expectedName = PLUGIN_NAME, expectedVersion = "" } = {}) {
  const manifest = path.join(path.resolve(dir), "package.json");
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
  } catch (error) {
    return { ok: false, name: "", version: "", reason: `读不到 package.json：${error.message}` };
  }
  const name = typeof pkg?.name === "string" ? pkg.name : "";
  const version = typeof pkg?.version === "string" ? pkg.version : "";
  if (name !== expectedName) {
    return {
      ok: false,
      name,
      version,
      reason: `包标识不符：期望 ${expectedName}，实际 ${name || "（无 name）"}`,
    };
  }
  if (!isValidVersion(version)) {
    return { ok: false, name, version, reason: `版本号不合法：${version || "（空）"}` };
  }
  if (expectedVersion && version !== expectedVersion) {
    return {
      ok: false,
      name,
      version,
      reason: `版本与请求不符：请求 ${expectedVersion}，下载到 ${version}`,
    };
  }
  return { ok: true, name, version, reason: "" };
}

/** 读一个已安装目录里声明的版本；读不到返回空串。 */
export function installedVersionOf(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.resolve(dir), "package.json"), "utf8"));
    const version = typeof pkg?.version === "string" ? pkg.version : "";
    return isValidVersion(version) ? version : "";
  } catch {
    return "";
  }
}

/**
 * 一站式：给归档解压目录 + 期望 ref，返回整批能否落盘。
 *
 * expectedVersion 由 ref 推导：ref 是具体版本 tag 时必须严格相符；
 * ref 是分支（master/beta）或 sha 时推不出期望版本，只校验身份与版本合法性。
 */
export function admitArchive(dir, { ref = "", expectedName = PLUGIN_NAME } = {}) {
  const expectedVersion = expectedVersionOf(ref);
  return verifyArchiveIdentity(dir, { expectedName, expectedVersion });
}
